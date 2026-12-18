import { defineToolbarApp } from "astro/toolbar";
import { createTypeId } from "./ids.js";
import {
  buildChangeReviews,
  collectSuperseded,
  isPendingReview,
  pendingReviewId,
  reconcilePendingReviews,
  remainingAfterAccept,
  type EditedReviewItem,
} from "./reviews.js";
import type {
  AnnotationItem,
  AstroDevAiAnnotateTheme,
  ChangeSummary,
  PreviousEdit,
  RelayProgressEvent,
  RevertConflict,
  RevertRequest,
} from "./types.js";

interface ClientConfig {
  endpointPrefix: string;
  csrfToken: string;
  serverRunId?: string;
  theme?: AstroDevAiAnnotateTheme;
}

declare global {
  interface Window {
    __ASTRO_DEV_AI_ANNOTATE__?: ClientConfig;
  }
}

const DEFAULT_PLACEHOLDER =
  "Add whole-page note or edit... (Cmd/Ctrl+Enter to queue)";
const REFINE_PLACEHOLDER =
  "What should change about this edit? (Cmd/Ctrl+Enter to queue)";

const BLOCK_TAGS = new Set([
  "p",
  "li",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "blockquote",
  "pre",
  "td",
  "th",
  "figcaption",
]);

function nearestBlockElement(el: Element): Element {
  let cur: Element | null = el;
  while (cur && cur !== document.body) {
    if (BLOCK_TAGS.has(cur.tagName.toLowerCase())) return cur;
    cur = cur.parentElement;
  }
  return el;
}

function buildSelector(el: Element): string {
  const target = nearestBlockElement(el);
  if (target.id) return `#${CSS.escape(target.id)}`;
  const parts: string[] = [];
  let current: Element | null = target;
  while (current && current !== document.body) {
    const tag = current.tagName.toLowerCase();
    let part = tag;
    if (current.classList.length > 0) {
      const safeClasses = Array.from(current.classList)
        .slice(0, 2)
        .map((c) => CSS.escape(c))
        .join(".");
      part += `.${safeClasses}`;
    }
    if (current.parentElement) {
      const sameTagSiblings = Array.from(current.parentElement.children).filter(
        (c) => c.tagName === current!.tagName
      );
      if (sameTagSiblings.length > 1) {
        const idx = sameTagSiblings.indexOf(current) + 1;
        part += `:nth-of-type(${idx})`;
      }
    }
    parts.unshift(part);
    current = current.parentElement;
  }
  return parts.join(" > ");
}

