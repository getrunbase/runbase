// Apify connector against a simulated fetch (no network call).
import { test } from "node:test";
import assert from "node:assert/strict";
import { OPTIONS_QUERY } from "@getrunbase/node-sdk";
import { getDatasetItems, normaliseActorId, runActor } from "./index";

type Call = {
  url: string;
  method: string;
  body: string;
  headers: Record<string, string>;
};
function mock(status: number, body: unknown) {
  const calls: Call[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    calls.push({
      url: String(input),
      method: init?.method ?? "GET",
      body: String(init?.body ?? ""),
      headers: (init?.headers ?? {}) as Record<string, string>,
    });
    return new Response(
      typeof body === "string" ? body : JSON.stringify(body),
      {
        status,
      },
    );
  };
  return { calls, fetch };
}
const TOKEN = "apify_api_SECRET123";

const run = {
  data: {
    id: "run1",
    status: "SUCCEEDED",
    defaultDatasetId: "ds1",
    startedAt: "2026-01-01T00:00:00.000Z",
    finishedAt: "2026-01-01T00:00:30.000Z",
  },
};

test("apify.run_actor: posts the input with a Bearer token", async () => {
  const { calls, fetch } = mock(201, run);
  const input = { searchStringsArray: ["dentist"], locationQuery: "Lyon" };
  const r = await runActor.execute(
    { actorId: "compass/crawler-google-places", input, memoryMbytes: 1024 },
    { fetch, apiKey: TOKEN },
  );
  assert.deepEqual(r.output, {
    runId: "run1",
    status: "SUCCEEDED",
    defaultDatasetId: "ds1",
    actorId: "compass~crawler-google-places",
    startedAt: "2026-01-01T00:00:00.000Z",
    finishedAt: "2026-01-01T00:00:30.000Z",
  });
  const c = calls[0]!;
  assert.equal(c.method, "POST");
  assert.equal(
    c.url,
    "https://api.apify.com/v2/acts/compass~crawler-google-places/runs?waitForFinish=60&memory=1024",
  );
  assert.deepEqual(JSON.parse(c.body), input);
  assert.equal(c.headers.authorization, `Bearer ${TOKEN}`);
  assert.ok(!c.url.includes(TOKEN));
});

test("apify.run_actor: still running run, default empty input", async () => {
  const { calls, fetch } = mock(201, {
    data: { ...run.data, status: "RUNNING", finishedAt: null },
  });
  const r = await runActor.execute(
    { actorId: "api_harbor~website-intelligence", waitForFinishSecs: 5 },
    { fetch, apiKey: TOKEN },
  );
  assert.equal(r.output.status, "RUNNING");
  assert.equal(r.output.finishedAt, null);
  assert.match(calls[0]!.url, /\?waitForFinish=5$/);
  assert.equal(calls[0]!.body, "{}");
});

test("apify.run_actor: waitForFinishSecs is bounded to 60", async () => {
  const { fetch } = mock(201, run);
  await assert.rejects(
    runActor.execute(
      { actorId: "a~b", waitForFinishSecs: 300 },
      { fetch, apiKey: TOKEN },
    ),
    /invalid input/,
  );
});

test("normaliseActorId: slash becomes tilde", () => {
  assert.equal(
    normaliseActorId(" lofomachines/google-serp-scraper "),
    "lofomachines~google-serp-scraper",
  );
  assert.equal(normaliseActorId("a~b"), "a~b");
});

test("apify.get_dataset_items: reads clean JSON items", async () => {
  const items = [{ title: "A" }, { title: "B" }];
  const { calls, fetch } = mock(200, items);
  const r = await getDatasetItems.execute(
    { datasetId: "ds1", limit: 2, offset: 10, fields: ["title", "url"] },
    { fetch, apiKey: TOKEN },
  );
  assert.deepEqual(r.output, { items, count: 2, offset: 10 });
  assert.equal(calls[0]!.method, "GET");
  assert.equal(
    calls[0]!.url,
    "https://api.apify.com/v2/datasets/ds1/items?clean=true&format=json&limit=2&offset=10&fields=title%2Curl",
  );
  assert.equal(calls[0]!.headers.authorization, `Bearer ${TOKEN}`);
});

test("apify.get_dataset_items: limit max 1000", async () => {
  const { fetch } = mock(200, []);
  await assert.rejects(
    getDatasetItems.execute(
      { datasetId: "d", limit: 1001 },
      { fetch, apiKey: TOKEN },
    ),
    /invalid input/,
  );
});

