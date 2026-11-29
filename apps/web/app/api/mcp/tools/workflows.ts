// MCP tools: workflows.
import { z } from "zod";
import type { McpServer } from "@modelcontextprotocol/server";
import type { TenantContext } from "@getrunbase/core/tenant";
import {
  definitionSchema,
  workflowsService,
  WORKFLOW_EXAMPLES,
  WORKFLOWS_GUIDE,
} from "@getrunbase/core/workflows";
import { appError, notFound, requireConfirm } from "@getrunbase/core/errors";
import { lintWorkflow } from "@getrunbase/core/lint";
import { run, must, wfId, linted, withHandover } from "./shared";

const missingDryRunTarget = () =>
  appError(
    "workflows.dryRunTarget",
    "workflows.dry_run needs `definition` or `workflow` (saved workflow id)",
  );

const missingTestStepTarget = () =>
  appError(
    "workflows.testStepTarget",
    "workflows.test_step needs `definition` or `workflow` (saved workflow id or name)",
  );

export function defineWorkflowTools(server: McpServer, ctx: TenantContext) {
  // Guide and reference examples, to read before building a workflow.
  server.registerTool(
    "workflows.guide",
    {
      description:
        "Workflow and function guide, to read before building a workflow: native block versus function, one function = one job under 10 s, record or webhook triggers instead of polling crons, errors fail the run, declared input/output schemas, explicit domains, test runs instead of simulation flags, naming conventions.",
    },
    () => run(async () => ({ guide: WORKFLOWS_GUIDE })),
  );
  server.registerTool(
    "workflows.examples",
    {
      description:
        "Reference workflows (inbound-lead, company-enrichment, weekly-digest). Without `name`: list {name, description}. With `name`: the full set (secrets, objects, webhooks, functions, workflow definition) to create in that order with secrets.set, objects.create, webhooks.create, functions.save and workflows.create. Adapt slugs, field keys and domains to the workspace.",
      inputSchema: z.object({ name: z.string().optional() }),
    },
    ({ name }) =>
      run(async () => {
        if (!name)
          return {
            total: WORKFLOW_EXAMPLES.length,
            items: WORKFLOW_EXAMPLES.map(({ name, description }) => ({
              name,
              description,
            })),
          };
        const ex = WORKFLOW_EXAMPLES.find((e) => e.name === name);
        if (!ex)
          throw notFound(
            "mcp.workflowExampleNotFound",
            "Unknown workflow example: {name}. See workflows.examples.",
            { name },
          );
        return ex;
      }),
  );
  // Workflows
  server.registerTool(
    "workflows.list",
    { description: "Lists the workspace workflows." },
    () => run(() => workflowsService.list(ctx)),
  );
  server.registerTool(
    "workflows.get",
    {
      description:
        "Reads a workflow and the definition of its current version.",
      inputSchema: z.object({ id: wfId }),
    },
    ({ id }) => run(() => workflowsService.get(ctx, id)),
  );
  server.registerTool(
    "workflows.versions",
    {
      description: "Lists the (immutable) versions of a workflow.",
      inputSchema: z.object({ id: wfId }),
    },
    ({ id }) => run(() => workflowsService.versions(ctx, id)),
  );
  server.registerTool(
    "workflows.validate",
    {
      description:
        "Validates a definition: unconnected steps, branches, block inputs, conditions, fn.<name> inputs (required fields of the inputSchema, {{steps.x.output.y}} and {{record.y}} refs to declared fields). Returns { errors, warnings }: errors empty = valid; warnings = non-blocking (refs that cannot be checked before the run, such as {{event.…}}); lint = workspace standards ({ code, path, message, hint }), also returned by workflows.create/update.",
      inputSchema: z.object({
        definition: definitionSchema.optional(),
        id: wfId
          .optional()
          .describe(
            "Stored workflow (id or name) to validate: its staged draft, otherwise its live version",
          ),
      }),
    },
    ({ definition: given, id }) =>
      run(async () => {
        const definition =
          given ??
          (id &&
            (await must(
              workflowsService.definitionOf(ctx, id),
              "Workflow",
              id,
              "See workflows.list.",
            )));
        if (!definition)
          throw appError(
            "workflows.validateTarget",
            "workflows.validate needs `definition` or `id` (stored workflow id or name)",
          );
        const r = await workflowsService.check(ctx, definition);
        return {
          errors: r.errors.map((e) => e.message),
          warnings: r.warnings.map((e) => e.message),
          lint: lintWorkflow(definition),
        };
      }),
  );
  server.registerTool(
    "workflows.dry_run",
    {
      description:
        "Runs a definition (or, with `workflow`, a saved workflow: `version`, else its staged draft, else its live version; or `workflow` + `definition` to test a definition before saving it) without ever writing anything: writes, sends, external calls, loops and functions with network or 'write' permissions are simulated (first branch, null output); reads are real. AI blocks (ai.*) simulated by default, real and billed only with ai: true. One run per record in `records`; a record given as { id, pins } runs with its own pins merged over definition.pins (one call then covers every human.approve decision or switch branch). `events`: one run per payload. Without records: trigger.webhook uses the webhook's stored sample (or `event`, which must have the sample's shape), applies the mapping and runs on a synthetic record ({{record.id}} resolves, nothing is written); trigger.schedule on an object runs on up to 5 records matching its filter (none: tested false with `skipped`); otherwise a single run without a record. `event` = payload of the triggering event ({{event.…}}); trigger.event without `event`, `events` or `records` is refused (pass a payload). fn.* steps without network access run for real with record and event writes simulated (listed in the step `writes`, like functions.test { dryRun: true }); functions with network access are simulated. A simulated event.emit returns { eventId: 'dry', id: 'dry', duplicate: false }. A step needing a missing secret fails, or takes its error branch with retry.continueOnFail (as validate reports). stop.* steps (reached or pinned) end the path as an expected outcome. A condition branch declared empty (`false: []`) is a deliberate end: a warning, not a blocker. Simulated record.upsert / record.create return a synthetic record. A failure caused by a simulated null output carries a `hint` (pin it); `warnings` lists {{record.*}} refs that render empty. Pinned outputs (`definition.pins[stepId] = { output, branch? }`) replayed instead of running the step. A `join: true` step runs once, after the other paths. Returns per run the paths taken (`paths`, one per parallel execution branch; `path`: all steps flattened), with for each step input, output, branch and reason. Each run carries `coverage` { ran, total, unreached } and `untested` when it stopped at its first condition with nothing after it. `pins[stepId] = { branch: 'approved' }` drives a human.approve step (a path stopping there carries a `hint`); `pins[stepId] = { error: '...' }` forces the step to fail (error branch). ai: true with a failing AI call follows retry.continueOnFail like a real run. `warnings` also lists empty {{event.*}} / {{steps.*}} refs, {{run.*}} refs (null in a dry run) and, for trigger.event, an `event` whose shape differs from the latest received event (e.g. wrapped in { payload }). Without `workflow`: an array of runs, each with `validationErrors` when the definition is invalid. With `workflow`: returns { version, liveVersion, tested, blocking?, coverage, unreachedWrites, next?, results }; coverage and unreachedWrites add up across every clean dry run and succeeded test run of the same definition (pins and layout ignored, so a dry run with an inline definition plus pins counts for the saved version); tested = valid definition, no failing or skipped run, every side-effect step reached by some run, and not every run stopped at its first condition; otherwise `blocking` lists why (workflows.activate repeats it). tested unlocks workflows.activate for that version (activate promotes a tested draft).",
      inputSchema: z.object({
        definition: definitionSchema
          .optional()
          .describe(
            "Definition to run; with `workflow`, tested for that workflow (a later workflows.update with the same definition goes live directly)",
          ),
        workflow: wfId
          .optional()
          .describe(
            "Saved workflow id or name: runs a version of it and records the test",
          ),
        version: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe(
            "With `workflow`: version to test (default: staged draft, else live)",
          ),
        records: z
          .array(
            z.union([
              z.string(),
              z.object({
                id: z.string(),
                pins: definitionSchema.shape.pins,
              }),
            ]),
          )
          .max(100)
          .optional()
          .describe(
            "Record ids, or { id, pins } to run that record with its own pins (e.g. { a: { branch: 'rejected' } })",
          ),
        event: z
          .unknown()
          .optional()
          .describe("Payload of the triggering event"),
        events: z
          .array(z.unknown())
          .max(20)
          .optional()
          .describe("Several event payloads: one run per payload"),
        ai: z
          .boolean()
          .optional()
          .describe("true: really runs the AI blocks (paid)"),
      }),
    },
    ({ definition, workflow, version, records, event, events, ai }) =>
      run(async () => {
        if (workflow)
          return must(
            workflowsService.dryRunWorkflow(ctx, workflow, records ?? [], {
              ai,
              event,
              events,
              version,
              definition,
            }),
            "Workflow",
            workflow,
            "See workflows.list.",
          );
        if (!definition) throw missingDryRunTarget();
        const results = await workflowsService.dryRun(
          ctx,
          definition,
          records ?? [],
          { ai, event, events },
        );
        // Validation errors would block activation: shown on every run.
        const { errors } = await workflowsService.check(ctx, definition);
        if (!errors.length) return results;
        const validationErrors = errors.map((e) => e.message);
        return results.map((r) => ({ ...r, validationErrors }));
      }),
  );
  server.registerTool(
    "workflows.test_step",
    {
      description:
        "Tests a single step of a `definition`, or of a saved `workflow` (id or name: its staged draft, else its live version): `input` provided (otherwise the definition's, templates rendered), context `recordId` and/or `event`, outputs of previous steps via `steps` { stepId: output } (otherwise pinned outputs `definition.pins`). Side effects simulated unless `live: true` (real execution: writes, sends, paid AI, run as a test so records and events it creates are flagged isTest and removed by workspace.purge_test). Returns rendered input, branch, output, warnings.",
      inputSchema: z.object({
        definition: definitionSchema.optional(),
        workflow: wfId
          .optional()
          .describe("Saved workflow id or name, instead of `definition`"),
        stepId: z.string(),
        input: z.record(z.string(), z.unknown()).optional(),
        recordId: z.string().optional(),
        event: z.unknown().optional(),
        steps: z.record(z.string(), z.unknown()).optional(),
        live: z.boolean().optional(),
      }),
    },
    ({ definition, workflow, stepId, ...opts }) =>
      run(() => {
        if (!definition && !workflow) throw missingTestStepTarget();
        return workflowsService.testStep(
          ctx,
          definition ?? { workflow },
          stepId,
          opts,
        );
      }),
  );
  server.registerTool(
    "workflows.create",
    {
      description:
        'Creates a workflow (draft status, version 1). Definition: trigger, steps, next, entry. next[step][branch] = a step id or an array of ids (steps started in parallel). entry = steps started by the trigger (absent: the first step). Event trigger: {"type": "trigger.event", "event": "<event type>"} (`eventType` accepted). Without a join, two paths that converge run the common step twice; step `join: true`: waits for all paths and runs only once. Step options (next to input): `timeout` ("30s", "5m"; default 5m, network calls included) and `retry` { attempts (1-10, default 3), backoff ("1s", doubled on each attempt), continueOnFail (after the last failure the step outputs { error } and the run continues: on the error branch if connected, otherwise on the first branch of the block, usually ok) }. `timeout` at definition level: global run deadline ("2h"). human.approve accepts input.timeout ("2d"): without a decision, expired branch if connected, otherwise failure. `concurrencyKey` at definition level: template rendered at run start (e.g. "{{record.company_id}}"): at most one active run per key value, later runs wait their turn (creation order), nothing is dropped. condition and switch read the record (object, recordId, condition / field) or, in value mode, any run value: condition { left: "{{steps.x.output.y}}", op, right }, switch { value: "{{steps.x.output.y}}", cases: [{ id, label, op, value }] } (filter operators: eq, neq, gt, in, contains, is_empty…). Input variables: {{record.…}}, {{event.…}} ({{event.recordId}} = record linked to the triggering event), {{steps.<id>.output.…}}, {{now}}, {{today}}, {{run.id}}, {{run.test}} (true in a test run), {{workflow.id}} (an unknown variable is reported by workflows.validate); in loop.do: {{item}}, {{index}} and all run variables (fn.* and raw-input blocks allowed). Triggers: trigger.schedule { cron, object? (without object: a single run), filter?, timezone? (IANA) }; trigger.run_failed { workflow? }: error workflow started when a run fails ({{event.runId}}, {{event.workflowName}}, {{event.error}}). Sub-workflow: block workflow.run { workflow (id or name), recordId?, event?, wait (default true: waits, ok/error branches, output = last output) }, max depth 5. `pins` { stepId: { output, branch? } }: pinned outputs replayed by dry_run and test_step.',
      inputSchema: z.object({
        name: z.string().min(1),
        description: z
          .string()
          .max(2000)
          .nullish()
          .describe(
            "One-line handover summary: what the workflow does and for whom. A description or a note (notes.save) is required before workflows.activate.",
          ),
        definition: definitionSchema,
      }),
    },
    (input) =>
      run(async () =>
        withHandover(
          ctx,
          "workflow",
          await linted(ctx, lintWorkflow(input.definition), () =>
            workflowsService.create(ctx, input),
          ),
        ),
      ),
  );
  server.registerTool(
    "workflows.update",
    {
      description:
        "Updates a workflow (id or name). A new definition creates a new version; the result carries `errors`, `warnings` (validation) and `lint`. On an active workflow, an untested definition is staged as a draft (`draftVersion`, `staged: true`) while the live version keeps running: run workflows.dry_run { workflow: id, version: draftVersion } then workflows.activate promotes it. A definition already tested with workflows.dry_run { workflow, definition } goes live directly.",
      inputSchema: z.object({
        id: wfId,
        name: z.string().min(1).optional(),
        description: z
          .string()
          .max(2000)
          .nullish()
          .describe(
            "One-line handover summary: what the workflow does and for whom. A description or a note (notes.save) is required before workflows.activate.",
          ),
        status: z.enum(["draft", "active", "paused"]).optional(),
        definition: definitionSchema.optional(),
      }),
    },
    ({ id, ...patch }) =>
      run(async () =>
        withHandover(
          ctx,
          "workflow",
          // Same test gate as workflows.activate (see updateTested).
          await linted(
            ctx,
            patch.definition ? lintWorkflow(patch.definition) : [],
            () =>
              must(
                workflowsService.updateTested(ctx, id, patch),
                "Workflow",
                id,
                "See workflows.list.",
              ),
          ),
        ),
      ),
  );
  server.registerTool(
    "workflows.restore",
    {
      description:
        "Restores a previous version (creates a new version with its definition).",
      inputSchema: z.object({ id: wfId, version: z.number().int().min(1) }),
    },
    ({ id, version }) => run(() => workflowsService.restore(ctx, id, version)),
  );

  server.registerTool(
    "workflows.activate",
    {
      description:
        "Activates a workflow: its triggers fire. Promotes a staged draft (see workflows.update). Refused if the definition is invalid or if the version to activate was never tested: first run workflows.dry_run { workflow: id } with no failing path, or a test run runs.start { id, test: true } that succeeds. Also refused (missing_handover) when the workflow or any fn.* function it calls has neither a description nor a note: set one with workflows.update { id, description } / functions.update { name, description, ... } or notes.save on the entity. Use these native test modes ({{run.test}} in a test run) rather than a home-made simulation flag read from a settings object.",
      inputSchema: z.object({ id: wfId }),
    },
    ({ id }) => run(() => workflowsService.activateTested(ctx, id)),
  );
  server.registerTool(
    "workflows.deactivate",
    {
      description:
        "Pauses a workflow: its triggers no longer fire. Runs already in flight are not cancelled: they finish on the version they were pinned to (runs.cancel to stop one).",
      inputSchema: z.object({ id: wfId }),
    },
    ({ id }) => run(() => workflowsService.deactivate(ctx, id)),
  );
  server.registerTool(
    "workflows.delete",
    {
      description:
        "Deletes a workflow, its versions and its whole run history. Irreversible: confirm: true required (workflows.deactivate is enough to stop it).",
      inputSchema: z.object({ id: wfId, confirm: z.boolean().optional() }),
    },
    ({ id, confirm }) =>
      run(async () => {
        requireConfirm(
          confirm,
          "workflows.deleteConfirm",
          "Deleting the workflow and its runs",
        );
        return must(
          workflowsService.remove(ctx, id),
          "Workflow",
          id,
          "See workflows.list.",
        );
      }),
  );
}
