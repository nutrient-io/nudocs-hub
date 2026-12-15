import { fileURLToPath } from "node:url";
import type { SkillCatalog } from "@modelcontextprotocol/server/ext/skills";
import { loadSkills } from "@modelcontextprotocol/server/ext/skills/node";

/** Module-relative in both the checkout and the packaged /app/apps/hub/src runtime. */
export const MCP_SKILLS_ROOT = fileURLToPath(new URL("../../../skills/", import.meta.url));
export const MCP_SKILL_URI = "skill://artifact-hub/SKILL.md";
export const MCP_SKILL_RESOURCE_URIS = [
  MCP_SKILL_URI,
  "skill://artifact-hub/references/cli.md",
  "skill://artifact-hub/references/mcp.md",
] as const;

/** Strict SDK parsing still permits an empty tree; the release must contain this exact catalog. */
export async function loadMcpSkills(root = MCP_SKILLS_ROOT): Promise<SkillCatalog> {
  const catalog = await loadSkills(root, { strict: true });
  const [skill] = catalog.entries;
  if (
    catalog.entries.length !== 1 ||
    skill?.uri !== MCP_SKILL_URI ||
    !Array.isArray(skill.resources) ||
    skill.resources.length !== MCP_SKILL_RESOURCE_URIS.length ||
    skill.resources.some(
      (resource) => !(MCP_SKILL_RESOURCE_URIS as readonly string[]).includes(resource.uri),
    ) ||
    new Set(skill.resources.map((resource) => resource.uri)).size !== MCP_SKILL_RESOURCE_URIS.length
  ) {
    throw new Error("MCP skills must contain exactly artifact-hub/SKILL.md and references/{cli,mcp}.md");
  }
  return catalog;
}

let defaultSkills: Promise<SkillCatalog> | undefined;

/** Lazy only for synchronous createApp test helpers; production injects a startup-validated catalog. */
export function defaultMcpSkills(): Promise<SkillCatalog> {
  defaultSkills ??= loadMcpSkills();
  return defaultSkills;
}
