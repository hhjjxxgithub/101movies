import type { DanmakuTuple } from "../types";

export const DANMAKU_STORAGE_KEY = "danmaku_enabled";

const UNSUPPORTED_UA_RE =
  /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini|Mobile|Tablet|Silk|Kindle|Tizen|Web0S|WebOS|SmartTV|SMART-TV|BRAVIA|AFT|FireTV|Roku|Viera|NetCast|HbbTV|AppleTV|Xbox|PlayStation|Nintendo|CrKey/i;

const DANMAKU_FONT_FAMILY =
  '"PingFang SC", "Hiragino Sans GB", "Microsoft YaHei UI", "Microsoft YaHei", "Noto Sans SC", system-ui, -apple-system, sans-serif';
const SCROLL_LANE_GAP_PX = 28;
const TOP_PIN_DURATION_SEC = 4.0;
const MAX_TOP_PIN_LANES = 3;

/**
 * Checks whether desktop read-only 2D Canvas danmaku should be offered.
 * Excludes phones, tablets, touch devices, and Smart TVs/Tizen.
 */
export function isDesktopDanmakuSupported(): boolean {
  if (typeof window === "undefined" || typeof document === "undefined") {
    return false;
  }
  if (
    !("AbortController" in window) ||
    !("Promise" in window) ||
    typeof HTMLCanvasElement === "undefined" ||
    document.documentElement.classList.contains("no-focus-visible")
  ) {
    return false;
  }

  const ua = typeof navigator !== "undefined" ? navigator.userAgent || "" : "";
  if (UNSUPPORTED_UA_RE.test(ua)) {
    return false;
  }

  if (typeof window.matchMedia === "function") {
    const fineHover = window.matchMedia("(hover: hover) and (pointer: fine)").matches;
    const coarsePointer = window.matchMedia("(pointer: coarse)").matches;
    if (!fineHover || coarsePointer) {
      return false;
    }
  } else if (typeof navigator !== "undefined" && navigator.maxTouchPoints > 0) {
    return false;
  }

  return true;
}

