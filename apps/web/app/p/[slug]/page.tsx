import { notFound } from "next/navigation";
import { preload } from "react-dom";
import { pagesService } from "@getrunbase/core/pages";
import { getTenant } from "@/lib/tenant";
import { BuilderBar } from "./builder-bar";
import { LivePage } from "./live";
import { pageOr404 } from "./load";
import { showBadge } from "./badge";
import { PoweredBadge } from "./powered-badge";
import { PAGE_HOST } from "./host";
import { pageTitle } from "@/lib/page-title";
import { bundleUrl } from "@/lib/page-bundle-url";

// Readable objects (live updates), sent with the HTML rather than in the
// year-cached bundle payload.
function readableObjects(p: unknown): string[] {
  const o = (p as { objects?: unknown } | null)?.objects;
  return Array.isArray(o) ? o.filter((x) => typeof x === "string") : [];
}

export const generateMetadata = pageTitle("page");

// Page: multi-file TSX package rendered in the sandbox iframe. The
// builders get the draft / publish / history bar; `?draft=1`
// (or a never-published page) shows the draft. The slug is the id.
export default async function PageView({
  params,
  searchParams,
}: {
  params: Promise<{ slug: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { ctx, shot, role } = await getTenant({ shot: true });
  const builder = role === "owner" || role === "admin" || role === "member";
  const { slug } = await params;
  if (shot && shot.page !== slug) notFound();
  const { draft: draftParam } = await searchParams;
  const canDraft = builder || !!shot;
  const published = await pagesService.get(ctx, slug);
  const draft = canDraft && (draftParam === "1" || !published);
  const page = draft
    ? await pageOr404(pagesService.get(ctx, slug, { draft: true }))
    : await pageOr404(Promise.resolve(published));
  const bar = builder && !shot && (
    <BuilderBar
      id={page.id}
      current={page.currentVersion}
      draft={page.hasDraft}
      preview={draft}
      admin={role === "owner" || role === "admin"}
    />
  );
  // Versioned bundle URL, fetched while React hydrates (cached for a year).
  const src = bundleUrl(page.id, page);
  preload(src, { as: "fetch", crossOrigin: "anonymous" });
  const badge = await showBadge(ctx, { draft, shot: !!shot, builder });
  return (
    // No padding here: the page code owns its spacing, and the frame
    // fills the rest of the screen (no scrollbar when the content fits).
    <div className={PAGE_HOST}>
      {bar && <div className="px-4 pt-4 md:px-6">{bar}</div>}
      <LivePage
        // Remount on draft/live switch or new version: the frame loads its
        // bundle once per mount.
        key={`${draft}:${src}`}
        id={page.id}
        draft={draft}
        shot={!!shot}
        src={src}
        objects={readableObjects(page.permissions)}
      />
      {badge && <PoweredBadge />}
    </div>
  );
}
