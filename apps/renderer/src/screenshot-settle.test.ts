// Render wait for page captures: code blocks and skeletons.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Window } from "happy-dom";
import { blockErrors, codeErrors, pageSettled } from "./screenshot";

test("capture: waits for code blocks and skeletons, reads errors", () => {
  const doc = new Window().document as unknown as Document;
  doc.body.innerHTML = `<div data-code-block="a" data-code-state="loading"></div>`;
  assert.equal(pageSettled(doc), false);
  doc.body.innerHTML = `<div data-code-block="a" data-code-state="ready"></div><div data-slot="skeleton"></div>`;
  assert.equal(pageSettled(doc), false);
  doc.body.innerHTML = `<div data-code-block="a" data-code-state="error" data-code-error="boom"></div>`;
  assert.equal(pageSettled(doc), true);
  assert.deepEqual(codeErrors(doc), ["component a: boom"]);
});

test("capture: reads kit block errors shown by the page code", () => {
  const doc = new Window().document as unknown as Document;
  doc.body.innerHTML = `<div data-state="open"></div><div role="alert" data-state="error"><div>Something went wrong</div><div>object not allowed: o</div></div>`;
  assert.deepEqual(blockErrors(doc), [
    "block error: Something went wrong: object not allowed: o",
  ]);
});
