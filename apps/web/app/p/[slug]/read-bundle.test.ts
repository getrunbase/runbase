// Regression: a manual gzip body whose Content-Encoding header Next stripped
// reached the browser as raw bytes; the page then spun forever.
import { test } from "node:test";
import assert from "node:assert/strict";
import { gzipSync } from "node:zlib";
import { readBundle } from "./read-bundle";

const text = (e: unknown) => (e instanceof Error ? e.message : String(e));

test("readBundle: JSON body gives the bundle and css", async () => {
  const r = await readBundle(Response.json({ bundle: "B", css: "C" }), text);
  assert.deepEqual(r, { bundle: "B", css: "C" });
});

test("readBundle: raw gzip bytes reject with a readable error", async () => {
  const res = new Response(gzipSync(JSON.stringify({ bundle: "B" })), {
    headers: { "Content-Type": "application/json" },
  });
  await assert.rejects(
    readBundle(res, text),
    /Could not load the page code \(HTTP 200\)/,
  );
});

test("readBundle: server error item is shown", async () => {
  const res = Response.json(
    { error: { code: "pages.notFound", message: "Page not found: x" } },
    { status: 400 },
  );
  await assert.rejects(
    readBundle(res, (e) => (e as { message: string }).message),
    /Page not found: x/,
  );
});
