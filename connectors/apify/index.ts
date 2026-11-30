// Apify connector: run an actor and read the items of a dataset through the
// Apify REST API v2.
import { z } from "zod";
import {
  defineNode,
  OPTIONS_QUERY,
  type NodeContext,
} from "@getrunbase/node-sdk";

const BASE = "https://api.apify.com/v2";
const apifyAuth = {
  apiKey: {
    label: "Apify API token",
  },
  domains: ["api.apify.com"],
};
const enc = encodeURIComponent;

// Replace raw and URL-encoded token occurrences before exposing any message.
function redactToken(text: string, token: string): string {
  if (!token) return text;
  let out = text.split(token).join("[REDACTED]");
  const encoded = enc(token);
  if (encoded !== token) out = out.split(encoded).join("[REDACTED]");
  return out;
}

function requireToken(ctx: NodeContext): string {
  const token = ctx.apiKey.trim();
  if (!token)
    throw new Error("Apify API token missing: pick the API key in the step");
  return token;
}

function extractApiErrorMessage(text: string): string {
  try {
    const parsed = JSON.parse(text) as { error?: { message?: unknown } };
    const message = parsed.error?.message;
    if (typeof message === "string" && message.trim()) return message.trim();
  } catch {
    // Non-JSON response body.
  }
  return text.trim();
}

