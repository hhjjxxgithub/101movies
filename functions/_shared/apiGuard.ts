const LOCAL_DEV_ORIGIN_RE = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i;
const PRIMARY_ORIGINS = new Set([
  "https://101movies.cc",
  "https://www.101movies.cc",
  "https://101movies.pages.dev",
]);
const PRIMARY_PREVIEW_ORIGIN_RE =
  /^https:\/\/[a-z0-9-]+\.101movies\.pages\.dev$/i;

export function isLocalDevHost(url: URL): boolean {
  const host = url.hostname.toLowerCase();
  return host === "localhost" || host === "127.0.0.1";
}

function isBackupOrPreviewHost(url: URL): boolean {
  return !isLocalDevHost(url) && !PRIMARY_ORIGINS.has(url.origin);
}

function isPrimaryOrigin(candidate: string): boolean {
  return (
    PRIMARY_ORIGINS.has(candidate) || PRIMARY_PREVIEW_ORIGIN_RE.test(candidate)
  );
}

export function isAllowedOrigin(candidate: string, url: URL): boolean {
  if (!candidate || candidate === "null") return false;
  if (candidate === url.origin) return true;
  if (isLocalDevHost(url) && LOCAL_DEV_ORIGIN_RE.test(candidate)) return true;
  if (isBackupOrPreviewHost(url) && isPrimaryOrigin(candidate)) return true;
  return false;
}

export function isOgApiPath(pathname: string): boolean {
  return pathname === "/api/og" || pathname.startsWith("/api/og/");
}

export function isVodProxyApiPath(pathname: string): boolean {
  return pathname === "/api/vod/proxy" || pathname.startsWith("/api/vod/proxy/");
}

export function appendVaryOrigin(headers: Headers): void {
  const existing = headers.get("Vary");
  if (!existing) {
    headers.set("Vary", "Origin");
    return;
  }
  const tokens = existing
    .split(",")
    .map((part) => part.trim().toLowerCase())
    .filter(Boolean);
  if (!tokens.includes("origin")) {
    headers.set("Vary", `${existing}, Origin`);
  }
}

export function applyApiCorsHeaders(
  headers: Headers,
  isOg: boolean,
  allowedCorsOrigin: string
): void {
  if (isOg) {
    headers.set("Access-Control-Allow-Origin", "*");
    return;
  }
  headers.set("Access-Control-Allow-Origin", allowedCorsOrigin);
  appendVaryOrigin(headers);
}

export interface SameOriginGuardResult {
  allowed: boolean;
  corsOrigin: string;
}

export function evaluateSameOriginGuard(
  request: Request,
  url: URL,
  requireSignal: boolean
): SameOriginGuardResult {
  const rawOrigin = request.headers.get("Origin");
  const rawReferer = request.headers.get("Referer");
  const rawFetchSite = request.headers.get("Sec-Fetch-Site");

  let corsOrigin = url.origin;
  let hasValidOrigin = false;
  let hasValidReferer = false;
  let hasValidFetchSite = false;

  if (rawOrigin !== null) {
    const origin = rawOrigin.trim();
    if (!isAllowedOrigin(origin, url)) {
      return { allowed: false, corsOrigin: url.origin };
    }
    hasValidOrigin = true;
    corsOrigin = origin;
  }

  if (rawReferer !== null) {
    const referer = rawReferer.trim();
    if (!referer) {
      return { allowed: false, corsOrigin: url.origin };
    }
    let refOrigin = "";
    try {
      refOrigin = new URL(referer).origin;
    } catch {
      return { allowed: false, corsOrigin: url.origin };
    }
    if (!isAllowedOrigin(refOrigin, url)) {
      return { allowed: false, corsOrigin: url.origin };
    }
    hasValidReferer = true;
    if (!hasValidOrigin && refOrigin !== url.origin) {
      corsOrigin = refOrigin;
    }
  }

  if (rawFetchSite !== null) {
    const fetchSite = rawFetchSite.trim().toLowerCase();
    const allowLocalSameSite =
      isLocalDevHost(url) &&
      fetchSite === "same-site" &&
      (hasValidOrigin || hasValidReferer);
    const allowBackupCrossOrigin =
      isBackupOrPreviewHost(url) &&
      (fetchSite === "cross-site" || fetchSite === "same-site") &&
      (hasValidOrigin || hasValidReferer);
    if (
      fetchSite !== "same-origin" &&
      !allowLocalSameSite &&
      !allowBackupCrossOrigin
    ) {
      return { allowed: false, corsOrigin: url.origin };
    }
    hasValidFetchSite = true;
  }

  if (
    requireSignal &&
    !hasValidOrigin &&
    !hasValidReferer &&
    !hasValidFetchSite
  ) {
    return { allowed: false, corsOrigin: url.origin };
  }

  return { allowed: true, corsOrigin };
}

export function buildForbiddenResponse(url: URL): Response {
  const headers = new Headers({
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Access-Control-Allow-Origin": url.origin,
    Vary: "Origin",
  });
  return new Response(JSON.stringify({ error: "Forbidden" }), {
    status: 403,
    headers,
  });
}
