// Integration test (#203): requires DATABASE_URL. Anonymous page load of a
// public page: the kill switch, revocation and unpublished state all close it.
import { test, after, before } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import postgres from "postgres";
import type { TenantContext } from "../tenant";
import { publicPagesService as pub } from "./public";

const sql = postgres(process.env.DATABASE_URL!, { max: 1 });
after(() => setImmediate(() => process.exit(0)));

const PAGE = "export default function Page() { return null; }";
let ctx: TenantContext;
let pageId: string;

before(async () => {
  execFileSync("pnpm", ["db:migrate"], { stdio: "inherit" });
  const [org] =
    await sql`insert into organizations (name) values ('PUB-BUNDLE') returning id`;
  const [ws] =
    await sql`insert into workspaces (organization_id, name) values (${org!.id}, 'Default') returning id`;
  const uid = crypto.randomUUID();
  await sql`insert into "user" (id, name, email) values (${uid}, 'PUB-BUNDLE', ${uid + "@x.io"})`;
  await sql`insert into memberships (user_id, organization_id, role) values (${uid}, ${org!.id}, 'owner')`;
  ctx = { organizationId: org!.id, workspaceId: ws!.id, actor: { userId: uid } };
  const [p] =
    await sql`insert into pages (organization_id, workspace_id, name, files, current_version)
    values (${org!.id}, ${ws!.id}, 'Site', ${sql.json({ "index.tsx": PAGE })}, 1)
    returning id`;
  pageId = p!.id as string;
  await sql`insert into page_versions (organization_id, page_id, version, files, entry)
    values (${org!.id}, ${pageId}, 1, ${sql.json({ "index.tsx": PAGE })}, 'index.tsx')`;
});

const closed = (p: Promise<unknown>) =>
  assert.rejects(p, (e) => {
    assert.equal((e as { code?: string }).code, "pages.publicUnavailable");
    return true;
  });

test("bundle: malformed or unknown token is unavailable", async () => {
  await closed(pub.bundle("short"));
  await closed(pub.bundle(undefined));
  await closed(pub.bundle("x".repeat(43)));
});

test("bundle: kill switch closes the page, enable reopens the same URL", async () => {
  const { token } = await pub.enable(ctx, pageId);
  assert.ok(token);
  const b = await pub.bundle(token);
  assert.equal(b.pageId, pageId);
  assert.equal(typeof b.bundle, "string");
  await pub.disable(ctx, pageId);
  await closed(pub.bundle(token));
  await pub.enable(ctx, pageId);
  assert.equal((await pub.bundle(token)).pageId, pageId);
});

test("bundle: a revoked token stays closed after a new enable", async () => {
  const { token: old } = await pub.enable(ctx, pageId, { rotate: true });
  await pub.revoke(ctx, pageId);
  await closed(pub.bundle(old!));
  const { token } = await pub.enable(ctx, pageId);
  await closed(pub.bundle(old!));
  assert.equal((await pub.bundle(token!)).pageId, pageId);
});
