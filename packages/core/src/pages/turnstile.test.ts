// Unit test: Turnstile checks of writing public functions (no network).
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import {
  assertCaptcha,
  needsCaptcha,
  setCaptchaVerifier,
  turnstileSiteKey,
  writesData,
} from "./turnstile";

afterEach(() => setCaptchaVerifier(undefined));

const code = (e: unknown) => (e as { code?: string }).code;

test("writesData: records or events write", () => {
  assert.equal(writesData({}), false);
  assert.equal(writesData({ permissions: { records: "read" } }), false);
  assert.equal(writesData({ permissions: { records: "write" } }), true);
  assert.equal(writesData({ permissions: { events: "write" } }), true);
});

test("needsCaptcha: writes, outbound HTTP or secrets", () => {
  assert.equal(needsCaptcha({ permissions: { records: "read" } }), false);
  assert.equal(needsCaptcha({ permissions: { domains: [], secrets: [] } }), false);
  assert.equal(needsCaptcha({ permissions: { events: "write" } }), true);
  assert.equal(needsCaptcha({ permissions: { domains: ["api.x.io"] } }), true);
  assert.equal(needsCaptcha({ permissions: { secrets: ["KEY"] } }), true);
});

test("assertCaptcha: disabled without keys, no token needed", async () => {
  setCaptchaVerifier(null);
  await assertCaptcha(undefined);
  await assertCaptcha("t");
});

test("turnstileSiteKey: only when the secret is set too", () => {
  const env = { ...process.env };
  try {
    process.env.TURNSTILE_SITE_KEY = "site";
    delete process.env.TURNSTILE_SECRET_KEY;
    assert.equal(turnstileSiteKey(), undefined);
    process.env.TURNSTILE_SECRET_KEY = "secret";
    assert.equal(turnstileSiteKey(), "site");
  } finally {
    process.env.TURNSTILE_SITE_KEY = env.TURNSTILE_SITE_KEY;
    process.env.TURNSTILE_SECRET_KEY = env.TURNSTILE_SECRET_KEY;
    if (env.TURNSTILE_SITE_KEY === undefined) delete process.env.TURNSTILE_SITE_KEY;
    if (env.TURNSTILE_SECRET_KEY === undefined) delete process.env.TURNSTILE_SECRET_KEY;
  }
});

test("assertCaptcha: token required, verified with the ip", async () => {
  const seen: unknown[] = [];
  setCaptchaVerifier(async (t, ip) => (seen.push([t, ip]), t === "good"));
  for (const t of [undefined, "", 3, "x".repeat(2049)])
    await assert.rejects(assertCaptcha(t), (e) =>
      code(e) === "pages.captchaRequired" ? true : assert.fail(String(e)),
    );
  await assert.rejects(assertCaptcha("bad", "1.2.3.4"), (e) =>
    code(e) === "pages.captchaFailed" ? true : assert.fail(String(e)),
  );
  await assertCaptcha("good", "1.2.3.4");
  assert.deepEqual(seen, [
    ["bad", "1.2.3.4"],
    ["good", "1.2.3.4"],
  ]);
});
