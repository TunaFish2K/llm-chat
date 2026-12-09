import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AcpAgentConfig, SkillDto, ToolPolicy } from "@llm-chat/contracts";
import {
  ACP_OVERLAPPING_TOOL_NAMES,
  filterSkillsForAcp,
  filterToolsForAcp,
  partitionMcpServersForAcp,
  type AcpMcpServerWithHeaders
} from "./acp-boundary";
import { buildAcpSpawnEnv, isSshSessionEnv } from "./acp-client-manager";
import { compileAcpPrompt } from "./acp-prompt-compiler";
import { Store } from "./database";
import type { ServerTool } from "./tools";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function fakeTool(name: string, category: ServerTool["category"] = "local"): ServerTool {
  return {
    definition: { name, description: name, inputSchema: { type: "object", properties: {} } },
    label: name,
    category,
    available: true,
    requiresApproval: () => false,
    execute: async () => "ok"
  };
}

function fakeSkill(patch: Partial<SkillDto> & { id: string }): SkillDto {
  return {
    name: patch.id,
    description: `${patch.id} description`,
    revision: "rev-1",
    state: "loaded",
    sourceKind: "manual",
    sourcePath: "/tmp/skill",
    error: null,
    requiredTools: [],
    recommendedApprovals: {},
    bundled: patch.sourceKind === "bundled",
    installedAt: 1,
    updatedAt: 1,
    ...patch
  };
}

const defaultPolicy: ToolPolicy = {
  defaultEnabled: true,
  overrides: {},
  directOverrides: {},
  approvalOverrides: {}
};

