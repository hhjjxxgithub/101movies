import type { DanmakuResponse, DanmakuTuple } from "../../src/types.js";

const DEFAULT_COLOR = "#ffffff";
const MAX_COMMENT_LENGTH = 80;
const MAX_COMMENT_TIME_SEC = 36_000;

export interface FetchDanmuParams {
  type: "movie" | "tv";
  title?: string;
  enTitle?: string;
  year?: string;
  season?: number;
  episode?: number;
  danmuApiUrl: string;
}

export function getDanmuApiUrl(env?: Record<string, any>): string {
  const raw =
    typeof env?.DANMU_API_URL === "string"
      ? env.DANMU_API_URL
      : typeof process !== "undefined" && typeof process.env?.DANMU_API_URL === "string"
      ? process.env.DANMU_API_URL
      : "";
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  if (!/^https?:\/\/[^/\s]+/i.test(trimmed)) return "";
  return trimmed;
}

function pad2(n: number): string {
  const v = Math.max(1, Math.floor(n));
  return v < 10 ? `0${v}` : String(v);
}

function cleanTitleToken(raw?: string): string {
  return String(raw || "")
    .replace(/\s+/g, " ")
    .trim();
}

export function buildDanmuMatchFileNames(params: {
  type: "movie" | "tv";
  title?: string;
  enTitle?: string;
  year?: string;
  season?: number;
  episode?: number;
}): string[] {
  const candidates: string[] = [];
  const add = (value: string) => {
    const clean = value.replace(/\s+/g, " ").trim();
    if (clean && !candidates.includes(clean)) {
      candidates.push(clean);
    }
  };

  const title = cleanTitleToken(params.title);
  const enTitle = cleanTitleToken(params.enTitle);
  const yearMatch = String(params.year || "").match(/(19|20)\d{2}/);
  const year = yearMatch ? yearMatch[0] : "";

  if (params.type === "tv") {
    const season =
      typeof params.season === "number" && Number.isFinite(params.season) && params.season >= 1
        ? Math.floor(params.season)
        : 1;
    const episode =
      typeof params.episode === "number" && Number.isFinite(params.episode) && params.episode >= 1
        ? Math.floor(params.episode)
        : 1;
    const epTag = `S${pad2(season)}E${pad2(episode)}`;
    if (title) add(`${title} ${epTag}`);
    if (enTitle && enTitle.toLowerCase() !== title.toLowerCase()) {
      add(`${enTitle} ${epTag}`);
    }
    if (title && year) add(`${title} (${year}) ${epTag}`);
  } else {
    if (title && year) add(`${title} (${year})`);
    if (title) add(title);
    if (enTitle && enTitle.toLowerCase() !== title.toLowerCase()) {
      if (year) add(`${enTitle} (${year})`);
      add(enTitle);
    }
  }

  return candidates;
}

export function parseDanmuColor(rawColor: unknown): string {
  if (typeof rawColor === "string") {
    const trimmed = rawColor.trim();
    if (/^#[0-9a-f]{6}$/i.test(trimmed)) {
      return trimmed.toLowerCase();
    }
  }
  const num = Number(rawColor);
  if (!Number.isFinite(num) || num < 0 || num > 0xffffff) {
    return DEFAULT_COLOR;
  }
  const hex = Math.floor(num).toString(16).padStart(6, "0");
  return `#${hex}`;
}

function downsampleEvenly<T>(items: T[], limit: number): T[] {
  if (items.length <= limit) return items;
  if (limit <= 0) return [];
  if (limit === 1) return [items[0]];
  const out: T[] = [];
  const step = (items.length - 1) / (limit - 1);
  let lastIdx = -1;
  for (let i = 0; i < limit; i++) {
    const idx = Math.min(items.length - 1, Math.round(i * step));
    if (idx !== lastIdx) {
      out.push(items[idx]);
      lastIdx = idx;
    }
  }
  return out;
}

