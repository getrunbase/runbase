// page.publish { public } (#203): an admin opens a published page to
// visitors, pauses it (kill switch), rotates and revokes its URL token.
// Requires DATABASE_URL and REDIS_URL.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { hashPublicToken } from "@getrunbase/core/pages/public";
import { client, owner, raw } from "./test-client";

after(() => setImmediate(() => process.exit(0)));

const tsx = "export default () => <p>hi</p>;";

test("page.publish public: closed by default, open, pause, rotate, revoke", async () => {
  const ctx = await owner();
  const call = client(ctx);
  const page = await call("page.create", {
    name: "Public form",
    files: { "index.tsx": tsx },
    publish: true,
  });
  // Without the flags: no public block, page stays private.
  const plain = await call("page.publish", { id: page.id, force: true });
  assert.equal(plain.public, undefined);

  const opened = await call("page.publish", {
    id: page.id,
    force: true,
    public: true,
  });
  assert.equal(opened.public.enabled, true);
  assert.match(opened.public.url, /^\/public\/[A-Za-z0-9_-]{32,}$/);
  const token = opened.public.url.slice("/public/".length);
  assert.equal(hashPublicToken(token).length, 64);

  // Reopening keeps the same URL: no token returned again.
  const again = await call("page.publish", { id: page.id, public: true });
  assert.equal(again.public.url, undefined);

  const paused = await call("page.publish", { id: page.id, public: false });
  assert.deepEqual(
    { enabled: paused.public.enabled, hasToken: paused.public.hasToken },
    { enabled: false, hasToken: true },
  );

  const rotated = await call("page.publish", {
    id: page.id,
    public: true,
    rotateToken: true,
  });
  assert.ok(rotated.public.url);
  assert.notEqual(rotated.public.url, opened.public.url);

  const revoked = await call("page.publish", {
    id: page.id,
    revokeToken: true,
  });
  assert.deepEqual(
    { enabled: revoked.public.enabled, hasToken: revoked.public.hasToken },
    { enabled: false, hasToken: false },
  );
  // A raw call proves the tool answers without error on a revoked page.
  const status = await raw(ctx)("page.publish", { id: page.id });
  assert.ok(status);
});
