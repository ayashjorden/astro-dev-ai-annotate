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
  RelayAdapter,
  RelayProgressEvent,
  RelayResult,
  RelayStage,
} from "./types.js";
export {
  commandRelay,
  mockRelay,
  webhookRelay,
  type CommandRelayOptions,
  type MockRelayOptions,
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

        injectScript(
          "head-inline",
          `window.__ASTRO_DEV_AI_ANNOTATE__ = ${JSON.stringify({
            endpointPrefix,
            csrfToken,
          })};`
        );

        addDevToolbarApp({
          id: "astro-dev-ai-annotate",
          name: "AI Annotate",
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
