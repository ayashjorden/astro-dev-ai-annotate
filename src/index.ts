import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import type { AstroIntegration } from "astro";
import { mockRelay } from "./relays.js";
import { createDevAnnotateMiddleware } from "./server.js";
import type { AstroDevAiAnnotateOptions } from "./types.js";

export type {
  AnnotationBatch,
  AnnotationItem,
  AstroDevAiAnnotateOptions,
  AstroDevAiAnnotateTheme,
  RelayAdapter,
  RelayProgressEvent,
  RelayResult,
  RelayStage,
} from "./types.js";
export {
  buildCommandInvocation,
  commandRelay,
  defaultFormatPrompt,
  mockRelay,
  openAiRelay,
  webhookRelay,
  type CommandPreset,
  type CommandRelayOptions,
  type MockRelayOptions,
  type OpenAiRelayOptions,
  type WebhookRelayOptions,
} from "./relays.js";

export default function astroDevAiAnnotate(
  options: AstroDevAiAnnotateOptions = {}
): AstroIntegration {
  const endpointPrefix = options.endpointPrefix ?? "/__astro_ai_annotate";
  const relay = options.relay ?? mockRelay();
  const csrfToken = crypto.randomBytes(24).toString("hex");
  let projectRoot = process.cwd();

  return {
    name: "astro-dev-ai-annotate",
    hooks: {
      "astro:config:setup"({
        command,
        config,
        addDevToolbarApp,
        injectScript,
      }) {
        // Zero production footprint: complete no-op outside `astro dev`
        if (command !== "dev") return;

        projectRoot = fileURLToPath(config.root);

        const inlineConfig = JSON.stringify({
          endpointPrefix,
          csrfToken,
          theme: options.theme,
        }).replace(/</g, "\\u003c");

        injectScript(
          "head-inline",
          `window.__ASTRO_DEV_AI_ANNOTATE__ = ${inlineConfig};`
        );

        addDevToolbarApp({
          id: "astro-dev-ai-annotate",
          name: "AI Annotate",
          icon: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round"><path d="M14 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8"/><path d="M8 10h4"/><path d="M8 14h6"/><path d="M18 2l.7 2.1L21 4.8l-2.3.7L18 7.6l-.7-2.1L15 4.8l2.3-.7L18 2z" fill="currentColor" stroke="none"/><path d="M13.5 6.5l.45 1.35 1.35.45-1.35.45-.45 1.35-.45-1.35-1.35-.45 1.35-.45.45-1.35z" fill="currentColor" stroke="none"/></svg>`,
          entrypoint: new URL("./toolbar-app.js", import.meta.url),
        });
      },
      "astro:server:setup"({ server }) {
        server.middlewares.use(
          createDevAnnotateMiddleware({
            projectRoot,
            relay,
            csrfToken,
            endpointPrefix,
          })
        );
      },
    },
  };
}
