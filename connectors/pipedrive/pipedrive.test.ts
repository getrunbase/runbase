// Pipedrive connector tests against a mocked fetch (no network calls).
import { test } from "node:test";
import assert from "node:assert/strict";
import { API_KEY_SECRET, nodesOf } from "@getrunbase/node-sdk";
import { connectorRuntime } from "@getrunbase/node-sdk/runtime";
import allNodes, {
  PipedriveApiError,
  createDeal,
  search,
  upsertPerson,
} from "./index";

type Call = {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string;
};

type Reply = {
  status: number;
  body: unknown;
  headers?: Record<string, string>;
};

const TEST_SECRET = "pd-mock-secret";

function normalizeHeaders(
  input: HeadersInit | undefined,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (!input) return out;
  const h = new Headers(input);
  h.forEach((value, key) => {
    out[key.toLowerCase()] = value;
  });
  return out;
}

// Serves replies in sequence; the last reply repeats if called again.
function mock(...replies: Reply[]) {
  const calls: Call[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    calls.push({
      url: String(input),
      method: init?.method ?? "GET",
      headers: normalizeHeaders(init?.headers),
      body: typeof init?.body === "string" ? init.body : "",
    });
    const reply = replies[Math.min(calls.length, replies.length) - 1]!;
    const payload =
      typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body);
    return new Response(payload, {
      status: reply.status,
      headers: reply.headers,
    });
  };
  return { calls, fetch };
}

test("manifest: all nodes declare an API key, api.pipedrive.com, no OAuth", () => {
  const nodes = nodesOf({ default: allNodes });
  assert.deepEqual(
    nodes.map((n) => n.id),
    ["pipedrive.upsert_person", "pipedrive.create_deal", "pipedrive.search"],
  );
  for (const node of nodes) {
    const m = node.manifest();
    assert.deepEqual(m.auth, {
      secrets: [],
      domains: ["api.pipedrive.com"],
      apiKey: {
        label: "Pipedrive API token",
        keyUrl: "https://app.pipedrive.com/settings/api",
      },
    });
    assert.deepEqual(m.branches, ["ok"]);
  }
  assert.equal(upsertPerson.manifest().sideEffect, true);
  assert.equal(createDeal.manifest().sideEffect, true);
  assert.equal(search.manifest().sideEffect, false);
});

test("runtime: exposes all manifests and executes a node with x-api-token header", async () => {
  const seen: Call[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    seen.push({
      url: String(input),
      method: init?.method ?? "GET",
      headers: normalizeHeaders(init?.headers),
      body: typeof init?.body === "string" ? init.body : "",
    });
    return new Response(
      JSON.stringify({
        success: true,
        data: { items: [] },
        additional_data: { next_cursor: null },
      }),
      { status: 200 },
    );
  }) as typeof fetch;
  try {
    const rt = connectorRuntime({ default: allNodes });
    const manifests = (await rt({ __runbase: "manifest" })) as { id: string }[];
    assert.deepEqual(
      manifests.map((m) => m.id),
      ["pipedrive.upsert_person", "pipedrive.create_deal", "pipedrive.search"],
    );
    const result = await rt(
      { __runbase: "run", node: "pipedrive.search", input: { term: "Acme" } },
      { secrets: { [API_KEY_SECRET]: TEST_SECRET } },
    );
    assert.deepEqual(result, {
      branch: "ok",
      output: { items: [], nextCursor: null },
    });
  } finally {
    globalThis.fetch = realFetch;
  }
  assert.equal(seen.length, 1);
  assert.equal(seen[0]!.headers["x-api-token"], TEST_SECRET);
  assert.equal(seen[0]!.url.includes(TEST_SECRET), false);
});

test("auth: rejects a missing or whitespace-only API key without calling fetch", async () => {
  const { calls, fetch } = mock({ status: 200, body: { success: true } });
  await assert.rejects(
    search.execute({ term: "Acme" }, { fetch }),
    /pick the API key in the step/,
  );
  await assert.rejects(
    createDeal.execute({ title: "Renewal" }, { fetch, apiKey: "   " }),
    /pick the API key in the step/,
  );
  assert.equal(calls.length, 0);
});

