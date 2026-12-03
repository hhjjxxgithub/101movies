import { isLocalDevHost } from "../../_shared/apiGuard";
import {
  getSyncErrorStatus,
  handleGetSyncState,
  handleUpdateSyncState,
  type SyncEnv,
} from "../../_shared/syncService";

export const onRequestGet: PagesFunction<SyncEnv> = async (context) => {
  try {
    const url = new URL(context.request.url);
    const groupId = url.searchParams.get("groupId") || "";
    const since = url.searchParams.get("since");
    const syncEnv: SyncEnv = {
      ...context.env,
      allowMemoryFallback: isLocalDevHost(url),
    };
    const result = await handleGetSyncState(syncEnv, groupId, since);
    return Response.json(result.body, {
      status: result.status,
      headers: { "Cache-Control": "no-store" },
    });
  } catch (err: any) {
    console.error("Failed to fetch sync state:", err);
    const status = getSyncErrorStatus(err);
    return Response.json(
      {
        ok: false,
        error: err?.message || "Failed to load sync state",
        ...(status === 503 || status === 429 ? { syncUnavailable: true } : {}),
      },
      { status, headers: { "Cache-Control": "no-store" } }
    );
  }
};

export const onRequestPost: PagesFunction<SyncEnv> = async (context) => {
  try {
    const url = new URL(context.request.url);
    const body = await context.request.json().catch(() => ({}));
    const syncEnv: SyncEnv = {
      ...context.env,
      allowMemoryFallback: isLocalDevHost(url),
    };
    const result = await handleUpdateSyncState(syncEnv, body);
    return Response.json(result.body, {
      status: result.status,
      headers: { "Cache-Control": "no-store" },
    });
  } catch (err: any) {
    console.error("Failed to update sync state:", err);
    const status = getSyncErrorStatus(err);
    return Response.json(
      {
        ok: false,
        error: err?.message || "Failed to update sync state",
        ...(status === 503 || status === 429 ? { syncUnavailable: true } : {}),
      },
      { status, headers: { "Cache-Control": "no-store" } }
    );
  }
};
