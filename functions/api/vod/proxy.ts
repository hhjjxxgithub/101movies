import {
  buildForbiddenResponse,
  evaluateSameOriginGuard,
} from "../../_shared/apiGuard";
import { handleVodProxyRequest } from "../../_shared/vodProxy";

export const onRequestGet: PagesFunction = async (context) => {
  const reqUrl = new URL(context.request.url);
  const guard = evaluateSameOriginGuard(context.request, reqUrl, true);
  if (!guard.allowed) {
    return buildForbiddenResponse(reqUrl);
  }
  return handleVodProxyRequest({
    targetUrl: reqUrl.searchParams.get("url") || "",
    reqOrigin: reqUrl.origin,
    allowedCorsOrigin: guard.corsOrigin,
    rangeHeader: context.request.headers.get("Range"),
    mode: reqUrl.searchParams.get("mode") === "full" ? "full" : "manifest",
  });
};
