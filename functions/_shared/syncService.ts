import type { MediaItem, WatchProgress } from "../../src/types";
import {
  createRemoteD1Database,
  getRemoteD1Config,
  RemoteD1Error,
  SyncStorageUnavailableError,
} from "./remoteD1";

export const PAIRING_CODE_TTL_MS = 5 * 60 * 1000;
const UNPAIRED_GROUP_TTL_MS = 24 * 60 * 60 * 1000;
const CLEANUP_INTERVAL_MS = 5 * 60 * 1000;
const GROUP_ID_RE = /^[a-zA-Z0-9_-]{8,64}$/;
const MAX_HISTORY_ITEMS = 20;
const MAX_SAVED_ITEMS = 60;

let lastSyncCleanupAt = 0;

export interface D1PreparedStatementLike {
  bind(...values: unknown[]): D1PreparedStatementLike;
  first<T = Record<string, unknown>>(colName?: string): Promise<T | null>;
  run(): Promise<{ success: boolean; meta?: unknown }>;
  all<T = Record<string, unknown>>(): Promise<{ results?: T[] }>;
}

export interface D1DatabaseLike {
  prepare(query: string): D1PreparedStatementLike;
  withSession?: (constraint?: string) => Pick<D1DatabaseLike, "prepare">;
}

export interface SyncEnv {
  DB?: D1DatabaseLike;
  REMOTE_D1_ACCOUNT_ID?: string;
  REMOTE_D1_DATABASE_ID?: string;
  REMOTE_D1_API_TOKEN?: string;
  allowMemoryFallback?: boolean;
}

export function getSyncErrorStatus(err: unknown): number {
  if (
    err instanceof SyncStorageUnavailableError ||
    err instanceof RemoteD1Error
  ) {
    return err.status;
  }
  return 500;
}

function getReadDb(
  env: SyncEnv
): Pick<D1DatabaseLike, "prepare"> | null {
  if (!env?.DB) return null;
  if (typeof env.DB.withSession === "function") {
    try {
      return env.DB.withSession("first-unconstrained");
    } catch {}
  }
  return env.DB;
}

function resolveSyncDb(
  env: SyncEnv,
  useReplica = false
): Pick<D1DatabaseLike, "prepare"> | null {
  if (env?.DB) {
    return useReplica ? getReadDb(env) : env.DB;
  }
  const remoteCfg = getRemoteD1Config(env as Record<string, unknown>);
  if (remoteCfg) {
    return createRemoteD1Database(remoteCfg);
  }
  if (env?.allowMemoryFallback === true) {
    return null;
  }
  throw new SyncStorageUnavailableError("Sync storage is not configured");
}

interface SyncGroupRow {
  group_id: string;
  history_json: string;
  saved_json: string;
  paired: number;
  updated_at: number;
}

interface SyncCodeRow {
  code: string;
  group_id: string;
  expires_at: number;
}

interface MemoryStore {
  groups: Map<string, SyncGroupRow>;
  codes: Map<string, SyncCodeRow>;
}

const MEM_KEY = "__101movies_sync_memory_store__";

function getMemoryStore(): MemoryStore {
  const g = globalThis as Record<string, unknown>;
  if (!g[MEM_KEY]) {
    g[MEM_KEY] = {
      groups: new Map<string, SyncGroupRow>(),
      codes: new Map<string, SyncCodeRow>(),
    } satisfies MemoryStore;
  }
  return g[MEM_KEY] as MemoryStore;
}

function resolveItemType(item: MediaItem): "movie" | "tv" {
  return item.media_type === "tv" || (!item.media_type && !item.title && Boolean(item.name))
    ? "tv"
    : "movie";
}

function getItemKey(item: MediaItem): string {
  return `${resolveItemType(item)}_${String(item.id)}`;
}

