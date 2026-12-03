import {
  fetchDanmuForMedia,
  getDanmuApiUrl,
} from "../functions/_shared/danmuService.js";
import {
  fetchMediaDetails,
  fetchTmdb,
  fetchTrendingRegion,
  getTmdbKey,
  resolveTmdbGenre,
} from "../functions/_shared/tmdb.js";
import { searchTmdbWithVodAvailability } from "../functions/_shared/tmdbSearch.js";
import {
  configureVodSitesFromEnv,
  resolveStreamsForMedia,
} from "../functions/_shared/tvboxService.js";
import { handleVodProxyRequest } from "../functions/_shared/vodProxy.js";

const PRIMARY_SYNC_ORIGIN = "https://101movies.pages.dev";
const ALLOWED_PRIMARY_ORIGINS = new Set([
  "https://101movies.cc",
  "https://www.101movies.cc",
  PRIMARY_SYNC_ORIGIN,
]);
const SYNC_PATHS = new Set([
  "/api/sync/code",
  "/api/sync/pair",
  "/api/sync/state",
]);
const MAX_SYNC_BODY_BYTES = 512_000;
const PAGES_PREVIEW_ORIGIN_RE = /^https:\/\/[a-z0-9-]+\.101movies\.pages\.dev$/i;
const LOCAL_DEV_ORIGIN_RE = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i;

function isLocalDevHost(url: URL): boolean {
  const host = url.hostname.toLowerCase();
  return host === "localhost" || host === "127.0.0.1";
}

function isAllowedBackupOrigin(candidate: string, url: URL): boolean {
  if (!candidate || candidate === "null") return false;
  if (
    candidate === url.origin ||
    ALLOWED_PRIMARY_ORIGINS.has(candidate) ||
    PAGES_PREVIEW_ORIGIN_RE.test(candidate)
  ) {
    return true;
  }
  return isLocalDevHost(url) && LOCAL_DEV_ORIGIN_RE.test(candidate);
}

export function evaluateBackupGuard(
  request: Request,
  url: URL
): { allowed: boolean; corsOrigin: string } {
  const rawOrigin = request.headers.get("Origin");
  const rawReferer = request.headers.get("Referer");
  const rawFetchSite = request.headers.get("Sec-Fetch-Site");

  let corsOrigin = PRIMARY_SYNC_ORIGIN;
  let hasValidOrigin = false;
  let hasValidReferer = false;

  if (rawOrigin !== null) {
    const origin = rawOrigin.trim();
    if (!isAllowedBackupOrigin(origin, url)) {
      return { allowed: false, corsOrigin: PRIMARY_SYNC_ORIGIN };
    }
    hasValidOrigin = true;
    corsOrigin = origin;
  }

  if (rawReferer !== null) {
    const referer = rawReferer.trim();
    if (!referer) {
      return { allowed: false, corsOrigin: PRIMARY_SYNC_ORIGIN };
    }
    let refOrigin = "";
    try {
      refOrigin = new URL(referer).origin;
    } catch {
      return { allowed: false, corsOrigin: PRIMARY_SYNC_ORIGIN };
    }
    if (!isAllowedBackupOrigin(refOrigin, url)) {
      return { allowed: false, corsOrigin: PRIMARY_SYNC_ORIGIN };
    }
    hasValidReferer = true;
    if (!hasValidOrigin) {
      corsOrigin = refOrigin;
    }
  }

  if (rawFetchSite !== null) {
    const fetchSite = rawFetchSite.trim().toLowerCase();
    if (fetchSite === "none") {
      return { allowed: false, corsOrigin: PRIMARY_SYNC_ORIGIN };
    }
  }

  if (!hasValidOrigin && !hasValidReferer) {
    return { allowed: false, corsOrigin: PRIMARY_SYNC_ORIGIN };
  }

  return { allowed: true, corsOrigin };
}

