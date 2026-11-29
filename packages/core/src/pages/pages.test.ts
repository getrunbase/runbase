// Integration test: requires DATABASE_URL.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import postgres from "postgres";
import type { TenantContext } from "../tenant";
import { AppError } from "../errors/app-error";
import { invalidateEntitlements } from "../entitlements";
import { registerExtensions, resetExtensions } from "../extensions";
import { bundleTag, hashSources, pagesService as pg } from "./index";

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

const code = (s: string) => `export default () => <p>${s}</p>;`;
const rejectsCode = (p: Promise<unknown>, code: string) =>
  assert.rejects(p, (e: unknown) => e instanceof AppError && e.code === code);

test("validation: invalid paths and missing entry refused", async () => {
  execFileSync("pnpm", ["db:migrate"], { stdio: "inherit" });
  const a = await owner("Paths");
  for (const path of [
    "../x.tsx",
    "/abs.tsx",
    "a/../b.tsx",
    "a//b.tsx",
    "./x.tsx",
    "a\\b.tsx",
    "",
  ])
    await rejectsCode(
      pg.create(a, { name: "P", files: { "index.tsx": "", [path]: "" } }),
      "pages.invalidPath",
    );
  await rejectsCode(
    pg.create(a, { name: "P", files: { "app.tsx": code("x") } }),
    "pages.entryMissing",
  );
  await rejectsCode(
    pg.create(a, { name: "P", entry: "main.tsx", files: { "index.tsx": "" } }),
    "pages.entryMissing",
  );
  const p = await pg.create(a, {
    name: "P",
    files: { "index.tsx": code("x") },
  });
  await rejectsCode(
    pg.patchFiles(a, p.id, [{ op: "write", path: "../evil.ts", source: "" }]),
    "pages.invalidPath",
  );
  await rejectsCode(
    pg.patchFiles(a, p.id, [{ op: "delete", path: "index.tsx" }]),
    "pages.entryMissing",
  );
  await rejectsCode(
    pg.patchFiles(a, p.id, [{ op: "delete", path: "nope.ts" }]),
    "pages.fileNotFound",
  );
  await rejectsCode(
    pg.patchFiles(a, p.id, [
      { op: "rename", from: "index.tsx", to: "/root.tsx" },
    ]),
    "pages.invalidPath",
  );
  assert.equal(await pg.list(a).then((l) => l.length), 1);
});