function sanitizeWatchProgress(raw: unknown): WatchProgress | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const wp = raw as Record<string, unknown>;
  const clean: WatchProgress = {};
  if (typeof wp.sourceId === "string" && wp.sourceId) clean.sourceId = wp.sourceId;
  if (typeof wp.seasonNumber === "number" && Number.isFinite(wp.seasonNumber)) {
    clean.seasonNumber = wp.seasonNumber;
  }
  if (typeof wp.seasonIndex === "number" && Number.isFinite(wp.seasonIndex)) {
    clean.seasonIndex = wp.seasonIndex;
  }
  if (typeof wp.episodeIndex === "number" && Number.isFinite(wp.episodeIndex)) {
    clean.episodeIndex = wp.episodeIndex;
  }
  if (typeof wp.episodeLabel === "string" && wp.episodeLabel) {
    clean.episodeLabel = wp.episodeLabel;
  }
  if (typeof wp.currentTime === "number" && Number.isFinite(wp.currentTime)) {
    clean.currentTime = wp.currentTime;
  }
  if (typeof wp.duration === "number" && Number.isFinite(wp.duration)) {
    clean.duration = wp.duration;
  }
  if (typeof wp.updatedAt === "number" && Number.isFinite(wp.updatedAt)) {
    clean.updatedAt = wp.updatedAt;
  }
  if (wp.manualPick && typeof wp.manualPick === "object") {
    const mp = wp.manualPick as Record<string, unknown>;
    const sourceId =
      typeof mp.sourceId === "string" ? mp.sourceId.trim().slice(0, 120) : "";
    const vodName =
      typeof mp.vodName === "string" ? mp.vodName.trim().slice(0, 200) : "";
    const keyword =
      typeof mp.keyword === "string" ? mp.keyword.trim().slice(0, 200) : "";
    if (sourceId && vodName) {
      clean.manualPick = {
        sourceId,
        vodName,
        keyword: keyword || vodName,
      };
    }
  }
  return Object.keys(clean).length > 0 ? clean : undefined;
}

function sanitizeMediaItem(raw: unknown): MediaItem | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const idNum = Number(r.id);
  if (!Number.isFinite(idNum) || idNum <= 0) return null;

  const mediaType: "movie" | "tv" =
    r.media_type === "tv" || (!r.media_type && !r.title && typeof r.name === "string")
      ? "tv"
      : "movie";

  const clean: MediaItem = {
    id: idNum,
    poster_path: typeof r.poster_path === "string" ? r.poster_path : null,
    backdrop_path: typeof r.backdrop_path === "string" ? r.backdrop_path : null,
    overview: typeof r.overview === "string" ? r.overview : "",
    vote_average:
      typeof r.vote_average === "number" && Number.isFinite(r.vote_average)
        ? r.vote_average
        : 0,
    media_type: mediaType,
  };

  if (typeof r.title === "string") clean.title = r.title;
  if (typeof r.name === "string") clean.name = r.name;
  if (typeof r.en_title === "string") clean.en_title = r.en_title;
  if (typeof r.zh_title === "string") clean.zh_title = r.zh_title;
  if (typeof r.is_chinese_origin === "boolean") {
    clean.is_chinese_origin = r.is_chinese_origin;
  }
  if (typeof r.release_date === "string") clean.release_date = r.release_date;
  if (typeof r.first_air_date === "string") clean.first_air_date = r.first_air_date;

  const wp = sanitizeWatchProgress(r.watchProgress);
  if (wp) clean.watchProgress = wp;
  return clean;
}

export function sanitizeMediaList(raw: unknown, limit: number): MediaItem[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: MediaItem[] = [];
  for (const entry of raw) {
    const clean = sanitizeMediaItem(entry);
    if (!clean) continue;
    const key = getItemKey(clean);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= limit) break;
  }
  return out;
}

function mergeItemMetadata(primary: MediaItem, secondary: MediaItem): MediaItem {
  return {
    ...secondary,
    ...primary,
    poster_path: primary.poster_path || secondary.poster_path || null,
    backdrop_path: primary.backdrop_path || secondary.backdrop_path || null,
    overview: primary.overview || secondary.overview || "",
    en_title: primary.en_title || secondary.en_title,
    zh_title: primary.zh_title || secondary.zh_title,
    title: primary.title || secondary.title,
    name: primary.name || secondary.name,
    vote_average: primary.vote_average || secondary.vote_average || 0,
    watchProgress: primary.watchProgress || secondary.watchProgress,
  };
}

