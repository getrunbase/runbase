// Per-file resolution of lucide-react for the page compiler.
//
// The lucide-react barrel re-exports ~5000 icon modules: letting esbuild read
// it means opening every icon file on each compile (seconds on a cold disk).
// Instead, each importer gets a virtual module that re-exports only the names
// it imports, straight from their icon files. The name -> file table comes
// from the barrel itself (parsed once), so every alias (ImageIcon, LucideX,
// XIcon, ...) resolves to the exact module the barrel would have used.
import { readFileSync } from "node:fs";
import { dirname } from "node:path";

export type LucideTable = {
  dir: string;
  names: Map<string, { file: string; imported: string }>;
};

const tables = new Map<string, LucideTable | null>();

// Parses `export { default as A, B } from './icons/a.mjs';` lines of the barrel.
export function lucideTable(barrel: string): LucideTable | null {
  if (tables.has(barrel)) return tables.get(barrel)!;
  let table: LucideTable | null = null;
  try {
    const src = readFileSync(barrel, "utf8");
    const names = new Map<string, { file: string; imported: string }>();
    for (const m of src.matchAll(
      /export\s*\{([^}]*)\}\s*from\s*['"](\.\/[^'"]+)['"]/g,
    ))
      for (const part of m[1]!.split(",")) {
        const [imported, local = imported] = part
          .trim()
          .split(/\s+as\s+/)
          .map((s) => s.trim());
        if (imported && local) names.set(local, { file: m[2]!, imported });
      }
    if (names.size > 100) table = { dir: dirname(barrel), names };
  } catch {
    table = null;
  }
  tables.set(barrel, table);
  return table;
}

const SPEC = /["']lucide-react["']/g;
const STATEMENT =
  /\b(import|export)\s+(type\s+)?([^;'"]*?)\s*from\s*["']lucide-react["']/g;

// Names imported from lucide-react by `source`, or null when the source uses a
// form that needs the whole barrel (namespace, default, `export *`, dynamic
// import, require).
export function lucideImports(source: string): string[] | null {
  const total = source.match(SPEC)?.length ?? 0;
  const names = new Set<string>();
  let count = 0;
  for (const m of source.matchAll(STATEMENT)) {
    count++;
    if (m[2]) continue; // `import type { ... }`: erased
    // Comments inside the braces (`Users, // people`) must not leak into names.
    const clause = m[3]!.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, "").trim();
    const braces = /^\{([^}]*)\}$/.exec(clause);
    if (!braces) return null;
    for (const part of braces[1]!.split(",")) {
      const p = part.trim();
      if (!p || /^type\s/.test(p)) continue;
      const name = p.split(/\s+as\s+/)[0]!.trim();
      // Anything but a plain identifier (string names, leftovers): barrel.
      if (!/^[A-Za-z_$][\w$]*$/.test(name)) return null;
      names.add(name);
    }
  }
  return count === total ? [...names] : null;
}

// Virtual module re-exporting `names` from their files (relative to table.dir).
// Unknown names are left out: esbuild reports them as missing exports, or
// drops them when they are TS types only (LucideIcon, LucideProps). The
// `export {}` keeps the module ESM so missing names are errors.
export function lucideShim(table: LucideTable, names: string[]) {
  const lines = names.flatMap((n) => {
    const e = table.names.get(n);
    return e
      ? [`export { ${e.imported} as ${n} } from ${JSON.stringify(e.file)};`]
      : [];
  });
  return ["export {};", ...lines].join("\n");
}
