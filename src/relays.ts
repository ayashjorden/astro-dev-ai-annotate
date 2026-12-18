import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { stripMarkdownForMatch } from "./changes.js";
import { resolveSafeProjectPath } from "./server.js";
import type {
  AnnotationBatch,
  AnnotationItem,
  RelayAdapter,
  RelayProgressEvent,
  RelayResult,
} from "./types.js";

export interface MockRelayOptions {
  delayMs?: number;
}

/**
 * Built-in dry-run relay for testing the Dev Toolbar UI without calling an LLM.
 */
export function mockRelay(options: MockRelayOptions = {}): RelayAdapter {
  const delayMs = options.delayMs ?? 350;
  const wait = (ms: number) =>
    new Promise((resolve) => setTimeout(resolve, ms));

  return {
    name: "mock",
    async run(
      batch: AnnotationBatch,
      emit: (event: RelayProgressEvent) => void
    ): Promise<RelayResult> {
      emit({
        stage: "thinking",
        message: `Reviewing ${batch.annotations.length} annotation(s) on ${batch.route}...`,
        timestamp: Date.now(),
      });
      await wait(delayMs);

      emit({
        stage: "reading",
        message: "Locating source content under ./src/content/...",
        timestamp: Date.now(),
      });
      await wait(delayMs);

      emit({
        stage: "editing",
        message: "Mock relay dry-run complete (no files modified).",
        timestamp: Date.now(),
      });

      const summary = `Mock relay processed ${batch.annotations.length} annotation(s).`;
      emit({
        stage: "done",
        message: summary,
        timestamp: Date.now(),
      });

      return { ok: true, summary, editedFiles: [] };
    },
  };
}

export type CommandPreset = "agy" | "claude" | "json-stdin";

export interface CommandRelayOptions {
  /** Executable to spawn (e.g., "agy", "claude", "node", or a custom script). */
  command?: string;
  /** Optional preset that configures default args, prompt delivery, and stream parsing. */
  preset?: CommandPreset;
  /** Base switches passed to every invocation (e.g., ["--mode", "accept-edits"]). */
  args?: string[];
  /** How to pass the payload to the binary ("flag", "positional", or "stdin"). */
  promptMode?: "flag" | "positional" | "stdin";
  /** Flag name when promptMode === "flag" (e.g., "-p" or "--print"). */
  promptFlag?: string;
  /** Optional custom prompt formatter when promptMode is "flag" or "positional". */
  formatPrompt?: (batch: AnnotationBatch) => string;
  /** Working directory (defaults to batch.projectRoot). */
  cwd?: string;
  /**
   * Extra environment variables merged over `process.env` for the spawned CLI.
   * Useful on shared machines to point the CLI at a specific profile, e.g.
   * `{ CLAUDE_CONFIG_DIR: path.join(os.homedir(), ".claude-blog") }`.
   */
  env?: Record<string, string>;
  /** Process timeout in milliseconds (defaults to 120_000). */
  timeoutMs?: number;
}

function formatPreviousEdit(a: AnnotationItem): string {
  if (!a.previousEdit) return "";
  const { originalText, comment } = a.previousEdit;
  const original = originalText
    ? JSON.stringify(originalText)
    : "(none, the edit added new content)";
  return `\n   Follow-up: an AI edit already changed this passage and the user wants it changed again. Edit the current text; the earlier version is for reference.\n   Text before the previous edit: ${original}\n   Previous request: ${JSON.stringify(comment)}`;
}