test("pipedrive.upsert_person: creates a new person when search finds no match", async () => {
  const { calls, fetch } = mock(
    { status: 200, body: { success: true, data: { items: [] } } },
    {
      status: 201,
      body: {
        success: true,
        data: {
          id: 401,
          name: "Ada Lovelace",
          emails: [{ value: "ada@example.com", primary: true, label: "work" }],
          phones: [{ value: "+33123456789", primary: true, label: "work" }],
          org_id: 19,
        },
      },
    },
  );

  const res = await upsertPerson.execute(
    {
      email: "ada@example.com",
      name: "Ada Lovelace",
      phone: "+33123456789",
      organizationId: 19,
      ownerId: 7,
      visibleTo: 3,
    },
    { fetch, apiKey: TEST_SECRET },
  );

  assert.deepEqual(res, {
    branch: "ok",
    output: {
      id: 401,
      name: "Ada Lovelace",
      email: "ada@example.com",
      phone: "+33123456789",
      organizationId: 19,
      created: true,
    },
  });
  assert.equal(calls.length, 2);
  assert.equal(calls[0]!.method, "GET");
  const searchUrl = new URL(calls[0]!.url);
  assert.equal(searchUrl.origin, "https://api.pipedrive.com");
  assert.equal(searchUrl.pathname, "/api/v2/persons/search");
  assert.equal(searchUrl.searchParams.get("term"), "ada@example.com");
  assert.equal(searchUrl.searchParams.get("fields"), "email");
  assert.equal(searchUrl.searchParams.get("exact_match"), "true");
  assert.equal(searchUrl.searchParams.get("api_token"), null);
  assert.equal(calls[0]!.headers["x-api-token"], TEST_SECRET);

  assert.equal(calls[1]!.method, "POST");
  assert.equal(calls[1]!.url, "https://api.pipedrive.com/api/v2/persons");
  assert.equal(calls[1]!.headers["content-type"], "application/json");
  assert.deepEqual(JSON.parse(calls[1]!.body), {
    name: "Ada Lovelace",
    emails: [{ value: "ada@example.com", primary: true, label: "work" }],
    phones: [{ value: "+33123456789", primary: true, label: "work" }],
    org_id: 19,
    owner_id: 7,
    visible_to: 3,
  });
});

test("pipedrive.upsert_person: updates existing person matched case-insensitively by email", async () => {
  const { calls, fetch } = mock(
    {
      status: 200,
      body: {
        success: true,
        data: {
          items: [
            {
              result_score: 0.99,
              item: {
                id: 88,
                name: "Old Name",
                emails: ["ADA@Example.COM"],
              },
            },
          ],
        },
      },
    },
    {
      status: 200,
      body: {
        success: true,
        data: {
          id: 88,
          name: "Ada Updated",
          emails: [{ value: "ada@example.com", primary: true, label: "work" }],
          phones: [],
          org_id: null,
        },
      },
    },
  );

  const res = await upsertPerson.execute(
    { email: "  ada@example.com ", name: " Ada Updated " },
    { fetch, apiKey: TEST_SECRET },
  );

  assert.deepEqual(res, {
    branch: "ok",
    output: {
      id: 88,
      name: "Ada Updated",
      email: "ada@example.com",
      phone: null,
      organizationId: null,
      created: false,
    },
  });
  assert.equal(calls.length, 2);
  assert.equal(calls[1]!.method, "PATCH");
  assert.equal(calls[1]!.url, "https://api.pipedrive.com/api/v2/persons/88");
  const patchBody = JSON.parse(calls[1]!.body) as Record<string, unknown>;
  assert.equal("emails" in patchBody, false);
  assert.equal("phones" in patchBody, false);
  assert.deepEqual(patchBody, {
    name: "Ada Updated",
  });
});

