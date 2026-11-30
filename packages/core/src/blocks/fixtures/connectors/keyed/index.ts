// Test connector: API key node, no real network. Echoes what it got from
// ctx.apiKey (length and first letters) to check the core resolution.
import { z } from "zod";
import { defineNode } from "@getrunbase/node-sdk";

export default defineNode({
  id: "keyed.whoami",
  label: "Who am I",
  auth: { apiKey: { label: "Keyed token", keyUrl: "https://keyed.test/keys" } },
  sideEffect: false,
  inputs: z.object({ pick: z.string().optional() }),
  outputs: z.object({ len: z.number(), head: z.string() }),
  options: {
    pick: async (_input, ctx) => [
      { value: ctx.apiKey.slice(0, 2), label: "head" },
    ],
  },
  run: async (_input, ctx) => ({
    len: ctx.apiKey.length,
    head: ctx.apiKey.slice(0, 2),
  }),
});
