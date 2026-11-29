// Compilation of a code component (TSX) when saving: IIFE bundle
// (`__C.default` = component). Allowed imports: vendor modules read from
// `globalThis.__vendor`, provided by the runtime (react, @getrunbase/sdk, @getrunbase/kit, @ui/<name>,
// recharts, date-fns, headless libs from ALLOWED), bundled lucide-react (only the icons used) and
// @components/<name> (another workspace component, compiled into the bundle).
// Any other import (relative, package, http) is refused. Size (dependencies
// included) and duration capped.
//
// Page package (compilePackage): in addition, relative imports (`./x`,
// `../lib/y`, optional .ts/.tsx extension, folder `index.tsx`) resolved
// from the `files` map (no FS), per-package caps and external sourcemap
// to map compile and runtime errors back to file:line:column.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { SourceMap } from "node:module";
import { dirname, join, posix } from "node:path";
import {
  context,
  version as esbuildVersion,
  type BuildOptions,
  type Message,
  type Plugin,
} from "esbuild";
import { appError } from "../errors/app-error";
import { logger } from "../logger";
import { lucideImports, lucideShim, lucideTable } from "./lucide";

export const MAX_SOURCE = 100_000;
export const MAX_BUNDLE = 300_000;
const TIMEOUT_MS = 5_000;
// Save-time compile (page.update/publish, first view of a legacy page): off
// the request path of a viewer, so a slower host gets more room.
export const STORE_TIMEOUT_MS = 20_000;
// Per-package caps.
export const MAX_PACKAGE_SOURCE = 500_000;
export const MAX_PACKAGE_FILES = 100;
export const MAX_PACKAGE_BUNDLE = 1_000_000;

export type CompileError = {
  file?: string;
  line?: number;
  col?: number;
  text: string;
};
export type ComponentDep = { name: string; version: number };
export type CompileResult =
  | { bundle: string; errors: []; deps: ComponentDep[]; sources: string[] }
  | { bundle?: undefined; errors: CompileError[] };

// `@components/<name>[@<version>]`: another workspace component, compiled into
// the same bundle. Without version: the latest (pinned in `deps`).
export type ComponentResolver = (
  name: string,
  version?: number,
) => Promise<{ source: string; version: number } | null>;

const MAX_DEPTH = 5;
const ALLOWED =
  /^(react|react\/jsx-runtime|react-dom|@getrunbase\/sdk|@getrunbase\/kit|@ui\/[a-z-]+|lucide-react|recharts|date-fns|@dnd-kit\/(core|sortable|utilities)|@tanstack\/react-(table|virtual)|react-hook-form|zod|motion|motion\/react|@xyflow\/react|react-markdown|react-day-picker|@tiptap\/(react|starter-kit)|maplibre-gl)$/;
const COMPONENT = /^@components\/([a-z0-9_.-]+?)(?:@(\d+))?$/;
const PERMIS =
  "react, react-dom, @getrunbase/sdk, @getrunbase/kit, @ui/<component>, @components/<name>[@version], lucide-react, recharts, date-fns, @dnd-kit/{core,sortable,utilities}, @tanstack/react-{table,virtual}, react-hook-form, zod, motion[/react], @xyflow/react, react-markdown, react-day-picker, @tiptap/{react,starter-kit} (lazy), maplibre-gl (lazy)";
// lucide-react is a runtime dependency of @getrunbase/core even though no core
// module imports it: esbuild resolves it from here to bundle the icons used by
// user components. Do not remove it from package.json.
// Folders where lucide-react is resolved (bundled, tree-shaking): the package one
// then the cwd (once bundled by Next, import.meta.dirname is undefined or
// points into .next).
const HERE = import.meta.dirname as string | undefined;
export const resolveDirs = () =>
  [HERE, process.cwd()].filter((d): d is string => !!d);

