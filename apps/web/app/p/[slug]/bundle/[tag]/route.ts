import { gzipSync } from "node:zlib";
import { unstable_rethrow } from "next/navigation";
import { AppError } from "@getrunbase/core/app-error";
import { pagesService } from "@getrunbase/core/pages";
import { componentCss } from "@/lib/component-css";
import { actionError } from "@/lib/action-error";
import { id as idSchema, parseInput } from "@/lib/action-input";
import { assertShot, getTenant } from "@/lib/tenant";
import { bundleCacheHeaders, fullTag, isTag } from "@/lib/page-bundle-url";

// Compiled page package (bundle, Tailwind CSS, readable objects) at an
// immutable URL: /p/<id>/bundle/<tag>, tag = version (or draft) + sources +
// compiler + app build. Same auth as the page (session or capture token);
// the browser caches it for a year. A stale tag still gets the current
// bundle, but uncached.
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
    const { bundle, sources, objects } = await pagesService.bundle(ctx, slug, {
      draft,
    });
    const body = JSON.stringify({
      bundle,
      objects,
      css: await componentCss(sources),
    });
    // Route handlers are not compressed by Next: gzip here when accepted.
    if (/\bgzip\b/.test(req.headers.get("accept-encoding") ?? ""))
      return new Response(gzipSync(body), {
        headers: {
          ...headers,
          "Content-Type": "application/json",
          "Content-Encoding": "gzip",
          Vary: "Accept-Encoding",
        },
      });
    return new Response(body, {
      headers: {
        ...headers,
        "Content-Type": "application/json",
        Vary: "Accept-Encoding",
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
