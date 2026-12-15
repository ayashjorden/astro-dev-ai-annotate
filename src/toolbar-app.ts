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

export default defineToolbarApp({
  init(canvas) {
    const cfg: ClientConfig = window.__ASTRO_DEV_AI_ANNOTATE__ ?? {
      endpointPrefix: "/__astro_ai_annotate",
      csrfToken: "",
    };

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
      "Click Pick Element, then click any element on the page.";

    const commentInput = document.createElement("textarea");
    commentInput.placeholder =
      "Describe the edit you want for the selected element...";
    commentInput.hidden = true;

    const addBtn = document.createElement("button");
    addBtn.textContent = "Add to Queue";
    addBtn.hidden = true;

    const listEl = document.createElement("div");
    listEl.className = "list";

    const logEl = document.createElement("div");
    logEl.className = "log";
    logEl.textContent = "AI relay idle.";

    wrap.append(controls, draftMeta, commentInput, addBtn, listEl, logEl);
    win.append(style, wrap);
    canvas.appendChild(win);

    const queue: AnnotationItem[] = [];
    let picking = false;
    let selectedEl: Element | null = null;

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
        meta.textContent = `${item.tagName}: ${item.text.slice(0, 60)}`;
        body.append(title, meta);

        const removeBtn = document.createElement("button");
        removeBtn.textContent = "×";
        removeBtn.addEventListener("click", () => {
          const idx = queue.findIndex((q) => q.id === item.id);
          if (idx >= 0) queue.splice(idx, 1);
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

    const onClickPage = (e: MouseEvent) => {
      if (!picking) return;
      const target = e.target as Element | null;
      if (!target || target.closest("astro-dev-toolbar")) return;
      e.preventDefault();
      e.stopPropagation();
      picking = false;
      pickBtn.textContent = "Pick Element";
      selectedEl = target;
      draftMeta.textContent = `Selected <${target.tagName.toLowerCase()}> (${buildSelector(target)})`;
      commentInput.hidden = false;
      addBtn.hidden = false;
      commentInput.focus();
    };

    document.addEventListener("click", onClickPage, true);

    pickBtn.addEventListener("click", () => {
      picking = !picking;
      pickBtn.textContent = picking ? "Click Page Element..." : "Pick Element";
    });

    addBtn.addEventListener("click", () => {
      if (!selectedEl || !commentInput.value.trim()) return;
      const text = (selectedEl.textContent ?? "").trim();
      queue.push({
        id: crypto.randomUUID(),
        selector: buildSelector(selectedEl),
        tagName: selectedEl.tagName.toLowerCase(),
        text: text.slice(0, 240),
        context: (selectedEl.parentElement?.textContent ?? "")
          .trim()
          .slice(0, 400),
        route: window.location.pathname,
        comment: commentInput.value.trim(),
        createdAt: new Date().toISOString(),
      });
      commentInput.value = "";
      commentInput.hidden = true;
      addBtn.hidden = true;
      selectedEl = null;
      draftMeta.textContent =
        "Added to queue. Pick another element or Send to AI.";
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