export function mergeHistoryItems(a: MediaItem[], b: MediaItem[]): MediaItem[] {
  const map = new Map<string, { item: MediaItem; updatedAt: number; order: number }>();
  let orderCounter = 0;

  const ingest = (list: MediaItem[]) => {
    for (const rawItem of list) {
      const item = sanitizeMediaItem(rawItem);
      if (!item) continue;
      const key = getItemKey(item);
      const ts = item.watchProgress?.updatedAt ?? 0;
      const existing = map.get(key);
      if (!existing) {
        map.set(key, { item, updatedAt: ts, order: orderCounter++ });
      } else {
        const primary = ts > existing.updatedAt ? item : existing.item;
        const secondary = primary === item ? existing.item : item;
        map.set(key, {
          item: mergeItemMetadata(primary, secondary),
          updatedAt: Math.max(ts, existing.updatedAt),
          order: Math.min(existing.order, orderCounter++),
        });
      }
    }
  };

  ingest(a);
  ingest(b);

  return Array.from(map.values())
    .sort((x, y) => {
      if (y.updatedAt !== x.updatedAt) return y.updatedAt - x.updatedAt;
      return x.order - y.order;
    })
    .slice(0, MAX_HISTORY_ITEMS)
    .map((entry) => entry.item);
}

export function mergeSavedItems(a: MediaItem[], b: MediaItem[]): MediaItem[] {
  const map = new Map<string, MediaItem>();
  const maxLen = Math.max(a.length, b.length);
  const add = (rawItem: MediaItem | undefined) => {
    if (!rawItem) return;
    const item = sanitizeMediaItem(rawItem);
    if (!item) return;
    const key = getItemKey(item);
    const existing = map.get(key);
    if (!existing) {
      map.set(key, item);
    } else {
      map.set(key, mergeItemMetadata(existing, item));
    }
  };

  for (let i = 0; i < maxLen; i++) {
    add(a[i]);
    add(b[i]);
  }

  return Array.from(map.values()).slice(0, MAX_SAVED_ITEMS);
}

function parseStoredList(json: string | undefined, limit: number): MediaItem[] {
  if (!json) return [];
  try {
    return sanitizeMediaList(JSON.parse(json), limit);
  } catch {
    return [];
  }
}

function generateGroupId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function generateFourDigitCode(): string {
  const buf = new Uint32Array(1);
  crypto.getRandomValues(buf);
  return String(buf[0] % 10000).padStart(4, "0");
}

async function dbGetGroup(
  env: SyncEnv,
  groupId: string,
  useReplica = false
): Promise<SyncGroupRow | null> {
  const db = resolveSyncDb(env, useReplica);
  if (!db) {
    return getMemoryStore().groups.get(groupId) || null;
  }
  return db
    .prepare(
      "SELECT group_id, history_json, saved_json, paired, updated_at FROM sync_groups WHERE group_id = ?"
    )
    .bind(groupId)
    .first<SyncGroupRow>();
}

async function dbUpsertGroup(env: SyncEnv, row: SyncGroupRow): Promise<void> {
  const db = resolveSyncDb(env);
  if (!db) {
    getMemoryStore().groups.set(row.group_id, row);
    return;
  }
  await db
    .prepare(
      `INSERT INTO sync_groups (group_id, history_json, saved_json, paired, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(group_id) DO UPDATE SET
       history_json = excluded.history_json,
       saved_json = excluded.saved_json,
       paired = excluded.paired,
       updated_at = excluded.updated_at`
    )
    .bind(row.group_id, row.history_json, row.saved_json, row.paired, row.updated_at)
    .run();
}

async function dbDeleteExpiredCodes(env: SyncEnv, now: number): Promise<void> {
  const db = resolveSyncDb(env);
  if (!db) {
    const store = getMemoryStore();
    for (const [k, v] of store.codes.entries()) {
      if (v.expires_at <= now) store.codes.delete(k);
    }
    return;
  }
  await db.prepare("DELETE FROM sync_codes WHERE expires_at <= ?").bind(now).run();
}

