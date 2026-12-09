import type { AcpDetectedCapabilities, McpServerDto, SkillDto, ToolPolicy } from "@llm-chat/contracts";
import type { ServerTool } from "./tools";
import { SEARCH_TOOLS_NAME } from "./tool-registry";

export const ACP_PLATFORM_MCP_SERVER_NAME = "llm-chat-platform";

/**
 * Tools owned natively by ACP agents (file I/O, search, shell, background tasks,
 * and trivial local utilities). Completely excluded from ACP agents per ADR-010 (2A).
 */
export const ACP_OVERLAPPING_TOOL_NAMES: ReadonlySet<string> = new Set([
  "workspace_list",
  "workspace_read_file",
  "workspace_write_file",
  "workspace_edit_file",
  "workspace_glob",
  "workspace_grep",
  "workspace_shell",
  "workspace_shell_readonly",
  "background_start",
  "background_list",
  "background_status",
  "background_read",
  "background_wait",
  "background_write",
  "background_stop",
  "eval_javascript",
  "get_time_info",
  "fetch_url"
]);

/** Bundled skills targeting llm-chat's own shell/background tools are excluded for ACP agents. */
export const ACP_EXCLUDED_BUNDLED_SKILLS: ReadonlySet<string> = new Set([
  "command-execution-guide"
]);

export function isAcpOverlappingTool(name: string): boolean {
  return ACP_OVERLAPPING_TOOL_NAMES.has(name) || name === SEARCH_TOOLS_NAME;
}

export function isAcpBridgeableSkill(skill: Pick<SkillDto, "id" | "sourceKind">): boolean {
  if (skill.sourceKind === "bundled" && ACP_EXCLUDED_BUNDLED_SKILLS.has(skill.id)) return false;
  return true;
}

export interface AcpMcpServerWithHeaders extends McpServerDto {
  headers: Record<string, string>;
}

export interface AcpMcpPartition {
  passthroughHttpServers: AcpMcpServerWithHeaders[];
  proxiedServerNames: Set<string>;
  warnings: string[];
}

/**
 * Partition enabled platform MCP servers according to 3B policy:
 * - Servers with `acpPassthrough=true` whose detected transport is Streamable HTTP
 *   (and when target ACP agent supports HTTP MCP and allows HTTP MCP transport)
 *   are passed directly in `session/new.mcpServers` and deduplicated out of the
 *   platform MCP bridge.
 * - All remaining enabled MCP servers (including legacy SSE) are proxied through
 *   the local platform MCP bridge.
 */
export function partitionMcpServersForAcp(
  servers: AcpMcpServerWithHeaders[],
  capabilities: Pick<AcpDetectedCapabilities, "mcpHttp"> | null | undefined,
  allowHttpPassthrough = true
): AcpMcpPartition {
  const passthroughHttpServers: AcpMcpServerWithHeaders[] = [];
  const proxiedServerNames = new Set<string>();
  const warnings: string[] = [];
  const agentSupportsHttp = Boolean(capabilities?.mcpHttp) && allowHttpPassthrough;

  for (const server of servers) {
    if (!server.enabled) continue;
    if (!server.acpPassthrough) {
      proxiedServerNames.add(server.name);
      continue;
    }
    if (!agentSupportsHttp) {
      proxiedServerNames.add(server.name);
      warnings.push(`MCP "${server.name}" 回退为平台代理模式（目标 ACP 连接未启用 HTTP MCP）`);
      continue;
    }
    if (server.detectedTransport === "sse") {
      proxiedServerNames.add(server.name);
      warnings.push(`MCP "${server.name}" 使用 Legacy SSE 传输，已自动回退为平台代理模式`);
      continue;
    }
    passthroughHttpServers.push(server);
  }
  return { passthroughHttpServers, proxiedServerNames, warnings };
}

/**
 * Filter platform tools for an ACP session:
 * - Removes all overlapping local tools (2A hard boundary)
 * - Removes `mcp__<server>__*` tools belonging to directly passed-through MCP servers (3B deduplication)
 * - Honors Agent `ToolPolicy` enablement (`overrides` / `defaultEnabled`)
 */
export function filterToolsForAcp(
  allTools: ServerTool[],
  policy: ToolPolicy,
  passthroughServerNames: ReadonlySet<string> = new Set()
): ServerTool[] {
  const passthroughPrefixes = [...passthroughServerNames].map((name) => `mcp__${name}__`);
  return allTools.filter((tool) => {
    const name = tool.definition.name;
    if (!tool.available) return false;
    if (isAcpOverlappingTool(name)) return false;
    if (tool.category === "mcp" && tool.sourceName && passthroughServerNames.has(tool.sourceName)) return false;
    if (passthroughPrefixes.some((prefix) => name.startsWith(prefix))) return false;
    const enabled = policy.overrides[name] ?? (name === "browser_fetch" ? false : policy.defaultEnabled);
    return Boolean(enabled);
  });
}

export interface AcpSkillPartition {
  /** All selected bridgeable skills available via `use_skill`. */
  bridgeSkills: SkillDto[];
  /** Non-`agents.*` managed skills to materialize into `additionalDirectories`. */
  stageableSkills: SkillDto[];
}

export function filterSkillsForAcp(skills: SkillDto[], enabledSkillIds: string[]): AcpSkillPartition {
  const enabled = new Set(enabledSkillIds);
  const bridgeSkills = skills.filter((skill) =>
    enabled.has(skill.id)
    && (skill.state === "loaded" || skill.state === "pending-reload")
    && isAcpBridgeableSkill(skill)
  );
  // Skills discovered from ~/.agents/skills (`agents.*`) are discovered natively by ACP agents.
  const stageableSkills = bridgeSkills.filter((skill) => skill.sourceKind !== "agents");
  return { bridgeSkills, stageableSkills };
}
