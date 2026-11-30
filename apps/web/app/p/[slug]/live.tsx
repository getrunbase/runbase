"use client";
// TSX page: only mounts the iframe of the compiled package. Bundle and
// SDK calls go through the page server actions.
import { useMemo } from "react";
import { useRouter } from "next/navigation";
import { useErrorText } from "@/lib/error-text";
import { pageLive } from "@/lib/live";
import { callPage, reportPageError } from "./actions";
import { CodeFrame, type CodeHost } from "./code-frame";
import { readBundle } from "./read-bundle";

export function LivePage({
  id,
  draft,
  shot,
  src,
  objects,
}: {
  id: string;
  draft: boolean;
  // Screenshot: auto height (the iframe follows its content) so the
  // full-page capture sees the whole page, not a scrolling frame.
  shot?: boolean;
  src: string;
  objects: string[];
}) {
  const router = useRouter();
  const errorText = useErrorText();
  const host = useMemo<CodeHost>(
    () => ({
      screen: !shot,
      bundle: async () => {
        // Immutable URL (preloaded by the page): same-origin GET, so the
        // session cookie or the capture token header goes along.
        return { ...(await readBundle(await fetch(src), errorText)), objects };
      },
      call: async (_, c) => {
        const r = await callPage(id, c, draft);
        // Translated text relayed to the page code (SDK promise rejection).
        if (!r.ok) throw new Error(errorText(r.error));
        return r.result;
      },
      live: pageLive(id, draft),
      report: (_, e) => reportPageError(id, e, draft),
      navigate: (to) =>
        router.push(
          `/p/${to.page}${to.recordId ? `?record=${to.recordId}` : ""}`,
        ),
    }),
    [id, draft, shot, src, objects, router, errorText],
  );
  return <CodeFrame id={id} props={{}} host={host} />;
}