// Bump when compile options or the vendor contract change: stored page
// bundles compiled with another key are recompiled on the next view.
const COMPILER_REV = 1;
// Version of the lucide-react install esbuild bundles from `dirs`. Plain
// file walk (node_modules lookup, like esbuild): `require` is rewritten by the
// Next bundler, so it gave "?" in the web server and a real version in the
// worker, and both kept overwriting each other's stored bundles.
export function lucideVersion(dirs = resolveDirs()) {
  for (let d of dirs)
    for (;;) {
      try {
        const pkg = JSON.parse(
          readFileSync(
            join(d, "node_modules/lucide-react/package.json"),
            "utf8",
          ),
        ) as { version?: string };
        if (pkg.version) return pkg.version;
      } catch {
        // parent folder
      }
      const up = dirname(d);
      if (up === d) break;
      d = up;
    }
  throw appError("pages.lucideMissing", "lucide-react not found from {dirs}", {
    dirs: dirs.join(", "),
  });
}
let compilerKey: string | undefined;
// Identifies the compiler output format (esbuild, lucide-react, options).
export const getCompilerKey = () =>
  (compilerKey ??= `${COMPILER_REV}:esbuild@${esbuildVersion}:lucide@${lucideVersion()}`);

type Chain = { chain: string[] };

// Builds with a time limit. On timeout the build is cancelled and disposed
// (Promise.race alone leaves esbuild working, so timed-out saves piled up CPU).
async function buildWithTimeout(
  options: BuildOptions & { write: false },
  timeoutMs: number,
) {
  const ctx = await context(options);
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    void ctx.cancel();
  }, timeoutMs);
  try {
    const r = await ctx.rebuild();
    if (timedOut) throw timeoutError(timeoutMs);
    return r as typeof r & { outputFiles: NonNullable<typeof r.outputFiles> };
  } catch (e) {
    throw timedOut ? timeoutError(timeoutMs) : e;
  } finally {
    clearTimeout(timer);
    void ctx.dispose();
  }
}
const timeoutError = (max: number) =>
  appError("pages.compileTimeout", "compilation too long (max {max} ms)", {
    max,
  });

// Resolves `spec` relative to `from` in the package map.
function resolveRelative(
  files: Record<string, string>,
  from: string,
  spec: string,
) {
  const base = posix.normalize(posix.join(posix.dirname(from), spec));
  return [
    base,
    `${base}.tsx`,
    `${base}.ts`,
    `${base}/index.tsx`,
    `${base}/index.ts`,
  ].find((p) => !p.startsWith("..") && p in files);
}

