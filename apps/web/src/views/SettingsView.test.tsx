import { DISPLAY_KEY, displayStore, saveDisplayPreferences } from "../lib/local-display";
import { ANIMATION_DEFAULTS, ANIMATION_KEY, animationStore } from "../lib/animation-preferences";
import { offlineStore } from "../lib/offline-history";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { ApiRequestError, endpoints } from "../lib/api";
import * as pwa from "../lib/pwa";
import { appStore } from "../lib/app-state";
import { SettingsView } from "./SettingsView";
import { makeAgent, makeConnection, makeModel, makeSettings } from "../../test/fixtures";

vi.mock("virtual:pwa-register", () => ({ registerSW: vi.fn() }));

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

describe("SettingsView", () => {
  it("saves animation speeds locally while offline, independently of business settings", () => {
    offlineStore.set({ offline: true });
    const write = vi.spyOn(endpoints, "updateSettings");
    render(<SettingsView section="animations" />);
    expect(screen.getAllByRole("slider")).toHaveLength(10);
    fireEvent.change(screen.getByRole("slider", { name: "侧栏" }), { target: { value: ".25" } });
    expect(animationStore.get().values.sidebar).toBe(.25);
    expect(screen.getByText("0.25× · 560 ms")).toBeInTheDocument();
    expect(animationStore.get().values.modal).toBe(1);
    expect(JSON.parse(localStorage.getItem(ANIMATION_KEY)!)).toMatchObject({ sidebar: .25 });
    fireEvent.click(screen.getByRole("button", { name: "恢复默认" }));
    expect(animationStore.get().values).toEqual(ANIMATION_DEFAULTS);
    expect(write).not.toHaveBeenCalled();
  });
  it("keeps general settings separate from appearance and interaction", () => {
    appStore.set({ settings: makeSettings(), agents: [makeAgent()], models: [] });
    render(<SettingsView section="general" />);
    expect(screen.queryByLabelText("主题")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("默认折叠侧边栏")).not.toBeInTheDocument();
    expect(screen.queryByRole("slider", { name: "字号" })).not.toBeInTheDocument();
    expect(screen.queryByRole("switch", { name: "开启会话通知" })).not.toBeInTheDocument();
    expect(screen.getAllByRole("tab").slice(0, 5).map(tab => tab.textContent)).toEqual(["通用", "外观", "动画", "交互", "安全"]);
    expect(screen.queryByLabelText("默认推理档位")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("默认模型")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("默认上下文策略")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("默认系统提示")).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "编辑此 Agent" })).toHaveAttribute("href", "/agents/agent-1");
    expect(screen.getByRole("button", { name: "刷新页面" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "安装PWA" })).toBeInTheDocument();
  });

  it("requires an explicit click to apply a prepared application update", async () => {
    const snapshot = { ...pwa.getPwaState(), supported: true, updateAvailable: true, updateStatus: "ready" as const };
    vi.spyOn(pwa, "getPwaState").mockReturnValue(snapshot);
    const apply = vi.spyOn(pwa, "applyUpdate").mockResolvedValue();
    appStore.set({ settings: makeSettings(), agents: [makeAgent()], models: [] });
    render(<SettingsView section="general" />);
    expect(within(screen.getByLabelText("应用更新")).getByRole("status")).toHaveTextContent("新版本已准备好");
    expect(apply).not.toHaveBeenCalled();
    await userEvent.setup().click(screen.getByRole("button", { name: "更新并刷新" }));
    expect(apply).toHaveBeenCalledOnce();
  });

  it("shows both image generation paths in their own settings section", async () => {
    const model = makeModel({
      displayName: "GPT Image 2",
      modelKey: "gpt-image-2",
      capabilities: { ...makeModel().capabilities, imageOutput: true },
      imageProtocol: "openai-images"
    });
    appStore.set({
      connections: [makeConnection({ providerId: "openai" })],
      models: [model]
    });

    vi.spyOn(endpoints, "serviceSettings").mockResolvedValue({ searchEngines: [], imageModels: [{ modelId: model.id, id: "openai/gpt-image-2", name: model.displayName, connectionName: "OpenAI", enabled: true, available: true, protocol: "openai-images" }] });
    render(<SettingsView section="image-generation" />);

    expect(await screen.findByRole("heading", { name: "图片工具模型" })).toBeInTheDocument();
    expect(screen.getByRole("switch", { name: /GPT Image 2/ })).toBeChecked();
    expect(screen.getByText("openai/gpt-image-2")).toBeInTheDocument();
  });

  it.each([false, true])("saves every display control locally (offline: %s)", async (offline) => {
    const user = userEvent.setup();
    const write = vi.spyOn(endpoints, "updateSettings");
    offlineStore.set({ offline });
    appStore.set({ settings: makeSettings(), agents: [makeAgent()], models: [] });
    const { rerender } = render(<SettingsView section="appearance" />);
    await user.selectOptions(screen.getByLabelText("主题"), "light");
    await user.click(screen.getByRole("button", { name: "蓝色" }));
    await user.click(screen.getByLabelText("深色模式使用纯黑背景"));
    fireEvent.change(screen.getByRole("slider", { name: "字号" }), { target: { value: "20" } });
    expect(screen.queryByRole("checkbox", { name: /生成时振动/ })).not.toBeInTheDocument();
    rerender(<SettingsView section="interaction" />);
    expect(screen.queryByLabelText("主题")).not.toBeInTheDocument();
    expect(screen.queryByRole("slider", { name: "字号" })).not.toBeInTheDocument();
    expect(screen.getByRole("switch", { name: "开启会话通知" })).toBeInTheDocument();
    await user.click(screen.getByLabelText("默认折叠侧边栏"));
    await user.click(screen.getByRole("checkbox", { name: /生成时振动/ }));
    await user.selectOptions(screen.getByLabelText("推理块折叠策略"), "never-auto-collapse");
    expect(JSON.parse(localStorage.getItem(DISPLAY_KEY)!)).toEqual({
      theme: "light", accentColor: "#018EEE", amoled: true, sidebarCollapsed: true,
      generationHaptics: false, reasoningCollapsePolicy: "never-auto-collapse"
    });
    expect(JSON.parse(localStorage.getItem("llm-chat.typography.v1")!)).toMatchObject({ chatFontSize: 20 });
    expect(write).not.toHaveBeenCalled();
    rerender(<SettingsView section="general" />);
    expect(screen.getByLabelText("默认 Agent")).toBeEnabled();
  });

  it.each(["appearance", "interaction"])("retries failed local preferences in %s without a server request", async (section) => {
    const user = userEvent.setup();
    appStore.set({ settings: makeSettings(), agents: [makeAgent()], models: [] });
    render(<SettingsView section={section} />);
    const write = vi.spyOn(endpoints, "updateSettings");
    vi.spyOn(localStorage, "setItem").mockImplementationOnce(() => { throw new Error("full"); });
    if (section === "appearance") await user.selectOptions(screen.getByLabelText("主题"), "light");
    else await user.selectOptions(screen.getByLabelText("推理块折叠策略"), "never-auto-collapse");
    const alert = screen.getByText("未能保存显示设置，刷新后可能丢失。");
    expect(alert).toHaveAttribute("role", "alert");
    expect(screen.getByLabelText(section === "appearance" ? "主题" : "推理块折叠策略")).toHaveValue(section === "appearance" ? "light" : "never-auto-collapse");
    await user.click(within(alert).getByRole("button", { name: "重试" }));
    expect(alert).not.toBeInTheDocument();
    expect(JSON.parse(localStorage.getItem(DISPLAY_KEY)!)).toMatchObject(section === "appearance" ? { theme: "light" } : { reasoningCollapsePolicy: "never-auto-collapse" });
    expect(write).not.toHaveBeenCalled();
  });

  it("still saves shared business settings without changing local appearance", async () => {
    const user = userEvent.setup();
    const original = makeSettings();
    appStore.set({ settings: original, agents: [makeAgent(), makeAgent({ id: "agent-2" })], models: [] });
    const write = vi.spyOn(endpoints, "updateSettings").mockResolvedValue({ ...original, defaultAgentId: "agent-2" });
    vi.spyOn(endpoints, "settings").mockResolvedValue({ ...original, defaultAgentId: "agent-2" });
    render(<SettingsView section="general" />);
    act(() => saveDisplayPreferences({ theme: "light" }));
    await user.selectOptions(screen.getByLabelText("默认 Agent"), "agent-2");
    await waitFor(() => expect(write).toHaveBeenCalledWith({ defaultAgentId: "agent-2" }));
    await waitFor(() => expect(appStore.get().settings?.defaultAgentId).toBe("agent-2"));
    expect(displayStore.get().values.theme).toBe("light");
  });

  it("validates password confirmation before allowing change", async () => {
    const user = userEvent.setup();
    render(<SettingsView section="security" />);
    await user.type(screen.getByLabelText("新密码"), "abcd1234");
    await user.type(screen.getByLabelText("确认新密码"), "abcd1235");
    expect(screen.getByRole("alert")).toHaveTextContent("两次输入的密码不一致");
    expect(screen.getByRole("button", { name: "修改密码" })).toBeDisabled();
  });

  it("changes the password through the API", async () => {
    const user = userEvent.setup();
    const fetchMock = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
      if (url === "/api/auth/password" && init?.method === "PUT") {
        return Promise.resolve(json({ ok: true, sessionsRevoked: 2 }));
      }
      return Promise.resolve(json({}, 200));
    });
    vi.stubGlobal("fetch", fetchMock);
    render(<SettingsView section="security" />);
    await user.type(screen.getByLabelText("新密码"), "abcd1234");
    await user.type(screen.getByLabelText("确认新密码"), "abcd1234");
    await user.click(screen.getByRole("button", { name: "修改密码" }));
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("已撤销 2 个旧会话"));
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/auth/password",
      expect.objectContaining({ method: "PUT", body: JSON.stringify({ password: "abcd1234" }) })
    );
  });

  it("adds, edits and deletes memories", async () => {
    const user = userEvent.setup();
    const memory = { id: 1, content: "主人喜欢咖啡", createdAt: 1, updatedAt: 2 };
    const list = vi.spyOn(endpoints, "memories").mockResolvedValue([memory]);
    const create = vi.spyOn(endpoints, "createMemory").mockResolvedValue({ ...memory, id: 2, content: "喜欢猫" });
    const update = vi.spyOn(endpoints, "updateMemory").mockResolvedValue({ ...memory, content: "主人喜欢茶" });
    const remove = vi.spyOn(endpoints, "deleteMemory").mockResolvedValue(undefined);
    render(<SettingsView section="memories" />);
    expect(await screen.findByText("主人喜欢咖啡")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "添加记忆" }));
    const dialog = await screen.findByRole("dialog");
    const save = within(dialog).getByRole("button", { name: "保存" });
    expect(save).toBeDisabled();
    await user.type(within(dialog).getByLabelText("内容"), "   ");
    expect(save).toBeDisabled();
    await user.type(within(dialog).getByLabelText("内容"), "喜欢猫  ");
    await user.click(save);
    await waitFor(() => expect(create).toHaveBeenCalledWith({ content: "喜欢猫" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    const loadsAfterCreate = list.mock.calls.length;
    expect(loadsAfterCreate).toBeGreaterThan(1);

    await user.click(screen.getByRole("button", { name: "编辑" }));
    const editor = await screen.findByRole("dialog");
    const field = within(editor).getByLabelText("内容");
    expect(field).toHaveValue("主人喜欢咖啡");
    await user.clear(field);
    await user.type(field, "主人喜欢茶");
    await user.click(within(editor).getByRole("button", { name: "保存" }));
    await waitFor(() => expect(update).toHaveBeenCalledWith(1, { content: "主人喜欢茶" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());

    await user.click(screen.getByRole("button", { name: "删除" }));
    const confirm = await screen.findByRole("dialog");
    await user.click(within(confirm).getByRole("button", { name: "删除" }));
    await waitFor(() => expect(remove).toHaveBeenCalledWith(1));
  });

  it("opens complete tool and environment details from compact summaries", async () => {
    const user = userEvent.setup();
    const description = "A long tool description with every detail preserved in the read-only dialog.";
    vi.spyOn(endpoints, "toolSettings").mockResolvedValue({
      enabled: { long_tool: true },
      workspaceShellEnabled: true,
      workspacePath: "/a/very/long/workspace/path",
      skillsPath: "/a/very/long/skills/path"
    });
    vi.spyOn(endpoints, "toolCatalog").mockResolvedValue([{
      name: "long_tool",
      label: "Long Tool",
      description,
      category: "workspace",
      requiresApproval: true,
      available: true,
      approvalMode: "always",
      sourceKind: "plugin",
      sourceId: "plugin-long",
      sourceName: "Long Plugin Source",
      revision: "1234567890abcdef",
      operationalState: "loaded",
      error: null
    }]);

    render(<SettingsView section="tools" />);
    const toolTrigger = await screen.findByRole("button", { name: "查看工具 Long Tool 的完整信息" });
    await user.click(toolTrigger);
    const toolDialog = screen.getByRole("dialog", { name: "工具详情 · Long Tool" });
    expect(within(toolDialog).getByText(description)).toBeInTheDocument();
    expect(within(toolDialog).getByText("long_tool")).toBeInTheDocument();
    expect(within(toolDialog).getByText("plugin-long")).toBeInTheDocument();
    await user.click(within(toolDialog).getByRole("button", { name: "关闭对话框" }));
    await waitFor(() => expect(toolTrigger).toHaveFocus());

    await user.click(screen.getByRole("button", { name: "查看完整工作区路径" }));
    const pathDialog = screen.getByRole("dialog", { name: "工作区路径" });
    expect(within(pathDialog).getByText("/a/very/long/workspace/path")).toBeInTheDocument();
  });

  it("opens complete Skill descriptions, dependencies and errors", async () => {
    const user = userEvent.setup();
    const description = "A long Skill description that is clamped in the list and complete in its detail dialog.";
    vi.spyOn(endpoints, "skills").mockResolvedValue([{
      id: "skill-detail",
      name: "Detail Skill",
      description,
      revision: "abcdef1234567890",
      sourcePath: "/tmp/detail-skill",
      state: "error",
      error: "The complete Skill error",
      requiredTools: ["workspace_shell", "background_start"],
      recommendedApprovals: {},
      bundled: false,
      installedAt: 1,
      updatedAt: 1
    }]);

    render(<SettingsView section="skills" />);
    const trigger = await screen.findByRole("button", { name: "查看 Skill Detail Skill 的完整信息" });
    await user.click(trigger);
    const dialog = screen.getByRole("dialog", { name: "Skill 详情 · Detail Skill" });
    expect(within(dialog).getByText(description)).toBeInTheDocument();
    expect(within(dialog).getByText("workspace_shell")).toBeInTheDocument();
    expect(within(dialog).getByText("background_start")).toBeInTheDocument();
    expect(within(dialog).getByText("The complete Skill error")).toBeInTheDocument();
  });

  it("groups Skill, Plugin and MCP actions outside their content columns", async () => {
    vi.spyOn(endpoints, "skills").mockResolvedValue([{
      id: "skill-1",
      name: "Long Skill",
      description: "A deliberately long description that must wrap without shrinking its actions.",
      revision: "1234567890abcdef",
      sourcePath: "/tmp/skill-1",
      state: "loaded",
      error: null,
      requiredTools: ["workspace_shell"],
      recommendedApprovals: {},
      bundled: false,
      installedAt: 1,
      updatedAt: 1
    }]);
    vi.spyOn(endpoints, "plugins").mockResolvedValue([{
      id: "plugin-1",
      manifest: {
        id: "plugin-1",
        name: "Long Plugin",
        version: "1.0.0",
        apiVersion: 1, containerResources: [],
        entry: "index.mjs",
        description: "Another long description used to exercise the shared management row.",
        secretFields: []
      },
      revision: "abcdef1234567890",
      sourcePath: "/tmp/plugin-1",
      state: "loaded",
      error: null,
      config: {},
      configuredSecretFields: [],
      installedAt: 1,
      updatedAt: 1
    }]);
    vi.spyOn(endpoints, "mcpServers").mockResolvedValue([{
      id: "mcp-1",
      name: "Long MCP",
      url: "https://example.com/mcp",
      headerNames: [],
      enabled: true,
      lastError: null,
      createdAt: 1,
      updatedAt: 1
    }]);

    for (const [section, name, actionCount] of [
      ["skills", "Long Skill", 1],
      ["plugins", "Long Plugin", 4],
      ["mcp", "Long MCP", 3]
    ] as const) {
      const view = render(<SettingsView section={section} />);
      const title = await screen.findByText(name);
      const row = title.closest(".list-row");
      expect(row?.querySelector(":scope > .list-row-content")).toContainElement(title);
      expect(row?.querySelectorAll(":scope > .list-row-actions .btn")).toHaveLength(actionCount);
      view.unmount();
    }
  });

  it("exposes connection and model creation from the embedded settings section", async () => {
    const user = userEvent.setup();
    appStore.set({ connections: [], models: [] });
    render(<SettingsView section="connections" />);

    const addConnection = screen.getByRole("button", { name: "新建连接" });
    expect(addConnection).toBeEnabled();
    expect(screen.queryByRole("button", { name: "手动添加模型" })).not.toBeInTheDocument();

    await user.click(addConnection);
    const dialog = screen.getByRole("dialog", { name: "新建连接" });
    expect(dialog).toBeInTheDocument();
    expect(dialog).toContainElement(document.activeElement as HTMLElement);
  });

  it("creates a connection and refreshes the embedded connection list", async () => {
    const user = userEvent.setup();
    const connection = makeConnection({
      name: "OpenAI",
      baseUrl: "https://api.openai.com/v1"
    });
    appStore.set({ connections: [], models: [], toasts: [] });
    const create = vi.spyOn(endpoints, "createConnection").mockResolvedValue(connection);
    vi.spyOn(endpoints, "connections").mockResolvedValue([connection]);
    vi.spyOn(endpoints, "models").mockResolvedValue([]);
    render(<SettingsView section="connections" />);

    await user.click(screen.getByRole("button", { name: "新建连接" }));
    await user.type(screen.getByLabelText("名称"), "OpenAI");
    await user.type(screen.getByLabelText("Base URL"), "https://api.openai.com/v1");
    await user.type(screen.getByLabelText("API Key"), "secret-key");
    await user.click(screen.getByRole("button", { name: "保存" }));

    await waitFor(() => expect(create).toHaveBeenCalledWith({
      name: "OpenAI",
      providerId: "custom",
      baseUrl: "https://api.openai.com/v1",
      apiKey: "secret-key",
      secretHeaders: {}
    }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "新建连接" })).not.toBeInTheDocument());
    expect(screen.getByText("OpenAI", { selector: "strong" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "手动添加模型" })).toBeEnabled();
  });

  it("discovers models automatically for a preset provider after saving", async () => {
    const user = userEvent.setup();
    const connection = makeConnection({
      name: "OpenAI",
      providerId: "openai",
      baseUrl: "https://api.openai.com/v1"
    });
    const create = vi.spyOn(endpoints, "createConnection").mockResolvedValue(connection);
    const discover = vi.spyOn(endpoints, "discoverModels").mockResolvedValue({
      discovered: 2, created: [], updated: [], skipped: 0, unmatched: 0, warnings: []
    });
    vi.spyOn(endpoints, "connections").mockResolvedValue([connection]);
    vi.spyOn(endpoints, "models").mockResolvedValue([]);
    appStore.set({ connections: [], models: [], toasts: [] });
    render(<SettingsView section="connections" />);

    await user.click(screen.getByRole("button", { name: "新建连接" }));
    await user.selectOptions(screen.getByLabelText("Provider"), "openai");
    await user.type(screen.getByLabelText("API Key"), "secret-key");
    await user.click(screen.getByRole("button", { name: "保存" }));

    await waitFor(() => expect(create).toHaveBeenCalledWith(expect.objectContaining({
      name: "OpenAI",
      providerId: "openai",
      baseUrl: "https://api.openai.com/v1",
      apiKey: "secret-key"
    })));
    await waitFor(() => expect(discover).toHaveBeenCalledWith(connection.id));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "新建连接" })).not.toBeInTheDocument());
  });

  it("keeps the connection editor open when creation fails", async () => {
    const user = userEvent.setup();
    appStore.set({ connections: [], models: [] });
    vi.spyOn(endpoints, "createConnection").mockRejectedValue(new Error("连接名称已存在"));
    render(<SettingsView section="connections" />);

    await user.click(screen.getByRole("button", { name: "新建连接" }));
    await user.type(screen.getByLabelText("名称"), "重复连接");
    await user.type(screen.getByLabelText("Base URL"), "https://example.com/v1");
    await user.click(screen.getByRole("button", { name: "保存" }));

    expect(await screen.findByRole("alert")).toHaveTextContent("连接名称已存在");
    expect(screen.getByRole("dialog", { name: "新建连接" })).toBeInTheDocument();
  });

  it("validates MCP URL client-side, submits Unicode names, and surfaces backend validation details", async () => {
    const user = userEvent.setup();
    vi.spyOn(endpoints, "mcpServers").mockResolvedValue([]);
    const create = vi.spyOn(endpoints, "createMcpServer")
      .mockRejectedValueOnce(new ApiRequestError(
        400,
        "validation_error",
        "请求参数无效",
        { errors: [], properties: { name: { errors: ["名称只能包含英文字母和数字"] } } },
        { key: "error.validation" }
      ))
      .mockResolvedValueOnce({
        id: "mcp-obsidian",
        name: "Obsidian仓库(Readonly)",
        url: "http://127.0.0.1:18530/api/mcp",
        headerNames: [],
        enabled: true,
        lastError: null,
        createdAt: 1,
        updatedAt: 1
      });

    render(<SettingsView section="mcp" />);
    await user.click(await screen.findByRole("button", { name: "添加服务" }));
    const dialog = screen.getByRole("dialog", { name: "添加 MCP 服务" });
    const nameInput = within(dialog).getByLabelText("名称");
    const urlInput = within(dialog).getByLabelText("URL");

    await user.type(nameInput, "Obsidian仓库(Readonly)");
    await user.type(urlInput, "not-a-url");
    await user.click(within(dialog).getByRole("button", { name: "保存" }));

    expect(create).not.toHaveBeenCalled();
    expect(within(dialog).getByRole("alert")).toHaveTextContent("请输入有效的 http:// 或 https:// 地址");
    expect(urlInput).toHaveAttribute("aria-invalid", "true");

    await user.clear(urlInput);
    await user.type(urlInput, "http://127.0.0.1:18530/api/mcp");
    await user.click(within(dialog).getByRole("button", { name: "保存" }));

    expect(await within(dialog).findByRole("alert")).toHaveTextContent("请求参数无效：名称只能包含英文字母和数字");
    expect(nameInput).toHaveAttribute("aria-invalid", "true");

    await user.click(within(dialog).getByRole("button", { name: "保存" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "添加 MCP 服务" })).not.toBeInTheDocument());
    expect(create).toHaveBeenLastCalledWith({
      name: "Obsidian仓库(Readonly)",
      url: "http://127.0.0.1:18530/api/mcp",
      enabled: true,
      acpPassthrough: false,
      headers: {}
    });
  });
});
