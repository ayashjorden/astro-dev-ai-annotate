import fs from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import path from "node:path";
import {
  buildJobChanges,
  makeConflict,
  reverseHunkTokens,
  splitLinesExact,
  toChangeSummary,
  type ChangeRecord,
} from "./changes.js";
import { createRandomId, createTypeId } from "./ids.js";
import type {
  AnnotationItem,
  RelayAdapter,
  RelayProgressEvent,
  RevertConflict,
  RevertRequest,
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
  serverRunId?: string;
}

const MAX_JSON_BODY_BYTES = 1024 * 1024; // 1 MiB
const MAX_SNAPSHOT_FILE_BYTES = 2 * 1024 * 1024; // 2 MiB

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
  ".mjs",
  ".cjs",
  ".css",
  ".json",
  ".yaml",
  ".yml",
  ".toml",
  ".txt",
  ".html",
  ".svg",
]);

const IGNORED_DIRS = new Set([
  "node_modules",
  "dist",
  ".astro",
  ".git",
  ".vercel",
  ".netlify",
  ".turbo",
  "coverage",
]);

const IGNORED_FILES = new Set([
  "pnpm-lock.yaml",
  "package-lock.json",
  "yarn.lock",
  "bun.lock",
]);

async function snapshotDir(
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
    if (entry.name.startsWith(".") || IGNORED_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await snapshotDir(full, out);
    } else if (
      entry.isFile() &&
      !IGNORED_FILES.has(entry.name) &&
      TEXT_EXTS.has(path.extname(entry.name).toLowerCase())
    ) {
      try {
        const st = await fs.stat(full);
        if (st.size <= MAX_SNAPSHOT_FILE_BYTES) {
          out.set(full, await fs.readFile(full, "utf-8"));
        }
      } catch {
        // Ignore unreadable files
      }
    }
  }
}

async function captureProjectSnapshot(
  projectRoot: string
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const resolvedRoot = path.resolve(projectRoot);
  await snapshotDir(resolvedRoot, out);
  return out;
}

interface JobRecord {
  jobId: string;
  route: string;
  createdAt: string;
  annotationIds: string[];
  changes: ChangeRecord[];
}

