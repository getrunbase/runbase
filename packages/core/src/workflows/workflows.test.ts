// Integration test: requires DATABASE_URL.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import postgres from "postgres";
import { withTenant, type TenantContext } from "../tenant";
import { workflowVersions } from "../db/schema";
import { workflowsService as wf, functionsUsed } from "./index";
import { functionsService } from "../functions";
import { notesService } from "../notes";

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

const def = (n: number) => ({
  trigger: { type: "trigger.manual" },
  steps: [{ id: "s1", type: "wait", input: { duration: `${n}s` } }],
});

test("editing creates a version, restoring takes back an old one", async () => {
  execFileSync("pnpm", ["db:migrate"], { stdio: "inherit" });
  const a = await owner("A");
  const b = await owner("B");

  const w = await wf.create(a, {
    description: "Test workflow.",
    name: "Follow-up",
    definition: def(1),
  });
  assert.equal(w.status, "draft");
  assert.equal(w.currentVersion, 1);

  const u = await wf.update(a, w.id, { definition: def(2), status: "active" });
  assert.equal(u!.currentVersion, 2);
  assert.equal(u!.status, "active");
  assert.deepEqual((await wf.get(a, w.id))!.definition, def(2));

  // Without a new definition: no new version.
  assert.equal((await wf.update(a, w.id, { name: "R2" }))!.currentVersion, 2);

  const r = await wf.restore(a, w.id, 1);
  assert.equal(r!.currentVersion, 3);
  assert.deepEqual((await wf.get(a, w.id))!.definition, def(1));
  const vs = await wf.versions(a, w.id);
  assert.deepEqual(
    vs.map((v) => v.version),
    [1, 2, 3],
  );
  assert.deepEqual(vs[1]!.definition, def(2)); // v2 intacte

  // Versions immuables.
  await assert.rejects(
    withTenant(a, (tx) => tx.update(workflowVersions).set({ definition: {} })),
  );
  await assert.rejects(
    wf.create(a, {
      description: "Test workflow.",
      name: "x",
      definition: {} as never,
    }),
  );

  // Isolation.
  assert.equal((await wf.list(b)).length, 0);
  assert.equal(await wf.get(b, w.id), null);
  assert.equal(await wf.restore(b, w.id, 1), null);
  assert.equal(await wf.restore(a, w.id, 99), null);
});

test("condition: validated against the object schema and evaluated", async () => {
  const { objectsService } = await import("../objects");
  const { recordsService } = await import("../records");
  const { blocks, blockContext } = await import("../blocks");
  const a = await owner("Cond");
  const co = await objectsService.create(a, {
    slug: "company",
    name: "Company",
    fields: [{ key: "size", label: "Taille", type: "number" }],
  });
  const ct = await objectsService.create(a, {
    slug: "contact",
    name: "Contact",
    fields: [
      { key: "name", label: "Name", type: "text" },
      { key: "company", label: "Company", type: "ref", object: "company" },
    ],
  });
  const step = (condition: unknown) => ({
    trigger: { type: "trigger.manual" },
    steps: [
      {
        id: "c",
        type: "condition",
        input: { object: "contact", recordId: "{{record.id}}", condition },
      },
    ],
  });
  for (const bad of [
    { field: "nope", op: "eq", value: 1 },
    { field: "company.size", op: "contains", value: "x" },
    { field: "name", op: "gt", value: 3 },
  ])
    await assert.rejects(
      wf.create(a, {
        description: "Test workflow.",
        name: "KO",
        definition: step(bad),
      }),
    );
  const good = { all: [{ field: "company.size", op: "gt", value: 100 }] };
  const w = await wf.create(a, {
    description: "Test workflow.",
    name: "OK",
    definition: step(good),
  });
  await assert.rejects(
    wf.update(a, w.id, {
      definition: step({ field: "x", op: "eq", value: 1 }),
    }),
  );

  const big = await recordsService.upsert(a, {
    objectId: co.id,
    data: { size: 500 },
  });
  const c = await recordsService.upsert(a, {
    objectId: ct.id,
    data: { name: "Ann", company: big.record.id },
  });
  const run = (condition: unknown) =>
    blocks.condition!.run(
      { object: "contact", recordId: c.record.id, condition },
      blockContext(a),
    );
  assert.equal((await run(good)).branch, "true");
  assert.equal(
    (await run({ field: "company.size", op: "lt", value: 100 })).branch,
    "false",
  );
});

