import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it, vi } from "vitest";
import astroDevAiAnnotate, { mockRelay } from "./index.js";
import {
  createDevAnnotateMiddleware,
  isLocalOrigin,
  isLoopbackHost,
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
});
