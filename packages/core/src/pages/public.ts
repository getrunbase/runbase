// Public pages (#203): anonymous visitors of a page made public by an admin
// may only call functions marked `public: true`, by name, with an input
// validated against the function's inputSchema before it runs. The visitor's
// browser holds no rights: no generic data SDK, no session, no secret.
//
// Identity: a `visitor` actor (tenant/index.ts). Every transaction it opens
// re-checks that the page is published, public, enabled (kill switch) and that
// the URL token is still the current one, and sets a short statement_timeout.
// Runs started from a visitor call carry `untrusted: true` in their input.
import { createHash, randomBytes } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { requireScope } from "../api-keys";
import { audit } from "../audit";
import { db } from "../db/client";
import { pages, pageVersions, type PageFiles } from "../db/schema";
import { AppError, appError, notFound } from "../errors/app-error";
import {
  assertPublicSchema,
  functionsService,
  runLogged,
  type FunctionRow,
} from "../functions";
import { validateSchema } from "../functions/sandbox";
import { countRun } from "../quotas";
import { decryptAll } from "../secrets";
import { envMasterKey } from "../secrets/crypto";
import { withTenant, type TenantContext } from "../tenant";
import { isUuid } from "../lib/uuid";
import { pagesService } from "./index";
import { assertCaptcha, needsCaptcha } from "./turnstile";

// Largest accepted visitor input (serialized JSON, bytes).
export const PUBLIC_MAX_INPUT_BYTES = 64_000;
// Hard cap of a public function's execution time (ms).
export const PUBLIC_MAX_TIMEOUT_MS = 10_000;
// Largest result sent back to a visitor (serialized JSON, bytes).
export const PUBLIC_MAX_OUTPUT_BYTES = 256_000;

const TOKEN = /^[A-Za-z0-9_-]{32,128}$/;
const FN_NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/;

export const hashPublicToken = (token: string) =>
  createHash("sha256").update(token).digest("hex");

// The URL token sealed with the master key (AES-256-GCM), so admins can copy
// the URL again. The hash stays the lookup key.
export const sealPublicToken = (token: string) =>
  envMasterKey.wrap(Buffer.from(token, "utf8"));
export const openPublicToken = async (sealed: string) =>
  (await envMasterKey.unwrap(sealed)).toString("utf8");

// Same error whatever the cause (unknown, revoked, disabled, unpublished
// page): a visitor learns nothing about the site's state.
const unavailable = () =>
  notFound("pages.publicUnavailable", "This page is not available");
// Same error for a missing and a private function (no name probing).
const notCallable = (name: string) =>
  notFound(
    "functions.notPublic",
    "Function {name} is not available on this page",
    { name },
  );

export type PublicCallMeta = {
  // Visitor IP, for the audit log (rate limiting happens in the gateway).
  ip?: string;
  // Turnstile token from the page host, required by writing functions.
  captcha?: string;
};

// Size of the serialized input; unserializable input = too large.
function inputBytes(input: unknown) {
  try {
    return Buffer.byteLength(JSON.stringify(input ?? null) ?? "", "utf8");
  } catch {
    return Infinity;
  }
}

// Does the published page call this function? A page token only reaches
// the functions its own published sources name as a string literal
// (`call("name", ...)`): a public function used by another page of the
// workspace is not callable through this page's token.
export function pageCallsFunction(files: PageFiles, name: string) {
  const re = new RegExp(`(["'\`])${name}\\1`);
  return Object.values(files as Record<string, unknown>).some(
    (src) => typeof src === "string" && re.test(src),
  );
}

// JSON Schema used for visitor input: extra top-level keys are refused
// unless the schema explicitly allows them.
const strictSchema = (s: Record<string, unknown>) =>
  "additionalProperties" in s ? s : { ...s, additionalProperties: false };