test("CRUD files, draft, publish, restore, isolation", async () => {
  const a = await owner("A");
  const b = await owner("B");
  const p = await pg.create(a, {
    name: "Leads",
    files: { "index.tsx": code("v1"), "components/card.tsx": code("card") },
    permissions: { objects: ["o1"] },
  });
  assert.equal(p.entry, "index.tsx");
  assert.equal(p.currentVersion, null);
  // Never published: nothing for users, the draft is readable.
  assert.equal(await pg.get(a, p.id), null);
  assert.deepEqual((await pg.get(a, p.id, { draft: true }))!.files, {
    "index.tsx": code("v1"),
    "components/card.tsx": code("card"),
  });
  const v1 = await pg.publish(a, p.id);
  assert.equal(v1!.currentVersion, 1);
  assert.equal(v1!.hasDraft, false);

  // Isolation per workspace.
  assert.equal(await pg.get(b, p.id), null);
  assert.equal(
    await pg.patchFiles(b, p.id, [
      { op: "write", path: "index.tsx", source: "x" },
    ]),
    null,
  );
  assert.deepEqual(await pg.versions(b, p.id), []);
  assert.equal((await pg.list(b)).length, 0);
  assert.equal(await pg.remove(b, p.id), false);

  // Editing a file in the draft: the published one does not move.
  const w = await pg.patchFiles(a, p.id, [
    { op: "write", path: "index.tsx", source: code("v2") },
  ]);
  assert.equal(w!.hasDraft, true);
  assert.equal(w!.currentVersion, 1);
  assert.equal((await pg.get(a, p.id))!.files["index.tsx"], code("v1"));
  await pg.patchFiles(a, p.id, [
    { op: "write", path: "lib/util.ts", source: "export const n = 1;" },
  ]);
  await pg.patchFiles(a, p.id, [
    { op: "rename", from: "components/card.tsx", to: "components/item.tsx" },
  ]);
  await pg.patchFiles(a, p.id, [{ op: "delete", path: "lib/util.ts" }]);
  const d = (await pg.get(a, p.id, { draft: true }))!;
  assert.deepEqual(Object.keys(d.files).sort(), [
    "components/item.tsx",
    "index.tsx",
  ]);
  assert.equal(
    (await pg.get(a, p.id))!.files["components/card.tsx"],
    code("card"),
  );

  // Renaming the entry follows it.
  const r = await pg.patchFiles(a, p.id, [
    { op: "rename", from: "index.tsx", to: "main.tsx" },
  ]);
  assert.equal(r!.entry, "main.tsx");

  const v2 = await pg.publish(a, p.id);
  assert.equal(v2!.currentVersion, 2);
  const pub = (await pg.get(a, p.id))!;
  assert.equal(pub.version, 2);
  assert.equal(pub.entry, "main.tsx");
  assert.equal(pub.files["main.tsx"], code("v2"));
  assert.deepEqual(pub.permissions, { objects: ["o1"] });

  // Discarding the draft: back to published.
  await pg.patchFiles(a, p.id, [
    { op: "write", path: "main.tsx", source: code("v3") },
  ]);
  const dis = await pg.discard(a, p.id);
  assert.equal(dis!.hasDraft, false);
  assert.equal(dis!.files["main.tsx"], code("v2"));

  // Restore: new published version, draft aligned.
  const rs = await pg.restore(a, p.id, 1);
  assert.equal(rs!.currentVersion, 3);
  assert.equal(rs!.entry, "index.tsx");
  assert.equal((await pg.get(a, p.id))!.files["index.tsx"], code("v1"));
  assert.equal(
    (await pg.get(a, p.id, { draft: true }))!.files["index.tsx"],
    code("v1"),
  );
  assert.deepEqual(
    (await pg.versions(a, p.id)).map((v) => v.version),
    [1, 2, 3],
  );
  assert.equal(await pg.restore(a, p.id, 99), null);

  // update: replaces the package, `publish` publishes immediately.
  const u = await pg.update(a, p.id, {
    name: "L2",
    files: { "index.tsx": code("v4") },
    publish: true,
  });
  assert.equal(u!.name, "L2");
  assert.equal(u!.currentVersion, 4);
  assert.deepEqual((await pg.get(a, p.id))!.files, { "index.tsx": code("v4") });

  assert.equal((await pg.list(a)).length, 1);
  assert.equal(await pg.remove(a, p.id), true);
  assert.equal(await pg.get(a, p.id, { draft: true }), null);
});

test("lucide icon: default, creation, update, refusal", async () => {
  const a = await owner("Icon");
  const files = { "index.tsx": code("x") };
  const p = await pg.create(a, { name: "P", files });
  assert.equal(p.icon, "layout-dashboard");
  const q = await pg.create(a, { name: "Q", icon: "ShoppingCart", files });
  assert.equal(q.icon, "shopping-cart");
  assert.equal((await pg.update(a, p.id, { icon: "users" }))!.icon, "users");
  await assert.rejects(pg.update(a, p.id, { icon: "nope" }), /Unknown/);
});

test("component error: recorded once while open", async () => {
  const { errorsService } = await import("../errors");
  const a = await owner("CompErr");
  const e = { page: crypto.randomUUID(), block: "app", message: "boom" };
  const first = await errorsService.reportComponent(a, e);
  const again = await errorsService.reportComponent(a, e);
  assert.equal(first.duplicate, false);
  assert.equal(again.duplicate, true);
  const { items } = await errorsService.list(a, { source: "component" });
  assert.equal(items.length, 1);
  assert.equal(items[0]!.message, "boom");
});

