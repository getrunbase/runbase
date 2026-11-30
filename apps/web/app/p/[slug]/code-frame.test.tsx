// /p/[slug] rendering: the block mounts the runtime sandbox iframe
// then, on the iframe `ready`, sends it the compiled bundle; a
// message from another origin is ignored.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { NextIntlClientProvider } from "next-intl";
import { CodeFrame } from "./code-frame";
import { PAGE_HOST } from "./host";

const win = new Window({ url: "http://localhost:7100/p/demo" });
Object.assign(globalThis, {
  window: win,
  document: win.document,
  location: win.location,
  history: win.history,
  MutationObserver: win.MutationObserver,
  HTMLElement: win.HTMLElement,
  Node: win.Node,
  IS_REACT_ACT_ENVIRONMENT: true,
});

test("CodeFrame: sandbox iframe mounted with the compiled bundle", async () => {
  const el = document.createElement("div");
  document.body.appendChild(el);
  const root = createRoot(el);
  await act(async () => {
    root.render(
      <NextIntlClientProvider locale="en" messages={{}} onError={() => {}}>
        <CodeFrame
          id="demo"
          props={{}}
          host={{
            bundle: async () => ({ bundle: "COMPILED_BUNDLE", css: "" }),
            call: async () => null,
          }}
        />
      </NextIntlClientProvider>,
    );
  });

  const iframe = el.querySelector("iframe")!;
  assert.ok(iframe, "iframe montée");
  assert.equal(iframe.getAttribute("src"), "/c/runtime");
  assert.equal(iframe.getAttribute("sandbox"), "allow-scripts allow-forms");

  const sent: Record<string, unknown>[] = [];
  // happy-dom does not load iframes: fake window that captures the
  // messages sent by the parent.
  const cw = { postMessage: (m: Record<string, unknown>) => sent.push(m) };
  Object.defineProperty(iframe, "contentWindow", { value: cw });
  const ready = (origin: string) =>
    act(async () => {
      window.dispatchEvent(
        new win.MessageEvent("message", {
          data: { type: "ready" },
          origin,
          source: cw as never,
        }) as unknown as Event,
      );
    });

  await ready("https://evil.example");
  assert.equal(sent.length, 0, "origine inattendue ignorée");
  await ready("null");
  const init = sent.find((m) => m.type === "init");
  assert.equal(init?.bundle, "COMPILED_BUNDLE");

  await act(async () => root.unmount());
});

// Full page: the host adds no padding and the frame fills the space
// left under the bar, so a page that fits never scrolls.
test("CodeFrame: full page fills its padding-free host", async () => {
  assert.doesNotMatch(PAGE_HOST, /(^|\s)(p|px|py|pt|pb|pl|pr)-/);
  assert.match(PAGE_HOST, /flex-1/);
  const el = document.createElement("div");
  el.className = PAGE_HOST;
  document.body.appendChild(el);
  const root = createRoot(el);
  await act(async () => {
    root.render(
      <NextIntlClientProvider locale="en" messages={{}} onError={() => {}}>
        <CodeFrame
          id="full"
          props={{}}
          host={{
            screen: true,
            bundle: async () => ({ bundle: "B", css: "" }),
            call: async () => null,
          }}
        />
      </NextIntlClientProvider>,
    );
  });
  const iframe = el.querySelector("iframe")!;
  assert.equal(iframe.style.height, "", "no fixed screen height");
  assert.match(iframe.className, /flex-1/);
  assert.match(iframe.parentElement!.className, /flex-1/);
  await act(async () => root.unmount());
});

test("CodeFrame: sends hello on mount so a missed ready is repeated", async () => {
  const el = document.createElement("div");
  document.body.appendChild(el);
  const sent: Record<string, unknown>[] = [];
  const cw = { postMessage: (m: Record<string, unknown>) => sent.push(m) };
  // contentWindow present before the effect runs: the runtime already
  // posted its one-shot `ready`, nobody listened.
  const desc = Object.getOwnPropertyDescriptor(
    win.HTMLIFrameElement.prototype,
    "contentWindow",
  );
  Object.defineProperty(win.HTMLIFrameElement.prototype, "contentWindow", {
    configurable: true,
    get: () => cw,
  });
  const root = createRoot(el);
  try {
    await act(async () => {
      root.render(
        <NextIntlClientProvider locale="en" messages={{}} onError={() => {}}>
          <CodeFrame
            id="demo2"
            props={{}}
            host={{
              bundle: async () => ({ bundle: "B2", css: "" }),
              call: async () => null,
            }}
          />
        </NextIntlClientProvider>,
      );
    });
    assert.ok(
      sent.some((m) => m.type === "hello"),
      "hello sent on mount",
    );
    // Runtime answers hello with ready.
    await act(async () => {
      window.dispatchEvent(
        new win.MessageEvent("message", {
          data: { type: "ready" },
          origin: "null",
          source: cw as never,
        }) as unknown as Event,
      );
    });
    assert.equal(sent.find((m) => m.type === "init")?.bundle, "B2");
  } finally {
    if (desc)
      Object.defineProperty(
        win.HTMLIFrameElement.prototype,
        "contentWindow",
        desc,
      );
    await act(async () => root.unmount());
  }
});

test("CodeFrame: a bundle load failure shows the error, no endless spinner", async () => {
  const el = document.createElement("div");
  document.body.appendChild(el);
  const root = createRoot(el);
  await act(async () => {
    root.render(
      <NextIntlClientProvider locale="en" messages={{}} onError={() => {}}>
        <CodeFrame
          id="broken"
          props={{}}
          host={{
            bundle: async () => {
              throw new Error("Could not load the page code (HTTP 200)");
            },
            call: async () => null,
          }}
        />
      </NextIntlClientProvider>,
    );
  });
  const box = el.querySelector("[data-code-block]")!;
  assert.equal(box.getAttribute("data-code-state"), "error");
  assert.match(box.getAttribute("data-code-error") ?? "", /HTTP 200/);
  await act(async () => root.unmount());
});

// Screenshot: the page frame runs without `screen` so it grows to its
// content (`resize`), otherwise the capture stops at the default iframe
// height (150 px).
test("CodeFrame: auto height follows the runtime resize", async () => {
  const el = document.createElement("div");
  document.body.appendChild(el);
  const root = createRoot(el);
  await act(async () => {
    root.render(
      <NextIntlClientProvider locale="en" messages={{}} onError={() => {}}>
        <CodeFrame
          id="shot"
          props={{}}
          host={{
            bundle: async () => ({ bundle: "B", css: "" }),
            call: async () => null,
          }}
        />
      </NextIntlClientProvider>,
    );
  });
  const iframe = el.querySelector("iframe")!;
  const cw = { postMessage: () => {} };
  Object.defineProperty(iframe, "contentWindow", { value: cw });
  await act(async () => {
    window.dispatchEvent(
      new win.MessageEvent("message", {
        data: { type: "resize", height: 2345 },
        origin: "null",
        source: cw as never,
      }) as unknown as Event,
    );
  });
  assert.equal(iframe.style.height, "2345px");
  await act(async () => root.unmount());
});
