// Turnstile (Cloudflare captcha) for public pages (#203): a public function
// that writes (permissions.records or permissions.events "write") only runs
// with a valid Turnstile token from the visitor. The token is checked server
// side with TURNSTILE_SECRET_KEY. Turnstile is optional: without the keys
// (self-hosting) the captcha is disabled and the per-IP and per-page rate
// limits protect alone. Tests swap the verifier with setCaptchaVerifier.
import { appError } from "../errors/app-error";

export type CaptchaVerifier = (token: string, ip?: string) => Promise<boolean>;

const SITEVERIFY = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
// Turnstile tokens are at most 2048 characters.
const MAX_TOKEN = 2048;

export const turnstileSecret = () =>
  process.env.TURNSTILE_SECRET_KEY || undefined;
// Public site key given to the page host to render the widget. Only when
// the secret is set too: a widget whose tokens are never checked is useless.
export const turnstileSiteKey = () =>
  (turnstileSecret() && process.env.TURNSTILE_SITE_KEY) || undefined;

// Default verifier: Cloudflare siteverify. null when no secret is configured.
const cloudflare =
  (secret: string): CaptchaVerifier =>
  async (token, ip) => {
    const body = new URLSearchParams({ secret, response: token });
    if (ip) body.set("remoteip", ip);
    try {
      const r = await fetch(SITEVERIFY, {
        method: "POST",
        body,
        signal: AbortSignal.timeout(5000),
      });
      if (!r.ok) return false;
      const j = (await r.json()) as { success?: unknown };
      return j.success === true;
    } catch {
      return false;
    }
  };

let override: CaptchaVerifier | null | undefined;
// Tests only: replaces the verifier (null = not configured); undefined resets.
export function setCaptchaVerifier(v: CaptchaVerifier | null | undefined) {
  override = v;
}
const verifier = (): CaptchaVerifier | null => {
  if (override !== undefined) return override;
  const secret = turnstileSecret();
  return secret ? cloudflare(secret) : null;
};

// Does this function write (records or events)?
export const writesData = (f: { permissions?: unknown }) => {
  const p = (f.permissions ?? {}) as { records?: string; events?: string };
  return p.records === "write" || p.events === "write";
};

// Public functions with side effects need a Turnstile token: writes, but
// also outbound HTTP (declared domains) and secrets (paid API credits,
// e-mail or chat sends) even when nothing is written.
export const needsCaptcha = (f: { permissions?: unknown }) => {
  const p = (f.permissions ?? {}) as { domains?: unknown[]; secrets?: unknown[] };
  return (
    writesData(f) || (p.domains?.length ?? 0) > 0 || (p.secrets?.length ?? 0) > 0
  );
};

export async function assertCaptcha(token: unknown, ip?: string) {
  const v = verifier();
  // Captcha disabled (no keys): rate limits only.
  if (!v) return;
  if (typeof token !== "string" || !token || token.length > MAX_TOKEN)
    throw appError("pages.captchaRequired", "Captcha verification required");
  if (!(await v(token, ip)))
    throw appError(
      "pages.captchaFailed",
      "Captcha verification failed, try again",
    );
}
