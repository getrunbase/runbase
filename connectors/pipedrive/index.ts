// Pipedrive connector: upsert persons, create deals and search persons,
// organizations or deals via the Pipedrive REST API v2.
import { z } from "zod";
import { defineNode, type NodeContext } from "@getrunbase/node-sdk";

const BASE = "https://api.pipedrive.com/api/v2";
const pipedriveAuth = {
  apiKey: {
    label: "Pipedrive API token",
    keyUrl: "https://app.pipedrive.com/settings/api",
  },
  domains: ["api.pipedrive.com"],
};
const enc = encodeURIComponent;

type RateLimitMetadata = {
  retryAfterSeconds: number | null;
  rateLimitLimit: number | null;
  rateLimitRemaining: number | null;
  rateLimitReset: number | null;
};

export class PipedriveApiError extends Error {
  readonly status: number;
  readonly retryAfterSeconds: number | null;
  readonly rateLimitLimit: number | null;
  readonly rateLimitRemaining: number | null;
  readonly rateLimitReset: number | null;

  constructor(message: string, status: number, rateLimit: RateLimitMetadata) {
    super(message);
    this.name = "PipedriveApiError";
    this.status = status;
    this.retryAfterSeconds = rateLimit.retryAfterSeconds;
    this.rateLimitLimit = rateLimit.rateLimitLimit;
    this.rateLimitRemaining = rateLimit.rateLimitRemaining;
    this.rateLimitReset = rateLimit.rateLimitReset;
  }
}

// Replace raw and URL-encoded API token occurrences before exposing any message.
function redactToken(text: string, token: string): string {
  if (!token) return text;
  let out = text.split(token).join("[REDACTED]");
  const encoded = enc(token);
  if (encoded !== token) out = out.split(encoded).join("[REDACTED]");
  return out;
}

function parseNonNegativeInt(value: string | null): number | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

function parseRetryAfterSeconds(
  retryAfter: string | null,
  rateLimitReset: number | null,
): number | null {
  if (retryAfter) {
    const numeric = parseNonNegativeInt(retryAfter);
    if (numeric !== null) return numeric;
    const timestamp = Date.parse(retryAfter);
    if (!Number.isNaN(timestamp)) {
      return Math.max(0, Math.ceil((timestamp - Date.now()) / 1000));
    }
  }
  return rateLimitReset;
}

function readRateLimit(headers: Headers): RateLimitMetadata {
  const rateLimitLimit = parseNonNegativeInt(headers.get("x-ratelimit-limit"));
  const rateLimitRemaining = parseNonNegativeInt(
    headers.get("x-ratelimit-remaining"),
  );
  const rateLimitReset = parseNonNegativeInt(headers.get("x-ratelimit-reset"));
  const retryAfterSeconds = parseRetryAfterSeconds(
    headers.get("retry-after"),
    rateLimitReset,
  );
  return {
    retryAfterSeconds,
    rateLimitLimit,
    rateLimitRemaining,
    rateLimitReset,
  };
}

function requireToken(ctx: NodeContext): string {
  const token = ctx.apiKey.trim();
  if (!token) {
    throw new Error(
      "Pipedrive API token missing: pick the API key in the step",
    );
  }
  return token;
}

function extractApiErrorMessage(text: string): string {
  if (!text) return "";
  try {
    const parsed = JSON.parse(text) as {
      error?: unknown;
      error_info?: unknown;
      message?: unknown;
    };
    const parts = [parsed.error, parsed.error_info, parsed.message].filter(
      (v): v is string => typeof v === "string" && v.trim().length > 0,
    );
    if (parts.length) return parts.join(" — ");
  } catch {
    // Non-JSON response body.
  }
  return text.trim();
}

type PipedriveEnvelope<T> = {
  success?: boolean;
  data?: T;
  additional_data?: {
    next_cursor?: string | null;
  };
};