async function setPublic(
  ctx: TenantContext,
  id: string,
  values: {
    publicEnabled: boolean;
    publicTokenHash?: string | null;
    publicTokenSealed?: string | null;
  },
  action: string,
) {
  await requireScope(ctx, "admin");
  if (!isUuid(id))
    throw appError("pages.notFound", "Page not found: {id}", { id });
  return withTenant(ctx, async (tx) => {
    const [row] = await tx
      .update(pages)
      .set(values)
      .where(and(eq(pages.id, id), eq(pages.workspaceId, ctx.workspaceId)))
      .returning({ id: pages.id, currentVersion: pages.currentVersion });
    if (!row) throw appError("pages.notFound", "Page not found: {id}", { id });
    await audit(
      tx,
      ctx,
      action,
      { type: "page", id },
      {
        enabled: values.publicEnabled,
      },
    );
    return row;
  });
}

// Shared by visitor and member calls: the function must be public, its
// input is validated against its schema (strict), it runs with its declared
// secrets only, a capped timeout and a capped output size.
async function runPageFunction(
  ctx: TenantContext,
  fnName: string,
  input: unknown,
  opts: {
    visitor: boolean;
    onDenied?: () => Error;
    // Called after validation, right before execution (captcha, audit flag).
    beforeRun?: (f: FunctionRow) => Promise<void>;
    // Capture mode: a function with side effects is not run.
    simulate?: boolean;
  },
): Promise<unknown> {
  const f = await functionsService.get(ctx, fnName).catch((e: unknown) => {
    if (
      opts.onDenied &&
      e instanceof AppError &&
      e.code === "auth.accessDenied"
    )
      throw opts.onDenied();
    throw e;
  });
  if (!f || !f.public) throw notCallable(fnName);
  // Defense in depth: a public row without a usable schema never runs.
  try {
    assertPublicSchema(
      f as FunctionRow & { inputSchema: Record<string, unknown> },
    );
  } catch {
    throw notCallable(fnName);
  }
  const data = validateSchema(
    strictSchema(f.inputSchema as Record<string, unknown>),
    input ?? {},
    "input",
  );
  if (opts.simulate && needsCaptcha(f)) return { simulated: true };
  await opts.beforeRun?.(f);
  await countRun(ctx);
  const declared = (f.permissions as { secrets?: string[] }).secrets ?? [];
  const all = declared.length ? await decryptAll(ctx) : {};
  const secrets = Object.fromEntries(
    declared.filter((n) => n in all).map((n) => [n, all[n]!]),
  );
  const r = await runLogged(ctx, f, data, {
    source: "page",
    secrets,
    maxTimeoutMs: PUBLIC_MAX_TIMEOUT_MS,
    visitor: opts.visitor,
  });
  if (inputBytes(r.output) > PUBLIC_MAX_OUTPUT_BYTES)
    throw appError(
      "pages.publicCallFailed",
      "The request could not be completed",
    );
  return r.output;
}

// Checks shared by visitor and member calls before any lookup.
function checkCallArgs(fnName: unknown, input: unknown): string {
  if (typeof fnName !== "string" || !FN_NAME.test(fnName))
    throw notCallable(String(fnName).slice(0, 64));
  const size = inputBytes(input);
  if (size > PUBLIC_MAX_INPUT_BYTES)
    throw appError(
      "pages.publicInputTooLarge",
      "Input too large: {size} bytes (max {max})",
      {
        size: Number.isFinite(size) ? size : -1,
        max: PUBLIC_MAX_INPUT_BYTES,
      },
    );
  return fnName;
}

