// Turnstile on public pages (#203), host side. The host does not know which
// public functions need a captcha: it calls without a token first, and only
// when the gateway answers `pages.captchaRequired` or `pages.captchaFailed`
// does it ask the widget for a fresh token and retry once. The server checks
// the captcha before running anything, so the first refused call has no
// side effect. Without a site key (captcha disabled) no retry happens.

const CAPTCHA_CODES = new Set(["pages.captchaRequired", "pages.captchaFailed"]);

export type GatewayReply = { ok: boolean; body: unknown };

const errorCode = (body: unknown) => {
  const e = (body as { error?: { code?: unknown } } | null)?.error;
  return typeof e?.code === "string" ? e.code : undefined;
};

export const needsCaptchaRetry = (r: GatewayReply) => {
  const c = errorCode(r.body);
  return !r.ok && !!c && CAPTCHA_CODES.has(c);
};

// send(captcha?) posts to /api/public/call; getToken() returns a fresh,
// single-use Turnstile token (or throws when the challenge fails).
export async function callWithCaptcha(
  send: (captcha?: string) => Promise<GatewayReply>,
  getToken: (() => Promise<string>) | null,
): Promise<GatewayReply> {
  const first = await send();
  if (!getToken || !needsCaptchaRetry(first)) return first;
  return send(await getToken());
}

type TurnstileApi = {
  render: (el: HTMLElement, opts: Record<string, unknown>) => string;
  reset: (id: string) => void;
  remove: (id: string) => void;
};

export const TURNSTILE_SCRIPT =
  "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";

let loading: Promise<TurnstileApi> | null = null;
function loadTurnstile(): Promise<TurnstileApi> {
  const w = window as unknown as { turnstile?: TurnstileApi };
  if (w.turnstile) return Promise.resolve(w.turnstile);
  loading ??= new Promise<TurnstileApi>((resolve, reject) => {
    const s = document.createElement("script");
    s.src = TURNSTILE_SCRIPT;
    s.async = true;
    s.onload = () =>
      w.turnstile ? resolve(w.turnstile) : reject(new Error("turnstile"));
    s.onerror = () => {
      loading = null;
      s.remove();
      reject(new Error("turnstile"));
    };
    document.head.appendChild(s);
  });
  return loading;
}

// Token source bound to a container in the host frame (never inside the
// sandboxed page iframe). Each call renders a fresh challenge: tokens are
// single-use and expire after 300 s, so none is cached between calls.
export function turnstileTokens(
  siteKey: string,
  container: () => HTMLElement | null,
  language?: string,
): () => Promise<string> {
  let chain: Promise<unknown> = Promise.resolve();
  const once = async () => {
    const api = await loadTurnstile();
    const el = container();
    if (!el) throw new Error("turnstile");
    return new Promise<string>((resolve, reject) => {
      let id = "";
      const done = (fn: () => void) => {
        fn();
        // Removed after use: the next call gets a new widget and token.
        queueMicrotask(() => id && api.remove(id));
      };
      id = api.render(el, {
        sitekey: siteKey,
        // Invisible unless Cloudflare needs the visitor to interact.
        appearance: "interaction-only",
        ...(language && { language }),
        callback: (t: string) => done(() => resolve(t)),
        "error-callback": () => done(() => reject(new Error("turnstile"))),
        "expired-callback": () => api.reset(id),
        "timeout-callback": () => done(() => reject(new Error("turnstile"))),
      });
    });
  };
  // One challenge at a time: concurrent calls wait their turn.
  return () => {
    const next = chain.then(once, once);
    chain = next.catch(() => undefined);
    return next;
  };
}
