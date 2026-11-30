import assert from "node:assert/strict";
import { test } from "node:test";
import { htmlToText } from "./html-text";

test("htmlToText drops tags and keeps link text", () => {
  assert.equal(
    htmlToText('Use <b>bold</b> and <a href="https://x.io">the docs</a>.'),
    "Use bold and the docs.",
  );
  assert.equal(htmlToText("<code>maxItems</code>"), "maxItems");
});

test("htmlToText turns <br> and block ends into line breaks", () => {
  assert.equal(htmlToText("one<br>two<br/>three"), "one\ntwo\nthree");
  assert.equal(htmlToText("<p>a</p><p>b</p>"), "a\nb");
  assert.equal(htmlToText("a<br><br><br><br>b"), "a\n\nb");
});

test("htmlToText decodes basic entities", () => {
  assert.equal(
    htmlToText("a &amp; b &lt;c&gt; &quot;d&quot; &#39;e&#x27;"),
    "a & b <c> \"d\" 'e'",
  );
  assert.equal(htmlToText("&unknown;"), "&unknown;");
});

test("htmlToText leaves plain text untouched", () => {
  assert.equal(htmlToText("Max results (1-100)"), "Max results (1-100)");
});
