import type HlsType from "hls.js";
import {
  activateBackupApi,
  buildVodProxyUrl,
  getBackupVodProxyUrl,
  isBackupApiActive,
  isManifestOnlyBackupActive,
} from "../api";
import { stripM3u8Ads } from "../m3u8Filter";
import type { DanmakuTuple } from "../types";
import {
  createDanmakuOverlay,
  DanmakuOverlayController,
  isDesktopDanmakuSupported,
} from "./DanmakuOverlay";
import {
  createPlayerControls,
  PlayerControlsController,
} from "./PlayerControls";
import {
  createVideoUpscaler,
  isDesktopUpscaleSupported,
  VideoUpscalerController,
} from "./VideoUpscaler";

declare global {
  interface Window {
    Hls?: typeof HlsType;
  }
}

// NOTE: DO NOT statically import hls.js into the main IIFE (~160 KiB gzip savings on browse pages).
// Keep on-demand script loading, and keep iOS Safari on native HLS via hasStandardMSE().
const HLS_SCRIPT_URL = "/vendor/hls.light-1.7.4.min.js";
let hlsLoadPromise: Promise<typeof HlsType | null> | null = null;

export function normalizeStreamUrl(rawUrl: string): string {
  const trimmed = String(rawUrl || "").trim();
  if (!trimmed) return trimmed;
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      return new URL(trimmed).toString();
    } catch {
      return trimmed;
    }
  }
  return trimmed;
}

function hasStandardMSE(): boolean {
  return (
    typeof window !== "undefined" &&
    (typeof (window as any).MediaSource === "function" ||
      typeof (window as any).WebKitMediaSource === "function")
  );
}

/**
 * Wraps Hls.js's built-in playlist loader via ES5-safe composition (no `class extends`)
 * so Samsung Tizen 4.0 / Chromium 56 works cleanly with the ES5 light bundle while
 * stripping confirmed spliced ad blocks before segments are queued.
 */
function createAdFilterPlaylistLoader(HlsCtor: typeof HlsType): any {
  const BaseLoader =
    (HlsCtor as any)?.DefaultConfig?.pLoader ||
    (HlsCtor as any)?.DefaultConfig?.loader;
  if (typeof BaseLoader !== "function") {
    return undefined;
  }

  function AdFilterPlaylistLoader(this: any, config: any) {
    this._inner = new BaseLoader(config);
  }

  Object.defineProperty(AdFilterPlaylistLoader.prototype, "context", {
    get: function (this: any) {
      return this._inner ? this._inner.context : null;
    },
    set: function (this: any, val: any) {
      if (this._inner) {
        this._inner.context = val;
      }
    },
  });

  Object.defineProperty(AdFilterPlaylistLoader.prototype, "stats", {
    get: function (this: any) {
      return this._inner ? this._inner.stats : null;
    },
    set: function (this: any, val: any) {
      if (this._inner) {
        this._inner.stats = val;
      }
    },
  });

  AdFilterPlaylistLoader.prototype.load = function (
    this: any,
    context: any,
    config: any,
    callbacks: any
  ) {
    const inner = this._inner;
    const isPlaylist =
      context && (context.type === "level" || context.type === "manifest");

    const wrappedCallbacks =
      isPlaylist && callbacks && typeof callbacks.onSuccess === "function"
        ? Object.assign({}, callbacks, {
            onSuccess: (
              response: any,
              stats: any,
              ctx: any,
              networkDetails: any
            ) => {
              let nextResponse = response;
              if (nextResponse && typeof nextResponse.data === "string") {
                const baseUrl =
                  (nextResponse.url as string | undefined) ||
                  (ctx && (ctx.url as string | undefined)) ||
                  undefined;
                const alreadyFilteredByProxy =
                  typeof baseUrl === "string" &&
                  /\/api\/vod\/proxy\b/i.test(baseUrl);
                if (!alreadyFilteredByProxy) {
                  try {
                    const filtered = stripM3u8Ads(nextResponse.data, baseUrl);
                    if (filtered.removedCount > 0) {
                      nextResponse = Object.assign({}, nextResponse, {
                        data: filtered.content,
                      });
                    }
                  } catch {
                    // Fall back to unfiltered manifest on unexpected parser errors
                  }
                }
              }
              callbacks.onSuccess(nextResponse, stats, ctx, networkDetails);
            },
          })
        : callbacks;

    return inner.load(context, config, wrappedCallbacks);
  };

  AdFilterPlaylistLoader.prototype.abort = function (this: any) {
    if (this._inner && typeof this._inner.abort === "function") {
      this._inner.abort();
    }
  };

  AdFilterPlaylistLoader.prototype.destroy = function (this: any) {
    if (this._inner && typeof this._inner.destroy === "function") {
      this._inner.destroy();
    }
  };

  AdFilterPlaylistLoader.prototype.getCacheAge = function (this: any) {
    if (this._inner && typeof this._inner.getCacheAge === "function") {
      return this._inner.getCacheAge();
    }
    return null;
  };

  AdFilterPlaylistLoader.prototype.getResponseHeader = function (
    this: any,
    name: string
  ) {
    if (this._inner && typeof this._inner.getResponseHeader === "function") {
      return this._inner.getResponseHeader(name);
    }
    return null;
  };

  return AdFilterPlaylistLoader;
}