test("activation gate: requires a clean dry run or a succeeded test run", async () => {
  const a = await owner("Gate");
  const w = await wf.create(a, {
    description: "Test workflow.",
    name: "Gate",
    definition: def(1),
  });
  await assert.rejects(wf.activateTested(a, w.id), /never been tested/);

  // A succeeded test run on the current version unlocks it.
  await sql`insert into workflow_runs (organization_id, workspace_id, workflow_id, version, actor, input, status, is_test)
    values (${a.organizationId}, ${a.workspaceId}, ${w.id}, 1, '{}', '{}', 'succeeded', true)`;
  assert.equal((await wf.activateTested(a, w.id))!.status, "active");

  // New version: untested again until a clean dry run.
  await wf.update(a, w.id, { definition: def(2) });
  await assert.rejects(
    wf.requireTested(a, w.id),
    /Version 2 .*never been tested/,
  );
  const dry = await wf.dryRunWorkflow(a, w.id);
  assert.equal(dry!.tested, true);
  await wf.requireTested(a, w.id);
  assert.equal(await wf.dryRunWorkflow(a, crypto.randomUUID()), null);
});

test("functionsUsed: fn.* steps, nested ones included", () => {
  assert.deepEqual(
    functionsUsed({
      steps: [
        { id: "a", type: "fn.score" },
        { id: "l", type: "loop.do", input: { steps: [{ type: "fn.enrich" }] } },
        { id: "b", type: "fn.score" },
      ],
    }),
    ["enrich", "score"],
  );
});

test("activation gate: workflow and its functions need a description or a note", async () => {
  const a = await owner("Handover");
  await functionsService.save(a, {
    name: "pick",
    code: "export default () => ({ ok: true })",
  });
  const definition = {
    trigger: { type: "trigger.manual" },
    steps: [{ id: "f", type: "fn.pick", input: {} }],
  };
  const w = await wf.create(a, { name: "Handover", definition });
  assert.equal((await wf.dryRunWorkflow(a, w.id))!.tested, true);
  await assert.rejects(
    wf.activateTested(a, w.id),
    (e: Error & { kind?: string; code?: string }) =>
      e.kind === "missing_handover" &&
      e.code === "workflows.missingHandover" &&
      /workflow "Handover", function "pick"/.test(e.message) &&
      /workflows\.update \{ id: "[^"]+", description/.test(e.message) &&
      /notes\.save \{ entity: \{ type: "function", ref: "pick" \}/.test(
        e.message,
      ),
  );
  await wf.update(a, w.id, { description: "Picks a value." });
  await assert.rejects(wf.activateTested(a, w.id), /function "pick"/);
  // A new version without description keeps the previous one.
  await functionsService.save(a, {
    name: "pick",
    description: "Returns ok.",
    code: "export default () => ({ ok: true })",
  });
  const v3 = await functionsService.save(a, {
    name: "pick",
    code: "export default () => ({ ok: 1 })",
  });
  assert.equal(v3.description, "Returns ok.");
  assert.equal((await wf.activateTested(a, w.id))!.status, "active");

  // A note is enough too.
  const w2 = await wf.create(a, { name: "Noted", definition: def(1) });
  await wf.dryRunWorkflow(a, w2.id);
  await assert.rejects(wf.activateTested(a, w2.id), /workflow "Noted"/);
  await notesService.save(a, {
    entity: { type: "workflow", ref: w2.id },
    title: "Why",
    body: "Waits one second.",
  });
  assert.equal((await wf.activateTested(a, w2.id))!.status, "active");

  // A description sent with the activation itself counts.
  const w3 = await wf.create(a, { name: "Inline", definition: def(1) });
  await wf.dryRunWorkflow(a, w3.id);
  const on = await wf.updateTested(a, w3.id, {
    status: "active",
    description: "Waits one second.",
  });
  assert.equal(on!.status, "active");
});