export function defaultFormatPrompt(batch: AnnotationBatch): string {
  const annotationsText = batch.annotations
    .map(
      (a, idx) =>
        `${idx + 1}. Selector: ${a.selector}\n   Tag: <${a.tagName}>${a.selectedText ? `\n   Selected text: ${JSON.stringify(a.selectedText)}` : ""}\n   Text: ${JSON.stringify(a.text)}\n   Context: ${JSON.stringify(a.context)}${formatPreviousEdit(a)}\n   Requested edit: ${a.comment}`
    )
    .join("\n\n");

  return [
    `You are editing an Astro project in ${batch.projectRoot}.`,
    `The user annotated route "${batch.route}" in the local Dev Toolbar.`,
    `Locate the matching source/content file under src/content/ (only edit files under src/content/), apply the requested edits cleanly, and preserve frontmatter and formatting.`,
    ``,
    `Annotations:`,
    annotationsText,
  ].join("\n");
}

export function buildCommandInvocation(
  options: CommandRelayOptions,
  batch: AnnotationBatch
): { command: string; args: string[]; stdinPayload: string | null } {
  const preset = options.preset;
  const command =
    options.command ??
    (preset === "agy" ? "agy" : preset === "claude" ? "claude" : "");

  if (!command) {
    throw new Error("commandRelay requires `command` or a CLI `preset`.");
  }

  const presetArgs =
    preset === "agy"
      ? ["--mode", "auto", "--output-format", "stream-json"]
      : preset === "claude"
        ? [
            "--output-format",
            "stream-json",
            // Claude Code requires --verbose for stream-json in --print mode
            "--verbose",
            // Allow file edits without interactive prompts (no shell auto-approval)
            "--permission-mode",
            "acceptEdits",
          ]
        : [];

  const promptMode =
    options.promptMode ??
    (preset === "agy" || preset === "claude" ? "flag" : "stdin");
  const promptFlag = options.promptFlag ?? "-p";
  const baseArgs = [...presetArgs, ...(options.args ?? [])];

  if (promptMode === "stdin") {
    return {
      command,
      args: baseArgs,
      stdinPayload: JSON.stringify(batch),
    };
  }

  const prompt = (options.formatPrompt ?? defaultFormatPrompt)(batch);
  const args =
    promptMode === "flag"
      ? [promptFlag, prompt, ...baseArgs]
      : [...baseArgs, prompt];

  return { command, args, stdinPayload: null };
}

function stageForTool(name: string): RelayProgressEvent["stage"] {
  return /read|grep|glob|list|find|search|ls/i.test(name)
    ? "reading"
    : "editing";
}

/**
 * Parse Claude Code `--output-format stream-json --verbose` messages
 * (`system`, `assistant`, `user`, `result`). Returns `undefined` when the line
 * is not a Claude message so other parsers can try.
 */
function parseClaudeMessage(
  parsed: Record<string, unknown>,
  toolNames: Map<string, string>
): RelayProgressEvent[] | undefined {
  const type = parsed.type;
  const now = Date.now();

  if (type === "system") {
    return parsed.subtype === "init"
      ? [
          {
            stage: "thinking",
            message: "Agent session initialized...",
            timestamp: now,
          },
        ]
      : [];
  }

  if (type === "assistant" || type === "user") {
    const message = parsed.message as { content?: unknown } | undefined;
    if (!message || !Array.isArray(message.content)) return [];
    const events: RelayProgressEvent[] = [];
    for (const block of message.content as Array<Record<string, unknown>>) {
      if (!block || typeof block !== "object") continue;
      if (block.type === "tool_use") {
        const name = String(block.name ?? "tool");
        if (typeof block.id === "string") toolNames.set(block.id, name);
        events.push({
          stage: stageForTool(name),
          message: `Running ${name}...`,
          timestamp: now,
        });
      } else if (block.type === "tool_result") {
        const id =
          typeof block.tool_use_id === "string" ? block.tool_use_id : "";
        const name = toolNames.get(id) ?? "tool";
        events.push(
          block.is_error === true
            ? { stage: "error", message: `Tool ${name} failed`, timestamp: now }
            : {
                stage: stageForTool(name),
                message: `Finished ${name}`,
                timestamp: now,
              }
        );
      }
      // `text` and `thinking` blocks are skipped to keep the relay log clean;
      // the final answer arrives in the `result` message.
    }
    return events;
  }

  if (type === "result") {
    const isError = parsed.is_error === true || parsed.subtype !== "success";
    const text = typeof parsed.result === "string" ? parsed.result.trim() : "";
    const duration =
      typeof parsed.duration_ms === "number"
        ? ` in ${(parsed.duration_ms / 1000).toFixed(1)}s`
        : "";
    return [
      {
        stage: isError ? "error" : "editing",
        message: text
          ? text.slice(0, 200)
          : `Agent finished${duration} (${String(parsed.subtype ?? "done")})`,
        timestamp: now,
      },
    ];
  }

  return undefined;
}

