// Telegram connector against a simulated fetch (no network call).
import { test } from "node:test";
import assert from "node:assert/strict";
import { sendMessage } from "./index";

type Call = { url: string; method: string; body: string };
function mock(status: number, body: unknown) {
  const calls: Call[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    calls.push({
      url: String(input),
      method: init?.method ?? "GET",
      body: String(init?.body ?? ""),
    });
    return new Response(
      typeof body === "string" ? body : JSON.stringify(body),
      { status },
    );
  };
  return { calls, fetch };
}
const secrets = { TELEGRAM_BOT_TOKEN: "123:abc" };
const sent = { ok: true, result: { message_id: 42 } };

test("telegram.send_message: posts the message and returns its id", async () => {
  const { calls, fetch } = mock(200, sent);
  const r = await sendMessage.execute(
    { chatId: 1001, text: "Hi" },
    { fetch, secrets },
  );
  assert.deepEqual(r, { branch: "ok", output: { messageId: 42 } });
  assert.equal(
    calls[0]!.url,
    "https://api.telegram.org/bot123:abc/sendMessage",
  );
  assert.equal(calls[0]!.method, "POST");
  assert.deepEqual(JSON.parse(calls[0]!.body), { chat_id: 1001, text: "Hi" });
});

test("telegram.send_message: forwards parseMode and a @channel chat id", async () => {
  const { calls, fetch } = mock(200, sent);
  await sendMessage.execute(
    { chatId: "@news", text: "<b>Hi</b>", parseMode: "HTML" },
    { fetch, secrets },
  );
  assert.deepEqual(JSON.parse(calls[0]!.body), {
    chat_id: "@news",
    text: "<b>Hi</b>",
    parse_mode: "HTML",
  });
});

test("telegram.send_message: a Telegram error is surfaced without the token", async () => {
  const error = {
    ok: false,
    error_code: 400,
    description: "Bad Request: chat not found",
  };
  const { fetch } = mock(400, error);
  await assert.rejects(
    sendMessage.execute({ chatId: 1, text: "y" }, { fetch, secrets }),
    (e: Error) =>
      /Telegram sendMessage failed \(400 .*chat not found/.test(e.message) &&
      !e.message.includes("123:abc"),
  );
});

test("telegram.send_message: ok:false in a 200 response is an error", async () => {
  const { fetch } = mock(200, { ok: false, description: "odd" });
  await assert.rejects(
    sendMessage.execute({ chatId: 1, text: "y" }, { fetch, secrets }),
    /Telegram sendMessage failed \(200 .*odd/,
  );
});

test("telegram.send_message: a missing token is reported before any call", async () => {
  const { calls, fetch } = mock(200, sent);
  await assert.rejects(
    sendMessage.execute({ chatId: 1, text: "y" }, { fetch }),
    /TELEGRAM_BOT_TOKEN is not set/,
  );
  assert.equal(calls.length, 0);
});

test("telegram.send_message: manifest (secret, domain, required input)", async () => {
  const m = sendMessage.manifest();
  assert.deepEqual(m.auth, {
    secrets: ["TELEGRAM_BOT_TOKEN"],
    domains: ["api.telegram.org"],
  });
  await assert.rejects(sendMessage.execute({ text: "y" }), /invalid input/);
  await assert.rejects(
    sendMessage.execute({ chatId: 1, text: "x".repeat(4097) }),
    /invalid input/,
  );
});