function buildBackupForbiddenResponse(): Response {
  return new Response(JSON.stringify({ error: "Forbidden" }), {
    status: 403,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "Access-Control-Allow-Origin": PRIMARY_SYNC_ORIGIN,
      Vary: "Origin",
    },
  });
}

function resolveRequestPath(url: URL): string {
  const rawPath =
    url.pathname !== "/api/index" && url.pathname !== "/api"
      ? url.pathname
      : "/api/" + (url.searchParams.get("__path") || "").replace(/^\/+/, "");
  return rawPath.replace(/\/+$/, "") || "/api";
}

function jsonWithCors(
  data: unknown,
  corsOrigin: string,
  options?: { status?: number; cacheControl?: string }
): Response {
  const headers: Record<string, string> = {
    "Access-Control-Allow-Origin": corsOrigin,
    Vary: "Origin",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Range",
  };
  if (options?.cacheControl) {
    headers["Cache-Control"] = options.cacheControl;
  }
  return Response.json(data, {
    status: options?.status ?? 200,
    headers,
  });
}

async function handleTrendingRequest(
  type: "movie" | "tv",
  url: URL,
  apiKey: string,
  corsOrigin: string
): Promise<Response> {
  const genre = url.searchParams.get("genre")?.trim() || "";
  const genreLower = genre.toLowerCase();

  if (genreLower === "hk" || genreLower === "cn") {
    if (!apiKey) {
      return jsonWithCors({ results: [] }, corsOrigin, {
        cacheControl: "public, max-age=0, s-maxage=60",
      });
    }
    try {
      const results = await fetchTrendingRegion(type, apiKey, genreLower);
      return jsonWithCors(
        {
          page: 1,
          results,
          total_pages: 1,
          total_results: results.length,
        },
        corsOrigin,
        {
          cacheControl:
            results.length > 0
              ? "public, max-age=1800, s-maxage=3600, stale-while-revalidate=86400"
              : "public, max-age=0, s-maxage=60",
        }
      );
    } catch (err) {
      console.error(err);
      return jsonWithCors(
        {
          error:
            type === "tv"
              ? "Failed to fetch regional dramas from TMDB"
              : "Failed to fetch regional movies from TMDB",
        },
        corsOrigin,
        { status: 500 }
      );
    }
  }

  try {
    let data: any;
    if (genre && genre !== "all") {
      const resolvedGenre = resolveTmdbGenre(type, genre);
      data = await fetchTmdb(
        `/discover/${type}?sort_by=popularity.desc&vote_count.gte=10&with_genres=${encodeURIComponent(
          resolvedGenre
        )}`,
        type,
        apiKey
      );
    } else {
      data = await fetchTmdb(`/trending/${type}/week`, type, apiKey);
    }
    const hasResults = Array.isArray(data?.results) && data.results.length > 0;
    return jsonWithCors(data, corsOrigin, {
      cacheControl: hasResults
        ? "public, max-age=1800, s-maxage=3600, stale-while-revalidate=86400"
        : "public, max-age=0, s-maxage=60",
    });
  } catch (err) {
    console.error(err);
    return jsonWithCors({ error: "Failed to fetch from TMDB" }, corsOrigin, {
      status: 500,
    });
  }
}

