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

export interface CommandRelayOptions {
  /** Executable to spawn (e.g., "node", "agy", or a custom script). */
  command: string;
  /** Optional CLI arguments. */
  args?: string[];
  /** Working directory (defaults to batch.projectRoot). */
  cwd?: string;
  /** Process timeout in milliseconds (defaults to 120_000). */
  timeoutMs?: number;
}

/**
 * Relay annotations to a local CLI agent via stdin JSON and stream NDJSON/text progress lines.
 */
export function commandRelay(options: CommandRelayOptions): RelayAdapter {
  const { command, args = [], cwd, timeoutMs = 120_000 } = options;

  return {
    name: `command:${command}`,
    run(
      batch: AnnotationBatch,
      emit: (event: RelayProgressEvent) => void
    ): Promise<RelayResult> {
      return new Promise((resolve) => {
        emit({
          stage: "thinking",
          message: `Launching ${command}...`,
          timestamp: Date.now(),
        });

        const child = spawn(command, args, {
          cwd: cwd ?? batch.projectRoot,
          stdio: ["pipe", "pipe", "pipe"],
        });

        const timer = setTimeout(() => {
          child.kill("SIGTERM");
        }, timeoutMs);

        let stdoutBuffer = "";
        let stderrText = "";

        child.stdout.on("data", (chunk: Buffer) => {
          stdoutBuffer += chunk.toString("utf-8");
          const lines = stdoutBuffer.split(/\r?\n/);
          stdoutBuffer = lines.pop() ?? "";
          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed) continue;
            try {
              const parsed = JSON.parse(trimmed) as Partial<RelayProgressEvent>;
              if (parsed.stage && parsed.message) {
                emit({
                  stage: parsed.stage,
                  message: parsed.message,
                  file: parsed.file,
                  timestamp: parsed.timestamp ?? Date.now(),
                });
                continue;
              }
            } catch {
              // Plain-text stdout line
            }
            emit({
              stage: "editing",
              message: trimmed,
              timestamp: Date.now(),
            });
          }
        });

        child.stderr.on("data", (chunk: Buffer) => {
          stderrText += chunk.toString("utf-8");
        });

        child.on("error", (err) => {
          clearTimeout(timer);
          const message = `Failed to run ${command}: ${err.message}`;
          emit({ stage: "error", message, timestamp: Date.now() });
          resolve({ ok: false, summary: message, error: err.message });
        });

        child.on("close", (code) => {
          clearTimeout(timer);
          if (code === 0) {
            const summary = `${command} completed ${batch.annotations.length} annotation(s).`;
            emit({ stage: "done", message: summary, timestamp: Date.now() });
            resolve({ ok: true, summary });
          } else {
            const message = `${command} exited with code ${code ?? "null"}${stderrText ? `: ${stderrText.trim()}` : ""}`;
            emit({ stage: "error", message, timestamp: Date.now() });
            resolve({ ok: false, summary: message, error: message });
          }
        });

        child.stdin.write(JSON.stringify(batch));
        child.stdin.end();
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