test("pipedrive.upsert_person: preserves existing emails and appends new phone without overwriting existing phones", async () => {
  const { calls, fetch } = mock(
    {
      status: 200,
      body: {
        success: true,
        data: {
          items: [
            {
              item: {
                id: 88,
                name: "Ada Old",
                emails: ["ada@example.com"],
              },
            },
          ],
        },
      },
    },
    {
      status: 200,
      body: {
        success: true,
        data: {
          id: 88,
          name: "Ada Old",
          emails: [
            { value: "ada@example.com", primary: true, label: "work" },
            {
              value: "ada+personal@example.com",
              primary: false,
              label: "home",
            },
          ],
          phones: [
            { value: "+33611111111", primary: true, label: "mobile" },
            { value: "+33622222222", primary: false, label: "home" },
          ],
        },
      },
    },
    {
      status: 200,
      body: {
        success: true,
        data: {
          id: 88,
          name: "Ada Updated",
          emails: [
            { value: "ada@example.com", primary: true, label: "work" },
            {
              value: "ada+personal@example.com",
              primary: false,
              label: "home",
            },
          ],
          phones: [
            { value: "+33611111111", primary: true, label: "mobile" },
            { value: "+33622222222", primary: false, label: "home" },
            { value: "+33633333333", primary: false, label: "work" },
          ],
          org_id: null,
        },
      },
    },
  );

  const res = await upsertPerson.execute(
    {
      email: "ada@example.com",
      name: "Ada Updated",
      phone: "+33633333333",
    },
    { fetch, apiKey: TEST_SECRET },
  );

  assert.equal(res.output.created, false);
  assert.equal(res.output.email, "ada@example.com");
  assert.equal(res.output.phone, "+33611111111");
  assert.equal(calls.length, 3);
  assert.equal(calls[1]!.method, "GET");
  assert.equal(calls[1]!.url, "https://api.pipedrive.com/api/v2/persons/88");
  assert.equal(calls[2]!.method, "PATCH");
  assert.equal(calls[2]!.url, "https://api.pipedrive.com/api/v2/persons/88");

  const patchBody = JSON.parse(calls[2]!.body) as Record<string, unknown>;
  assert.equal("emails" in patchBody, false);
  assert.deepEqual(patchBody, {
    name: "Ada Updated",
    phones: [
      { value: "+33611111111", primary: true, label: "mobile" },
      { value: "+33622222222", primary: false, label: "home" },
      { value: "+33633333333", primary: false, label: "work" },
    ],
  });
});

test("pipedrive.upsert_person: does not duplicate an existing phone on update", async () => {
  const { calls, fetch } = mock(
    {
      status: 200,
      body: {
        success: true,
        data: {
          items: [
            {
              item: {
                id: 89,
                name: "Ada",
                emails: ["ada@example.com"],
              },
            },
          ],
        },
      },
    },
    {
      status: 200,
      body: {
        success: true,
        data: {
          id: 89,
          name: "Ada",
          emails: [{ value: "ada@example.com", primary: true }],
          phones: [
            { value: "+33 6 11 11 11 11", primary: true, label: "mobile" },
          ],
        },
      },
    },
    {
      status: 200,
      body: {
        success: true,
        data: {
          id: 89,
          name: "Ada",
          emails: [{ value: "ada@example.com", primary: true }],
          phones: [
            { value: "+33 6 11 11 11 11", primary: true, label: "mobile" },
          ],
        },
      },
    },
  );

  await upsertPerson.execute(
    { email: "ada@example.com", name: "Ada", phone: "+33611111111" },
    { fetch, apiKey: TEST_SECRET },
  );

  assert.equal(calls.length, 3);
  const patchBody = JSON.parse(calls[2]!.body) as Record<string, unknown>;
  assert.equal("emails" in patchBody, false);
  assert.equal("phones" in patchBody, false);
  assert.deepEqual(patchBody, { name: "Ada" });
});

test("pipedrive.upsert_person: sets primary when appending first phone to existing person", async () => {
  const { calls, fetch } = mock(
    {
      status: 200,
      body: {
        success: true,
        data: {
          items: [
            {
              item: {
                id: 90,
                name: "Ada",
                emails: ["ada@example.com"],
              },
            },
          ],
        },
      },
    },
    {
      status: 200,
      body: {
        success: true,
        data: {
          id: 90,
          name: "Ada",
          emails: [{ value: "ada@example.com", primary: true }],
          phones: [],
        },
      },
    },
    {
      status: 200,
      body: {
        success: true,
        data: {
          id: 90,
          name: "Ada",
          emails: [{ value: "ada@example.com", primary: true }],
          phones: [{ value: "+33699999999", primary: true, label: "work" }],
        },
      },
    },
  );

  await upsertPerson.execute(
    { email: "ada@example.com", name: "Ada", phone: "+33699999999" },
    { fetch, apiKey: TEST_SECRET },
  );

  const patchBody = JSON.parse(calls[2]!.body) as Record<string, unknown>;
  assert.equal("emails" in patchBody, false);
  assert.deepEqual(patchBody, {
    name: "Ada",
    phones: [{ value: "+33699999999", primary: true, label: "work" }],
  });
});

test("pipedrive.upsert_person: ignores search results whose email is not an exact match", async () => {
  const { calls, fetch } = mock(
    {
      status: 200,
      body: {
        success: true,
        data: {
          items: [
            {
              result_score: 0.6,
              item: {
                id: 55,
                name: "Other Ada",
                emails: [{ value: "ada+other@example.com", primary: true }],
              },
            },
          ],
        },
      },
    },
    {
      status: 201,
      body: {
        success: true,
        data: {
          id: 56,
          name: "Ada Exact",
          primary_email: "ada@example.com",
        },
      },
    },
  );

  const res = await upsertPerson.execute(
    { email: "ada@example.com", name: "Ada Exact" },
    { fetch, apiKey: TEST_SECRET },
  );

  assert.equal(res.output.id, 56);
  assert.equal(res.output.created, true);
  assert.equal(calls[1]!.method, "POST");
  assert.equal(calls[1]!.url, "https://api.pipedrive.com/api/v2/persons");
});

