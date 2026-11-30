// Pages: a page is a multi-file TSX package ({ path: source },
// `entry` entry point). The `pages` columns hold the draft; publishing
// pins an immutable snapshot in `page_versions`, pointed to by currentVersion.
import { createHash } from "node:crypto";
import {
  and,
  count,
  desc,
  eq,
  gt,
  isNotNull,
  isNull,
  lt,
  or,
  sql,
} from "drizzle-orm";
import { z } from "zod";
import { requireScope } from "../api-keys";
import { audit } from "../audit";
import { pageErrors, pages, pageVersions, type PageFiles } from "../db/schema";
import { appError } from "../errors/app-error";
import { db } from "../db/client";
import { checkQuota } from "../entitlements";
import { withTenant, type TenantContext, type Tx } from "../tenant";
import {
  compilePackage,
  formatCompileError,
  getCompilerKey,
  originalPosition,
  packageCompileError,
  STORE_TIMEOUT_MS,
  type CompileError,
} from "../components/compile";
import { handleSdkCall, permissionsSchema } from "../components/sdk";
import { parseIcon } from "./icon";
import { isUuid } from "../lib/uuid";

// Marker the web runtime puts before the React component stack.
const COMPONENT_STACK = "Component stack:";

export { DEFAULT_PAGE_ICON, parseIcon, toIconName } from "./icon";
export type { PageFiles } from "../db/schema";

export const DEFAULT_ENTRY = "index.tsx";

const name = z.string().trim().min(1);
// Relative segment: not empty, not `.`/`..`, no exotic character.
const SEGMENT = /^[A-Za-z0-9_@-][A-Za-z0-9_.@-]*$/;

export function checkPath(path: string) {
  const ok =
    path.length <= 200 &&
    path.split("/").every((s) => SEGMENT.test(s) && s !== "." && s !== "..");
  if (!ok)
    throw appError("pages.invalidPath", "Invalid file path: {path}", { path });
  return path;
}

// Declared permissions (AI configs included) checked on save, not only
// on the first SDK call.
function checkPermissions(raw: Record<string, unknown> | undefined) {
  if (raw === undefined) return;
  const r = permissionsSchema.safeParse(raw);
  if (!r.success)
    throw appError(
      "pages.invalidPermissions",
      "Invalid page permissions:\n{detail}",
      {
        detail: z.prettifyError(r.error),
      },
    );
}

function checkFiles(files: PageFiles, entry: string) {
  for (const [p, src] of Object.entries(files)) {
    checkPath(p);
    if (typeof src !== "string")
      throw appError("pages.invalidFile", "Invalid file content: {path}", {
        path: p,
      });
  }
  if (!(entry in files))
    throw appError("pages.entryMissing", "Entry file not found: {entry}", {
      entry,
    });
}

export type FileOp =
  | { op: "write"; path: string; source: string }
  | { op: "edit"; path: string; old: string; new: string }
  | { op: "rename"; from: string; to: string }
  | { op: "delete"; path: string };

export type PageInput = {
  name: string;
  icon?: string;
  files: PageFiles;
  entry?: string;
  deps?: Record<string, string>;
  permissions?: Record<string, unknown>;
  publish?: boolean;
};

const res = (id: string) => ({ type: "page", id });
const inWs = (ctx: TenantContext, id: string) =>
  and(eq(pages.id, id), eq(pages.workspaceId, ctx.workspaceId));

async function load(tx: Tx, ctx: TenantContext, id: string) {
  if (!isUuid(id)) return null;
  const [p] = await tx.select().from(pages).where(inWs(ctx, id));
  return p ?? null;
}
type PageRow = NonNullable<Awaited<ReturnType<typeof load>>>;

// Stored compiled output (pages and page_versions columns). A failed compile
// is stored too (bundle null, bundleErrors set) so it is not retried per view.
type Compiled = {
  bundle: string | null;
  bundleMap: string | null;
  bundleKey: string | null;
  bundleErrors: CompileError[] | null;
};
const NOT_COMPILED: Compiled = {
  bundle: null,
  bundleMap: null,
  bundleKey: null,
  bundleErrors: null,
};
// Compiled (or failed) with the current compiler: no need to compile again.
const fresh = (c: Compiled) => c.bundleKey === getCompilerKey();
const compiledOf = (c: Compiled): Compiled => ({
  bundle: c.bundle,
  bundleMap: c.bundleMap,
  bundleKey: c.bundleKey,
  bundleErrors: c.bundleErrors,
});

