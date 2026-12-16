---
name: dev-annotate-setup
description: Wire astro-dev-ai-annotate into an Astro project, pick a RelayAdapter (commandRelay presets, openAiRelay, webhookRelay, or mockRelay) for reviewing AI edits to Markdown prose on the page, and verify the Dev Toolbar integration in astro dev.
---

# `astro-dev-ai-annotate` Setup Skill

Use this skill when a user wants to select text on their running Astro site, have an agent edit the source content, and review the result on the page (highlighted changes, the Original text, per-change revert).

## 1. Detect Astro Setup

- Inspect `package.json` and `astro.config.*` to confirm Astro version (`>= 5`), package manager (`pnpm`, `npm`, `yarn`, `bun`), and existing `integrations`.
- Check where Markdown/MDX/Astro content lives (`src/content/`, `src/pages/`).
- Check whether the machine is shared with other people who use the same CLI agent (see `env` below).

## 2. Choose a `RelayAdapter`

Present the options and confirm which backend the user wants:

- **`commandRelay({ preset: "agy" | "claude" })`:** Spawns a local CLI agent with presets for flags and stream parsing. Presets auto-approve edits, so confirm the user is comfortable with that. Custom form: `commandRelay({ command, args })` (receives the batch on stdin or in the prompt, streams NDJSON `{ stage, message }` or plain text).
- **`openAiRelay({ model })`:** Calls an OpenAI-compatible Chat Completions API. Needs `apiKey` (or `getToken`). Only a few matching files are sent (`maxFiles`, `maxBytes`) and edits are limited to `allowedPaths` (default `src/content`).
- **`webhookRelay({ url })`:** POSTs the `AnnotationBatch` to a local HTTP agent endpoint.
- **`mockRelay()`:** Dry-run adapter for trying the toolbar UI without calling an LLM.

Never put API keys in `astro.config.ts` that is committed; read them from the environment.

## 3. Install & Wire Up

- Install as a dev dependency: `<pm> add -D astro-dev-ai-annotate`
- Register in `astro.config.ts`:

```ts
import { defineConfig } from "astro/config";
import astroDevAiAnnotate, { commandRelay } from "astro-dev-ai-annotate";

export default defineConfig({
  integrations: [
    astroDevAiAnnotate({
      relay: commandRelay({ preset: "agy" }), // or "claude"
    }),
  ],
});
```

- On a shared machine, isolate the CLI profile with `env`, for example `commandRelay({ preset: "claude", env: { CLAUDE_CONFIG_DIR: "<a private dir>" } })`.
- To try the UI without an agent, swap in `mockRelay()` first.

## 4. Verify

- Run `astro build` and confirm nothing from the integration appears in the output (it is a no-op outside `command === "dev"`).
- Run `astro dev`, open the Astro Dev Toolbar, click **AI Annotate**, select a sentence, describe an edit, and send it. Confirm live progress in the relay log, then the highlighted changes and the Original card after HMR, and that the revert control restores the text.
- Remind the user to review the resulting diff in version control.