test("pipedrive.upsert_person: matches primary_email and handles nested org_id object", async () => {
  const { calls, fetch } = mock(
    {
      status: 200,
      body: {
        success: true,
        data: {
          items: [
            {
              item: {
                id: 312,
                name: "Grace",
                primary_email: "grace@navy.mil",
              },
            },
          ],
        },
      },
    },
    {
      status: 200,
      body: {
        success: true,
        data: {
          id: 312,
          name: "Grace Hopper",
          emails: [
            { value: "secondary@navy.mil", primary: false },
            { value: "grace@navy.mil", primary: true },
          ],
          phones: [{ value: "+15550100", primary: true }],
          org_id: { value: 90, name: "Navy" },
        },
      },
    },
  );

  const res = await upsertPerson.execute(
    { email: "grace@navy.mil", name: "Grace Hopper" },
    { fetch, apiKey: TEST_SECRET },
  );

  assert.deepEqual(res.output, {
    id: 312,
    name: "Grace Hopper",
    email: "grace@navy.mil",
    phone: "+15550100",
    organizationId: 90,
    created: false,
  });
  assert.equal(calls[1]!.method, "PATCH");
  assert.equal(calls[1]!.url, "https://api.pipedrive.com/api/v2/persons/312");
});

test("pipedrive.upsert_person: URL-encodes emails containing + and special characters", async () => {
  const { calls, fetch } = mock(
    { status: 200, body: { success: true, data: { items: [] } } },
    { status: 201, body: { success: true, data: { id: 9, name: "Lead" } } },
  );

  await upsertPerson.execute(
    { email: "lead+promo@acme.io", name: "Lead" },
    { fetch, apiKey: TEST_SECRET },
  );

  assert.match(calls[0]!.url, /term=lead%2Bpromo%40acme\.io/);
});

test("pipedrive.upsert_person: validates email, name, visibleTo and missing response id", async () => {
  const { calls, fetch } = mock({
    status: 200,
    body: { success: true, data: {} },
  });

  await assert.rejects(
    upsertPerson.execute(
      { email: "not-an-email", name: "Ada" },
      { fetch, apiKey: TEST_SECRET },
    ),
    /valid email address/,
  );
  await assert.rejects(
    upsertPerson.execute(
      { email: "ada@example.com", name: "   " },
      { fetch, apiKey: TEST_SECRET },
    ),
    /name cannot be blank/,
  );
  await assert.rejects(
    upsertPerson.execute(
      { email: "ada@example.com", name: "Ada", phone: "   " },
      { fetch, apiKey: TEST_SECRET },
    ),
    /phone cannot be blank/,
  );
  await assert.rejects(
    upsertPerson.execute(
      { email: "ada@example.com", name: "Ada", visibleTo: 9 },
      { fetch, apiKey: TEST_SECRET },
    ),
    /invalid input/,
  );
  assert.equal(calls.length, 0);

  const missingIdMock = mock(
    { status: 200, body: { success: true, data: { items: [] } } },
    { status: 201, body: { success: true, data: { name: "No ID" } } },
  );
  await assert.rejects(
    upsertPerson.execute(
      { email: "ada@example.com", name: "No ID" },
      { fetch: missingIdMock.fetch, apiKey: TEST_SECRET },
    ),
    /without a numeric id/,
  );
});