export const publicPagesService = {
  // Admin: opens the page to visitors. Returns the URL token when a new one
  // is generated (none yet, or `rotate`): it is shown once, only its hash is
  // stored hashed (lookup) and sealed (admin copy, see `token`). Refused on a
  // page never published.
  enable: async (
    ctx: TenantContext,
    id: string,
    opts: { rotate?: boolean } = {},
  ): Promise<{ token: string | null }> => {
    const status = await publicPagesService.status(ctx, id);
    if (!status.published)
      throw appError(
        "pages.publicNeedsPublish",
        "Publish the page before making it public",
      );
    const token =
      opts.rotate || !status.hasToken
        ? randomBytes(32).toString("base64url")
        : null;
    await setPublic(
      ctx,
      id,
      {
        publicEnabled: true,
        ...(token && {
          publicTokenHash: hashPublicToken(token),
          publicTokenSealed: await sealPublicToken(token),
        }),
      },
      "page.public_enable",
    );
    return { token };
  },
  // Admin: per-site kill switch. The token is kept (enable reopens the same URL).
  disable: async (ctx: TenantContext, id: string) => {
    await setPublic(ctx, id, { publicEnabled: false }, "page.public_disable");
  },
  // Admin: revokes the URL token and closes the page (a new enable issues a new URL).
  revoke: async (ctx: TenantContext, id: string) => {
    await setPublic(
      ctx,
      id,
      { publicEnabled: false, publicTokenHash: null, publicTokenSealed: null },
      "page.public_revoke",
    );
  },
  // Admin: the current URL token, to copy the URL again. null when the page
  // has no token, or one issued before tokens were sealed (rotate to get one).
  token: async (ctx: TenantContext, id: string): Promise<string | null> => {
    await requireScope(ctx, "admin");
    if (!isUuid(id))
      throw appError("pages.notFound", "Page not found: {id}", { id });
    const [p] = await withTenant(ctx, (tx) =>
      tx
        .select({
          hash: pages.publicTokenHash,
          sealed: pages.publicTokenSealed,
        })
        .from(pages)
        .where(and(eq(pages.id, id), eq(pages.workspaceId, ctx.workspaceId))),
    );
    if (!p) throw appError("pages.notFound", "Page not found: {id}", { id });
    if (!p.hash || !p.sealed) return null;
    // Sealed under another master key (rotated SECRETS_MASTER_KEY): nothing
    // to hand out, the admin generates a new link.
    const token = await openPublicToken(p.sealed).catch(() => null);
    if (token === null) return null;
    // A sealed value out of sync with the hash is never handed out.
    return hashPublicToken(token) === p.hash ? token : null;
  },
  status: async (ctx: TenantContext, id: string) => {
    await requireScope(ctx, "read");
    if (!isUuid(id))
      throw appError("pages.notFound", "Page not found: {id}", { id });
    const [p] = await withTenant(ctx, (tx) =>
      tx
        .select({
          enabled: pages.publicEnabled,
          hash: pages.publicTokenHash,
          version: pages.currentVersion,
        })
        .from(pages)
        .where(and(eq(pages.id, id), eq(pages.workspaceId, ctx.workspaceId))),
    );
    if (!p) throw appError("pages.notFound", "Page not found: {id}", { id });
    return {
      enabled: p.enabled,
      hasToken: p.hash !== null,
      published: p.version !== null,
    };
  },

  // Visitor call: `call("functionName", input)` from a public page. Never
  // reads a session: the site token is the only credential. Checks, in order:
  // input size, token, page public + enabled + published, function public,
  // input schema; then runs the function in the sandbox (visitor identity,
  // declared secrets only, capped timeout) and audits the call.
  call: async (
    token: unknown,
    fnName: unknown,
    input: unknown,
    meta: PublicCallMeta = {},
  ): Promise<unknown> => {
    if (typeof token !== "string" || !TOKEN.test(token)) throw unavailable();
    const name = checkCallArgs(fnName, input);
    const tokenHash = hashPublicToken(token);
    // Lookup by token outside RLS (owner role), like an API key: the
    // visitor context below re-checks it in every transaction.
    const [page] = await db
      .select({
        id: pages.id,
        organizationId: pages.organizationId,
        workspaceId: pages.workspaceId,
        enabled: pages.publicEnabled,
        version: pages.currentVersion,
      })
      .from(pages)
      .where(eq(pages.publicTokenHash, tokenHash))
      .limit(1);
    if (!page || !page.enabled || page.version === null) throw unavailable();
    const [published] = await db
      .select({ files: pageVersions.files })
      .from(pageVersions)
      .where(
        and(
          eq(pageVersions.pageId, page.id),
          eq(pageVersions.version, page.version),
        ),
      )
      .limit(1);
    if (!published || !pageCallsFunction(published.files, name))
      throw notCallable(name);
    const ctx: TenantContext = {
      organizationId: page.organizationId,
      workspaceId: page.workspaceId,
      actor: { visitor: { pageId: page.id, tokenHash }, scopes: ["write"] },
      untrusted: true,
    };
    let ok = false;
    // Only calls that reach execution are audited: rejected probes would
    // otherwise grow the audit table without bound.
    let executed = false;
    let error: string | undefined;
    try {
      const output = await runPageFunction(ctx, name, input, {
        visitor: true,
        // Page closed between the lookup and this transaction.
        onDenied: unavailable,
        beforeRun: async (f) => {
          if (needsCaptcha(f)) await assertCaptcha(meta.captcha, meta.ip);
          executed = true;
        },
      });
      ok = true;
      return output;
    } catch (e) {
      error = e instanceof AppError ? e.code : "functions.failed";
      throw e;
    } finally {
      if (executed)
        await withTenant(ctx, (tx) =>
          audit(
            tx,
            ctx,
            "page.public_call",
            { type: "page", id: page.id },
            {
              function: name,
              ok,
              ...(error && { error }),
              ...(meta.ip && { ip: meta.ip }),
            },
          ),
        ).catch(() => {});
    }
  },
  // Member call: `call("functionName", input)` from a page opened by a
  // signed-in member (/p/<slug>). Same checks as a visitor call (function
  // public, named by the version shown, draft or published, input schema,
  // output cap) under the member's own session: no captcha, no visitor rate
  // limit. `simulate` (capture): functions with side effects are not run.
  memberCall: async (
    ctx: TenantContext,
    pageId: string,
    fnName: unknown,
    input: unknown,
    opts: { draft?: boolean; simulate?: boolean } = {},
  ): Promise<unknown> => {
    const name = checkCallArgs(fnName, input);
    const page = await pagesService.get(ctx, pageId, { draft: opts.draft });
    if (!page)
      throw appError("pages.notFound", "Page not found: {id}", { id: pageId });
    if (!pageCallsFunction(page.files, name)) throw notCallable(name);
    return runPageFunction(ctx, name, input, {
      visitor: false,
      simulate: opts.simulate,
    });
  },
  // Visitor page shell: the page name (tab title), or null for any closed
  // page, so the route answers a real 404.
  info: async (token: unknown): Promise<{ name: string } | null> => {
    if (typeof token !== "string" || !TOKEN.test(token)) return null;
    const [page] = await db
      .select({
        name: pages.name,
        enabled: pages.publicEnabled,
        version: pages.currentVersion,
      })
      .from(pages)
      .where(eq(pages.publicTokenHash, hashPublicToken(token)))
      .limit(1);
    return page && page.enabled && page.version !== null
      ? { name: page.name }
      : null;
  },
  // Visitor page load: the published package of the page behind `token`
  // (never the draft). Same generic error as `call` for any closed page.
  bundle: async (token: unknown) => {
    if (typeof token !== "string" || !TOKEN.test(token)) throw unavailable();
    const tokenHash = hashPublicToken(token);
    const [page] = await db
      .select({
        id: pages.id,
        organizationId: pages.organizationId,
        workspaceId: pages.workspaceId,
        enabled: pages.publicEnabled,
        version: pages.currentVersion,
      })
      .from(pages)
      .where(eq(pages.publicTokenHash, tokenHash))
      .limit(1);
    if (!page || !page.enabled || page.version === null) throw unavailable();
    const ctx: TenantContext = {
      organizationId: page.organizationId,
      workspaceId: page.workspaceId,
      actor: { visitor: { pageId: page.id, tokenHash }, scopes: ["read"] },
      untrusted: true,
    };
    try {
      const b = await pagesService.bundle(ctx, page.id);
      return { pageId: page.id, bundle: b.bundle, sources: b.sources };
    } catch (e) {
      // Page closed between the lookup and this transaction.
      if (e instanceof AppError && e.code === "auth.accessDenied")
        throw unavailable();
      throw e;
    }
  },
};