type Sources = { files: PageFiles; entry: string };
// sha1 of entry + files (key order independent): stored next to the sources.
export function hashSources(p: Sources) {
  const files = Object.keys(p.files)
    .sort()
    .map((k) => [k, p.files[k]]);
  return createHash("sha1")
    .update(JSON.stringify([p.entry, files]))
    .digest("hex");
}
// Identifies the bundle a page serves (version or draft, sources, compiler):
// the immutable URL segment of /p/<id>/bundle/<tag>. Cheap: no compile.
export function bundleTag(p: Sources & { version: number | null; sourcesHash?: string | null }) {
  const h = createHash("sha1")
    .update(`${getCompilerKey()}:${sourcesHashOf(p)}`)
    .digest("hex")
    .slice(0, 16);
  return `${p.version ? `v${p.version}` : "d"}-${h}`;
}
// Stored hash, or computed for rows from before it existed.
const sourcesHashOf = (p: Sources & { sourcesHash?: string | null }) =>
  p.sourcesHash ?? hashSources(p);

// In-flight (and just finished) compiles by compiler key + sources hash: concurrent first views
// (or a view racing the backfill) of the same sources share one compile.
const inflight = new Map<string, ReturnType<typeof compileOnce>>();
function compileStored(p: Sources & { sourcesHash?: string | null }) {
  const key = `${getCompilerKey()}:${sourcesHashOf(p)}`;
  let run = inflight.get(key);
  if (!run) {
    // Kept a few seconds after it settles: a view that read the row before
    // the result was persisted reuses it instead of compiling again.
    run = compileOnce(p).finally(() =>
      setTimeout(() => inflight.delete(key), 5_000).unref(),
    );
    inflight.set(key, run);
  }
  return run;
}

// Compiles a package for storage (save time or first view, never on every view).
// Compiles actually run (tests: single-flight).
export const compileStats = { runs: 0 };
async function compileOnce(p: Sources) {
  compileStats.runs++;
  const r = await compilePackage(p.files, p.entry, {
    timeoutMs: STORE_TIMEOUT_MS,
  });
  const compiled: Compiled = r.bundle
    ? {
        bundle: r.bundle,
        bundleMap: r.map,
        bundleKey: getCompilerKey(),
        bundleErrors: null,
      }
    : {
        ...NOT_COMPILED,
        bundleKey: getCompilerKey(),
        bundleErrors: r.errors.length ? r.errors : [{ text: "unknown error" }],
      };
  return { compiled, errors: r.errors };
}

// Stored output when fresh, otherwise a new compile (outside any transaction).
const ensureCompiled = async (
  p: Compiled & Sources & { sourcesHash?: string | null },
) => (fresh(p) ? compiledOf(p) : (await compileStored(p)).compiled);

// Never publish a package that does not compile.
function requireBundle(c: Compiled) {
  if (!c.bundle) throw packageCompileError(c.bundleErrors ?? []);
}

const sameSources = (
  a: Sources & { sourcesHash?: string | null },
  b: Sources & { sourcesHash?: string | null },
) => sourcesHashOf(a) === sourcesHashOf(b);

// Rows whose sources are still `p`'s (hash, or jsonb for rows without hash).
const sourcesMatch = (p: Sources & { sourcesHash?: string | null }) =>
  or(
    eq(pages.sourcesHash, sourcesHashOf(p)),
    and(
      isNull(pages.sourcesHash),
      eq(pages.files, p.files),
      eq(pages.entry, p.entry),
    ),
  );

// Public URL token columns: never returned by page reads (MCP page.get
// included); admins get the URL through publicPagesService.token.
type PublicSecret = { publicTokenHash: unknown; publicTokenSealed: unknown };