test("pipedrive.create_deal: creates a minimal deal with default status open", async () => {
  const { calls, fetch } = mock({
    status: 201,
    body: {
      success: true,
      data: {
        id: 700,
        title: "Starter Plan",
        value: null,
        currency: null,
        status: "open",
        person_id: null,
        org_id: null,
        stage_id: 1,
      },
    },
  });

  const res = await createDeal.execute(
    { title: "  Starter Plan  " },
    { fetch, apiKey: TEST_SECRET },
  );

  assert.deepEqual(res, {
    branch: "ok",
    output: {
      id: 700,
      title: "Starter Plan",
      value: null,
      currency: null,
      status: "open",
      personId: null,
      organizationId: null,
      stageId: 1,
    },
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.method, "POST");
  assert.equal(calls[0]!.url, "https://api.pipedrive.com/api/v2/deals");
  assert.equal(calls[0]!.headers["x-api-token"], TEST_SECRET);
  assert.deepEqual(JSON.parse(calls[0]!.body), {
    title: "Starter Plan",
    status: "open",
  });
});

test("pipedrive.create_deal: maps all optional fields and uppercases ISO currency", async () => {
  const { calls, fetch } = mock({
    status: 201,
    body: {
      success: true,
      data: {
        id: 701,
        title: "Enterprise Expansion",
        value: 24000,
        currency: "EUR",
        status: "won",
        person_id: 42,
        org_id: 15,
        stage_id: 4,
      },
    },
  });

  const res = await createDeal.execute(
    {
      title: "Enterprise Expansion",
      value: 24000,
      currency: "eur",
      personId: 42,
      organizationId: 15,
      stageId: 4,
      pipelineId: 2,
      ownerId: 9,
      status: "won",
      expectedCloseDate: "2026-12-31",
    },
    { fetch, apiKey: TEST_SECRET },
  );

  assert.deepEqual(res.output, {
    id: 701,
    title: "Enterprise Expansion",
    value: 24000,
    currency: "EUR",
    status: "won",
    personId: 42,
    organizationId: 15,
    stageId: 4,
  });
  assert.deepEqual(JSON.parse(calls[0]!.body), {
    title: "Enterprise Expansion",
    status: "won",
    value: 24000,
    currency: "EUR",
    person_id: 42,
    org_id: 15,
    stage_id: 4,
    pipeline_id: 2,
    owner_id: 9,
    expected_close_date: "2026-12-31",
  });
});

test("pipedrive.create_deal: accepts zero value and nested v1-style reference objects", async () => {
  const { calls, fetch } = mock({
    status: 200,
    body: {
      success: true,
      data: {
        id: 702,
        title: "Pilot Deal",
        value: 0,
        currency: "USD",
        status: "open",
        person_id: { value: 124, name: "Jane" },
        org_id: { value: 45, name: "Acme" },
        stage_id: 2,
      },
    },
  });

  const res = await createDeal.execute(
    { title: "Pilot Deal", value: 0, currency: "USD" },
    { fetch, apiKey: TEST_SECRET },
  );

  assert.deepEqual(res.output, {
    id: 702,
    title: "Pilot Deal",
    value: 0,
    currency: "USD",
    status: "open",
    personId: 124,
    organizationId: 45,
    stageId: 2,
  });
  assert.equal(JSON.parse(calls[0]!.body).value, 0);

  const leapMock = mock({
    status: 201,
    body: {
      success: true,
      data: { id: 703, title: "Leap Deal", status: "open" },
    },
  });
  await createDeal.execute(
    { title: "Leap Deal", expectedCloseDate: "2028-02-29" },
    { fetch: leapMock.fetch, apiKey: TEST_SECRET },
  );
  assert.equal(
    JSON.parse(leapMock.calls[0]!.body).expected_close_date,
    "2028-02-29",
  );
});

test("pipedrive.create_deal: validates title, value, currency, expectedCloseDate and response id", async () => {
  const { calls, fetch } = mock({
    status: 201,
    body: { success: true, data: {} },
  });

  await assert.rejects(
    createDeal.execute({ title: "   " }, { fetch, apiKey: TEST_SECRET }),
    /title cannot be blank/,
  );
  await assert.rejects(
    createDeal.execute(
      { title: "Deal", value: -10 },
      { fetch, apiKey: TEST_SECRET },
    ),
    /invalid input/,
  );
  await assert.rejects(
    createDeal.execute(
      { title: "Deal", currency: "12A" },
      { fetch, apiKey: TEST_SECRET },
    ),
    /3-letter ISO code/,
  );
  await assert.rejects(
    createDeal.execute(
      { title: "Deal", expectedCloseDate: "31-12-2026" },
      { fetch, apiKey: TEST_SECRET },
    ),
    /YYYY-MM-DD/,
  );
  for (const invalidDate of [
    "2026-99-99",
    "2026-02-30",
    "2026-02-29",
    "2026-04-31",
    "   ",
  ]) {
    await assert.rejects(
      createDeal.execute(
        { title: "Deal", expectedCloseDate: invalidDate },
        { fetch, apiKey: TEST_SECRET },
      ),
      /valid YYYY-MM-DD date/,
    );
  }
  await assert.rejects(
    createDeal.execute(
      { title: "Deal", status: "archived" },
      { fetch, apiKey: TEST_SECRET },
    ),
    /invalid input/,
  );
  assert.equal(calls.length, 0);

  await assert.rejects(
    createDeal.execute({ title: "No ID" }, { fetch, apiKey: TEST_SECRET }),
    /without a numeric id/,
  );
});

test("pipedrive.search: searches persons, organizations and deals and normalizes all entity shapes", async () => {
  const { calls, fetch } = mock({
    status: 200,
    body: {
      success: true,
      data: {
        items: [
          {
            result_score: 0.92,
            item: {
              id: 101,
              type: "person",
              name: "Jane Doe",
              emails: [{ value: "jane@acme.com", primary: true }],
              phones: [{ value: "+33600000001", primary: true }],
              organization: { id: 10, name: "Acme Corp" },
            },
          },
          {
            result_score: 0.85,
            item: {
              id: 10,
              type: "organization",
              name: "Acme Corp",
            },
          },
          {
            result_score: 0.78,
            item: {
              id: 500,
              type: "deal",
              title: "Acme Annual License",
              value: 18500,
              currency: "EUR",
              status: "open",
              person: { id: 101, name: "Jane Doe" },
              organization: { id: 10, name: "Acme Corp" },
            },
          },
        ],
      },
      additional_data: { next_cursor: "cursor_page_2" },
    },
  });

  const res = await search.execute(
    { term: "Acme" },
    { fetch, apiKey: TEST_SECRET },
  );

  assert.deepEqual(res, {
    branch: "ok",
    output: {
      items: [
        {
          id: 101,
          type: "person",
          name: "Jane Doe",
          email: "jane@acme.com",
          phone: "+33600000001",
          value: null,
          currency: null,
          status: null,
          organizationId: 10,
          organizationName: "Acme Corp",
          personId: null,
          personName: null,
          score: 0.92,
        },
        {
          id: 10,
          type: "organization",
          name: "Acme Corp",
          email: null,
          phone: null,
          value: null,
          currency: null,
          status: null,
          organizationId: null,
          organizationName: null,
          personId: null,
          personName: null,
          score: 0.85,
        },
        {
          id: 500,
          type: "deal",
          name: "Acme Annual License",
          email: null,
          phone: null,
          value: 18500,
          currency: "EUR",
          status: "open",
          organizationId: 10,
          organizationName: "Acme Corp",
          personId: 101,
          personName: "Jane Doe",
          score: 0.78,
        },
      ],
      nextCursor: "cursor_page_2",
    },
  });

  const url = new URL(calls[0]!.url);
  assert.equal(url.pathname, "/api/v2/itemSearch");
  assert.equal(url.searchParams.get("term"), "Acme");
  assert.equal(url.searchParams.get("item_types"), "person,organization,deal");
  assert.equal(url.searchParams.get("limit"), "50");
  assert.equal(url.searchParams.get("exact_match"), null);
  assert.equal(url.searchParams.get("cursor"), null);
  assert.equal(calls[0]!.headers["x-api-token"], TEST_SECRET);
});

test("pipedrive.search: deduplicates itemTypes, forwards exactMatch, limit and cursor pagination", async () => {
  const { calls, fetch } = mock(
    {
      status: 200,
      body: {
        success: true,
        data: { items: [] },
        additional_data: { next_cursor: "next+cursor/2==" },
      },
    },
    {
      status: 200,
      body: {
        success: true,
        data: { items: [] },
        additional_data: { next_cursor: null },
      },
    },
  );

  const page1 = await search.execute(
    {
      term: "X",
      itemTypes: ["deal", "deal", "person"],
      exactMatch: true,
      limit: 25,
    },
    { fetch, apiKey: TEST_SECRET },
  );
  assert.equal(page1.output.nextCursor, "next+cursor/2==");

  const page2 = await search.execute(
    {
      term: "X",
      itemTypes: ["deal"],
      exactMatch: true,
      limit: 25,
      cursor: page1.output.nextCursor!,
    },
    { fetch, apiKey: TEST_SECRET },
  );
  assert.equal(page2.output.nextCursor, null);

  const u1 = new URL(calls[0]!.url);
  assert.equal(u1.searchParams.get("term"), "X");
  assert.equal(u1.searchParams.get("item_types"), "deal,person");
  assert.equal(u1.searchParams.get("exact_match"), "true");
  assert.equal(u1.searchParams.get("limit"), "25");

  const u2 = new URL(calls[1]!.url);
  assert.equal(u2.searchParams.get("cursor"), "next+cursor/2==");
  assert.match(calls[1]!.url, /cursor=next%2Bcursor%2F2%3D%3D/);
});

test("pipedrive.search: encodes query terms containing &, /, spaces and unicode", async () => {
  const { calls, fetch } = mock({
    status: 200,
    body: { success: true, data: { items: [] } },
  });

  await search.execute({ term: "R&D / Café" }, { fetch, apiKey: TEST_SECRET });

  const url = new URL(calls[0]!.url);
  assert.equal(url.searchParams.get("term"), "R&D / Café");
  assert.equal(calls[0]!.url.includes("term=R&D"), false);
});

test("pipedrive.search: skips malformed entries without numeric ids", async () => {
  const { fetch } = mock({
    status: 200,
    body: {
      success: true,
      data: {
        items: [
          { result_score: 0.5 },
          { item: { type: "person", name: "Missing Id" } },
          { item: { id: 7, type: "organization", name: "Valid Org" } },
        ],
      },
    },
  });

  const res = await search.execute(
    { term: "Valid" },
    { fetch, apiKey: TEST_SECRET },
  );
  assert.equal(res.output.items.length, 1);
  assert.equal(res.output.items[0]!.id, 7);
  assert.equal(res.output.items[0]!.name, "Valid Org");
});

test("pipedrive.search: validates term length, itemTypes and limit bounds", async () => {
  const { calls, fetch } = mock({
    status: 200,
    body: { success: true, data: { items: [] } },
  });

  await assert.rejects(
    search.execute({ term: "a" }, { fetch, apiKey: TEST_SECRET }),
    /at least 2 characters/,
  );
  await assert.rejects(
    search.execute({ term: "   " }, { fetch, apiKey: TEST_SECRET }),
    /at least 2 characters/,
  );
  await assert.rejects(
    search.execute(
      { term: "Acme", itemTypes: [] },
      { fetch, apiKey: TEST_SECRET },
    ),
    /invalid input/,
  );
  await assert.rejects(
    search.execute(
      { term: "Acme", limit: 101 },
      { fetch, apiKey: TEST_SECRET },
    ),
    /invalid input/,
  );
  await assert.rejects(
    search.execute({ term: "Acme", limit: 0 }, { fetch, apiKey: TEST_SECRET }),
    /invalid input/,
  );
  assert.equal(calls.length, 0);
});

test("errors: surfaces JSON error and error_info with HTTP status", async () => {
  const { fetch } = mock({
    status: 401,
    body: {
      success: false,
      error: "Unauthorized",
      error_info: "Invalid API token",
    },
  });

  await assert.rejects(
    createDeal.execute({ title: "Demo" }, { fetch, apiKey: TEST_SECRET }),
    (err: unknown) => {
      assert.ok(err instanceof PipedriveApiError);
      assert.equal(err.status, 401);
      assert.match(
        err.message,
        /Pipedrive API failed \(401 Unauthorized — Invalid API token\)/,
      );
      return true;
    },
  );
});

test("errors: surfaces non-JSON HTTP failure body", async () => {
  const { fetch } = mock({
    status: 502,
    body: "Bad Gateway upstream",
  });

  await assert.rejects(
    search.execute({ term: "Acme" }, { fetch, apiKey: TEST_SECRET }),
    /Pipedrive API failed \(502 Bad Gateway upstream\)/,
  );
});

test("errors: surfaces HTTP 200 payload with success=false", async () => {
  const { fetch } = mock({
    status: 200,
    body: { success: false, error: "Stage does not exist" },
  });

  await assert.rejects(
    createDeal.execute(
      { title: "Demo", stageId: 999 },
      { fetch, apiKey: TEST_SECRET },
    ),
    (err: unknown) => {
      assert.ok(err instanceof PipedriveApiError);
      assert.equal(err.status, 200);
      assert.match(err.message, /Stage does not exist/);
      return true;
    },
  );
});

test("errors: surfaces invalid JSON on 200 OK response", async () => {
  const { fetch } = mock({
    status: 200,
    body: "<html>proxy error</html>",
  });

  await assert.rejects(
    search.execute({ term: "Acme" }, { fetch, apiKey: TEST_SECRET }),
    /Pipedrive API returned invalid JSON \(200/,
  );
});

test("security: redacts raw and URL-encoded API token from HTTP errors", async () => {
  const specialToken = "mock-key+plus/slash=eq";
  const encodedToken = encodeURIComponent(specialToken);
  const { fetch } = mock({
    status: 403,
    body: {
      error: `Rejected token ${specialToken} and query ${encodedToken}`,
    },
  });

  await assert.rejects(
    search.execute({ term: "Acme" }, { fetch, apiKey: specialToken }),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.equal(err.message.includes(specialToken), false);
      assert.equal(err.message.includes(encodedToken), false);
      assert.match(err.message, /\[REDACTED\]/);
      return true;
    },
  );
});

test("security: redacts API token from invalid JSON and fetch network errors", async () => {
  const secretToken = "mock-net-secret/token";
  const badJsonMock = mock({
    status: 200,
    body: `invalid body containing ${secretToken}`,
  });
  await assert.rejects(
    search.execute(
      { term: "Acme" },
      {
        fetch: badJsonMock.fetch,
        apiKey: secretToken,
      },
    ),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.equal(err.message.includes(secretToken), false);
      assert.match(err.message, /\[REDACTED\]/);
      return true;
    },
  );

  const throwingFetch: typeof globalThis.fetch = async () => {
    throw new TypeError(`connection failed for ${secretToken}`);
  };
  await assert.rejects(
    createDeal.execute(
      { title: "Demo" },
      { fetch: throwingFetch, apiKey: secretToken },
    ),
    (err: unknown) => {
      assert.ok(err instanceof Error);
      assert.equal(err.message.includes(secretToken), false);
      assert.match(err.message, /Pipedrive API request failed: .*\[REDACTED\]/);
      return true;
    },
  );
});

