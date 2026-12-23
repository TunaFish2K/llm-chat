import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { agentRoleplayConfigSchema, type AcpProfileDto, type AgentDto } from "@llm-chat/contracts";
import { endpoints } from "../lib/api";
import { appStore } from "../lib/app-state";
import { AgentEditorView } from "./AgentEditorView";
import { ChatView } from "./ChatView";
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
      {
        id: "model",
        category: "model",
        name: "Model",
        currentValue: "gemini-3-pro",
        options: [
          { value: "gemini-3-pro", name: "Gemini 3 Pro" },
          { value: "claude-sonnet-4-5", name: "Claude Sonnet 4.5" }
        ]
      },
      {
        id: "thought_level",
        category: "thought_level",
        name: "Thinking",
        currentValue: "high",
        options: [
          { value: "low", name: "Low" },
          { value: "high", name: "High" }
        ]
      },
      {
        id: "mode",
        category: "mode",
        name: "Mode",
        currentValue: "default",
        options: [
          { value: "default", name: "Default" },
          { value: "auto", name: "Auto" }
        ]
      }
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

describe("ACP Web UI boundaries and design alignment", () => {
  it("renders the 5 clean ACP tabs with avatar upload and shared AcpModelPicker field trigger", async () => {
    const user = userEvent.setup();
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

    // 2A: Avatar upload is available inside basic tab
    expect(screen.getByRole("button", { name: "上传 PNG 头像" })).toBeInTheDocument();

    // Switch to ACP backend tab -> uses shared .model-field-trigger showing the real default model
    await user.click(screen.getByRole("tab", { name: "ACP 后端" }));
    const modelFieldTrigger = screen.getByRole("button", { name: "默认 ACP 模型" });
    expect(modelFieldTrigger).toHaveClass("model-field-trigger");
    expect(modelFieldTrigger.querySelector(".model-brand-icon")).not.toBeNull();
    expect(modelFieldTrigger.querySelector(".model-field-value > span")).toHaveTextContent("Gemini 3 Pro");
    expect(modelFieldTrigger.querySelector(".model-field-value > small")).toHaveTextContent("gemini-3-pro");
    expect(modelFieldTrigger.querySelector(".model-option-tag")).toHaveTextContent("默认");
    expect(modelFieldTrigger.querySelector(".model-option-tag")).toHaveAttribute("title", "跟随 ACP 默认");
  });

  it("keeps welcome clean and displays the real active and default model names inside AcpModelPicker", async () => {
    const user = userEvent.setup();
    const llmAgent = makeAgent({ id: "agent-llm", name: "标准助手" });
    const acpAgent = makeAcpAgentSummary();
    appStore.set({
      settings: makeSettings({ defaultAgentId: acpAgent.id, lastAgentId: acpAgent.id, lastWorkspacePath: null }),
      agents: [llmAgent, acpAgent],
      acpProfiles: [mockProfile],
      connections: [],
      models: [makeModel()],
      conversations: []
    });

    const { container } = render(<ChatView conversationId={null} />);

    // Welcome screen stays minimalist without model pill or prompt starters
    expect(container.querySelector(".welcome-model-pill")).toBeNull();
    expect(container.querySelector(".welcome-starters")).toBeNull();

    // Composer left toolbar keeps exact 4 icon buttons and ZERO native <select> dropdowns
    const toolScroll = container.querySelector(".composer-tool-scroll");
    expect(toolScroll).not.toBeNull();
    expect(toolScroll?.querySelectorAll("select").length).toBe(0);
    expect(toolScroll?.querySelectorAll(":scope > button").length).toBe(4);

    // Slot 2: shared .model-trigger opens .model-picker-popover with real current/default model names
    const modelBtn = screen.getByRole("button", { name: "选择模型" });
    expect(modelBtn).toHaveClass("model-trigger");
    expect(modelBtn.querySelector(".model-brand-icon")).not.toBeNull();
    await user.click(modelBtn);
    const picker = await screen.findByRole("dialog", { name: "选择模型" });
    expect(picker.querySelector(".model-picker-current")).toHaveTextContent("当前：Gemini 3 Pro");
    const defaultOption = picker.querySelector(".picker-list > .model-option");
    expect(defaultOption?.querySelector("strong")).toHaveTextContent("Gemini 3 Pro");
    expect(defaultOption?.querySelector("small")).toHaveTextContent("gemini-3-pro");
    const defaultTrail = defaultOption?.querySelector(".model-option-trail");
    expect(defaultTrail?.children[0]).toHaveClass("tag", "model-option-tag");
    expect(defaultTrail?.children[0]).toHaveTextContent("默认");
    expect(defaultTrail?.children[0]).toHaveAttribute("title", "跟随 ACP 默认");
    expect(defaultTrail?.children[1]?.tagName.toLowerCase()).toBe("svg");
    expect(defaultOption).toHaveAttribute("aria-selected", "true");

    expect(await screen.findByRole("option", { name: /Claude Sonnet 4\.5/ })).toBeInTheDocument();
    await user.click(screen.getByRole("option", { name: /Claude Sonnet 4\.5/ }));
    await user.click(modelBtn);
    const updatedPicker = await screen.findByRole("dialog", { name: "选择模型" });
    expect(updatedPicker.querySelector(".model-picker-current")).toHaveTextContent("当前：Claude Sonnet 4.5");
    expect(updatedPicker.querySelector(".picker-list > .model-option")).toHaveAttribute("aria-selected", "false");
    expect(screen.getByRole("option", { name: /Claude Sonnet 4\.5/ })).toHaveAttribute("aria-selected", "true");
    await user.keyboard("{Escape}");

    // Slot 3: shared .reasoning-trigger opens .reasoning-popover with vertical segmented slider
    const reasoningBtn = screen.getByRole("button", { name: /推理档位/ });
    expect(reasoningBtn).toHaveClass("reasoning-trigger");
    expect(reasoningBtn).toHaveAttribute("data-active", "true");
    await user.click(reasoningBtn);
    expect(await screen.findByRole("slider")).toBeInTheDocument();

    // Slot 4 (1A): ACP mode lives inside Settings2 popover
    await user.click(screen.getByRole("button", { name: "低频设置" }));
    const modeItem = await screen.findByRole("button", { name: "默认执行模式" });
    await user.click(modeItem);
    expect(await screen.findByRole("option", { name: "Auto" })).toBeInTheDocument();
  });

  it("requires a workspace for new ACP chats and locks existing ACP conversations", () => {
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

    expect(screen.getByText(/请先选择工作目录再向 ACP Agent 发送消息/)).toBeInTheDocument();
    // Placeholder stays calm so the workspace notice is not duplicated verbatim
    expect(screen.getByRole("textbox", { name: "输入消息" })).toHaveAttribute("placeholder", "请输入");

    // Async settings bootstrap with lastWorkspacePath hydrates newWorkspace cleanly
    act(() => {
      appStore.set({
        settings: makeSettings({ defaultAgentId: acpAgent.id, lastAgentId: acpAgent.id, lastWorkspacePath: "/tmp/hydrated" })
      });
    });
    expect(screen.queryByText(/请先选择工作目录再向 ACP Agent 发送消息/)).not.toBeInTheDocument();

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