// JSON call to Pipedrive REST API v2; sends token via x-api-token header,
// redacts token from errors, and surfaces HTTP 429 retry metadata.
async function api<T>(
  ctx: NodeContext,
  method: "GET" | "POST" | "PATCH",
  path: string,
  body?: unknown,
): Promise<PipedriveEnvelope<T>> {
  const token = requireToken(ctx);
  const headers: Record<string, string> = {
    accept: "application/json",
    "x-api-token": token,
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
    throw new Error(`Pipedrive API request failed: ${detail}`);
  }

  const rawText = await res.text().catch(() => "");
  const rateLimit = readRateLimit(res.headers);

  if (!res.ok) {
    const safeMsg = redactToken(extractApiErrorMessage(rawText), token).slice(
      0,
      300,
    );
    if (res.status === 429) {
      const retryPart =
        rateLimit.retryAfterSeconds !== null
          ? `, retry after ${rateLimit.retryAfterSeconds}s`
          : "";
      const detail = safeMsg ? `: ${safeMsg}` : "";
      throw new PipedriveApiError(
        `Pipedrive API rate limited (429${retryPart})${detail}`,
        res.status,
        rateLimit,
      );
    }
    const detail = safeMsg ? ` ${safeMsg}` : "";
    throw new PipedriveApiError(
      `Pipedrive API failed (${res.status}${detail})`,
      res.status,
      rateLimit,
    );
  }

  let parsed: PipedriveEnvelope<T>;
  try {
    parsed = (rawText ? JSON.parse(rawText) : {}) as PipedriveEnvelope<T>;
  } catch {
    const safeSnippet = redactToken(rawText.trim(), token).slice(0, 200);
    throw new PipedriveApiError(
      `Pipedrive API returned invalid JSON (${res.status}${safeSnippet ? ` ${safeSnippet}` : ""})`,
      res.status,
      rateLimit,
    );
  }

  if (parsed.success === false) {
    const safeMsg = redactToken(extractApiErrorMessage(rawText), token).slice(
      0,
      300,
    );
    throw new PipedriveApiError(
      `Pipedrive API failed (${res.status}${safeMsg ? ` ${safeMsg}` : ""})`,
      res.status,
      rateLimit,
    );
  }

  return parsed;
}

// Defensive helpers covering both flat v2 integers and nested ref objects.
function extractNumericId(val: unknown): number | null {
  if (typeof val === "number" && Number.isFinite(val)) return val;
  if (val && typeof val === "object") {
    const obj = val as { id?: unknown; value?: unknown };
    if (typeof obj.id === "number" && Number.isFinite(obj.id)) return obj.id;
    if (typeof obj.value === "number" && Number.isFinite(obj.value))
      return obj.value;
  }
  return null;
}

function extractName(val: unknown): string | null {
  if (val && typeof val === "object") {
    const obj = val as { name?: unknown; title?: unknown };
    if (typeof obj.name === "string" && obj.name.length > 0) return obj.name;
    if (typeof obj.title === "string" && obj.title.length > 0) return obj.title;
  }
  return null;
}

function extractContactValues(entries: unknown): string[] {
  if (typeof entries === "string" && entries.trim().length > 0)
    return [entries.trim()];
  if (!Array.isArray(entries)) return [];
  const primary: string[] = [];
  const rest: string[] = [];
  for (const entry of entries) {
    if (typeof entry === "string" && entry.trim().length > 0) {
      rest.push(entry.trim());
    } else if (entry && typeof entry === "object") {
      const item = entry as { value?: unknown; primary?: unknown };
      if (typeof item.value === "string" && item.value.trim().length > 0) {
        if (item.primary === true) primary.push(item.value.trim());
        else rest.push(item.value.trim());
      }
    }
  }
  return [...primary, ...rest];
}

type PhoneEntry = {
  value: string;
  primary?: boolean;
  label?: string;
};

