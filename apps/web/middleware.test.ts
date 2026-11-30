import assert from "node:assert/strict";
import { test } from "node:test";
import { NextRequest } from "next/server";
import { CLOSED_PUBLIC_PAGE, middleware } from "./middleware";

const req = (path: string, headers: Record<string, string> = {}) =>
  new NextRequest(new URL(path, "http://localhost"), { headers });
const toLogin = (r: Response) =>
  r.status === 307 &&
  new URL(r.headers.get("location") ?? "", "http://localhost").pathname ===
    "/login";

test("sign-in wall: /p/* with a screenshot token header goes through", async () => {
  assert.equal(
    toLogin(await middleware(req("/p/x", { "x-screenshot-token": "t" }))),
    false,
  );
});

test("sign-in wall: /p/* without header nor cookie redirects to /login", async () => {
  assert.equal(toLogin(await middleware(req("/p/x"))), true);
});

test("sign-in wall: the header does not open other pages", async () => {
  assert.equal(
    toLogin(await middleware(req("/settings", { "x-screenshot-token": "t" }))),
    true,
  );
});

test("public pages: no sign-in wall and the session cookie is stripped", async () => {
  for (const path of ["/public/abc", "/api/public/call"]) {
    const r = await middleware(
      req(path, {
        cookie: "better-auth.session_token=abc; NEXT_LOCALE=fr",
      }),
    );
    assert.equal(toLogin(r), false);
    const fwd = r.headers.get("x-middleware-request-cookie") ?? "";
    assert.doesNotMatch(fwd, /session_token/);
    assert.match(fwd, /NEXT_LOCALE=fr/);
  }
});

test("public pages: CSP allows scripts only from self and Turnstile", async () => {
  const csp = (await middleware(req("/public/abc"))).headers.get(
    "content-security-policy",
  );
  assert.match(csp ?? "", /frame-ancestors 'none'/);
  const script = /script-src ([^;]+)/.exec(csp ?? "")?.[1] ?? "";
  const hosts = script.split(" ").filter((s) => s.startsWith("http"));
  assert.deepEqual(hosts, ["https://challenges.cloudflare.com"]);
  assert.equal(
    (await middleware(req("/api/public/call"))).headers.get(
      "content-security-policy",
    ),
    "frame-ancestors 'none'",
  );
});

test("public pages: a malformed token is rewritten to a real 404", async () => {
  const r = await middleware(req("/public/abc"));
  assert.equal(
    new URL(r.headers.get("x-middleware-rewrite") ?? "", "http://localhost")
      .pathname,
    CLOSED_PUBLIC_PAGE,
  );
  // The bundle and the gateway keep their own checks.
  for (const path of ["/public/abc/bundle", "/api/public/call"])
    assert.equal(
      (await middleware(req(path))).headers.get("x-middleware-rewrite"),
      null,
    );
});
