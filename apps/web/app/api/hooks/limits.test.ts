// Public route limits: 413, 429, invalid signature
// refused without decryption, ingestion JSON parsed after authentication.
// Requires DATABASE_URL and REDIS_URL.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { NextRequest } from "next/server";
import { unstable_doesMiddlewareMatch } from "next/experimental/testing/server";
import { secretsService } from "@getrunbase/core/secrets";
import { webhooksService } from "@getrunbase/core/webhooks";
import { clientIp } from "@/lib/request-limits";
import { config, middleware } from "../../../middleware";
import { POST as ingestOne } from "../ingest/[workspace]/[object]/route";
import { owner, sql } from "../mcp/test-client";
import { POST as hook } from "./[id]/route";

after(() => setImmediate(() => process.exit(0)));

// Body sent as a stream (chunked, no Content-Length).
const streamed = (url: string, size: number, headers: HeadersInit = {}) =>
  new Request(url, {
    method: "POST",
    headers,
    body: new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode("x".repeat(size)));
        c.close();
      },
    }),
    duplex: "half",
  } as RequestInit);

// Random test IP: Redis counters outlive a run (2 min), keep tests apart.
const testIp = () => `203.0.113.${Math.floor(Math.random() * 250)}`;
const fwd = (ip: string) => ({ "x-forwarded-for": `198.51.100.9, ${ip}` });

// Read on every call by lib/request-limits.
process.env.BODY_MAX_BYTES = "1024";
process.env.IP_RATE_HOOKS = "3";
process.env.IP_RATE_INGEST = "3";
process.env.IP_RATE_MCP = "3";
process.env.TRUSTED_PROXY_HOPS = "1";

test("hooks: body too large -> 413; missing signature -> 401 without decrypting", async () => {
  const ctx = await owner();
  await secretsService.set(ctx, "HOOK_SECRET", "k");
  const h = await webhooksService.create(ctx, {
    name: "lim",
    eventType: "lim.event",
    secretName: "HOOK_SECRET",
    config: { format: "hmac", header: "x-sig" } as never,
  });
  const params = { params: Promise.resolve({ id: h.id }) };
  const big = await hook(
    streamed("http://x/api/hooks/" + h.id, 2048, fwd(testIp())),
    params,
  );
  assert.equal(big.status, 413);

  // Secret deleted: an unsigned call stays 401 (refused before any
  // decryption), not 500 "Secret missing".
  await sql`delete from secrets where workspace_id = ${ctx.workspaceId}`;
  const unsigned = await hook(
    new Request("http://x/api/hooks/" + h.id, {
      method: "POST",
      body: "{}",
      headers: fwd(testIp()),
    }),
    params,
  );
  assert.equal(unsigned.status, 401);
  // Signed (header present): the secret is then read.
  const signed = await hook(
    new Request("http://x/api/hooks/" + h.id, {
      method: "POST",
      body: "{}",
      headers: { "x-sig": "abc", ...fwd(testIp()) },
    }),
    params,
  );
  assert.equal(signed.status, 500);
});

test("ingest: body too large -> 413; invalid JSON without key -> 401", async () => {
  const params = {
    params: Promise.resolve({ workspace: crypto.randomUUID(), object: "o" }),
  };
  const big = await ingestOne(
    streamed("http://x/api/ingest/w/o", 4096, fwd(testIp())),
    params,
  );
  assert.equal(big.status, 413);
  const anon = await ingestOne(
    new Request("http://x/api/ingest/w/o", {
      method: "POST",
      body: "{nope",
      headers: fwd(testIp()),
    }),
    params,
  );
  assert.equal(anon.status, 401);
});