// Rows returned to callers: the compiled output and the public token stay
// server side.
function strip<T extends Partial<Compiled & PublicSecret>>(row: T) {
  const rest = { ...row };
  delete rest.bundle;
  delete rest.bundleMap;
  delete rest.bundleKey;
  delete rest.bundleErrors;
  delete rest.publicTokenHash;
  delete rest.publicTokenSealed;
  return rest as Omit<T, keyof Compiled | keyof PublicSecret>;
}

async function version(tx: Tx, pageId: string, v: number) {
  const [row] = await tx
    .select()
    .from(pageVersions)
    .where(and(eq(pageVersions.pageId, pageId), eq(pageVersions.version, v)));
  return row ?? null;
}

// Pins the draft as a new published version. `compiled`: output of `p`'s
// sources, compiled beforehand outside the transaction (no lock held).
async function publishRow(
  tx: Tx,
  ctx: TenantContext,
  p: PageRow,
  compiled: Compiled,
) {
  requireBundle(compiled);
  // First publish: counts against quota:pages (published pages of the
  // organization, every workspace). Owner connection: RLS scopes the
  // tenant transaction to one workspace.
  if (p.currentVersion == null) {
    const [{ n }] = (await db
      .select({ n: count() })
      .from(pages)
      .where(
        and(
          eq(pages.organizationId, ctx.organizationId),
          isNotNull(pages.currentVersion),
        ),
      )) as [{ n: number }];
    await checkQuota(ctx, "quota:pages", n + 1);
  }
  const [last] = await tx
    .select({ version: pageVersions.version })
    .from(pageVersions)
    .where(eq(pageVersions.pageId, p.id))
    .orderBy(desc(pageVersions.version))
    .limit(1);
  const v = (last?.version ?? 0) + 1;
  // Old versions keep their sources only (page.restore recompiles).
  await tx
    .update(pageVersions)
    .set(NOT_COMPILED)
    .where(and(eq(pageVersions.pageId, p.id), isNotNull(pageVersions.bundle)));
  await tx.insert(pageVersions).values({
    organizationId: ctx.organizationId,
    pageId: p.id,
    version: v,
    files: p.files,
    entry: p.entry,
    sourcesHash: hashSources(p),
    ...compiled,
    deps: p.deps,
    permissions: p.permissions,
  });
  const [row] = await tx
    .update(pages)
    .set({
      currentVersion: v,
      hasDraft: false,
      updatedAt: new Date(),
      // Draft = published: the output is stored once, in page_versions.
      ...NOT_COMPILED,
    })
    .where(inWs(ctx, p.id))
    .returning();
  await audit(tx, ctx, "page.publish", res(p.id), { version: v });
  return row!;
}

// Modifies the draft (files transformed by `edit`), never the published one,
// then compiles it and stores the bundle (`compileErrors` if it fails).
async function editDraft(
  ctx: TenantContext,
  id: string,
  edit: (p: PageRow) => {
    files?: PageFiles;
    entry?: string;
    deps?: Record<string, string>;
    permissions?: Record<string, unknown>;
  },
  detail: Record<string, unknown>,
) {
  await requireScope(ctx, "write");
  const row = await withTenant(ctx, async (tx) => {
    const p = await load(tx, ctx, id);
    if (!p) return null;
    const next = { ...p, ...edit(p) };
    checkFiles(next.files, next.entry);
    const [row] = await tx
      .update(pages)
      .set({
        files: next.files,
        entry: next.entry,
        sourcesHash: hashSources(next),
        deps: next.deps,
        permissions: next.permissions,
        // Sources changed: the compiled output is no longer up to date (13.2).
        ...NOT_COMPILED,
        hasDraft: true,
        updatedAt: new Date(),
      })
      .where(inWs(ctx, id))
      .returning();
    await audit(tx, ctx, "page.update", res(id), detail);
    return row!;
  });
  return row && storeDraft(ctx, row);
}

// Compiles the saved draft outside the transaction and stores the bundle,
// unless a newer edit changed the sources meanwhile. Returns the row (compiled output
// stripped) and the compile errors.
async function storeDraft(ctx: TenantContext, row: PageRow) {
  const { compiled, errors } = await compileStored(row);
  await withTenant(ctx, (tx) =>
    tx
      .update(pages)
      .set(compiled)
      .where(and(inWs(ctx, row.id), sourcesMatch(row))),
  );
  return { ...strip(row), compileErrors: errors };
}

