import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { cache } from "react";
import { publicPagesService } from "@getrunbase/core/pages/public";
import { turnstileSiteKey } from "@getrunbase/core/pages/turnstile";
import { PAGE_HOST } from "../../p/[slug]/host";
import { PublicPage } from "./public-page";

const TOKEN = /^[A-Za-z0-9_-]{32,128}$/;

const info = cache((token: string) => publicPagesService.info(token));

// The token is the URL: never sent as a Referer, never indexed. The tab
// shows the page's own name, not the app's.
export async function generateMetadata({
  params,
}: {
  params: Promise<{ token: string }>;
}): Promise<Metadata> {
  const { token } = await params;
  const page = TOKEN.test(token) ? await info(token) : null;
  return {
    ...(page && { title: { absolute: page.name } }),
    referrer: "no-referrer",
    robots: { index: false, follow: false },
  };
}

// Public page (#203): anonymous visitors, no session read (the middleware
// strips the session cookie). The page state (published, public, kill
// switch, token) is checked by the bundle route and by every call.
export default async function PublicPageView({
  params,
}: {
  params: Promise<{ token: string }>;
}) {
  const { token } = await params;
  // Closed, revoked or unknown: a real 404 (same for every cause).
  if (!TOKEN.test(token) || !(await info(token))) notFound();
  return (
    <div className={`flex h-dvh flex-col ${PAGE_HOST}`}>
      <PublicPage token={token} siteKey={turnstileSiteKey()} />
    </div>
  );
}