test("hooks route: per-IP burst -> 429 + Retry-After before the body is read; Content-Length > max -> 413", async () => {
  const ip = testIp();
  const params = { params: Promise.resolve({ id: crypto.randomUUID() }) };
  const call = (headers: Record<string, string> = {}) =>
    hook(
      new Request(`http://x/api/hooks/${crypto.randomUUID()}`, {
        method: "POST",
        body: "{}",
        headers: { ...fwd(ip), ...headers },
      }),
      params,
    );
  const codes = [];
  for (let i = 0; i < 3; i++) codes.push((await call()).status);
  // Unknown webhook: not 429 while under the limit.
  assert.ok(
    codes.every((c) => c !== 429),
    String(codes),
  );
  const res = await call();
  assert.equal(res.status, 429);
  assert.ok(Number(res.headers.get("retry-after")) >= 1);
  assert.match((await res.json()).error, /^Too many requests: retry in \d+ s$/);
  const big = await hook(
    new Request("http://x/api/hooks/x", {
      method: "POST",
      body: "{}",
      headers: { "content-length": "4096", "x-forwarded-for": "192.0.2.78" },
    }),
    params,
  );
  assert.equal(big.status, 413);
  assert.equal((await big.json()).error, "Payload too large (max 1024 bytes)");
});

test("ingest route: per-IP burst -> 429 before authentication; Content-Length > max -> 413", async () => {
  const ip = testIp();
  const params = {
    params: Promise.resolve({ workspace: crypto.randomUUID(), object: "o" }),
  };
  const call = (headers: Record<string, string> = {}) =>
    ingestOne(
      new Request("http://x/api/ingest/w/o", {
        method: "POST",
        body: "{}",
        headers: { ...fwd(ip), ...headers },
      }),
      params,
    );
  const codes = [];
  for (let i = 0; i < 3; i++) codes.push((await call()).status);
  assert.deepEqual(codes, [401, 401, 401]);
  const res = await call();
  assert.equal(res.status, 429);
  assert.ok(Number(res.headers.get("retry-after")) >= 1);
  const big = await ingestOne(
    new Request("http://x/api/ingest/w/o", {
      method: "POST",
      body: "{}",
      headers: { "content-length": "4096", "x-forwarded-for": "192.0.2.79" },
    }),
    params,
  );
  assert.equal(big.status, 413);
});

test("middleware: skips hooks and ingest (body never teed), still guards MCP and auth", () => {
  const m = (url: string) => unstable_doesMiddlewareMatch({ config, url });
  assert.equal(m("/api/hooks/abc"), false);
  assert.equal(m("/api/hooks/abc/test"), false);
  assert.equal(m("/api/ingest/w/o"), false);
  assert.equal(m("/api/ingest/w/o/batch"), false);
  assert.equal(m("/api/mcp"), true);
  assert.equal(m("/api/auth/sign-in/email"), true);
  assert.equal(m("/login"), true);
});

test("middleware: per-IP burst on MCP -> 429 + Retry-After; Content-Length > max -> 413", async () => {
  const ip = testIp();
  const req = (headers: Record<string, string> = {}) =>
    new NextRequest("http://x/api/mcp", {
      method: "POST",
      headers: { ...fwd(ip), ...headers },
    });
  const codes = [];
  for (let i = 0; i < 3; i++) codes.push((await middleware(req())).status);
  assert.deepEqual(codes, [200, 200, 200]);
  const res = await middleware(req());
  assert.equal(res.status, 429);
  assert.ok(Number(res.headers.get("retry-after")) >= 1);
  // Other IP: not limited.
  const other = await middleware(
    new NextRequest("http://x/api/mcp", {
      method: "POST",
      headers: { "x-forwarded-for": "192.0.2.77" },
    }),
  );
  assert.equal(other.status, 200);
  const big = await middleware(
    new NextRequest("http://x/api/mcp", {
      method: "POST",
      headers: { "content-length": "4096", "x-forwarded-for": "192.0.2.80" },
    }),
  );
  assert.equal(big.status, 413);
});

test("clientIp: X-Forwarded-For read according to the number of trusted proxies", () => {
  const h = new Headers({ "x-forwarded-for": "6.6.6.6, 1.2.3.4, 10.0.0.2" });
  // One proxy (Caddy): its entry, on the right, is the client IP.
  assert.equal(clientIp(h, 1), "10.0.0.2");
  assert.equal(clientIp(h, 2), "1.2.3.4");
  // The entry forged by the client (on the left) is never used.
  assert.notEqual(clientIp(h, 1), "6.6.6.6");
  assert.equal(clientIp(new Headers(), 1), "unknown");
});