function fileOf(p: PageRow, path: string) {
  if (!(path in p.files))
    throw appError("pages.fileNotFound", "File not found: {path}", { path });
  return p.files[path]!;
}

// Runtime errors: expired after 24 h, capped per page (loop
// of errors with all-different messages). The runtime names the bundle
// `runbase-page.js` (sourceURL): the first frame is remapped through sourcemap.
export const PAGE_ERROR_TTL_MS = 24 * 3600_000;
const MAX_PAGE_ERRORS = 200;
const FRAME = /runbase-page\.js:(\d+):(\d+)/;
const expiry = () => new Date(Date.now() - PAGE_ERROR_TTL_MS);
export type PageErrorInput = {
  draft?: boolean;
  message: string;
  stack?: string;
};

function locate(map: string, stack?: string) {
  const m = stack && FRAME.exec(stack);
  if (!m) return null;
  const o = originalPosition(map, Number(m[1]), Number(m[2]));
  return o ? `${o.file}:${o.line}:${o.col}` : null;
}

// Stored compiled package of the published version (or the draft). A missing
// or stale bundle (null, other compiler key) is compiled once and persisted.
async function compiledPage(
  ctx: TenantContext,
  id: string,
  opts: { draft?: boolean },
) {
  await requireScope(ctx, opts.draft ? "write" : "read");
  const p = await withTenant(ctx, async (tx) => {
    const page = await load(tx, ctx, id);
    if (!page) return null;
    // Draft equal to the published version (hasDraft false): its output
    // lives in page_versions only.
    if (opts.draft && (page.hasDraft || !page.currentVersion))
      return { ...page, version: null };
    if (!page.currentVersion) return null;
    const v = (await version(tx, id, page.currentVersion))!;
    return { ...v, version: v.version };
  });
  if (!p) throw appError("pages.notFound", "Page not found: {id}", { id });
  if (fresh(p)) {
    requireBundle(p);
    return p as typeof p & { bundle: string; bundleMap: string };
  }
  // Stored even on failure: a broken page is not recompiled on every view.
  const { compiled } = await compileStored(p);
  await withTenant(ctx, (tx) =>
    p.version === null
      ? tx
          .update(pages)
          .set({ ...compiled, sourcesHash: sourcesHashOf(p) })
          .where(and(inWs(ctx, id), sourcesMatch(p)))
      : tx
          .update(pageVersions)
          .set({ ...compiled, sourcesHash: sourcesHashOf(p) })
          .where(
            and(
              eq(pageVersions.pageId, id),
              eq(pageVersions.version, p.version),
            ),
          ),
  );
  requireBundle(compiled);
  return { ...p, ...compiled } as typeof p & {
    bundle: string;
    bundleMap: string;
  };
}

// Precompiles the published versions whose stored output is missing or
// stale (other compiler key), so the first view after a deploy does not
// pay the compile. Owner connection (every tenant), one page at a time.
export async function backfillPageBundles(opts: { batch?: number } = {}) {
  const key = getCompilerKey();
  const stale = sql`${pageVersions.bundleKey} is distinct from ${key}`;
  let compiled = 0;
  // Each row gets the current key (bundle or stored failure), so it leaves
  // the selection: the loop ends when nothing is stale.
  for (;;) {
    const rows = await db
      .select({
        pageId: pageVersions.pageId,
        version: pageVersions.version,
        files: pageVersions.files,
        entry: pageVersions.entry,
        sourcesHash: pageVersions.sourcesHash,
      })
      .from(pageVersions)
      .innerJoin(
        pages,
        and(
          eq(pages.id, pageVersions.pageId),
          eq(pages.currentVersion, pageVersions.version),
        ),
      )
      .where(stale)
      .limit(opts.batch ?? 50);
    if (!rows.length) return { compiled };
    for (const r of rows) {
      const out = await compileStored(r);
      await db
        .update(pageVersions)
        .set({ ...out.compiled, sourcesHash: sourcesHashOf(r) })
        .where(
          and(
            eq(pageVersions.pageId, r.pageId),
            eq(pageVersions.version, r.version),
            stale,
          ),
        );
      compiled++;
    }
  }
}

