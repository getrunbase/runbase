"use client";
// Public access of a page (#203), admins only: closed by default. The switch
// is the kill switch (the URL is kept), "new link" rotates the URL token and
// "revoke" deletes it. The current link is shown again from its sealed token;
// a token issued before tokens were stored can only be rotated.
import { useState, useTransition } from "react";
import { useTranslations } from "next-intl";
import { GlobeIcon } from "lucide-react";
import { Badge } from "@getrunbase/ui/components/ui/badge";
import { Button } from "@getrunbase/ui/components/ui/button";
import { Label } from "@getrunbase/ui/components/ui/label";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
  SheetTrigger,
} from "@/components/ui/sheet";
import { Switch } from "@/components/ui/switch";
import { CopyField } from "@/components/copy-button";
import type { ActionError, ActionResult } from "@/lib/action-error";
import { useErrorText } from "@/lib/error-text";
import { publicPagePath } from "@/lib/public-page-url";
import {
  disablePublic,
  enablePublic,
  publicLinkToken,
  publicStatus,
  revokePublic,
} from "./public-actions";

type Status = { enabled: boolean; hasToken: boolean; published: boolean };

function Confirm({
  label,
  title,
  description,
  disabled,
  onConfirm,
}: {
  label: string;
  title: string;
  description: string;
  disabled: boolean;
  onConfirm: () => void;
}) {
  const t = useTranslations("common");
  return (
    <AlertDialog>
      <AlertDialogTrigger asChild>
        <Button variant="outline" size="sm" disabled={disabled}>
          {label}
        </Button>
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription>{description}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{t("cancel")}</AlertDialogCancel>
          <AlertDialogAction variant="destructive" onClick={onConfirm}>
            {label}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

export function PublicAccess({
  id,
  onChange,
}: {
  id: string;
  // Called after any change of the public access.
  onChange?: () => void;
}) {
  const t = useTranslations("pages.public");
  const errorText = useErrorText();
  const [status, setStatus] = useState<Status | null>(null);
  const [token, setToken] = useState<string | null>(null);
  const [error, setError] = useState<ActionError | null>(null);
  const [pending, start] = useTransition();

  const run = <T,>(
    fn: () => Promise<ActionResult<T>>,
    then?: (data: T | undefined) => void,
  ) =>
    start(async () => {
      const r = await fn();
      setError(r.error ?? null);
      if (r.error) return;
      then?.(r.data);
      const [s, l] = await Promise.all([publicStatus(id), publicLinkToken(id)]);
      if (s.data) setStatus(s.data);
      setToken(l.data?.token ?? null);
      onChange?.();
    });

  const load = (open: boolean) => {
    if (!open) return setToken(null);
    run(async () => ({}));
  };
  const enable = (rotate = false) =>
    run(
      () => enablePublic(id, rotate),
      (d) => d?.token && setToken(d.token),
    );
  const url =
    token &&
    (typeof window === "undefined" ? "" : window.location.origin) +
      publicPagePath(token);

  return (
    <Sheet onOpenChange={load}>
      <SheetTrigger asChild>
        <Button variant="ghost" size="sm">
          <GlobeIcon />
          {t("open")}
        </Button>
      </SheetTrigger>
      <SheetContent>
        <SheetHeader>
          <SheetTitle>{t("title")}</SheetTitle>
          <SheetDescription>{t("description")}</SheetDescription>
        </SheetHeader>
        <div className="flex flex-col gap-4 px-4">
          {error && (
            <p role="alert" className="text-destructive text-sm">
              {errorText(error)}
            </p>
          )}
          {status && !status.published && (
            <p className="text-muted-foreground text-sm">{t("needsPublish")}</p>
          )}
          {status && (
            <div className="flex items-center justify-between gap-4">
              <Label htmlFor="public-access">{t("enabled")}</Label>
              <div className="flex items-center gap-2">
                <Badge variant={status.enabled ? "default" : "secondary"}>
                  {status.enabled ? t("on") : t("off")}
                </Badge>
                <Switch
                  id="public-access"
                  checked={status.enabled}
                  disabled={pending || !status.published}
                  onCheckedChange={(on) =>
                    on ? enable() : run(() => disablePublic(id))
                  }
                />
              </div>
            </div>
          )}
          {status?.enabled && !token && status.hasToken && (
            <p className="text-muted-foreground text-sm">{t("tokenHidden")}</p>
          )}
          {status && !status.enabled && status.hasToken && (
            <p className="text-muted-foreground text-sm">{t("paused")}</p>
          )}
          {url && (
            <div className="flex flex-col gap-2">
              <Label>{t("link")}</Label>
              <CopyField value={url} />
              <p className="text-muted-foreground text-xs">{t("shownOnce")}</p>
            </div>
          )}
          {status?.hasToken && (
            <div className="flex flex-wrap gap-2">
              <Confirm
                label={t("rotate")}
                title={t("rotateTitle")}
                description={t("rotateDescription")}
                disabled={pending || !status.published}
                onConfirm={() => enable(true)}
              />
              <Confirm
                label={t("revoke")}
                title={t("revokeTitle")}
                description={t("revokeDescription")}
                disabled={pending}
                onConfirm={() => run(() => revokePublic(id))}
              />
            </div>
          )}
          <p className="text-muted-foreground text-xs">{t("safety")}</p>
        </div>
      </SheetContent>
    </Sheet>
  );
}