function plugin(
  resolve: ComponentResolver | undefined,
  deps: Map<string, ComponentDep & { source: string }>,
  dirs: string[],
  files?: Record<string, string>,
  stdin?: string,
): Plugin {
  return {
    name: "imports",
    setup(b) {
      b.onResolve({ filter: /.*/ }, async (a) => {
        if (files && a.kind === "entry-point")
          return { path: a.path, namespace: "pkg" };
        if (files && a.namespace === "pkg" && /^\.\.?(\/|$)/.test(a.path)) {
          const path = resolveRelative(files, a.importer, a.path);
          return path
            ? { path, namespace: "pkg" }
            : { errors: [{ text: `file not found: ${a.path}` }] };
        }
        if (a.kind === "entry-point" || (a.pluginData as { real?: true })?.real)
          return undefined;
        // Per-icon re-exports of the lucide shim: normal resolution from the
        // lucide-react folder (resolveDir).
        if (a.namespace === "lucide") return undefined;
        // lucide-react internal files: normal resolution, React vendor.
        if (/[\\/]node_modules[\\/]lucide-react[\\/]/.test(a.importer))
          return a.path === "react" || a.path.startsWith("react/")
            ? { path: a.path, namespace: "vendor" }
            : undefined;
        if (a.path === "lucide-react") {
          for (const resolveDir of dirs) {
            const r = await b.resolve("lucide-react", {
              kind: a.kind,
              resolveDir,
              pluginData: { real: true },
            });
            if (r.errors.length) continue;
            // Source of the importer, to re-export only the icons it uses.
            const source =
              a.namespace === "pkg"
                ? files?.[a.importer]
                : a.namespace === "components"
                  ? deps.get(a.importer)?.source
                  : stdin;
            const names = source === undefined ? null : lucideImports(source);
            const table = names && lucideTable(r.path);
            if (!table || !names || names.includes("icons"))
              return { path: r.path };
            return {
              path: `${a.namespace}:${a.importer}`,
              namespace: "lucide",
              pluginData: {
                contents: lucideShim(table, names),
                dir: table.dir,
              },
            };
          }
          return { errors: [{ text: `lucide-react not found (${dirs})` }] };
        }
        const m = COMPONENT.exec(a.path);
        if (m) {
          const chain = (a.pluginData as Chain | undefined)?.chain ?? [];
          const name = m[1]!;
          if (chain.includes(name))
            return {
              errors: [
                {
                  text: `circular import: ${[...chain, name].join(" -> ")}`,
                },
              ],
            };
          if (chain.length >= MAX_DEPTH)
            return {
              errors: [
                {
                  text: `@components imports too deep (max ${MAX_DEPTH})`,
                },
              ],
            };
          if (!resolve)
            return {
              errors: [{ text: `@components not available here: ${a.path}` }],
            };
          const want = m[2] ? Number(m[2]) : undefined;
          const known = deps.get(name);
          if (known && want !== undefined && known.version !== want)
            return {
              errors: [
                {
                  text: `@components/${name} imported in two versions (${known.version}, ${want})`,
                },
              ],
            };
          const dep = known ?? (await resolve(name, want));
          if (!dep)
            return {
              errors: [
                {
                  text: `unknown component: @components/${name}${want ? `@${want}` : ""}`,
                },
              ],
            };
          deps.set(name, { name, version: dep.version, source: dep.source });
          return {
            path: name,
            namespace: "components",
            pluginData: { chain: [...chain, name] },
          };
        }
        if (!ALLOWED.test(a.path))
          return {
            errors: [
              { text: `forbidden import: ${a.path} (allowed: ${PERMIS})` },
            ],
          };
        return { path: a.path, namespace: "vendor" };
      });
      b.onLoad({ filter: /.*/, namespace: "pkg" }, (a) => ({
        contents: files![a.path]!,
        loader: a.path.endsWith(".ts") ? "ts" : "tsx",
      }));
      b.onLoad({ filter: /.*/, namespace: "components" }, (a) => ({
        contents: deps.get(a.path)!.source,
        loader: "tsx",
        pluginData: a.pluginData,
      }));
      b.onLoad({ filter: /.*/, namespace: "lucide" }, (a) => {
        const d = a.pluginData as { contents: string; dir: string };
        return { contents: d.contents, resolveDir: d.dir, loader: "js" };
      });
      b.onLoad({ filter: /.*/, namespace: "vendor" }, (a) => ({
        contents: `module.exports = globalThis.__vendor[${JSON.stringify(a.path)}];`,
        loader: "js",
      }));
    },
  };
}

