import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import astroDevAiAnnotate, {
  buildCommandInvocation,
  commandRelay,
  mockRelay,
  openAiRelay,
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

describe("openAiRelay", () => {
  it("applies targeted edits inside allowedPaths and streams progress events", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "annotate-openai-"));
    const contentDir = path.join(tmpDir, "src", "content");
    await fs.mkdir(contentDir, { recursive: true });
    const postPath = path.join(contentDir, "hello.md");
    await fs.writeFile(
      postPath,
      "---\ntitle: Hello\n---\n\nOriginal paragraph.\n",
      "utf-8"
    );

    const fetchMock = vi.fn<typeof fetch>(async () => {
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  summary: "Tightened intro copy",
                  edits: [
                    {
                      file: "src/content/hello.md",
                      target: "Original paragraph.",
                      replacement: "Updated concise paragraph.",
                    },
                  ],
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    });

    const getToken = vi.fn(async () => "oauth-token-123");
    const relay = openAiRelay({
      baseUrl: "https://llm.example.test/v1/",
      model: "gpt-4o-mini",
      getToken,
      timeoutMs: 5000,
      fetchImpl: fetchMock,
    });

    const events: string[] = [];
    const result = await relay.run(
      {
        projectRoot: tmpDir,
        route: "/hello/",
        annotations: [
          {
            id: "a1",
            selector: "p",
            tagName: "p",
            text: "Original paragraph.",
            context: "Original paragraph.",
            route: "/hello/",
            comment: "Make it concise",
            createdAt: "2026-12-15T00:00:00Z",
          },
        ],
      },
      (ev) => events.push(ev.stage)
    );

    expect(getToken).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledWith(
      "https://llm.example.test/v1/chat/completions",
      expect.objectContaining({
        method: "POST",
        headers: expect.objectContaining({
          Authorization: "Bearer oauth-token-123",
        }),
      })
    );
    expect(result).toEqual({
      ok: true,
      summary: "Tightened intro copy",
      editedFiles: ["src/content/hello.md"],
    });
    expect(events).toEqual([
      "thinking",
      "reading",
      "reading",
      "editing",
      "editing",
      "done",
    ]);
    expect(await fs.readFile(postPath, "utf-8")).toBe(
      "---\ntitle: Hello\n---\n\nUpdated concise paragraph.\n"
    );

    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("rejects edits outside allowedPaths (path-sandbox rejection)", async () => {
    const tmpDir = await fs.mkdtemp(
      path.join(os.tmpdir(), "annotate-openai-sandbox-")
    );
    const contentDir = path.join(tmpDir, "src", "content");
    const pagesDir = path.join(tmpDir, "src", "pages");
    await fs.mkdir(contentDir, { recursive: true });
    await fs.mkdir(pagesDir, { recursive: true });
    await fs.writeFile(
      path.join(contentDir, "post.md"),
      "Welcome home heading\n",
      "utf-8"
    );
    const pagePath = path.join(pagesDir, "index.astro");
    await fs.writeFile(pagePath, "<h1>Home</h1>\n", "utf-8");

    const makeRelayWithEdit = (file: string) =>
      openAiRelay({
        model: "gpt-4o-mini",
        apiKey: "test-key",
        fetchImpl: vi.fn<typeof fetch>(async () => {
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      summary: "Escape attempt",
                      edits: [
                        {
                          file,
                          target: "Home",
                          replacement: "Pwned",
                        },
                      ],
                    }),
                  },
                },
              ],
            }),
            { status: 200 }
          );
        }),
      });

    const batch = {
      projectRoot: tmpDir,
      route: "/",
      annotations: [
        {
          id: "a1",
          selector: "h1",
          tagName: "h1",
          text: "Welcome home heading",
          context: "Welcome home heading",
          route: "/",
          comment: "Change heading",
          createdAt: "2026-12-15T00:00:00Z",
        },
      ],
    };

    const outsideAllowedRes = await makeRelayWithEdit(
      "src/pages/index.astro"
    ).run(batch, vi.fn());
    expect(outsideAllowedRes.ok).toBe(false);
    expect(outsideAllowedRes.error).toContain("outside allowedPaths");
    expect(await fs.readFile(pagePath, "utf-8")).toBe("<h1>Home</h1>\n");

    const traversalRes = await makeRelayWithEdit("../../etc/passwd").run(
      batch,
      vi.fn()
    );
    expect(traversalRes.ok).toBe(false);
    expect(traversalRes.error).toContain("outside allowedPaths");

    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("fails cleanly when target text is missing in the file", async () => {
    const tmpDir = await fs.mkdtemp(
      path.join(os.tmpdir(), "annotate-openai-missing-")
    );
    const contentDir = path.join(tmpDir, "src", "content");
    await fs.mkdir(contentDir, { recursive: true });
    const postPath = path.join(contentDir, "post.md");
    await fs.writeFile(postPath, "Actual file text\n", "utf-8");

    const relay = openAiRelay({
      model: "gpt-4o-mini",
      apiKey: "test-key",
      fetchImpl: vi.fn<typeof fetch>(async () => {
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    summary: "Missing target",
                    edits: [
                      {
                        file: "src/content/post.md",
                        target: "Nonexistent substring",
                        replacement: "New text",
                      },
                    ],
                  }),
                },
              },
            ],
          }),
          { status: 200 }
        );
      }),
    });

    const events: string[] = [];
    const res = await relay.run(
      {
        projectRoot: tmpDir,
        route: "/post/",
        annotations: [
          {
            id: "a1",
            selector: "p",
            tagName: "p",
            text: "Actual file text",
            context: "Actual file text",
            route: "/post/",
            comment: "Edit",
            createdAt: "2026-12-15T00:00:00Z",
          },
        ],
      },
      (ev) => events.push(ev.stage)
    );

    expect(res.ok).toBe(false);
    expect(res.error).toContain("Target text not found");
    expect(events).toContain("error");
    expect(await fs.readFile(postPath, "utf-8")).toBe("Actual file text\n");

    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("sends only relevant files, never the whole content tree", async () => {
    const tmpDir = await fs.mkdtemp(
      path.join(os.tmpdir(), "annotate-openai-scope-")
    );
    const contentDir = path.join(tmpDir, "src", "content");
    await fs.mkdir(contentDir, { recursive: true });
    await fs.writeFile(
      path.join(contentDir, "alpha.md"),
      "Alpha secret-one body text here.\n"
    );
    await fs.writeFile(
      path.join(contentDir, "beta.md"),
      "Beta secret-two body text here.\n"
    );

    const fetchMock = vi.fn<typeof fetch>(
      async () =>
        new Response(
          JSON.stringify({
            choices: [{ message: { content: JSON.stringify({ edits: [] }) } }],
          }),
          { status: 200 }
        )
    );
    const relay = openAiRelay({
      model: "m",
      apiKey: "k",
      fetchImpl: fetchMock,
    });
    const base = {
      id: "a1",
      selector: "p",
      tagName: "p",
      text: "Alpha secret-one body text here.",
      context: "",
      route: "/alpha/",
      comment: "x",
      createdAt: "2026-12-15T00:00:00Z",
    };
    await relay.run(
      { projectRoot: tmpDir, route: "/alpha/", annotations: [base] },
      vi.fn()
    );
    const body = String(fetchMock.mock.calls[0][1]?.body);
    expect(body).toContain("src/content/alpha.md");
    expect(body).not.toContain("secret-two");

    // Nothing identifiable => nothing is sent at all.
    fetchMock.mockClear();
    const none = await relay.run(
      {
        projectRoot: tmpDir,
        route: "/zzz/",
        annotations: [
          { ...base, text: "Totally unrelated words", route: "/zzz/" },
        ],
      },
      vi.fn()
    );
    expect(none.ok).toBe(false);
    expect(none.error).toContain("Nothing was sent");
    expect(fetchMock).not.toHaveBeenCalled();

    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it("refuses ambiguous (multi-match) targets and unsent files", async () => {
    const tmpDir = await fs.mkdtemp(
      path.join(os.tmpdir(), "annotate-openai-ambig-")
    );
    const contentDir = path.join(tmpDir, "src", "content");
    await fs.mkdir(contentDir, { recursive: true });
    const postPath = path.join(contentDir, "post.md");
    await fs.writeFile(postPath, "Repeat line. Repeat line.\n");
    await fs.writeFile(path.join(contentDir, "other.md"), "Repeat line.\n");

    const relayFor = (edit: object) =>
      openAiRelay({
        model: "m",
        apiKey: "k",
        fetchImpl: vi.fn<typeof fetch>(
          async () =>
            new Response(
              JSON.stringify({
                choices: [
                  { message: { content: JSON.stringify({ edits: [edit] }) } },
                ],
              }),
              { status: 200 }
            )
        ),
      });
    const batch = {
      projectRoot: tmpDir,
      route: "/post/",
      annotations: [
        {
          id: "a1",
          selector: "p",
          tagName: "p",
          sourceFile: "src/content/post.md",
          text: "Repeat line. Repeat line.",
          context: "",
          route: "/post/",
          comment: "x",
          createdAt: "2026-12-15T00:00:00Z",
        },
      ],
    };

    const ambiguous = await relayFor({
      file: "src/content/post.md",
      target: "Repeat line.",
      replacement: "Once.",
    }).run(batch, vi.fn());
    expect(ambiguous.ok).toBe(false);
    expect(ambiguous.error).toContain("ambiguous");
    expect(await fs.readFile(postPath, "utf-8")).toBe(
      "Repeat line. Repeat line.\n"
    );

    const unsent = await relayFor({
      file: "src/content/other.md",
      target: "Repeat line.",
      replacement: "Once.",
    }).run(batch, vi.fn());
    expect(unsent.ok).toBe(false);
    expect(unsent.error).toContain("not one of the files sent");

    await fs.rm(tmpDir, { recursive: true, force: true });
  });
});