/**
 * Lazy-loads the standalone Hls.js ES5 bundle when standard MSE playback is
 * available, skipping mobile Safari/iOS where native HLS is used.
 */
export function preloadHlsLibrary(): Promise<typeof HlsType | null> {
  if (!hasStandardMSE() || typeof document === "undefined") {
    return Promise.resolve(null);
  }
  if (window.Hls) {
    return Promise.resolve(window.Hls);
  }
  if (hlsLoadPromise) {
    return hlsLoadPromise;
  }

  hlsLoadPromise = new Promise<typeof HlsType | null>((resolve) => {
    const script = document.createElement("script");
    script.src = HLS_SCRIPT_URL;
    script.async = true;
    script.onload = () => {
      resolve(window.Hls ?? null);
    };
    script.onerror = () => {
      hlsLoadPromise = null;
      script.remove();
      resolve(null);
    };
    document.head.appendChild(script);
  });

  return hlsLoadPromise;
}

export interface HlsPlayerOptions {
  src: string;
  initialTime?: number;
  isAnimation?: boolean;
  danmakuEnabled?: boolean;
  isDanmakuAllowed?: () => boolean;
  onToggleDanmaku?: () => boolean | void;
  allowProxyFallback?: boolean;
  forceProxy?: boolean;
  onTimeUpdate?: (currentTime: number, duration: number) => void;
  onPersistProgress?: (currentTime: number, duration: number) => void;
  onError?: () => void;
  onQualityDetected?: (quality: string) => void;
}

export interface HlsPlayerController {
  destroy: () => void;
  getVideoElement: () => HTMLVideoElement;
  toggleUpscale: () => void;
  setUpscaleAnimation: (isAnimation: boolean) => void;
  setDanmakuEnabled: (enabled: boolean) => void;
  setDanmakuComments: (comments: DanmakuTuple[]) => void;
}

