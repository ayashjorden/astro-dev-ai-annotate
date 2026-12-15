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

const MAX_JSON_BODY_BYTES = 1024 * 1024; // 1 MiB

class PayloadTooLargeError extends Error {
  constructor() {
    super("Request body exceeds 1 MiB limit");
  }
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buf.length;
    if (totalBytes > MAX_JSON_BODY_BYTES) {
      throw new PayloadTooLargeError();
    }
    chunks.push(buf);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf-8"));
}

const SECRET_PATTERNS: RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\bBearer\s+[A-Za-z0-9._-]{12,}/gi,
  /\bsk-[A-Za-z0-9_-]{16,}/g,
  /\bgh[po]_[A-Za-z0-9]{20,}/g,
  /\bgithub_pat_[A-Za-z0-9_]+/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bnpm_[A-Za-z0-9]+/g,
  /\bxox[baprs]-[A-Za-z0-9-]+/g,
  /(?<=:\/\/)[^:/@\s]+:[^/@\s]+(?=@)/g,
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

interface RevertEntry {
  batchIds: Set<string>;
  files: Map<string, string>;
}

export function createDevAnnotateMiddleware(options: DevMiddlewareOptions) {
  const { projectRoot, relay, csrfToken, endpointPrefix } = options;
  const clients = new Set<ServerResponse>();
  const revertStack: RevertEntry[] = [];

  function getRevertableIds(): string[] {
    const ids = new Set<string>();
    for (const entry of revertStack) {
      for (const id of entry.batchIds) ids.add(id);
    }
    return Array.from(ids);
  }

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
    const isEventsEndpoint =
      req.method === "GET" && parsedUrl.pathname === `${endpointPrefix}/events`;
    const providedToken =
      typeof tokenFromHeader === "string"
        ? tokenFromHeader
        : isEventsEndpoint
          ? tokenFromQuery
          : null;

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
          revertableIds: getRevertableIds(),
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
          revertStack.push({
            batchIds: new Set(annotations.map((a) => a.id).filter(Boolean)),
            files: changedOriginals,
          });
        }

        const redactedResult = {
          ...result,
          summary: redactSensitive(result.summary, projectRoot),
          ...(result.error !== undefined
            ? { error: redactSensitive(result.error, projectRoot) }
            : {}),
        };

        res.statusCode = redactedResult.ok ? 200 : 500;
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            ...redactedResult,
            canRevert: revertStack.length > 0,
            revertableIds: getRevertableIds(),
          })
        );
      } catch (err) {
        const rawMessage =
          err instanceof Error ? err.message : "Invalid request";
        const message = redactSensitive(rawMessage, projectRoot);
        res.statusCode = err instanceof PayloadTooLargeError ? 413 : 400;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ ok: false, error: message }));
      }
      return;
    }

    if (
      req.method === "POST" &&
      parsedUrl.pathname === `${endpointPrefix}/revert`
    ) {
      let targetId: string | undefined;
      try {
        const body = (await readJsonBody(req)) as { id?: string } | null;
        if (body && typeof body.id === "string") targetId = body.id;
      } catch {
        // Empty body is valid (reverts latest)
      }

      let idx = revertStack.length - 1;
      if (targetId) {
        idx = -1;
        for (let i = revertStack.length - 1; i >= 0; i--) {
          if (revertStack[i].batchIds.has(targetId)) {
            idx = i;
            break;
          }
        }
      }

      const entry = idx >= 0 ? revertStack.splice(idx, 1)[0] : undefined;
      if (!entry) {
        res.statusCode = 200;
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            ok: true,
            revertedFiles: [],
            revertedIds: [],
            canRevert: revertStack.length > 0,
            revertableIds: getRevertableIds(),
          })
        );
        return;
      }

      const revertedFiles: string[] = [];
      for (const [filePath, prevContent] of entry.files) {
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
          revertedIds: Array.from(entry.batchIds),
          canRevert: revertStack.length > 0,
          revertableIds: getRevertableIds(),
        })
      );
      return;
    }

    res.statusCode = 404;
    res.end(JSON.stringify({ ok: false, error: "Not found" }));
  };
}