function normalizePhoneEntries(raw: unknown): PhoneEntry[] {
  if (typeof raw === "string" && raw.trim().length > 0) {
    return [{ value: raw.trim(), primary: true, label: "work" }];
  }
  if (!Array.isArray(raw)) return [];
  const entries: PhoneEntry[] = [];
  for (const item of raw) {
    if (typeof item === "string" && item.trim().length > 0) {
      entries.push({ value: item.trim() });
    } else if (item && typeof item === "object") {
      const obj = item as {
        value?: unknown;
        primary?: unknown;
        label?: unknown;
      };
      if (typeof obj.value === "string" && obj.value.trim().length > 0) {
        entries.push({
          value: obj.value.trim(),
          ...(typeof obj.primary === "boolean" && { primary: obj.primary }),
          ...(typeof obj.label === "string" &&
            obj.label.trim().length > 0 && { label: obj.label.trim() }),
        });
      }
    }
  }
  return entries;
}

function phoneMatchKey(value: string): string {
  const compact = value.replace(/[\s().-]+/g, "");
  return compact || value.trim();
}

function isValidIsoDate(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const year = Number.parseInt(match[1]!, 10);
  const month = Number.parseInt(match[2]!, 10);
  const day = Number.parseInt(match[3]!, 10);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const utcMs = Date.UTC(year, month - 1, day);
  if (Number.isNaN(utcMs)) return false;
  const date = new Date(utcMs);
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() + 1 === month &&
    date.getUTCDate() === day
  );
}

function extractPrimaryContact(
  entries: unknown,
  fallback?: unknown,
): string | null {
  const fromEntries = extractContactValues(entries);
  if (fromEntries.length > 0) return fromEntries[0]!;
  if (typeof fallback === "string" && fallback.trim().length > 0)
    return fallback.trim();
  return null;
}

type RawPerson = {
  id?: unknown;
  name?: unknown;
  primary_email?: unknown;
  emails?: unknown;
  email?: unknown;
  phones?: unknown;
  phone?: unknown;
  org_id?: unknown;
  organization?: unknown;
};

type RawSearchEntry<T> = {
  result_score?: unknown;
  item?: T;
};

type RawSearchItem = {
  id?: unknown;
  type?: unknown;
  name?: unknown;
  title?: unknown;
  primary_email?: unknown;
  emails?: unknown;
  phones?: unknown;
  value?: unknown;
  currency?: unknown;
  status?: unknown;
  org_id?: unknown;
  organization?: unknown;
  person_id?: unknown;
  person?: unknown;
};

type RawDeal = {
  id?: unknown;
  title?: unknown;
  value?: unknown;
  currency?: unknown;
  status?: unknown;
  person_id?: unknown;
  org_id?: unknown;
  stage_id?: unknown;
};

function personHasExactEmail(
  person: RawPerson,
  normalizedEmail: string,
): boolean {
  const candidates = [
    ...extractContactValues(person.emails),
    ...extractContactValues(person.email),
    ...(typeof person.primary_email === "string" ? [person.primary_email] : []),
  ];
  return candidates.some((e) => e.toLowerCase() === normalizedEmail);
}

const personOutput = z.object({
  id: z.number(),
  name: z.string(),
  email: z.string().nullable(),
  phone: z.string().nullable(),
  organizationId: z.number().nullable(),
  created: z.boolean(),
});

function normalizePerson(
  raw: RawPerson | undefined,
  created: boolean,
  fallbackName: string,
  fallbackEmail: string,
): z.input<typeof personOutput> {
  const id = extractNumericId(raw?.id);
  if (id === null) {
    throw new Error("Pipedrive API returned a person without a numeric id");
  }
  return {
    id,
    name: typeof raw?.name === "string" ? raw.name : fallbackName,
    email:
      extractPrimaryContact(
        raw?.emails ?? raw?.email,
        raw?.primary_email ?? fallbackEmail,
      ) ?? fallbackEmail,
    phone: extractPrimaryContact(raw?.phones ?? raw?.phone),
    organizationId: extractNumericId(raw?.org_id ?? raw?.organization),
    created,
  };
}