export function createDevAnnotateMiddleware(options: DevMiddlewareOptions) {
  const { projectRoot, relay, csrfToken, endpointPrefix } = options;
  const serverRunId = options.serverRunId ?? createRandomId("srv");
  const clients = new Set<ServerResponse>();
  const jobs: JobRecord[] = [];
  let activeJobId: string | null = null;
  let activeAnnotationIds: string[] = [];

  function toRelativePosix(absPath: string): string {
    return path
      .relative(path.resolve(projectRoot), absPath)
      .split(path.sep)
      .join("/");
  }

  function buildStatusFields() {
    const revertableChanges = jobs
      .flatMap((j) => j.changes)
      .filter((c) => !c.reverted);
    const revertableChangeIds = revertableChanges.map((c) => c.changeId);
    const revertableAnnotationIds = new Set<string>();
    for (const c of revertableChanges) {
      for (const annId of c.annotationIds) {
        revertableAnnotationIds.add(annId);
      }
    }
    const revertableJobIds = jobs
      .filter((j) => j.changes.some((c) => !c.reverted))
      .map((j) => j.jobId);

    return {
      serverRunId,
      busy: activeJobId !== null,
      activeJobId,
      canRevert: revertableChangeIds.length > 0,
      revertableIds: Array.from(revertableAnnotationIds),
      revertableChangeIds,
      revertableJobIds,
    };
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

  function selectRevertTargets(reqBody: RevertRequest | null): {
    targets: ChangeRecord[];
    matchedJob?: JobRecord;
  } {
    let { changeId, annotationId, jobId } = reqBody ?? {};
    const unattributedOnly = reqBody?.unattributedOnly === true;

    if (
      !changeId &&
      !annotationId &&
      !jobId &&
      typeof reqBody?.id === "string"
    ) {
      if (reqBody.id.startsWith("chg_")) {
        changeId = reqBody.id;
      } else if (reqBody.id.startsWith("job_")) {
        jobId = reqBody.id;
      } else {
        annotationId = reqBody.id;
      }
    }

    if (changeId) {
      for (let i = jobs.length - 1; i >= 0; i--) {
        const hit = jobs[i].changes.find(
          (c) => c.changeId === changeId && !c.reverted
        );
        if (hit) return { targets: [hit], matchedJob: jobs[i] };
      }
      return { targets: [] };
    }

    if (annotationId) {
      const targets: ChangeRecord[] = [];
      for (let i = jobs.length - 1; i >= 0; i--) {
        for (const c of jobs[i].changes) {
          if (!c.reverted && c.annotationIds.includes(annotationId)) {
            targets.push(c);
          }
        }
      }
      return { targets };
    }

    if (jobId) {
      const job = jobs.find((j) => j.jobId === jobId);
      if (!job) return { targets: [] };
      const targets = job.changes.filter(
        (c) =>
          !c.reverted && (!unattributedOnly || c.annotationIds.length === 0)
      );
      return { targets, matchedJob: job };
    }

    // Empty body: revert the most recent job that still has active changes
    for (let i = jobs.length - 1; i >= 0; i--) {
      const active = jobs[i].changes.filter((c) => !c.reverted);
      if (active.length > 0) {
        return { targets: active, matchedJob: jobs[i] };
      }
    }
    return { targets: [] };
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
          ...buildStatusFields(),
          // Lets a page that reloaded mid-job recover the result it missed
          activeAnnotationIds,
          jobs: jobs.map((j) => ({
            annotationIds: j.annotationIds,
            changes: j.changes.filter((c) => !c.reverted).map(toChangeSummary),
          })),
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
      let body: { route?: string; annotations?: AnnotationItem[] };
      try {
        body = (await readJsonBody(req)) as {
          route?: string;
          annotations?: AnnotationItem[];
        };
      } catch (err) {
        const rawMessage =
          err instanceof Error ? err.message : "Invalid request";
        const message = redactSensitive(rawMessage, projectRoot);
        res.statusCode = err instanceof PayloadTooLargeError ? 413 : 400;
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ ok: false, error: message }));
        return;
      }

      if (activeJobId !== null) {
        res.statusCode = 409;
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            ok: false,
            error: `Another AI relay job (${activeJobId}) is already running.`,
            ...buildStatusFields(),
          })
        );
        return;
      }

      const annotations = Array.isArray(body.annotations)
        ? body.annotations
        : [];
      const route = typeof body.route === "string" ? body.route : "/";
      const jobId = createTypeId("job");
      activeJobId = jobId;
      activeAnnotationIds = annotations.map((a) => a.id).filter(Boolean);

      try {
        const before = await captureProjectSnapshot(projectRoot);
        const result = await relay.run(
          { projectRoot, route, annotations },
          (event) => broadcast({ ...event, jobId })
        );
        const after = await captureProjectSnapshot(projectRoot);
        const changes = buildJobChanges({
          jobId,
          toRelativePosix,
          annotations,
          before,
          after,
        });

        if (changes.length > 0) {
          jobs.push({
            jobId,
            route,
            createdAt: new Date().toISOString(),
            annotationIds: annotations.map((a) => a.id).filter(Boolean),
            changes,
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
            jobId,
            changes: changes.map(toChangeSummary),
            ...buildStatusFields(),
          })
        );
      } catch (err) {
        const rawMessage =
          err instanceof Error ? err.message : "Relay execution failed";
        const message = redactSensitive(rawMessage, projectRoot);
        res.statusCode = 500;
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            ok: false,
            jobId,
            error: message,
            ...buildStatusFields(),
          })
        );
      } finally {
        activeJobId = null;
        activeAnnotationIds = [];
      }
      return;
    }

    if (
      req.method === "POST" &&
      parsedUrl.pathname === `${endpointPrefix}/revert`
    ) {
      let reqBody: RevertRequest | null = null;
      try {
        const parsed = await readJsonBody(req);
        if (parsed && typeof parsed === "object") {
          reqBody = parsed as RevertRequest;
        }
      } catch (err) {
        if (err instanceof PayloadTooLargeError) {
          res.statusCode = 413;
          res.setHeader("Content-Type", "application/json");
          res.end(JSON.stringify({ ok: false, error: err.message }));
          return;
        }
        // Empty body is valid (reverts latest active job)
      }

      const { targets, matchedJob } = selectRevertTargets(reqBody);
      if (targets.length === 0) {
        res.statusCode = 200;
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            ok: true,
            revertedFiles: [],
            revertedChangeIds: [],
            revertedIds: [],
            affectedAnnotationIds: [],
            conflicts: [],
            ...buildStatusFields(),
          })
        );
        return;
      }

      const jobOrder = new Map<string, number>();
      jobs.forEach((j, idx) => jobOrder.set(j.jobId, idx));

      const byFile = new Map<string, ChangeRecord[]>();
      for (const t of targets) {
        const list = byFile.get(t.file) ?? [];
        list.push(t);
        byFile.set(t.file, list);
      }

      const revertedChanges: ChangeRecord[] = [];
      const revertedFilesSet = new Set<string>();
      const conflicts: RevertConflict[] = [];

      for (const [relFile, fileTargets] of byFile) {
        const safePath = resolveSafeProjectPath(projectRoot, relFile);
        if (!safePath) {
          for (const rec of fileTargets) {
            conflicts.push(
              makeConflict(rec, `Unsafe path rejected: ${relFile}`)
            );
          }
          continue;
        }

        // Sort newest job first, then bottom-to-top within the file
        const ordered = [...fileTargets].sort((a, b) => {
          const jDiff =
            (jobOrder.get(b.jobId) ?? 0) - (jobOrder.get(a.jobId) ?? 0);
          if (jDiff !== 0) return jDiff;
          return b.line - a.line;
        });

        const hunkTargets: ChangeRecord[] = [];
        for (const rec of ordered) {
          if (rec.kind === "created") {
            let diskContent: string | null = null;
            try {
              diskContent = await fs.readFile(safePath, "utf-8");
            } catch {
              // Already deleted on disk
              rec.reverted = true;
              revertedChanges.push(rec);
              continue;
            }
            if (diskContent !== rec.fullFileSnapshot) {
              conflicts.push(
                makeConflict(
                  rec,
                  `${rec.file} changed since this AI edit created it.`
                )
              );
              continue;
            }
            await fs.unlink(safePath);
            rec.reverted = true;
            revertedChanges.push(rec);
            revertedFilesSet.add(rec.file);
          } else if (rec.kind === "deleted") {
            let exists = false;
            try {
              await fs.stat(safePath);
              exists = true;
            } catch {
              exists = false;
            }
            if (exists) {
              conflicts.push(
                makeConflict(
                  rec,
                  `${rec.file} was recreated since this AI edit deleted it.`
                )
              );
              continue;
            }
            await fs.mkdir(path.dirname(safePath), { recursive: true });
            await fs.writeFile(safePath, rec.fullFileSnapshot ?? "", "utf-8");
            rec.reverted = true;
            revertedChanges.push(rec);
            revertedFilesSet.add(rec.file);
          } else {
            hunkTargets.push(rec);
          }
        }

        if (hunkTargets.length > 0) {
          let diskContent: string;
          try {
            diskContent = await fs.readFile(safePath, "utf-8");
          } catch {
            for (const h of hunkTargets) {
              conflicts.push(
                makeConflict(h, `${h.file} no longer exists on disk.`)
              );
            }
            continue;
          }

          let workingTokens = splitLinesExact(diskContent);
          const appliedHunks: ChangeRecord[] = [];
          for (const h of hunkTargets) {
            const reversed = reverseHunkTokens(workingTokens, h);
            if (reversed !== null) {
              workingTokens = reversed;
              appliedHunks.push(h);
            } else {
              conflicts.push(
                makeConflict(
                  h,
                  `${h.file}:${h.line} changed since this AI edit.`
                )
              );
            }
          }

          if (appliedHunks.length > 0) {
            await fs.writeFile(safePath, workingTokens.join(""), "utf-8");
            for (const h of appliedHunks) {
              h.reverted = true;
              revertedChanges.push(h);
            }
            revertedFilesSet.add(relFile);
          }
        }
      }

      const revertedChangeIds = revertedChanges.map((c) => c.changeId);
      const revertedFiles = Array.from(revertedFilesSet);

      const affectedSet = new Set<string>();
      for (const c of revertedChanges) {
        for (const annId of c.annotationIds) affectedSet.add(annId);
      }
      if (matchedJob && matchedJob.changes.every((c) => c.reverted)) {
        for (const annId of matchedJob.annotationIds) affectedSet.add(annId);
      }

      const statusFields = buildStatusFields();
      const stillRevertableAnns = new Set(statusFields.revertableIds);
      const revertedIds = Array.from(affectedSet).filter(
        (annId) => !stillRevertableAnns.has(annId)
      );

      if (revertedChangeIds.length > 0) {
        broadcast({
          stage: "done",
          message: `Reverted ${revertedChangeIds.length} change(s) across ${revertedFiles.length} file(s).`,
          timestamp: Date.now(),
        });
      }
      if (conflicts.length > 0) {
        broadcast({
          stage: "error",
          message: `Revert conflict: ${conflicts.map((c) => c.reason).join(" ")}`,
          timestamp: Date.now(),
        });
      }

      if (revertedChangeIds.length === 0 && conflicts.length > 0) {
        const error = conflicts.map((c) => c.reason).join(" ");
        res.statusCode = 409;
        res.setHeader("Content-Type", "application/json");
        res.end(
          JSON.stringify({
            ok: false,
            error,
            conflicts,
            revertedFiles: [],
            revertedChangeIds: [],
            revertedIds: [],
            affectedAnnotationIds: [],
            ...statusFields,
          })
        );
        return;
      }

      res.statusCode = 200;
      res.setHeader("Content-Type", "application/json");
      res.end(
        JSON.stringify({
          ok: true,
          ...(conflicts.length > 0 ? { partial: true } : {}),
          conflicts,
          revertedFiles,
          revertedChangeIds,
          revertedIds,
          affectedAnnotationIds: Array.from(affectedSet),
          ...statusFields,
        })
      );
      return;
    }

    res.statusCode = 404;
    res.end(JSON.stringify({ ok: false, error: "Not found" }));
  };
}
