// Public mode of the iframe runtime (#203): on a public page the visitor's
// browser holds no rights, so the generic data SDK (queries, mutations,
// uploads, workflows, AI, user) is refused with a clear error and only
// `call("functionName", input)` reaches the server. `call` is relayed to the
// parent as the `fn` method ({ name, input }); the public page host adds the
// Turnstile token and forwards it to the public gateway.
// Outside public mode, `call` is refused: private pages use the data hooks.

// SDK members kept on a public page: no data access, local or UI only.
const PUBLIC_SAFE = new Set([
  "call",
  "useParam",
  "useNow",
  "now",
  "format",
  "toast",
  "openUrl",
]);

export const publicRefusal = (name: string) =>
  `${name} is not available on a public page: use call("functionName", input)`;
export const CALL_NEEDS_PUBLIC = "call() is only available on a public page";

// Wraps every SDK member so its availability is checked at call time (the
// mode is only known when the parent sends `init`, after the SDK is exposed).
export function guardSdk<T extends Record<string, unknown>>(
  sdk: T,
  isPublic: () => boolean,
): T {
  const out: Record<string, unknown> = {};
  for (const [name, member] of Object.entries(sdk)) {
    if (typeof member !== "function") {
      out[name] = member;
      continue;
    }
    const fn = member as (...a: unknown[]) => unknown;
    out[name] =
      name === "call"
        ? (...a: unknown[]) => {
            if (!isPublic())
              return Promise.reject(new Error(CALL_NEEDS_PUBLIC));
            return fn(...a);
          }
        : name === "useUser"
          ? (...a: unknown[]) => (isPublic() ? null : fn(...a))
          : PUBLIC_SAFE.has(name)
            ? fn
            : (...a: unknown[]) => {
                if (isPublic()) throw new Error(publicRefusal(name));
                return fn(...a);
              };
  }
  return out as T;
}

// Function names follow the server rule (kebab-case); input must be JSON.
const FN_NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/;
export function callArgs(name: unknown, input: unknown) {
  if (typeof name !== "string" || !FN_NAME.test(name))
    throw new Error(`call(): invalid function name ${JSON.stringify(name)}`);
  let json: string | undefined;
  try {
    // No input: an empty object, which an object schema accepts.
    json = JSON.stringify(input ?? {});
  } catch {
    json = undefined;
  }
  if (json === undefined)
    throw new Error("call(): input must be JSON serializable");
  return { name, input: JSON.parse(json) as unknown };
}