test("rate limit 429: exposes Retry-After seconds and x-ratelimit-* metadata", async () => {
  const { fetch } = mock({
    status: 429,
    body: {
      success: false,
      error: `Too many requests for ${TEST_SECRET}`,
    },
    headers: {
      "retry-after": "12",
      "x-ratelimit-limit": "10",
      "x-ratelimit-remaining": "0",
      "x-ratelimit-reset": "2",
    },
  });

  await assert.rejects(
    search.execute({ term: "Acme" }, { fetch, apiKey: TEST_SECRET }),
    (err: unknown) => {
      assert.ok(err instanceof PipedriveApiError);
      assert.equal(err.status, 429);
      assert.equal(err.retryAfterSeconds, 12);
      assert.equal(err.rateLimitLimit, 10);
      assert.equal(err.rateLimitRemaining, 0);
      assert.equal(err.rateLimitReset, 2);
      assert.match(
        err.message,
        /Pipedrive API rate limited \(429, retry after 12s\)/,
      );
      assert.equal(err.message.includes(TEST_SECRET), false);
      assert.match(err.message, /\[REDACTED\]/);
      return true;
    },
  );
});

test("rate limit 429: falls back to x-ratelimit-reset when Retry-After is absent", async () => {
  const { fetch } = mock({
    status: 429,
    body: { success: false, error: "Rate limit exceeded" },
    headers: {
      "x-ratelimit-limit": "80",
      "x-ratelimit-remaining": "0",
      "x-ratelimit-reset": "4",
    },
  });

  await assert.rejects(
    createDeal.execute({ title: "Burst" }, { fetch, apiKey: TEST_SECRET }),
    (err: unknown) => {
      assert.ok(err instanceof PipedriveApiError);
      assert.equal(err.status, 429);
      assert.equal(err.retryAfterSeconds, 4);
      assert.equal(err.rateLimitReset, 4);
      assert.match(err.message, /retry after 4s/);
      return true;
    },
  );
});

