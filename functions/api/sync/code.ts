import { isLocalDevHost } from "../../_shared/apiGuard";
import {
  getSyncErrorStatus,
  handleCreateSyncCode,
  type SyncEnv,
} from "../../_shared/syncService";

export const onRequestPost: PagesFunction<SyncEnv> = async (context) => {
  try {
    const url = new URL(context.request.url);
    const body = await context.request.json().catch(() => ({}));
    const syncEnv: SyncEnv = {
      ...context.env,
      allowMemoryFallback: isLocalDevHost(url),
    };
    const result = await handleCreateSyncCode(
      syncEnv,
      body,
      context.waitUntil?.bind(context)
    );
    return Response.json(result.body, {
      status: result.status,
      headers: { "Cache-Control": "no-store" },
    });
  } catch (err: any) {
    console.error("Failed to create sync code:", err);
    const status = getSyncErrorStatus(err);
    return Response.json(
      {
        ok: false,
        error: err?.message || "Failed to generate pairing code",
        ...(status === 503 || status === 429 ? { syncUnavailable: true } : {}),
      },
      { status, headers: { "Cache-Control": "no-store" } }
    );
  }
};