async function handleDiscoverRequest(
  type: "movie" | "tv",
  url: URL,
  apiKey: string,
  corsOrigin: string
): Promise<Response> {
  const year = url.searchParams.get("year") || String(new Date().getFullYear());
  const genre = url.searchParams.get("genre")?.trim() || "";

  const yearParam =
    type === "tv"
      ? `first_air_date_year=${encodeURIComponent(year)}`
      : `primary_release_year=${encodeURIComponent(year)}`;

  const genreLower = genre.toLowerCase();
  const isHk = genreLower === "hk";
  const isCn = genreLower === "cn";
  const isRegional = isHk || isCn;
  let genreParam = "";
  if (isHk) {
    genreParam = "&with_origin_country=HK";
  } else if (isCn) {
    genreParam = "&with_origin_country=CN%7CHK%7CTW";
  } else if (genre && genre !== "all") {
    const resolvedGenre = resolveTmdbGenre(type, genre);
    genreParam = `&with_genres=${encodeURIComponent(resolvedGenre)}`;
  }

  const minVotes = isRegional ? 1 : 3;
  const discoverMinVotes = isRegional ? 1 : 10;

  try {
    const data = await fetchTmdb(
      `/discover/${type}?sort_by=popularity.desc&vote_count.gte=${discoverMinVotes}&${yearParam}${genreParam}`,
      type,
      apiKey,
      minVotes
    );
    const hasResults = Array.isArray(data?.results) && data.results.length > 0;
    return jsonWithCors(data, corsOrigin, {
      cacheControl: hasResults
        ? "public, max-age=1800, s-maxage=3600, stale-while-revalidate=86400"
        : "public, max-age=0, s-maxage=60",
    });
  } catch (err) {
    console.error(err);
    return jsonWithCors({ error: "Failed to fetch from TMDB" }, corsOrigin, {
      status: 500,
    });
  }
}

async function handleDetailsRequest(
  type: "movie" | "tv",
  id: string,
  apiKey: string,
  corsOrigin: string
): Promise<Response> {
  if (!id || !/^\d+$/.test(id)) {
    return jsonWithCors({ error: "Invalid media ID" }, corsOrigin, {
      status: 400,
    });
  }
  if (!apiKey) {
    return jsonWithCors({}, corsOrigin, {
      cacheControl: "public, max-age=0, s-maxage=60",
    });
  }

  try {
    const details = await fetchMediaDetails(type, id, apiKey);
    const hasDetails = Boolean(
      details && details.id && details.success !== false
    );
    return jsonWithCors(details, corsOrigin, {
      cacheControl: hasDetails
        ? "public, max-age=3600, s-maxage=3600, stale-while-revalidate=86400"
        : "public, max-age=0, s-maxage=60",
    });
  } catch (err) {
    console.error(err);
    return jsonWithCors(
      {
        error:
          type === "tv"
            ? "Failed to fetch TV details from TMDB"
            : "Failed to fetch movie details from TMDB",
      },
      corsOrigin,
      { status: 500 }
    );
  }
}

async function handleSyncProxyRequest(
  request: Request,
  url: URL,
  path: string,
  corsOrigin: string
): Promise<Response> {
  if (!SYNC_PATHS.has(path)) {
    return jsonWithCors({ ok: false, error: "Not found" }, corsOrigin, {
      status: 404,
      cacheControl: "no-store",
    });
  }

  const method = request.method.toUpperCase();
  const isStatePath = path === "/api/sync/state";
  if (method !== "POST" && !(isStatePath && method === "GET")) {
    return jsonWithCors(
      { ok: false, error: "Method not allowed" },
      corsOrigin,
      { status: 405, cacheControl: "no-store" }
    );
  }

  const upstreamUrl = new URL(PRIMARY_SYNC_ORIGIN + path);
  for (const key of ["groupId", "since", "_t"]) {
    const val = url.searchParams.get(key);
    if (val !== null) {
      upstreamUrl.searchParams.set(key, val);
    }
  }

  let body: string | undefined;
  if (method === "POST") {
    body = await request.text();
    if (body.length > MAX_SYNC_BODY_BYTES) {
      return jsonWithCors(
        { ok: false, error: "Payload too large" },
        corsOrigin,
        { status: 413, cacheControl: "no-store" }
      );
    }
  }

  try {
    const upstreamHeaders: Record<string, string> = {
      Referer: `${PRIMARY_SYNC_ORIGIN}/`,
    };
    if (method === "POST") {
      upstreamHeaders["Origin"] = PRIMARY_SYNC_ORIGIN;
      upstreamHeaders["Content-Type"] = "application/json";
    }
    const upstreamRes = await fetch(upstreamUrl.toString(), {
      method,
      headers: upstreamHeaders,
      body,
    });
    const respText = await upstreamRes.text();
    return new Response(respText, {
      status: upstreamRes.status,
      headers: {
        "Content-Type":
          upstreamRes.headers.get("Content-Type") ||
          "application/json; charset=utf-8",
        "Cache-Control": "no-store",
        "Access-Control-Allow-Origin": corsOrigin,
        Vary: "Origin",
      },
    });
  } catch (err) {
    console.error("Failed to proxy sync request:", err);
    return jsonWithCors(
      { ok: false, error: "Sync service unavailable" },
      corsOrigin,
      { status: 502, cacheControl: "no-store" }
    );
  }
}

