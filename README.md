# astro-dev-ai-annotate

Zero-production-footprint Astro Dev Toolbar integration for inline page annotations and live zero-step AI relay edits during `astro dev`.

![astro-dev-ai-annotate demo](docs/demo.gif)

## Features

- **Dev-only by design:** Registers `addDevToolbarApp` and Vite middleware only when `command === "dev"`—`astro build` emits zero client JS or endpoints.
- **Inline element picker & queue:** Pick any element on `localhost`, attach an edit note, and queue multiple annotations before sending in one click.
- **Live AI relay stream:** Streams real-time `thinking` / `reading` / `editing` / `done` / `error` progress back to the Dev Toolbar via SSE.
- **Pluggable `RelayAdapter`:** Ships with `commandRelay`, `openAiRelay`, `webhookRelay`, and `mockRelay`, or bring your own `{ name, run(batch, emit) }`.

## Install

```sh
pnpm add -D astro-dev-ai-annotate
```

## Astro Usage

```ts
// astro.config.ts
import { defineConfig } from "astro/config";
import astroDevAiAnnotate, { commandRelay } from "astro-dev-ai-annotate";

export default defineConfig({
  integrations: [
    astroDevAiAnnotate({
      relay: commandRelay({
        command: "node",
        args: ["./scripts/my-ai-editor.mjs"],
      }),
    }),
  ],
});
```

### CLI Presets (`agy`, `claude`)

```ts
commandRelay({ preset: "claude" }); // claude -p <prompt> --output-format stream-json --verbose --permission-mode acceptEdits
commandRelay({ preset: "agy" }); // agy -p <prompt> --mode auto --output-format stream-json
```

Presets configure the binary, flags, and stream parsing so tool calls show up as readable progress in the relay log. Append extra switches with `args` (e.g., `args: ["--model", "..."]`).

**Shared machine?** Use `env` so the relay runs the CLI under your own profile instead of whoever is logged in by default:

```ts
import os from "node:os";
import path from "node:path";

commandRelay({
  preset: "claude",
  env: { CLAUDE_CONFIG_DIR: path.join(os.homedir(), ".claude-blog") },
});
```

### Direct OpenAI-Compatible Relay (`openAiRelay`)

Use `openAiRelay` to send annotations directly to an OpenAI-compatible Chat Completions endpoint without spawning a local CLI:

```ts
// astro.config.ts
import { defineConfig } from "astro/config";
import astroDevAiAnnotate, { openAiRelay } from "astro-dev-ai-annotate";

export default defineConfig({
  integrations: [
    astroDevAiAnnotate({
      relay: openAiRelay({
        model: "gpt-4o-mini",
        // baseUrl: "https://api.openai.com/v1", // or any OpenAI-compatible endpoint
        // apiKey: process.env.OPENAI_API_KEY,   // or getToken: async () => await getOAuthToken()
        // allowedPaths: ["src/content"],        // sandboxed via resolveSafeProjectPath
        // timeoutMs: 120_000,
      }),
    }),
  ],
});
```

`openAiRelay` scans files under `allowedPaths` (default `["src/content"]`), requests targeted `{ file, target, replacement }` edits from the model, enforces `resolveSafeProjectPath` + `allowedPaths` before any write, and streams `thinking` / `reading` / `editing` / `done` progress events.

## Security Model

- **Loopback + Origin check:** Dev middleware rejects non-loopback `Host` and non-localhost `Origin` headers with `403`.
- **Per-session CSRF token:** A random 24-byte token is generated on `astro dev` startup and required on both `/__astro_ai_annotate/submit` and `/__astro_ai_annotate/events`.
- **Safe path helper:** `resolveSafeProjectPath` prevents `..` traversal outside `projectRoot`.
- **Escaped UI:** Shadow DOM toolbar components render all annotation text via `textContent`.

## AI Agent Skill

Ships an AI setup skill at [`.agents/skills/dev-annotate-setup/SKILL.md`](.agents/skills/dev-annotate-setup/SKILL.md).

## License

[AGPL-3.0-only](LICENSE) — Copyright (C) 2026 Jordan Bar. See [CONTRIBUTING.md](CONTRIBUTING.md) to get started.
