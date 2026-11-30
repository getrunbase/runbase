// `runbase node init|dev|test|publish|registry` CLI: lifecycle of a
// connector (skeleton, dev loop, tests, npm publishing, registry).
import { spawnSync } from "node:child_process";
import { watch } from "node:fs";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  SCOPE,
  buildRegistry,
  bundleConnector,
  loadNodes,
  readConnector,
  type ConnectorInfo,
} from "./build.ts";

export type Io = { log: (s: string) => void; error: (s: string) => void };
const consoleIo: Io = { log: console.log, error: console.error };

const USAGE = `Usage: runbase node <command>
  init <name> [--dir <dir>]      create a connector skeleton in <dir>/<name>
  test [path]                    validate nodes, run examples, check the sandbox bundle
  dev [path]                     run test on every change
  publish [path] [--dry-run]     test then publish to npm (${SCOPE}<name>)
  registry [dir] [--check]       write <dir>/registry.json (default: ./connectors)`;

const NAME = /^[a-z][a-z0-9-]*$/;

function flag(args: string[], name: string): string | true | undefined {
  const i = args.indexOf(name);
  if (i < 0) return undefined;
  const v = args[i + 1];
  args.splice(i, v && !v.startsWith("--") ? 2 : 1);
  return v && !v.startsWith("--") ? v : true;
}

const exists = (p: string) =>
  stat(p).then(
    () => true,
    () => false,
  );

export async function init(name: string, base: string): Promise<string> {
  if (!NAME.test(name))
    throw new Error(`invalid name "${name}" (lowercase letters, digits, -)`);
  const dir = join(base, name);
  if (await exists(dir)) throw new Error(`${dir} already exists`);
  await mkdir(dir, { recursive: true });
  const id = name.replace(/-/g, "_");
  // Inside the Runbase repo (pnpm workspace): same layout as connectors/slack.
  const inRepo = await exists(join(resolve(base), "..", "pnpm-workspace.yaml"));
  const pkg = {
    name: `${SCOPE}${name}`,
    version: "0.1.0",
    description: `${name} connector for Runbase.`,
    license: "MIT",
    type: "module",
    runbase: { entry: "index.ts", label: name },
    scripts: {
      test: 'node --import tsx --test "*.test.ts"',
      typecheck: "tsc",
    },
    dependencies: {
      "@getrunbase/node-sdk": inRepo ? "workspace:*" : "*",
      zod: "^4.6.7",
    },
    devDependencies: { "@types/node": "^22.20.5", tsx: "^4.23.15" },
  };
  const tsconfig = inRepo
    ? { extends: "../../tsconfig.base.json", include: ["*.ts"] }
    : {
        compilerOptions: {
          target: "ES2022",
          module: "ESNext",
          moduleResolution: "Bundler",
          strict: true,
          noEmit: true,
          skipLibCheck: true,
          allowImportingTsExtensions: true,
        },
        include: ["*.ts"],
      };
  const catalog = {
    slug: name,
    displayName: name,
    icon: "plug",
    description: `${name} connector for Runbase.`,
    categories: ["other"],
    docsUrl: "https://example.com/docs",
    credentialType: "apiKey",
  };
  const json = (v: unknown) => JSON.stringify(v, null, 2) + "\n";
  const files: Record<string, string> = {
    "package.json": json(pkg),
    "tsconfig.json": json(tsconfig),
    "catalog.json": json(catalog),
    "index.ts": `// ${name} connector. Reference: connectors/slack in the Runbase repo.
import { z } from "zod";
import { defineNode } from "@getrunbase/node-sdk";

export const hello = defineNode({
  id: "${id}.hello",
  label: "Say hello",
  description: "Returns a greeting.",
  inputs: z.object({ name: z.string().min(1) }),
  outputs: z.object({ message: z.string() }),
  // API key and network domains the node needs (the key reaches run as
  // ctx.apiKey; the user picks which workspace secret holds it):
  // auth: { apiKey: { label: "Example API key", keyUrl: "https://example.com/keys" }, domains: ["api.example.com"] },
  // Examples run without network: keep them for nodes that make no request.
  examples: [{ input: { name: "Ada" }, output: { message: "Hello Ada" } }],
  run: async ({ name }) => ({ message: \`Hello \${name}\` }),
});

export default [hello];
`,
    [`${name}.test.ts`]: `// ${name} connector. Nodes that call an API: pass a mocked fetch,
// \`execute(input, { fetch, apiKey })\`, never a real network call.
import { test } from "node:test";
import assert from "node:assert/strict";
import { hello } from "./index";

test("${id}.hello: greets", async () => {
  const r = await hello.execute({ name: "Ada" });
  assert.deepEqual(r, { branch: "ok", output: { message: "Hello Ada" } });
});
`,
    "README.md": `# ${pkg.name}\n\nNodes, setup (where to create the key, then pick it in the step) and use cases.\n\n\`pnpm test\` runs the unit tests, \`runbase node test\` validates the nodes and the bundle.\n`,
    LICENSE: `MIT License\n\nCopyright (c) ${new Date().getFullYear()} Runbase contributors\n\nPermission is hereby granted, free of charge, to any person obtaining a copy\nof this software and associated documentation files (the "Software"), to deal\nin the Software without restriction, including without limitation the rights\nto use, copy, modify, merge, publish, distribute, sublicense, and/or sell\ncopies of the Software, and to permit persons to whom the Software is\nfurnished to do so, subject to the following conditions:\n\nThe above copyright notice and this permission notice shall be included in all\ncopies or substantial portions of the Software.\n\nTHE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR\nIMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,\nFITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE\nAUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER\nLIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,\nOUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE\nSOFTWARE.\n`,
  };
  for (const [f, content] of Object.entries(files))
    await writeFile(join(dir, f), content);
  return dir;
}