/**
 * Stateful stream parser: tracks tool ids across lines so Claude `tool_result`
 * blocks can be labelled with the tool name from the matching `tool_use`.
 */
export function createStreamParser(): (line: string) => RelayProgressEvent[] {
  const toolNames = new Map<string, string>();
  return (line: string) => {
    try {
      const parsed = JSON.parse(line) as Record<string, unknown>;
      if (
        parsed &&
        typeof parsed === "object" &&
        typeof parsed.stage !== "string"
      ) {
        const claude = parseClaudeMessage(parsed, toolNames);
        if (claude) return claude;
      }
    } catch {
      // Fall through to the generic parser
    }
    const event = parseStreamLine(line);
    return event ? [event] : [];
  };
}

export function parseStreamLine(trimmed: string): RelayProgressEvent | null {
  try {
    const parsed = JSON.parse(trimmed) as Record<string, unknown>;
    if (
      typeof parsed.stage === "string" &&
      typeof parsed.message === "string"
    ) {
      return {
        stage: parsed.stage as RelayProgressEvent["stage"],
        message: parsed.message,
        file: typeof parsed.file === "string" ? parsed.file : undefined,
        timestamp:
          typeof parsed.timestamp === "number" ? parsed.timestamp : Date.now(),
      };
    }

    // agy --output-format stream-json events
    if (parsed.event === "init") {
      return {
        stage: "thinking",
        message: "Agent session initialized...",
        timestamp: Date.now(),
      };
    }
    if (parsed.event === "step_update" && parsed.step_update) {
      const step = parsed.step_update as Record<string, unknown>;
      const stepType = String(step.step_type ?? "");
      const state = String(step.state ?? "");
      const duration =
        typeof step.duration_seconds === "number"
          ? ` (${step.duration_seconds.toFixed(1)}s)`
          : "";
      if (stepType === "agent_response") {
        if (state === "DONE") {
          return {
            stage: "thinking",
            message: `Thought${duration}`,
            timestamp: Date.now(),
          };
        }
        // Skip incremental text_delta chunks to keep the relay log clean
        return null;
      }
      if (stepType === "tool") {
        const toolName = String(step.tool_name ?? "tool");
        if (state === "ERROR") {
          return {
            stage: "error",
            message: `Tool ${toolName} failed${duration}`,
            timestamp: Date.now(),
          };
        }
        if (state === "DONE") {
          return {
            stage: /read|grep|list|find/i.test(toolName)
              ? "reading"
              : "editing",
            message: `Finished ${toolName}${duration}`,
            timestamp: Date.now(),
          };
        }
        return {
          stage: /read|grep|list|find/i.test(toolName) ? "reading" : "editing",
          message: `Running ${toolName}...`,
          timestamp: Date.now(),
        };
      }
      if (stepType === "user_input") {
        return {
          stage: "thinking",
          message: "Prompt received by agent...",
          timestamp: Date.now(),
        };
      }
    }
    if (parsed.event === "result" && parsed.result) {
      const res = parsed.result as Record<string, unknown>;
      const duration =
        typeof res.duration_seconds === "number"
          ? ` in ${res.duration_seconds.toFixed(1)}s`
          : "";
      const text = typeof res.response === "string" ? res.response.trim() : "";
      return {
        stage: res.status === "ERROR" ? "error" : "editing",
        message: text
          ? text.slice(0, 200)
          : `Agent finished${duration} (${String(res.status ?? "DONE")})`,
        timestamp: Date.now(),
      };
    }

    if (parsed.type === "thinking" || parsed.subtype === "thinking") {
      return {
        stage: "thinking",
        message: typeof parsed.text === "string" ? parsed.text : "Thinking...",
        timestamp: Date.now(),
      };
    }
    if (parsed.type === "tool_use" || typeof parsed.tool_name === "string") {
      const name = String(parsed.tool_name ?? parsed.name ?? "tool");
      const stage = /read|grep|list|find/i.test(name) ? "reading" : "editing";
      return {
        stage,
        message: `Running ${name}...`,
        timestamp: Date.now(),
      };
    }
    if (parsed.type === "result" && parsed.result) {
      return {
        stage: "editing",
        message: String(parsed.result).slice(0, 200),
        timestamp: Date.now(),
      };
    }
  } catch {
    // Plain-text stdout line
  }
  return {
    stage: "editing",
    message: trimmed.slice(0, 200),
    timestamp: Date.now(),
  };
}

