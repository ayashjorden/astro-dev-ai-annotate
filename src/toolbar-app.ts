import { defineToolbarApp } from "astro/toolbar";
import type { AnnotationItem, RelayProgressEvent } from "./types.js";

interface ClientConfig {
  endpointPrefix: string;
  csrfToken: string;
}

declare global {
  interface Window {
    __ASTRO_DEV_AI_ANNOTATE__?: ClientConfig;
  }
}

function buildSelector(el: Element): string {
  if (el.id) return `#${el.id}`;
  const parts: string[] = [];
  let current: Element | null = el;
  while (current && current !== document.body && parts.length < 4) {
    let part = current.tagName.toLowerCase();
    if (current.classList.length > 0) {
      part += `.${Array.from(current.classList).slice(0, 2).join(".")}`;
    }
    parts.unshift(part);
    current = current.parentElement;
  }
  return parts.join(" > ");
}

function ensureHighlightStyle(): void {
  if (document.getElementById("__astro_ai_annotate_hl_style")) return;
  const style = document.createElement("style");
  style.id = "__astro_ai_annotate_hl_style";
  style.textContent = `::highlight(ai-annotate) { background-color: rgba(20, 184, 166, 0.32); color: inherit; }`;
  document.head.appendChild(style);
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

export default defineToolbarApp({
  init(canvas, app) {
    const cfg: ClientConfig = window.__ASTRO_DEV_AI_ANNOTATE__ ?? {
      endpointPrefix: "/__astro_ai_annotate",
      csrfToken: "",
    };

    ensureHighlightStyle();

    const win = document.createElement("astro-dev-toolbar-window");
    const style = document.createElement("style");
    style.textContent = `
      .wrap { display: flex; flex-direction: column; gap: 10px; font-family: ui-sans-serif, system-ui, sans-serif; font-size: 13px; color: #e5e7eb; }
      .row { display: flex; gap: 8px; align-items: center; }
      button { cursor: pointer; border: 1px solid #4b5563; background: #1f2937; color: #f9fafb; border-radius: 6px; padding: 6px 10px; font-size: 12px; }
      button.primary { background: #0f766e; border-color: #14b8a6; }
      button:disabled { opacity: 0.5; cursor: not-allowed; }
      textarea { width: 100%; min-height: 54px; background: #111827; color: #f9fafb; border: 1px solid #374151; border-radius: 6px; padding: 6px 8px; font: inherit; box-sizing: border-box; }
      .list { display: flex; flex-direction: column; gap: 6px; max-height: 150px; overflow: auto; }
      .item { background: #111827; border: 1px solid #374151; border-radius: 6px; padding: 6px 8px; display: flex; justify-content: space-between; gap: 8px; }
      .meta { font-size: 11px; color: #9ca3af; }
      .log { background: #0b1120; border: 1px solid #1f2937; border-radius: 6px; padding: 6px 8px; max-height: 120px; overflow: auto; font-family: ui-monospace, monospace; font-size: 11px; }
    `;

    const wrap = document.createElement("div");
    wrap.className = "wrap";

    const controls = document.createElement("div");
    controls.className = "row";
    const pickBtn = document.createElement("button");
    pickBtn.textContent = "Pick Element";
    const sendBtn = document.createElement("button");
    sendBtn.className = "primary";
    sendBtn.textContent = "Send to AI (0)";
    sendBtn.disabled = true;
    controls.append(pickBtn, sendBtn);

    const draftMeta = document.createElement("div");
    draftMeta.className = "meta";
    draftMeta.textContent =
      "Highlight text on the page for the Annotate pill, or click Pick Element.";

    const commentInput = document.createElement("textarea");
    commentInput.placeholder =
      "Describe the edit you want for the selected text or element...";
    commentInput.hidden = true;

    const addBtn = document.createElement("button");
    addBtn.textContent = "Add to Queue";
    addBtn.hidden = true;

    const listEl = document.createElement("div");
    listEl.className = "list";

    const logHeader = document.createElement("div");
    logHeader.className = "row";
    logHeader.style.justifyContent = "space-between";
    const logLabel = document.createElement("span");
    logLabel.className = "meta";
    logLabel.textContent = "AI Relay Log";
    const clearLogBtn = document.createElement("button");
    clearLogBtn.textContent = "Clear Log";
    clearLogBtn.style.padding = "2px 8px";
    clearLogBtn.style.fontSize = "11px";
    logHeader.append(logLabel, clearLogBtn);

    const logEl = document.createElement("div");
    logEl.className = "log";
    logEl.textContent = "AI relay idle.";

    clearLogBtn.addEventListener("click", () => {
      logEl.replaceChildren();
      logEl.textContent = "AI relay idle.";
    });

    wrap.append(
      controls,
      draftMeta,
      commentInput,
      addBtn,
      listEl,
      logHeader,
      logEl
    );
    win.append(style, wrap);
    canvas.appendChild(win);

    // Floating Glean/Medium-style Annotate pill near text selection
    const pill = document.createElement("button");
    pill.id = "__astro_ai_annotate_pill";
    pill.type = "button";
    pill.textContent = "✦ Annotate";
    pill.hidden = true;
    pill.style.cssText =
      "position:fixed;z-index:2147483646;padding:5px 11px;border-radius:999px;border:1px solid #14b8a6;background:#0f172a;color:#f8fafc;font:600 12px/1.2 ui-sans-serif,system-ui,sans-serif;box-shadow:0 6px 18px rgba(0,0,0,0.35);cursor:pointer;";
    document.body.appendChild(pill);

    const queue: AnnotationItem[] = [];
    const queuedRanges = new Map<string, Range>();
    let picking = false;
    let hoveredEl: HTMLElement | null = null;
    let hoveredPrevOutline = "";
    let selectedEl: Element | null = null;
    let selectedText: string | undefined;
    let pendingRange: Range | null = null;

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

    function renderQueue() {
      sendBtn.textContent = `Send to AI (${queue.length})`;
      sendBtn.disabled = queue.length === 0;
      listEl.replaceChildren();
      for (const item of queue) {
        const row = document.createElement("div");
        row.className = "item";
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

        const removeBtn = document.createElement("button");
        removeBtn.textContent = "×";
        removeBtn.addEventListener("click", () => {
          const idx = queue.findIndex((q) => q.id === item.id);
          if (idx >= 0) queue.splice(idx, 1);
          queuedRanges.delete(item.id);
          refreshHighlights();
          renderQueue();
        });
        row.append(body, removeBtn);
        listEl.append(row);
      }
    }

    function appendLog(event: RelayProgressEvent) {
      const line = document.createElement("div");
      line.textContent = `[${event.stage}] ${event.message}`;
      logEl.append(line);
      logEl.scrollTop = logEl.scrollHeight;
    }

    const evtSource = new EventSource(
      `${cfg.endpointPrefix}/events?token=${encodeURIComponent(cfg.csrfToken)}`
    );
    evtSource.onmessage = (e) => {
      try {
        const parsed = JSON.parse(e.data) as RelayProgressEvent;
        appendLog(parsed);
      } catch {
        // Ignore keepalive or malformed event
      }
    };

    function activateDraftForSelection(
      range: Range,
      text: string,
      el: Element
    ) {
      selectedEl = el;
      selectedText = text;
      pendingRange = range.cloneRange();
      refreshHighlights();
      draftMeta.textContent = `Selected text: "${text.slice(0, 70)}${text.length > 70 ? "..." : ""}" (in <${el.tagName.toLowerCase()}>)`;
      commentInput.hidden = false;
      addBtn.hidden = false;
      app.toggleState({ state: true });
      commentInput.focus();
    }

    let candidateSelection: {
      range: Range;
      text: string;
      el: Element;
    } | null = null;

    document.addEventListener("mouseup", (e) => {
      const target = e.target as Element | null;
      if (!target || target === pill || target.closest("astro-dev-toolbar")) {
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
      // Prevent clearing window selection before click fires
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
        if (!target || target === pill || target.closest("astro-dev-toolbar")) {
          return;
        }
        clearHoverOutline();
        hoveredEl = target;
        hoveredPrevOutline = target.style.outline;
        target.style.outline = "2px dashed #14b8a6";
      },
      true
    );

    const onClickPage = (e: MouseEvent) => {
      if (!picking) return;
      const target = e.target as Element | null;
      if (!target || target.closest("astro-dev-toolbar")) return;
      e.preventDefault();
      e.stopPropagation();
      picking = false;
      clearHoverOutline();
      pickBtn.textContent = "Pick Element";

      const sel = window.getSelection();
      const text = sel?.toString().trim() ?? "";
      if (sel && sel.rangeCount > 0 && text.length > 0) {
        activateDraftForSelection(sel.getRangeAt(0), text, target);
        return;
      }

      selectedEl = target;
      selectedText = undefined;
      pendingRange = null;
      refreshHighlights();
      draftMeta.textContent = `Selected <${target.tagName.toLowerCase()}> (${buildSelector(target)})`;
      commentInput.hidden = false;
      addBtn.hidden = false;
      commentInput.focus();
    };

    document.addEventListener("click", onClickPage, true);

    pickBtn.addEventListener("click", () => {
      picking = !picking;
      if (!picking) clearHoverOutline();
      pickBtn.textContent = picking ? "Click Page Element..." : "Pick Element";
    });

    addBtn.addEventListener("click", () => {
      if (!selectedEl || !commentInput.value.trim()) return;
      const id = crypto.randomUUID();
      const fullText = (selectedEl.textContent ?? "").trim();
      queue.push({
        id,
        selector: buildSelector(selectedEl),
        tagName: selectedEl.tagName.toLowerCase(),
        selectedText,
        text: fullText.slice(0, 240),
        context: (selectedEl.parentElement?.textContent ?? "")
          .trim()
          .slice(0, 400),
        route: window.location.pathname,
        comment: commentInput.value.trim(),
        createdAt: new Date().toISOString(),
      });
      if (pendingRange) {
        queuedRanges.set(id, pendingRange);
        pendingRange = null;
      }
      commentInput.value = "";
      commentInput.hidden = true;
      addBtn.hidden = true;
      selectedEl = null;
      selectedText = undefined;
      draftMeta.textContent =
        "Added to queue. Highlight more text, Pick Element, or Send to AI.";
      refreshHighlights();
      renderQueue();
    });

    sendBtn.addEventListener("click", async () => {
      if (queue.length === 0) return;
      sendBtn.disabled = true;
      logEl.replaceChildren();
      appendLog({
        stage: "thinking",
        message: "Submitting annotations...",
        timestamp: Date.now(),
      });

      const res = await fetch(`${cfg.endpointPrefix}/submit`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-annotate-token": cfg.csrfToken,
        },
        body: JSON.stringify({
          route: window.location.pathname,
          annotations: queue,
        }),
      });

      if (res.ok) {
        queue.length = 0;
        queuedRanges.clear();
        pendingRange = null;
        refreshHighlights();
        renderQueue();
      } else {
        appendLog({
          stage: "error",
          message: `Submit failed (HTTP ${res.status})`,
          timestamp: Date.now(),
        });
        sendBtn.disabled = false;
      }
    });
  },
});
