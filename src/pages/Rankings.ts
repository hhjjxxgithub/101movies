import { api } from "../api";
import {
  createDomainMoveCard,
  openDomainMoveModal,
  shouldShowDomainMoveCard,
  type DomainMoveModalController,
} from "../components/DomainMoveCard";
import { createMediaCard } from "../components/MediaCard";
import { openSyncModal, type SyncModalController } from "../components/SyncModal";
import { getLocalizedCategories, t } from "../i18n";
import { MEDIA_CATEGORIES, MediaItem, normalizeCategoryId } from "../types";
import {
  GRID_COLS_CLASS,
  GRID_ROWS_CLASS,
  appendGridPlaceholders,
  attachHorizontalSwipe,
  attachWheelPagination,
  cn,
  createPillTrack,
  observeResponsiveGrid,
  renderSkeletonCards,
  safeSessionGet,
} from "../utils";
import type { ViewCleanup } from "./Home";

const CURRENT_YEAR = new Date().getFullYear();
const START_YEAR = 1970;
const ALL_YEARS = Array.from(
  { length: CURRENT_YEAR - START_YEAR + 1 },
  (_, i) => CURRENT_YEAR - i
);

const YEAR_PILL_WIDTH_DESKTOP = 64;
const YEAR_PILL_WIDTH_MOBILE = 54;
const GENRE_PILL_WIDTH_DESKTOP = 84;
const GENRE_PILL_WIDTH_MOBILE = 72;

