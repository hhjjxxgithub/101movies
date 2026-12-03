import {
  applyApiCorsHeaders,
  buildForbiddenResponse,
  evaluateSameOriginGuard,
  isLocalDevHost,
  isOgApiPath,
  isVodProxyApiPath,
} from "../_shared/apiGuard";
import { configureVodSitesFromEnv } from "../_shared/tvboxService";

const EDGE_CACHE_VERSION = "v7";
const REVALIDATION_LOCK_TTL_MS = 20_000;
const inflightRevalidations = new Map<string, number>();

function normalizeCacheKeyUrl(url: URL): string {
  const normalized = new URL(url.origin + url.pathname);
  normalized.searchParams.set("__ecv", EDGE_CACHE_VERSION);
  const sortedParams = Array.from(url.searchParams.entries()).sort((a, b) =>
    a[0] === b[0]
      ? a[1] < b[1]
        ? -1
        : a[1] > b[1]
        ? 1
        : 0
      : a[0] < b[0]
      ? -1
      : 1
  );
  for (const [k, v] of sortedParams) {
    normalized.searchParams.append(k, v);
  }
  return normalized.toString();
}

function parseCacheControlTtl(cc: string): {
  freshSec: number;
  swrSec: number;
} {
  const sMaxMatch = cc.match(/(?:^|,)\s*s-maxage=(\d+)/i);
  const maxMatch = cc.match(/(?:^|,)\s*max-age=(\d+)/i);
  const swrMatch = cc.match(/(?:^|,)\s*stale-while-revalidate=(\d+)/i);
  const freshSec = sMaxMatch
    ? Number(sMaxMatch[1])
    : maxMatch
    ? Number(maxMatch[1])
    : 0;
  const swrSec = swrMatch ? Number(swrMatch[1]) : 0;
  return {
    freshSec: Number.isFinite(freshSec) ? freshSec : 0,
    swrSec: Number.isFinite(swrSec) ? swrSec : 0,
  };
}

function applyDefaultCacheControl(headers: Headers, pathname: string): void {
  if (headers.get("Cache-Control")) return;
  if (pathname.includes("/tmdb/")) {
    headers.set(
      "Cache-Control",
      "public, max-age=1800, s-maxage=3600, stale-while-revalidate=86400"
    );
  } else if (pathname.includes("/vod/resolve")) {
    headers.set(
      "Cache-Control",
      "public, max-age=1800, s-maxage=3600, stale-while-revalidate=43200"
    );
  } else if (pathname.includes("/danmu")) {
    headers.set(
      "Cache-Control",
      "public, max-age=3600, s-maxage=21600, stale-while-revalidate=86400"
    );
  }
}

function buildEdgeCacheResponse(
  baseResponse: Response,
  outgoingHeaders: Headers
): Response | null {
  const clientCc = outgoingHeaders.get("Cache-Control") || "";
  const lowerCc = clientCc.toLowerCase();
  if (lowerCc.includes("no-store") || lowerCc.includes("private")) {
    return null;
  }

  const { freshSec, swrSec } = parseCacheControlTtl(clientCc);
  const storeHeaders = new Headers(outgoingHeaders);
  storeHeaders.delete("X-Cache-Status");
  storeHeaders.delete("Access-Control-Allow-Origin");
  storeHeaders.delete("Vary");

  // Store extended SWR entries cleanly so stale reads trigger async waitUntil revalidation
  // instead of a synchronous cold miss on Cloudflare's Cache API (which lacks native SWR).
  if (freshSec >= 300 && swrSec > 0) {
    storeHeaders.set("Cache-Control", `public, max-age=${freshSec + swrSec}`);
    storeHeaders.set("X-Cached-At", String(Date.now()));
    storeHeaders.set("X-Fresh-Ttl", String(freshSec));
    storeHeaders.set("X-Client-Cache-Control", clientCc);
  }

  return new Response(baseResponse.body, {
    status: baseResponse.status,
    statusText: baseResponse.statusText,
    headers: storeHeaders,
  });
}

