// Integration test (#203): requires DATABASE_URL and `deno` in the PATH.
// Attack surface of anonymous visitor calls on a public page.
import { test, after, before } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import postgres from "postgres";
import { sql as dsql } from "drizzle-orm";
import { withTenant, type TenantContext } from "../tenant";
import { functionsService as fn } from "../functions";
import { secretsService } from "../secrets";
import { markUntrusted } from "../runs/service";
import {
  hashPublicToken,
  openPublicToken,
  pageCallsFunction,
  sealPublicToken,
  PUBLIC_MAX_INPUT_BYTES,
  publicPagesService as pub,
} from "./public";
import { setCaptchaVerifier } from "./turnstile";

// Fresh workspaces only: a throwaway master key is enough when none is set.
process.env.SECRETS_MASTER_KEY ||= Buffer.alloc(32, 7).toString("base64");
const sql = postgres(process.env.DATABASE_URL!, { max: 1 });
after(() => setImmediate(() => process.exit(0)));

async function owner(name: string): Promise<TenantContext> {
  const [org] =
    await sql`insert into organizations (name) values (${name}) returning id`;
  const [ws] =
    await sql`insert into workspaces (organization_id, name) values (${org!.id}, 'Default') returning id`;
  const uid = crypto.randomUUID();
  await sql`insert into "user" (id, name, email) values (${uid}, ${name}, ${uid + "@x.io"})`;
  await sql`insert into memberships (user_id, organization_id, role) values (${uid}, ${org!.id}, 'owner')`;
  return {
    organizationId: org!.id,
    workspaceId: ws!.id,
    actor: { userId: uid },
  };
}

// The page names every function the tests call (a token only reaches the
// functions its own page calls), except "unlisted".
const PAGE_SRC = `call("double"); call('add-lead'); call(\`with-secret\`); call("private-fn"); call("nope");`;

async function page(ctx: TenantContext, published = true) {
  const [p] =
    await sql`insert into pages (organization_id, workspace_id, name, files, current_version)
    values (${ctx.organizationId}, ${ctx.workspaceId}, 'Site', ${sql.json({ "index.tsx": PAGE_SRC })}, ${published ? 1 : null})
    returning id`;
  if (published)
    await sql`insert into page_versions (organization_id, page_id, version, files, entry)
      values (${ctx.organizationId}, ${p!.id}, 1, ${sql.json({ "index.tsx": PAGE_SRC })}, 'index.tsx')`;
  return p!.id as string;
}

const schema = {
  type: "object",
  properties: { n: { type: "number" } },
  required: ["n"],
  additionalProperties: false,
};

const code = (e: unknown) => (e as { code?: string }).code;
async function rejects(p: Promise<unknown>, expected: string) {
  await assert.rejects(p, (e) => {
    assert.equal(code(e), expected);
    return true;
  });
}

let a: TenantContext;
let token: string;
let pageId: string;

before(async () => {
  execFileSync("pnpm", ["db:migrate"], { stdio: "inherit" });
  a = await owner("PUB-A");
  pageId = await page(a);
  await fn.save(a, {
    name: "double",
    code: "export default (i) => ({ n: i.n * 2 })",
    inputSchema: schema,
    public: true,
    permissions: { domains: [], secrets: [] },
  });
  await fn.save(a, {
    name: "with-secret",
    code: "export default (i, c) => ({ secrets: Object.keys(c.secrets ?? {}), legacy: 'secrets' in i })",
    inputSchema: schema,
    public: true,
    permissions: { domains: [], secrets: ["MINE"] },
  });
  await fn.save(a, {
    name: "unlisted",
    code: "export default () => ({ leaked: true })",
    inputSchema: schema,
    public: true,
  });
  await fn.save(a, {
    name: "private-fn",
    code: "export default () => ({ leaked: true })",
    inputSchema: schema,
  });
  await secretsService.set(a, "MINE", "v1");
  await secretsService.set(a, "OTHER", "v2");
  token = (await pub.enable(a, pageId)).token!;
  assert.ok(token);
});

