import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import * as pluginExports from "./index.js";

const SKILL_PATH = resolve(
  process.cwd(),
  ".agents/skills/dev-annotate-setup/SKILL.md"
);

describe("dev-annotate-setup AI skill", () => {
  const skill = readFileSync(SKILL_PATH, "utf8");

  it("has valid YAML frontmatter with name and description", () => {
    expect(skill).toMatch(/^---\n[\s\S]*?\n---\n/);
    expect(skill).toMatch(/^name:\s*dev-annotate-setup$/m);
    expect(skill).toMatch(/^description:\s*.{20,}$/m);
  });

  it("covers detection, relay selection, Astro config wiring, and verification", () => {
    expect(skill).toContain("## 1. Detect Astro Setup");
    expect(skill).toContain("## 2. Choose a `RelayAdapter`");
    expect(skill).toContain("## 3. Install & Wire Up");
    expect(skill).toContain("## 4. Verify");
  });

  it("references real exported APIs", () => {
    expect(pluginExports).toHaveProperty("default");
    expect(pluginExports).toHaveProperty("commandRelay");
    expect(pluginExports).toHaveProperty("webhookRelay");
    expect(pluginExports).toHaveProperty("mockRelay");
    expect(skill).toContain("commandRelay(");
    expect(skill).toContain("webhookRelay(");
    expect(skill).toContain("mockRelay(");
  });
});
