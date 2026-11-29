import { appError } from "@getrunbase/core/app-error";

// Body of /p/<id>/bundle/<tag>. Anything unreadable (not JSON, raw gzip
// bytes, no bundle) throws, so the page shows an error instead of spinning.
export async function readBundle(
  res: Response,
  errorText: (e: unknown) => string,
): Promise<{ bundle: string; css?: string }> {
  const body = (await res.json().catch(() => null)) as {
    bundle?: unknown;
    css?: unknown;
    error?: unknown;
  } | null;
  if (!res.ok && body?.error) throw new Error(errorText(body.error));
  if (!res.ok || typeof body?.bundle !== "string")
    throw new Error(
      errorText(
        appError(
          "web.pageBundleLoad",
          "Could not load the page code (HTTP {status})",
          { status: res.status },
        ),
      ),
    );
  return {
    bundle: body.bundle,
    css: typeof body.css === "string" ? body.css : undefined,
  };
}
