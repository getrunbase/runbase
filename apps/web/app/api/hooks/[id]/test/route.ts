// Webhook test URL: same processing as the live URL, but events, records
// and runs are flagged test (workspace.purge_test). Capped read.
import { checkWebhookMapping } from "@getrunbase/core/triggers";
import { receiveWebhook } from "@getrunbase/core/webhooks";
import {
  BodyTooLarge,
  guardPublicRoute,
  readBounded,
  tooLarge,
} from "@/lib/request-limits";

export async function POST(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
) {
  const { id } = await params;
  let body: string;
  // Not behind the middleware (see middleware.ts matcher): 413/429 here,
  // before the body is read.
  const refused = await guardPublicRoute(req, "hooks");
  if (refused) return refused;
  try {
    body = await readBounded(req);
  } catch (e) {
    if (e instanceof BodyTooLarge) return tooLarge();
    throw e;
  }
  const res = await receiveWebhook(id, body, Object.fromEntries(req.headers), {
    test: true,
    check: checkWebhookMapping,
  });
  return Response.json(res.body, { status: res.status });
}