/**
 * Relay annotations to a local CLI binary/script with configurable switches, presets, and live progress streaming.
 */
export function commandRelay(options: CommandRelayOptions): RelayAdapter {
  const { cwd, timeoutMs = 120_000 } = options;
  const label = options.command ?? options.preset ?? "command";

  return {
    name: `command:${label}`,
    run(
      batch: AnnotationBatch,
      emit: (event: RelayProgressEvent) => void
    ): Promise<RelayResult> {
      return new Promise((resolve) => {
        const invocation = buildCommandInvocation(options, batch);

        emit({
          stage: "thinking",
          message: `Launching ${invocation.command}...`,
          timestamp: Date.now(),
        });

        const parseLine = createStreamParser();
        const child = spawn(invocation.command, invocation.args, {
          cwd: cwd ?? batch.projectRoot,
          env: options.env ? { ...process.env, ...options.env } : process.env,
          stdio: [
            invocation.stdinPayload !== null ? "pipe" : "ignore",
            "pipe",
            "pipe",
          ],
        });

        const timer = setTimeout(() => {
          child.kill("SIGTERM");
        }, timeoutMs);

        const MAX_STDOUT_BUFFER_BYTES = 1024 * 1024; // 1 MiB
        const MAX_STDERR_BUFFER_BYTES = 64 * 1024; // 64 KiB
        let stdoutBuffer = "";
        let stderrText = "";

        child.stdout?.on("data", (chunk: Buffer) => {
          stdoutBuffer += chunk.toString("utf-8");
          const lines = stdoutBuffer.split(/\r?\n/);
          stdoutBuffer = lines.pop() ?? "";
          if (stdoutBuffer.length > MAX_STDOUT_BUFFER_BYTES) {
            stdoutBuffer = stdoutBuffer.slice(-MAX_STDOUT_BUFFER_BYTES);
          }
          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed) continue;
            for (const event of parseLine(trimmed)) emit(event);
          }
        });

        child.stderr?.on("data", (chunk: Buffer) => {
          if (stderrText.length < MAX_STDERR_BUFFER_BYTES) {
            stderrText += chunk.toString("utf-8");
            if (stderrText.length > MAX_STDERR_BUFFER_BYTES) {
              stderrText = stderrText.slice(0, MAX_STDERR_BUFFER_BYTES);
            }
          }
        });

        child.on("error", (err) => {
          clearTimeout(timer);
          const message = `Failed to run ${invocation.command}: ${err.message}`;
          emit({ stage: "error", message, timestamp: Date.now() });
          resolve({ ok: false, summary: message, error: err.message });
        });

        child.on("close", (code) => {
          clearTimeout(timer);
          if (code === 0) {
            const summary = `${invocation.command} completed ${batch.annotations.length} annotation(s).`;
            emit({ stage: "done", message: summary, timestamp: Date.now() });
            resolve({ ok: true, summary });
          } else {
            const message = `${invocation.command} exited with code ${code ?? "null"}${stderrText ? `: ${stderrText.trim()}` : ""}`;
            emit({ stage: "error", message, timestamp: Date.now() });
            resolve({ ok: false, summary: message, error: message });
          }
        });

        if (invocation.stdinPayload !== null && child.stdin) {
          child.stdin.write(invocation.stdinPayload);
          child.stdin.end();
        }
      });
    },
  };
}

