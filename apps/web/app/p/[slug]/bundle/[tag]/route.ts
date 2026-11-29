import { unstable_rethrow } from "next/navigation";
import { AppError } from "@getrunbase/core/app-error";
import { pagesService } from "@getrunbase/core/pages";
import { componentCss } from "@/lib/component-css";
import { actionError } from "@/lib/action-error";
import { id as idSchema, parseInput } from "@/lib/action-input";
import { assertShot, getTenant } from "@/lib/tenant";
import { bundleCacheHeaders, fullTag, isTag } from "@/lib/page-bundle-url";

// Compiled page package (bundle, Tailwind CSS) at an
// immutable URL: /p/<id>/bundle/<tag>, tag = version (or draft) + sources +
// compiler + app build. Same auth as the page (session or capture token);
// the browser caches it for a year. A stale tag still gets the current
// bundle, but uncached. Readable objects are not in this payload: they come
// with the page HTML, so a permission change never waits on this cache.
export async function GET(
  req: Request,
  { params }: { params: Promise<{ slug: string; tag: string }> },
) {
  const { slug, tag } = await params;
  try {
    parseInput(idSchema, slug);
    if (!isTag(tag)) return Response.json({}, { status: 404 });
    const draft = tag.startsWith("d-");
    const { ctx, shot, role } = await getTenant({ shot: true });
    assertShot(shot, slug);
    // Same rule as page.tsx: draft code only for builders or a capture.
    const builder = role === "owner" || role === "admin" || role === "member";
    if (draft && !builder && !shot)
      return Response.json(
        {},
        { status: 404, headers: { "Cache-Control": "no-store" } },
      );
    const page = await pagesService.get(ctx, slug, { draft });
    if (!page)
      return Response.json(
        {},
        { status: 404, headers: { "Cache-Control": "no-store" } },
      );
    const current = fullTag(page);
    const headers = bundleCacheHeaders(current, current === tag);
    if (current === tag && req.headers.get("if-none-match") === headers.ETag)
      return new Response(null, { status: 304, headers });
    const { bundle, sources } = await pagesService.bundle(ctx, slug, {
      draft,
    });
    const body = JSON.stringify({
      bundle,
      css: await componentCss(sources),
    });
    // Plain body. Never gzip by hand: Next strips a manual Content-Encoding
    // header, so browsers got raw gzip bytes. Compression belongs to the
    // reverse proxy / CDN in front of `next start`.
    return new Response(body, {
      headers: {
        ...headers,
        "Content-Type": "application/json",
      },
    });
  } catch (e) {
    unstable_rethrow(e);
    if (!(e instanceof AppError)) throw e;
    return Response.json(
      { error: actionError(e) },
      { status: 400, headers: { "Cache-Control": "no-store" } },
    );
  }
}
