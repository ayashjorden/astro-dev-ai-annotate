---
name: dev-annotate-setup
description: Wire astro-dev-ai-annotate into an Astro project, configure a RelayAdapter (commandRelay, webhookRelay, or mockRelay) for zero-step inline dev annotations, and verify the Dev Toolbar integration in astro dev.
---

# `astro-dev-ai-annotate` Setup Skill

Use this skill when a user wants to add inline Dev Toolbar annotations with live AI relay progress to an Astro site.

## 1. Detect Astro Setup

- Inspect `package.json` and `astro.config.*` to confirm Astro version (`>= 5`), package manager (`pnpm`, `npm`, `yarn`, `bun`), and existing `integrations`.
- Check where Markdown/MDX/Astro content lives (`src/content/`, `src/pages/`).

## 2. Choose a `RelayAdapter`

Present the options and confirm which backend the user wants:

- **`commandRelay({ command, args })`:** Spawns a local CLI agent or script (receives `AnnotationBatch` JSON on stdin, streams NDJSON `{ stage, message }` or plain-text stdout lines back to the Dev Toolbar).
- **`webhookRelay({ url })`:** POSTs `AnnotationBatch` to a local HTTP agent endpoint.
- **`mockRelay()`:** Built-in dry-run adapter for testing the toolbar UI without calling an LLM.

## 3. Install & Wire Up

- Install as a dev dependency: `<pm> add -D astro-dev-ai-annotate`
- Register in `astro.config.ts`:

```ts
import { defineConfig } from "astro/config";
import astroDevAiAnnotate, { mockRelay } from "astro-dev-ai-annotate";

export default defineConfig({
  integrations: [
    astroDevAiAnnotate({
      relay: mockRelay(),
    }),
  ],
});
```

## 4. Verify

- Run `astro build` and confirm zero production footprint (the integration is a no-op outside `command === "dev"`).
- Run `astro dev`, open the Astro Dev Toolbar, click **AI Annotate**, pick an element, add a note, and click **Send to AI** to verify live SSE progress events.