export interface WebhookRelayOptions {
  /** Local or remote agent webhook URL accepting POST JSON AnnotationBatch. */
  url: string;
  headers?: Record<string, string>;
  fetchImpl?: typeof fetch;
}

/**
 * Relay annotations to an HTTP agent endpoint and report progress.
 */
export function webhookRelay(options: WebhookRelayOptions): RelayAdapter {
  const fetchFn = options.fetchImpl ?? globalThis.fetch;

  return {
    name: `webhook:${options.url}`,
    async run(
      batch: AnnotationBatch,
      emit: (event: RelayProgressEvent) => void
    ): Promise<RelayResult> {
      emit({
        stage: "thinking",
        message: `Sending ${batch.annotations.length} annotation(s) to ${options.url}...`,
        timestamp: Date.now(),
      });

      const res = await fetchFn(options.url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(options.headers ?? {}),
        },
        body: JSON.stringify(batch),
      });

      if (!res.ok) {
        const message = `Webhook returned HTTP ${res.status}`;
        emit({ stage: "error", message, timestamp: Date.now() });
        return { ok: false, summary: message, error: message };
      }

      const data = (await res.json()) as Partial<RelayResult>;
      const summary =
        data.summary ??
        `Webhook processed ${batch.annotations.length} item(s).`;
      emit({ stage: "done", message: summary, timestamp: Date.now() });
      return {
        ok: data.ok ?? true,
        summary,
        editedFiles: data.editedFiles,
      };
    },
  };
}

export interface OpenAiRelayOptions {
  /** OpenAI-compatible API base URL (defaults to "https://api.openai.com/v1"). */
  baseUrl?: string;
  /** Model identifier (e.g., "gpt-4o-mini"). */
  model: string;
  /** API key (defaults to `process.env.OPENAI_API_KEY`). */
  apiKey?: string;
  /** Async token provider for OAuth/SSO helpers (takes precedence over `apiKey`). */
  getToken?: () => Promise<string>;
  /** Project-relative paths the LLM is allowed to read and edit (defaults to `["src/content"]`). */
  allowedPaths?: string[];
  /** Request timeout in milliseconds (defaults to 120_000). */
  timeoutMs?: number;
  /** Maximum number of files sent to the model per request (defaults to 3). */
  maxFiles?: number;
  /** Maximum total bytes of file content sent per request (defaults to 64_000). */
  maxBytes?: number;
  /** Custom `fetch` implementation for testing. */
  fetchImpl?: typeof fetch;
}

interface OpenAiTargetedEdit {
  file: string;
  target: string;
  replacement: string;
}

interface OpenAiRelayResponsePayload {
  summary?: string;
  edits?: OpenAiTargetedEdit[];
}

const CONTENT_EXTS = new Set([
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
  ".txt",
  ".html",
]);

function resolveAllowedProjectPath(
  projectRoot: string,
  targetPath: string,
  allowedPaths: string[]
): string | null {
  const resolvedTarget = resolveSafeProjectPath(projectRoot, targetPath);
  if (!resolvedTarget) return null;

  for (const allowed of allowedPaths) {
    const resolvedAllowed = resolveSafeProjectPath(projectRoot, allowed);
    if (!resolvedAllowed) continue;
    if (
      resolvedTarget === resolvedAllowed ||
      resolvedTarget.startsWith(resolvedAllowed + path.sep)
    ) {
      return resolvedTarget;
    }
  }
  return null;
}

