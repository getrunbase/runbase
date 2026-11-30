"use client";
// Header button next to the history (#203), admins only: copies the public
// URL of a page open to visitors. Hidden when the page is private, or when
// its token predates stored tokens (the public access sheet says to rotate).
import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { LinkIcon } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@getrunbase/ui/components/ui/button";
import { Toaster } from "@/components/ui/sonner";
import { publicPagePath } from "@/lib/public-page-url";
import { publicLinkToken } from "./public-actions";

export function CopyPublicLink({ id, rev }: { id: string; rev: number }) {
  const t = useTranslations("pages.public");
  const [token, setToken] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    publicLinkToken(id).then((r) => live && setToken(r.data?.token ?? null));
    return () => {
      live = false;
    };
  }, [id, rev]);
  if (!token) return null;
  // The app shell mounts no toaster: this button brings its own.
  return (
    <>
      <Toaster />
      <Button
        variant="ghost"
        size="sm"
        onClick={async () => {
          await navigator.clipboard.writeText(
            window.location.origin + publicPagePath(token),
          );
          toast.success(t("linkCopied"));
        }}
      >
        <LinkIcon />
        {t("copyLink")}
      </Button>
    </>
  );
}
