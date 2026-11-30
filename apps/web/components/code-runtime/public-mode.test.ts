import { test } from "node:test";
import assert from "node:assert/strict";
import {
  CALL_NEEDS_PUBLIC,
  callArgs,
  guardSdk,
  publicRefusal,
} from "./public-mode";

const base = () => ({
  call: async (n: unknown, i: unknown) => ({ n, i }),
  useQuery: () => "rows",
  useMutation: () => "mut",
  useRun: () => "run",
  useAI: () => "ai",
  useUpload: () => "up",
  startWorkflow: () => "wf",
  useUser: () => ({ id: "u1" }),
  useParam: () => "param",
  toast: () => "toast",
  label: "kept",
});

test("public mode: data hooks throw a clear error, call works", async () => {
  const sdk = guardSdk(base(), () => true);
  for (const k of [
    "useQuery",
    "useMutation",
    "useRun",
    "useAI",
    "useUpload",
    "startWorkflow",
  ] as const)
    assert.throws(() => sdk[k](), { message: publicRefusal(k) });
  assert.equal(sdk.useUser(), null);
  assert.equal(sdk.useParam(), "param");
  assert.equal(sdk.toast(), "toast");
  assert.equal(sdk.label, "kept");
  assert.deepEqual(await sdk.call("double", { n: 1 }), {
    n: "double",
    i: { n: 1 },
  });
});

test("private mode: hooks work, call is refused", async () => {
  const sdk = guardSdk(base(), () => false);
  assert.equal(sdk.useQuery(), "rows");
  assert.deepEqual(sdk.useUser(), { id: "u1" });
  await assert.rejects(sdk.call("double", {}), { message: CALL_NEEDS_PUBLIC });
});

test("mode is read at call time (known only after init)", () => {
  let pub = false;
  const sdk = guardSdk(base(), () => pub);
  assert.equal(sdk.useQuery(), "rows");
  pub = true;
  assert.throws(() => sdk.useQuery());
});

test("callArgs validates the name and serializes the input", () => {
  assert.deepEqual(callArgs("send-lead", { a: 1, d: undefined }), {
    name: "send-lead",
    input: { a: 1 },
  });
  assert.deepEqual(callArgs("f", undefined), { name: "f", input: null });
  for (const bad of ["", "../x", "Upper", 3, null])
    assert.throws(() => callArgs(bad, {}), /invalid function name/);
  const loop: Record<string, unknown> = {};
  loop.self = loop;
  assert.throws(() => callArgs("f", loop), /JSON serializable/);
  assert.throws(() => callArgs("f", 1n), /JSON serializable/);
});