test("rate limit 429: parses HTTP-date Retry-After header", async () => {
  const futureDate = new Date(Date.now() + 30_000).toUTCString();
  const { fetch } = mock({
    status: 429,
    body: { success: false, error: "Slow down" },
    headers: {
      "retry-after": futureDate,
    },
  });

  await assert.rejects(
    search.execute({ term: "Acme" }, { fetch, apiKey: TEST_SECRET }),
    (err: unknown) => {
      assert.ok(err instanceof PipedriveApiError);
      assert.equal(err.status, 429);
      assert.ok(
        err.retryAfterSeconds !== null &&
          err.retryAfterSeconds >= 25 &&
          err.retryAfterSeconds <= 35,
      );
      assert.match(err.message, /retry after \d+s/);
      return true;
    },
  );
});

test("rate limit 429: handles missing rate-limit headers gracefully", async () => {
  const { fetch } = mock({
    status: 429,
    body: "Too Many Requests",
  });

  await assert.rejects(
    upsertPerson.execute(
      { email: "ada@example.com", name: "Ada" },
      { fetch, apiKey: TEST_SECRET },
    ),
    (err: unknown) => {
      assert.ok(err instanceof PipedriveApiError);
      assert.equal(err.status, 429);
      assert.equal(err.retryAfterSeconds, null);
      assert.equal(err.rateLimitLimit, null);
      assert.equal(err.rateLimitRemaining, null);
      assert.equal(err.rateLimitReset, null);
      assert.match(
        err.message,
        /Pipedrive API rate limited \(429\): Too Many Requests/,
      );
      return true;
    },
  );
});