export const upsertPerson = defineNode({
  id: "pipedrive.upsert_person",
  label: "Upsert a person",
  description:
    "Finds a Pipedrive person by email, then updates the existing person or creates a new one.",
  auth: pipedriveAuth,
  inputs: z.object({
    email: z
      .string()
      .min(3)
      .describe("Email address used to match an existing person"),
    name: z.string().min(1).describe("Full name of the person"),
    phone: z.string().min(1).optional().describe("Primary phone number"),
    organizationId: z
      .number()
      .int()
      .positive()
      .optional()
      .describe("Pipedrive organization ID to link"),
    ownerId: z
      .number()
      .int()
      .positive()
      .optional()
      .describe("Pipedrive user ID who owns the person"),
    visibleTo: z
      .number()
      .int()
      .min(1)
      .max(7)
      .optional()
      .describe(
        "Visibility level (1 owner, 3 entire company, 5 owner and followers, 7 everyone)",
      ),
  }),
  outputs: personOutput,
  run: async (input, ctx) => {
    const email = input.email.trim();
    if (!/^[^\s@]+@[^\s@]+$/.test(email)) {
      throw new Error(
        "pipedrive.upsert_person: email must be a valid email address",
      );
    }
    const name = input.name.trim();
    if (!name) {
      throw new Error("pipedrive.upsert_person: name cannot be blank");
    }
    const phone = input.phone?.trim();
    if (input.phone !== undefined && !phone) {
      throw new Error("pipedrive.upsert_person: phone cannot be blank");
    }

    const searchQuery = new URLSearchParams({
      term: email,
      fields: "email",
      exact_match: "true",
      limit: "10",
    });
    const found = await api<{ items?: RawSearchEntry<RawPerson>[] }>(
      ctx,
      "GET",
      `/persons/search?${searchQuery}`,
    );

    const normalizedEmail = email.toLowerCase();
    const existing = (found.data?.items ?? [])
      .map((entry) => entry.item)
      .find(
        (item): item is RawPerson =>
          !!item &&
          extractNumericId(item.id) !== null &&
          personHasExactEmail(item, normalizedEmail),
      );

    const sharedFields: Record<string, unknown> = {
      name,
      ...(input.organizationId !== undefined && {
        org_id: input.organizationId,
      }),
      ...(input.ownerId !== undefined && { owner_id: input.ownerId }),
      ...(input.visibleTo !== undefined && { visible_to: input.visibleTo }),
    };

    if (existing) {
      const existingId = extractNumericId(existing.id)!;
      const updatePayload: Record<string, unknown> = { ...sharedFields };
      if (phone) {
        const current = await api<RawPerson>(
          ctx,
          "GET",
          `/persons/${enc(String(existingId))}`,
        );
        const existingPhones = normalizePhoneEntries(
          current.data?.phones !== undefined
            ? current.data.phones
            : existing.phones,
        );
        const incomingKey = phoneMatchKey(phone);
        const alreadyPresent = existingPhones.some(
          (entry) => phoneMatchKey(entry.value) === incomingKey,
        );
        if (!alreadyPresent) {
          updatePayload.phones = [
            ...existingPhones,
            {
              value: phone,
              primary: existingPhones.length === 0,
              label: "work",
            },
          ];
        }
      }
      const updated = await api<RawPerson>(
        ctx,
        "PATCH",
        `/persons/${enc(String(existingId))}`,
        updatePayload,
      );
      return normalizePerson(updated.data, false, name, email);
    }

    const createPayload: Record<string, unknown> = {
      ...sharedFields,
      emails: [{ value: email, primary: true, label: "work" }],
      ...(phone
        ? { phones: [{ value: phone, primary: true, label: "work" }] }
        : {}),
    };

    const created = await api<RawPerson>(
      ctx,
      "POST",
      "/persons",
      createPayload,
    );
    return normalizePerson(created.data, true, name, email);
  },
});