async function dbDeleteStaleUnpairedGroups(env: SyncEnv, cutoff: number): Promise<void> {
  const db = resolveSyncDb(env);
  if (!db) {
    const store = getMemoryStore();
    for (const [k, v] of store.groups.entries()) {
      if (v.paired === 0 && v.updated_at <= cutoff) store.groups.delete(k);
    }
    return;
  }
  await db
    .prepare("DELETE FROM sync_groups WHERE paired = 0 AND updated_at <= ?")
    .bind(cutoff)
    .run();
}

async function dbGetCode(env: SyncEnv, code: string): Promise<SyncCodeRow | null> {
  const db = resolveSyncDb(env);
  if (!db) {
    return getMemoryStore().codes.get(code) || null;
  }
  return db
    .prepare("SELECT code, group_id, expires_at FROM sync_codes WHERE code = ?")
    .bind(code)
    .first<SyncCodeRow>();
}

async function dbGetActiveCodeForGroup(
  env: SyncEnv,
  groupId: string,
  now: number
): Promise<SyncCodeRow | null> {
  const db = resolveSyncDb(env);
  if (!db) {
    let best: SyncCodeRow | null = null;
    for (const row of getMemoryStore().codes.values()) {
      if (row.group_id === groupId && row.expires_at > now) {
        if (!best || row.expires_at > best.expires_at) {
          best = row;
        }
      }
    }
    return best;
  }
  return db
    .prepare(
      "SELECT code, group_id, expires_at FROM sync_codes WHERE group_id = ? AND expires_at > ? ORDER BY expires_at DESC LIMIT 1"
    )
    .bind(groupId, now)
    .first<SyncCodeRow>();
}

async function dbDeleteCode(env: SyncEnv, code: string): Promise<void> {
  const db = resolveSyncDb(env);
  if (!db) {
    getMemoryStore().codes.delete(code);
    return;
  }
  await db.prepare("DELETE FROM sync_codes WHERE code = ?").bind(code).run();
}

async function dbInsertUniqueCode(
  env: SyncEnv,
  groupId: string,
  expiresAt: number,
  now: number
): Promise<string> {
  const db = resolveSyncDb(env);
  for (let attempt = 0; attempt < 15; attempt++) {
    const code = generateFourDigitCode();
    if (!db) {
      const store = getMemoryStore();
      const existing = store.codes.get(code);
      if (!existing || existing.expires_at <= now) {
        store.codes.set(code, { code, group_id: groupId, expires_at: expiresAt });
        return code;
      }
      continue;
    }

    try {
      const inserted = await db
        .prepare(
          `INSERT INTO sync_codes (code, group_id, expires_at)
         VALUES (?, ?, ?)
         ON CONFLICT(code) DO UPDATE SET
           group_id = excluded.group_id,
           expires_at = excluded.expires_at
         WHERE sync_codes.expires_at <= ?
         RETURNING code`
        )
        .bind(code, groupId, expiresAt, now)
        .first<{ code: string }>();
      if (inserted?.code === code) {
        return code;
      }
    } catch (err) {
      if (err instanceof RemoteD1Error && (err.status === 429 || err.status === 503)) {
        throw err;
      }
      // Retry if another concurrent request holds an active 4-digit code
    }
  }
  throw new Error("Unable to allocate unique 4-digit pairing code");
}

export interface SyncHandlerResult {
  status: number;
  body: Record<string, unknown>;
}

const REUSABLE_CODE_MIN_TTL_MS = 15_000;

