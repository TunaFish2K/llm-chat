import { createHash } from "node:crypto";
import type { AcpAgentConfig, AcpDetectedCapabilities, AcpSystemPromptDeliveryMode, SkillDto } from "@llm-chat/contracts";
import type { Store } from "./database";
import { toolSystemPrompt } from "./tools";

export interface CompiledAcpPrompt {
  delivery: AcpSystemPromptDeliveryMode | "none";
  text: string | null;
  hash: string;
}

/**
 * Compile zero-noise appended instructions for an ACP session:
 * - Never injects roleplay/character-card boilerplate or negative instructions.
 * - Includes only:
 *   1) explicit user-authored `appendInstructions` (if non-empty)
 *   2) `<memories>` snapshot (only when `includeMemories` is enabled and memories exist)
 *   3) compact skill index ONLY when the agent cannot discover staged skills via `additionalDirectories`
 *      and at least one managed skill is enabled for `use_skill`.
 * - If nothing is present, returns `{ delivery: "none", text: null }` so `systemPrompt` is omitted entirely.
 */
export function compileAcpPrompt(options: {
  store: Store;
  acpConfig: AcpAgentConfig;
  capabilities: Pick<AcpDetectedCapabilities, "systemPromptMode" | "additionalDirectories"> | null | undefined;
  bridgeSkills: SkillDto[];
  stagedSkillRoot: string | null;
}): CompiledAcpPrompt {
  const sections: string[] = [];
  const custom = options.acpConfig.appendInstructions.trim();
  if (custom) sections.push(custom);

  if (options.acpConfig.includeMemories) {
    const memories = toolSystemPrompt(options.store).trim();
    if (memories) sections.push(memories);
  }

  const canDiscoverNatively = Boolean(options.capabilities?.additionalDirectories) && Boolean(options.stagedSkillRoot);
  if (!canDiscoverNatively && options.bridgeSkills.length > 0) {
    const lines = options.bridgeSkills.map((skill) => `- ${skill.id}: ${skill.description}`);
    sections.push(`<platform_skills>\nUse the MCP tool \`use_skill\` with \`id\` to load full instructions when relevant:\n${lines.join("\n")}\n</platform_skills>`);
  }

  if (!sections.length) {
    return { delivery: "none", text: null, hash: "" };
  }

  const text = sections.join("\n\n");
  const delivery = options.capabilities?.systemPromptMode ?? "first-turn-fallback";
  const hash = createHash("sha256").update(`${delivery}\u0000${text}`).digest("hex").slice(0, 24);
  return { delivery, text, hash };
}
