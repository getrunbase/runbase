// Tailwind CSS compiled per component (app theme).
import { test } from "node:test";
import assert from "node:assert/strict";
import { componentCss } from "./component-css";

test("arbitrary classes, variants and theme tokens; nothing else", async () => {
  const css = await componentCss([
    `<div className="bg-[#0f0] grid-cols-[1fr_2fr] dark:bg-primary hover:underline" />`,
  ]);
  assert.match(css, /\.bg-\\\[\\#0f0\\\]/);
  assert.match(css, /grid-template-columns: 1fr 2fr/);
  assert.match(css, /\.dark\\:bg-primary:is\(\.dark \*\)/);
  assert.match(css, /background-color: var\(--primary\)/);
  assert.match(css, /hover\\:underline:hover/);
  assert.doesNotMatch(css, /\.text-red-500/);
  assert.doesNotMatch(css, /\.p-4\b/);
});

test("same sources: CSS served from the cache, other sources rebuilt", async () => {
  const src = [`<div className="p-7 text-primary" />`];
  const t0 = performance.now();
  const first = await componentCss(src);
  const cold = performance.now() - t0;
  const t1 = performance.now();
  assert.equal(await componentCss([...src]), first);
  const warm = performance.now() - t1;
  assert.ok(warm <= cold, `cached ${warm}ms vs ${cold}ms`);
  assert.match(await componentCss([`<div className="m-9" />`]), /\.m-9/);
});