async function collectAllowedFiles(
  projectRoot: string,
  entryPath: string,
  out: Map<string, string>
): Promise<void> {
  let stat;
  try {
    stat = await fs.stat(entryPath);
  } catch {
    return;
  }

  if (stat.isFile()) {
    if (!CONTENT_EXTS.has(path.extname(entryPath).toLowerCase())) return;
    try {
      const rel = path
        .relative(projectRoot, entryPath)
        .split(path.sep)
        .join("/");
      out.set(rel, await fs.readFile(entryPath, "utf-8"));
    } catch {
      // Ignore unreadable files
    }
    return;
  }

  if (!stat.isDirectory()) return;

  let entries;
  try {
    entries = await fs.readdir(entryPath, { withFileTypes: true });
  } catch {
    return;
  }

  for (const entry of entries) {
    if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
    await collectAllowedFiles(
      projectRoot,
      path.join(entryPath, entry.name),
      out
    );
  }
}

/**
 * Pick the few files that plausibly back the annotated page instead of sending
 * every file under `allowedPaths` to a remote model.
 *
 * Score: +100 for the `sourceFile` hint (Astro dev attribute), +50 when the file
 * contains the annotated text (markdown-stripped), +20 when the file name matches
 * the route's last segment. Files with no signal are never sent.
 */
export function selectRelevantFiles(
  candidates: Map<string, string>,
  batch: AnnotationBatch,
  limits: { maxFiles: number; maxBytes: number }
): Map<string, string> {
  const slug = batch.route.split("/").filter(Boolean).pop()?.toLowerCase();
  const projectRoot = path.resolve(batch.projectRoot);
  const hinted = new Set<string>();
  const snippets: string[] = [];
  for (const a of batch.annotations) {
    if (a.sourceFile) {
      const abs = path.resolve(projectRoot, a.sourceFile);
      if (abs.startsWith(projectRoot + path.sep)) {
        hinted.add(path.relative(projectRoot, abs).split(path.sep).join("/"));
      }
    }
    const raw = a.selectedText ?? (a.tagName === "page" ? "" : a.text);
    const snippet = stripMarkdownForMatch(raw).slice(0, 80);
    if (snippet.length >= 8) snippets.push(snippet);
  }

  const scored: Array<{ rel: string; content: string; score: number }> = [];
  for (const [rel, content] of candidates) {
    let score = 0;
    if (hinted.has(rel)) score += 100;
    if (snippets.length > 0) {
      const haystack = stripMarkdownForMatch(content);
      if (snippets.some((s) => haystack.includes(s))) score += 50;
    }
    if (slug) {
      const base = path.basename(rel, path.extname(rel)).toLowerCase();
      if (base === slug) score += 20;
    }
    if (score > 0) scored.push({ rel, content, score });
  }
  scored.sort((a, b) => b.score - a.score || a.rel.localeCompare(b.rel));

  const out = new Map<string, string>();
  let bytes = 0;
  for (const entry of scored) {
    if (out.size >= limits.maxFiles) break;
    const size = Buffer.byteLength(entry.content, "utf-8");
    if (bytes + size > limits.maxBytes) continue;
    out.set(entry.rel, entry.content);
    bytes += size;
  }
  return out;
}

function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let from = 0;
  for (;;) {
    const idx = haystack.indexOf(needle, from);
    if (idx === -1) return count;
    count++;
    from = idx + needle.length;
  }
}

function stripJsonCodeFence(raw: string): string {
  const trimmed = raw.trim();
  const match = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return match ? match[1].trim() : trimmed;
}

/**
 * Relay annotations directly to an OpenAI-compatible Chat Completions endpoint
 * and apply targeted `{ file, target, replacement }` edits inside `allowedPaths`.
 */