function parseRgb(color: string): [number, number, number] | null {
  const probe = document.createElement("span");
  probe.style.color = color;
  probe.style.display = "none";
  document.body.appendChild(probe);
  const resolved = getComputedStyle(probe).color;
  probe.remove();
  const match = resolved.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function rgbToHsl(r: number, g: number, b: number): [number, number, number] {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const l = (max + min) / 2;
  if (max === min) return [0, 0, Math.round(l * 100)];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h: number;
  if (max === rn) h = (gn - bn) / d + (gn < bn ? 6 : 0);
  else if (max === gn) h = (bn - rn) / d + 2;
  else h = (rn - gn) / d + 4;
  return [Math.round(h * 60), Math.round(s * 100), Math.round(l * 100)];
}

function detectThemeColors(override?: AstroDevAiAnnotateTheme): {
  accent: string;
  complement: string;
  glowRgba: string;
  complementRgba: string;
} {
  const rootStyle = getComputedStyle(document.documentElement);
  const bodyStyle = getComputedStyle(document.body);
  const candidateProps = [
    "--accent",
    "--color-accent",
    "--primary",
    "--color-primary",
    "--sl-color-accent",
  ];
  let detectedAccent = "";
  for (const prop of candidateProps) {
    const val =
      rootStyle.getPropertyValue(prop).trim() ||
      bodyStyle.getPropertyValue(prop).trim();
    if (val) {
      detectedAccent = val;
      break;
    }
  }
  if (!detectedAccent) {
    const link = document.querySelector("article a, main a, a");
    if (link) detectedAccent = getComputedStyle(link).color;
  }

  const accent = override?.accent ?? (detectedAccent || "#eab308");
  const rgb = parseRgb(accent) ?? [234, 179, 8];
  const [h, s, l] = rgbToHsl(rgb[0], rgb[1], rgb[2]);
  const compHue = (h + 180) % 360;
  const compSat = Math.max(55, Math.min(85, s || 70));
  const compLight = Math.max(50, Math.min(72, l || 62));
  const complement =
    override?.complement ?? `hsl(${compHue} ${compSat}% ${compLight}%)`;

  const compRgb = parseRgb(complement) ?? [168, 85, 247];

  return {
    accent,
    complement,
    glowRgba: `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, 0.32)`,
    complementRgba: `rgba(${compRgb[0]}, ${compRgb[1]}, ${compRgb[2]}, 0.22)`,
  };
}

function ensurePageStyles(colors: {
  accent: string;
  complement: string;
  glowRgba: string;
}): void {
  let style = document.getElementById(
    "__astro_ai_annotate_hl_style"
  ) as HTMLStyleElement | null;
  if (!style) {
    style = document.createElement("style");
    style.id = "__astro_ai_annotate_hl_style";
    document.head.appendChild(style);
  }
  style.textContent = `
    ::highlight(ai-annotate) { background-color: ${colors.glowRgba}; color: inherit; }
    [data-ai-annotate-edited] {
      border-radius: 4px;
      box-shadow: 0 0 0 2px ${colors.accent}, 0 0 14px ${colors.glowRgba};
      background-color: ${colors.glowRgba};
      transition: box-shadow 0.25s ease, background-color 0.25s ease;
    }
  `;
}

function syncCssHighlights(ranges: Range[]): void {
  if (typeof CSS === "undefined" || !("highlights" in CSS)) return;
  const HighlightCtor = (
    globalThis as { Highlight?: new (...r: Range[]) => unknown }
  ).Highlight;
  if (!HighlightCtor) return;
  if (ranges.length === 0) {
    (CSS as unknown as { highlights: Map<string, unknown> }).highlights.delete(
      "ai-annotate"
    );
    return;
  }
  (CSS as unknown as { highlights: Map<string, unknown> }).highlights.set(
    "ai-annotate",
    new HighlightCtor(...ranges)
  );
}

function normalizeDomProse(input: string): string {
  return input
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/<[^>]+>/g, " ")
    .replace(/^[ \t]*(?:#{1,6}|>|-|\*|\+|\d+\.)[ \t]+/gm, "")
    .replace(/(\*\*|__|~~|\*|_)/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

/** Block elements whose text contains the change's replacement text. */
function findDomTextMatches(item: EditedReviewItem): Element[] {
  const matched: Element[] = [];
  if (item.replacementText && item.replacementText.trim().length > 0) {
    const root = document.querySelector("article, main") ?? document.body;
    const selectorList = Array.from(BLOCK_TAGS).join(",");
    const candidates = Array.from(root.querySelectorAll(selectorList)).filter(
      (el) =>
        !el.closest("astro-dev-toolbar") &&
        el.id !== "__astro_ai_annotate_diff_card" &&
        el.id !== "__astro_ai_annotate_pill"
    );

    const paragraphs = item.replacementText
      .split(/\n\s*\n/)
      .map((p) => normalizeDomProse(p))
      .filter((p) => p.length >= 6);

    for (const chunk of paragraphs) {
      const prefix = chunk.slice(0, 80);
      // Prefer deepest matching block element (no child block also matching)
      const hits = candidates.filter((el) => {
        const text = normalizeDomProse(el.textContent ?? "");
        return (
          text.includes(chunk) || (prefix.length >= 16 && text.includes(prefix))
        );
      });
      if (hits.length > 0) {
        const deepest = hits.filter(
          (el) => !hits.some((other) => other !== el && el.contains(other))
        );
        for (const el of deepest) {
          if (!matched.includes(el)) matched.push(el);
        }
      }
    }
  }

  return matched;
}

function findDomTargetsForChange(item: EditedReviewItem): Element[] {
  const matched = findDomTextMatches(item);

  if (
    matched.length === 0 &&
    item.selector &&
    item.selector !== "article, main, body"
  ) {
    try {
      const fallback = document.querySelector(item.selector);
      if (fallback) matched.push(fallback);
    } catch {
      // Ignore invalid selector hints
    }
  }

  return matched;
}

function storageKey(route: string): string {
  return `astro-dev-ai-annotate:edited:${route}`;
}

function loadEditedReviews(route: string): EditedReviewItem[] {
  try {
    const raw = sessionStorage.getItem(storageKey(route));
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((entry) => entry && typeof entry === "object")
      .map((entry: Record<string, unknown>) => ({
        changeId: String(entry.changeId ?? entry.id ?? ""),
        jobId: typeof entry.jobId === "string" ? entry.jobId : undefined,
        annotationIds: Array.isArray(entry.annotationIds)
          ? entry.annotationIds.map(String)
          : typeof entry.id === "string"
            ? [entry.id]
            : [],
        serverRunId:
          typeof entry.serverRunId === "string" ? entry.serverRunId : undefined,
        selector:
          typeof entry.selector === "string" ? entry.selector : undefined,
        file: typeof entry.file === "string" ? entry.file : undefined,
        line: typeof entry.line === "number" ? entry.line : undefined,
        originalText: String(entry.originalText ?? ""),
        replacementText:
          typeof entry.replacementText === "string"
            ? entry.replacementText
            : undefined,
        comment: String(entry.comment ?? ""),
        supersedes: Array.isArray(entry.supersedes)
          ? entry.supersedes.map(String)
          : undefined,
      }))
      .filter((entry) => entry.changeId.length > 0);
  } catch {
    return [];
  }
}

function saveEditedReviews(route: string, items: EditedReviewItem[]): void {
  try {
    if (items.length === 0) {
      sessionStorage.removeItem(storageKey(route));
    } else {
      sessionStorage.setItem(storageKey(route), JSON.stringify(items));
    }
  } catch {
    // Ignore storage errors in restricted contexts
  }
}

export default defineToolbarApp({
  init(canvas, app) {
    const cfg: ClientConfig = window.__ASTRO_DEV_AI_ANNOTATE__ ?? {
      endpointPrefix: "/__astro_ai_annotate",
      csrfToken: "",
    };

    const colors = detectThemeColors(cfg.theme);
    ensurePageStyles(colors);

    const win = document.createElement("astro-dev-toolbar-window");
    const style = document.createElement("style");
    style.textContent = `
      [hidden] { display: none !important; }
      .wrap { display: flex; flex-direction: column; gap: 10px; font-family: ui-sans-serif, system-ui, sans-serif; font-size: 13px; color: #e5e7eb; }
      .row { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
      button { cursor: pointer; display: inline-flex; align-items: center; gap: 6px; border: 1px solid #4b5563; background: #1f2937; color: #f9fafb; border-radius: 6px; padding: 6px 10px; font-size: 12px; }
      button.icon-only { padding: 6px; justify-content: center; }
      button.ghost { background: transparent; border-color: transparent; padding: 2px 6px; color: #9ca3af; }
      button.ghost:hover { color: #f9fafb; background: rgba(255,255,255,0.06); }
      button svg { width: 14px; height: 14px; flex-shrink: 0; }
      button.primary { background: #0f766e; border-color: ${colors.accent}; }
      button.done { border-color: ${colors.complement}; }
      button:disabled { opacity: 0.5; cursor: not-allowed; }
      .composer { position: relative; }
      textarea { width: 100%; min-height: 54px; background: #111827; color: #f9fafb; border: 1px solid #374151; border-radius: 6px; padding: 6px 36px 6px 8px; font: inherit; box-sizing: border-box; resize: vertical; }
      .add-corner { position: absolute; bottom: 6px; right: 6px; padding: 4px; border-radius: 5px; background: #1f2937; border: 1px solid #374151; color: #cbd5e1; }
      .add-corner:hover { color: #f9fafb; border-color: ${colors.accent}; }
      .queue-wrap { display: flex; flex-direction: column; gap: 4px; }
      .queue-toggle { justify-content: space-between; width: 100%; background: #111827; border-color: #374151; padding: 4px 8px; font-size: 11px; color: #cbd5e1; }
      .list { display: flex; flex-direction: column; gap: 6px; max-height: 150px; overflow: auto; }
      .item { background: #111827; border: 1px solid #374151; border-radius: 6px; padding: 6px 8px; display: flex; align-items: center; justify-content: space-between; gap: 8px; }
      .item-main { display: flex; align-items: center; gap: 8px; min-width: 0; flex: 1; }
      .item-status { display: inline-flex; flex-shrink: 0; }
      .item-status svg { width: 14px; height: 14px; }
      .item-status.queued { color: #9ca3af; }
      .item-status.in-progress { color: ${colors.accent}; animation: astro-annotate-spin 1s linear infinite; }
      .item-status.done { color: #10b981; }
      .item-status.error { color: ${colors.complement}; }
      @keyframes astro-annotate-spin { to { transform: rotate(360deg); } }
      .meta { font-size: 11px; color: #9ca3af; }
      .log-wrap { display: flex; flex-direction: column; gap: 4px; }
      .log-toggle { justify-content: flex-start; width: 100%; background: transparent; border-color: #1f2937; padding: 4px 8px; font-size: 11px; color: #9ca3af; }
      .log-toggle-status { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: 1; text-align: left; }
      .log-box { position: relative; }
      .log { background: #0b1120; border: 1px solid #1f2937; border-radius: 6px; padding: 8px 34px 8px 8px; max-height: 120px; min-height: 44px; overflow: auto; font-family: ui-monospace, monospace; font-size: 11px; }
      .log-clear { position: absolute; top: 6px; right: 6px; padding: 4px; border-radius: 5px; background: #111827; border: 1px solid #374151; color: #9ca3af; }
      .log-clear:hover { color: #f9fafb; border-color: #4b5563; }
    `;

    const wrap = document.createElement("div");
    wrap.className = "wrap";

    const controls = document.createElement("div");
    controls.className = "row";
    controls.style.justifyContent = "space-between";
    const mainControls = document.createElement("div");
    mainControls.className = "row";
    const dockControls = document.createElement("div");
    dockControls.className = "row";
    dockControls.style.gap = "4px";

    const pickBtn = document.createElement("button");
    pickBtn.textContent = "Pick Element";
    const sendIcon = document.createElement("span");
    sendIcon.style.display = "inline-flex";
    sendIcon.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8"/><path d="M8 10h4"/><path d="M8 14h6"/><path d="M18 2l.7 2.1L21 4.8l-2.3.7L18 7.6l-.7-2.1L15 4.8l2.3-.7L18 2z" fill="currentColor" stroke="none"/><path d="M13.5 6.5l.45 1.35 1.35.45-1.35.45-.45 1.35-.45-1.35-1.35-.45 1.35-.45.45-1.35z" fill="currentColor" stroke="none"/></svg>`;
    const sendLabel = document.createElement("span");
    sendLabel.textContent = "Send to AI (0)";
    const sendBtn = document.createElement("button");
    sendBtn.className = "primary";
    sendBtn.append(sendIcon, sendLabel);
    sendBtn.disabled = true;
    const doneReviewBtn = document.createElement("button");
    doneReviewBtn.className = "done";
    doneReviewBtn.textContent = "Done Reviewing";
    doneReviewBtn.hidden = true;
    mainControls.append(pickBtn, sendBtn, doneReviewBtn);

    type DockMode = "bottom" | "left" | "right";
    const DOCK_KEY = "astro-dev-ai-annotate:dock";
    let dockMode: DockMode = "bottom";
    try {
      const saved = localStorage.getItem(DOCK_KEY);
      if (saved === "left" || saved === "right" || saved === "bottom") {
        dockMode = saved;
      }
    } catch {
      // Ignore storage errors
    }

    function makeDockBtn(mode: DockMode, title: string, svg: string) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "icon-only ghost";
      btn.style.padding = "4px";
      btn.title = title;
      btn.setAttribute("aria-label", title);
      btn.innerHTML = svg;
      btn.addEventListener("click", () => {
        dockMode = mode;
        try {
          localStorage.setItem(DOCK_KEY, mode);
        } catch {
          // Ignore storage errors
        }
        applyDockLayout(true);
      });
      return btn;
    }

    const dockLeftBtn = makeDockBtn(
      "left",
      "Dock left",
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect width="18" height="18" x="3" y="3" rx="2"/><path d="M9 3v18"/></svg>`
    );
    const dockBottomBtn = makeDockBtn(
      "bottom",
      "Dock bottom",
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect width="18" height="18" x="3" y="3" rx="2"/><path d="M3 15h18"/></svg>`
    );
    const dockRightBtn = makeDockBtn(
      "right",
      "Dock right",
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect width="18" height="18" x="3" y="3" rx="2"/><path d="M15 3v18"/></svg>`
    );
    dockControls.append(dockLeftBtn, dockBottomBtn, dockRightBtn);
    controls.append(mainControls, dockControls);

    const draftRow = document.createElement("div");
    draftRow.className = "row";
    draftRow.style.justifyContent = "space-between";
    const draftMeta = document.createElement("div");
    draftMeta.className = "meta";
    draftMeta.textContent =
      "Target: Whole page (or highlight text / Pick Element)";
    const clearTargetBtn = document.createElement("button");
    clearTargetBtn.className = "ghost";
    clearTargetBtn.textContent = "× Whole page";
    clearTargetBtn.style.fontSize = "11px";
    clearTargetBtn.hidden = true;
    draftRow.append(draftMeta, clearTargetBtn);

    const composer = document.createElement("div");
    composer.className = "composer";
    const commentInput = document.createElement("textarea");
    commentInput.placeholder = DEFAULT_PLACEHOLDER;

    const addBtn = document.createElement("button");
    addBtn.className = "add-corner icon-only";
    addBtn.title = "Add to queue (Cmd/Ctrl+Enter)";
    addBtn.setAttribute("aria-label", "Add to queue");
    addBtn.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8"/><path d="M8 10h4"/><path d="M8 14h6"/><path d="M18 3v6"/><path d="M15 6h6"/></svg>`;
    composer.append(commentInput, addBtn);

    const queueWrap = document.createElement("div");
    queueWrap.className = "queue-wrap";
    queueWrap.hidden = true;
    const queueToggleBtn = document.createElement("button");
    queueToggleBtn.className = "queue-toggle";
    const queueToggleLabel = document.createElement("span");
    queueToggleLabel.textContent = "Annotation Queue (0)";
    const queueCaret = document.createElement("span");
    queueCaret.style.display = "inline-flex";
    queueToggleBtn.append(queueToggleLabel, queueCaret);

    const listEl = document.createElement("div");
    listEl.className = "list";
    listEl.tabIndex = 0;
    queueWrap.append(queueToggleBtn, listEl);

    const logWrap = document.createElement("div");
    logWrap.className = "log-wrap";
    const logToggleBtn = document.createElement("button");
    logToggleBtn.className = "log-toggle";
    const logCaret = document.createElement("span");
    logCaret.style.display = "inline-flex";
    const logToggleStatus = document.createElement("span");
    logToggleStatus.className = "log-toggle-status";
    logToggleStatus.textContent = "AI Relay Log · idle";
    logToggleBtn.append(logCaret, logToggleStatus);

    const logBoxWrap = document.createElement("div");
    logBoxWrap.className = "log-box";
    logBoxWrap.hidden = true;

    const clearLogBtn = document.createElement("button");
    clearLogBtn.className = "log-clear icon-only";
    clearLogBtn.title = "Clear log";
    clearLogBtn.setAttribute("aria-label", "Clear log");
    clearLogBtn.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8"/><path d="M8 10h4"/><path d="M8 14h6"/><path d="M17 3l4 4"/><path d="M21 3l-4 4"/></svg>`;

    const logEl = document.createElement("div");
    logEl.className = "log";
    logEl.textContent = "AI relay idle.";
    logBoxWrap.append(logEl, clearLogBtn);
    logWrap.append(logToggleBtn, logBoxWrap);

    function setCaretIcon(el: HTMLElement, expanded: boolean) {
      el.innerHTML = expanded
        ? `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>`
        : `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m9 18 6-6-6-6"/></svg>`;
    }

    let queueExpanded = true;
    let logExpanded = false;
    setCaretIcon(queueCaret, queueExpanded);
    setCaretIcon(logCaret, logExpanded);

    queueToggleBtn.addEventListener("click", () => {
      queueExpanded = !queueExpanded;
      listEl.hidden = !queueExpanded;
      setCaretIcon(queueCaret, queueExpanded);
    });

    logToggleBtn.addEventListener("click", () => {
      logExpanded = !logExpanded;
      logBoxWrap.hidden = !logExpanded;
      setCaretIcon(logCaret, logExpanded);
    });

    clearLogBtn.addEventListener("click", () => {
      logEl.replaceChildren();
      logEl.textContent = "AI relay idle.";
      logToggleStatus.textContent = "AI Relay Log · idle";
    });

    // Clicking outside the annotation queue collapses it. Use `click` (not
    // `mousedown`) so the layout shift happens after the click completes;
    // collapsing on mousedown moved the Send button out from under the pointer
    // and swallowed the click.
    win.addEventListener("click", (e) => {
      if (queue.length === 0 || !queueExpanded) return;
      const target = e.target as Node | null;
      if (target && !queueWrap.contains(target) && target !== addBtn) {
        queueExpanded = false;
        listEl.hidden = true;
        setCaretIcon(queueCaret, false);
      }
    });

    wrap.append(controls, draftRow, composer, queueWrap, logWrap);
    win.append(style, wrap);
    canvas.appendChild(win);

    function applyDockLayout(isOpen: boolean) {
      dockLeftBtn.style.color = dockMode === "left" ? colors.accent : "";
      dockBottomBtn.style.color = dockMode === "bottom" ? colors.accent : "";
      dockRightBtn.style.color = dockMode === "right" ? colors.accent : "";

      if (!isOpen || dockMode === "bottom") {
        win.style.position = "";
        win.style.top = "";
        win.style.bottom = "";
        win.style.left = "";
        win.style.right = "";
        win.style.width = "";
        win.style.maxWidth = "";
        win.style.height = "";
        win.style.maxHeight = "";
        win.style.transform = "";
        win.style.zIndex = "";
        document.body.style.paddingLeft = "";
        document.body.style.paddingRight = "";
        return;
      }

      const paneWidth = 340;
      win.style.position = "fixed";
      win.style.top = "0";
      win.style.bottom = "0";
      win.style.width = `${paneWidth}px`;
      win.style.maxWidth = "90vw";
      win.style.height = "100vh";
      win.style.maxHeight = "100vh";
      win.style.transform = "none";
      win.style.zIndex = "2147483645";
      if (dockMode === "left") {
        win.style.left = "0";
        win.style.right = "auto";
        if (window.innerWidth >= 900) {
          document.body.style.paddingLeft = `${paneWidth}px`;
          document.body.style.paddingRight = "";
        }
      } else {
        win.style.right = "0";
        win.style.left = "auto";
        if (window.innerWidth >= 900) {
          document.body.style.paddingRight = `${paneWidth}px`;
          document.body.style.paddingLeft = "";
        }
      }
    }

    app.onToggled(({ state }) => {
      applyDockLayout(state);
    });

    // Floating Glean/Medium-style Annotate pill near text selection
    const pill = document.createElement("button");
    pill.id = "__astro_ai_annotate_pill";
    pill.type = "button";
    pill.textContent = "✦ Annotate";
    pill.hidden = true;
    pill.style.cssText = `position:fixed;z-index:2147483646;padding:5px 11px;border-radius:999px;border:1px solid ${colors.accent};background:#0f172a;color:#f8fafc;font:600 12px/1.2 ui-sans-serif,system-ui,sans-serif;box-shadow:0 6px 18px rgba(0,0,0,0.35);cursor:pointer;`;
    document.body.appendChild(pill);

    // Diagonal hover card showing Original text in complementary color
    const diffCard = document.createElement("div");
    diffCard.id = "__astro_ai_annotate_diff_card";
    diffCard.hidden = true;
    diffCard.style.cssText = `position:fixed;z-index:2147483646;max-width:340px;padding:10px 12px;border-radius:8px;border:1px solid ${colors.complement};background:#0f172a;color:#f8fafc;font:12px/1.45 ui-sans-serif,system-ui,sans-serif;box-shadow:0 10px 26px rgba(0,0,0,0.45);`;
    const diffBadge = document.createElement("div");
    diffBadge.style.cssText = `font-size:10px;font-weight:700;text-transform:uppercase;letter-spacing:0.06em;color:${colors.complement};margin-bottom:4px;`;
    diffBadge.textContent = "Original";
    const diffOriginal = document.createElement("div");
    diffOriginal.style.cssText = `padding:6px 8px;border-radius:5px;background:${colors.complementRgba};border-left:3px solid ${colors.complement};margin-bottom:6px;white-space:pre-wrap;`;
    const diffNote = document.createElement("div");
    diffNote.style.cssText = "font-size:11px;color:#cbd5e1;margin-bottom:8px;";
    const diffActions = document.createElement("div");
    diffActions.style.cssText = "display:flex;align-items:center;gap:6px;";
    const diffDismiss = document.createElement("button");
    diffDismiss.type = "button";
    diffDismiss.title = "Accept";
    diffDismiss.setAttribute("aria-label", "Accept");
    diffDismiss.style.cssText = `display:inline-flex;align-items:center;justify-content:center;padding:4px;border-radius:5px;border:1px solid ${colors.complement};background:#1e293b;color:#f8fafc;cursor:pointer;`;
    diffDismiss.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M18 6 7 17l-5-5"/><path d="m22 10-7.5 7.5L13 16"/></svg>`;
    const diffRefineBtn = document.createElement("button");
    diffRefineBtn.type = "button";
    diffRefineBtn.title = "Request another edit";
    diffRefineBtn.setAttribute("aria-label", "Request another edit");
    diffRefineBtn.style.cssText = `display:inline-flex;align-items:center;justify-content:center;padding:4px;border-radius:5px;border:1px solid ${colors.accent};background:#1e293b;color:#f8fafc;cursor:pointer;`;
    diffRefineBtn.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><path d="M14.5 3.5a2.1 2.1 0 0 1 3 3L7 17l-4 1 1-4z"/><path d="M11 21h6a4 4 0 0 0 4-4v-4"/><path d="m18 15 3-3 3 3"/></svg>`;
    const diffRevertBtn = document.createElement("button");
    diffRevertBtn.type = "button";
    diffRevertBtn.title = "Revert this AI edit";
    diffRevertBtn.setAttribute("aria-label", "Revert this AI edit");
    diffRevertBtn.style.cssText = `display:inline-flex;align-items:center;justify-content:center;padding:4px;border-radius:5px;border:1px solid #4b5563;background:#1e293b;color:#f8fafc;cursor:pointer;`;
    diffRevertBtn.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><path d="M9 14L4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 5.5 5.5v0a5.5 5.5 0 0 1-5.5 5.5H11"/></svg>`;
    diffActions.append(diffDismiss, diffRefineBtn, diffRevertBtn);
    diffCard.append(diffBadge, diffOriginal, diffNote, diffActions);
    document.body.appendChild(diffCard);

    type QueueItemStatus = "queued" | "in-progress" | "done" | "error";
    interface QueuedAnnotation extends AnnotationItem {
      status: QueueItemStatus;
      rowKind?: "annotation" | "unattributed";
      jobId?: string;
      serverRunId?: string;
      /** The change this annotation asks to edit again. */
      refinesChangeId?: string;
    }

    interface RefineContext {
      changeId: string;
      file?: string;
      previousEdit: PreviousEdit;
    }

    const queue: QueuedAnnotation[] = [];
    const queuedRanges = new Map<string, Range>();
    let currentServerRunId = cfg.serverRunId ?? "";
    let revertableIds = new Set<string>();
    let revertableChangeIds = new Set<string>();
    let revertableJobIds = new Set<string>();
    let picking = false;
    let hoveredEl: HTMLElement | null = null;
    let hoveredPrevOutline = "";
    let selectedEl: Element | null = null;
    let selectedText: string | undefined;
    let pendingRange: Range | null = null;
    let refineContext: RefineContext | null = null;
    let activeDiffChangeId: string | null = null;
    let activeDiffEl: Element | null = null;
    let submitInFlight = false;
    let hideDiffTimer: number | null = null;

    function refreshEditedGlows() {
      for (const el of document.querySelectorAll("[data-ai-annotate-edited]")) {
        el.removeAttribute("data-ai-annotate-edited");
        el.removeAttribute("data-ai-annotate-change");
      }
      const items = loadEditedReviews(window.location.pathname);
      doneReviewBtn.hidden = items.length === 0;
      doneReviewBtn.textContent = `Done Reviewing (${items.length})`;

      for (const item of items) {
        for (const target of findDomTargetsForChange(item)) {
          target.setAttribute("data-ai-annotate-edited", item.changeId);
          target.setAttribute("data-ai-annotate-change", item.changeId);
        }
      }
    }

    refreshEditedGlows();

    // Re-apply glows after Astro HMR or ViewTransitions swap DOM content
    let hmrSyncTimer: number | null = null;
    const observer = new MutationObserver(() => {
      if (loadEditedReviews(window.location.pathname).length === 0) return;
      if (hmrSyncTimer !== null) window.clearTimeout(hmrSyncTimer);
      hmrSyncTimer = window.setTimeout(() => {
        hmrSyncTimer = null;
        refreshEditedGlows();
      }, 60);
    });
    observer.observe(document.body, { childList: true, subtree: true });
    document.addEventListener("astro:page-load", refreshEditedGlows);

    doneReviewBtn.addEventListener("click", () => {
      saveEditedReviews(window.location.pathname, []);
      diffCard.hidden = true;
      refreshEditedGlows();
    });

    diffDismiss.addEventListener("click", () => {
      if (!activeDiffChangeId) return;
      const reviews = loadEditedReviews(window.location.pathname);
      const accepted = reviews.find((i) => i.changeId === activeDiffChangeId);
      const acceptedEls = accepted ? findDomTargetsForChange(accepted) : [];
      const remaining = remainingAfterAccept(
        reviews,
        activeDiffChangeId,
        (earlier) =>
          findDomTextMatches(earlier).some((el) => !acceptedEls.includes(el))
      );
      saveEditedReviews(window.location.pathname, remaining);
      diffCard.hidden = true;
      activeDiffChangeId = null;
      refreshEditedGlows();
    });

    diffCard.addEventListener("mouseenter", () => {
      if (hideDiffTimer !== null) {
        window.clearTimeout(hideDiffTimer);
        hideDiffTimer = null;
      }
    });
    diffCard.addEventListener("mouseleave", () => {
      diffCard.hidden = true;
    });

    document.addEventListener("mouseover", (e) => {
      const target = e.target as Element | null;
      const editedEl = target?.closest("[data-ai-annotate-edited]");
      if (!editedEl) return;
      const changeId =
        editedEl.getAttribute("data-ai-annotate-change") ??
        editedEl.getAttribute("data-ai-annotate-edited");
      const item = loadEditedReviews(window.location.pathname).find(
        (i) => i.changeId === changeId
      );
      if (!item) return;

      if (hideDiffTimer !== null) {
        window.clearTimeout(hideDiffTimer);
        hideDiffTimer = null;
      }

      activeDiffChangeId = item.changeId;
      activeDiffEl = editedEl;
      diffOriginal.textContent = item.originalText || "(new content added)";
      const locPrefix = item.file
        ? `${item.file}${item.line ? `:${item.line}` : ""} · `
        : "";
      diffNote.textContent = `${locPrefix}Prompt: ${item.comment}`;

      const serverRestarted = Boolean(
        item.serverRunId &&
        currentServerRunId &&
        item.serverRunId !== currentServerRunId
      );
      const isPending = isPendingReview(item);
      // A pending edit from an earlier server run can no longer be in progress
      const isRunning = isPending && !serverRestarted;
      diffRefineBtn.hidden = isRunning;
      diffRefineBtn.style.display = isRunning ? "none" : "inline-flex";
      if (serverRestarted) {
        diffRevertBtn.hidden = false;
        diffRevertBtn.disabled = true;
        diffRevertBtn.style.opacity = "0.45";
        diffRevertBtn.style.cursor = "not-allowed";
        diffRevertBtn.title = "Revert unavailable (dev server restarted)";
        diffRevertBtn.setAttribute(
          "aria-label",
          "Revert unavailable (dev server restarted)"
        );
      } else if (!isPending && revertableChangeIds.has(item.changeId)) {
        const sharedCount = item.annotationIds.length;
        const label =
          sharedCount > 1
            ? `Revert this AI change (shared by ${sharedCount} annotations)`
            : "Revert this AI change";
        diffRevertBtn.hidden = false;
        diffRevertBtn.disabled = false;
        diffRevertBtn.style.opacity = "1";
        diffRevertBtn.style.cursor = "pointer";
        diffRevertBtn.title = label;
        diffRevertBtn.setAttribute("aria-label", label);
      } else {
        diffRevertBtn.hidden = true;
      }

      const rect = editedEl.getBoundingClientRect();
      // Position diagonally off the top-right corner (or bottom-right if near top)
      const top = rect.top > 130 ? rect.top - 110 : rect.bottom + 12;
      const left = Math.min(rect.right - 20, window.innerWidth - 360);
      diffCard.style.top = `${Math.max(8, top)}px`;
      diffCard.style.left = `${Math.max(8, left)}px`;
      diffCard.hidden = false;
    });

    document.addEventListener("mouseout", (e) => {
      const target = e.target as Element | null;
      if (!target?.closest("[data-ai-annotate-edited]")) return;
      hideDiffTimer = window.setTimeout(() => {
        diffCard.hidden = true;
      }, 220);
    });

    function refreshHighlights() {
      const ranges = Array.from(queuedRanges.values());
      if (pendingRange) ranges.push(pendingRange);
      syncCssHighlights(ranges);
    }

    function clearHoverOutline() {
      if (hoveredEl) {
        hoveredEl.style.outline = hoveredPrevOutline;
        hoveredEl = null;
        hoveredPrevOutline = "";
      }
    }

    function statusIconSvg(status: QueueItemStatus): string {
      if (status === "in-progress") {
        return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M21 12a9 9 0 1 1-6.219-8.56"/></svg>`;
      }
      if (status === "done") {
        return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="m9 12 2 2 4-4"/></svg>`;
      }
      if (status === "error") {
        return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="m15 9-6 6"/><path d="m9 9 6 6"/></svg>`;
      }
      return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>`;
    }

    function renderQueue() {
      const pendingCount = queue.filter((q) => q.status === "queued").length;
      sendLabel.textContent = `Send to AI (${pendingCount})`;
      sendBtn.disabled = pendingCount === 0;
      queueWrap.hidden = queue.length === 0;
      queueToggleLabel.textContent = `Annotation Queue (${queue.length})`;
      listEl.hidden = !queueExpanded;
      setCaretIcon(queueCaret, queueExpanded);
      listEl.replaceChildren();
      for (const item of queue) {
        const row = document.createElement("div");
        row.className = "item";
        const main = document.createElement("div");
        main.className = "item-main";
        const statusEl = document.createElement("span");
        statusEl.className = `item-status ${item.status}`;
        statusEl.title = item.status;
        statusEl.innerHTML = statusIconSvg(item.status);
        const body = document.createElement("div");
        const title = document.createElement("div");
        title.textContent = item.comment;
        const meta = document.createElement("div");
        meta.className = "meta";
        const snippet = item.selectedText
          ? `"${item.selectedText.slice(0, 60)}"`
          : item.text.slice(0, 60);
        meta.textContent = `${item.tagName}: ${snippet}`;
        body.append(title, meta);
        main.append(statusEl, body);

        const actions = document.createElement("div");
        actions.className = "row";
        actions.style.gap = "4px";
        if (item.status === "done") {
          const serverRestarted = Boolean(
            item.serverRunId &&
            currentServerRunId &&
            item.serverRunId !== currentServerRunId
          );
          const isUnattributed = item.rowKind === "unattributed";
          const canRevertRow =
            !serverRestarted &&
            (isUnattributed
              ? Boolean(item.jobId && revertableJobIds.has(item.jobId))
              : revertableIds.has(item.id));

          if (serverRestarted || canRevertRow) {
            const itemRevertBtn = document.createElement("button");
            itemRevertBtn.className = "icon-only";
            itemRevertBtn.style.padding = "4px";
            itemRevertBtn.disabled = serverRestarted;
            const label = serverRestarted
              ? "Revert unavailable (dev server restarted)"
              : isUnattributed
                ? "Revert unattributed changes from this run"
                : "Revert this AI edit";
            itemRevertBtn.title = label;
            itemRevertBtn.setAttribute("aria-label", label);
            itemRevertBtn.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><path d="M9 14L4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 5.5 5.5v0a5.5 5.5 0 0 1-5.5 5.5H11"/></svg>`;
            if (!serverRestarted) {
              itemRevertBtn.addEventListener("click", () => {
                if (isUnattributed && item.jobId) {
                  void revertTarget({
                    jobId: item.jobId,
                    unattributedOnly: true,
                  });
                } else {
                  void revertTarget({ annotationId: item.id });
                }
              });
            }
            actions.append(itemRevertBtn);
          }
        }

        const removeBtn = document.createElement("button");
        removeBtn.textContent = "×";
        removeBtn.addEventListener("click", () => {
          const idx = queue.findIndex((q) => q.id === item.id);
          if (idx >= 0) queue.splice(idx, 1);
          queuedRanges.delete(item.id);
          refreshHighlights();
          renderQueue();
        });
        actions.append(removeBtn);
        row.append(main, actions);
        listEl.append(row);
      }
    }

    function appendLog(event: RelayProgressEvent) {
      const line = document.createElement("div");
      const text = `[${event.stage}] ${event.message}`;
      line.textContent = text;
      logEl.append(line);
      logEl.scrollTop = logEl.scrollHeight;
      logToggleStatus.textContent = `AI Relay Log · ${text}`;
    }

    function applyStatusPayload(data: {
      serverRunId?: string;
      revertableIds?: string[];
      revertableChangeIds?: string[];
      revertableJobIds?: string[];
    }) {
      if (typeof data.serverRunId === "string" && data.serverRunId) {
        currentServerRunId = data.serverRunId;
      }
      if (Array.isArray(data.revertableIds)) {
        revertableIds = new Set(data.revertableIds);
      }
      if (Array.isArray(data.revertableChangeIds)) {
        revertableChangeIds = new Set(data.revertableChangeIds);
      }
      if (Array.isArray(data.revertableJobIds)) {
        revertableJobIds = new Set(data.revertableJobIds);
      }
    }

    let pendingSyncTimer: number | null = null;

    function recoverPendingReviews(data: {
      activeAnnotationIds?: string[];
      jobs?: Array<{ annotationIds: string[]; changes: ChangeSummary[] }>;
    }) {
      // While this page's own submit is in flight, its response settles them
      if (submitInFlight || !data.jobs || !data.activeAnnotationIds) return;
      const route = window.location.pathname;
      const before = loadEditedReviews(route);
      const after = reconcilePendingReviews(before, {
        serverRunId: currentServerRunId,
        activeAnnotationIds: data.activeAnnotationIds,
        jobs: data.jobs,
      });
      if (
        after.map((r) => r.changeId).join() !==
        before.map((r) => r.changeId).join()
      ) {
        saveEditedReviews(route, after);
        diffCard.hidden = true;
        refreshEditedGlows();
      }
      const stillRunning = after.some(
        (r) => isPendingReview(r) && r.serverRunId === currentServerRunId
      );
      if (stillRunning && pendingSyncTimer === null) {
        pendingSyncTimer = window.setTimeout(() => {
          pendingSyncTimer = null;
          void syncServerStatus();
        }, 1000);
      }
    }

    async function syncServerStatus() {
      try {
        const res = await fetch(`${cfg.endpointPrefix}/status`, {
          headers: {
            "x-annotate-token": cfg.csrfToken,
          },
        });
        if (res.ok) {
          const data = (await res.json()) as {
            serverRunId?: string;
            revertableIds?: string[];
            revertableChangeIds?: string[];
            revertableJobIds?: string[];
            activeAnnotationIds?: string[];
            jobs?: Array<{ annotationIds: string[]; changes: ChangeSummary[] }>;
          };
          applyStatusPayload(data);
          recoverPendingReviews(data);
          renderQueue();
        }
      } catch {
        // Ignore offline/startup errors
      }
    }

    async function revertTarget(req: RevertRequest) {
      const res = await fetch(`${cfg.endpointPrefix}/revert`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-annotate-token": cfg.csrfToken,
        },
        body: JSON.stringify(req),
      });

      let data: {
        ok?: boolean;
        error?: string;
        conflicts?: RevertConflict[];
        revertedIds?: string[];
        revertedChangeIds?: string[];
        serverRunId?: string;
        revertableIds?: string[];
        revertableChangeIds?: string[];
        revertableJobIds?: string[];
      } = {};
      try {
        data = (await res.json()) as typeof data;
      } catch {
        // Ignore malformed response
      }

      applyStatusPayload(data);

      if (!res.ok) {
        const msg =
          data.error ??
          `Revert failed (HTTP ${res.status}): target changed since AI edit.`;
        logExpanded = true;
        logBoxWrap.hidden = false;
        setCaretIcon(logCaret, true);
        appendLog({
          stage: "error",
          message: msg,
          timestamp: Date.now(),
        });
        renderQueue();
        return;
      }

      if (Array.isArray(data.conflicts) && data.conflicts.length > 0) {
        logExpanded = true;
        logBoxWrap.hidden = false;
        setCaretIcon(logCaret, true);
        appendLog({
          stage: "error",
          message: `Skipped conflicting change(s): ${data.conflicts.map((c) => c.reason).join(" ")}`,
          timestamp: Date.now(),
        });
      }

      const revertedAnns = new Set(data.revertedIds ?? []);
      const revertedChgs = new Set(data.revertedChangeIds ?? []);

      for (let i = queue.length - 1; i >= 0; i--) {
        const q = queue[i];
        if (q.rowKind === "unattributed") {
          if (
            (req.unattributedOnly && q.jobId === req.jobId) ||
            (q.jobId && !revertableJobIds.has(q.jobId))
          ) {
            queue.splice(i, 1);
          }
        } else if (revertedAnns.has(q.id)) {
          queue.splice(i, 1);
        }
      }

      const remaining = loadEditedReviews(window.location.pathname).filter(
        (i) => !revertedChgs.has(i.changeId)
      );
      saveEditedReviews(window.location.pathname, remaining);
      diffCard.hidden = true;
      activeDiffChangeId = null;
      refreshEditedGlows();
      renderQueue();
    }

    diffRevertBtn.addEventListener("click", () => {
      if (!activeDiffChangeId || diffRevertBtn.disabled) return;
      void revertTarget({ changeId: activeDiffChangeId });
    });

    void syncServerStatus();

    const evtSource = new EventSource(
      `${cfg.endpointPrefix}/events?token=${encodeURIComponent(cfg.csrfToken)}`
    );
    evtSource.onmessage = (e) => {
      try {
        const parsed = JSON.parse(e.data) as RelayProgressEvent;
        appendLog(parsed);
        if (!submitInFlight && parsed.stage === "done") {
          refreshEditedGlows();
          void syncServerStatus();
        }
      } catch {
        // Ignore keepalive or malformed event
      }
    };

    function setRefineContext(ctx: RefineContext | null) {
      refineContext = ctx;
      commentInput.placeholder = ctx ? REFINE_PLACEHOLDER : DEFAULT_PLACEHOLDER;
    }

    function resetTarget() {
      setRefineContext(null);
      selectedEl = null;
      selectedText = undefined;
      pendingRange = null;
      clearTargetBtn.hidden = true;
      draftMeta.textContent =
        "Target: Whole page (or highlight text / Pick Element)";
      refreshHighlights();
    }

    clearTargetBtn.addEventListener("click", resetTarget);

    function activateDraftForSelection(
      range: Range,
      text: string,
      el: Element
    ) {
      setRefineContext(null);
      selectedEl = el;
      selectedText = text;
      pendingRange = range.cloneRange();
      refreshHighlights();
      clearTargetBtn.hidden = false;
      draftMeta.textContent = `Selected text: "${text.slice(0, 65)}${text.length > 65 ? "..." : ""}" (in <${el.tagName.toLowerCase()}>)`;
      app.toggleState({ state: true });
      commentInput.focus();
    }

    let candidateSelection: {
      range: Range;
      text: string;
      el: Element;
    } | null = null;

    // Keep the page's text selection when the button is pressed
    diffRefineBtn.addEventListener("mousedown", (e) => {
      e.preventDefault();
    });

    diffRefineBtn.addEventListener("click", () => {
      const item = loadEditedReviews(window.location.pathname).find(
        (i) => i.changeId === activeDiffChangeId
      );
      if (!item) return;
      // HMR may have replaced the hovered element since the card opened
      const passage = activeDiffEl?.isConnected
        ? activeDiffEl
        : findDomTargetsForChange(item)[0];
      if (!passage) return;

      const sel = window.getSelection();
      const selText = sel?.toString().trim() ?? "";
      let range = document.createRange();
      range.selectNodeContents(passage);
      let text = (passage.textContent ?? "").trim();
      if (sel && sel.rangeCount > 0 && selText.length > 0) {
        const selRange = sel.getRangeAt(0);
        if (passage.contains(selRange.commonAncestorContainer)) {
          range = selRange;
          text = selText;
        }
      }

      diffCard.hidden = true;
      pill.hidden = true;
      candidateSelection = null;
      activateDraftForSelection(range, text, passage);
      setRefineContext({
        changeId: item.changeId,
        file: item.file,
        previousEdit: {
          originalText: item.originalText,
          comment: item.comment,
        },
      });
    });

    document.addEventListener("mouseup", (e) => {
      const target = e.target as Element | null;
      if (
        !target ||
        target === pill ||
        diffCard.contains(target) ||
        target.closest("astro-dev-toolbar")
      ) {
        return;
      }
      if (picking) return;

      const sel = window.getSelection();
      const text = sel?.toString().trim() ?? "";
      if (!sel || sel.rangeCount === 0 || text.length === 0) {
        pill.hidden = true;
        candidateSelection = null;
        return;
      }

      const range = sel.getRangeAt(0);
      const rect = range.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) {
        pill.hidden = true;
        return;
      }

      const container = range.commonAncestorContainer;
      const el =
        container.nodeType === Node.ELEMENT_NODE
          ? (container as Element)
          : container.parentElement;
      if (!el) return;

      candidateSelection = { range: range.cloneRange(), text, el };
      const top = Math.max(8, rect.top - 36);
      const left = Math.min(
        Math.max(8, rect.left + rect.width / 2 - 44),
        window.innerWidth - 110
      );
      pill.style.top = `${top}px`;
      pill.style.left = `${left}px`;
      pill.hidden = false;
    });

    pill.addEventListener("mousedown", (e) => {
      e.preventDefault();
    });

    pill.addEventListener("click", () => {
      if (!candidateSelection) return;
      const { range, text, el } = candidateSelection;
      pill.hidden = true;
      candidateSelection = null;
      activateDraftForSelection(range, text, el);
    });

    document.addEventListener(
      "mouseover",
      (e) => {
        if (!picking) return;
        const target = e.target as HTMLElement | null;
        if (
          !target ||
          target === pill ||
          diffCard.contains(target) ||
          target.closest("astro-dev-toolbar")
        ) {
          return;
        }
        clearHoverOutline();
        hoveredEl = target;
        hoveredPrevOutline = target.style.outline;
        target.style.outline = `2px dashed ${colors.accent}`;
      },
      true
    );

    const onClickPage = (e: MouseEvent) => {
      const target = e.target as Element | null;
      if (
        !target ||
        target === pill ||
        diffCard.contains(target) ||
        target.closest("astro-dev-toolbar")
      ) {
        return;
      }

      if (!picking) {
        const selText = window.getSelection()?.toString().trim() ?? "";
        if (!selText && dockMode === "bottom") {
          app.toggleState({ state: false });
        }
        return;
      }

      e.preventDefault();
      e.stopPropagation();
      picking = false;
      win.style.opacity = "";
      win.style.pointerEvents = "";
      clearHoverOutline();
      pickBtn.textContent = "Pick Element";

      const sel = window.getSelection();
      const text = sel?.toString().trim() ?? "";
      if (sel && sel.rangeCount > 0 && text.length > 0) {
        activateDraftForSelection(sel.getRangeAt(0), text, target);
        return;
      }

      setRefineContext(null);
      selectedEl = target;
      selectedText = undefined;
      pendingRange = null;
      refreshHighlights();
      clearTargetBtn.hidden = false;
      draftMeta.textContent = `Selected <${target.tagName.toLowerCase()}> (${buildSelector(target)})`;
      commentInput.focus();
    };

    document.addEventListener("click", onClickPage, true);

    pickBtn.addEventListener("click", () => {
      picking = !picking;
      if (!picking) clearHoverOutline();
      win.style.opacity = picking ? "0.18" : "";
      win.style.pointerEvents = picking ? "none" : "";
      pickBtn.textContent = picking ? "Click Page Element..." : "Pick Element";
    });

    addBtn.addEventListener("click", () => {
      if (!commentInput.value.trim()) return;
      const id = createTypeId("ann");
      const fullText = selectedEl
        ? (selectedEl.textContent ?? "").trim()
        : document.title || window.location.pathname;
      // Drop completed items from previous runs when queueing fresh edits
      for (let i = queue.length - 1; i >= 0; i--) {
        if (queue[i].status === "done") queue.splice(i, 1);
      }
      queue.push({
        id,
        selector: selectedEl
          ? buildSelector(selectedEl)
          : "article, main, body",
        tagName: selectedEl ? selectedEl.tagName.toLowerCase() : "page",
        selectedText,
        sourceFile:
          selectedEl
            ?.closest("[data-astro-source-file]")
            ?.getAttribute("data-astro-source-file") ?? refineContext?.file,
        text: fullText.slice(0, 240),
        context: selectedEl
          ? (selectedEl.parentElement?.textContent ?? "").trim().slice(0, 400)
          : "Whole-page commentary",
        route: window.location.pathname,
        comment: commentInput.value.trim(),
        previousEdit: refineContext?.previousEdit,
        refinesChangeId: refineContext?.changeId,
        createdAt: new Date().toISOString(),
        status: "queued",
      });
      if (pendingRange) {
        queuedRanges.set(id, pendingRange);
        pendingRange = null;
      }
      commentInput.value = "";
      resetTarget();
      queueExpanded = true;
      renderQueue();
      listEl.focus();
    });

    commentInput.addEventListener("keydown", (e) => {
      if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
        e.preventDefault();
        e.stopPropagation();
        addBtn.click();
      }
    });

    listEl.addEventListener("keydown", (e) => {
      if (
        (e.metaKey || e.ctrlKey) &&
        e.key === "Enter" &&
        queue.length > 0 &&
        !sendBtn.disabled
      ) {
        e.preventDefault();
        e.stopPropagation();
        sendBtn.click();
      }
    });

    sendBtn.addEventListener("click", async () => {
      const pendingItems = queue.filter((q) => q.status === "queued");
      if (pendingItems.length === 0 || submitInFlight) return;
      submitInFlight = true;
      sendBtn.disabled = true;
      for (const item of pendingItems) {
        item.status = "in-progress";
      }
      renderQueue();
      logEl.replaceChildren();
      appendLog({
        stage: "thinking",
        message: "Submitting annotations...",
        timestamp: Date.now(),
      });

      const route = window.location.pathname;
      const previousReviews = loadEditedReviews(route);
      const provisionalReviews: EditedReviewItem[] = pendingItems.map((q) => ({
        changeId: pendingReviewId(q.id),
        annotationIds: [q.id],
        serverRunId: currentServerRunId,
        selector: q.selector,
        originalText: q.selectedText ?? q.text,
        comment: q.comment,
        supersedes: collectSuperseded(
          q.refinesChangeId ? [q.refinesChangeId] : [],
          previousReviews
        ),
      }));
      // Persist provisional entries before fetch in case Astro triggers a full reload mid-turn
      saveEditedReviews(route, [...previousReviews, ...provisionalReviews]);

      try {
        const res = await fetch(`${cfg.endpointPrefix}/submit`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-annotate-token": cfg.csrfToken,
          },
          body: JSON.stringify({
            route,
            annotations: pendingItems,
          }),
        });

        if (res.status === 409) {
          // Single-flight lock busy: restore items to "queued" so nothing is lost
          for (const item of pendingItems) {
            item.status = "queued";
          }
          saveEditedReviews(route, previousReviews);
          renderQueue();
          refreshEditedGlows();
          logExpanded = true;
          logBoxWrap.hidden = false;
          setCaretIcon(logCaret, true);
          appendLog({
            stage: "error",
            message:
              "Another AI edit job is already running — wait for it to finish, then send again.",
            timestamp: Date.now(),
          });
          return;
        }

        if (res.ok) {
          let data: {
            jobId?: string;
            serverRunId?: string;
            changes?: ChangeSummary[];
            revertableIds?: string[];
            revertableChangeIds?: string[];
            revertableJobIds?: string[];
          } = {};
          try {
            data = (await res.json()) as typeof data;
          } catch {
            // Ignore non-JSON mock responses
          }
          applyStatusPayload(data);

          const returnedChanges = Array.isArray(data.changes)
            ? data.changes
            : [];
          const changeReviews = buildChangeReviews(
            returnedChanges,
            provisionalReviews,
            currentServerRunId
          );

          saveEditedReviews(route, [...previousReviews, ...changeReviews]);

          for (const item of pendingItems) {
            item.status = "done";
            item.jobId = data.jobId;
            item.serverRunId = currentServerRunId;
            queuedRanges.delete(item.id);
          }

          const unattributed = returnedChanges.filter(
            (c) => c.annotationIds.length === 0
          );
          if (unattributed.length > 0 && data.jobId) {
            const files = Array.from(new Set(unattributed.map((c) => c.file)));
            queue.push({
              id: createTypeId("ann"),
              rowKind: "unattributed",
              jobId: data.jobId,
              serverRunId: currentServerRunId,
              selector: "",
              tagName: "files",
              text: files.join(", "),
              context: "",
              route,
              comment: `${unattributed.length} other file change${unattributed.length === 1 ? "" : "s"}`,
              createdAt: new Date().toISOString(),
              status: "done",
            });
          }

          pendingRange = null;
          refreshHighlights();
          renderQueue();
          refreshEditedGlows();
        } else {
          for (const item of pendingItems) {
            item.status = "error";
          }
          saveEditedReviews(route, previousReviews);
          renderQueue();
          refreshEditedGlows();
          appendLog({
            stage: "error",
            message: `Submit failed (HTTP ${res.status})`,
            timestamp: Date.now(),
          });
        }
      } finally {
        submitInFlight = false;
      }
    });
  },
});
