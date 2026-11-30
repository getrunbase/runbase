"use client";

import { useEffect, useState } from "react";

const DEBOUNCE_MS = 400;
import { useTranslations } from "next-intl";
import { useErrorText } from "@/lib/error-text";
import { stepOptions } from "../actions";
import { Choice, type StepInput } from "./step-form-fields";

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

// Dropdown of a dynamic input; the stored value stays listed even when the
// account no longer returns it.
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
  const { options, error, loading } = useOptions(
    type,
    field,
    input,
    deps,
    enabled,
  );
  const list =
    value && !options.some((o) => o.value === value)
      ? [{ value, label: value }, ...options]
      : options;
  return (
    <div className="space-y-1">
      <Choice
        value={value}
        options={list}
        onChange={onChange}
        placeholder={
          loading
            ? t("optionsLoading")
            : list.length
              ? t("optionsPlaceholder")
              : t("optionsEmpty")
        }
      />
      {error && (
        <p role="alert" className="text-destructive text-xs">
          {error}
        </p>
      )}
    </div>
  );
}