export async function handleCreateSyncCode(
  env: SyncEnv,
  rawBody: unknown,
  waitUntil?: (promise: Promise<unknown>) => void
): Promise<SyncHandlerResult> {
  const body = (rawBody && typeof rawBody === "object" ? rawBody : {}) as {
    groupId?: unknown;
    history?: unknown;
    saved?: unknown;
  };

  const now = Date.now();
  let expiresAt = now + PAIRING_CODE_TTL_MS;
  const incomingHistory = sanitizeMediaList(body.history, MAX_HISTORY_ITEMS);
  const incomingSaved = sanitizeMediaList(body.saved, MAX_SAVED_ITEMS);
  const rawGroupId =
    typeof body.groupId === "string" ? body.groupId.trim() : "";
  const requestedGroupId = GROUP_ID_RE.test(rawGroupId) ? rawGroupId : "";

  // Fail fast if sync storage is unavailable before building cleanup work
  resolveSyncDb(env);

  if (now - lastSyncCleanupAt >= CLEANUP_INTERVAL_MS) {
    lastSyncCleanupAt = now;
    const cleanupPromise = Promise.allSettled([
      dbDeleteExpiredCodes(env, now),
      dbDeleteStaleUnpairedGroups(env, now - UNPAIRED_GROUP_TTL_MS),
    ]);
    if (waitUntil) {
      try {
        waitUntil(cleanupPromise);
      } catch {}
    } else {
      await cleanupPromise;
    }
  }

  const prevRow: SyncGroupRow | null = requestedGroupId
    ? await dbGetGroup(env, requestedGroupId)
    : null;

  let row: SyncGroupRow;
  let payloadUnchanged = false;

  if (prevRow) {
    const mergedHistory = mergeHistoryItems(
      parseStoredList(prevRow.history_json, MAX_HISTORY_ITEMS),
      incomingHistory
    );
    const mergedSaved = mergeSavedItems(
      parseStoredList(prevRow.saved_json, MAX_SAVED_ITEMS),
      incomingSaved
    );
    const mergedHistoryJson = JSON.stringify(mergedHistory);
    const mergedSavedJson = JSON.stringify(mergedSaved);
    payloadUnchanged =
      prevRow.history_json === mergedHistoryJson &&
      prevRow.saved_json === mergedSavedJson;
    row = {
      group_id: prevRow.group_id,
      history_json: mergedHistoryJson,
      saved_json: mergedSavedJson,
      paired: prevRow.paired,
      updated_at: now,
    };
  } else {
    row = {
      group_id: requestedGroupId || generateGroupId(),
      history_json: JSON.stringify(incomingHistory),
      saved_json: JSON.stringify(incomingSaved),
      paired: 0,
      updated_at: now,
    };
  }

  const existingCode = prevRow
    ? await dbGetActiveCodeForGroup(env, row.group_id, now)
    : null;
  const reuseExisting = Boolean(
    existingCode && existingCode.expires_at - now > REUSABLE_CODE_MIN_TTL_MS
  );

  if (!payloadUnchanged || !reuseExisting) {
    await dbUpsertGroup(env, row);
  }

  let code: string;
  if (reuseExisting && existingCode) {
    code = existingCode.code;
    expiresAt = existingCode.expires_at;
  } else {
    code = await dbInsertUniqueCode(env, row.group_id, expiresAt, now);
  }

  return {
    status: 200,
    body: {
      ok: true,
      code,
      groupId: row.group_id,
      expiresAt,
      paired: Boolean(row.paired),
    },
  };
}

export async function handlePairSyncCode(
  env: SyncEnv,
  rawBody: unknown
): Promise<SyncHandlerResult> {
  const body = (rawBody && typeof rawBody === "object" ? rawBody : {}) as {
    code?: unknown;
    history?: unknown;
    saved?: unknown;
  };

  const code = String(body.code || "").replace(/\D/g, "");
  if (!/^\d{4}$/.test(code)) {
    return {
      status: 400,
      body: { ok: false, error: "Please enter a valid 4-digit code." },
    };
  }

  const now = Date.now();
  const codeRow = await dbGetCode(env, code);
  if (!codeRow || codeRow.expires_at <= now) {
    if (codeRow) {
      await dbDeleteCode(env, code);
    }
    return {
      status: 400,
      body: { ok: false, error: "Code is invalid or has expired." },
    };
  }

  const targetRow = await dbGetGroup(env, codeRow.group_id);
  if (!targetRow) {
    await dbDeleteCode(env, code);
    return {
      status: 404,
      body: { ok: false, error: "Sync session not found." },
    };
  }

  const existingHistory = parseStoredList(targetRow.history_json, MAX_HISTORY_ITEMS);
  const existingSaved = parseStoredList(targetRow.saved_json, MAX_SAVED_ITEMS);
  const incomingHistory = sanitizeMediaList(body.history, MAX_HISTORY_ITEMS);
  const incomingSaved = sanitizeMediaList(body.saved, MAX_SAVED_ITEMS);

  const mergedHistory = mergeHistoryItems(existingHistory, incomingHistory);
  const mergedSaved = mergeSavedItems(existingSaved, incomingSaved);

  const updatedRow: SyncGroupRow = {
    group_id: targetRow.group_id,
    history_json: JSON.stringify(mergedHistory),
    saved_json: JSON.stringify(mergedSaved),
    paired: 1,
    updated_at: now,
  };

  await dbUpsertGroup(env, updatedRow);
  await dbDeleteCode(env, code);

  return {
    status: 200,
    body: {
      ok: true,
      groupId: updatedRow.group_id,
      paired: true,
      history: mergedHistory,
      saved: mergedSaved,
      updatedAt: now,
    },
  };
}

