// Telegram connector: sends messages from a bot through the Bot API.
import { z } from "zod";
import { defineNode } from "@getrunbase/node-sdk";

export const sendMessage = defineNode({
  id: "telegram.send_message",
  label: "Send a Telegram message",
  description:
    "Sends a message from a Telegram bot to a chat. chatId is a numeric chat id or @channelusername. parseMode formats the text (MarkdownV2, HTML or Markdown).",
  auth: {
    apiKey: { label: "Telegram bot token", keyUrl: "https://t.me/BotFather" },
    domains: ["api.telegram.org"],
  },
  inputs: z.object({
    chatId: z.union([z.string().min(1), z.number().int()]),
    text: z.string().min(1).max(4096),
    parseMode: z.enum(["MarkdownV2", "HTML", "Markdown"]).optional(),
  }),
  outputs: z.object({ messageId: z.number() }),
  run: async ({ chatId, text, parseMode }, ctx) => {
    const token = ctx.apiKey.trim();
    if (!token)
      throw new Error(
        "Telegram bot token missing: pick the API key in the step",
      );
    // The token is part of the URL: never put the URL in an error message.
    const res = await ctx.fetch(
      `https://api.telegram.org/bot${token}/sendMessage`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          chat_id: chatId,
          text,
          ...(parseMode && { parse_mode: parseMode }),
        }),
      },
    );
    const body = await res.text().catch(() => "");
    if (!res.ok)
      throw new Error(`Telegram sendMessage failed (${res.status} ${body})`);
    const data = JSON.parse(body) as {
      ok: boolean;
      result?: { message_id: number };
    };
    if (!data.ok || typeof data.result?.message_id !== "number")
      throw new Error(`Telegram sendMessage failed (${res.status} ${body})`);
    return { messageId: data.result.message_id };
  },
});

export default [sendMessage];
