// Acceptance test: an agent creates a workflow, tests it in dry run
// then activates it, entirely through MCP. Requires DATABASE_URL and REDIS_URL.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { client, owner } from "./test-client";

after(() => setImmediate(() => process.exit(0)));

test("workflow created, tested in dry run then activated through MCP", async () => {
  const call = client(await owner());

  const blocks = await call("blocks.list");
  const cond = blocks.find((b: { type: string }) => b.type === "condition");
  assert.ok(cond?.inputSchema, "condition block input schema");

  await call("objects.create", {
    slug: "lead",
    name: "Lead",
    fields: [
      { key: "score", label: "Score", type: "number" },
      { key: "stage", label: "Stage", type: "text" },
    ],
  });
  const [hot, cold] = await call("records.upsert_batch", {
    object: "lead",
    items: [{ data: { score: 90 } }, { data: { score: 10 } }],
  });

  const definition = {
    trigger: { type: "trigger.manual" },
    steps: [
      {
        id: "hot",
        type: "condition",
        input: {
          object: "lead",
          recordId: "{{record.id}}",
          condition: { all: [{ field: "score", op: "gte", value: 50 }] },
        },
      },
      {
        id: "tag",
        type: "record.update",
        input: { recordId: "{{record.id}}", data: { stage: "sales" } },
      },
      {
        id: "nurture",
        type: "record.update",
        input: { recordId: "{{record.id}}", data: { stage: "nurture" } },
      },
    ],
    next: { hot: { true: ["tag"], false: ["nurture"] } },
  };
  assert.deepEqual(await call("workflows.validate", { definition }), {
    errors: [],
    warnings: [],
    lint: [],
  });
  const wf = await call("workflows.create", { name: "Qualif", definition });
  assert.equal(wf.status, "draft");
  // No description and no note yet: handover lint warning.
  assert.ok(
    wf.lint.some((l: { code: string }) => l.code === "workflow.noNote"),
  );
  const described = await call("workflows.update", {
    id: wf.id,
    description: "Routes hot leads to sales, the rest to nurture.",
  });
  assert.equal(described.lint, undefined);

  // Never tested: activation refused with the step to run.
  await assert.rejects(
    call("workflows.activate", { id: wf.id }),
    /never been tested.*workflows\.dry_run/,
  );
  await assert.rejects(
    call("workflows.update", { id: wf.id, status: "active" }),
    /never been tested/,
  );

  const tested = await call("workflows.dry_run", {
    workflow: wf.id,
    records: [hot.record.id, cold.record.id],
  });
  assert.equal(tested.version, 1);
  assert.equal(tested.tested, true);
  const dry = tested.results;
  assert.deepEqual(
    dry.map((r: { path: { stepId: string }[] }) => r.path.map((p) => p.stepId)),
    [
      ["hot", "tag"],
      ["hot", "nurture"],
    ],
  );
  assert.equal(dry[0].path[1].simulated, true);
  // Dry run without side effects.
  assert.equal(
    (await call("records.get", { id: hot.record.id })).data.stage,
    undefined,
  );

  assert.equal(
    (await call("workflows.activate", { id: wf.id })).status,
    "active",
  );
  assert.equal((await call("workflows.list"))[0].status, "active");
  // A new untested definition on an active workflow: staged as draft v2,
  // v1 stays live.
  const changed = {
    ...definition,
    steps: definition.steps.map((s) =>
      s.id === "tag"
        ? { ...s, input: { ...s.input, data: { stage: "hot" } } }
        : s,
    ),
  };
  const staged = await call("workflows.update", {
    id: wf.id,
    definition: changed,
  });
  assert.equal(staged.staged, true);
  assert.equal(staged.draftVersion, 2);
  assert.match(staged.next, /version: 2/);
  assert.deepEqual(staged.errors, []);
  assert.equal((await call("workflows.get", { id: wf.id })).currentVersion, 1);
  // Activating before testing the draft: refused (not logged as an error).
  await assert.rejects(
    call("workflows.activate", { id: "Qualif" }),
    /Version 2 .* never been tested/,
  );
  const dry2 = await call("workflows.dry_run", {
    workflow: wf.id,
    version: 2,
    records: [hot.record.id, cold.record.id],
  });
  assert.equal(dry2.tested, true);
  assert.equal(
    (await call("workflows.activate", { id: wf.id })).currentVersion,
    2,
  );
  // validate by stored workflow id.
  assert.deepEqual(
    (await call("workflows.validate", { id: wf.id })).errors,
    [],
  );
  // Already active, unrelated change: no gate.
  const renamed = await call("workflows.update", {
    id: wf.id,
    name: "Qualif",
    status: "active",
  });
  assert.equal(renamed.status, "active");

  const runs = await call("workflows.run_manual", {
    id: wf.id,
    recordIds: [hot.record.id],
  });
  assert.equal(runs.length, 1);
  const { items: listed, nextCursor } = await call("runs.list", {
    workflowId: wf.id,
  });
  assert.equal(nextCursor, null);
  assert.equal(listed.length, 1);
  assert.equal(listed[0].workflowName, "Qualif");
  assert.equal(
    (await call("runs.get", { id: listed[0].id })).workflowId,
    wf.id,
  );

  assert.equal(
    (await call("workflows.deactivate", { id: wf.id })).status,
    "paused",
  );
  assert.equal(
    await call("workflows.delete", { id: wf.id, confirm: true }),
    true,
  );
  assert.equal((await call("workflows.list")).length, 0);
});