export function normalizeDanmuComments(
  rawComments: unknown,
  maxPerSec = 5,
  maxTotal = 3000
): DanmakuTuple[] {
  if (!Array.isArray(rawComments) || rawComments.length === 0) {
    return [];
  }

  const parsed: DanmakuTuple[] = [];
  for (let i = 0; i < rawComments.length; i++) {
    const item = rawComments[i] as { p?: unknown; m?: unknown } | null;
    if (!item || typeof item !== "object") continue;

    const rawText = String(item.m ?? "")
      .replace(/[\u0000-\u001f\u007f]+/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (!rawText || rawText.length > MAX_COMMENT_LENGTH) continue;

    const parts = String(item.p ?? "").split(",");
    const timeSec = Number(parts[0]);
    if (!Number.isFinite(timeSec) || timeSec < 0 || timeSec > MAX_COMMENT_TIME_SEC) {
      continue;
    }

    const rawMode = Number(parts[1]);
    // Keep only top-fixed (5) and scrolling (1); remap bottom-fixed (4) to scrolling
    // so bottom video controls and future English subtitles remain clear.
    const mode = rawMode === 5 ? 5 : 1;
    const color = parseDanmuColor(parts[2]);
    parsed.push([Math.round(timeSec * 100) / 100, mode, color, rawText]);
  }

  if (parsed.length === 0) return [];

  parsed.sort((a, b) => a[0] - b[0]);

  const bucketed: DanmakuTuple[] = [];
  let bucketSec = -1;
  let bucket: DanmakuTuple[] = [];

  const flushBucket = () => {
    if (bucket.length === 0) return;
    const picked =
      bucket.length > maxPerSec ? downsampleEvenly(bucket, maxPerSec) : bucket;
    for (let i = 0; i < picked.length; i++) {
      bucketed.push(picked[i]);
    }
    bucket = [];
  };

  for (let i = 0; i < parsed.length; i++) {
    const entry = parsed[i];
    const sec = Math.floor(entry[0]);
    if (sec !== bucketSec) {
      flushBucket();
      bucketSec = sec;
    }
    bucket.push(entry);
  }
  flushBucket();

  return bucketed.length > maxTotal
    ? downsampleEvenly(bucketed, maxTotal)
    : bucketed;
}

export async function fetchDanmuForMedia(
  params: FetchDanmuParams
): Promise<{ data: DanmakuResponse; hadError: boolean }> {
  const baseUrl = params.danmuApiUrl.trim().replace(/\/+$/, "");
  if (!baseUrl) {
    return { data: { comments: [] }, hadError: false };
  }

  const candidates = buildDanmuMatchFileNames(params).slice(0, 2);
  if (candidates.length === 0) {
    return { data: { comments: [] }, hadError: false };
  }

  let hadError = false;

  for (let i = 0; i < candidates.length; i++) {
    const fileName = candidates[i];
    try {
      const matchRes = await fetch(`${baseUrl}/api/v2/match`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({ fileName }),
        signal: AbortSignal.timeout(10_000),
      });

      if (!matchRes.ok) {
        if (matchRes.status >= 500 || matchRes.status === 429) {
          hadError = true;
        }
        continue;
      }

      const matchData: any = await matchRes.json();
      const matches = Array.isArray(matchData?.matches) ? matchData.matches : [];
      const best = matches.find(
        (m: any) => m && m.episodeId !== undefined && m.episodeId !== null && String(m.episodeId).trim() !== ""
      );
      if (!best) continue;

      const episodeId = String(best.episodeId).trim();
      const commentRes = await fetch(
        `${baseUrl}/api/v2/comment/${encodeURIComponent(episodeId)}?format=json`,
        {
          headers: { Accept: "application/json" },
          signal: AbortSignal.timeout(8_000),
        }
      );

      if (!commentRes.ok) {
        if (commentRes.status >= 500 || commentRes.status === 429) {
          hadError = true;
        }
        continue;
      }

      const commentData: any = await commentRes.json();
      const rawComments = Array.isArray(commentData?.comments)
        ? commentData.comments
        : [];
      const normalized = normalizeDanmuComments(rawComments);

      const matchedTitle = [best.animeTitle, best.episodeTitle]
        .filter((part) => typeof part === "string" && part.trim())
        .join(" - ");

      return {
        data: {
          comments: normalized,
          ...(matchedTitle ? { matchedTitle } : {}),
          totalRaw: rawComments.length,
        },
        hadError: false,
      };
    } catch {
      hadError = true;
    }
  }

  return {
    data: { comments: [] },
    hadError,
  };
}
