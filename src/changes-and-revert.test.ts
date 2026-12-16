import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  createRandomId,
  createTypeId,
  isValidPrefixedId,
  type AnnotationItem,
  type ChangeSummary,
  type RelayProgressEvent,
} from "./index.js";
import { createDevAnnotateMiddleware } from "./server.js";

function makeReqRes(opts: {
  method: string;
  url: string;
  token?: string;
  body?: unknown;
}) {
  const req = new EventEmitter() as IncomingMessage & {
    method: string;
    url: string;
    headers: Record<string, string>;
    [Symbol.asyncIterator]: () => AsyncGenerator<Buffer>;
  };
  req.method = opts.method;
  req.url = opts.url;
  req.headers = {
    host: "localhost:4321",
    "x-annotate-token": opts.token ?? "tok",
  };
  req[Symbol.asyncIterator] = async function* () {
    if (opts.body !== undefined) {
      yield Buffer.from(JSON.stringify(opts.body));
    }
  };

  let statusCode = 200;
  let body = "";
  const chunks: string[] = [];
  const res = {
    set statusCode(code: number) {
      statusCode = code;
    },
    get statusCode() {
      return statusCode;
    },
    setHeader() {},
    write(chunk: string) {
      chunks.push(chunk);
      body += chunk;
      return true;
    },
    end(chunk?: string) {
      if (chunk) body += chunk;
    },
  } as unknown as ServerResponse;

  return {
    req,
    res,
    chunks,
    getStatus: () => statusCode,
    getJson: <T = Record<string, unknown>>() => JSON.parse(body) as T,
  };
}

function makeAnnotation(
  id: string,
  text: string,
  comment: string,
  selectedText?: string
): AnnotationItem {
  return {
    id,
    selector: "p",
    tagName: "p",
    selectedText,
    text,
    context: text,
    route: "/posts/demo/",
    comment,
    createdAt: "2026-12-15T00:00:00Z",
  };
}

describe("TypeID (UUIDv7 Base32) and serverRunId generators", () => {
  it("produces valid, strictly monotonic TypeIDs within and across milliseconds", () => {
    const fixedMs = 1_797_376_000_000;
    const sameMsIds: string[] = [];
    for (let i = 0; i < 50; i++) {
      const id = createTypeId("chg", fixedMs);
      expect(isValidPrefixedId(id, "chg")).toBe(true);
      expect(isValidPrefixedId(id, "job")).toBe(false);
      sameMsIds.push(id);
    }

    for (let i = 1; i < sameMsIds.length; i++) {
      expect(sameMsIds[i] > sameMsIds[i - 1]).toBe(true);
    }

    const laterId = createTypeId("chg", fixedMs + 10);
    expect(laterId > sameMsIds[sameMsIds.length - 1]).toBe(true);

    const srvId = createRandomId("srv");
    expect(isValidPrefixedId(srvId, "srv")).toBe(true);
    expect(isValidPrefixedId("not_valid")).toBe(false);
  });
});