test("public call: runs a public function with validated input", async () => {
  const out = (await pub.call(
    token,
    "double",
    { n: 21 },
    { ip: "1.2.3.4" },
  )) as { n: number };
  assert.equal(out.n, 42);
  const [log] = await sql`select diff, actor_user_id from audit_log
    where workspace_id = ${a.workspaceId} and action = 'page.public_call'
    order by created_at desc limit 1`;
  assert.equal(log!.actor_user_id, null);
  assert.deepEqual(log!.diff, { function: "double", ok: true, ip: "1.2.3.4" });
});

test("public call: a private or unknown function is refused the same way", async () => {
  await rejects(pub.call(token, "private-fn", { n: 1 }), "functions.notPublic");
  await rejects(pub.call(token, "nope", { n: 1 }), "functions.notPublic");
  await rejects(pub.call(token, "../x", { n: 1 }), "functions.notPublic");
  // Public, but not called by this page: not reachable with its token.
  await rejects(pub.call(token, "unlisted", { n: 1 }), "functions.notPublic");
});

test("public call: secrets need a captcha, never reach the visitor input", async () => {
  try {
    setCaptchaVerifier(async (t) => t === "ok");
    await rejects(
      pub.call(token, "with-secret", { n: 1 }),
      "pages.captchaRequired",
    );
    const out = await pub.call(
      token,
      "with-secret",
      { n: 1 },
      { captcha: "ok" },
    );
    // Only the function's declared secret, and no legacy input.secrets.
    assert.deepEqual(out, { secrets: ["MINE"], legacy: false });
  } finally {
    setCaptchaVerifier(undefined);
  }
});

test("pageCallsFunction: string literal of the exact name only", () => {
  const files = { "a.tsx": `call("send-mail", x)`, "b.ts": "" };
  assert.equal(pageCallsFunction(files, "send-mail"), true);
  assert.equal(pageCallsFunction(files, "send"), false);
  assert.equal(pageCallsFunction(files, "mail"), false);
});

test("public function: an input schema is mandatory", async () => {
  await rejects(
    fn.save(a, {
      name: "open-fn",
      code: "export default () => 1",
      public: true,
    }),
    "functions.publicNeedsSchema",
  );
  await rejects(
    fn.save(a, {
      name: "open-fn",
      code: "export default () => 1",
      public: true,
      inputSchema: { type: "object", properties: {} },
    }),
    "functions.publicNeedsSchema",
  );
});

test("public call: invalid input is refused before the function runs", async () => {
  await rejects(pub.call(token, "double", {}), "functions.invalidInput");
  await rejects(
    pub.call(token, "double", { n: "x" }),
    "functions.invalidInput",
  );
  await rejects(
    pub.call(token, "double", { n: 1, extra: 1 }),
    "functions.invalidInput",
  );
  await rejects(pub.call(token, "double", "raw"), "functions.invalidInput");
});

test("public call: oversized input is refused", async () => {
  const big = { n: 1, pad: "x".repeat(PUBLIC_MAX_INPUT_BYTES) };
  await rejects(pub.call(token, "double", big), "pages.publicInputTooLarge");
});

test("public call: malformed or unknown token", async () => {
  await rejects(
    pub.call("short", "double", { n: 1 }),
    "pages.publicUnavailable",
  );
  await rejects(
    pub.call(undefined, "double", { n: 1 }),
    "pages.publicUnavailable",
  );
  await rejects(
    pub.call("A".repeat(43), "double", { n: 1 }),
    "pages.publicUnavailable",
  );
});

test("kill switch: a disabled site refuses calls, enable reopens the same URL", async () => {
  await pub.disable(a, pageId);
  await rejects(pub.call(token, "double", { n: 1 }), "pages.publicUnavailable");
  const r = await pub.enable(a, pageId);
  assert.equal(r.token, null);
  assert.equal(
    ((await pub.call(token, "double", { n: 1 })) as { n: number }).n,
    2,
  );
});

