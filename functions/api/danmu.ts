import { fetchDanmuForMedia, getDanmuApiUrl } from "../_shared/danmuService";

function parsePositiveInt(raw: string | null): number | undefined {
  if (!raw) return undefined;
  const n = parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

export const onRequestGet: PagesFunction = async (context) => {
  const url = new URL(context.request.url);
  const type: "movie" | "tv" =
    url.searchParams.get("type") === "tv" ? "tv" : "movie";
  const title = url.searchParams.get("title")?.trim() || undefined;
  const enTitle = url.searchParams.get("enTitle")?.trim() || undefined;
  const year = url.searchParams.get("year")?.trim() || undefined;
  const season = parsePositiveInt(url.searchParams.get("season"));
  const episode = parsePositiveInt(url.searchParams.get("episode"));

  const danmuApiUrl = getDanmuApiUrl(context.env as Record<string, any>);
  if (!danmuApiUrl) {
    return Response.json(
      { comments: [] },
      { headers: { "Cache-Control": "public, max-age=120, s-maxage=300" } }
    );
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
    return Response.json(data, {
      headers: { "Cache-Control": cacheControl },
    });
  } catch (err) {
    console.error("Failed to fetch danmu:", err);
    return Response.json(
      { comments: [] },
      { headers: { "Cache-Control": "no-store" } }
    );
  }
};