// JSON call to the Apify API; sends the token as a Bearer header and redacts
// it from every error.
async function api<T>(
  ctx: NodeContext,
  method: "GET" | "POST",
  path: string,
  body?: unknown,
): Promise<T> {
  const token = requireToken(ctx);
  const headers: Record<string, string> = {
    accept: "application/json",
    authorization: `Bearer ${token}`,
  };
  if (body !== undefined) headers["content-type"] = "application/json";
  let res: Response;
  try {
    res = await ctx.fetch(`${BASE}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch (e) {
    const detail = redactToken(
      e instanceof Error ? e.message : String(e),
      token,
    );
    throw new Error(`Apify API request failed (${detail})`);
  }
  const text = await res.text().catch(() => "");
  if (!res.ok) {
    const detail = redactToken(extractApiErrorMessage(text), token);
    throw new Error(
      `Apify API failed (${res.status}${detail ? ` ${detail}` : ""})`,
    );
  }
  return (text ? JSON.parse(text) : null) as T;
}

// "username/name" and "username~name" both name an actor; the API path uses "~".
export const normaliseActorId = (id: string) => id.trim().replace("/", "~");

type ActorItem = { name?: string; username?: string; title?: string };
const actorOption = (a: ActorItem) => ({
  value: `${a.username}~${a.name}`,
  label: `${a.title || a.name} (${a.username}/${a.name})`,
});

type Actors = { data?: { items?: ActorItem[] } };
const valid = (a: ActorItem) => !!(a.username && a.name);

// Actor picker. Nothing typed: the account's actors (created or used).
// Typed text: the account's actors matching it first, then the Apify Store.
// An exact actor id ("user~name") also resolves that actor, so the editor can
// show the label of a stored Store actor after a reload.
const actorOptions = async (i: Record<string, unknown>, ctx: NodeContext) => {
  const q = typeof i[OPTIONS_QUERY] === "string" ? i[OPTIONS_QUERY].trim() : "";
  const mine = api<Actors>(ctx, "GET", "/acts?limit=100&desc=1");
  if (!q)
    return ((await mine)?.data?.items ?? []).filter(valid).map(actorOption);
  const words = q.toLowerCase().split(/\s+/);
  const exact = /^[\w.-]+[~/][\w.-]+$/.test(q)
    ? api<{ data?: ActorItem }>(ctx, "GET", `/acts/${normaliseActorId(q)}`)
        .then((r) => (r?.data ? [r.data] : []))
        .catch(() => [] as ActorItem[])
    : Promise.resolve([] as ActorItem[]);
  const [own, store, byId] = await Promise.all([
    mine,
    api<Actors>(ctx, "GET", `/store?search=${enc(q)}&limit=20`),
    exact,
  ]);
  const matching = (own?.data?.items ?? []).filter(
    (a) =>
      valid(a) &&
      words.every((w) =>
        `${a.title ?? ""} ${a.username}/${a.name}`.toLowerCase().includes(w),
      ),
  );
  const seen = new Set<string>();
  return [
    ...byId.filter(valid),
    ...matching,
    ...(store?.data?.items ?? []).filter(valid),
  ]
    .map(actorOption)
    .filter((o) => !seen.has(o.value) && !!seen.add(o.value));
};

// Input schema of the picked actor, read live from its default build so the
// step form always matches the actor. Apify input schemas are JSON Schema
// objects (plus editor hints the form ignores).
const actorInputSchema = async (
  i: Record<string, unknown>,
  ctx: NodeContext,
) => {
  const id = typeof i.actorId === "string" ? normaliseActorId(i.actorId) : "";
  if (!id || id.includes("{{")) return { type: "object", properties: {} };
  const r = await api<{
    data?: { inputSchema?: unknown; actorDefinition?: { input?: unknown } };
  }>(ctx, "GET", `/acts/${enc(id)}/builds/default`);
  let schema = r?.data?.inputSchema ?? r?.data?.actorDefinition?.input;
  if (typeof schema === "string") schema = JSON.parse(schema);
  if (!schema || typeof schema !== "object")
    return { type: "object", properties: {} };
  return { ...(schema as Record<string, unknown>), type: "object" };
};

const actorId = z
  .string()
  .min(1)
  .describe('Actor id, "username~name" or "username/name"');

export const runActor = defineNode({
  id: "apify.run_actor",
  label: "Run an Apify actor",
  description:
    "Starts an Apify actor with a JSON input and waits up to 60 seconds for it to finish. Read the results with apify.get_dataset_items on defaultDatasetId; if status is still RUNNING, read them in a later step.",
  auth: apifyAuth,
  options: { actorId: actorOptions },
  schemas: { input: actorInputSchema },
  inputs: z.object({
    actorId,
    input: z.record(z.string(), z.unknown()).default({}),
    waitForFinishSecs: z.number().int().min(0).max(60).default(60),
    memoryMbytes: z.number().int().positive().optional(),
    timeoutSecs: z.number().int().positive().optional(),
  }),
  outputs: z.object({
    runId: z.string(),
    status: z.string(),
    defaultDatasetId: z.string(),
    actorId: z.string(),
    startedAt: z.string(),
    finishedAt: z.string().nullable(),
  }),
  run: async (
    { actorId, input, waitForFinishSecs, memoryMbytes, timeoutSecs },
    ctx,
  ) => {
    const id = normaliseActorId(actorId);
    const q = new URLSearchParams({ waitForFinish: String(waitForFinishSecs) });
    if (memoryMbytes !== undefined) q.set("memory", String(memoryMbytes));
    if (timeoutSecs !== undefined) q.set("timeout", String(timeoutSecs));
    const r = await api<{
      data: {
        id: string;
        status: string;
        defaultDatasetId: string;
        startedAt: string;
        finishedAt?: string | null;
      };
    }>(ctx, "POST", `/acts/${enc(id)}/runs?${q}`, input);
    return {
      runId: r.data.id,
      status: r.data.status,
      defaultDatasetId: r.data.defaultDatasetId,
      actorId: id,
      startedAt: r.data.startedAt,
      finishedAt: r.data.finishedAt ?? null,
    };
  },
});

export const getDatasetItems = defineNode({
  id: "apify.get_dataset_items",
  label: "Get Apify dataset items",
  description:
    "Reads the items of an Apify dataset, such as the defaultDatasetId of a run.",
  auth: apifyAuth,
  sideEffect: false,
  inputs: z.object({
    datasetId: z.string().min(1),
    limit: z.number().int().min(1).max(1000).default(100),
    offset: z.number().int().min(0).default(0),
    fields: z.array(z.string().min(1)).optional(),
  }),
  outputs: z.object({
    items: z.array(z.record(z.string(), z.unknown())),
    count: z.number(),
    offset: z.number(),
  }),
  run: async ({ datasetId, limit, offset, fields }, ctx) => {
    const q = new URLSearchParams({
      clean: "true",
      format: "json",
      limit: String(limit),
      offset: String(offset),
    });
    if (fields?.length) q.set("fields", fields.join(","));
    const items =
      (await api<Record<string, unknown>[]>(
        ctx,
        "GET",
        `/datasets/${enc(datasetId)}/items?${q}`,
      )) ?? [];
    return { items, count: items.length, offset };
  },
});

export default [runActor, getDatasetItems];
