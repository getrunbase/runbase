import { AppError } from "@getrunbase/core/app-error";
import { publicPagesService } from "@getrunbase/core/pages/public";
import { componentCss } from "@/lib/component-css";
import { actionError } from "@/lib/action-error";
import { visitorError } from "@/lib/public-gateway";

// Published package of a public page (#203). Anonymous: the URL token is
// the only credential, the session is never read (the middleware strips
// it). Not cached, so the kill switch and a revoked token apply at once.
export async function GET(
  _req: Request,
  { params }: { params: Promise<{ token: string }> },
) {
  const { token } = await params;
  const headers = { "Cache-Control": "no-store" };
  try {
    const { bundle, sources } = await publicPagesService.bundle(token);
    return Response.json(
      { bundle, css: await componentCss(sources) },
      { headers },
    );
  } catch (e) {
    if (!(e instanceof AppError)) console.error("public bundle failed", e);
    const err = visitorError(e);
    return Response.json(
      { error: actionError(err) },
      {
        status: err.code === "pages.publicUnavailable" ? 404 : 500,
        headers,
      },
    );
  }
}