describe("security hardening", () => {
  it("redacts github_pat_, AKIA, npm_, xox*, and URL credentials", () => {
    const raw = [
      "gh=github_pat_11ABCDEF0123456789_xyz",
      "aws=AKIAIOSFODNN7EXAMPLE",
      "npm=npm_AbCdEf1234567890",
      "slack=xoxb-1234567890-abcdef",
      "url=https://alice:s3cr3tPass@registry.example.com/pkg",
    ].join(" ");

    const safe = redactSensitive(raw);
    expect(safe).not.toContain("github_pat_11ABCDEF0123456789_xyz");
    expect(safe).not.toContain("AKIAIOSFODNN7EXAMPLE");
    expect(safe).not.toContain("npm_AbCdEf1234567890");
    expect(safe).not.toContain("xoxb-1234567890-abcdef");
    expect(safe).not.toContain("alice:s3cr3tPass");
    expect(safe).toContain("https://[REDACTED]@registry.example.com/pkg");
  });

  it("redacts summary and error in POST /submit JSON responses", async () => {
    const mw = createDevAnnotateMiddleware({
      projectRoot: "/Users/alice/secret-site",
      csrfToken: "tok",
      endpointPrefix: "/__astro_ai_annotate",
      relay: {
        name: "leaky-relay",
        async run() {
          return {
            ok: false,
            summary:
              "Failed at /Users/alice/secret-site/src/a.ts with npm_SecretToken123",
            error: "AKIAIOSFODNN7EXAMPLE leaked",
          };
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
    expect(submit.getStatus()).toBe(500);
    const json = JSON.parse(submit.getBody()) as {
      summary: string;
      error: string;
    };
    expect(json.summary).not.toContain("/Users/alice/secret-site");
    expect(json.summary).not.toContain("npm_SecretToken123");
    expect(json.summary).toContain("./src/a.ts");
    expect(json.summary).toContain("[REDACTED]");
    expect(json.error).toBe("[REDACTED] leaked");
  });

  it("escapes '<' as \\u003c in head-inline script injection", () => {
    const integration = astroDevAiAnnotate({
      endpointPrefix: "/__annotate</script><script>alert(1)</script>",
    });
    const injectScript = vi.fn();
    integration.hooks["astro:config:setup"]!({
      command: "dev",
      config: { root: new URL("file:///tmp/site/") } as never,
      addDevToolbarApp: vi.fn(),
      injectScript,
    } as never);

    expect(injectScript).toHaveBeenCalledTimes(1);
    const [, scriptBody] = injectScript.mock.calls[0] as [string, string];
    expect(scriptBody).not.toContain("</script>");
    expect(scriptBody).toContain("\\u003c/script>");
  });

  it("requires x-annotate-token header on /status, /submit, /revert and allows ?token= only on /events", async () => {
    const mw = createDevAnnotateMiddleware({
      projectRoot: "/tmp/site",
      relay: mockRelay({ delayMs: 0 }),
      csrfToken: "secret-tok",
      endpointPrefix: "/__astro_ai_annotate",
    });

    for (const [method, url] of [
      ["GET", "/__astro_ai_annotate/status?token=secret-tok"],
      ["POST", "/__astro_ai_annotate/submit?token=secret-tok"],
      ["POST", "/__astro_ai_annotate/revert?token=secret-tok"],
    ] as const) {
      const res = makeMockReqRes({ method, url, body: {} });
      await mw(res.req, res.res, vi.fn());
      expect(res.getStatus()).toBe(403);
    }

    const statusOk = makeMockReqRes({
      method: "GET",
      url: "/__astro_ai_annotate/status",
      headers: { "x-annotate-token": "secret-tok" },
    });
    await mw(statusOk.req, statusOk.res, vi.fn());
    expect(statusOk.getStatus()).toBe(200);

    const eventsOk = makeMockReqRes({
      method: "GET",
      url: "/__astro_ai_annotate/events?token=secret-tok",
    });
    await mw(eventsOk.req, eventsOk.res, vi.fn());
    expect(eventsOk.getStatus()).toBe(200);
    eventsOk.req.emit("close");
  });

  it("rejects POST /submit payloads larger than 1 MiB with 413", async () => {
    const mw = createDevAnnotateMiddleware({
      projectRoot: "/tmp/site",
      relay: mockRelay({ delayMs: 0 }),
      csrfToken: "tok",
      endpointPrefix: "/__astro_ai_annotate",
    });

    const largeBody = "x".repeat(1024 * 1024 + 64);
    const res = makeMockReqRes({
      method: "POST",
      url: "/__astro_ai_annotate/submit",
      headers: { "x-annotate-token": "tok" },
      body: largeBody,
    });
    await mw(res.req, res.res, vi.fn());
    expect(res.getStatus()).toBe(413);
    expect(JSON.parse(res.getBody())).toMatchObject({
      ok: false,
      error: "Request body exceeds 1 MiB limit",
    });
  });

  it("caps commandRelay stderr buffer on large output", async () => {
    const relay = commandRelay({
      command: process.execPath,
      promptMode: "none",
      args: [
        "-e",
        "process.stdout.write('x'.repeat(1200000)); process.stderr.write('e'.repeat(100000)); process.exit(1);",
      ],
    });

    const result = await relay.run(
      { projectRoot: process.cwd(), route: "/", annotations: [] },
      () => {}
    );
    expect(result.ok).toBe(false);
    expect(result.error).toBeDefined();
    expect(result.error!.length).toBeLessThan(70_000);
  });
});
