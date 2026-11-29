import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { test } from "node:test";
import { compileComponent, compilePackage } from "./compile";
import { lucideImports, lucideShim, lucideTable } from "./lucide";

const barrel = createRequire(import.meta.url)
  .resolve("lucide-react")
  .replace(/cjs[\\/]lucide-react\.js$/, "esm/lucide-react.mjs");

test("lucideImports: named imports, aliases, types", () => {
  assert.deepEqual(
    lucideImports(
      `import { Film, ImageIcon, Upload as UploadIcon, type LucideProps } from "lucide-react";
       import type { LucideIcon } from 'lucide-react';
       export { Heart } from "lucide-react";`,
    ),
    ["Film", "ImageIcon", "Upload", "Heart"],
  );
  assert.deepEqual(lucideImports(`const a = 1;`), []);
});

test("lucideImports: forms that need the whole barrel", () => {
  assert.equal(lucideImports(`import * as L from "lucide-react";`), null);
  assert.equal(lucideImports(`import L, { X } from "lucide-react";`), null);
  assert.equal(lucideImports(`export * from "lucide-react";`), null);
  assert.equal(lucideImports(`const m = import("lucide-react");`), null);
});

test("lucideTable: aliases map to the barrel's icon file", () => {
  const t = lucideTable(barrel)!;
  assert.ok(t.names.size > 1000);
  for (const n of ["Image", "ImageIcon", "LucideImage"])
    assert.deepEqual(t.names.get(n), {
      file: "./icons/image.mjs",
      imported: "default",
    });
  assert.equal(t.names.get("Icon")?.file, "./Icon.mjs");
  assert.match(
    lucideShim(t, ["ImageIcon", "Nope"]),
    /^export \{\};\nexport \{ default as ImageIcon \} from "\.\/icons\/image\.mjs";$/,
  );
});

// Same icons as the barrel: the icon data of each import is in the bundle.
test("page package: per-file icons, aliases, fallback to the barrel", async () => {
  const files = {
    "index.tsx": `import { A } from "./a"; import * as L from "lucide-react";
export default () => <><A /><L.Mail /></>;`,
    "a.tsx": `import { ImageIcon, LucideHeart, Upload as Up, createLucideIcon, type LucideIcon } from "lucide-react";
const I: LucideIcon = ImageIcon;
const C = createLucideIcon("c", []);
export const A = () => <><I /><LucideHeart /><Up /><C /></>;`,
  };
  const r = await compilePackage(files);
  assert.deepEqual(r.errors, []);
  for (const d of ['"image"', '"heart"', '"upload"', '"mail"'])
    assert.ok(r.bundle!.includes(`name:${d}`), d);
});

test("unknown icon name is a compile error", async () => {
  const r = await compileComponent(
    `import { NotAnIcon } from "lucide-react"; export default () => <NotAnIcon />;`,
  );
  assert.match(r.errors[0]!.text, /NotAnIcon/);
});

test("unknown icon error names lucide-react, not the virtual shim", async () => {
  const r = await compilePackage({
    "index.tsx": `import { DefinitelyNotAnIcon } from "lucide-react";
export default () => <DefinitelyNotAnIcon />;`,
  });
  assert.equal(r.bundle, undefined);
  const e = r.errors[0]!;
  assert.match(e.text, /"lucide-react"/);
  assert.doesNotMatch(e.text + (e.file ?? ""), /lucide:/);
});

test("compilePackage caches identical packages", async () => {
  const files = {
    "index.tsx": `import { Users } from "lucide-react";
export default () => <Users data-cache-test="1" />;`,
  };
  const a = await compilePackage(files);
  const b = await compilePackage({ ...files });
  assert.ok(a.bundle);
  assert.equal(b, a);
  const c = await compilePackage({
    "index.tsx": files["index.tsx"].replace('"1"', '"2"'),
  });
  assert.notEqual(c, a);
  assert.match(c.bundle!, /data-cache-test/);
});

test("lucideImports: comments inside the braces", () => {
  assert.deepEqual(
    lucideImports(`import {\n  Users, // people\n  Heart,\n} from "lucide-react";`),
    ["Users", "Heart"],
  );
  assert.deepEqual(
    lucideImports(`import { Users /* x */, Heart } from "lucide-react";`),
    ["Users", "Heart"],
  );
  assert.equal(
    lucideImports(`import { "a-b" as X } from "lucide-react";`),
    null,
  );
});

test("page package: comments inside lucide-react braces compile", async () => {
  for (const imp of [
    'import {\n  Users, // people\n  Heart,\n} from "lucide-react";',
    'import { Users /* x */, Heart } from "lucide-react";',
  ]) {
    const r = await compilePackage({
      "index.tsx": `${imp}\nexport default () => <><Users/><Heart/></>;`,
    });
    assert.deepEqual(r.errors, []);
    assert.ok(r.bundle);
  }
});