async function connectorAt(path: string): Promise<ConnectorInfo> {
  const c = await readConnector(resolve(path));
  if (!c)
    throw new Error(`${resolve(path)}: no package.json with a "runbase" field`);
  return c;
}

// Validates the nodes, plays the examples, checks the sandbox bundle.
export async function testConnector(
  path: string,
  io: Io = consoleIo,
): Promise<boolean> {
  const c = await connectorAt(path);
  let ok = true;
  const fail = (m: string) => ((ok = false), io.error(`  FAIL ${m}`));
  const nodes = await loadNodes(c);
  for (const n of nodes) {
    try {
      const m = n.manifest();
      JSON.stringify(m);
      io.log(`  ok   ${m.id}: manifest`);
    } catch (e) {
      fail(`${n.id}: manifest: ${(e as Error).message}`);
      continue;
    }
    for (const [i, ex] of (n.examples ?? []).entries()) {
      try {
        const { output } = await n.execute(ex.input, {
          secrets: ex.secrets,
          apiKey: ex.apiKey,
        });
        if (ex.output !== undefined && !isDeepStrictEqual(output, ex.output))
          fail(
            `${n.id}: example ${i + 1}: expected ${JSON.stringify(ex.output)}, got ${JSON.stringify(output)}`,
          );
        else io.log(`  ok   ${n.id}: example ${i + 1}`);
      } catch (e) {
        fail(`${n.id}: example ${i + 1}: ${(e as Error).message}`);
      }
    }
  }
  try {
    const code = await bundleConnector(c);
    io.log(`  ok   sandbox bundle (${code.length} bytes)`);
  } catch (e) {
    fail(`sandbox bundle: ${(e as Error).message}`);
  }
  io.log(ok ? `${c.name}: passed` : `${c.name}: failed`);
  return ok;
}

export async function publish(
  path: string,
  dryRun: boolean,
  io: Io = consoleIo,
): Promise<boolean> {
  const c = await connectorAt(path);
  if (!c.name.startsWith(SCOPE))
    throw new Error(
      `${c.name}: connector packages must be named ${SCOPE}<name>`,
    );
  const pkg = JSON.parse(await readFile(join(c.dir, "package.json"), "utf8"));
  if (pkg.license !== "MIT") io.error(`  warn ${c.name}: license is not MIT`);
  if (!(await testConnector(path, io))) return false;
  const args = dryRun
    ? ["pack", "--dry-run"]
    : ["publish", "--access", "public"];
  const r = spawnSync("npm", args, { cwd: c.dir, stdio: "inherit" });
  return r.status === 0;
}

export async function registry(
  dir: string,
  check: boolean,
  io: Io = consoleIo,
): Promise<boolean> {
  const file = join(dir, "registry.json");
  const json = JSON.stringify(await buildRegistry(dir), null, 2) + "\n";
  if (check) {
    const cur = await readFile(file, "utf8").catch(() => "");
    if (cur !== json) {
      io.error(`${file} is out of date: run runbase node registry ${dir}`);
      return false;
    }
    io.log(`${file} is up to date`);
    return true;
  }
  await writeFile(file, json);
  io.log(`wrote ${file}`);
  return true;
}

export async function main(
  argv: string[],
  io: Io = consoleIo,
): Promise<number> {
  const args = [...argv];
  if (args[0] === "node") args.shift();
  const cmd = args.shift();
  try {
    switch (cmd) {
      case "init": {
        const d = flag(args, "--dir");
        const base =
          typeof d === "string"
            ? d
            : (await exists("connectors"))
              ? "connectors"
              : ".";
        if (!args[0]) throw new Error("missing <name>");
        io.log(`created ${await init(args[0], resolve(base))}`);
        return 0;
      }
      case "test":
        return (await testConnector(args[0] ?? ".", io)) ? 0 : 1;
      case "dev": {
        const path = resolve(args[0] ?? ".");
        await testConnector(path, io).catch((e) => io.error(String(e)));
        let timer: NodeJS.Timeout | undefined;
        watch(path, { recursive: true }, (_e, f) => {
          if (!f || f.includes("node_modules")) return;
          clearTimeout(timer);
          timer = setTimeout(() => {
            io.log(`\n${basename(String(f))} changed`);
            testConnector(path, io).catch((e) => io.error(String(e)));
          }, 100);
        });
        io.log(`watching ${path}`);
        return await new Promise<number>(() => {});
      }
      case "publish": {
        const dry = flag(args, "--dry-run") === true;
        return (await publish(args[0] ?? ".", dry, io)) ? 0 : 1;
      }
      case "registry": {
        const check = flag(args, "--check") === true;
        return (await registry(resolve(args[0] ?? "connectors"), check, io))
          ? 0
          : 1;
      }
      default:
        io.log(USAGE);
        return cmd ? 1 : 0;
    }
  } catch (e) {
    io.error(`error: ${(e as Error).message}`);
    return 1;
  }
}
