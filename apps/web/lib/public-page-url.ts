// Public page address (#203): the URL token is the whole credential, so the
// path holds nothing else (no page id, no workspace).
export const publicPagePath = (token: string) =>
  `/public/${encodeURIComponent(token)}`;
