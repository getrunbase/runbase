import { readFileSync } from "node:fs";
import { join } from "node:path";
import { bundleTag } from "@getrunbase/core/pages";

// App build: the Tailwind CSS served with a bundle depends on it, so a
// deploy changes every URL. Dev has no BUILD_ID: one per process.
let build: string | undefined;
const buildId = () =>
  (build ??= (() => {
    try {
      return readFileSync(join(process.cwd(), ".next/BUILD_ID"), "utf8")
        .trim()
        .replace(/[^A-Za-z0-9_-]/g, "")
        .slice(0, 24);
    } catch {
      return `dev${process.pid}`;
    }
  })());

type Taggable = Parameters<typeof bundleTag>[0];
export const fullTag = (p: Taggable) => `${bundleTag(p)}-${buildId()}`;
export const bundleUrl = (id: string, p: Taggable) =>
  `/p/${id}/bundle/${fullTag(p)}`;

const TAG = /^(v\d{1,9}|d)-[0-9a-f]{16}-[A-Za-z0-9_-]{1,24}$/;
export const isTag = (t: string) => TAG.test(t);

// Immutable for the matching tag. `private`: the response is behind auth,
// shared caches (CDN, proxy) must not keep it.
export function bundleCacheHeaders(
  tag: string,
  current: boolean,
): Record<string, string> {
  return current
    ? {
        "Cache-Control": "private, max-age=31536000, immutable",
        ETag: `"${tag}"`,
      }
    : { "Cache-Control": "no-store" };
}