// Metadata without sources or bundle (lists).
const meta = {
  id: pages.id,
  name: pages.name,
  icon: pages.icon,
  entry: pages.entry,
  hasDraft: pages.hasDraft,
  currentVersion: pages.currentVersion,
  createdAt: pages.createdAt,
  updatedAt: pages.updatedAt,
};

export const pagesService = {
  // Page id given by id or, failing that, by name (oldest first when names
  // repeat), like workflows. null: unknown.
  resolveId: async (ctx: TenantContext, ref: string) => {
    await requireScope(ctx, "read");
    return withTenant(ctx, async (tx) => {
      const p = await load(tx, ctx, ref);
      if (p) return p.id;
      const [byName] = await tx
        .select({ id: pages.id })
        .from(pages)
        .where(and(eq(pages.workspaceId, ctx.workspaceId), eq(pages.name, ref)))
        .orderBy(pages.createdAt)
        .limit(1);
      return byName?.id ?? null;
    });
  },
  // Server-side build of a package: {ok: true} or the compile errors
  // (file:line:col text).
  bundleStatus: async (p: { files: PageFiles; entry: string }) => {
    const r = await compilePackage(p.files, p.entry);
    return r.bundle
      ? { ok: true as const, errors: [] as string[] }
      : { ok: false as const, errors: r.errors.map(formatCompileError) };
  },
  list: async (ctx: TenantContext) => {
    await requireScope(ctx, "read");
    return withTenant(ctx, (tx) =>
      tx
        .select(meta)
        .from(pages)
        .where(eq(pages.workspaceId, ctx.workspaceId))
        .orderBy(pages.createdAt),
    );
  },
  // Published version (null if never published); `draft`: the draft (write scope).
  get: async (
    ctx: TenantContext,
    id: string,
    opts: { draft?: boolean } = {},
  ) => {
    await requireScope(ctx, opts.draft ? "write" : "read");
    return withTenant(ctx, async (tx) => {
      const p = await load(tx, ctx, id);
      if (!p) return null;
      const { files, entry, deps, permissions, ...rest } = strip(p);
      if (opts.draft)
        return {
          ...rest,
          version: null,
          files,
          entry,
          deps,
          permissions,
        };
      if (!p.currentVersion) return null;
      const v = (await version(tx, id, p.currentVersion))!;
      return {
        ...rest,
        version: v.version,
        sourcesHash: v.sourcesHash,
        files: v.files,
        entry: v.entry,
        deps: v.deps,
        permissions: v.permissions,
      };
    });
  },
  versions: async (ctx: TenantContext, id: string) => {
    await requireScope(ctx, "read");
    return withTenant(ctx, async (tx) => {
      if (!(await load(tx, ctx, id))) return [];
      return tx
        .select({
          version: pageVersions.version,
          entry: pageVersions.entry,
          createdAt: pageVersions.createdAt,
        })
        .from(pageVersions)
        .where(eq(pageVersions.pageId, id))
        .orderBy(pageVersions.version);
    });
  },
  create: async (ctx: TenantContext, input: PageInput) => {
    await requireScope(ctx, "write");
    const entry = input.entry ?? DEFAULT_ENTRY;
    checkFiles(input.files, entry);
    checkPermissions(input.permissions);
    const icon = input.icon ? parseIcon(input.icon) : undefined;
    const { compiled, errors } = await compileStored({
      files: input.files,
      entry,
    });
    if (input.publish) requireBundle(compiled);
    const row = await withTenant(ctx, async (tx) => {
      const [p] = await tx
        .insert(pages)
        .values({
          organizationId: ctx.organizationId,
          workspaceId: ctx.workspaceId,
          name: name.parse(input.name),
          ...(icon && { icon }),
          files: input.files,
          entry,
          sourcesHash: hashSources({ files: input.files, entry }),
          deps: input.deps ?? {},
          permissions: input.permissions ?? {},
          ...compiled,
        })
        .returning();
      await audit(tx, ctx, "page.create", res(p!.id), { name: input.name });
      return input.publish ? publishRow(tx, ctx, p!, compiled) : p!;
    });
    return { ...strip(row), compileErrors: errors };
  },
  // Name and icon apply immediately; files, entry, deps and permissions
  // modify the draft (`files` replaces the whole package).
  update: async (ctx: TenantContext, id: string, patch: Partial<PageInput>) => {
    await requireScope(ctx, "write");
    checkPermissions(patch.permissions);
    const icon = patch.icon ? parseIcon(patch.icon) : undefined;
    const draft =
      patch.files !== undefined ||
      patch.entry !== undefined ||
      patch.deps !== undefined ||
      patch.permissions !== undefined;
    let compileErrors: CompileError[] | undefined;
    if (draft) {
      const edited = await editDraft(
        ctx,
        id,
        (p) => ({
          files: patch.files ?? p.files,
          entry: patch.entry ?? p.entry,
          deps: patch.deps ?? p.deps,
          permissions: patch.permissions ?? p.permissions,
        }),
        { entry: patch.entry },
      );
      if (!edited) return null;
      compileErrors = edited.compileErrors;
      if (patch.publish && compileErrors.length)
        throw packageCompileError(compileErrors);
    }
    const row = await withTenant(ctx, async (tx) => {
      const p = await load(tx, ctx, id);
      if (!p) return null;
      if (!patch.name && !icon) return strip(p);
      const [row] = await tx
        .update(pages)
        .set({
          ...(patch.name && { name: name.parse(patch.name) }),
          ...(icon && { icon }),
          updatedAt: new Date(),
        })
        .where(inWs(ctx, id))
        .returning();
      await audit(tx, ctx, "page.update", res(id), { name: patch.name, icon });
      return strip(row!);
    });
    const out =
      row && patch.publish ? await pagesService.publish(ctx, id) : row;
    return out && (compileErrors ? { ...out, compileErrors } : out);
  },
  // Draft file patch, applied in order, all or nothing:
  // write, replace old -> new in a file, rename (the entry point
  // follows), delete (the entry point is refused: pages.entryMissing).
  patchFiles: (ctx: TenantContext, id: string, ops: FileOp[]) =>
    editDraft(
      ctx,
      id,
      (p) => {
        const files = { ...p.files };
        let entry = p.entry;
        for (const op of ops) {
          if (op.op === "write") files[checkPath(op.path)] = op.source;
          else if (op.op === "edit") {
            const src = fileOf({ ...p, files }, op.path);
            const at = src.indexOf(op.old);
            if (at < 0 || src.indexOf(op.old, at + 1) >= 0)
              throw appError(
                "pages.editNoMatch",
                "{path}: `old` must match exactly once",
                { path: op.path },
              );
            files[op.path] =
              src.slice(0, at) + op.new + src.slice(at + op.old.length);
          } else if (op.op === "rename") {
            const src = fileOf({ ...p, files }, op.from);
            delete files[op.from];
            files[checkPath(op.to)] = src;
            if (entry === op.from) entry = op.to;
          } else {
            fileOf({ ...p, files }, op.path);
            delete files[op.path];
          }
        }
        return { files, entry };
      },
      { ops: ops.map((o) => o.op) },
    ),
  publish: async (ctx: TenantContext, id: string) => {
    await requireScope(ctx, "write");
    const before = await withTenant(ctx, (tx) => load(tx, ctx, id));
    if (!before) return null;
    // A public page (#203) goes live for anonymous visitors on publish:
    // only an admin, who opened it, may change what it serves.
    if (before.hasDraft) {
      const [pub] = await withTenant(ctx, (tx) =>
        tx
          .select({ enabled: pages.publicEnabled })
          .from(pages)
          .where(eq(pages.id, id)),
      );
      if (pub?.enabled) await requireScope(ctx, "admin");
    }
    if (!before.hasDraft) return strip(before);
    let src = before;
    // Compiled outside the transaction: no row lock held while compiling.
    // Edited meanwhile (rare): compile the new sources and try again.
    for (let attempt = 0; ; attempt++) {
      const compiled = await ensureCompiled(src);
      requireBundle(compiled);
      const out = await withTenant(ctx, async (tx) => {
        const p = await load(tx, ctx, id);
        if (!p) return { row: null };
        if (!p.hasDraft) return { row: strip(p) };
        if (!sameSources(p, src)) return { changed: p };
        return { row: strip(await publishRow(tx, ctx, p, compiled)) };
      });
      if ("row" in out) return out.row;
      if (attempt >= 2)
        throw appError(
          "pages.publishConflict",
          "The draft keeps changing: publish again",
        );
      src = out.changed!;
    }
  },
  // Resets the draft to the published version (no effect if never published).
  discard: async (ctx: TenantContext, id: string) => {
    await requireScope(ctx, "write");
    return withTenant(ctx, async (tx) => {
      const p = await load(tx, ctx, id);
      if (!p || !p.currentVersion) return p && strip(p);
      const v = (await version(tx, id, p.currentVersion))!;
      const [row] = await tx
        .update(pages)
        .set({
          files: v.files,
          entry: v.entry,
          sourcesHash: sourcesHashOf(v),
          // Draft = published: the output is read from page_versions.
          ...NOT_COMPILED,
          deps: v.deps,
          permissions: v.permissions,
          hasDraft: false,
          updatedAt: new Date(),
        })
        .where(inWs(ctx, id))
        .returning();
      return strip(row!);
    });
  },
  remove: async (ctx: TenantContext, id: string) => {
    await requireScope(ctx, "write");
    return withTenant(ctx, async (tx) => {
      const [row] = await tx.delete(pages).where(inWs(ctx, id)).returning();
      if (row) await audit(tx, ctx, "page.delete", res(id));
      return row !== undefined;
    });
  },
  // Restore = new published version taking the files of `v`
  // (any draft is discarded).
  restore: async (ctx: TenantContext, id: string, v: number) => {
    await requireScope(ctx, "write");
    const found = await withTenant(ctx, async (tx) => {
      const p = await load(tx, ctx, id);
      if (!p) return null;
      const old = await version(tx, id, v);
      const cur =
        p.currentVersion && p.currentVersion !== v
          ? await version(tx, id, p.currentVersion)
          : null;
      return old && { old, reuse: [p, cur] };
    });
    if (!found) return null;
    const { old } = found;
    // Old versions keep sources only: reuse a fresh stored output of the same
    // sources (current version or draft), else compile here, before the
    // transaction (versions are immutable, so the output stays valid).
    const same = found.reuse.find(
      (c) => c && c.bundle && fresh(c) && sameSources(c, old),
    );
    const compiled = await ensureCompiled(same ?? old);
    requireBundle(compiled);
    return withTenant(ctx, async (tx) => {
      const p = await load(tx, ctx, id);
      if (!p) return null;
      const row = await publishRow(
        tx,
        ctx,
        {
          ...p,
          files: old.files,
          entry: old.entry,
          deps: old.deps,
          permissions: old.permissions,
        },
        compiled,
      );
      const [out] = await tx
        .update(pages)
        .set({
          files: old.files,
          entry: old.entry,
          sourcesHash: sourcesHashOf(old),
          deps: old.deps,
          permissions: old.permissions,
        })
        .where(inWs(ctx, id))
        .returning();
      await audit(tx, ctx, "page.restore", res(id), { version: v });
      return strip({ ...row, ...out! });
    });
  },
  // Compiled package for the /p/[slug] iframe (published, or draft): bundle,
  // sources (Tailwind CSS on the app side) and readable objects (live).
  bundle: async (
    ctx: TenantContext,
    id: string,
    opts: { draft?: boolean } = {},
  ) => {
    const p = await compiledPage(ctx, id, opts);
    const perms = permissionsSchema.parse(p.permissions ?? {});
    return {
      bundle: p.bundle,
      sources: Object.values(p.files),
      objects: perms.objects,
    };
  },
  // SDK call relayed from the iframe: permissions read from the page
  // package, never provided by the client.
  call: async (
    ctx: TenantContext,
    id: string,
    raw: unknown,
    opts: { draft?: boolean; user?: Record<string, unknown> | null } = {},
  ) => {
    const p = await pagesService.get(ctx, id, { draft: opts.draft });
    if (!p) throw appError("pages.notFound", "Page not found: {id}", { id });
    const perms = permissionsSchema.parse(p.permissions ?? {});
    return handleSdkCall(ctx, perms, raw, { user: opts.user, pageId: id });
  },
  // Runtime error reported by the iframe (deduplicated by fingerprint).
  reportError: async (
    ctx: TenantContext,
    id: string,
    input: PageErrorInput,
  ) => {
    const p = await pagesService.get(ctx, id, { draft: input.draft });
    if (!p) throw appError("pages.notFound", "Page not found: {id}", { id });
    const message = String(input.message).slice(0, 1_000);
    const stack = input.stack ? String(input.stack).slice(0, 4_000) : null;
    // Stored sourcemap (compiled once if missing); no location if the
    // package does not compile.
    const map =
      input.stack && FRAME.test(input.stack)
        ? await compiledPage(ctx, id, { draft: input.draft }).then(
            (c) => c.bundleMap,
            () => null,
          )
        : null;
    const location = map ? locate(map, input.stack) : null;
    const fingerprint = createHash("sha1")
      .update(`${message}\n${location ?? ""}`)
      .digest("hex");
    const version = input.draft ? 0 : p.version!;
    const now = new Date();
    return withTenant(ctx, async (tx) => {
      await tx
        .delete(pageErrors)
        .where(
          and(eq(pageErrors.pageId, id), lt(pageErrors.lastSeen, expiry())),
        );
      // Never replace a stack carrying the React component stack with a
      // poorer one (console.error report of the same error).
      const bump = {
        count: sql`${pageErrors.count} + 1`,
        lastSeen: now,
        stack: stack?.includes(COMPONENT_STACK)
          ? stack
          : sql`case when ${pageErrors.stack} like ${"%" + COMPONENT_STACK + "%"} then ${pageErrors.stack} else ${stack} end`,
      };
      const key = and(
        eq(pageErrors.pageId, id),
        eq(pageErrors.version, version),
        eq(pageErrors.fingerprint, fingerprint),
      );
      const [{ n }] = (await tx
        .select({ n: count() })
        .from(pageErrors)
        .where(eq(pageErrors.pageId, id))) as [{ n: number }];
      if (n >= MAX_PAGE_ERRORS) {
        const [row] = await tx
          .update(pageErrors)
          .set(bump)
          .where(key)
          .returning();
        return row ?? null;
      }
      const [row] = await tx
        .insert(pageErrors)
        .values({
          organizationId: ctx.organizationId,
          pageId: id,
          version,
          fingerprint,
          message,
          location,
          stack,
        })
        .onConflictDoUpdate({
          target: [
            pageErrors.pageId,
            pageErrors.version,
            pageErrors.fingerprint,
          ],
          set: bump,
        })
        .returning();
      return row!;
    });
  },
  // Recent errors (< 24 h) of the published version, or of the draft with `draft`.
  errors: async (
    ctx: TenantContext,
    id: string,
    opts: { draft?: boolean } = {},
  ) => {
    await requireScope(ctx, opts.draft ? "write" : "read");
    return withTenant(ctx, async (tx) => {
      const p = await load(tx, ctx, id);
      if (!p) throw appError("pages.notFound", "Page not found: {id}", { id });
      const version = opts.draft ? 0 : p.currentVersion;
      if (version === null) return [];
      return tx
        .select({
          message: pageErrors.message,
          location: pageErrors.location,
          stack: pageErrors.stack,
          count: pageErrors.count,
          version: pageErrors.version,
          firstSeen: pageErrors.firstSeen,
          lastSeen: pageErrors.lastSeen,
        })
        .from(pageErrors)
        .where(
          and(
            eq(pageErrors.pageId, id),
            eq(pageErrors.version, version),
            gt(pageErrors.lastSeen, expiry()),
          ),
        )
        .orderBy(desc(pageErrors.lastSeen))
        .limit(50);
    });
  },
};