export function mount(container: HTMLElement): ViewCleanup {
  const ac = new AbortController();
  const { signal } = ac;

  const mediaTypes: { id: "movie" | "tv"; label: string }[] = [
    { id: "movie", label: t("type.movies") },
    { id: "tv", label: t("type.shows") },
  ];

  let mediaType: "movie" | "tv" =
    safeSessionGet("rankings_media_type") === "tv" ? "tv" : "movie";
  let genre =
    normalizeCategoryId(safeSessionGet("rankings_genre")) || "all";
  if (!MEDIA_CATEGORIES.some((g) => g.id === genre)) genre = "all";

  const savedYearRaw = safeSessionGet("rankings_year");
  const savedYearParsed = savedYearRaw ? parseInt(savedYearRaw, 10) : CURRENT_YEAR;
  let year = Number.isNaN(savedYearParsed) ? CURRENT_YEAR : savedYearParsed;

  const getPageStorageKey = (t = mediaType, y = year, g = genre) =>
    `rankings_page_${t}_${y}_${g}`;
  const getSavedPage = (t = mediaType, y = year, g = genre) => {
    try {
      const saved = sessionStorage.getItem(getPageStorageKey(t, y, g));
      return saved ? Math.max(0, parseInt(saved, 10) || 0) : 0;
    } catch {
      return 0;
    }
  };
  const savePage = (val: number) => {
    page = val;
    try {
      sessionStorage.setItem(getPageStorageKey(), String(val));
    } catch {}
  };
  let page = getSavedPage();

  let items: MediaItem[] = api.getCachedRankings(mediaType, year, genre) || [];
  let loading = !api.getCachedRankings(mediaType, year, genre);

  let gridState = observeResponsiveGrid(
    true,
    (next) => {
      gridState = next;
      updateControlWidths();
      renderStage();
    },
    signal
  );

  const root = document.createElement("div");
  root.className = "browse-page";

  const topBar = document.createElement("div");
  topBar.className = "top-bar top-bar--rankings";

  // Left: Movies / Shows toggle
  const mediaToggle = document.createElement("div");
  mediaToggle.className = "capsule-group top-bar-left";
  mediaToggle.setAttribute("role", "tablist");
  mediaToggle.setAttribute("aria-label", t("type.aria"));

  const mediaIndicator = document.createElement("div");
  mediaIndicator.className = "capsule-indicator";
  mediaIndicator.setAttribute("aria-hidden", "true");
  mediaToggle.appendChild(mediaIndicator);

  const mediaBtns = new Map<"movie" | "tv", HTMLButtonElement>();
  mediaTypes.forEach((ty) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "capsule-btn";
    btn.setAttribute("role", "tab");
    btn.tabIndex = 0;
    btn.innerHTML = `<span class="capsule-btn-label">${ty.label}</span>`;
    btn.addEventListener(
      "click",
      () => {
        if (mediaType === ty.id) return;
        mediaType = ty.id;
        savePage(0);
        updateMediaToggle();
        loadRankings();
      },
      { signal }
    );
    mediaBtns.set(ty.id, btn);
    mediaToggle.appendChild(btn);
  });

  // Center: Genre Switcher
  const centerWrap = document.createElement("div");
  centerWrap.className = "top-bar-center";

  const genreTrack = createPillTrack({
    items: getLocalizedCategories(),
    activeId: genre,
    pillWidth: gridState.isMobileView
      ? GENRE_PILL_WIDTH_MOBILE
      : GENRE_PILL_WIDTH_DESKTOP,
    trackClass: "pill-track--category",
    leftAriaLabel: t("common.scrollCatsLeft"),
    rightAriaLabel: t("common.scrollCatsRight"),
    onSelect: (id) => {
      if (genre === id && !hasError) return;
      genre = id;
      savePage(0);
      genreTrack.setActive(id, true);
      loadRankings();
    },
    signal,
  });
  centerWrap.appendChild(genreTrack.root);

  // Right: Year Switcher
  const rightWrap = document.createElement("div");
  rightWrap.className = "top-bar-right";

  const yearTrack = createPillTrack({
    items: ALL_YEARS.map((y) => ({ id: String(y), label: String(y) })),
    activeId: String(year),
    pillWidth: gridState.isMobileView
      ? YEAR_PILL_WIDTH_MOBILE
      : YEAR_PILL_WIDTH_DESKTOP,
    trackClass: "pill-track--year",
    leftAriaLabel: t("common.scrollYearsNew"),
    rightAriaLabel: t("common.scrollYearsOld"),
    tabularNums: true,
    fixedVisibleCount: 3,
    onSelect: (id) => {
      const nextYear = parseInt(id, 10);
      if (Number.isNaN(nextYear) || (year === nextYear && !hasError)) return;
      year = nextYear;
      savePage(0);
      yearTrack.setActive(id, true);
      loadRankings();
    },
    signal,
  });
  rightWrap.appendChild(yearTrack.root);

  topBar.append(mediaToggle, centerWrap, rightWrap);

  const stage = document.createElement("div");
  stage.className = "browse-stage";
  root.append(topBar, stage);
  container.replaceChildren(root);

  let hasError = false;
  let gridRenderAbort: AbortController | null = null;
  let fetchAbort: AbortController | null = null;
  let activeMoveModal: DomainMoveModalController | null = null;
  let activeSyncModal: SyncModalController | null = null;
  const showMoveCard = shouldShowDomainMoveCard();

  const handleOpenMoveModal = (triggerEl?: HTMLElement | null) => {
    if (signal.aborted || activeMoveModal || activeSyncModal) return;
    activeMoveModal = openDomainMoveModal({
      onClose: () => {
        activeMoveModal = null;
        triggerEl?.focus({ preventScroll: true });
      },
      onOpenSync: () => {
        activeMoveModal = null;
        activeSyncModal = openSyncModal(() => {
          activeSyncModal = null;
          triggerEl?.focus({ preventScroll: true });
        });
      },
    });
  };

  const updateMediaToggle = () => {
    const tabW = gridState.isMobileView ? 72 : 88;
    const idx = mediaType === "tv" ? 1 : 0;
    mediaIndicator.style.width = `${tabW}px`;
    mediaIndicator.style.transform = `translate3d(${idx * (tabW + 4)}px, 0, 0)`;
    mediaTypes.forEach((ty) => {
      const btn = mediaBtns.get(ty.id);
      if (!btn) return;
      const active = ty.id === mediaType;
      btn.style.width = `${tabW}px`;
      btn.classList.toggle("is-active", active);
      btn.setAttribute("aria-selected", String(active));
    });
  };

  const updateControlWidths = () => {
    updateMediaToggle();
    genreTrack.setPillWidth(
      gridState.isMobileView ? GENRE_PILL_WIDTH_MOBILE : GENRE_PILL_WIDTH_DESKTOP,
      false
    );
    yearTrack.setPillWidth(
      gridState.isMobileView ? YEAR_PILL_WIDTH_MOBILE : YEAR_PILL_WIDTH_DESKTOP,
      false
    );
  };

  const setPage = (nextPageVal: number) => {
    savePage(nextPageVal);
    renderStage();
  };

  const goPrev = () => {
    if (!loading && page > 0) setPage(page - 1);
  };

  const goNext = () => {
    if (loading) return;
    const itemsPerPage = gridState.colsPerRow * gridState.rowsPerPage;
    const totalCount = items.length + (showMoveCard ? 1 : 0);
    const totalPages = Math.ceil(totalCount / itemsPerPage);
    if (page < totalPages - 1) setPage(page + 1);
  };

  attachHorizontalSwipe(stage, goNext, goPrev, signal);
  attachWheelPagination(root, goNext, goPrev, signal);

  function renderStage() {
    if (signal.aborted) return;
    if (gridRenderAbort) {
      gridRenderAbort.abort();
      gridRenderAbort = null;
    }

    const itemsPerPage = gridState.colsPerRow * gridState.rowsPerPage;
    const totalCount = items.length + (showMoveCard ? 1 : 0);
    const totalPages = Math.ceil(totalCount / itemsPerPage);
    if (page >= totalPages && totalPages > 0) {
      savePage(Math.max(0, totalPages - 1));
    }

    if (!loading && items.length === 0) {
      stage.innerHTML = hasError
        ? `
        <div class="empty-state">
          <p class="empty-state-title">${t("rankings.errorTitle", { year })}</p>
          <p class="empty-state-desc">${t("rankings.errorDesc")}</p>
        </div>
      `
        : `
        <div class="empty-state">
          <p class="empty-state-title">${t("rankings.emptyTitle", { year })}</p>
          <p class="empty-state-desc">${t("rankings.emptyDesc")}</p>
        </div>
      `;
      return;
    }

    const grid = document.createElement("div");
    grid.className = cn(
      "media-grid",
      GRID_COLS_CLASS[gridState.colsPerRow] || "grid-cols-6",
      GRID_ROWS_CLASS[gridState.rowsPerPage] || "grid-rows-2"
    );
    if (gridState.maxGridHeight) {
      grid.style.maxHeight = `${gridState.maxGridHeight}px`;
    }

    if (loading) {
      renderSkeletonCards(grid, itemsPerPage);
      stage.replaceChildren(grid);
      return;
    }

    gridRenderAbort = new AbortController();
    const showMoveHere = showMoveCard && page === 0;
    const sliceStart = showMoveCard
      ? Math.max(0, page * itemsPerPage - 1)
      : page * itemsPerPage;
    const sliceCount = showMoveHere
      ? Math.max(0, itemsPerPage - 1)
      : itemsPerPage;
    const displayedItems = items.slice(sliceStart, sliceStart + sliceCount);
    const renderedCount = (showMoveHere ? 1 : 0) + displayedItems.length;

    const frag = document.createDocumentFragment();
    if (showMoveHere) {
      const moveCard = createDomainMoveCard({
        onOpen: () => handleOpenMoveModal(moveCard),
        signal: gridRenderAbort.signal,
      });
      frag.appendChild(moveCard);
    }
    displayedItems.forEach((item, index) => {
      frag.appendChild(
        createMediaCard({
          item,
          rank: sliceStart + index + 1,
          colsPerRow: gridState.colsPerRow,
          isPriority: index + (showMoveHere ? 1 : 0) < gridState.colsPerRow,
          signal: gridRenderAbort!.signal,
        })
      );
    });
    appendGridPlaceholders(frag, Math.max(0, itemsPerPage - renderedCount));
    grid.replaceChildren(frag);
    stage.replaceChildren(grid);
  }

  function loadRankings() {
    try {
      sessionStorage.setItem("rankings_media_type", mediaType);
      sessionStorage.setItem("rankings_year", String(year));
      sessionStorage.setItem("rankings_genre", genre);
    } catch {}

    if (fetchAbort) {
      fetchAbort.abort();
      fetchAbort = null;
    }

    hasError = false;
    const cached = api.getCachedRankings(mediaType, year, genre);
    if (cached) {
      items = cached;
      loading = false;
      renderStage();
      return;
    }

    fetchAbort = new AbortController();
    const reqSignal = fetchAbort.signal;
    items = [];
    loading = true;
    renderStage();

    api
      .getRankings(mediaType, year, genre, reqSignal)
      .then((data) => {
        if (signal.aborted || reqSignal.aborted) return;
        items = data;
        hasError = false;
      })
      .catch(() => {
        if (signal.aborted || reqSignal.aborted) return;
        items = [];
        hasError = true;
      })
      .finally(() => {
        if (!signal.aborted && !reqSignal.aborted) {
          loading = false;
          renderStage();
        }
      });
  }

  updateControlWidths();
  loadRankings();

  return {
    destroy() {
      activeMoveModal?.destroy();
      activeMoveModal = null;
      activeSyncModal?.destroy();
      activeSyncModal = null;
      ac.abort();
      gridRenderAbort?.abort();
      fetchAbort?.abort();
      container.replaceChildren();
    },
  };
}