export function readDanmakuPreference(): boolean {
  if (typeof window === "undefined") return false;
  try {
    return window.localStorage?.getItem(DANMAKU_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

export function writeDanmakuPreference(enabled: boolean): void {
  if (typeof window === "undefined") return;
  try {
    if (enabled) {
      window.localStorage?.setItem(DANMAKU_STORAGE_KEY, "1");
    } else {
      window.localStorage?.removeItem(DANMAKU_STORAGE_KEY);
    }
  } catch {}
}

interface ActiveScrollItem {
  text: string;
  color: string;
  lane: number;
  width: number;
  startTime: number;
  duration: number;
}

interface ActiveTopItem {
  text: string;
  color: string;
  lane: number;
  startTime: number;
  endTime: number;
}

interface VideoRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface DanmakuOverlayOptions {
  container: HTMLElement;
  video: HTMLVideoElement;
  initialEnabled?: boolean;
}

export interface DanmakuOverlayController {
  setEnabled: (enabled: boolean) => void;
  setComments: (comments: DanmakuTuple[]) => void;
  clear: () => void;
  destroy: () => void;
}

function lowerBoundByTime(comments: DanmakuTuple[], targetSec: number): number {
  let lo = 0;
  let hi = comments.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (comments[mid][0] < targetSec) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * Pure Canvas 2D danmaku renderer layered inside `.player-video-wrap` (`z-index: 3`).
 * Renders only in the upper ~45% of the video rectangle to avoid bottom controls and subtitles.
 */
export function createDanmakuOverlay(
  options: DanmakuOverlayOptions
): DanmakuOverlayController {
  const { container, video } = options;
  const ac = new AbortController();
  const { signal } = ac;

  const canvas = document.createElement("canvas");
  canvas.className = "player-danmaku-canvas";
  canvas.setAttribute("aria-hidden", "true");
  container.appendChild(canvas);

  const ctx = canvas.getContext("2d");

  let enabled = Boolean(options.initialEnabled);
  let destroyed = false;
  let comments: DanmakuTuple[] = [];
  let nextIndex = 0;

  let activeScroll: ActiveScrollItem[] = [];
  let activeTop: ActiveTopItem[] = [];
  let scrollLaneTail: (ActiveScrollItem | null)[] = [];
  let topLaneBusyUntil: number[] = [];

  let cssWidth = 0;
  let cssHeight = 0;
  let dpr = 1;
  let rafId: number | null = null;
  let resizeObserver: ResizeObserver | null = null;

  let lastFrameWallMs = 0;
  let lastVideoTime = -1;
  let simTime = 0;

  const getVideoRect = (): VideoRect => {
    const cw = cssWidth;
    const ch = cssHeight;
    if (cw <= 0 || ch <= 0) {
      return { x: 0, y: 0, w: 0, h: 0 };
    }
    const vw = video.videoWidth;
    const vh = video.videoHeight;
    if (vw > 0 && vh > 0) {
      const scale = Math.min(cw / vw, ch / vh);
      const w = vw * scale;
      const h = vh * scale;
      return {
        x: (cw - w) / 2,
        y: (ch - h) / 2,
        w,
        h,
      };
    }
    return { x: 0, y: 0, w: cw, h: ch };
  };

  const computeFontSize = (rectHeight: number): number => {
    return Math.max(17, Math.min(24, Math.round(rectHeight * 0.033)));
  };

  const clearCanvasPixels = () => {
    if (!ctx) return;
    if (cssWidth > 0 && cssHeight > 0) {
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, cssWidth, cssHeight);
    } else {
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, canvas.width, canvas.height);
    }
  };

  const shrinkIdleCanvas = () => {
    cssWidth = 0;
    cssHeight = 0;
    if (canvas.width !== 1 || canvas.height !== 1) {
      canvas.width = 1;
      canvas.height = 1;
    }
    ctx?.setTransform(1, 0, 0, 1, 0, 0);
    ctx?.clearRect(0, 0, 1, 1);
  };

  const resetActiveState = () => {
    activeScroll = [];
    activeTop = [];
    scrollLaneTail = [];
    topLaneBusyUntil = [];
  };

  const stopRaf = () => {
    if (rafId !== null) {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    lastFrameWallMs = 0;
  };

  const resizeCanvas = () => {
    if (destroyed) return;
    const rect = container.getBoundingClientRect();
    const w = Math.max(0, Math.round(rect.width));
    const h = Math.max(0, Math.round(rect.height));
    const nextDpr = Math.min(window.devicePixelRatio || 1, 2);
    if (w !== cssWidth || h !== cssHeight || nextDpr !== dpr) {
      cssWidth = w;
      cssHeight = h;
      dpr = nextDpr;
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
    }
  };

  const trySpawnComment = (entry: DanmakuTuple, rect: VideoRect, fontSize: number) => {
    if (!ctx || rect.w <= 0 || rect.h <= 0) return;

    const lineHeight = Math.round(fontSize * 1.32);
    const areaTop = rect.y + Math.max(10, Math.round(rect.h * 0.025));
    const areaBottom = rect.y + Math.floor(rect.h * 0.45);
    const numScrollLanes = Math.max(2, Math.floor((areaBottom - areaTop) / lineHeight));

    const timeSec = entry[0];
    const mode = entry[1];
    const color = entry[2];
    const text = entry[3];

    if (mode === 5) {
      const topLimit = Math.min(MAX_TOP_PIN_LANES, numScrollLanes);
      for (let lane = 0; lane < topLimit; lane++) {
        const busyUntil = topLaneBusyUntil[lane] ?? -Infinity;
        if (timeSec >= busyUntil) {
          const item: ActiveTopItem = {
            text,
            color,
            lane,
            startTime: timeSec,
            endTime: timeSec + TOP_PIN_DURATION_SEC,
          };
          topLaneBusyUntil[lane] = item.endTime;
          activeTop.push(item);
          return;
        }
      }
      return;
    }

    ctx.font = `400 ${fontSize}px ${DANMAKU_FONT_FAMILY}`;
    const width = Math.ceil(ctx.measureText(text).width);
    const duration = Math.max(7.2, Math.min(9.8, 7.5 + (rect.w / 1600) * 1.8));
    const speed = (rect.w + width) / duration;
    const rightEdge = rect.x + rect.w;

    for (let lane = 0; lane < numScrollLanes; lane++) {
      const prev = scrollLaneTail[lane];
      if (!prev || timeSec >= prev.startTime + prev.duration) {
        const item: ActiveScrollItem = {
          text,
          color,
          lane,
          width,
          startTime: timeSec,
          duration,
        };
        scrollLaneTail[lane] = item;
        activeScroll.push(item);
        return;
      }

      const prevSpeed = (rect.w + prev.width) / prev.duration;
      const prevX = rightEdge - (timeSec - prev.startTime) * prevSpeed;
      const prevRight = prevX + prev.width;
      if (prevRight > rightEdge - SCROLL_LANE_GAP_PX) {
        continue;
      }

      // Ensure a faster new comment will not catch up to the previous one before it exits
      const remaining = prev.startTime + prev.duration - timeSec;
      const minDistance = remaining * Math.max(0, speed - prevSpeed) + SCROLL_LANE_GAP_PX;
      if (rightEdge - prevRight >= minDistance) {
        const item: ActiveScrollItem = {
          text,
          color,
          lane,
          width,
          startTime: timeSec,
          duration,
        };
        scrollLaneTail[lane] = item;
        activeScroll.push(item);
        return;
      }
    }
  };

  const renderAtTime = (currentSec: number) => {
    if (!ctx || destroyed) return;
    if (!enabled || comments.length === 0 || cssWidth <= 0 || cssHeight <= 0) {
      clearCanvasPixels();
      return;
    }

    const rect = getVideoRect();
    if (rect.w <= 0 || rect.h <= 0) {
      clearCanvasPixels();
      return;
    }

    const fontSize = computeFontSize(rect.h);
    const lineHeight = Math.round(fontSize * 1.32);
    const areaTop = rect.y + Math.max(10, Math.round(rect.h * 0.025));

    while (nextIndex < comments.length && comments[nextIndex][0] <= currentSec) {
      const entry = comments[nextIndex];
      nextIndex++;
      // Skip comments too far in the past if playback jumped ahead slightly
      if (currentSec - entry[0] <= 2.5) {
        trySpawnComment(entry, rect, fontSize);
      }
    }

    // Prune expired items
    if (activeScroll.length > 0) {
      activeScroll = activeScroll.filter(
        (item) => currentSec >= item.startTime && currentSec < item.startTime + item.duration
      );
    }
    if (activeTop.length > 0) {
      activeTop = activeTop.filter(
        (item) => currentSec >= item.startTime && currentSec < item.endTime
      );
    }

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cssWidth, cssHeight);
    if (activeScroll.length === 0 && activeTop.length === 0) return;

    ctx.save();
    ctx.beginPath();
    ctx.rect(rect.x, rect.y, rect.w, rect.h);
    ctx.clip();

    ctx.font = `400 ${fontSize}px ${DANMAKU_FONT_FAMILY}`;
    ctx.textBaseline = "top";
    ctx.lineJoin = "round";
    ctx.miterLimit = 2;
    ctx.lineWidth = Math.max(1.2, fontSize * 0.065);
    ctx.strokeStyle = "rgba(0, 0, 0, 0.52)";
    ctx.globalAlpha = 0.88;

    const drawDanmakuText = (text: string, x: number, y: number, color: string) => {
      ctx.shadowBlur = 0;
      ctx.shadowOffsetX = 0;
      ctx.shadowOffsetY = 0;
      ctx.strokeText(text, x, y);
      ctx.shadowColor = "rgba(0, 0, 0, 0.65)";
      ctx.shadowBlur = 2;
      ctx.shadowOffsetY = 1;
      ctx.fillStyle = color;
      ctx.fillText(text, x, y);
    };

    ctx.textAlign = "left";
    const rightEdge = rect.x + rect.w;
    for (let i = 0; i < activeScroll.length; i++) {
      const item = activeScroll[i];
      const speed = (rect.w + item.width) / item.duration;
      const x = rightEdge - (currentSec - item.startTime) * speed;
      const y = areaTop + item.lane * lineHeight;
      drawDanmakuText(item.text, x, y, item.color);
    }

    if (activeTop.length > 0) {
      ctx.textAlign = "center";
      const centerX = rect.x + rect.w / 2;
      for (let i = 0; i < activeTop.length; i++) {
        const item = activeTop[i];
        const y = areaTop + item.lane * lineHeight;
        drawDanmakuText(item.text, centerX, y, item.color);
      }
    }

    ctx.shadowBlur = 0;
    ctx.shadowOffsetY = 0;
    ctx.restore();
  };

  const syncFromVideoTime = (targetSec: number) => {
    resetActiveState();
    simTime = Math.max(0, targetSec);
    lastVideoTime = video.currentTime || 0;
    lastFrameWallMs = 0;
    nextIndex = lowerBoundByTime(comments, Math.max(0, simTime - 0.5));
    if (enabled && cssWidth > 0 && cssHeight > 0) {
      renderAtTime(simTime);
    } else {
      clearCanvasPixels();
    }
  };

  const tick = (nowMs: number) => {
    rafId = null;
    if (destroyed || !enabled || comments.length === 0 || video.paused || video.ended) {
      return;
    }

    if (video.readyState < 3) {
      lastFrameWallMs = 0;
      rafId = requestAnimationFrame(tick);
      return;
    }

    const rawVt = video.currentTime || 0;
    if (Math.abs(rawVt - lastVideoTime) > 0.0001) {
      if (Math.abs(rawVt - simTime) > 0.25) {
        simTime = rawVt;
      } else {
        simTime = Math.max(simTime, rawVt);
      }
      lastVideoTime = rawVt;
    } else if (lastFrameWallMs > 0) {
      const dt = Math.min(0.05, Math.max(0, (nowMs - lastFrameWallMs) / 1000));
      const rate = Number.isFinite(video.playbackRate) && video.playbackRate > 0 ? video.playbackRate : 1;
      simTime = Math.min(rawVt + 0.12, simTime + dt * rate);
    }
    lastFrameWallMs = nowMs;

    renderAtTime(simTime);
    rafId = requestAnimationFrame(tick);
  };

  const updatePlaybackLoop = () => {
    if (destroyed) return;
    if (!enabled) {
      stopRaf();
      shrinkIdleCanvas();
      return;
    }
    if (comments.length === 0) {
      stopRaf();
      clearCanvasPixels();
      return;
    }
    if (video.paused || video.ended) {
      stopRaf();
      renderAtTime(video.currentTime || simTime);
      return;
    }
    if (rafId === null) {
      lastFrameWallMs = 0;
      lastVideoTime = video.currentTime || 0;
      rafId = requestAnimationFrame(tick);
    }
  };

  if (enabled) {
    resizeCanvas();
  } else {
    shrinkIdleCanvas();
  }

  if (typeof ResizeObserver !== "undefined") {
    resizeObserver = new ResizeObserver(() => {
      if (!enabled) return;
      resizeCanvas();
      if (video.paused || video.ended) {
        renderAtTime(video.currentTime || simTime);
      }
    });
    resizeObserver.observe(container);
  }

  const handleResizeOrFs = () => {
    if (!enabled) return;
    resizeCanvas();
    if (video.paused || video.ended) {
      renderAtTime(video.currentTime || simTime);
    }
  };

  window.addEventListener("resize", handleResizeOrFs, { signal });
  document.addEventListener("fullscreenchange", handleResizeOrFs, { signal });
  document.addEventListener("webkitfullscreenchange", handleResizeOrFs, { signal });

  video.addEventListener("loadedmetadata", handleResizeOrFs, { signal });
  video.addEventListener("resize", handleResizeOrFs, { signal });
  video.addEventListener(
    "play",
    () => {
      if (!enabled) return;
      if (Math.abs((video.currentTime || 0) - simTime) > 0.6) {
        syncFromVideoTime(video.currentTime || 0);
      }
      updatePlaybackLoop();
    },
    { signal }
  );
  video.addEventListener("pause", updatePlaybackLoop, { signal });
  video.addEventListener("ended", updatePlaybackLoop, { signal });
  video.addEventListener(
    "seeked",
    () => {
      if (!enabled) return;
      syncFromVideoTime(video.currentTime || 0);
      updatePlaybackLoop();
    },
    { signal }
  );
  video.addEventListener(
    "ratechange",
    () => {
      lastFrameWallMs = 0;
    },
    { signal }
  );

  return {
    setEnabled(nextEnabled: boolean) {
      if (destroyed) return;
      const flag = Boolean(nextEnabled);
      if (flag === enabled) return;
      enabled = flag;
      if (!enabled) {
        stopRaf();
        resetActiveState();
        shrinkIdleCanvas();
      } else {
        resizeCanvas();
        syncFromVideoTime(video.currentTime || 0);
        updatePlaybackLoop();
      }
    },
    setComments(nextComments: DanmakuTuple[]) {
      if (destroyed) return;
      comments = Array.isArray(nextComments) ? nextComments : [];
      if (enabled) {
        resizeCanvas();
        syncFromVideoTime(video.currentTime || 0);
        updatePlaybackLoop();
      }
    },
    clear() {
      comments = [];
      resetActiveState();
      clearCanvasPixels();
      stopRaf();
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      stopRaf();
      ac.abort();
      resizeObserver?.disconnect();
      resizeObserver = null;
      comments = [];
      resetActiveState();
      canvas.remove();
    },
  };
}