test("/p/[slug]: published TSX package compiled for the iframe, permissioned SDK calls", async () => {
  const a = await owner("Render");
  const p = await pg.create(a, {
    name: "TSX",
    files: {
      "index.tsx": `import { Hello } from "./hello";\nexport default () => <Hello />;`,
      "hello.tsx": `export const Hello = () => <p>bonjour</p>;`,
    },
    publish: true,
  });
  const out = await pg.bundle(a, p.id);
  assert.match(out.bundle, /bonjour/);
  assert.equal(out.sources.length, 2);
  assert.deepEqual(out.objects, []);
  assert.deepEqual(
    await pg.call(a, p.id, { method: "user", args: {} }, { user: { id: "u" } }),
    { id: "u" },
  );
  await assert.rejects(
    pg.call(a, p.id, { method: "query", args: { object: "deals" } }),
    /not allowed/,
  );
  await pg.update(a, p.id, { files: { "index.tsx": "export default (" } });
  await rejectsCode(pg.bundle(a, p.id, { draft: true }), "pages.compileFailed");
  await rejectsCode(pg.bundle(a, crypto.randomUUID()), "pages.notFound");
});

test("quota:pages caps first publishes across the organization; unlimited by default", async () => {
  const a = await owner("Quota pages");
  // Second workspace of the same organization.
  const [ws2] =
    await sql`insert into workspaces (organization_id, name) values (${a.organizationId}, 'Other') returning id`;
  const a2 = { ...a, workspaceId: ws2!.id as string };
  const mk = (ctx: TenantContext, n: string) =>
    pg.create(ctx, { name: n, files: { "index.tsx": code(n) } });
  // No extension, no env cap: unlimited.
  for (const n of ["u1", "u2", "u3"]) await pg.publish(a, (await mk(a, n)).id);
  registerExtensions({
    billing: {
      entitlements: async () => ({
        features: [],
        quotas: { "quota:pages": 4 },
      }),
      reportUsage: async () => {},
    },
  });
  invalidateEntitlements();
  try {
    const p4 = await mk(a2, "p4");
    await pg.publish(a2, p4.id);
    const p5 = await mk(a2, "p5");
    await rejectsCode(pg.publish(a2, p5.id), "quotas.limit");
    await rejectsCode(
      pg.create(a, {
        name: "p6",
        files: { "index.tsx": code("p6") },
        publish: true,
      }),
      "quotas.limit",
    );
    // Republishing an already published page is not a new interface.
    await pg.patchFiles(a2, p4.id, [
      { op: "write", path: "index.tsx", source: code("v2") },
    ]);
    assert.equal((await pg.publish(a2, p4.id))!.currentVersion, 2);
    // Deleting a published page frees a slot.
    assert.equal(await pg.remove(a2, p4.id), true);
    assert.equal((await pg.publish(a2, p5.id))!.currentVersion, 1);
  } finally {
    resetExtensions();
    invalidateEntitlements();
  }
});