// Internal paths (absolute, node_modules) are server details the author can
// not act on: keep the package-relative part only.
const NODE_MODULES =
  /(?:[^\s"'`()]*[\\/])?node_modules[\\/](?:\.pnpm[\\/][^\\/\s]+[\\/]node_modules[\\/])?/g;
// Virtual lucide shim paths ("lucide:pkg:index.tsx") read as lucide-react.
const LUCIDE_PATH = /lucide:[^"\s]+/g;
export const stripInternalPaths = (s: string) =>
  s.replace(LUCIDE_PATH, "lucide-react").replace(NODE_MODULES, "");

const toError = (m: Message): CompileError => ({
  ...(m.location?.file
    ? { file: stripInternalPaths(m.location.file).replace(/^pkg:/, "") }
    : {}),
  line: m.location?.line,
  col: m.location?.column,
  text: stripInternalPaths(m.text),
});

// "file:line:col text" (or the bare text without location), for agents.
export const formatCompileError = (e: CompileError) =>
  e.line
    ? `${e.file ? `${e.file}:` : ""}${e.line}:${e.col ?? 0} ${e.text}`
    : e.text;

export async function compileComponent(
  source: string,
  opts: { resolve?: ComponentResolver; dirs?: string[] } = {},
): Promise<CompileResult> {
  if (Buffer.byteLength(source) > MAX_SOURCE)
    return {
      errors: [{ text: `source too large (max ${MAX_SOURCE} bytes)` }],
    };
  const deps = new Map<string, ComponentDep & { source: string }>();
  try {
    const r = await buildWithTimeout(
      {
        stdin: {
          contents: source,
          loader: "tsx",
          sourcefile: "component.tsx",
        },
        bundle: true,
        write: false,
        format: "iife",
        globalName: "__C",
        jsx: "automatic",
        platform: "browser",
        target: "es2022",
        minify: true,
        keepNames: true, // component names in React stacks
        legalComments: "none",
        logLevel: "silent",
        plugins: [
          plugin(
            opts.resolve,
            deps,
            opts.dirs ?? resolveDirs(),
            undefined,
            source,
          ),
        ],
      },
      TIMEOUT_MS,
    );
    const bundle = r.outputFiles[0]!.text;
    if (Buffer.byteLength(bundle) > MAX_BUNDLE)
      return {
        errors: [{ text: `bundle too large (max ${MAX_BUNDLE} bytes)` }],
      };
    // No default export: library component (imported through @components).
    if (!/\bexport\b/.test(source))
      return {
        errors: [
          {
            text: "missing export: export default the component (or named exports for an @components library)",
          },
        ],
      };
    const list = [...deps.values()];
    return {
      bundle,
      errors: [],
      deps: list.map(({ name, version }) => ({ name, version })),
      sources: [source, ...list.map((d) => d.source)],
    };
  } catch (e) {
    const errs = (e as { errors?: Message[] }).errors;
    return {
      errors: errs?.length
        ? errs.map(toError)
        : [{ text: (e as Error).message }],
    };
  }
}

export type PackageResult =
  | { bundle: string; map: string; errors: [] }
  | { bundle?: undefined; map?: undefined; errors: CompileError[] };

// In-memory LRU of successful compiles, keyed by a hash of entry + files +
// resolve dirs: the iframe route recompiles the same package on every view.
const CACHE_MAX = 32;
const cache = new Map<string, PackageResult>();

export function packageKey(
  files: Record<string, string>,
  entry: string,
  dirs: string[],
) {
  // Compiler key included so the in-memory cache agrees with stored bundles.
  const h = createHash("sha256").update(
    JSON.stringify([getCompilerKey(), entry, dirs]),
  );
  for (const p of Object.keys(files).sort())
    h.update(`\0${p}\0${files[p]!.length}\0${files[p]}`);
  return h.digest("hex");
}

export const clearPackageCache = () => cache.clear();

// Compiles a package (path -> source map) from `entry`. `map` = v3 sourcemap
// of the bundle (sources = package paths, no sourcesContent: the sources are
// already stored), see originalPosition.
export async function compilePackage(
  files: Record<string, string>,
  entry = "index.tsx",
  opts: { dirs?: string[]; timeoutMs?: number } = {},
): Promise<PackageResult> {
  const dirs = opts.dirs ?? resolveDirs();
  const key = packageKey(files, entry, dirs);
  const hit = cache.get(key);
  if (hit) {
    cache.delete(key); // refresh LRU order
    cache.set(key, hit);
    return hit;
  }
  const start = performance.now();
  const r = await compileUncached(files, entry, dirs, opts.timeoutMs ?? TIMEOUT_MS);
  const ms = Math.round(performance.now() - start);
  logger.info(
    {
      compileMs: ms,
      files: Object.keys(files).length,
      bundleBytes: r.bundle?.length,
      errors: r.errors.length,
    },
    "page compiled",
  );
  if (r.bundle) {
    cache.set(key, r);
    if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value!);
  }
  return r;
}

// Startup warm-up: spawns the esbuild service and parses the lucide barrel
// so the first real page view does not pay for it.
export async function warmCompiler() {
  const start = performance.now();
  const r = await compileUncached(
    {
      "index.tsx":
        'import { Check } from "lucide-react";\nexport default () => <Check />;',
    },
    "index.tsx",
    resolveDirs(),
    TIMEOUT_MS,
  );
  logger.info(
    { compileMs: Math.round(performance.now() - start), errors: r.errors.length },
    "page compiler warmed up",
  );
}

async function compileUncached(
  files: Record<string, string>,
  entry: string,
  dirs: string[],
  timeoutMs: number,
): Promise<PackageResult> {
  const paths = Object.keys(files);
  if (paths.length > MAX_PACKAGE_FILES)
    return { errors: [{ text: `too many files (max ${MAX_PACKAGE_FILES})` }] };
  const size = paths.reduce((n, p) => n + Buffer.byteLength(files[p]!), 0);
  if (size > MAX_PACKAGE_SOURCE)
    return {
      errors: [{ text: `package too large (max ${MAX_PACKAGE_SOURCE} bytes)` }],
    };
  if (!(entry in files))
    return { errors: [{ file: entry, text: `entry not found: ${entry}` }] };
  try {
    const r = await buildWithTimeout(
      {
        entryPoints: [entry],
        outfile: "bundle.js",
        sourcemap: "external",
        sourcesContent: false,
        bundle: true,
        write: false,
        format: "iife",
        globalName: "__C",
        jsx: "automatic",
        platform: "browser",
        target: "es2022",
        minify: true,
        keepNames: true, // component names in React stacks
        legalComments: "none",
        logLevel: "silent",
        plugins: [
          plugin(undefined, new Map(), dirs, files),
        ],
      },
      timeoutMs,
    );
    const out = (ext: string) =>
      r.outputFiles.find((f) => f.path.endsWith(ext))!.text;
    const bundle = out(".js");
    if (Buffer.byteLength(bundle) > MAX_PACKAGE_BUNDLE)
      return {
        errors: [
          { text: `bundle too large (max ${MAX_PACKAGE_BUNDLE} bytes)` },
        ],
      };
    if (!/\bexport\s+default\b/.test(files[entry]!))
      return {
        errors: [
          {
            file: entry,
            text: "missing export: export default the page component",
          },
        ],
      };
    const map = JSON.parse(out(".map")) as { sources: string[] };
    map.sources = map.sources.map((s) => s.replace(/^pkg:/, ""));
    return { bundle, map: JSON.stringify(map), errors: [] };
  } catch (e) {
    const errs = (e as { errors?: Message[] }).errors;
    return {
      errors: errs?.length
        ? errs.map(toError)
        : [{ text: (e as Error).message }],
    };
  }
}

// Position (1-based) in the bundle -> file:line:column of the package.
export function originalPosition(map: string, line: number, col: number) {
  const o = new SourceMap(JSON.parse(map)).findOrigin(line, col);
  return "fileName" in o
    ? {
        file: o.fileName,
        line: Math.max(1, o.lineNumber),
        // A frame past the mapped range yields a negative column.
        col: Math.max(1, o.columnNumber),
      }
    : undefined;
}

// Displayable error for a package that does not compile (first error).
export function packageCompileError(errors: CompileError[]) {
  const e = errors[0] ?? { text: "unknown error" };
  return appError(
    "pages.compileFailed",
    "Compilation failed at {file}:{line}:{col}: {text}",
    { file: e.file ?? "-", line: e.line ?? 0, col: e.col ?? 0, text: e.text },
  );
}