describe("per-change diff attribution, hunk revert, and single-flight lock", () => {
  it("handles a 7-annotation batch in one Markdown file, reverts adjacent items independently, and refuses hand-edited hunks", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "annotate-7batch-"));
    const postsDir = path.join(tmpDir, "src", "content", "posts");
    await fs.mkdir(postsDir, { recursive: true });
    const postPath = path.join(postsDir, "demo.md");

    const originalParas = [
      "Paragraph alpha talks about flat mounting plates in OpenSCAD.",
      "Paragraph bravo covers headless manifold checks on assemblies.",
      "Paragraph charlie discusses printed thread clearances and chamfers.",
      "Paragraph delta explains **mesh-based CSG** limits on fillets.",
      "Paragraph echo compares boolean kernel speed on complex parts.",
      "Paragraph foxtrot reviews automated STEP geometry validation.",
      "Paragraph golf wraps up with final migration takeaways.",
    ];
    await fs.writeFile(postPath, originalParas.join("\n\n") + "\n", "utf-8");

    const annotations = originalParas.map((p, idx) =>
      makeAnnotation(
        createTypeId("ann"),
        p.replace(/\*\*/g, ""),
        `Rewrite paragraph ${idx + 1}`
      )
    );

    const editedParas = originalParas.map(
      (p, idx) => `${p} [AI edit #${idx + 1}]`
    );

    const mw = createDevAnnotateMiddleware({
      projectRoot: tmpDir,
      csrfToken: "tok",
      serverRunId: "srv_testrun",
      endpointPrefix: "/__astro_ai_annotate",
      relay: {
        name: "batch-7-editor",
        async run() {
          await fs.writeFile(
            postPath,
            editedParas.join("\n\n") + "\n",
            "utf-8"
          );
          return { ok: true, summary: "Edited 7 paragraphs" };
        },
      },
    });

    const submit = makeReqRes({
      method: "POST",
      url: "/__astro_ai_annotate/submit",
      body: { route: "/posts/demo/", annotations },
    });
    await mw(submit.req, submit.res, vi.fn());
    expect(submit.getStatus()).toBe(200);
    const submitBody = submit.getJson<{
      ok: boolean;
      jobId: string;
      serverRunId: string;
      changes: ChangeSummary[];
      revertableIds: string[];
    }>();

    expect(submitBody.ok).toBe(true);
    expect(isValidPrefixedId(submitBody.jobId, "job")).toBe(true);
    expect(submitBody.serverRunId).toBe("srv_testrun");
    // All 7 paragraphs separated by single blank lines split into 7 distinct changes
    expect(submitBody.changes).toHaveLength(7);
    for (let i = 0; i < 7; i++) {
      expect(isValidPrefixedId(submitBody.changes[i].changeId, "chg")).toBe(
        true
      );
      expect(submitBody.changes[i].annotationIds).toEqual([annotations[i].id]);
    }

    // 1. Revert item #4 (index 3 - delta) alone
    const rev4 = makeReqRes({
      method: "POST",
      url: "/__astro_ai_annotate/revert",
      body: { annotationId: annotations[3].id },
    });
    await mw(rev4.req, rev4.res, vi.fn());
    expect(rev4.getStatus()).toBe(200);
    expect(rev4.getJson().revertedIds).toEqual([annotations[3].id]);

    let onDisk = await fs.readFile(postPath, "utf-8");
    expect(onDisk).toContain(originalParas[3]);
    expect(onDisk).not.toContain("[AI edit #4]");
    expect(onDisk).toContain("[AI edit #3]");
    expect(onDisk).toContain("[AI edit #5]");

    // 2. Revert adjacent item #3 (index 2 - charlie) right next to already-reverted #4
    const rev3 = makeReqRes({
      method: "POST",
      url: "/__astro_ai_annotate/revert",
      body: { changeId: submitBody.changes[2].changeId },
    });
    await mw(rev3.req, rev3.res, vi.fn());
    expect(rev3.getStatus()).toBe(200);

    onDisk = await fs.readFile(postPath, "utf-8");
    expect(onDisk).not.toContain("[AI edit #3]");
    expect(onDisk).toContain("[AI edit #1]");
    expect(onDisk).toContain("[AI edit #6]");

    // 3. User hand-edits paragraph #6 (index 5 - foxtrot) in their editor
    onDisk = onDisk.replace(
      editedParas[5],
      "Paragraph foxtrot hand-crafted by the author."
    );
    await fs.writeFile(postPath, onDisk, "utf-8");

    // Reverting #6 must refuse with 409 and preserve the author's hand edit
    const rev6 = makeReqRes({
      method: "POST",
      url: "/__astro_ai_annotate/revert",
      body: { annotationId: annotations[5].id },
    });
    await mw(rev6.req, rev6.res, vi.fn());
    expect(rev6.getStatus()).toBe(409);
    const rev6Body = rev6.getJson<{ ok: boolean; error: string }>();
    expect(rev6Body.ok).toBe(false);
    expect(rev6Body.error).toContain("src/content/posts/demo.md:");
    expect(await fs.readFile(postPath, "utf-8")).toContain(
      "Paragraph foxtrot hand-crafted by the author."
    );

    // 4. Reverting item #1 in the SAME file still succeeds despite #6's hand edit
    const rev1 = makeReqRes({
      method: "POST",
      url: "/__astro_ai_annotate/revert",
      body: { annotationId: annotations[0].id },
    });
    await mw(rev1.req, rev1.res, vi.fn());
    expect(rev1.getStatus()).toBe(200);
    onDisk = await fs.readFile(postPath, "utf-8");
    expect(onDisk).not.toContain("[AI edit #1]");
    expect(onDisk).toContain("Paragraph foxtrot hand-crafted by the author.");

    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("preserves later Send edits on other paragraphs and tracks unattributed + created files", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "annotate-multi-"));
    const srcDir = path.join(tmpDir, "src");
    await fs.mkdir(srcDir, { recursive: true });
    const postPath = path.join(srcDir, "post.md");
    const extraPath = path.join(srcDir, "created-by-ai.md");

    await fs.writeFile(
      postPath,
      "---\ntitle: Original Title\n---\n\nFirst section original prose.\n\nSecond section original prose.\n",
      "utf-8"
    );

    let step = 0;
    const mw = createDevAnnotateMiddleware({
      projectRoot: tmpDir,
      csrfToken: "tok",
      endpointPrefix: "/__astro_ai_annotate",
      relay: {
        name: "two-step-relay",
        async run() {
          step += 1;
          if (step === 1) {
            // Edits first section (attributed) + frontmatter title (unattributed) + creates a new file
            await fs.writeFile(
              postPath,
              "---\ntitle: Sneaky AI Title\n---\n\nFirst section rewritten by Send 1.\n\nSecond section original prose.\n",
              "utf-8"
            );
            await fs.writeFile(extraPath, "New helper note\n", "utf-8");
          } else {
            const cur = await fs.readFile(postPath, "utf-8");
            await fs.writeFile(
              postPath,
              cur.replace(
                "Second section original prose.",
                "Second section rewritten by Send 2."
              ),
              "utf-8"
            );
          }
          return { ok: true, summary: `Step ${step}` };
        },
      },
    });

    const ann1 = makeAnnotation(
      createTypeId("ann"),
      "First section original prose.",
      "Tighten first section"
    );
    const s1 = makeReqRes({
      method: "POST",
      url: "/__astro_ai_annotate/submit",
      body: { route: "/", annotations: [ann1] },
    });
    await mw(s1.req, s1.res, vi.fn());
    const s1Body = s1.getJson<{ jobId: string; changes: ChangeSummary[] }>();
    expect(s1Body.changes).toHaveLength(3);
    const unattributed = s1Body.changes.filter(
      (c) => c.annotationIds.length === 0
    );
    expect(unattributed).toHaveLength(2); // Sneaky title + created file

    const ann2 = makeAnnotation(
      createTypeId("ann"),
      "Second section original prose.",
      "Tighten second section"
    );
    const s2 = makeReqRes({
      method: "POST",
      url: "/__astro_ai_annotate/submit",
      body: { route: "/", annotations: [ann2] },
    });
    await mw(s2.req, s2.res, vi.fn());
    expect(s2.getStatus()).toBe(200);

    // Revert Send 1's annotation while keeping Send 2's edit intact!
    const revAnn1 = makeReqRes({
      method: "POST",
      url: "/__astro_ai_annotate/revert",
      body: { annotationId: ann1.id },
    });
    await mw(revAnn1.req, revAnn1.res, vi.fn());
    expect(revAnn1.getStatus()).toBe(200);

    let disk = await fs.readFile(postPath, "utf-8");
    expect(disk).toContain("First section original prose.");
    expect(disk).toContain("Second section rewritten by Send 2.");
    expect(disk).toContain("title: Sneaky AI Title");

    // Revert Send 1's unattributed bucket (restores frontmatter title and deletes created file)
    const revUnattr = makeReqRes({
      method: "POST",
      url: "/__astro_ai_annotate/revert",
      body: { jobId: s1Body.jobId, unattributedOnly: true },
    });
    await mw(revUnattr.req, revUnattr.res, vi.fn());
    expect(revUnattr.getStatus()).toBe(200);

    disk = await fs.readFile(postPath, "utf-8");
    expect(disk).toContain("title: Original Title");
    expect(disk).toContain("Second section rewritten by Send 2.");
    await expect(fs.stat(extraPath)).rejects.toThrow();

    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("enforces single-flight lock (409) on concurrent submits and attaches jobId to SSE events", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "annotate-lock-"));
    let releaseRelay!: () => void;
    const relayGate = new Promise<void>((resolve) => {
      releaseRelay = resolve;
    });

    const mw = createDevAnnotateMiddleware({
      projectRoot: tmpDir,
      csrfToken: "tok",
      endpointPrefix: "/__astro_ai_annotate",
      relay: {
        name: "slow-relay",
        async run(_batch, emit) {
          emit({
            stage: "thinking",
            message: "Working...",
            timestamp: Date.now(),
          });
          await relayGate;
          return { ok: true, summary: "Done" };
        },
      },
    });

    const sse = makeReqRes({
      method: "GET",
      url: "/__astro_ai_annotate/events?token=tok",
    });
    sse.req.headers = { host: "localhost:4321" };
    await mw(sse.req, sse.res, vi.fn());

    const first = makeReqRes({
      method: "POST",
      url: "/__astro_ai_annotate/submit",
      body: { route: "/", annotations: [] },
    });
    const firstPromise = mw(first.req, first.res, vi.fn());

    // Wait a tick for `first` to enter `relay.run`
    await new Promise((r) => setTimeout(r, 15));

    const second = makeReqRes({
      method: "POST",
      url: "/__astro_ai_annotate/submit",
      body: { route: "/", annotations: [] },
    });
    await mw(second.req, second.res, vi.fn());
    expect(second.getStatus()).toBe(409);
    const secondBody = second.getJson<{
      ok: boolean;
      busy: boolean;
      activeJobId: string;
    }>();
    expect(secondBody.ok).toBe(false);
    expect(secondBody.busy).toBe(true);
    expect(isValidPrefixedId(secondBody.activeJobId, "job")).toBe(true);

    releaseRelay();
    await firstPromise;
    expect(first.getStatus()).toBe(200);

    const dataChunks = sse.chunks.filter((c) => c.startsWith("data: "));
    expect(dataChunks.length).toBeGreaterThan(0);
    const sseEvent = JSON.parse(
      dataChunks[0].slice("data: ".length)
    ) as RelayProgressEvent;
    expect(sseEvent.jobId).toBe(secondBody.activeJobId);

    sse.req.emit("close");
    await fs.rm(tmpDir, { recursive: true, force: true });
  });
});