export function openAiRelay(options: OpenAiRelayOptions): RelayAdapter {
  const baseUrl = (options.baseUrl ?? "https://api.openai.com/v1").replace(
    /\/+$/,
    ""
  );
  const allowedPaths = options.allowedPaths ?? ["src/content"];
  const timeoutMs = options.timeoutMs ?? 120_000;
  const maxFiles = options.maxFiles ?? 3;
  const maxBytes = options.maxBytes ?? 64_000;
  const fetchFn = options.fetchImpl ?? globalThis.fetch;

  return {
    name: `openai:${options.model}`,
    async run(
      batch: AnnotationBatch,
      emit: (event: RelayProgressEvent) => void
    ): Promise<RelayResult> {
      const fail = (message: string): RelayResult => {
        emit({ stage: "error", message, timestamp: Date.now() });
        return { ok: false, summary: message, error: message };
      };

      emit({
        stage: "thinking",
        message: `Reviewing ${batch.annotations.length} annotation(s) on ${batch.route} with ${options.model}...`,
        timestamp: Date.now(),
      });

      let token: string | undefined;
      try {
        token = options.getToken
          ? await options.getToken()
          : (options.apiKey ?? process.env.OPENAI_API_KEY);
      } catch (err) {
        return fail(
          `Failed to resolve OpenAI auth token: ${err instanceof Error ? err.message : String(err)}`
        );
      }

      if (!token || !token.trim()) {
        return fail(
          "Missing OpenAI API key or token (set apiKey, getToken, or OPENAI_API_KEY)."
        );
      }

      emit({
        stage: "reading",
        message: `Scanning allowed paths (${allowedPaths.join(", ")})...`,
        timestamp: Date.now(),
      });

      const candidateFiles = new Map<string, string>();
      for (const allowed of allowedPaths) {
        const resolvedAllowed = resolveSafeProjectPath(
          batch.projectRoot,
          allowed
        );
        if (!resolvedAllowed) continue;
        await collectAllowedFiles(
          batch.projectRoot,
          resolvedAllowed,
          candidateFiles
        );
      }

      if (candidateFiles.size === 0) {
        return fail(
          `No readable content files found under allowedPaths (${allowedPaths.join(", ")}).`
        );
      }

      const contextFiles = selectRelevantFiles(candidateFiles, batch, {
        maxFiles,
        maxBytes,
      });
      if (contextFiles.size === 0) {
        return fail(
          `Could not identify which source file backs ${batch.route} (or it exceeds maxBytes=${maxBytes}). Nothing was sent to the model.`
        );
      }
      emit({
        stage: "reading",
        message: `Sending ${contextFiles.size} file(s) to the model: ${Array.from(contextFiles.keys()).join(", ")}`,
        timestamp: Date.now(),
      });

      const filesSection = Array.from(contextFiles.entries())
        .map(([rel, content]) => `--- FILE: ${rel} ---\n${content}`)
        .join("\n\n");

      const systemPrompt = [
        "You are an expert Astro content editor.",
        "Apply the requested annotations using minimal, exact targeted edits.",
        `You may ONLY edit the files listed below (inside: ${allowedPaths.join(", ")}).`,
        "Respond with a JSON object matching this exact schema:",
        '{ "summary": "brief summary", "edits": [{ "file": "relative/path", "target": "exact existing substring", "replacement": "new substring" }] }',
        "Each `target` must be an exact, non-empty substring that appears EXACTLY ONCE in the corresponding file; include enough surrounding text to make it unique.",
      ].join("\n");

      const userPrompt = [
        defaultFormatPrompt(batch),
        "",
        "Available files:",
        filesSection,
      ].join("\n");

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);

      let responseData: {
        choices?: Array<{ message?: { content?: string | null } }>;
      };

      try {
        const res = await fetchFn(`${baseUrl}/chat/completions`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({
            model: options.model,
            messages: [
              { role: "system", content: systemPrompt },
              { role: "user", content: userPrompt },
            ],
            response_format: { type: "json_object" },
          }),
          signal: controller.signal,
        });

        if (!res.ok) {
          const detail = await res.text().catch(() => "");
          return fail(
            `OpenAI API returned HTTP ${res.status}${detail ? `: ${detail.slice(0, 200)}` : ""}`
          );
        }

        responseData = (await res.json()) as {
          choices?: Array<{ message?: { content?: string | null } }>;
        };
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return fail(`OpenAI request failed: ${msg}`);
      } finally {
        clearTimeout(timer);
      }

      const rawContent = responseData.choices?.[0]?.message?.content;
      if (typeof rawContent !== "string" || !rawContent.trim()) {
        return fail("OpenAI response did not include message content.");
      }

      let parsed: OpenAiRelayResponsePayload;
      try {
        parsed = JSON.parse(
          stripJsonCodeFence(rawContent)
        ) as OpenAiRelayResponsePayload;
      } catch (err) {
        return fail(
          `Failed to parse OpenAI JSON response: ${err instanceof Error ? err.message : String(err)}`
        );
      }

      if (!Array.isArray(parsed.edits)) {
        return fail("OpenAI JSON response must include an `edits` array.");
      }

      emit({
        stage: "editing",
        message: `Applying ${parsed.edits.length} targeted edit(s)...`,
        timestamp: Date.now(),
      });

      const stagedContents = new Map<string, string>();
      const stagedRelPaths = new Map<string, string>();

      for (const edit of parsed.edits) {
        if (
          !edit ||
          typeof edit.file !== "string" ||
          typeof edit.target !== "string" ||
          typeof edit.replacement !== "string" ||
          edit.target.length === 0
        ) {
          return fail(
            "Invalid edit entry: each edit requires non-empty `file`, `target`, and `replacement` strings."
          );
        }

        const safePath = resolveAllowedProjectPath(
          batch.projectRoot,
          edit.file,
          allowedPaths
        );
        if (!safePath) {
          return fail(
            `Rejected edit outside allowedPaths (${allowedPaths.join(", ")}): ${edit.file}`
          );
        }

        let currentContent = stagedContents.get(safePath);
        if (currentContent === undefined) {
          try {
            currentContent = await fs.readFile(safePath, "utf-8");
          } catch {
            return fail(
              `Target file does not exist or is unreadable: ${edit.file}`
            );
          }
        }

        const relEdit = path
          .relative(batch.projectRoot, safePath)
          .split(path.sep)
          .join("/");
        if (!contextFiles.has(relEdit)) {
          return fail(
            `Rejected edit to ${edit.file}: it was not one of the files sent to the model.`
          );
        }

        const matches = countOccurrences(currentContent, edit.target);
        if (matches === 0) {
          return fail(`Target text not found in ${edit.file}.`);
        }
        if (matches > 1) {
          return fail(
            `Target text is ambiguous in ${edit.file} (${matches} matches); refusing to guess.`
          );
        }

        const updated = currentContent.replace(
          edit.target,
          () => edit.replacement
        );
        stagedContents.set(safePath, updated);
        stagedRelPaths.set(
          safePath,
          path.relative(batch.projectRoot, safePath).split(path.sep).join("/")
        );
      }

      const editedFiles: string[] = [];
      for (const [safePath, updated] of stagedContents) {
        await fs.writeFile(safePath, updated, "utf-8");
        const rel = stagedRelPaths.get(safePath)!;
        editedFiles.push(rel);
        emit({
          stage: "editing",
          message: `Updated ${rel}`,
          file: rel,
          timestamp: Date.now(),
        });
      }

      const summary =
        typeof parsed.summary === "string" && parsed.summary.trim()
          ? parsed.summary.trim()
          : `Applied ${parsed.edits.length} edit(s) across ${editedFiles.length} file(s).`;

      emit({
        stage: "done",
        message: summary,
        timestamp: Date.now(),
      });

      return { ok: true, summary, editedFiles };
    },
  };
}
