// Public page gateway (#203): POST /api/public/call
// { token, fn, input, captcha? }.
// Anonymous by design: never reads the session (the middleware also strips
// the session cookie before this route). The URL token is the only
// credential. Per-IP rate limit in Redis, generic errors to the visitor
// (no field name, no stack); the core audits every call that reaches it.
import { AppError, appError } from "@getrunbase/core/app-error";
import {
  PUBLIC_MAX_INPUT_BYTES,
  publicPagesService,
} from "@getrunbase/core/pages/public";
import { actionError } from "@/lib/action-error";
import { createHash } from "node:crypto";
import {
  BodyTooLarge,
  clientIp,
  ipRateLimit,
  readBounded,
} from "@/lib/request-limits";

// Body cap: the input limit plus room for the token and function name.
const MAX_BODY_BYTES = PUBLIC_MAX_INPUT_BYTES + 1_024;

// Codes a visitor may see as is: they reveal nothing about the workspace.
const VISIBLE = new Set([
  "pages.publicUnavailable",
  "functions.notPublic",
  "pages.publicInputTooLarge",
  "pages.captchaNotConfigured",
  "pages.captchaRequired",
  "pages.captchaFailed",
]);

// Visitor-safe error: schema failures lose their details (field names),
// anything else becomes one generic message.
export function visitorError(e: unknown): AppError {
  if (e instanceof AppError) {
    if (VISIBLE.has(e.code)) return e;
    if (e.code === "functions.invalidInput")
      return appError("pages.publicInvalidInput", "Invalid input");
  }
  return appError(
    "pages.publicCallFailed",
    "The request could not be completed",
  );
}

const statusOf = (e: AppError) =>
  e.code === "pages.publicUnavailable" || e.code === "functions.notPublic"
    ? 404
    : e.code === "pages.publicInputTooLarge"
      ? 413
      : e.code === "pages.publicCallFailed"
        ? 500
        : 400;

const reply = (body: unknown, status = 200, headers: HeadersInit = {}) =>
  Response.json(body, {
    status,
    headers: { "Cache-Control": "no-store", ...headers },
  });
const fail = (e: AppError, headers?: HeadersInit) =>
  reply({ error: actionError(e) }, statusOf(e), headers);

export type GatewayDeps = {
  call: typeof publicPagesService.call;
  limit: (ip: string) => ReturnType<typeof ipRateLimit>;
  // Per public page (token), all visitors together.
  pageLimit?: (token: string) => ReturnType<typeof ipRateLimit>;
};

// Rate-limit key of a page: never the token itself (Redis keys may be read).
const tokenKey = (token: string) =>
  `t-${createHash("sha256").update(token).digest("hex").slice(0, 32)}`;

const defaults: GatewayDeps = {
  call: publicPagesService.call,
  limit: (ip) => ipRateLimit("public", ip, Date.now(), true),
  pageLimit: (token) =>
    ipRateLimit("publicPage", tokenKey(token), Date.now(), true),
};

const rateLimited = (retryAfter: number) =>
  reply(
    {
      error: actionError(
        appError(
          "pages.publicRateLimited",
          "Too many requests: retry in {seconds} s",
          { seconds: retryAfter },
        ),
      ),
    },
    429,
    { "Retry-After": String(retryAfter) },
  );

export function publicCallHandler(deps: GatewayDeps = defaults) {
  return async (req: Request): Promise<Response> => {
    const ip = clientIp(req.headers);
    const rl = await deps.limit(ip);
    if (!rl.ok) return rateLimited(rl.retryAfter);
    const tooLarge = (size: number) =>
      fail(
        appError(
          "pages.publicInputTooLarge",
          "Input too large: {size} bytes (max {max})",
          { size, max: PUBLIC_MAX_INPUT_BYTES },
        ),
      );
    let text: string;
    try {
      // Streaming read: stops at the cap even without Content-Length.
      text = await readBounded(req, MAX_BODY_BYTES);
    } catch (e) {
      if (!(e instanceof BodyTooLarge)) text = "";
      else
        return tooLarge(
          Number(req.headers.get("content-length")) || MAX_BODY_BYTES + 1,
        );
    }
    let body: {
      token?: unknown;
      fn?: unknown;
      input?: unknown;
      captcha?: unknown;
    } | null;
    try {
      body = JSON.parse(text) as typeof body;
    } catch {
      body = null;
    }
    if (!body || typeof body !== "object")
      return fail(appError("pages.publicInvalidInput", "Invalid input"));
    if (typeof body.token === "string" && deps.pageLimit) {
      const pl = await deps.pageLimit(body.token);
      if (!pl.ok) return rateLimited(pl.retryAfter);
    }
    try {
      const captcha =
        typeof body.captcha === "string" ? body.captcha : undefined;
      const result = await deps.call(body.token, body.fn, body.input, {
        ip,
        ...(captcha && { captcha }),
      });
      return reply({ result: result ?? null });
    } catch (e) {
      // Bugs keep a server-side trace; the visitor gets the generic text.
      if (!(e instanceof AppError)) console.error("public call failed", e);
      return fail(visitorError(e));
    }
  };
}
