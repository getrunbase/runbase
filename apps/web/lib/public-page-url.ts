// Public page address (#203): the URL token is the whole credential, so the
// path holds nothing else (no page id, no workspace).
export const publicPagePath = (token: string) =>
  `/public/${encodeURIComponent(token)}`;

// Request header set by the middleware on /public/* (never trusted for
// access: it only turns third-party head scripts off).
export const PUBLIC_REQUEST_HEADER = "x-runbase-public";
