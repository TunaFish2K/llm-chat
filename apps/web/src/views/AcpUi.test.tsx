import { render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { agentRoleplayConfigSchema, type AcpProfileDto, type AgentDto } from "@llm-chat/contracts";
import { endpoints } from "../lib/api";
import { appStore } from "../lib/app-state";
import { AgentEditorView } from "./AgentEditorView";
import { Composer } from "../components/chat/Composer";
import { makeAgent, makeConversation, makeModel, makeSettings } from "../../test/fixtures";

const mockProfile: AcpProfileDto = {
  id: "acp-prof-1",
  name: "Antigravity CLI",
  preset: "antigravity",
  command: "agy",
  args: ["acp", "--process-per-session"],
  envNames: [],
  enabled: true,
  detectedCapabilities: {
    protocolVersion: 1,
    agentName: "antigravity",
    agentVersion: "1.5.26",
    sshSession: false,
    mcpHttp: true,
    mcpSse: false,
    systemPromptMode: "antigravity-meta-append",
    additionalDirectories: true,
    loadSession: true,
    resumeSession: true,
    forkSession: true,
    imageInput: true,
    authMethods: [{ id: "terminal-login", name: "Terminal Login", type: "terminal", args: ["--login"] }],
    configOptions: [
      { id: "model", category: "model", name: "Model", currentValue: "gemini-3-pro", options: [{ value: "gemini-3-pro", name: "Gemini 3 Pro" }] },
      { id: "thought_level", category: "thought_level", name: "Thinking", currentValue: "high", options: [{ value: "low", name: "Low" }, { value: "high", name: "High" }] },
      { id: "mode", category: "mode", name: "Mode", currentValue: "default", options: [{ value: "default", name: "Default" }, { value: "auto", name: "Auto" }] }
    ],
    probedAt: 1
  },
  lastError: null,
  createdAt: 1,
  updatedAt: 1
};

function makeAcpAgentSummary() {
  const base = makeAgent({ id: "agent-acp", name: "ACP 编码助手", protected: false, modelId: null });
  return {
    ...base,
    execution: {
      ...base.execution,
      runtime: "acp" as const,
      modelId: null,
      acp: {
        profileId: mockProfile.id,
        defaultModelValue: null,
        defaultEffortValue: null,
        defaultModeValue: null,
        appendInstructions: "",
        includeMemories: false,
        exposeSkillDirectory: true
      }
    }
  };
}

describe("ACP Web UI boundaries", () => {
  it("renders only the 5 clean ACP tabs in AgentEditorView without roleplay or character card tabs", async () => {
    const acpSummary = makeAcpAgentSummary();
    const acpFull: AgentDto = {
      ...acpSummary,
      card: {
        spec: "chara_card_v2",
        spec_version: "2.0",
        data: {
          name: acpSummary.name, description: "", personality: "", scenario: "",
          first_mes: "", mes_example: "", creator_notes: "", system_prompt: "",
          post_history_instructions: "", alternate_greetings: [], tags: [],
          creator: "", character_version: "", extensions: {}
        }
      },
      roleplay: agentRoleplayConfigSchema.parse({})
    };

    appStore.set({
      settings: makeSettings(),
      agents: [acpSummary],
      acpProfiles: [mockProfile],
      connections: [],
      models: []
    });

    vi.spyOn(endpoints, "agent").mockResolvedValue(acpFull);
    vi.spyOn(endpoints, "toolCatalog").mockResolvedValue([
      { name: "remember_memory", label: "记录记忆", description: "Save memory", category: "memory", requiresApproval: false, available: true, approvalMode: "dynamic", sourceKind: "builtin" }
    ]);
    vi.spyOn(endpoints, "skills").mockResolvedValue([]);
    vi.spyOn(endpoints, "mcpServers").mockResolvedValue([]);

    render(<AgentEditorView agentId={acpFull.id} />);

    await waitFor(() => {
      expect(screen.getByRole("tab", { name: "基本与指令" })).toBeInTheDocument();
    });
    expect(screen.getByRole("tab", { name: "ACP 后端" })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "平台工具" })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "平台 MCP" })).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "平台 Skill" })).toBeInTheDocument();

    expect(screen.queryByRole("tab", { name: "角色卡" })).not.toBeInTheDocument();
    expect(screen.queryByRole("tab", { name: "角色扮演" })).not.toBeInTheDocument();
    expect(screen.queryByRole("tab", { name: "执行设置" })).not.toBeInTheDocument();
  });

  it("requires a workspace for new ACP chats, shows ACP config pickers, and locks existing ACP conversations", () => {
    const llmAgent = makeAgent({ id: "agent-llm", name: "标准助手" });
    const acpAgent = makeAcpAgentSummary();
    appStore.set({
      settings: makeSettings({ defaultAgentId: acpAgent.id, lastAgentId: acpAgent.id, lastWorkspacePath: null }),
      agents: [llmAgent, acpAgent],
      acpProfiles: [mockProfile],
      connections: [],
      models: [makeModel()]
    });

    const { rerender } = render(
      <Composer
        conversation={null}
        onInspect={() => undefined}
        onBeforeSend={() => undefined}
        greetingIndex={0}
        onGreetingIndexChange={() => undefined}
        onPreviewAgentChange={() => undefined}
        compacting={false}
        canCompact={false}
        onCompact={() => undefined}
      />
    );

    // Requires workspace before sending
    expect(screen.getByText(/请先选择工作目录再向 ACP Agent 发送消息/)).toBeInTheDocument();
    // Shows ACP model/effort/mode config selects instead of HTTP ModelPicker
    expect(screen.getByLabelText("默认 ACP 模型")).toBeInTheDocument();
    expect(screen.getByLabelText("默认思考档位")).toBeInTheDocument();
    expect(screen.getByLabelText("默认执行模式")).toBeInTheDocument();

    // Existing ACP conversation locks AgentPicker
    const acpConv = makeConversation({
      id: "conv-acp",
      agentId: acpAgent.id,
      modelId: null,
      workspacePath: "/tmp/project",
      acpSessionBound: true
    });
    rerender(
      <Composer
        conversation={acpConv}
        onInspect={() => undefined}
        onBeforeSend={() => undefined}
        greetingIndex={0}
        onGreetingIndexChange={() => undefined}
        onPreviewAgentChange={() => undefined}
        compacting={false}
        canCompact={false}
        onCompact={() => undefined}
      />
    );

    expect(screen.getByRole("button", { name: "选择 Agent" })).toBeDisabled();
  });
});
