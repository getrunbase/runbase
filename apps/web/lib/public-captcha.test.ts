import assert from "node:assert/strict";
import { test } from "node:test";
import { callWithCaptcha, needsCaptchaRetry, type GatewayReply } from "./public-captcha";

const err = (code: string): GatewayReply => ({
  ok: false,
  body: { error: { code, message: code } },
});

function sender(replies: GatewayReply[]) {
  const sent: (string | undefined)[] = [];
  return {
    sent,
    send: async (c?: string) => (sent.push(c), replies.shift()!),
  };
}

test("captcha disabled: one call, never a token", async () => {
  const s = sender([err("pages.captchaRequired")]);
  const r = await callWithCaptcha(s.send, null);
  assert.deepEqual(s.sent, [undefined]);
  assert.equal(needsCaptchaRetry(r), true);
});

test("captcha enabled: no token asked when the function needs none", async () => {
  const s = sender([{ ok: true, body: { result: 1 } }]);
  let asked = 0;
  const r = await callWithCaptcha(s.send, async () => (asked++, "t"));
  assert.equal(asked, 0);
  assert.deepEqual(r.body, { result: 1 });
});

test("captcha enabled: required or failed, retries once with a fresh token", async () => {
  for (const code of ["pages.captchaRequired", "pages.captchaFailed"]) {
    const s = sender([err(code), { ok: true, body: { result: 2 } }]);
    const r = await callWithCaptcha(s.send, async () => "fresh");
    assert.deepEqual(s.sent, [undefined, "fresh"]);
    assert.deepEqual(r.body, { result: 2 });
  }
});

test("captcha enabled: other errors and a failed challenge are not retried", async () => {
  const s = sender([err("pages.publicCallFailed")]);
  await callWithCaptcha(s.send, async () => assert.fail("no token"));
  assert.deepEqual(s.sent, [undefined]);
  const s2 = sender([err("pages.captchaRequired")]);
  await assert.rejects(
    callWithCaptcha(s2.send, async () => {
      throw new Error("challenge");
    }),
    /challenge/,
  );
  assert.deepEqual(s2.sent, [undefined]);
});
