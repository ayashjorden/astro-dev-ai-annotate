import { spawn } from "node:child_process";
import type {
  AnnotationBatch,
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
        message: `Locating source content under ${batch.projectRoot}...`,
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
  /** Process timeout in milliseconds (defaults to 120_000). */
  timeoutMs?: number;
}

export function defaultFormatPrompt(batch: AnnotationBatch): string {
  const annotationsText = batch.annotations
    .map(
      (a, idx) =>
        `${idx + 1}. Selector: ${a.selector}\n   Tag: <${a.tagName}>${a.selectedText ? `\n   Selected text: ${JSON.stringify(a.selectedText)}` : ""}\n   Text: ${JSON.stringify(a.text)}\n   Context: ${JSON.stringify(a.context)}\n   Requested edit: ${a.comment}`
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
        ? ["--output-format", "stream-json"]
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

        const child = spawn(invocation.command, invocation.args, {
          cwd: cwd ?? batch.projectRoot,
          stdio: [
            invocation.stdinPayload !== null ? "pipe" : "ignore",
            "pipe",
            "pipe",
          ],
        });

        const timer = setTimeout(() => {
          child.kill("SIGTERM");
        }, timeoutMs);

        let stdoutBuffer = "";
        let stderrText = "";

        child.stdout?.on("data", (chunk: Buffer) => {
          stdoutBuffer += chunk.toString("utf-8");
          const lines = stdoutBuffer.split(/\r?\n/);
          stdoutBuffer = lines.pop() ?? "";
          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed) continue;
            const event = parseStreamLine(trimmed);
            if (event) emit(event);
          }
        });

        child.stderr?.on("data", (chunk: Buffer) => {
          stderrText += chunk.toString("utf-8");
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
