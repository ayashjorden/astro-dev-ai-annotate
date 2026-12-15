import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import astroDevAiAnnotate, {
  buildCommandInvocation,
  mockRelay,
} from "./index.js";
import {
  createDevAnnotateMiddleware,
  isLocalOrigin,
  isLoopbackHost,
  redactSensitive,
  resolveSafeProjectPath,
} from "./server.js";

function makeMockReqRes(opts: {
  method: string;
  url: string;
  host?: string;
  origin?: string;
  headers?: Record<string, string>;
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
    host: opts.host ?? "localhost:4321",
    ...(opts.origin ? { origin: opts.origin } : {}),
    ...(opts.headers ?? {}),
  };
  req[Symbol.asyncIterator] = async function* () {
    if (opts.body !== undefined) {
      yield Buffer.from(JSON.stringify(opts.body));
    }
  };

  let statusCode = 200;
  let body = "";
  const headers: Record<string, string> = {};
  const res = {
    set statusCode(code: number) {
      statusCode = code;
    },
    get statusCode() {
      return statusCode;
    },
    setHeader(k: string, v: string) {
      headers[k.toLowerCase()] = v;
    },
    write(chunk: string) {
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
    getStatus: () => statusCode,
    getBody: () => body,
  };
}

describe("astroDevAiAnnotate", () => {
  it("is a complete no-op when command !== 'dev'", () => {
    const integration = astroDevAiAnnotate();
    const addDevToolbarApp = vi.fn();
    const injectScript = vi.fn();
    const setup = integration.hooks["astro:config:setup"];
    expect(setup).toBeDefined();

    setup!({
      command: "build",
      config: { root: new URL("file:///tmp/site/") } as never,
      addDevToolbarApp,
      injectScript,
    } as never);

    expect(addDevToolbarApp).not.toHaveBeenCalled();
    expect(injectScript).not.toHaveBeenCalled();
  });

  it("registers dev toolbar app and inline config in dev mode", () => {
    const integration = astroDevAiAnnotate();
    const addDevToolbarApp = vi.fn();
    const injectScript = vi.fn();
    const setup = integration.hooks["astro:config:setup"];

    setup!({
      command: "dev",
      config: { root: new URL("file:///tmp/site/") } as never,
      addDevToolbarApp,
      injectScript,
    } as never);

    expect(addDevToolbarApp).toHaveBeenCalledTimes(1);
    expect(injectScript).toHaveBeenCalledWith(
      "head-inline",
      expect.stringContaining("__ASTRO_DEV_AI_ANNOTATE__")
    );
  });

  it("enforces loopback hosts, local origins, CSRF tokens, and safe paths", async () => {
    expect(isLoopbackHost("localhost:4321")).toBe(true);
    expect(isLoopbackHost("127.0.0.1:4321")).toBe(true);
    expect(isLoopbackHost("evil.com")).toBe(false);
    expect(isLocalOrigin("http://localhost:4321")).toBe(true);
    expect(isLocalOrigin("https://evil.com")).toBe(false);
    expect(resolveSafeProjectPath("/tmp/site", "src/pages/index.astro")).toBe(
      "/tmp/site/src/pages/index.astro"
    );
    expect(resolveSafeProjectPath("/tmp/site", "../../etc/passwd")).toBeNull();

    const mw = createDevAnnotateMiddleware({
      projectRoot: "/tmp/site",
      relay: mockRelay({ delayMs: 0 }),
      csrfToken: "secret-token",
      endpointPrefix: "/__astro_ai_annotate",
    });

    const badToken = makeMockReqRes({
      method: "POST",
      url: "/__astro_ai_annotate/submit",
      headers: { "x-annotate-token": "wrong" },
      body: { route: "/", annotations: [] },
    });
    await mw(badToken.req, badToken.res, vi.fn());
    expect(badToken.getStatus()).toBe(403);

    const good = makeMockReqRes({
      method: "POST",
      url: "/__astro_ai_annotate/submit",
      headers: { "x-annotate-token": "secret-token" },
      body: {
        route: "/posts/test/",
        annotations: [
          {
            id: "1",
            selector: "p",
            tagName: "p",
            text: "Hello",
            context: "Hello world",
            route: "/posts/test/",
            comment: "Tighten phrasing",
            createdAt: "2026-12-15T00:00:00Z",
          },
        ],
      },
    });
    await mw(good.req, good.res, vi.fn());
    expect(good.getStatus()).toBe(200);
    expect(good.getBody()).toContain("Mock relay processed 1 annotation(s).");
  });

  it("builds configurable commandRelay invocations for presets and custom flags", () => {
    const batch = {
      projectRoot: "/tmp/site",
      route: "/posts/demo/",
      annotations: [
        {
          id: "1",
          selector: "p",
          tagName: "p",
          text: "Old text",
          context: "Old text",
          route: "/posts/demo/",
          comment: "Make clearer",
          createdAt: "2026-12-15T00:00:00Z",
        },
      ],
    };

    const agyInv = buildCommandInvocation(
      { preset: "agy", args: ["--model", "gemini-2.5-pro"] },
      batch
    );
    expect(agyInv.command).toBe("agy");
    expect(agyInv.stdinPayload).toBeNull();
    expect(agyInv.args[0]).toBe("-p");
    expect(agyInv.args[1]).toContain('route "/posts/demo/"');
    expect(agyInv.args).toContain("--mode");
    expect(agyInv.args).toContain("auto");
    expect(agyInv.args).toContain("--output-format");
    expect(agyInv.args).toContain("stream-json");
    expect(agyInv.args).toContain("--model");
    expect(agyInv.args).toContain("gemini-2.5-pro");

    const customInv = buildCommandInvocation(
      { command: "my-cli", promptMode: "stdin", args: ["--json"] },
      batch
    );
    expect(customInv.command).toBe("my-cli");
    expect(customInv.args).toEqual(["--json"]);
    expect(customInv.stdinPayload).toContain('"Make clearer"');
  });

  it("redacts tokens, private keys, and projectRoot paths from log messages", () => {
    const raw =
      "Error in /Users/alice/blog/src/post.md with sk-1234567890abcdef1234 and Bearer eyJhbGciOiJIUzI1NiJ9";
    const safe = redactSensitive(raw, "/Users/alice/blog");
    expect(safe).not.toContain("/Users/alice/blog");
    expect(safe).toContain("./src/post.md");
    expect(safe).not.toContain("sk-1234567890abcdef1234");
    expect(safe).not.toContain("eyJhbGciOiJIUzI1NiJ9");
    expect(safe).toContain("[REDACTED]");
  });

  it("snapshots src/ files on submit and restores them on POST /revert", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "annotate-revert-"));
    const srcDir = path.join(tmpDir, "src");
    await fs.mkdir(srcDir, { recursive: true });
    const postPath = path.join(srcDir, "post.md");
    await fs.writeFile(postPath, "Original content\n", "utf-8");

    const mw = createDevAnnotateMiddleware({
      projectRoot: tmpDir,
      csrfToken: "tok",
      endpointPrefix: "/__astro_ai_annotate",
      relay: {
        name: "edit-test",
        async run() {
          await fs.writeFile(postPath, "AI edited content\n", "utf-8");
          return { ok: true, summary: "Edited" };
        },
      },
    });

    const submit = makeMockReqRes({
      method: "POST",
      url: "/__astro_ai_annotate/submit",
      headers: { "x-annotate-token": "tok" },
      body: { route: "/", annotations: [] },
    });
    await mw(submit.req, submit.res, vi.fn());
    expect(submit.getStatus()).toBe(200);
    expect(JSON.parse(submit.getBody())).toMatchObject({
      ok: true,
      canRevert: true,
    });
    expect(await fs.readFile(postPath, "utf-8")).toBe("AI edited content\n");

    const revert = makeMockReqRes({
      method: "POST",
      url: "/__astro_ai_annotate/revert",
      headers: { "x-annotate-token": "tok" },
    });
    await mw(revert.req, revert.res, vi.fn());
    expect(revert.getStatus()).toBe(200);
    expect(JSON.parse(revert.getBody())).toMatchObject({
      ok: true,
      revertedFiles: ["src/post.md"],
      canRevert: false,
    });
    expect(await fs.readFile(postPath, "utf-8")).toBe("Original content\n");

    await fs.rm(tmpDir, { recursive: true, force: true });
  });
});
