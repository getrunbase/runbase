import { test } from "node:test";
import assert from "node:assert/strict";
import process from "node:process";
import { spawnSync } from "node:child_process";
import { join } from "node:path";

test("skills/runbase matches the generated output (pnpm gen:skill)", () => {
  const r = spawnSync(
    process.execPath,
    ["--import", "tsx", "../../scripts/gen-skill.mts", "--check"],
    { cwd: join(import.meta.dirname, "../packages/core"), encoding: "utf8" },
  );
  assert.equal(r.status, 0, r.stderr);
});
