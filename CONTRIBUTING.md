# Contributing to `astro-dev-ai-annotate`

Thanks for helping out!

## Local Setup

This repo uses [`mise`](https://mise.jdx.dev/), [`hk`](https://hk.jdx.dev/), and `pnpm`:

```sh
mise install
pnpm install
mise run lint
mise run test
mise run build
```

## Adding a `RelayAdapter`

Every backend implements `RelayAdapter` from `"astro-dev-ai-annotate"` (`src/types.ts`):

```ts
export interface RelayAdapter {
  name: string;
  run(
    batch: AnnotationBatch,
    emit: (event: RelayProgressEvent) => void
  ): Promise<RelayResult>;
}
```

There are two ways to add one:

1. **Custom or private adapter (no fork needed):** Implement `RelayAdapter` directly in your project's `astro.config.ts` (or communicate over `commandRelay` / `webhookRelay`) without touching this repo.
2. **Built-in adapter in this repo (fork + PR):** Fork `ayashjorden/astro-dev-ai-annotate`, add it to `src/relays.ts`, re-export it from `src/index.ts`, add Vitest coverage, and open a pull request against `main`.

## Pull Requests

1. Fork the repository, create a feature branch off `main`, and open a PR against `ayashjorden/astro-dev-ai-annotate`.
2. Keep `mise run lint`, `mise run test`, and `mise run build` green.
3. If you edit `.github/workflows/pkl/*.pkl`, regenerate `.github/workflows/*.yml` via `mise run gen`.
