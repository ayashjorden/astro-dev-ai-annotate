# astro-dev-ai-annotate

**Track changes for AI edits, without leaving `astro dev`.** See what your agent changed on the rendered page, compare it with the original, then accept, refine, or revert each change.

Highlight a sentence in your running `astro dev` site, say what you want ("tighten this", "rephrase"), and let your own coding agent edit the Markdown. When HMR reloads, the passages the agent changed are **highlighted with a soft glow**, hovering shows the **Original** next to them, and each change can be **accepted, refined, or reverted** on its own.

![astro-dev-ai-annotate demo](docs/demo.gif)

## Why this exists (the key differentiator)

Plenty of tools turn "click an element, leave a note" into an agent prompt. This one is about **what happens after the agent edits your content**:

1. **An in-page review loop.** Changed passages are highlighted right after HMR, hovering shows the Original, and you can accept, refine, or revert each change on its own instead of running `git checkout` on the whole file.
2. **Prose-first.** It targets `.md` / `.mdx` content: select the exact sentence you mean, not just a DOM node.
3. **Bring your own agent.** Run a local CLI (`agy`, `claude`, any script), a webhook, or an OpenAI-compatible API. No React, no hosted service, no account.
4. **Dev-only.** Nothing is added to `astro build` output.

### How it compares

Based on each project's README as of December 2026. Corrections are welcome.

