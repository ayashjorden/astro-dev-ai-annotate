import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { buildCommandInvocation, commandRelay } from "./index.js";
import type { AnnotationBatch, RelayProgressEvent } from "./types.js";

const FIXTURE = fileURLToPath(
  new URL("./__fixtures__/claude-stream.jsonl", import.meta.url)
);

const batch: AnnotationBatch = {
  projectRoot: process.cwd(),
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

/**
 * Creates a fake `claude` executable that mimics Claude Code's argument
 * validation and replays a recorded stream-json transcript. No real CLI,
 * account, or network is involved.
 */
async function makeFakeClaude(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "fake-claude-"));
  const script = `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
const has = (flag, value) => {
  const i = args.indexOf(flag);
  return i !== -1 && (value === undefined || args[i + 1] === value);
};
if (!has("-p")) { console.error("Error: expected -p"); process.exit(1); }
if (has("--output-format", "stream-json") && !has("--verbose")) {
  console.error("Error: When using --print, --output-format=stream-json requires --verbose");
  process.exit(1);
}
if (!has("--permission-mode", "acceptEdits")) {
  console.error("Error: expected --permission-mode acceptEdits");
  process.exit(1);
}
if (process.env.CLAUDE_CONFIG_DIR !== "/tmp/fake-profile") {
  console.error("Error: CLAUDE_CONFIG_DIR not forwarded");
  process.exit(1);
}
process.stdout.write(fs.readFileSync(${JSON.stringify(FIXTURE)}, "utf8"));
`;
  const bin = path.join(dir, "claude");
  await fs.writeFile(bin, script, { mode: 0o755 });
  return dir;
}

describe("claude preset", () => {
  it("passes --verbose and --permission-mode acceptEdits with stream-json", () => {
    const inv = buildCommandInvocation({ preset: "claude" }, batch);
    expect(inv.command).toBe("claude");
    expect(inv.args[0]).toBe("-p");
    expect(inv.args).toEqual(
      expect.arrayContaining([
        "--output-format",
        "stream-json",
        "--verbose",
        "--permission-mode",
        "acceptEdits",
      ])
    );
  });

  it.skipIf(process.platform === "win32")(
    "parses a recorded Claude Code stream-json transcript via a fake CLI",
    async () => {
      const binDir = await makeFakeClaude();
      const events: RelayProgressEvent[] = [];
      const relay = commandRelay({
        preset: "claude",
        env: {
          PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}`,
          CLAUDE_CONFIG_DIR: "/tmp/fake-profile",
        },
      });

      const result = await relay.run(batch, (e) => events.push(e));
      const messages = events.map((e) => `${e.stage}: ${e.message}`);

      expect(result.ok).toBe(true);
      expect(messages).toEqual([
        "thinking: Launching claude...",
        "thinking: Agent session initialized...",
        "reading: Running Grep...",
        "reading: Finished Grep",
        "editing: Running Edit...",
        "editing: Finished Edit",
        "editing: Running Bash...",
        "error: Tool Bash failed",
        "editing: Rephrased the paragraph in src/content/posts/demo.md.",
        "done: claude completed 1 annotation(s).",
      ]);
      // No raw JSON leaks into the relay log
      expect(messages.some((m) => m.includes("{"))).toBe(false);

      await fs.rm(binDir, { recursive: true, force: true });
    }
  );
});