const dealOutput = z.object({
  id: z.number(),
  title: z.string(),
  value: z.number().nullable(),
  currency: z.string().nullable(),
  status: z.string(),
  personId: z.number().nullable(),
  organizationId: z.number().nullable(),
  stageId: z.number().nullable(),
});

export const createDeal = defineNode({
  id: "pipedrive.create_deal",
  label: "Create a deal",
  description:
    "Creates a deal in Pipedrive with optional value, currency, person, organization and stage.",
  auth: pipedriveAuth,
  inputs: z.object({
    title: z.string().min(1).describe("Title of the deal"),
    value: z
      .number()
      .nonnegative()
      .optional()
      .describe("Monetary value of the deal"),
    currency: z
      .string()
      .min(3)
      .max(3)
      .optional()
      .describe("Three-letter ISO currency code, e.g. EUR or USD"),
    personId: z
      .number()
      .int()
      .positive()
      .optional()
      .describe("Pipedrive person ID to link"),
    organizationId: z
      .number()
      .int()
      .positive()
      .optional()
      .describe("Pipedrive organization ID to link"),
    stageId: z
      .number()
      .int()
      .positive()
      .optional()
      .describe("Pipedrive stage ID"),
    pipelineId: z
      .number()
      .int()
      .positive()
      .optional()
      .describe("Pipedrive pipeline ID"),
    ownerId: z
      .number()
      .int()
      .positive()
      .optional()
      .describe("Pipedrive user ID who owns the deal"),
    status: z
      .enum(["open", "won", "lost"])
      .default("open")
      .describe("Initial deal status"),
    expectedCloseDate: z
      .string()
      .optional()
      .describe("Expected close date (YYYY-MM-DD)"),
  }),
  outputs: dealOutput,
  run: async (input, ctx) => {
    const title = input.title.trim();
    if (!title) {
      throw new Error("pipedrive.create_deal: title cannot be blank");
    }
    const currency = input.currency?.trim().toUpperCase();
    if (currency !== undefined && !/^[A-Z]{3}$/.test(currency)) {
      throw new Error(
        "pipedrive.create_deal: currency must be a 3-letter ISO code",
      );
    }
    const expectedCloseDate = input.expectedCloseDate?.trim();
    if (expectedCloseDate !== undefined && !isValidIsoDate(expectedCloseDate)) {
      throw new Error(
        "pipedrive.create_deal: expectedCloseDate must be a valid YYYY-MM-DD date",
      );
    }

    const payload: Record<string, unknown> = {
      title,
      status: input.status,
      ...(input.value !== undefined && { value: input.value }),
      ...(currency !== undefined && { currency }),
      ...(input.personId !== undefined && { person_id: input.personId }),
      ...(input.organizationId !== undefined && {
        org_id: input.organizationId,
      }),
      ...(input.stageId !== undefined && { stage_id: input.stageId }),
      ...(input.pipelineId !== undefined && { pipeline_id: input.pipelineId }),
      ...(input.ownerId !== undefined && { owner_id: input.ownerId }),
      ...(expectedCloseDate !== undefined && {
        expected_close_date: expectedCloseDate,
      }),
    };

    const res = await api<RawDeal>(ctx, "POST", "/deals", payload);
    const deal = res.data;
    const id = extractNumericId(deal?.id);
    if (id === null) {
      throw new Error("Pipedrive API returned a deal without a numeric id");
    }
    return {
      id,
      title: typeof deal?.title === "string" ? deal.title : title,
      value:
        typeof deal?.value === "number" && Number.isFinite(deal.value)
          ? deal.value
          : (input.value ?? null),
      currency:
        typeof deal?.currency === "string" ? deal.currency : (currency ?? null),
      status: typeof deal?.status === "string" ? deal.status : input.status,
      personId: extractNumericId(deal?.person_id),
      organizationId: extractNumericId(deal?.org_id),
      stageId: extractNumericId(deal?.stage_id),
    };
  },
});