describe("ACP boundary and zero-noise prompt rules", () => {
  it("excludes all 2A overlapping local tools and search_tools while keeping non-overlapping platform tools", () => {
    const allTools = [
      ...[...ACP_OVERLAPPING_TOOL_NAMES].map((name) => fakeTool(name)),
      fakeTool("search_tools"),
      fakeTool("search_web", "web"),
      fakeTool("browser_fetch", "web"),
      fakeTool("image_generate", "local"),
      fakeTool("remember_memory", "memory"),
      fakeTool("use_skill", "skill"),
      fakeTool("app_conversations", "app"),
      fakeTool("mcp__alpha__ping", "mcp"),
      fakeTool("mcp__beta__query", "mcp")
    ];

    const filtered = filterToolsForAcp(allTools, defaultPolicy, new Set(["alpha"]));
    const names = filtered.map((tool) => tool.definition.name);

    for (const overlapping of ACP_OVERLAPPING_TOOL_NAMES) {
      expect(names).not.toContain(overlapping);
    }
    expect(names).not.toContain("search_tools");
    // 3B passthrough deduplication removes alpha's tools from bridge
    expect(names).not.toContain("mcp__alpha__ping");
    // browser_fetch remains disabled by default unless explicitly enabled
    expect(names).not.toContain("browser_fetch");
    // Non-overlapping platform tools + proxied MCP tools remain bridged
    expect(names).toEqual(expect.arrayContaining([
      "search_web",
      "image_generate",
      "remember_memory",
      "use_skill",
      "app_conversations",
      "mcp__beta__query"
    ]));
  });

  it("partitions MCP servers according to 3B dual-mode policy (HTTP passthrough vs SSE proxy fallback)", () => {
    const servers: AcpMcpServerWithHeaders[] = [
      {
        id: "1", name: "http_direct", url: "https://a.example/mcp", enabled: true,
        headerNames: ["Authorization"], headers: { Authorization: "Bearer a" },
        acpPassthrough: true, detectedTransport: "http", lastError: null, createdAt: 1, updatedAt: 1
      },
      {
        id: "2", name: "sse_forced_proxy", url: "https://b.example/sse", enabled: true,
        headerNames: [], headers: {},
        acpPassthrough: true, detectedTransport: "sse", lastError: null, createdAt: 1, updatedAt: 1
      },
      {
        id: "3", name: "http_proxied", url: "https://c.example/mcp", enabled: true,
        headerNames: [], headers: {},
        acpPassthrough: false, detectedTransport: "http", lastError: null, createdAt: 1, updatedAt: 1
      },
      {
        id: "4", name: "disabled_srv", url: "https://d.example/mcp", enabled: false,
        headerNames: [], headers: {},
        acpPassthrough: true, detectedTransport: "http", lastError: null, createdAt: 1, updatedAt: 1
      }
    ];

    const withHttp = partitionMcpServersForAcp(servers, { mcpHttp: true }, true);
    expect(withHttp.passthroughHttpServers.map((s) => s.name)).toEqual(["http_direct"]);
    expect([...withHttp.proxiedServerNames].sort()).toEqual(["http_proxied", "sse_forced_proxy"]);
    expect(withHttp.warnings.length).toBe(1);

    const withoutHttp = partitionMcpServersForAcp(servers, { mcpHttp: true }, false);
    expect(withoutHttp.passthroughHttpServers).toEqual([]);
    expect([...withoutHttp.proxiedServerNames].sort()).toEqual(["http_direct", "http_proxied", "sse_forced_proxy"]);
  });

  it("filters skills by excluding command-execution-guide and not duplicating ~/.agents/skills", () => {
    const skills = [
      fakeSkill({ id: "command-execution-guide", sourceKind: "bundled" }),
      fakeSkill({ id: "custom-managed", sourceKind: "manual" }),
      fakeSkill({ id: "agents.native-one", sourceKind: "agents" })
    ];
    const result = filterSkillsForAcp(skills, skills.map((s) => s.id));
    expect(result.bridgeSkills.map((s) => s.id)).toEqual(["custom-managed", "agents.native-one"]);
    expect(result.stageableSkills.map((s) => s.id)).toEqual(["custom-managed"]);
  });

  it("enforces zero-noise prompt compilation (omits systemPrompt completely when empty)", () => {
    const dir = mkdtempSync(join(tmpdir(), "llm-chat-acp-prompt-"));
    dirs.push(dir);
    const store = new Store(join(dir, "test.sqlite"));
    try {
      const baseConfig: AcpAgentConfig = {
        profileId: "p1",
        defaultModelValue: null,
        defaultEffortValue: null,
        defaultModeValue: null,
        appendInstructions: "   ",
        includeMemories: false,
        exposeSkillDirectory: true
      };

      const empty = compileAcpPrompt({
        store,
        acpConfig: baseConfig,
        capabilities: { systemPromptMode: "antigravity-meta-append", additionalDirectories: true },
        bridgeSkills: [fakeSkill({ id: "custom-managed" })],
        stagedSkillRoot: "/tmp/staged"
      });
      expect(empty).toEqual({ delivery: "none", text: null, hash: "" });

      const withCustom = compileAcpPrompt({
        store,
        acpConfig: { ...baseConfig, appendInstructions: "Always answer in concise Chinese." },
        capabilities: { systemPromptMode: "standard-append", additionalDirectories: true },
        bridgeSkills: [],
        stagedSkillRoot: null
      });
      expect(withCustom.delivery).toBe("standard-append");
      expect(withCustom.text).toBe("Always answer in concise Chinese.");

      const fallbackSkills = compileAcpPrompt({
        store,
        acpConfig: baseConfig,
        capabilities: { systemPromptMode: "first-turn-fallback", additionalDirectories: false },
        bridgeSkills: [fakeSkill({ id: "custom-managed" })],
        stagedSkillRoot: null
      });
      expect(fallbackSkills.delivery).toBe("first-turn-fallback");
      expect(fallbackSkills.text).toContain("<platform_skills>");
      expect(fallbackSkills.text).toContain("custom-managed");
    } finally {
      store.close();
    }
  });

  it("sanitizes spawned ACP environment and detects SSH session context", () => {
    const prevSecret = process.env.OPENAI_API_KEY;
    const prevSsh = process.env.SSH_CONNECTION;
    try {
      process.env.OPENAI_API_KEY = "sk-must-not-leak";
      process.env.SSH_CONNECTION = "10.0.0.1 50000 10.0.0.2 22";
      const env = buildAcpSpawnEnv({ CUSTOM_ACP_FLAG: "1" });
      expect(env.OPENAI_API_KEY).toBeUndefined();
      expect(env.CUSTOM_ACP_FLAG).toBe("1");
      expect(env.SSH_CONNECTION).toBe("10.0.0.1 50000 10.0.0.2 22");
      expect(isSshSessionEnv(env)).toBe(true);
      expect(isSshSessionEnv({})).toBe(false);
    } finally {
      if (prevSecret === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = prevSecret;
      if (prevSsh === undefined) delete process.env.SSH_CONNECTION;
      else process.env.SSH_CONNECTION = prevSsh;
    }
  });
});