test("options: empty search lists the account's actors", async () => {
  const { calls, fetch } = mock(200, {
    data: { items: [{ username: "me", name: "my-actor", title: "My actor" }] },
  });
  const opts = await runActor.loadOptions(
    "actorId",
    {},
    { fetch, apiKey: TOKEN },
  );
  assert.deepEqual(opts, [
    { value: "me~my-actor", label: "My actor (me/my-actor)" },
  ]);
  assert.equal(calls[0]!.url, "https://api.apify.com/v2/acts?limit=100&desc=1");
});

test("options: typed text returns matching own actors first, then the Store", async () => {
  const urls: string[] = [];
  const fetch: typeof globalThis.fetch = async (input) => {
    const url = String(input);
    urls.push(url);
    const items = url.includes("/store")
      ? [
          {
            username: "compass",
            name: "crawler-google-places",
            title: "Google Maps Scraper",
          },
          { username: "me", name: "maps", title: "My Google Maps" },
        ]
      : [
          { username: "me", name: "maps", title: "My Google Maps" },
          { username: "me", name: "other", title: "Other" },
        ];
    return new Response(JSON.stringify({ data: { items } }), { status: 200 });
  };
  const opts = await runActor.loadOptions(
    "actorId",
    { [OPTIONS_QUERY]: "google maps" },
    { fetch, apiKey: TOKEN },
  );
  assert.deepEqual(
    opts.map((o) => o.value),
    ["me~maps", "compass~crawler-google-places"],
  );
  assert.ok(
    urls.includes(
      "https://api.apify.com/v2/store?search=google%20maps&limit=20",
    ),
  );
});

test("options: an exact actor id resolves that actor first", async () => {
  const urls: string[] = [];
  const fetch: typeof globalThis.fetch = async (input) => {
    const url = String(input);
    urls.push(url);
    const actor = {
      username: "compass",
      name: "crawler-google-places",
      title: "Google Maps Scraper",
    };
    const body = url.endsWith("/acts/compass~crawler-google-places")
      ? { data: actor }
      : { data: { items: [] } };
    return new Response(JSON.stringify(body), { status: 200 });
  };
  const opts = await runActor.loadOptions(
    "actorId",
    { [OPTIONS_QUERY]: "compass~crawler-google-places" },
    { fetch, apiKey: TOKEN },
  );
  assert.deepEqual(opts, [
    {
      value: "compass~crawler-google-places",
      label: "Google Maps Scraper (compass/crawler-google-places)",
    },
  ]);
  assert.ok(
    urls.includes(
      "https://api.apify.com/v2/acts/compass~crawler-google-places",
    ),
  );
});

test("errors: Apify message surfaced, token redacted", async () => {
  const { fetch } = mock(404, {
    error: {
      type: "record-not-found",
      message: `Actor not found for ${TOKEN}`,
    },
  });
  await assert.rejects(
    runActor.execute({ actorId: "x/y" }, { fetch, apiKey: TOKEN }),
    (e: Error) => {
      assert.equal(
        e.message,
        "Apify API failed (404 Actor not found for [REDACTED])",
      );
      return true;
    },
  );
});

test("errors: missing token", async () => {
  const { calls, fetch } = mock(200, []);
  await assert.rejects(
    getDatasetItems.execute({ datasetId: "d" }, { fetch }),
    /Apify API token missing: pick the API key in the step/,
  );
  assert.equal(calls.length, 0);
});

test("manifest: API key, domain, options", () => {
  const m = runActor.manifest();
  assert.deepEqual(m.auth, {
    secrets: [],
    domains: ["api.apify.com"],
    apiKey: {
      label: "Apify API token",
    },
  });
  assert.deepEqual(m.options, ["actorId"]);
  assert.equal(getDatasetItems.manifest().sideEffect, false);
});

test("apify.run_actor: input schema is read from the actor's default build", async () => {
  const urls: string[] = [];
  const fetch: typeof globalThis.fetch = async (input) => {
    urls.push(String(input));
    return new Response(
      JSON.stringify({
        data: {
          inputSchema: JSON.stringify({
            title: "In",
            type: "object",
            properties: { q: { type: "string", title: "Query" } },
          }),
        },
      }),
      { status: 200 },
    );
  };
  const s = await runActor.loadSchema(
    "input",
    { actorId: "compass/crawler-google-places" },
    { fetch, apiKey: "t" },
  );
  assert.equal(
    urls[0],
    "https://api.apify.com/v2/acts/compass~crawler-google-places/builds/default",
  );
  assert.equal(s.type, "object");
  assert.deepEqual(Object.keys(s.properties as object), ["q"]);
});

test("apify.run_actor: no actor picked gives an empty schema without a call", async () => {
  const s = await runActor.loadSchema(
    "input",
    {},
    {
      fetch: async () => {
        throw new Error("no call expected");
      },
      apiKey: "t",
    },
  );
  assert.deepEqual(s, { type: "object", properties: {} });
});