export async function handleGetSyncState(
  env: SyncEnv,
  groupIdRaw: string,
  sinceRaw?: string | null
): Promise<SyncHandlerResult> {
  const groupId = String(groupIdRaw || "").trim();
  if (!groupId) {
    return { status: 400, body: { ok: false, error: "Missing groupId" } };
  }

  const row = await dbGetGroup(env, groupId, true);
  if (!row) {
    return { status: 404, body: { ok: false, error: "Sync group not found" } };
  }

  const since = sinceRaw ? Number(sinceRaw) : 0;
  if (Number.isFinite(since) && since > 0 && row.updated_at <= since) {
    return {
      status: 200,
      body: {
        ok: true,
        unchanged: true,
        groupId: row.group_id,
        paired: Boolean(row.paired),
        updatedAt: row.updated_at,
      },
    };
  }

  return {
    status: 200,
    body: {
      ok: true,
      unchanged: false,
      groupId: row.group_id,
      paired: Boolean(row.paired),
      history: parseStoredList(row.history_json, MAX_HISTORY_ITEMS),
      saved: parseStoredList(row.saved_json, MAX_SAVED_ITEMS),
      updatedAt: row.updated_at,
    },
  };
}

export async function handleUpdateSyncState(
  env: SyncEnv,
  rawBody: unknown
): Promise<SyncHandlerResult> {
  const body = (rawBody && typeof rawBody === "object" ? rawBody : {}) as {
    groupId?: unknown;
    history?: unknown;
    saved?: unknown;
    historyMode?: unknown;
    savedMode?: unknown;
  };

  const groupId = typeof body.groupId === "string" ? body.groupId.trim() : "";
  if (!groupId || !GROUP_ID_RE.test(groupId)) {
    return { status: 400, body: { ok: false, error: "Invalid or missing groupId" } };
  }

  const row = await dbGetGroup(env, groupId);

  let nextHistory = row
    ? parseStoredList(row.history_json, MAX_HISTORY_ITEMS)
    : [];
  let nextSaved = row
    ? parseStoredList(row.saved_json, MAX_SAVED_ITEMS)
    : [];

  if (body.history !== undefined) {
    const incoming = sanitizeMediaList(body.history, MAX_HISTORY_ITEMS);
    nextHistory =
      body.historyMode === "replace"
        ? incoming
        : mergeHistoryItems(nextHistory, incoming);
  }

  if (body.saved !== undefined) {
    const incoming = sanitizeMediaList(body.saved, MAX_SAVED_ITEMS);
    nextSaved =
      body.savedMode === "replace"
        ? incoming
        : mergeSavedItems(incoming, nextSaved);
  }

  const now = Date.now();
  const updatedRow: SyncGroupRow = {
    group_id: row ? row.group_id : groupId,
    history_json: JSON.stringify(nextHistory),
    saved_json: JSON.stringify(nextSaved),
    paired: row ? row.paired : 1,
    updated_at: now,
  };

  await dbUpsertGroup(env, updatedRow);

  return {
    status: 200,
    body: {
      ok: true,
      groupId: updatedRow.group_id,
      paired: Boolean(updatedRow.paired),
      history: nextHistory,
      saved: nextSaved,
      updatedAt: now,
    },
  };
}
