import { test } from "node:test";
import assert from "node:assert/strict";
import { bundleCacheHeaders, bundleUrl, fullTag, isTag } from "./page-bundle-url";

const page = { version: 3, files: { "index.tsx": "x" }, entry: "index.tsx" };
const id = "a464222d-223c-4d23-ac21-928019244fbf";

test("bundle URL: versioned, valid tag, stable", () => {
  const url = bundleUrl(id, page);
  assert.match(url, new RegExp(`^/p/${id}/bundle/v3-[0-9a-f]{16}-`));
  assert.equal(url, bundleUrl(id, page));
  assert.ok(isTag(fullTag(page)));
  assert.ok(isTag(fullTag({ ...page, version: null })));
  assert.ok(fullTag({ ...page, version: null }).startsWith("d-"));
  assert.notEqual(fullTag(page), fullTag({ ...page, files: { "index.tsx": "y" } }));
  for (const bad of ["", "v1", "x-0123456789abcdef-b", "v1-0123456789abcdef-../x"])
    assert.equal(isTag(bad), false, bad);
});

test("cache headers: immutable and private only for the current tag", () => {
  const h = bundleCacheHeaders("v1-abc", true);
  assert.equal(h["Cache-Control"], "private, max-age=31536000, immutable");
  assert.equal(h.ETag, '"v1-abc"');
  assert.deepEqual(bundleCacheHeaders("v1-abc", false), { "Cache-Control": "no-store" });
});
