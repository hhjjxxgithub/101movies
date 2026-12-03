import { t } from "../i18n";
import { icons } from "../icons";
import { isDeviceSynced } from "../sync";
import { escapeHtml } from "../utils";

export const NEW_DOMAIN_URL = "https://101movies.cc";

export function shouldShowDomainMoveCard(): boolean {
  if (typeof window === "undefined") return false;
  const host = (window.location.hostname || "").toLowerCase();
  if (
    host === "101movies.cc" ||
    host === "www.101movies.cc" ||
    host.endsWith(".101movies.cc")
  ) {
    return false;
  }
  try {
    if (new URLSearchParams(window.location.search).get("previewMove") === "1") {
      return true;
    }
  } catch {}
  return host === "101movies.pages.dev" || host.endsWith(".pages.dev");
}

export interface DomainMoveCardOptions {
  onOpen: () => void;
  signal: AbortSignal;
}

export function createDomainMoveCard(
  options: DomainMoveCardOptions
): HTMLButtonElement {
  const card = document.createElement("button");
  card.type = "button";
  card.tabIndex = 0;
  card.className = "media-card move-card";
  card.setAttribute("aria-label", t("move.cardAria"));

  card.innerHTML = `
    <div class="media-card-poster move-card-poster">
      <div class="move-card-art">
        <span class="move-card-pill">${escapeHtml(t("move.badge"))}</span>
        <div class="move-card-brand">
          <span class="move-card-domain">101movies.cc</span>
          <span class="move-card-sub">${escapeHtml(t("move.posterSub"))}</span>
        </div>
        <span class="move-card-cta">
          <span>${escapeHtml(t("move.posterCta"))}</span>
          ${icons.externalLink("move-card-cta-icon", 11)}
        </span>
      </div>
      <div class="media-card-gradient"></div>
    </div>
    <div class="media-card-meta">
      <h3 class="media-card-title">${escapeHtml(t("move.cardTitle"))}</h3>
      <p class="media-card-year">${escapeHtml(t("move.cardSubtitle"))}</p>
    </div>
  `;

  card.addEventListener("click", () => options.onOpen(), {
    signal: options.signal,
  });

  return card;
}

export interface DomainMoveModalOptions {
  onClose: () => void;
  onOpenSync: () => void;
}

export interface DomainMoveModalController {
  destroy: () => void;
}

export function openDomainMoveModal(
  options: DomainMoveModalOptions
): DomainMoveModalController {
  const ac = new AbortController();
  const { signal } = ac;

  const backdrop = document.createElement("div");
  backdrop.className = "modal-backdrop";

  const panel = document.createElement("div");
  panel.className = "modal-panel sync-modal-panel move-modal-panel";
  panel.setAttribute("role", "dialog");
  panel.setAttribute("aria-modal", "true");
  panel.setAttribute("aria-label", t("move.modalTitle"));
  backdrop.appendChild(panel);
  document.body.appendChild(backdrop);

  const header = document.createElement("div");
  header.className = "sync-modal-header";

  const titleWrap = document.createElement("div");
  titleWrap.className = "sync-modal-title-wrap";

  const h3 = document.createElement("h3");
  h3.className = "sync-modal-heading";
  h3.innerHTML = icons.externalLink("sync-modal-heading-icon", 16);
  const h3Title = document.createElement("span");
  h3Title.textContent = t("move.modalTitle");
  h3.append(h3Title);

  const subtitle = document.createElement("p");
  subtitle.className = "sync-modal-subheading";
  subtitle.textContent = t("move.modalSubtitle");
  titleWrap.append(h3, subtitle);

  const closeBtn = document.createElement("button");
  closeBtn.type = "button";
  closeBtn.className = "sync-modal-close";
  closeBtn.setAttribute("aria-label", t("move.closeAria"));
  closeBtn.tabIndex = 0;
  closeBtn.innerHTML = icons.x("sync-modal-close-icon", 16, 2);

  header.append(titleWrap, closeBtn);

  const body = document.createElement("div");
  body.className = "sync-modal-body move-modal-body no-scrollbar";

  const desc = document.createElement("p");
  desc.className = "move-modal-desc";
  desc.textContent = t("move.modalDesc");

  const tip = document.createElement("p");
  tip.className = "move-modal-tip";
  tip.textContent = t("move.modalSyncTip");

  const actions = document.createElement("div");
  actions.className = "move-modal-actions";

  const goLink = document.createElement("a");
  goLink.href = NEW_DOMAIN_URL;
  goLink.className = "move-action-btn move-action-btn--primary";
  goLink.tabIndex = 0;
  goLink.innerHTML = `<span class="sync-action-btn-inner"><span>${escapeHtml(
    t("move.goBtn")
  )}</span>${icons.externalLink("", 13)}</span>`;

  const syncBtn = document.createElement("button");
  syncBtn.type = "button";
  syncBtn.className = "move-action-btn move-action-btn--secondary";
  syncBtn.tabIndex = 0;
  const synced = isDeviceSynced();
  syncBtn.innerHTML = synced
    ? `<span class="sync-action-btn-inner"><span class="sync-btn-dot" aria-hidden="true"></span><span>${escapeHtml(
        t("move.syncBtnSynced")
      )}</span></span>`
    : `<span class="sync-action-btn-inner">${icons.refreshCw(
        "",
        14
      )}<span>${escapeHtml(t("move.syncBtn"))}</span></span>`;

  actions.append(goLink, syncBtn);
  body.append(desc, tip, actions);
  panel.append(header, body);

  const destroy = () => {
    ac.abort();
    backdrop.remove();
  };

  const handleClose = () => {
    destroy();
    options.onClose();
  };

  backdrop.addEventListener("click", handleClose, { signal });
  panel.addEventListener("click", (e) => e.stopPropagation(), { signal });
  closeBtn.addEventListener("click", handleClose, { signal });
  syncBtn.addEventListener(
    "click",
    () => {
      destroy();
      options.onOpenSync();
    },
    { signal }
  );

  window.addEventListener(
    "keydown",
    (e: KeyboardEvent) => {
      if (
        e.key === "Escape" ||
        e.keyCode === 10009 ||
        e.key === "XF86Back"
      ) {
        e.preventDefault();
        handleClose();
      }
    },
    { signal }
  );

  requestAnimationFrame(() => {
    if (!signal.aborted) {
      goLink.focus({ preventScroll: true });
    }
  });

  return { destroy };
}