const searchItemOutput = z.object({
  id: z.number(),
  type: z.string(),
  name: z.string(),
  email: z.string().nullable(),
  phone: z.string().nullable(),
  value: z.number().nullable(),
  currency: z.string().nullable(),
  status: z.string().nullable(),
  organizationId: z.number().nullable(),
  organizationName: z.string().nullable(),
  personId: z.number().nullable(),
  personName: z.string().nullable(),
  score: z.number().nullable(),
});

export const search = defineNode({
  id: "pipedrive.search",
  label: "Search Pipedrive",
  description:
    "Searches Pipedrive persons, organizations or deals by term, with optional type filtering and cursor pagination.",
  auth: pipedriveAuth,
  sideEffect: false,
  inputs: z.object({
    term: z
      .string()
      .min(1)
      .describe(
        "Search term (at least 2 characters unless exactMatch is true)",
      ),
    itemTypes: z
      .array(z.enum(["person", "organization", "deal"]))
      .min(1)
      .default(["person", "organization", "deal"])
      .describe("Entity types to search"),
    exactMatch: z
      .boolean()
      .default(false)
      .describe("Match only exact values (case-insensitive)"),
    limit: z
      .number()
      .int()
      .min(1)
      .max(100)
      .default(50)
      .describe("Maximum number of results to return (1 to 100)"),
    cursor: z
      .string()
      .min(1)
      .optional()
      .describe("Pagination cursor returned by a previous search"),
  }),
  outputs: z.object({
    items: z.array(searchItemOutput),
    nextCursor: z.string().nullable(),
  }),
  run: async (input, ctx) => {
    const term = input.term.trim();
    if (!term || (!input.exactMatch && term.length < 2)) {
      throw new Error(
        "pipedrive.search: term must be at least 2 characters when exactMatch is false",
      );
    }

    const types = [...new Set(input.itemTypes)].join(",");
    const query = new URLSearchParams({
      term,
      item_types: types,
      limit: String(input.limit),
      ...(input.exactMatch && { exact_match: "true" }),
      ...(input.cursor && { cursor: input.cursor }),
    });

    const res = await api<{ items?: RawSearchEntry<RawSearchItem>[] }>(
      ctx,
      "GET",
      `/itemSearch?${query}`,
    );

    const items: z.input<typeof searchItemOutput>[] = [];
    for (const entry of res.data?.items ?? []) {
      const item = entry.item;
      if (!item) continue;
      const id = extractNumericId(item.id);
      if (id === null) continue;
      const name =
        typeof item.name === "string"
          ? item.name
          : typeof item.title === "string"
            ? item.title
            : "";
      items.push({
        id,
        type: typeof item.type === "string" ? item.type : "unknown",
        name,
        email: extractPrimaryContact(item.emails, item.primary_email),
        phone: extractPrimaryContact(item.phones),
        value:
          typeof item.value === "number" && Number.isFinite(item.value)
            ? item.value
            : null,
        currency: typeof item.currency === "string" ? item.currency : null,
        status: typeof item.status === "string" ? item.status : null,
        organizationId: extractNumericId(item.org_id ?? item.organization),
        organizationName: extractName(item.organization),
        personId: extractNumericId(item.person_id ?? item.person),
        personName: extractName(item.person),
        score:
          typeof entry.result_score === "number" &&
          Number.isFinite(entry.result_score)
            ? entry.result_score
            : null,
      });
    }

    const nextCursor =
      typeof res.additional_data?.next_cursor === "string" &&
      res.additional_data.next_cursor.length > 0
        ? res.additional_data.next_cursor
        : null;

    return { items, nextCursor };
  },
});

export default [upsertPerson, createDeal, search];