test("revoked token: refused, the new token works", async () => {
  await pub.revoke(a, pageId);
  await rejects(pub.call(token, "double", { n: 1 }), "pages.publicUnavailable");
  const fresh = (await pub.enable(a, pageId)).token!;
  assert.notEqual(fresh, token);
  await rejects(pub.call(token, "double", { n: 1 }), "pages.publicUnavailable");
  assert.equal(
    ((await pub.call(fresh, "double", { n: 2 })) as { n: number }).n,
    4,
  );
  token = fresh;
});

test("sealed token: round trip through the master key, no plain text", async () => {
  const sealed = await sealPublicToken(token);
  assert.ok(!sealed.includes(token));
  assert.equal(await openPublicToken(sealed), token);
});

test("token: admin gets the current URL token back, rotate and revoke follow", async () => {
  assert.equal(await pub.token(a, pageId), token);
  const [row] =
    await sql`select public_token_sealed from pages where id = ${pageId}`;
  assert.ok(
    row!.public_token_sealed && !row!.public_token_sealed.includes(token),
  );
  // Non-admin (write scope) is refused.
  await rejects(
    pub.token(
      {
        ...a,
        actor: {
          userId: (a.actor as { userId: string }).userId,
          scopes: ["write"],
        },
      },
      pageId,
    ),
    "apiKeys.scopeRequired",
  );
  const rotated = (await pub.enable(a, pageId, { rotate: true })).token!;
  assert.notEqual(rotated, token);
  assert.equal(await pub.token(a, pageId), rotated);
  token = rotated;
  // Kill switch keeps the token.
  await pub.disable(a, pageId);
  assert.equal(await pub.token(a, pageId), token);
  await pub.enable(a, pageId);
  // Page reads never return the token columns.
  const { pagesService } = await import("./index");
  const got = (await pagesService.get(a, pageId)) as Record<string, unknown>;
  assert.ok(!("publicTokenSealed" in got) && !("publicTokenHash" in got));
  // Legacy token (hash only): nothing to hand out.
  await sql`update pages set public_token_sealed = null where id = ${pageId}`;
  assert.equal(await pub.token(a, pageId), null);
  // Sealed under another master key: null, not a crash.
  await sql`update pages set public_token_sealed = ${"AAAA" + Buffer.alloc(40).toString("base64")} where id = ${pageId}`;
  assert.equal(await pub.token(a, pageId), null);
  const back = await sealPublicToken(token);
  await sql`update pages set public_token_sealed = ${back} where id = ${pageId}`;
});

test("token: revoke clears the sealed token", async () => {
  const b = await owner("PUB-TOKEN");
  const id = await page(b);
  await pub.enable(b, id);
  await pub.revoke(b, id);
  const [row] =
    await sql`select public_token_hash, public_token_sealed from pages where id = ${id}`;
  assert.equal(row!.public_token_hash, null);
  assert.equal(row!.public_token_sealed, null);
  assert.equal(await pub.token(b, id), null);
});

test("visitor context: rechecked per transaction, short statement_timeout", async () => {
  const visitor: TenantContext = {
    organizationId: a.organizationId,
    workspaceId: a.workspaceId,
    actor: {
      visitor: { pageId, tokenHash: hashPublicToken(token) },
      scopes: ["write"],
    },
  };
  const [row] = await withTenant(visitor, (tx) =>
    tx.execute<{ statement_timeout: string }>(dsql`show statement_timeout`),
  );
  assert.equal(row!.statement_timeout, "3s");
  // Wrong token hash or another workspace: no access.
  await rejects(
    withTenant(
      {
        ...visitor,
        actor: { visitor: { pageId, tokenHash: "x" }, scopes: ["write"] },
      },
      async () => 1,
    ),
    "auth.accessDenied",
  );
  const b = await owner("PUB-B");
  await rejects(
    withTenant({ ...visitor, workspaceId: b.workspaceId }, async () => 1),
    "auth.accessDenied",
  );
  // The visitor scope never reaches admin services.
  await rejects(
    fn.save(visitor, { name: "evil", code: "x" }),
    "apiKeys.scopeRequired",
  );
});

