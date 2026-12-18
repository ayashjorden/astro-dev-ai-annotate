# Next Up for `astro-dev-ai-annotate`

- **Keep revert history across dev server restarts.** Job records live in memory in `src/server.ts`, so a restart (including one Astro triggers after a config change) disables revert for earlier edits. Store them in a gitignored file under the project, and keep refusing to revert lines that changed since.
- **Show what changed inside a paragraph.** Changes are tracked by line, so a one-word edit to a one-line paragraph shows the whole paragraph as the Original. Highlight the changed words on the card.
- **Keep the plugin's own UI out of the agent's context.** When the selected block is a direct child of `<body>`, the context sent to the agent can include the Annotate pill and Original card text.