export async function OPTIONS(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const guard = evaluateBackupGuard(request, url);
  if (!guard.allowed) {
    return buildBackupForbiddenResponse();
  }
  return new Response(null, {
    status: 204,
    headers: {
      "Access-Control-Allow-Origin": guard.corsOrigin,
      Vary: "Origin",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Range",
      "Access-Control-Max-Age": "86400",
    },
  });
}

export async function POST(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const guard = evaluateBackupGuard(request, url);
  if (!guard.allowed) {
    return buildBackupForbiddenResponse();
  }
  const path = resolveRequestPath(url);
  if (SYNC_PATHS.has(path)) {
    return handleSyncProxyRequest(request, url, path, guard.corsOrigin);
  }
  return jsonWithCors({ error: "Not found" }, guard.corsOrigin, {
    status: 404,
    cacheControl: "no-store",
  });
}

export async function GET(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const path = resolveRequestPath(url);

  if (path === "/api/health") {
    return jsonWithCors(
      { ok: true, provider: "vercel-backup" },
      PRIMARY_SYNC_ORIGIN,
      { cacheControl: "no-store" }
    );
  }

  const guard = evaluateBackupGuard(request, url);
  if (!guard.allowed) {
    return buildBackupForbiddenResponse();
  }
  const corsOrigin = guard.corsOrigin;
  configureVodSitesFromEnv(process.env);

  if (SYNC_PATHS.has(path)) {
    return handleSyncProxyRequest(request, url, path, corsOrigin);
  }

  const apiKey = getTmdbKey();

  if (path === "/api/tmdb/trending/movie") {
    return handleTrendingRequest("movie", url, apiKey, corsOrigin);
  }

  if (path === "/api/tmdb/trending/tv") {
    return handleTrendingRequest("tv", url, apiKey, corsOrigin);
  }

  const discoverMatch = path.match(/^\/api\/tmdb\/discover\/(movie|tv)$/);
  if (discoverMatch) {
    return handleDiscoverRequest(
      discoverMatch[1] as "movie" | "tv",
      url,
      apiKey,
      corsOrigin
    );
  }

  if (path === "/api/tmdb/search") {
    const query = url.searchParams.get("q")?.trim() || "";
    if (!query || !apiKey) {
      return jsonWithCors({ results: [] }, corsOrigin, {
        cacheControl: "public, max-age=0, s-maxage=60",
      });
    }
    try {
      const verified = await searchTmdbWithVodAvailability(query, apiKey);
      const hasResults = Array.isArray(verified) && verified.length > 0;
      return jsonWithCors({ page: 1, results: verified }, corsOrigin, {
        cacheControl: hasResults
          ? "public, max-age=1800, s-maxage=3600, stale-while-revalidate=86400"
          : "public, max-age=0, s-maxage=60",
      });
    } catch (err) {
      console.error(err);
      return jsonWithCors({ error: "Failed to fetch from TMDB" }, corsOrigin, {
        status: 500,
      });
    }
  }

  const detailsMatch = path.match(/^\/api\/tmdb\/(movie|tv)\/([^/]+)$/);
  if (detailsMatch) {
    return handleDetailsRequest(
      detailsMatch[1] as "movie" | "tv",
      decodeURIComponent(detailsMatch[2]),
      apiKey,
      corsOrigin
    );
  }

  if (path === "/api/danmu") {
    const type: "movie" | "tv" =
      url.searchParams.get("type") === "tv" ? "tv" : "movie";
    const title = url.searchParams.get("title")?.trim() || undefined;
    const enTitle = url.searchParams.get("enTitle")?.trim() || undefined;
    const year = url.searchParams.get("year")?.trim() || undefined;
    const rawSeason = parseInt(url.searchParams.get("season") || "", 10);
    const rawEpisode = parseInt(url.searchParams.get("episode") || "", 10);
    const season =
      Number.isFinite(rawSeason) && rawSeason > 0 ? rawSeason : undefined;
    const episode =
      Number.isFinite(rawEpisode) && rawEpisode > 0 ? rawEpisode : undefined;

    const danmuApiUrl = getDanmuApiUrl();
    if (!danmuApiUrl) {
      return jsonWithCors({ comments: [] }, corsOrigin, {
        cacheControl: "public, max-age=120, s-maxage=300",
      });
    }

    try {
      const { data, hadError } = await fetchDanmuForMedia({
        type,
        title,
        enTitle,
        year,
        season,
        episode,
        danmuApiUrl,
      });
      const cacheControl =
        data.comments.length > 0
          ? "public, max-age=3600, s-maxage=21600, stale-while-revalidate=86400"
          : hadError
          ? "no-store"
          : "public, max-age=120, s-maxage=300";
      return jsonWithCors(data, corsOrigin, { cacheControl });
    } catch (err) {
      console.error("Failed to fetch danmu:", err);
      return jsonWithCors({ comments: [] }, corsOrigin, {
        cacheControl: "no-store",
      });
    }
  }

  if (path === "/api/vod/resolve") {
    const typeParam = url.searchParams.get("type");
    const type: "tv" | "movie" = typeParam === "tv" ? "tv" : "movie";
    const tmdbId = url.searchParams.get("id") || "";
    const customKeyword = url.searchParams.get("wd") || undefined;
    const seasonParam = url.searchParams.get("season");
    const parsedSeason = seasonParam ? parseInt(seasonParam, 10) : NaN;
    const seasonNumber =
      Number.isFinite(parsedSeason) && parsedSeason > 0 ? parsedSeason : undefined;
    const rawMode = url.searchParams.get("raw") === "1";
    const disabledStr = url.searchParams.get("disabled") || "";
    const disabledSiteIds = disabledStr
      ? disabledStr
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      : [];

    try {
      const resolved = await resolveStreamsForMedia({
        tmdbId,
        type,
        customKeyword,
        disabledSiteIds,
        tmdbApiKey: apiKey,
        seasonNumber,
        rawMode,
      });
      const hasSources =
        Array.isArray(resolved?.sources) && resolved.sources.length > 0;
      const cacheControl = rawMode
        ? resolved?.hadTransientErrors
          ? "no-store"
          : hasSources
          ? "public, max-age=300, s-maxage=600"
          : "public, max-age=0, s-maxage=60"
        : hasSources
        ? "public, max-age=1800, s-maxage=3600, stale-while-revalidate=43200"
        : resolved?.hadTransientErrors
        ? "no-store"
        : "public, max-age=0, s-maxage=60";
      return jsonWithCors(resolved, corsOrigin, { cacheControl });
    } catch (err) {
      console.error("Failed to resolve VOD streams:", err);
      return jsonWithCors(
        { error: "Failed to resolve VOD streams" },
        corsOrigin,
        { status: 500 }
      );
    }
  }

  if (path === "/api/vod/proxy") {
    return handleVodProxyRequest({
      targetUrl: url.searchParams.get("url") || "",
      reqOrigin: url.origin,
      allowedCorsOrigin: corsOrigin,
      rangeHeader: request.headers.get("Range"),
      mode: "manifest",
      manifestOnlyEnforced: true,
      timeoutMs: 12000,
    });
  }

  return jsonWithCors({ error: "Not found" }, corsOrigin, { status: 404 });
}
