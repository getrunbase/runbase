import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { PAGE_HOST } from "../../p/[slug]/host";
import { PublicPage } from "./public-page";

const TOKEN = /^[A-Za-z0-9_-]{32,128}$/;

// The token is the URL: never sent as a Referer, never indexed.
export const metadata: Metadata = {
  referrer: "no-referrer",
  robots: { index: false, follow: false },
};

// Public page (#203): anonymous visitors, no session read (the middleware
// strips the session cookie). The page state (published, public, kill
// switch, token) is checked by the bundle route and by every call.
export default async function PublicPageView({
  params,
}: {
  params: Promise<{ token: string }>;
}) {
  const { token } = await params;
  if (!TOKEN.test(token)) notFound();
  return (
    <div className={PAGE_HOST}>
      <PublicPage token={token} />
    </div>
  );
}