test("enable: refused on a page never published, admin only", async () => {
  const draft = await page(a, false);
  await rejects(pub.enable(a, draft), "pages.publicNeedsPublish");
});

test("untrusted marker on runs started from a public call", () => {
  const ctx = { ...a, untrusted: true };
  assert.deepEqual(markUntrusted(ctx, { x: 1 }), { x: 1, untrusted: true });
  assert.deepEqual(markUntrusted(a, { x: 1 }), { x: 1 });
  assert.equal(markUntrusted(ctx, undefined), undefined);
});

test("public call: a writing function needs a valid Turnstile token", async () => {
  await fn.save(a, {
    name: "add-lead",
    code: "export default (i) => ({ n: i.n })",
    inputSchema: schema,
    public: true,
    permissions: { domains: [], secrets: [], records: "write" },
  });
  try {
    // No keys (self-hosting): captcha disabled, the call runs.
    setCaptchaVerifier(null);
    assert.deepEqual(await pub.call(token, "add-lead", { n: 1 }), { n: 1 });
    setCaptchaVerifier(async (t) => t === "ok");
    await rejects(
      pub.call(token, "add-lead", { n: 1 }),
      "pages.captchaRequired",
    );
    await rejects(
      pub.call(token, "add-lead", { n: 1 }, { captcha: "ko" }),
      "pages.captchaFailed",
    );
    const out = await pub.call(token, "add-lead", { n: 3 }, { captcha: "ok" });
    assert.deepEqual(out, { n: 3 });
    // Read-only functions never ask for a captcha.
    setCaptchaVerifier(null);
    assert.equal(
      ((await pub.call(token, "double", { n: 2 })) as { n: number }).n,
      4,
    );
  } finally {
    setCaptchaVerifier(undefined);
  }
});

test("member call: same checks as a visitor, no captcha, member session", async () => {
  const out = (await pub.memberCall(a, pageId, "double", { n: 4 })) as {
    n: number;
  };
  assert.equal(out.n, 8);
  // Secrets: no captcha for a signed-in member.
  const s = (await pub.memberCall(a, pageId, "with-secret", { n: 1 })) as {
    secrets: string[];
  };
  assert.deepEqual(s.secrets, ["MINE"]);
  await rejects(
    pub.memberCall(a, pageId, "private-fn", { n: 1 }),
    "functions.notPublic",
  );
  await rejects(
    pub.memberCall(a, pageId, "unlisted", { n: 1 }),
    "functions.notPublic",
  );
  await rejects(
    pub.memberCall(a, pageId, "double", { n: 1, extra: true }),
    "functions.invalidInput",
  );
});

test("member call: capture simulates functions with side effects only", async () => {
  assert.deepEqual(
    await pub.memberCall(
      a,
      pageId,
      "with-secret",
      { n: 1 },
      { simulate: true },
    ),
    { simulated: true },
  );
  const out = (await pub.memberCall(
    a,
    pageId,
    "double",
    { n: 2 },
    { simulate: true },
  )) as {
    n: number;
  };
  assert.equal(out.n, 4);
});

test("member call: the draft names its own functions", async () => {
  const id = await page(a);
  await sql`update pages set files = ${sql.json({ "index.tsx": `call("unlisted")` })}, has_draft = true where id = ${id}`;
  await rejects(
    pub.memberCall(a, id, "unlisted", { n: 1 }),
    "functions.notPublic",
  );
  const out = (await pub.memberCall(
    a,
    id,
    "unlisted",
    { n: 1 },
    { draft: true },
  )) as {
    leaked: boolean;
  };
  assert.equal(out.leaked, true);
});
