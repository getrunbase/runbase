import { PUBLIC_REQUEST_HEADER } from "@/lib/public-page-url";
import { NextResponse, type NextRequest } from "next/server";
import { bucketOf, guardPublicRoute } from "@/lib/request-limits";
import {
  ATTRIBUTION_COOKIE,
  ATTRIBUTION_MAX_AGE,
  attributionFromQuery,
} from "@getrunbase/core/auth/attribution";

// Public routes (auth, MCP): per-IP limit before any authentication,
// 429 + Retry-After; declared body too large: 413. Hooks and ingest are not
// in the matcher: their routes call guardPublicRoute themselves.
async function guardApi(req: NextRequest) {
  const bucket = bucketOf(req.nextUrl.pathname);
  // Auth: only writes (sign-in, sign-up, tokens) are
  // limited, not the session read done on every page.
  if (!bucket || (bucket === "auth" && req.method === "GET")) return null;
  return guardPublicRoute(req, bucket);
}

// Pages reachable without a session (sign-in wall).
const PUBLIC_PAGES = ["/login", "/signup", "/reset-password"];

// Better Auth session cookie (__Secure- prefix over HTTPS). Read by hand:
// importing better-auth here loads a second copy of its types (tsc conflict).
const hasSessionCookie = (req: NextRequest) =>
  req.cookies.has("better-auth.session_token") ||
  req.cookies.has("__Secure-better-auth.session_token");

// Sign-in wall: without a session cookie, 307 to /login before any render.
// ponytail: optimistic check (cookie present); pages re-check the
// session (getTenant), so an expired cookie also ends up on /login.
export async function middleware(req: NextRequest) {
  return withAttribution(req, await route(req));
}

// First touch: the first visit carrying UTM or click IDs sets the cookie,
// never overwritten (read at signup, see @getrunbase/core/auth/attribution).
function withAttribution(req: NextRequest, res: Response) {
  if (req.cookies.has(ATTRIBUTION_COOKIE) || !(res instanceof NextResponse))
    return res;
  const a = attributionFromQuery(req.nextUrl.searchParams);
  if (a)
    // Next URL-encodes the value itself: pass the raw JSON.
    res.cookies.set(ATTRIBUTION_COOKIE, JSON.stringify(a), {
      maxAge: ATTRIBUTION_MAX_AGE,
      sameSite: "lax",
      secure: req.nextUrl.protocol === "https:",
      path: "/",
    });
  return res;
}

// Public pages (#203): /public/<token> and their gateway are anonymous. The
// session cookie is removed from the request before any handler or layout
// runs, so nothing downstream can read it; only the locale cookie is kept.
const isPublicPath = (pathname: string) =>
  pathname.startsWith("/public/") || pathname.startsWith("/api/public/");

// Public page shell (/public/<token>, not its bundle): a closed, revoked or
// unknown page answers a real 404. The page itself also calls notFound(),
// but the root loading boundary starts streaming first, so its status
// would stay 200. Rewritten here, before any rendering, to a path that
// matches no route: Next renders the root not-found page with a 404 status.
export const CLOSED_PUBLIC_PAGE = "/public/closed/not-found";
const PUBLIC_PAGE = /^\/public\/([^/]+)\/?$/;
const PUBLIC_TOKEN = /^[A-Za-z0-9_-]{32,128}$/;
async function publicPageOpen(pathname: string) {
  const token = PUBLIC_PAGE.exec(pathname)?.[1];
  if (token === undefined) return true;
  if (!PUBLIC_TOKEN.test(token)) return false;
  // Loaded only here: the database client stays out of other requests.
  const { publicPagesService } = await import("@getrunbase/core/pages/public");
  return (await publicPagesService.info(token)) !== null;
}

async function anonymous(req: NextRequest) {
  const headers = new Headers(req.headers);
  const locale = req.cookies.get("NEXT_LOCALE")?.value;
  headers.delete("cookie");
  if (locale)
    headers.set("cookie", `NEXT_LOCALE=${encodeURIComponent(locale)}`);
  // Read by the root layout: no third-party head scripts (analytics) on a
  // public page, whose URL holds the access token.
  headers.set(PUBLIC_REQUEST_HEADER, "1");
  const res = (await publicPageOpen(req.nextUrl.pathname))
    ? NextResponse.next({ request: { headers } })
    : NextResponse.rewrite(new URL(CLOSED_PUBLIC_PAGE, req.url), {
        request: { headers },
      });
  // Not framable by other sites (clickjacking of a public form).
  res.headers.set("X-Frame-Options", "DENY");
  res.headers.set("Content-Security-Policy", publicCsp(req.nextUrl.pathname));
  return res;
}

// CSP of public pages: scripts only from the app itself and from Cloudflare
// Turnstile (the captcha widget, loaded by the host frame when configured).
// Next inline bootstrap scripts need 'unsafe-inline'; dev also needs eval.
// The gateway (/api/public) returns JSON only: framing rule alone.
export function publicCsp(pathname: string) {
  if (pathname.startsWith("/api/")) return "frame-ancestors 'none'";
  const dev = process.env.NODE_ENV === "development" ? " 'unsafe-eval'" : "";
  return [
    "frame-ancestors 'none'",
    `script-src 'self' 'unsafe-inline'${dev} https://challenges.cloudflare.com`,
  ].join("; ");
}

async function route(req: NextRequest): Promise<Response> {
  const { pathname, search } = req.nextUrl;
  if (isPublicPath(pathname)) return anonymous(req);
  if (pathname.startsWith("/api/"))
    return (await guardApi(req)) ?? NextResponse.next();
  if (
    PUBLIC_PAGES.some((p) => pathname === p || pathname.startsWith(`${p}/`)) ||
    hasSessionCookie(req) ||
    // ponytail: optimistic check (header present) for page.screenshot;
    // /p/[slug] re-verifies the token (getTenant({ shot: true })).
    (pathname.startsWith("/p/") && req.headers.has("x-screenshot-token"))
  )
    return NextResponse.next();
  const url = new URL("/login", req.url);
  if (pathname !== "/") url.searchParams.set("next", pathname + search);
  return NextResponse.redirect(url, 307);
}

// Node runtime (Redis via ioredis). Pages: everything except assets,
// iframe runtime (/c) and static files. /api/hooks and /api/ingest are left
// out on purpose: Next 15 tees the body of every request the Node middleware
// sees and can hand the route a disturbed body ("Response body object should
// not be disturbed or locked", 500 on GitHub webhooks). Their routes enforce
// the 413 and per-IP 429 checks themselves (guardPublicRoute).
export const config = {
  runtime: "nodejs",
  matcher: [
    "/api/auth/:path*",
    "/api/mcp",
    "/api/mcp/:path*",
    "/api/public/:path*",
    "/((?!api/|_next/|c/|\\.well-known/|favicon\\.ico|robots\\.txt|opengraph-image|.*\\.[a-z0-9]+$).*)",
  ],
};
