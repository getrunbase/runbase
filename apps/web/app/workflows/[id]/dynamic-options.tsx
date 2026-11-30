"use client";

import { useEffect, useState } from "react";

const DEBOUNCE_MS = 400;
import { useTranslations } from "next-intl";
import { Check, ChevronsUpDown } from "lucide-react";
import { Button } from "@getrunbase/ui/components/ui/button";
import {
  Command,
  CommandEmpty,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { cn } from "@/lib/utils";
import { useErrorText } from "@/lib/error-text";
import { stepOptions } from "../actions";
import type { StepInput } from "./step-form-fields";

export type Option = { value: string; label: string };

// Choices of a connector input, loaded from the connected account with the
// inputs already filled. Reloaded when those inputs change (`deps`); skipped
// while `enabled` is false (e.g. no file picked yet).
export function useOptions(
  type: string | undefined,
  field: string,
  input: StepInput,
  deps: string[],
  enabled = true,
  query = "",
) {
  const errorText = useErrorText();
  const t = useTranslations("workflows.stepForm");
  const [state, setState] = useState<{
    key: string;
    options: Option[];
    error?: string;
  }>();
  // Literal values only: variables are resolved at run time, not here.
  const sent: StepInput = {};
  for (const k of ["connection", "apiKey", ...deps]) {
    const v = input[k];
    if (typeof v === "string" && v && !v.includes("{{")) sent[k] = v;
  }
  // Same key as OPTIONS_QUERY in @getrunbase/node-sdk.
  if (query.trim()) sent.__query = query.trim();
  const key = JSON.stringify([type, field, sent]);
  const on = !!type && enabled;
  useEffect(() => {
    if (!on) return;
    let live = true;
    // Debounced: typing in an input the loader depends on (e.g. a search)
    // would otherwise start one sandbox run per keystroke.
    const timer = setTimeout(() => {
      void stepOptions(type!, field, sent)
        .then((r) => {
          if (!live) return;
          setState({
            key,
            options: r.data ?? [],
            // No account picked and none to default to: point to the Account
            // select of this step, not to Settings.
            ...(r.error && {
              error:
                !sent.connection && r.error.code === "connections.missing"
                  ? t("optionsNeedAccount")
                  : errorText(r.error),
            }),
          });
        })
        // Unexpected server failure: show it instead of loading forever.
        .catch(() => {
          if (live) setState({ key, options: [], error: t("loadFailed") });
        });
    }, DEBOUNCE_MS);
    return () => {
      live = false;
      clearTimeout(timer);
    };
    // `key` covers type, field and the sent inputs.
  }, [key, on]);
  const current = state?.key === key ? state : undefined;
  return {
    options: current?.options ?? [],
    error: current?.error,
    loading: on && !current,
  };
}

// Searchable dropdown of a dynamic input: the typed text goes to the loader
// (OPTIONS_QUERY), so a connector can search a large catalog. The stored
// value stays listed even when the loader no longer returns it.
export function OptionsSelect({
  type,
  field,
  input,
  deps,
  value,
  onChange,
  enabled,
}: {
  type?: string;
  field: string;
  input: StepInput;
  deps: string[];
  value?: string;
  onChange: (v: string) => void;
  enabled?: boolean;
}) {
  const t = useTranslations("workflows.stepForm");
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const { options, error, loading } = useOptions(
    type,
    field,
    input,
    deps,
    enabled,
    q,
  );
  // Stored value missing from the default list (e.g. a catalog item found by
  // search): ask the loader for it by value, so the trigger shows its label
  // after a reload. The raw value stays the fallback.
  const found = options.some((o) => o.value === value);
  const lookup = useOptions(
    type,
    field,
    input,
    deps,
    enabled !== false && !!value && !loading && !error && !found,
    value ?? "",
  );
  const label =
    options.find((o) => o.value === value)?.label ??
    lookup.options.find((o) => o.value === value)?.label ??
    value;
  return (
    <div className="space-y-1">
      <Popover
        open={open}
        onOpenChange={(o) => {
          setOpen(o);
          if (!o) setQ("");
        }}
      >
        <PopoverTrigger asChild>
          <Button
            variant="outline"
            role="combobox"
            aria-expanded={open}
            className="w-full justify-between font-normal"
          >
            <span
              title={value ? label : undefined}
              className={cn("truncate", !value && "text-muted-foreground")}
            >
              {value
                ? label
                : loading
                  ? t("optionsLoading")
                  : t("optionsPlaceholder")}
            </span>
            <ChevronsUpDown className="text-muted-foreground size-4 shrink-0" />
          </Button>
        </PopoverTrigger>
        <PopoverContent
          className="w-(--radix-popover-trigger-width) min-w-80 p-0"
          align="start"
        >
          <Command shouldFilter={false}>
            <CommandInput
              placeholder={t("optionsSearch")}
              value={q}
              onValueChange={setQ}
            />
            <CommandList>
              <CommandEmpty>
                {loading ? t("optionsLoading") : t("optionsEmpty")}
              </CommandEmpty>
              {!loading &&
                options.map((o) => (
                  <CommandItem
                    key={o.value}
                    value={o.value}
                    onSelect={() => {
                      onChange(o.value);
                      setOpen(false);
                    }}
                  >
                    <Check
                      className={cn(
                        "size-4 shrink-0 self-start mt-0.5",
                        o.value === value ? "opacity-100" : "opacity-0",
                      )}
                    />
                    <span className="break-words whitespace-normal">
                      {o.label}
                    </span>
                  </CommandItem>
                ))}
            </CommandList>
          </Command>
        </PopoverContent>
      </Popover>
      {error && (
        <p role="alert" className="text-destructive text-xs">
          {error}
        </p>
      )}
    </div>
  );
}
