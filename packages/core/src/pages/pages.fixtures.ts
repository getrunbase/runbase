// Test-only: synthetic page packages for compile benchmarks and tests (never imported by runtime code).
const UI = [
  "button",
  "card",
  "badge",
  "input",
  "label",
  "textarea",
  "switch",
  "skeleton",
  "alert",
  "select",
  "dialog",
  "sheet",
  "tabs",
  "table",
  "tooltip",
  "popover",
  "checkbox",
  "separator",
  "avatar",
  "progress",
];
const ICONS = [
  "CalendarX",
  "Film",
  "ImageIcon",
  "MessageCircle",
  "Repeat2",
  "Heart",
  "ChartNoAxesColumn",
  "Upload",
  "Check",
  "X",
  "Plus",
  "Minus",
  "Search",
  "Settings",
  "User",
  "Users",
  "Mail",
  "Phone",
  "Star",
  "Trash2",
  "Pencil",
  "Eye",
  "EyeOff",
  "ArrowRight",
  "ArrowLeft",
  "ChevronDown",
  "ChevronUp",
  "Filter",
  "Download",
  "RefreshCw",
];

export const smallPackage = () => ({
  "index.tsx": "export default function Page() { return <p>hello</p>; }",
});

export function bigPackage(n = 30): Record<string, string> {
  const files: Record<string, string> = {};
  const names: string[] = [];
  for (let i = 0; i < n - 1; i++) {
    const ui = UI[i % UI.length]!;
    const icons = [
      ICONS[i % ICONS.length]!,
      ICONS[(i * 7 + 3) % ICONS.length]!,
    ];
    names.push(`Part${i}`);
    files[`components/part${i}.tsx`] = [
      `import { useState } from "react";`,
      `import * as UI${i} from "@ui/${ui}";`,
      `import { ${[...new Set(icons)].join(", ")} } from "lucide-react";`,
      `export function Part${i}() {`,
      `  const [n, setN] = useState(${i});`,
      `  const used = Object.keys(UI${i}).length;`,
      ...Array.from(
        { length: 40 },
        (_, k) => `  const v${k} = (n * ${k + 1}) % 97 + used;`,
      ),
      `  return <section onClick={() => setN(n + 1)}>${[...new Set(icons)].map((x) => `<${x} />`).join("")}{v0 + v39}</section>;`,
      `}`,
    ].join("\n");
  }
  files["index.tsx"] = [
    ...names.map((x, i) => `import { ${x} } from "./components/part${i}";`),
    `import { KpiCard, ChartCard, DataTable } from "@getrunbase/kit";`,
    `export default function Page() {`,
    `  return <main><KpiCard object="o" op="count" title="t" /><ChartCard object="o" op="count" groupBy="g" kind="bar" title="c" /><DataTable object="o" />${names.map((x) => `<${x} />`).join("")}</main>;`,
    `}`,
  ].join("\n");
  return files;
}