test("stored bundles: compiled on save, read on view, stale key recompiled, old versions sources only", async () => {
  const { getCompilerKey } = await import("../components/compile");
  const { bigPackage } = await import("./pages.fixtures");
  const a = await owner("Stored bundle");
  const created = await pg.create(a, {
    name: "B",
    files: { "index.tsx": code("one") },
  });
  assert.equal("bundle" in created, false, "bundle never returned");
  assert.deepEqual(created.compileErrors, []);
  const cols = async (table: string) =>
    table === "pages"
      ? (
          await sql`select bundle, bundle_map, bundle_key from pages where id = ${created.id}`
        )[0]!
      : await sql`select version, bundle, bundle_map, bundle_key from page_versions where page_id = ${created.id} order by version`;
  const draft = (await cols("pages")) as Record<string, string>;
  assert.match(draft.bundle!, /one/);
  assert.equal(draft.bundle_key, getCompilerKey());
  assert.equal(JSON.parse(draft.bundle_map!).sourcesContent, undefined);

  // Publish moves the output to page_versions: stored once, not twice.
  await pg.publish(a, created.id);
  const view = await pg.bundle(a, created.id);
  assert.match(view.bundle, /one/);
  assert.equal(((await cols("pages")) as Record<string, null>).bundle, null);
  assert.match((await pg.bundle(a, created.id, { draft: true })).bundle, /one/);

  // Stale compiler key: recompiled on view and persisted.
  await sql`update page_versions set bundle = 'stale', bundle_key = 'old' where page_id = ${created.id}`;
  assert.match((await pg.bundle(a, created.id)).bundle, /one/);
  const [v1] = (await cols("versions")) as Record<string, string>[];
  assert.equal(v1!.bundle_key, getCompilerKey());

  // New version: the old one keeps its sources only.
  const up = await pg.update(a, created.id, {
    files: { "index.tsx": code("two") },
    publish: true,
  });
  assert.equal("bundle" in up!, false);
  const vs = (await cols("versions")) as Record<string, string | null>[];
  assert.equal(vs[0]!.bundle, null);
  assert.equal(vs[0]!.bundle_map, null);
  assert.match(vs[1]!.bundle!, /two/);
  assert.match((await pg.bundle(a, created.id)).bundle, /two/);

  // Restore recompiles the old version's sources.
  await pg.restore(a, created.id, 1);
  const [hashed] =
    await sql`select sources_hash from page_versions where page_id = ${created.id} order by version desc limit 1`;
  assert.equal(
    hashed!.sources_hash,
    hashSources({ files: { "index.tsx": code("one") }, entry: "index.tsx" }),
  );
  assert.match((await pg.bundle(a, created.id)).bundle, /one/);
  assert.match((await pg.bundle(a, created.id, { draft: true })).bundle, /one/);

  assert.equal(((await cols("pages")) as Record<string, null>).bundle, null);

  // Legacy page (null bundle): compiled once on first view, then persisted.
  await sql`update page_versions set bundle = null, bundle_map = null, bundle_key = null where page_id = ${created.id}`;
  await pg.bundle(a, created.id, { draft: true });
  const cur = ((await cols("versions")) as Record<string, string>[]).at(-1)!;
  assert.equal(cur.bundle_key, getCompilerKey());
  await sql`update pages set has_draft = true, bundle = null, bundle_key = null where id = ${created.id}`;
  await pg.bundle(a, created.id, { draft: true });
  assert.ok(((await cols("pages")) as Record<string, string>).bundle);

  // Backfill: a stale published version is precompiled without a view.
  const { backfillPageBundles } = await import("./index");
  await sql`update page_versions set bundle = null, bundle_key = 'old' where page_id = ${created.id}`;
  assert.ok((await backfillPageBundles()).compiled >= 1);
  const filled = ((await cols("versions")) as Record<string, string>[]).at(-1)!;
  assert.equal(filled.bundle_key, getCompilerKey());
  assert.match(filled.bundle!, /one/);

  // Compile errors are returned on save, the draft is kept without bundle.
  const bad = await pg.patchFiles(a, created.id, [
    { op: "write", path: "index.tsx", source: "export default (" },
  ]);
  assert.ok(bad!.compileErrors.length);
  assert.equal(((await cols("pages")) as Record<string, string>).bundle, null);

  // The failure is stored (no recompile on view), publish is refused.
  const failed = (await cols("pages")) as Record<string, unknown>;
  assert.equal(failed.bundle_key, getCompilerKey());
  await sql`update pages set bundle_errors = '[{"text":"stored"}]' where id = ${created.id}`;
  await assert.rejects(pg.bundle(a, created.id, { draft: true }), /stored/);
  await assert.rejects(
    pg.publish(a, created.id),
    /pages.compileFailed|Compilation failed/,
  );
  assert.match(
    (await pg.bundle(a, created.id)).bundle,
    /one/,
    "published kept",
  );

  // update() with a full `files` replacement returns the compile errors.
  const badFiles = await pg.update(a, created.id, {
    files: { "index.tsx": "export default () => <p>" },
  });
  assert.ok((badFiles as { compileErrors: unknown[] }).compileErrors.length);
  await assert.rejects(
    pg.update(a, created.id, {
      files: { "index.tsx": "export default () => <p>" },
      publish: true,
    }),
    /Compilation failed/,
  );
  const fixed = await pg.update(a, created.id, {
    name: "B2",
    files: { "index.tsx": code("three") },
    publish: true,
  });
  assert.deepEqual((fixed as { compileErrors: unknown[] }).compileErrors, []);
  assert.equal(fixed!.name, "B2");
  assert.match((await pg.bundle(a, created.id)).bundle, /three/);

  // Create with publish refuses a package that does not compile.
  await assert.rejects(
    pg.create(a, {
      name: "X",
      files: { "index.tsx": "export default (" },
      publish: true,
    }),
    /Compilation failed/,
  );

  // Big package: 30 files, icons, @ui components.
  const big = await pg.create(a, { name: "Big", files: bigPackage(30) });
  assert.deepEqual(big.compileErrors, []);
  const out = await pg.bundle(a, big.id, { draft: true });
  assert.ok(out.bundle.length > 10_000);
  assert.equal(out.sources.length, 30);
});