export const onRequest: PagesFunction = async (context) => {
  const url = new URL(context.request.url);
  const isOg = isOgApiPath(url.pathname);
  const isVodProxy = isVodProxyApiPath(url.pathname);

  let allowedCorsOrigin = url.origin;
  if (!isOg) {
    const requireSignal = isVodProxy || !isLocalDevHost(url);
    const guard = evaluateSameOriginGuard(context.request, url, requireSignal);
    if (!guard.allowed) {
      return buildForbiddenResponse(url);
    }
    allowedCorsOrigin = guard.corsOrigin;
  }

  configureVodSitesFromEnv(context.env as Record<string, any>);

  if (context.request.method === "OPTIONS") {
    const optHeaders = new Headers({
      "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization, Range",
      "Access-Control-Max-Age": "86400",
    });
    applyApiCorsHeaders(optHeaders, isOg, allowedCorsOrigin);
    return new Response(null, {
      status: 204,
      headers: optHeaders,
    });
  }

  const isGet = context.request.method === "GET";
  const isCacheableApiGet =
    isGet &&
    !isVodProxy &&
    !isOg &&
    !url.pathname.includes("/sync/");

  const cache = typeof caches !== "undefined" ? (caches as any).default : null;
  const cacheUrl = isCacheableApiGet ? normalizeCacheKeyUrl(url) : "";
  const cacheKey = isCacheableApiGet
    ? new Request(cacheUrl, { method: "GET" })
    : null;

  if (cache && cacheKey) {
    try {
      const cached: Response | undefined = await cache.match(cacheKey);
      if (cached) {
        const cachedAt = Number(cached.headers.get("X-Cached-At") || 0);
        const freshTtl = Number(cached.headers.get("X-Fresh-Ttl") || 0);
        const clientCc = cached.headers.get("X-Client-Cache-Control");
        const isStale =
          freshTtl > 0 &&
          cachedAt > 0 &&
          (Date.now() - cachedAt) / 1000 > freshTtl;

        const outHeaders = new Headers(cached.headers);
        if (clientCc) {
          outHeaders.set("Cache-Control", clientCc);
        }
        outHeaders.delete("X-Cached-At");
        outHeaders.delete("X-Fresh-Ttl");
        outHeaders.delete("X-Client-Cache-Control");
        outHeaders.set("X-Cache-Status", isStale ? "STALE" : "HIT");
        applyApiCorsHeaders(outHeaders, isOg, allowedCorsOrigin);

        const now = Date.now();
        const lockUntil = inflightRevalidations.get(cacheUrl) || 0;
        if (isStale && context.waitUntil && lockUntil <= now) {
          if (inflightRevalidations.size > 200) {
            for (const [k, exp] of inflightRevalidations) {
              if (exp <= now) inflightRevalidations.delete(k);
            }
          }
          inflightRevalidations.set(cacheUrl, now + REVALIDATION_LOCK_TTL_MS);
          const revalidatePromise = (async () => {
            try {
              const freshRes = await context.next();
              if (freshRes.status !== 200) return;
              const freshHeaders = new Headers(freshRes.headers);
              applyApiCorsHeaders(freshHeaders, isOg, url.origin);
              applyDefaultCacheControl(freshHeaders, url.pathname);
              const { freshSec } = parseCacheControlTtl(
                freshHeaders.get("Cache-Control") || ""
              );
              // Do not overwrite good stale cache with short s-maxage=60 empty-result fallback responses
              if (freshSec < 300) return;
              const toStore = buildEdgeCacheResponse(freshRes, freshHeaders);
              if (toStore) {
                await cache.put(cacheKey, toStore);
              }
            } catch {
              // Keep stale cache intact on background refresh errors
            } finally {
              inflightRevalidations.delete(cacheUrl);
            }
          })();
          try {
            context.waitUntil(revalidatePromise);
          } catch {
            inflightRevalidations.delete(cacheUrl);
          }
        }

        return new Response(cached.body, {
          status: cached.status,
          statusText: cached.statusText,
          headers: outHeaders,
        });
      }
    } catch {}
  }

  if (!isCacheableApiGet) {
    const response = await context.next();
    const headers = new Headers(response.headers);
    applyApiCorsHeaders(headers, isOg, allowedCorsOrigin);
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }

  // Execute per-request without cross-request Promise sharing (workerd client aborts can strand shared Promises)
  const response = await context.next();
  const headers = new Headers(response.headers);
  applyApiCorsHeaders(headers, isOg, allowedCorsOrigin);

  if (response.status === 200) {
    headers.set("X-Cache-Status", "MISS");
    applyDefaultCacheControl(headers, url.pathname);
  }

  const body = await response.arrayBuffer();

  if (response.status === 200 && cache && cacheKey) {
    const toStore = buildEdgeCacheResponse(
      new Response(body.slice(0), {
        status: response.status,
        statusText: response.statusText,
      }),
      headers
    );
    if (toStore) {
      if (context.waitUntil) {
        try {
          context.waitUntil(cache.put(cacheKey, toStore));
        } catch {}
      } else {
        cache.put(cacheKey, toStore).catch(() => {});
      }
    }
  }

  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
};
