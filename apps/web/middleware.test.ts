import assert from "node:assert/strict";
import { after, test } from "node:test";
import { NextRequest } from "next/server";
import { middleware } from "./middleware";

// The /api guard opens a Redis connection (IP rate limit) that keeps the
// process alive: exit once the file is done, like app/api/hooks/limits.test.ts.
after(() => setImmediate(() => process.exit(0)));

const req = (path: string, headers: Record<string, string> = {}) =>
  new NextRequest(new URL(path, "http://localhost"), { headers });
const toLogin = (r: Response) =>
  r.status === 307 &&
  new URL(r.headers.get("location") ?? "", "http://localhost").pathname === "/login";

test("sign-in wall: /p/* with a screenshot token header goes through", async () => {
  assert.equal(toLogin(await middleware(req("/p/x", { "x-screenshot-token": "t" }))), false);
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

// Next 15 Node middleware: the body is teed for the middleware, then swapped
// back for the route by a `finalize()` that is not awaited. Reproduces that
// sequence with an upload whose last chunk arrives after the middleware ran.
test("hooks: a body still uploading is whole for the route after the middleware", async () => {
  const { getCloneableBody } = await import("next/dist/server/body-streams");
  const { NextRequestAdapter } = await import(
    "next/dist/server/web/spec-extension/adapters/next-request"
  );
  const { PassThrough, Readable } = await import("node:stream");
  const upload = new PassThrough();
  upload.write('{"action":');
  // Last packet arrives later (GitHub payloads span several TCP packets).
  setTimeout(() => upload.end('"opened"}'), 50);
  const body = getCloneableBody(upload as never);
  const url = "http://localhost/api/hooks/00000000-0000-0000-0000-000000000000";
  const mwReq = new NextRequest(url, {
    method: "POST",
    body: Readable.toWeb(body.cloneBodyStream()) as ReadableStream,
    duplex: "half",
  } as never);
  try {
    await middleware(mwReq);
  } finally {
    void body.finalize(); // as next-server.js does
  }
  await new Promise((r) => setImmediate(r));
  const routeReq = NextRequestAdapter.fromNodeNextRequest(
    { method: "POST", url, body: upload, headers: {} } as never,
    new AbortController().signal,
  );
  assert.equal(await routeReq.text(), '{"action":"opened"}');
});
