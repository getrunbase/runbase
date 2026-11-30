// Entry point of a connector bundled for the functions sandbox: the
// default function receives `{ __runbase: "manifest" }` (list of nodes) or
// `{ __runbase: "run", node, input }` (runs a node) or
// `{ __runbase: "options", node, field, input }` (options loader of an input) or
// `{ __runbase: "schema", node, field, input }` (schema loader of an input).
import {
  nodesOf,
  oauthFetch,
  OAUTH_TOKEN_SECRET,
  API_KEY_SECRET,
  type NodeManifest,
  type NodeJsonSchema,
  type NodeOption,
} from "./index.ts";

export type RuntimeRequest =
  | { __runbase: "manifest" }
  | { __runbase: "run"; node: string; input: unknown }
  | { __runbase: "options"; node: string; field: string; input: unknown }
  | { __runbase: "schema"; node: string; field: string; input: unknown };

export type RuntimeResult =
  | NodeManifest[]
  | { branch: string; output: unknown }
  | NodeOption[]
  | NodeJsonSchema;

export function connectorRuntime(mod: unknown) {
  const nodes = nodesOf(mod);
  return async (
    req: RuntimeRequest,
    ctx: { secrets?: Record<string, string>; test?: boolean } = {},
  ): Promise<RuntimeResult> => {
    if (req.__runbase === "manifest") return nodes.map((n) => n.manifest());
    const node = nodes.find((n) => n.id === req.node);
    if (!node) throw new Error(`unknown node "${req.node}"`);
    const {
      [OAUTH_TOKEN_SECRET]: token,
      [API_KEY_SECRET]: apiKey,
      ...secrets
    } = ctx.secrets ?? {};
    const base = globalThis.fetch.bind(globalThis);
    const nctx = {
      secrets,
      fetch:
        token && node.auth?.oauth
          ? oauthFetch(base, token, node.auth.domains ?? [])
          : base,
      apiKey: apiKey ?? "",
      test: ctx.test === true,
    };
    if (req.__runbase === "options")
      return node.loadOptions(req.field, req.input, nctx);
    if (req.__runbase === "schema")
      return node.loadSchema(req.field, req.input, nctx);
    return node.execute(req.input, nctx);
  };
}
