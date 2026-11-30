"use client";

import { useEffect, useState } from "react";
import { useTranslations } from "next-intl";
import { Input } from "@getrunbase/ui/components/ui/input";
import { Label } from "@getrunbase/ui/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { useErrorText } from "@/lib/error-text";
import { cn } from "@/lib/utils";
import { stepSchema } from "../actions";
import {
  formFields,
  isNestedObject,
  literalInputs,
  showValue,
  type JsonSchema,
} from "../graph";
import { htmlToText } from "../html-text";
import type { VarScope } from "../variables";
import { PillInput } from "./pickers";
import { Choice, JsonInput, opts, type StepInput } from "./step-form-fields";

// Wait for the user to stop typing before asking the connector again.
const DEBOUNCE_MS = 400;

// JSON Schema of a dynamic object input, loaded from the connected account
// with the other inputs already filled; reloaded (debounced) when they change.
export function useDynamicSchema(
  type: string | undefined,
  field: string,
  input: StepInput,
) {
  const errorText = useErrorText();
  const t = useTranslations("workflows.stepForm");
  const [state, setState] = useState<{
    key: string;
    schema?: JsonSchema;
    error?: string;
  }>();
  const sent = literalInputs(input, [field]);
  const key = JSON.stringify([type, field, sent]);
  useEffect(() => {
    if (!type) return;
    let live = true;
    const timer = setTimeout(() => {
      void stepSchema(type, field, sent)
        .then((r) => {
          if (!live) return;
          setState({
            key,
            schema: r.data as JsonSchema | undefined,
            ...(r.error && {
              error:
                !sent.connection && r.error.code === "connections.missing"
                  ? t("schemaNeedAccount")
                  : errorText(r.error),
            }),
          });
        })
        // Unexpected server failure: show it instead of loading forever.
        .catch(() => {
          if (live)
            setState({ key, schema: undefined, error: t("loadFailed") });
        });
    }, DEBOUNCE_MS);
    return () => {
      live = false;
      clearTimeout(timer);
    };
    // `key` covers type, field and the sent inputs.
  }, [key]);
  const current = state?.key === key ? state : undefined;
  return {
    schema: current?.schema,
    error: current?.error,
    loading: !!type && !current,
  };
}

// Object input whose fields come from a schema loader: typed sub-form, with
// a switch to edit the raw JSON. Values stay in the step's input object.
export function DynamicSchemaField({
  type,
  field,
  input,
  value,
  onChange,
  scope,
}: {
  type?: string;
  field: string;
  input: StepInput;
  value: unknown;
  onChange: (v: unknown) => void;
  scope: VarScope;
}) {
  const t = useTranslations("workflows.stepForm");
  const { schema, error, loading } = useDynamicSchema(type, field, input);
  const [raw, setRaw] = useState(false);
  const typed = !!schema && isNestedObject(schema);
  const obj =
    value && typeof value === "object" && !Array.isArray(value)
      ? (value as StepInput)
      : {};
  return (
    <div className="space-y-2">
      <div className="flex items-center gap-2">
        <Switch
          id={`${field}-raw`}
          checked={raw || !typed}
          disabled={!typed}
          onCheckedChange={setRaw}
        />
        <Label htmlFor={`${field}-raw`} className="text-xs font-normal">
          {t("schemaRawJson")}
        </Label>
      </div>
      {loading && (
        <p className="text-muted-foreground text-xs">{t("schemaLoading")}</p>
      )}
      {error && (
        <p role="alert" className="text-destructive text-xs">
          {error}
        </p>
      )}
      {typed && !raw ? (
        <NestedForm
          schema={schema}
          value={obj}
          onChange={(v) => onChange(Object.keys(v).length ? v : undefined)}
          scope={scope}
        />
      ) : (
        <JsonInput
          key={JSON.stringify(value ?? null)}
          value={value}
          onChange={onChange}
        />
      )}
    </div>
  );
}

// Beyond this length a description is clamped to 3 lines with a toggle.
const LONG_DESCRIPTION = 180;

// Provider description (may hold HTML): shown as plain text, never as HTML.
function FieldDescription({ html }: { html: string }) {
  const t = useTranslations("workflows.stepForm");
  const [open, setOpen] = useState(false);
  const text = htmlToText(html);
  if (!text) return null;
  const long = text.length > LONG_DESCRIPTION || text.split("\n").length > 3;
  return (
    <div className="text-muted-foreground text-xs">
      <p
        title={long && !open ? text : undefined}
        className={cn(
          "break-words whitespace-pre-line",
          long && !open && "line-clamp-3",
        )}
      >
        {text}
      </p>
      {long && (
        <button
          type="button"
          className="text-foreground hover:underline"
          onClick={() => setOpen(!open)}
        >
          {open ? t("descriptionLess") : t("descriptionMore")}
        </button>
      )}
    </div>
  );
}

// Form generated from an object JSON Schema, recursive on nested objects:
// text, number, boolean, enum and string lists get controls, anything else
// a JSON field.
export function NestedForm({
  schema,
  value,
  onChange,
  scope,
}: {
  schema: JsonSchema;
  value: StepInput;
  onChange: (v: StepInput) => void;
  scope: VarScope;
}) {
  const set = (k: string, v: unknown) => {
    const next = { ...value, [k]: v };
    if (v === undefined || v === "") delete next[k];
    onChange(next);
  };
  return (
    <div className="space-y-3">
      {formFields(schema).map((f) => {
        const label = f.schema?.title ?? f.key;
        const v = value[f.key];
        return (
          <div key={f.key} className="space-y-1">
            <Label>
              {label}
              {f.required && " *"}
            </Label>
            {f.schema?.description && (
              <FieldDescription html={f.schema.description} />
            )}
            {f.kind === "text" && (
              <PillInput
                ariaLabel={label}
                scope={scope}
                value={String(v ?? "")}
                onChange={(x) => set(f.key, x)}
              />
            )}
            {f.kind === "number" && (
              <Input
                type="number"
                step="any"
                value={String(v ?? "")}
                onChange={(e) =>
                  set(
                    f.key,
                    e.target.value === "" ? undefined : Number(e.target.value),
                  )
                }
              />
            )}
            {f.kind === "bool" && (
              <Switch
                aria-label={label}
                checked={v === true}
                onCheckedChange={(c) => set(f.key, c)}
              />
            )}
            {f.kind === "enum" && (
              <Choice
                value={v === undefined ? undefined : String(v)}
                options={opts(f.options!)}
                // Enum values may be numbers or booleans: store the original.
                onChange={(x) =>
                  set(f.key, f.schema?.enum?.find((e) => String(e) === x) ?? x)
                }
              />
            )}
            {f.kind === "list" && (
              <Input
                defaultValue={showValue(v)}
                onBlur={(e) =>
                  set(
                    f.key,
                    e.target.value
                      ? e.target.value
                          .split(",")
                          .map((s) => s.trim())
                          .filter(Boolean)
                      : undefined,
                  )
                }
              />
            )}
            {f.kind === "json" &&
              (isNestedObject(f.schema) ? (
                <div className="border-l pl-3">
                  <NestedForm
                    schema={f.schema!}
                    value={
                      v && typeof v === "object" && !Array.isArray(v)
                        ? (v as StepInput)
                        : {}
                    }
                    onChange={(x) =>
                      set(f.key, Object.keys(x).length ? x : undefined)
                    }
                    scope={scope}
                  />
                </div>
              ) : (
                <JsonInput
                  key={JSON.stringify(v ?? null)}
                  value={v}
                  onChange={(x) => set(f.key, x)}
                />
              ))}
          </div>
        );
      })}
    </div>
  );
}
