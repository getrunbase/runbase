import assert from "node:assert/strict";
import { test } from "node:test";
import { AppError, appError } from "@getrunbase/core/app-error";
import { publicCallHandler, visitorError, type GatewayDeps } from "./public-gateway";

const TOKEN = "t".repeat(43);
const post = (body: unknown, headers: Record<string, string> = {}) =>
  new Request("http://localhost/api/public/call", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

function deps(over: Partial<GatewayDeps> = {}) {
  const calls: unknown[][] = [];
  const d: GatewayDeps = {
    call: (async (...a: unknown[]) => {
      calls.push(a);
      return { ok: 1 };
    }) as GatewayDeps["call"],
    limit: async () => ({ ok: true }),
    ...over,
  };
  return { d, calls };
}

test("rate limit: refused per IP with 429 and Retry-After, core never called", async () => {
  const seen: string[] = [];
  const { d, calls } = deps({
    limit: async (ip) => {
      seen.push(ip);
      return { ok: false, retryAfter: 12 };
    },
  });
  const r = await publicCallHandler(d)(
    post({ token: TOKEN, fn: "x", input: {} }, { "x-forwarded-for": "9.9.9.9" }),
  );
  assert.equal(r.status, 429);
  assert.equal(r.headers.get("retry-after"), "12");
  assert.equal(((await r.json()) as { error: { code: string } }).error.code, "pages.publicRateLimited");
  assert.deepEqual(seen, ["9.9.9.9"]);
  assert.equal(calls.length, 0);
});

test("call: forwards token, function, input, IP and captcha", async () => {
  const { d, calls } = deps();
  const r = await publicCallHandler(d)(
    post(
      { token: TOKEN, fn: "double", input: { n: 2 }, captcha: "c" },
      { "x-forwarded-for": "1.2.3.4" },
    ),
  );
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { result: { ok: 1 } });
  assert.deepEqual(calls, [[TOKEN, "double", { n: 2 }, { ip: "1.2.3.4", captcha: "c" }]]);
});

test("cookie ignored: a session cookie never reaches the core call", async () => {
  const { d, calls } = deps();
  await publicCallHandler(d)(
    post(
      { token: TOKEN, fn: "double", input: { n: 1 } },
      { cookie: "better-auth.session_token=abc; __Secure-better-auth.session_token=abc" },
    ),
  );
  assert.equal(calls.length, 1);
  assert.doesNotMatch(JSON.stringify(calls[0]), /abc|session/);
});

test("kill switch: a closed page answers 404 with the generic code", async () => {
  const { d } = deps({
    call: (async () => {
      throw appError("pages.publicUnavailable", "This page is not available");
    }) as GatewayDeps["call"],
  });
  const r = await publicCallHandler(d)(post({ token: TOKEN, fn: "x", input: {} }));
  assert.equal(r.status, 404);
  const body = (await r.json()) as { error: { code: string } };
  assert.equal(body.error.code, "pages.publicUnavailable");
});

test("errors: schema details and internal errors are hidden", async () => {
  const invalid = visitorError(
    appError("functions.invalidInput", "Invalid input: {detail}", { detail: "/email required" }),
  );
  assert.equal(invalid.code, "pages.publicInvalidInput");
  assert.doesNotMatch(JSON.stringify(invalid), /email/);
  assert.equal(visitorError(new Error("db password at stack")).code, "pages.publicCallFailed");
  assert.equal(visitorError(appError("quota.runs", "x")).code, "pages.publicCallFailed");
  assert.ok(visitorError(appError("functions.notPublic", "n", { name: "x" })) instanceof AppError);

  const { d } = deps({
    call: (async () => {
      throw new Error("secret stack");
    }) as GatewayDeps["call"],
  });
  const orig = console.error;
  console.error = () => {};
  try {
    const r = await publicCallHandler(d)(post({ token: TOKEN, fn: "x", input: {} }));
    assert.equal(r.status, 500);
    assert.doesNotMatch(await r.text(), /secret stack/);
  } finally {
    console.error = orig;
  }
});

test("body: invalid JSON and oversized bodies are refused before the core", async () => {
  const { d, calls } = deps();
  const h = publicCallHandler(d);
  assert.equal((await h(post("{nope"))).status, 400);
  assert.equal((await h(post({ token: TOKEN, fn: "x", input: "a".repeat(70_000) }))).status, 413);
  assert.equal(calls.length, 0);
});
