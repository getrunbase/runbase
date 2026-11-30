"use client";
// Public page frame (#203): the page package runs in the same sandboxed
// iframe as /p/[slug] (sandbox="allow-scripts", never allow-same-origin).
// The visitor holds no rights: the only relayed SDK call is
// `call(name, input)` to a public function, through the anonymous gateway.
import { useMemo } from "react";
import { toast } from "sonner";
import { Toaster } from "@/components/ui/sonner";
import { appError } from "@getrunbase/core/app-error";
import { useErrorText } from "@/lib/error-text";
import { CodeFrame, type CodeHost } from "../../p/[slug]/code-frame";
import { readBundle } from "../../p/[slug]/read-bundle";

export function PublicPage({ token }: { token: string }) {
  const errorText = useErrorText();
  const host = useMemo<CodeHost>(
    () => ({
      screen: true,
      public: true,
      toast: (level, text) =>
        level === "info" ? toast(text) : toast[level](text),
      bundle: async () => ({
        ...(await readBundle(
          await fetch(`/public/${encodeURIComponent(token)}/bundle`, { credentials: "omit" }),
          errorText,
        )),
        objects: [],
      }),
      call: async (_, c) => {
        // The runtime relays `call(name, input)` as the `fn` method.
        const args = c.args as { name?: unknown; input?: unknown } | null;
        if (c.method !== "fn" || !args || typeof args !== "object")
          throw new Error(
            errorText(
              appError(
                "pages.publicSdkDenied",
                "Only public functions can be called from a public page",
              ),
            ),
          );
        const res = await fetch("/api/public/call", {
          method: "POST",
          credentials: "omit",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ token, fn: args.name, input: args.input }),
        });
        const body = (await res.json().catch(() => null)) as {
          result?: unknown;
          error?: unknown;
        } | null;
        if (!res.ok || !body || "error" in body)
          throw new Error(
            errorText(
              body?.error ??
                appError(
                  "pages.publicCallFailed",
                  "The request could not be completed",
                ),
            ),
          );
        return body.result;
      },
    }),
    [token, errorText],
  );
  return (
    <>
      <CodeFrame id="public" props={{}} host={host} />
      <Toaster />
    </>
  );
}
