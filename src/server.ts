import fs from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import type {
  AnnotationItem,
  RelayAdapter,
  RelayProgressEvent,
} from "./types.js";

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

export function isLoopbackHost(hostHeader?: string): boolean {
  if (!hostHeader) return false;
  const host = hostHeader.replace(/:\d+$/, "").toLowerCase();
  return LOOPBACK_HOSTS.has(host);
}

export function isLocalOrigin(originHeader?: string): boolean {
  if (!originHeader) return true;
  try {
    const parsed = new URL(originHeader);
    return LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

export function resolveSafeProjectPath(
  projectRoot: string,
  targetPath: string
): string | null {
  const resolvedRoot = path.resolve(projectRoot);
  const resolvedTarget = path.resolve(resolvedRoot, targetPath);
  if (
    resolvedTarget === resolvedRoot ||
    resolvedTarget.startsWith(resolvedRoot + path.sep)
  ) {
    return resolvedTarget;
  }
  return null;
}

export interface DevMiddlewareOptions {
  projectRoot: string;
  relay: RelayAdapter;
  csrfToken: string;
  endpointPrefix: string;
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf-8"));
}

const SECRET_PATTERNS: RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\bBearer\s+[A-Za-z0-9._-]{12,}/gi,
  /\bsk-[A-Za-z0-9_-]{16,}/g,
  /\bgh[po]_[A-Za-z0-9]{20,}/g,
  /\bAIza[0-9A-Za-z_-]{20,}/g,
];

export function redactSensitive(text: string, projectRoot?: string): string {
  let out = text;
  if (projectRoot) {
    out = out.split(projectRoot).join(".");
  }
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, "[REDACTED]");
  }
  return out;
}

const TEXT_EXTS = new Set([
  ".md",
  ".mdx",
  ".astro",
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".css",
  ".json",
  ".yaml",
  ".yml",
]);

async function snapshotDir(
  rootDir: string,
  dir: string,
  out: Map<string, string>
): Promise<void> {
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await snapshotDir(rootDir, full, out);
    } else if (
      entry.isFile() &&
      TEXT_EXTS.has(path.extname(entry.name).toLowerCase())
    ) {
      try {
        out.set(full, await fs.readFile(full, "utf-8"));
      } catch {
        // Ignore unreadable files
      }
    }
  }
}

async function captureSrcSnapshot(
  projectRoot: string
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const srcDir = resolveSafeProjectPath(projectRoot, "src");
  if (srcDir) {
    await snapshotDir(projectRoot, srcDir, out);
  }
  return out;
}

export function createDevAnnotateMiddleware(options: DevMiddlewareOptions) {
  const { projectRoot, relay, csrfToken, endpointPrefix } = options;
  const clients = new Set<ServerResponse>();
  const revertStack: Array<Map<string, string>> = [];

  function broadcast(event: RelayProgressEvent): void {
    const safeEvent: RelayProgressEvent = {
      ...event,
      message: redactSensitive(event.message, projectRoot),
      file: event.file ? redactSensitive(event.file, projectRoot) : undefined,
    };
    const payload = `data: ${JSON.stringify(safeEvent)}\n\n`;
    for (const res of clients) {
      res.write(payload);
    }
  }

  return async function devAnnotateMiddleware(
    req: IncomingMessage,
    res: ServerResponse,
    next: () => void
  ): Promise<void> {
    const url = req.url ?? "";
    if (!url.startsWith(endpointPrefix)) {
      next();
      return;
    }

    if (
      !isLoopbackHost(req.headers.host) ||
      !isLocalOrigin(req.headers.origin)
    ) {
      res.statusCode = 403;
      res.end(JSON.stringify({ ok: false, error: "Loopback only" }));
      return;
    }

    const parsedUrl = new URL(url, "http://localhost");
    const tokenFromHeader = req.headers["x-annotate-token"];
    const tokenFromQuery = parsedUrl.searchParams.get("token");
    const providedToken =
      typeof tokenFromHeader === "string" ? tokenFromHeader : tokenFromQuery;

    if (providedToken !== csrfToken) {
      res.statusCode = 403;
      res.end(JSON.stringify({ ok: false, error: "Invalid CSRF token" }));
      return;
    }

    if (
      req.method === "GET" &&
      parsedUrl.pathname === `${endpointPrefix}/status`
    ) {
      res.statusCode = 200;
      res.setHeader("Content-Type", "application/json");
      res.end(
        JSON.stringify({
          ok: true,
          canRevert: revertStack.length > 0,
        })
      );
      return;
    }

    if (
      req.method === "GET" &&
      parsedUrl.pathname === `${endpointPrefix}/events`
    ) {
      res.statusCode = 200;
      res.setHeader("Content-Type", "text/event-stream");
      res.setHeader("Cache-Control", "no-cache");
      res.setHeader("Connection", "keep-alive");
      res.write(": connected\n\n");
      clients.add(res);
      req.on("close", () => {
        clients.delete(res);
      });
      return;
    }

    if (
      req.method === "POST" &&
      parsedUrl.pathname === `${endpointPrefix}/submit`
    ) {
      try {
        const body = (await readJsonBody(req)) as {
          route?: string;
          annotations?: AnnotationItem[];
        };
        const annotations = Array.isArray(body.annotations)
          ? body.annotations
          : [];
        const route = typeof body.route === "string" ? body.route : "/";

        const before = await captureSrcSnapshot(projectRoot);
        const result = await relay.run(
          { projectRoot, route, annotations },
          broadcast
        );
        const after = await captureSrcSnapshot(projectRoot);
        const changedOriginals = new Map<string, string>();
        for (const [filePath, prevContent] of before) {
          if (after.get(filePath) !== prevContent) {
            changedOriginals.set(filePath, prevContent);
          }
        }
        if (changedOriginals.size > 0) {
          revertStack.push(changedOriginals);
        }

        res.statusCode = result.ok ? 200 : 500;
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            ...result,
            canRevert: revertStack.length > 0,
          })
        );
      } catch (err) {
        const message = err instanceof Error ? err.message : "Invalid request";
        res.statusCode = 400;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ ok: false, error: message }));
      }
      return;
    }

    if (
      req.method === "POST" &&
      parsedUrl.pathname === `${endpointPrefix}/revert`
    ) {
      const snapshot = revertStack.pop();
      if (!snapshot) {
        res.statusCode = 200;
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            ok: true,
            revertedFiles: [],
            canRevert: false,
          })
        );
        return;
      }

      const revertedFiles: string[] = [];
      for (const [filePath, prevContent] of snapshot) {
        const safePath = resolveSafeProjectPath(
          projectRoot,
          path.relative(projectRoot, filePath)
        );
        if (!safePath) continue;
        await fs.writeFile(safePath, prevContent, "utf-8");
        revertedFiles.push(path.relative(projectRoot, safePath));
      }

      broadcast({
        stage: "done",
        message: `Reverted ${revertedFiles.length} file(s).`,
        timestamp: Date.now(),
      });

      res.statusCode = 200;
      res.setHeader("Content-Type", "application/json");
      res.end(
        JSON.stringify({
          ok: true,
          revertedFiles,
          canRevert: revertStack.length > 0,
        })
      );
      return;
    }

    res.statusCode = 404;
    res.end(JSON.stringify({ ok: false, error: "Not found" }));
  };
}