test("restore reuses the stored bundle of identical sources, concurrent first views compile once", async () => {
  const a = await owner("Restore reuse");
  const p = await pg.create(a, {
    name: "R",
    files: { "index.tsx": code("same") },
    publish: true,
  });
  // v2 has the same sources as v1 (publish of an identical draft).
  await pg.update(a, p.id, {
    files: { "index.tsx": code("same") },
    publish: true,
  });
  await sql`update page_versions set bundle = 'reused' || bundle where page_id = ${p.id} and version = 2`;
  await pg.restore(a, p.id, 1);
  assert.match((await pg.bundle(a, p.id)).bundle, /^reused/, "no recompile");

  // Same hash, key order independent.
  assert.equal(
    hashSources({ files: { a: "1", b: "2" }, entry: "a" }),
    hashSources({ files: { b: "2", a: "1" }, entry: "a" }),
  );

  // N concurrent first views of a page without bundle: one compile.
  await sql`update page_versions set bundle = null, bundle_key = null, sources_hash = null, files = ${sql.json({ "index.tsx": code("concurrent") })} where page_id = ${p.id}`;
  const { compileStats } = await import("./index");
  const before = compileStats.runs;
  const views = await Promise.all(
    Array.from({ length: 8 }, () => pg.bundle(a, p.id)),
  );
  assert.ok(views.every((v) => /concurrent/.test(v.bundle)));
  const n = compileStats.runs - before;
  assert.equal(n, 1, `compiled ${n} times`);
});

test("reportError: location resolved from the stored sourcemap", async () => {
  const a = await owner("Locate");
  const p = await pg.create(a, {
    name: "L",
    files: { "index.tsx": `export default () => { throw new Error("x"); };` },
    publish: true,
  });
  const { bundle } = await pg.bundle(a, p.id);
  const line = bundle.split("\n").findIndex((l) => l.includes("Error("));
  const col = bundle.split("\n")[line]!.indexOf("Error(");
  const err = await pg.reportError(a, p.id, {
    message: "x",
    stack: `Error: x\n    at runbase-page.js:${line + 1}:${col}`,
  });
  assert.match(err!.location ?? "", /^index\.tsx:1:/);
});

test("bundleTag: changes with version, draft and sources, not with reads", async () => {
  const a = await owner("Tags");
  const p = await pg.create(a, {
    name: "T",
    files: { "index.tsx": code("one") },
    publish: true,
  });
  const v1 = bundleTag((await pg.get(a, p.id))!);
  assert.match(v1, /^v1-[0-9a-f]{16}$/);
  assert.equal(bundleTag((await pg.get(a, p.id))!), v1, "stable");
  await pg.update(a, p.id, { files: { "index.tsx": code("two") } });
  const d = bundleTag((await pg.get(a, p.id, { draft: true }))!);
  assert.match(d, /^d-/);
  assert.equal(bundleTag((await pg.get(a, p.id))!), v1, "draft leaves v1");
  await pg.publish(a, p.id);
  const v2 = bundleTag((await pg.get(a, p.id))!);
  assert.match(v2, /^v2-/);
  assert.equal(v2.slice(3), d.slice(2), "published draft keeps its hash");
});
