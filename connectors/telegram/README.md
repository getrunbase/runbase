# Telegram automations with Runbase

Get the moments that matter on your phone: a new signup, a failed run, a big order. Runbase sends them from your own Telegram bot to a chat, a group or a channel, as they happen.

## Triggers and actions

Telegram is an action in Runbase. The workflow starts from a new or updated record, a schedule, an inbound webhook or an approval step, and Telegram is where the result is announced.

**Send a Telegram message** (`telegram.send_message`). Sends a message from your bot and returns the id of the sent message.

| Input       | Required | Description                                                                                                           |
| ----------- | -------- | --------------------------------------------------------------------------------------------------------------------- |
| `chatId`    | yes      | Numeric chat id (for example `123456789` or `-1001234567890` for a group) or `@channelusername` for a public channel. |
| `text`      | yes      | The message, 1 to 4096 characters.                                                                                    |
| `parseMode` | no       | `MarkdownV2`, `HTML` or `Markdown` to format the text.                                                                |

The step only talks to `api.telegram.org`. API errors are shown in the run with Telegram's status and description, never with your bot token.

Runbase does not receive Telegram messages today. To react to Telegram events, point the bot's webhook at a Runbase inbound webhook (`webhooks.create` + `trigger.webhook`).

## Connect your bot

1. In Telegram, open [@BotFather](https://t.me/BotFather), send `/newbot` and follow the steps. BotFather replies with a token like `123456789:AA...`.
2. In the Telegram step, open the **Telegram bot token** field and pick the secret that holds the token, or create one there. Name it as you like, for example `Support bot`. Agents set the same field through MCP with the secret name.
3. Find the chat id:
   - for yourself: send any message to your bot, then open `https://api.telegram.org/bot<token>/getUpdates` and read `message.chat.id`;
   - for a group: add the bot to the group, send a message there and read the id the same way (group ids start with `-`);
   - for a public channel: add the bot as an administrator and use `@channelusername`.

A bot can only write to chats where it was started or added. Keep the token in a secret: anyone who has it can control your bot.

## FAQ

**Can it post to several chats?**
Yes. Use a different `chatId` in each step, with the same bot.

**Why does Telegram answer "chat not found"?**
The bot has not been started in that chat, or it is not a member or admin of the group or channel.

**Is Runbase open source?**
Yes. You can self-host it, and your messages then go straight from your servers to Telegram.