| Tool                                                                               | Closest to                                                                                           | How this differs                                                                                                                                                                     |
| ---------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| [Annotask](https://github.com/kurtstohrer/annotask)                                | Annotate a running app (Astro included), let an agent apply it, then accept or deny in a task drawer | **Built for prose, reviewed in place**: the original appears next to the changed passage on the page itself (vs. a broader UI design, wireframe, and audit tool with its own shell). |
| [`@sudodevstudio/astro-ai`](https://github.com/SudoDevStudio/astro-ai)             | Visual editing in the dev server with local Claude/Codex CLIs, undo/redo, and readable diffs         | **Accept, refine, or revert each AI change on the rendered passage** (vs. element, prop, and layout editing with chat windows and a shared undo stack).                              |
| [`astro-agent-annotate`](https://github.com/robertvanhoesel/astro-agent-annotate)  | Alt+Click, add a note, copy to clipboard                                                             | **Runs the agent directly and reviews edits on the page** (vs. copying notes for you to paste into an agent).                                                                        |
| [`astro-visual-editor`](https://github.com/OpaceDigitalAgency/astro-visual-editor) | Visual editing with a reviewable batch of changes                                                    | **Reviews AI-written edits after HMR** (vs. reviewing your own edits before they are saved).                                                                                         |
| [agentation](https://github.com/benjitaylor/agentation)                            | Annotate elements or selected text, copy structured notes to any agent                               | **Applies the edit and reviews the result on the page, with no React dependency** (vs. a React component that hands notes to your agent).                                            |
| [OpenWriter](https://github.com/travsteward/openwriter)                            | Accept or reject each agent edit in a Markdown editor                                                | **Reviews on your rendered Astro page** (vs. a separate editor).                                                                                                                     |
| Antigravity / Cursor browser comments                                              | Pinned comments sent to an agent                                                                     | **Works with any agent in any browser** (vs. one editor's built-in browser).                                                                                                         |

If you want pixel-level UI editing of components, those tools are a better fit. If you write in Markdown and want a tight "ask, compare on the page, keep, refine, or undo" loop, this is for you.

## Install

```sh
pnpm add -D astro-dev-ai-annotate
```

Compatibility:

| Requirement | Supported                                                                                                                             |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| Astro       | `^5 \|\| ^6 \|\| ^7` (peer range; the test suite builds against Astro 7)                                                              |
| Node        | A version supported by your Astro                                                                                                     |
| Agents      | `agy` and `claude` presets (stream parsing verified against recorded transcripts), any custom command/webhook, OpenAI-compatible APIs |

## Quick start

```ts
// astro.config.ts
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

Run `astro dev`, open the Dev Toolbar, click **AI Annotate**, select some text, describe the edit, and send.

### CLI presets

```ts
commandRelay({ preset: "claude" }); // claude -p <prompt> --output-format stream-json --verbose --permission-mode acceptEdits
commandRelay({ preset: "agy" }); // agy -p <prompt> --mode auto --output-format stream-json
```

Presets configure the binary, flags, and stream parsing so tool calls show up as readable progress in the relay log. Append extra switches with `args` (for example `args: ["--model", "..."]`), or point at your own script with `command` and `args`.

**Shared machine?** Use `env` to run the CLI under your own profile instead of whoever is logged in:

```ts
import os from "node:os";
import path from "node:path";

commandRelay({
  preset: "claude",
  env: { CLAUDE_CONFIG_DIR: path.join(os.homedir(), ".claude-blog") },
});
```

### Direct OpenAI-compatible relay

```ts
import astroDevAiAnnotate, { openAiRelay } from "astro-dev-ai-annotate";

astroDevAiAnnotate({
  relay: openAiRelay({
    model: "gpt-4o-mini",
    // baseUrl: "https://api.openai.com/v1", // any OpenAI-compatible endpoint
    // apiKey: process.env.OPENAI_API_KEY,   // or getToken: async () => token
    // allowedPaths: ["src/content"],
    // maxFiles: 3, maxBytes: 64_000,
  }),
});
```

What gets sent to the model is deliberately small: only the few files that match the annotated text, route, or Astro's `data-astro-source-file` hint (at most `maxFiles` files and `maxBytes` bytes). If nothing can be identified, **nothing is sent**. Edits must be exact, unique `{ file, target, replacement }` substitutions in a file that was actually sent; ambiguous or out-of-sandbox edits are rejected.

### Other relays

- `webhookRelay({ url })`: POST the annotation batch to a local HTTP agent.
- `mockRelay()`: dry run for trying the UI without calling an LLM.
- Custom: any `{ name, run(batch, emit) }` object.

## The review loop

- **Change highlighting:** passages the AI edited get a glowing highlight after HMR (colors derive from your site's theme; override with the `theme` option).
- **Original:** hover a highlighted passage to see the text as it was before the AI edit.
- **Accept / revert:** accept clears the highlight; revert restores that single change. Reverting is refused (with a conflict message) if you hand-edited the same lines since.
- **Refine:** not happy with an edit? The pencil button on the Original card queues another edit for that passage, or for the part of it you have selected. The agent also gets the earlier text and your previous request, so "closer to the original" works. Revert undoes one round at a time; accept clears the earlier rounds too.
- **Queue:** several annotations, plus optional whole-page comments, can be sent in one batch. Each row shows queued, in-progress, or done.
- **Docking:** drag the panel out of the way, or dock it to the left, right, or bottom so it never covers what you are reviewing.
- **Shortcuts:** Cmd/Ctrl+Enter saves an annotation while typing, and sends the queue when focus is on the queue.

### Limitations

- **Revert history lives in memory.** Restarting the dev server disables revert for earlier edits. Accept and refine still work, and git is still your safety net.
- **Changes are tracked by line.** If a paragraph is one long Markdown line, a one-word edit shows the whole paragraph as the Original.

## Security model and caveats

> [!WARNING]
> `commandRelay` runs a local coding agent that can edit files and run tools. Presets use auto-approve modes (`--mode auto`, `--permission-mode acceptEdits`) so edits apply without prompts. Use it on projects you trust, with version control, and review the diff.

- **Dev-only:** the toolbar app and middleware are registered only for `astro dev`.
- **Loopback + Origin check:** non-loopback `Host` and non-localhost `Origin` requests get `403`.
- **Per-session CSRF token:** required on submit, revert, and event-stream endpoints.
- **Single flight:** only one AI job runs at a time; concurrent submits get `409`.
- **Path safety:** `resolveSafeProjectPath` blocks `..` traversal; `openAiRelay` additionally enforces `allowedPaths`.
- **Prompt content leaves your machine** when you use a cloud agent or API. The selected text and surrounding context go to that provider.
- **Escaped UI:** annotation text is rendered via `textContent` inside a Shadow DOM.

## Known limitations

- Best on Markdown/MDX prose. Text assembled inside `.astro` components or fetched data is matched on a best-effort basis.
- There is no cancel button for an in-flight job yet; the command relay has a `timeoutMs`.
- Review state (which edits are still highlighted) is stored in the browser's `sessionStorage` per route.

## AI agent skill

Ships a setup skill at [`.agents/skills/dev-annotate-setup/SKILL.md`](.agents/skills/dev-annotate-setup/SKILL.md) so your coding agent can wire this up for you.

## License FAQ

**Why AGPL-3.0-only?** It's a dev-time tool; the copyleft applies to modifications of this package that you distribute or offer as a network service. Using it in your site's `devDependencies` doesn't make your site AGPL, because nothing from it ships in your build output (this is not legal advice). If the license blocks your use case, open an issue and tell me why.

[AGPL-3.0-only](LICENSE). See [CONTRIBUTING.md](CONTRIBUTING.md) to get started.
