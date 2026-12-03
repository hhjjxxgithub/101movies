import type { D1DatabaseLike, D1PreparedStatementLike } from "./syncService";

export interface RemoteD1Config {
  accountId: string;
  databaseId: string;
  apiToken: string;
}

export class RemoteD1Error extends Error {
  readonly status: number;

  constructor(message: string, status = 502) {
    super(message);
    this.name = "RemoteD1Error";
    this.status = status;
  }
}

export class SyncStorageUnavailableError extends Error {
  readonly status = 503;

  constructor(message = "Sync storage is not configured") {
    super(message);
    this.name = "SyncStorageUnavailableError";
  }
}

const ACCOUNT_ID_RE = /^[a-f0-9]{16,64}$/i;
const UUID_RE = /^[a-f0-9-]{32,64}$/i;
const REMOTE_D1_TIMEOUT_MS = 8_000;

export function getRemoteD1Config(
  env?: Record<string, unknown>
): RemoteD1Config | null {
  if (!env) return null;
  const accountId =
    typeof env.REMOTE_D1_ACCOUNT_ID === "string"
      ? env.REMOTE_D1_ACCOUNT_ID.trim()
      : "";
  const databaseId =
    typeof env.REMOTE_D1_DATABASE_ID === "string"
      ? env.REMOTE_D1_DATABASE_ID.trim()
      : "";
  const apiToken =
    typeof env.REMOTE_D1_API_TOKEN === "string"
      ? env.REMOTE_D1_API_TOKEN.trim()
      : "";

  if (!accountId || !databaseId || !apiToken) {
    return null;
  }
  if (!ACCOUNT_ID_RE.test(accountId) || !UUID_RE.test(databaseId)) {
    return null;
  }
  return { accountId, databaseId, apiToken };
}

interface D1RestStatementResult<T = Record<string, unknown>> {
  results?: T[];
  success?: boolean;
  meta?: unknown;
}

interface D1RestApiResponse<T = Record<string, unknown>> {
  success?: boolean;
  errors?: Array<{ code?: number; message?: string }>;
  result?: D1RestStatementResult<T>[];
}

async function executeRemoteD1Query<T = Record<string, unknown>>(
  config: RemoteD1Config,
  sql: string,
  params: unknown[]
): Promise<D1RestStatementResult<T>> {
  const endpoint = `https://api.cloudflare.com/client/v4/accounts/${config.accountId}/d1/database/${config.databaseId}/query`;
  const normalizedParams = params.map((v) => (v === undefined ? null : v));

  let res: Response;
  try {
    res = await fetch(endpoint, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.apiToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        sql,
        params: normalizedParams,
      }),
      signal: AbortSignal.timeout(REMOTE_D1_TIMEOUT_MS),
    });
  } catch (err: any) {
    const msg =
      err?.name === "TimeoutError" || err?.name === "AbortError"
        ? "Remote D1 API timeout"
        : `Remote D1 API request failed: ${err?.message || "network error"}`;
    throw new RemoteD1Error(msg, 503);
  }

  let data: D1RestApiResponse<T> | null = null;
  try {
    data = (await res.json()) as D1RestApiResponse<T>;
  } catch {
    data = null;
  }

  if (!res.ok || !data || data.success !== true) {
    const apiErrMsg =
      data?.errors
        ?.map((e) => e?.message)
        .filter(Boolean)
        .join("; ") || `Remote D1 API HTTP ${res.status}`;
    const mappedStatus =
      res.status === 429
        ? 429
        : res.status === 503 || res.status === 504 || res.status >= 520
        ? 503
        : 502;
    throw new RemoteD1Error(apiErrMsg, mappedStatus);
  }

  const firstStmt = Array.isArray(data.result) ? data.result[0] : undefined;
  if (!firstStmt || firstStmt.success === false) {
    throw new RemoteD1Error("Remote D1 query did not succeed", 502);
  }

  return firstStmt;
}

export function createRemoteD1Database(
  config: RemoteD1Config
): D1DatabaseLike {
  const makeStatement = (
    sql: string,
    boundParams: unknown[]
  ): D1PreparedStatementLike => ({
    bind(...values: unknown[]): D1PreparedStatementLike {
      return makeStatement(sql, values);
    },
    async first<T = Record<string, unknown>>(
      colName?: string
    ): Promise<T | null> {
      const stmt = await executeRemoteD1Query<Record<string, unknown>>(
        config,
        sql,
        boundParams
      );
      const rows = Array.isArray(stmt.results) ? stmt.results : [];
      if (rows.length === 0) return null;
      const firstRow = rows[0];
      if (colName) {
        return (firstRow?.[colName] as T | undefined) ?? null;
      }
      return (firstRow as T) ?? null;
    },
    async run(): Promise<{ success: boolean; meta?: unknown }> {
      const stmt = await executeRemoteD1Query(config, sql, boundParams);
      return {
        success: stmt.success !== false,
        meta: stmt.meta,
      };
    },
    async all<T = Record<string, unknown>>(): Promise<{ results?: T[] }> {
      const stmt = await executeRemoteD1Query<T>(config, sql, boundParams);
      return {
        results: Array.isArray(stmt.results) ? stmt.results : [],
      };
    },
  });

  return {
    prepare(query: string): D1PreparedStatementLike {
      return makeStatement(query, []);
    },
  };
}