export function createHlsPlayer(
  container: HTMLElement,
  options: HlsPlayerOptions
): HlsPlayerController {
  const ac = new AbortController();
  const { signal } = ac;

  const video = document.createElement("video");
  video.controls = false;
  video.autoplay = true;
  video.playsInline = true;
  video.setAttribute("playsinline", "");
  video.setAttribute("webkit-playsinline", "");
  if ("disablePictureInPicture" in video) {
    (video as any).disablePictureInPicture = false;
  }
  video.className = "player-video";
  container.replaceChildren(video);

  let upscaler: VideoUpscalerController | null = null;
  let danmaku: DanmakuOverlayController | null = null;
  let controls: PlayerControlsController | null = null;
  const desktopDanmaku = isDesktopDanmakuSupported();
  let danmakuActive = Boolean(options.danmakuEnabled);
  let isUpscaleMode = false;
  let isContainerFullscreen = false;
  let exitingAllFullscreen = false;

  let hls: HlsType | null = null;
  let destroyed = false;
  let playbackGen = 0;
  let pendingSeek = options.initialTime ?? 0;

  const normalizedSrc = normalizeStreamUrl(options.src);
  const allowProxyFallback = options.allowProxyFallback !== false;
  const isHttpOnHttps =
    typeof window !== "undefined" &&
    window.location.protocol === "https:" &&
    normalizedSrc.startsWith("http://");
  const isMp4 =
    normalizedSrc.toLowerCase().includes(".mp4") &&
    !normalizedSrc.toLowerCase().includes(".m3u8");
  const alreadyProxied = normalizedSrc.startsWith("/api/vod/proxy");

  let useProxy = Boolean(options.forceProxy);
  const useHttpManifestProxy =
    !useProxy && allowProxyFallback && isHttpOnHttps && !isMp4;
  let useBackupManifest = false;
  let useBackupProxy = false;
  let useDirectNativeHls = false;
  let triedFullProxy = useProxy;
  let triedBackupManifest = false;
  let triedBackupProxy = false;
  let triedDirectNative = false;

  const getEffectiveSrc = () => {
    if (useBackupProxy) {
      const backupUrl = getBackupVodProxyUrl(
        normalizedSrc,
        useProxy ? "full" : "manifest"
      );
      if (backupUrl) return backupUrl;
    }
    if (useProxy) {
      return buildVodProxyUrl(normalizedSrc, "full");
    }
    if (useHttpManifestProxy) {
      return buildVodProxyUrl(normalizedSrc, "manifest");
    }
    if (isHttpOnHttps) {
      return allowProxyFallback
        ? buildVodProxyUrl(normalizedSrc, "manifest")
        : normalizedSrc.replace(/^http:\/\//i, "https://");
    }
    return normalizedSrc;
  };

  const getFullscreenElement = (): Element | null =>
    document.fullscreenElement ||
    (document as any).webkitFullscreenElement ||
    (document as any).mozFullScreenElement ||
    (document as any).msFullscreenElement ||
    null;

  const exitCurrentFullscreen = () => {
    if (document.exitFullscreen) {
      document.exitFullscreen().catch(() => {});
    } else if ((document as any).webkitExitFullscreen) {
      (document as any).webkitExitFullscreen();
    } else if ((document as any).mozCancelFullScreen) {
      (document as any).mozCancelFullScreen();
    } else if ((document as any).msExitFullscreen) {
      (document as any).msExitFullscreen();
    }
  };

  const requestElementFullscreen = (
    el: HTMLElement,
    onFail?: () => void
  ): boolean => {
    if (el.requestFullscreen) {
      try {
        el.requestFullscreen({ navigationUI: "hide" } as FullscreenOptions).catch(
          () => {
            onFail?.();
          }
        );
      } catch {
        el.requestFullscreen().catch(() => {
          onFail?.();
        });
      }
      return true;
    }
    if ((el as any).webkitRequestFullscreen) {
      (el as any).webkitRequestFullscreen();
      return true;
    }
    if ((el as any).mozRequestFullScreen) {
      (el as any).mozRequestFullScreen();
      return true;
    }
    if ((el as any).msRequestFullscreen) {
      (el as any).msRequestFullscreen();
      return true;
    }
    return false;
  };

  const disableUpscale = () => {
    isUpscaleMode = false;
    container.classList.remove("is-upscaling");
    upscaler?.setEnabled(false);
    controls?.syncState();
  };

  const toggleNormalFullscreen = () => {
    const fsEl = getFullscreenElement();
    if (fsEl) {
      exitingAllFullscreen = true;
      isContainerFullscreen = false;
      exitCurrentFullscreen();
      controls?.syncState();
      return;
    }
    if ((video as any).webkitDisplayingFullscreen) {
      try {
        (video as any).webkitExitFullscreen?.();
      } catch {}
      return;
    }
    exitingAllFullscreen = false;
    if (!requestElementFullscreen(container)) {
      if (typeof (video as any).webkitEnterFullscreen === "function") {
        try {
          (video as any).webkitEnterFullscreen();
        } catch {}
      }
    }
  };

  const isWebkitPipSupported = (): boolean => {
    const v = video as any;
    return (
      typeof v.webkitSetPresentationMode === "function" &&
      typeof v.webkitSupportsPresentationMode === "function" &&
      Boolean(v.webkitSupportsPresentationMode("picture-in-picture"))
    );
  };

  const isStandardPipSupported = (): boolean =>
    Boolean(
      typeof document !== "undefined" &&
        document.pictureInPictureEnabled &&
        !(video as any).disablePictureInPicture &&
        typeof video.requestPictureInPicture === "function"
    );

  const isPipSupported = (): boolean =>
    isWebkitPipSupported() || isStandardPipSupported();

  const isPipActive = (): boolean =>
    document.pictureInPictureElement === video ||
    (video as any).webkitPresentationMode === "picture-in-picture";

  const exitActivePip = () => {
    const v = video as any;
    if (
      v.webkitPresentationMode === "picture-in-picture" &&
      typeof v.webkitSetPresentationMode === "function"
    ) {
      try {
        v.webkitSetPresentationMode("inline");
      } catch {}
    }
    if (
      document.pictureInPictureElement === video &&
      typeof document.exitPictureInPicture === "function"
    ) {
      document.exitPictureInPicture().catch(() => {});
    }
  };

  const togglePip = () => {
    if (destroyed) return;
    const v = video as any;
    // Prefer WebKit Presentation Mode on iOS Safari / iOS PWA / macOS Safari
    // so PiP triggers synchronously inside the tap gesture.
    if (isWebkitPipSupported()) {
      try {
        if (v.webkitPresentationMode === "picture-in-picture") {
          v.webkitSetPresentationMode("inline");
        } else {
          if (isUpscaleMode) disableUpscale();
          if (video.paused && video.readyState >= 1) {
            video.play().catch(() => {});
          }
          v.webkitSetPresentationMode("picture-in-picture");
        }
        controls?.syncState();
        return;
      } catch {
        // Fall through to standard PiP API
      }
    }
    if (isStandardPipSupported()) {
      if (document.pictureInPictureElement === video) {
        document.exitPictureInPicture?.().catch(() => {});
      } else {
        if (isUpscaleMode) disableUpscale();
        const fsEl = getFullscreenElement();
        if (fsEl === container) {
          exitCurrentFullscreen();
        }
        video.requestPictureInPicture().catch(() => {});
      }
    }
  };

  const toggleUpscale = () => {
    if (destroyed || !upscaler) return;
    if (isUpscaleMode) {
      disableUpscale();
    } else {
      isUpscaleMode = true;
      upscaler.setEnabled(true);
      controls?.syncState();
    }
  };

  if (desktopDanmaku) {
    danmaku = createDanmakuOverlay({
      container,
      video,
      initialEnabled: danmakuActive,
    });
  }

  if (isDesktopUpscaleSupported()) {
    upscaler = createVideoUpscaler({
      container,
      video,
      initialEnabled: false,
      isAnimation: Boolean(options.isAnimation),
      onActiveChange: (active) => {
        container.classList.toggle("is-upscaling", active && isUpscaleMode);
        if (active && isUpscaleMode) {
          controls?.showControls(true);
        }
        controls?.syncState();
      },
      onTaintedSource: () => {
        if (destroyed) return;
        if (isManifestOnlyBackupActive()) {
          disableUpscale();
          return;
        }
        if (useProxy) return;
        pendingSeek = video.currentTime || pendingSeek;
        useProxy = true;
        triedFullProxy = true;
        video.crossOrigin = "anonymous";
        void startPlayback();
      },
      onDisable: () => {
        if (!destroyed && isUpscaleMode) {
          isUpscaleMode = false;
          container.classList.remove("is-upscaling");
          controls?.syncState();
        }
      },
    });
  }

  controls = createPlayerControls({
    container,
    video,
    signal,
    canUpscale: Boolean(upscaler),
    isUpscaleActive: () => isUpscaleMode,
    onToggleUpscale: toggleUpscale,
    isDanmakuAllowed: () =>
      options.isDanmakuAllowed ? options.isDanmakuAllowed() : desktopDanmaku,
    isDanmakuActive: () => danmakuActive,
    onToggleDanmaku: options.onToggleDanmaku,
    isPipSupported,
    isPipActive,
    onTogglePip: togglePip,
    isFullscreen: () =>
      Boolean(
        getFullscreenElement() || (video as any).webkitDisplayingFullscreen
      ),
    onToggleFullscreen: toggleNormalFullscreen,
  });

  const applyInitialSeekAndPlay = () => {
    if (destroyed) return;
    if (pendingSeek > 0) {
      if (Math.abs(video.currentTime - pendingSeek) > 2) {
        try {
          video.currentTime = pendingSeek;
        } catch {}
      }
      pendingSeek = 0;
    }
    video.play().catch(() => {});
  };

  const checkResolution = (w: number, h: number) => {
    if (destroyed || (w <= 0 && h <= 0)) return;
    if (w >= 3800 || h >= 2000) options.onQualityDetected?.("4K");
    else if (w >= 2400 || h >= 1400) options.onQualityDetected?.("2K");
    else if (w >= 1800 || h >= 800) options.onQualityDetected?.("1080P");
    else if (w >= 1200 || h >= 600) options.onQualityDetected?.("720P");
    else options.onQualityDetected?.("SD");
  };

  const handleVideoDims = () => {
    checkResolution(video.videoWidth, video.videoHeight);
  };

  video.addEventListener("loadedmetadata", handleVideoDims, { signal });
  video.addEventListener("resize", handleVideoDims, { signal });
  video.addEventListener(
    "timeupdate",
    () => {
      if (video.currentTime > 0) {
        options.onTimeUpdate?.(video.currentTime, video.duration || 0);
      }
    },
    { signal }
  );
  video.addEventListener(
    "error",
    () => {
      if (destroyed || hls !== null) return;
      const currentPlayingSrc = video.currentSrc || video.src || "";
      if (
        !triedDirectNative &&
        !useDirectNativeHls &&
        !isMp4 &&
        !alreadyProxied &&
        !isHttpOnHttps &&
        video.canPlayType("application/vnd.apple.mpegurl") &&
        currentPlayingSrc.includes("/api/vod/proxy")
      ) {
        triedDirectNative = true;
        pendingSeek = video.currentTime || pendingSeek;
        useDirectNativeHls = true;
        useProxy = false;
        useBackupManifest = false;
        void startPlayback();
      } else if (
        !triedBackupManifest &&
        !isBackupApiActive() &&
        !isMp4 &&
        !alreadyProxied &&
        video.canPlayType("application/vnd.apple.mpegurl") &&
        getBackupVodProxyUrl(normalizedSrc)
      ) {
        triedBackupManifest = true;
        pendingSeek = video.currentTime || pendingSeek;
        useBackupManifest = true;
        useDirectNativeHls = false;
        useProxy = false;
        void startPlayback();
      } else if (
        !triedFullProxy &&
        allowProxyFallback &&
        !isManifestOnlyBackupActive()
      ) {
        triedFullProxy = true;
        pendingSeek = video.currentTime || pendingSeek;
        useProxy = true;
        useDirectNativeHls = false;
        useBackupManifest = false;
        void startPlayback();
      } else {
        options.onError?.();
      }
    },
    { signal }
  );

  const destroyHlsInstance = () => {
    if (hls) {
      try {
        hls.stopLoad();
      } catch {}
      try {
        hls.detachMedia();
      } catch {}
      try {
        hls.destroy();
      } catch {}
      hls = null;
    }
  };

  const startPlayback = async () => {
    if (destroyed || !normalizedSrc) return;
    const gen = ++playbackGen;
    destroyHlsInstance();
    const effectiveSrc = getEffectiveSrc();

    if (isMp4) {
      video.src = effectiveSrc;
      if (typeof video.load === "function") {
        video.load();
      }
      video.addEventListener(
        "loadedmetadata",
        () => {
          if (destroyed || gen !== playbackGen) return;
          if (useBackupManifest && !isBackupApiActive()) {
            activateBackupApi();
          }
          applyInitialSeekAndPlay();
          handleVideoDims();
        },
        { once: true, signal }
      );
      return;
    }

    const Hls = hasStandardMSE()
      ? window.Hls || (await preloadHlsLibrary())
      : null;
    if (destroyed || gen !== playbackGen) return;

    if (Hls && Hls.isSupported()) {
      let mediaErrorRetries = 0;
      const pLoader = createAdFilterPlaylistLoader(Hls);
      // NOTE: DO NOT raise buffer limits; capped for low-RAM Smart TVs (Samsung Tizen 4.0) to avoid OOM crashes.
      hls = new Hls({
        enableWorker: true,
        lowLatencyMode: false,
        maxBufferLength: 60,
        maxBufferSize: 60000000,
        backBufferLength: 30,
        startPosition: pendingSeek > 0 ? pendingSeek : -1,
        startFragPrefetch: true,
        testBandwidth: false,
        ...(pLoader ? { pLoader } : {}),
        manifestLoadPolicy: {
          default: {
            maxTimeToFirstByteMs: 8000,
            maxLoadTimeMs: 12000,
            timeoutRetry: {
              maxNumRetry: 1,
              retryDelayMs: 500,
              maxRetryDelayMs: 2000,
            },
            errorRetry: {
              maxNumRetry: 1,
              retryDelayMs: 500,
              maxRetryDelayMs: 2000,
            },
          },
        },
        fragLoadPolicy: {
          default: {
            maxTimeToFirstByteMs: 8000,
            maxLoadTimeMs: 15000,
            timeoutRetry: {
              maxNumRetry: 2,
              retryDelayMs: 500,
              maxRetryDelayMs: 2000,
            },
            errorRetry: {
              maxNumRetry: 2,
              retryDelayMs: 500,
              maxRetryDelayMs: 2000,
            },
          },
        },
      });

      hls.loadSource(effectiveSrc);
      hls.attachMedia(video);

      hls.on(Hls.Events.MANIFEST_PARSED, (_, data) => {
        if (destroyed || gen !== playbackGen) return;
        if (useBackupProxy && !isBackupApiActive()) {
          activateBackupApi();
        }
        applyInitialSeekAndPlay();
        if (Array.isArray(data.levels) && data.levels.length > 0) {
          const maxW = Math.max(...data.levels.map((l) => l.width || 0));
          const maxH = Math.max(...data.levels.map((l) => l.height || 0));
          checkResolution(maxW, maxH);
        }
      });

      hls.on(Hls.Events.ERROR, (_, data) => {
        if (destroyed || gen !== playbackGen || !data.fatal) return;
        if (
          data.type === Hls.ErrorTypes.NETWORK_ERROR &&
          !useProxy &&
          allowProxyFallback &&
          !isManifestOnlyBackupActive()
        ) {
          pendingSeek = video.currentTime || pendingSeek;
          destroyHlsInstance();
          useProxy = true;
          triedFullProxy = true;
          void startPlayback();
        } else if (
          data.type === Hls.ErrorTypes.NETWORK_ERROR &&
          (useProxy || useHttpManifestProxy || effectiveSrc.includes("/api/vod/proxy")) &&
          !useBackupProxy &&
          !triedBackupProxy &&
          !isBackupApiActive() &&
          getBackupVodProxyUrl(normalizedSrc, useProxy ? "full" : "manifest")
        ) {
          pendingSeek = video.currentTime || pendingSeek;
          destroyHlsInstance();
          triedBackupProxy = true;
          useBackupProxy = true;
          void startPlayback();
        } else if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
          mediaErrorRetries++;
          if (mediaErrorRetries === 1) {
            hls?.recoverMediaError();
          } else if (mediaErrorRetries === 2) {
            if (typeof hls?.swapAudioCodec === "function") {
              hls.swapAudioCodec();
            }
            hls?.recoverMediaError();
          } else {
            destroyHlsInstance();
            options.onError?.();
          }
        } else {
          destroyHlsInstance();
          options.onError?.();
        }
      });
    } else if (video.canPlayType("application/vnd.apple.mpegurl")) {
      const backupManifestUrl = useBackupManifest
        ? getBackupVodProxyUrl(normalizedSrc)
        : null;
      if (useDirectNativeHls) {
        triedDirectNative = true;
      }
      video.src = useDirectNativeHls
        ? normalizedSrc
        : backupManifestUrl
        ? backupManifestUrl
        : useProxy || alreadyProxied
        ? effectiveSrc
        : buildVodProxyUrl(normalizedSrc, "manifest");
      if (typeof video.load === "function") {
        video.load();
      }
      video.addEventListener(
        "loadedmetadata",
        () => {
          if (destroyed || gen !== playbackGen) return;
          if (useBackupManifest && !isBackupApiActive()) {
            activateBackupApi();
          }
          applyInitialSeekAndPlay();
          handleVideoDims();
        },
        { once: true, signal }
      );
    } else {
      options.onError?.();
    }
  };

  video.addEventListener(
    "enterpictureinpicture",
    () => {
      if (isUpscaleMode) {
        disableUpscale();
        const fsEl = getFullscreenElement();
        if (fsEl === container) {
          exitCurrentFullscreen();
        }
      }
      controls?.syncState();
    },
    { signal }
  );
  video.addEventListener(
    "leavepictureinpicture",
    () => {
      controls?.syncState();
      controls?.showControls(true);
    },
    { signal }
  );
  video.addEventListener(
    "webkitpresentationmodechanged",
    () => {
      if (
        (video as any).webkitPresentationMode === "picture-in-picture" &&
        isUpscaleMode
      ) {
        disableUpscale();
      }
      controls?.syncState();
      controls?.showControls(true);
    },
    { signal }
  );

  video.addEventListener(
    "pause",
    () => {
      if (!destroyed && video.currentTime > 0) {
        options.onPersistProgress?.(video.currentTime, video.duration || 0);
      }
    },
    { signal }
  );
  video.addEventListener(
    "seeked",
    () => {
      if (!destroyed && video.currentTime > 0) {
        options.onPersistProgress?.(video.currentTime, video.duration || 0);
      }
    },
    { signal }
  );
  video.addEventListener(
    "webkitendfullscreen",
    () => {
      controls?.syncState();
      controls?.showControls(true);
    },
    { signal }
  );

  const handleFullscreenChange = () => {
    const fsEl = getFullscreenElement();
    if (exitingAllFullscreen) {
      if (!fsEl) {
        exitingAllFullscreen = false;
        isContainerFullscreen = false;
      } else {
        exitCurrentFullscreen();
      }
    } else if (fsEl === container) {
      isContainerFullscreen = true;
    } else if (!fsEl) {
      isContainerFullscreen = false;
    } else if (fsEl === video && isContainerFullscreen && desktopDanmaku) {
      exitingAllFullscreen = true;
      isContainerFullscreen = false;
      exitCurrentFullscreen();
    }
    controls?.resetPointerState();
    controls?.syncState();
    controls?.showControls(true);
  };
  document.addEventListener("fullscreenchange", handleFullscreenChange, { signal });
  document.addEventListener("webkitfullscreenchange", handleFullscreenChange, {
    signal,
  });

  window.addEventListener(
    "keydown",
    (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      const activeEl = (document.activeElement || e.target) as HTMLElement | null;
      const tag = activeEl?.tagName?.toLowerCase();
      if (
        tag === "input" ||
        tag === "textarea" ||
        tag === "select" ||
        activeEl?.isContentEditable
      ) {
        return;
      }
      const isInteractiveControl =
        tag === "button" ||
        tag === "a" ||
        Boolean(
          activeEl?.closest(
            ".player-bottom-bar, .back-btn, .episodes-popover, .modal-backdrop, .pctrl-menu, .pctrl-progress"
          )
        );
      const inPlayerControls = Boolean(
        activeEl?.closest(".pctrl-menu, .pctrl-bar")
      );
      if (
        (!(document.fullscreenElement || (document as any).webkitFullscreenElement) &&
          isInteractiveControl &&
          (e.code === "Space" || e.code === "ArrowLeft" || e.code === "ArrowRight")) ||
        (inPlayerControls &&
          (e.code === "Space" || e.code === "ArrowLeft" || e.code === "ArrowRight"))
      ) {
        return;
      }

      const keyCode = e.keyCode || (e as any).which || 0;
      if (e.code === "Space" || e.code === "MediaPlayPause" || keyCode === 10252) {
        e.preventDefault();
        if (video.paused) video.play().catch(() => {});
        else video.pause();
        controls?.showControls(true);
      } else if (e.code === "MediaPlay" || keyCode === 415) {
        e.preventDefault();
        video.play().catch(() => {});
        controls?.showControls(true);
      } else if (e.code === "MediaPause" || keyCode === 19) {
        e.preventDefault();
        video.pause();
        controls?.showControls(true);
      } else if (
        e.code === "ArrowRight" ||
        e.code === "MediaFastForward" ||
        keyCode === 417
      ) {
        e.preventDefault();
        const dur =
          Number.isFinite(video.duration) && video.duration > 0
            ? video.duration
            : Infinity;
        video.currentTime = Math.min(dur, video.currentTime + 10);
        controls?.syncState();
        controls?.showControls(true);
      } else if (
        e.code === "ArrowLeft" ||
        e.code === "MediaRewind" ||
        keyCode === 412
      ) {
        e.preventDefault();
        video.currentTime = Math.max(0, video.currentTime - 10);
        controls?.syncState();
        controls?.showControls(true);
      } else if (e.code === "KeyF") {
        e.preventDefault();
        toggleNormalFullscreen();
        controls?.syncState();
      } else if (e.code === "KeyM") {
        e.preventDefault();
        video.muted = !video.muted;
        controls?.syncState();
        controls?.showControls(true);
      } else if (e.code === "KeyD" && options.onToggleDanmaku) {
        if (options.onToggleDanmaku() !== false) {
          e.preventDefault();
          controls?.syncState();
          controls?.showControls(true);
        }
      }
    },
    { signal }
  );

  void startPlayback();

  return {
    getVideoElement: () => video,
    toggleUpscale,
    setUpscaleAnimation(isAnimation: boolean) {
      if (destroyed) return;
      upscaler?.setAnimation(isAnimation);
    },
    setDanmakuEnabled(enabled: boolean) {
      if (destroyed) return;
      danmakuActive = enabled;
      danmaku?.setEnabled(enabled);
      controls?.syncState();
    },
    setDanmakuComments(nextComments: DanmakuTuple[]) {
      if (destroyed) return;
      danmaku?.setComments(nextComments);
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      playbackGen++;
      isUpscaleMode = false;
      isContainerFullscreen = false;
      ac.abort();
      controls?.destroy();
      controls = null;
      danmaku?.destroy();
      danmaku = null;
      upscaler?.destroy();
      upscaler = null;
      container.classList.remove("is-upscaling", "is-controls-visible");
      exitActivePip();
      destroyHlsInstance();
      try {
        video.pause();
      } catch {}
      video.removeAttribute("src");
      try {
        video.load();
      } catch {}
      video.remove();
    },
  };
}
