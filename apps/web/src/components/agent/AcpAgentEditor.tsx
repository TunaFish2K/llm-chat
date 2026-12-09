import { useEffect, useState } from "react";
import type {
  AcpAgentConfig,
  AcpConfigOptionDto,
  AgentDto,
  ApprovalPolicy,
  McpServerDto,
  SkillDto,
  ToolCatalogItemDto,
  ToolPolicy
} from "@llm-chat/contracts";
import { endpoints } from "../../lib/api";
import { appStore } from "../../lib/app-state";
import { skillDescription, skillName, toolError, toolLabel } from "../../lib/catalog-i18n";
import { t, useLocale } from "../../lib/i18n";
import { navigate, routes } from "../../lib/router";
import { useStore } from "../../lib/store";
import { EmptyState, Field, Switch } from "../../lib/ui";
import { ExpandableTextarea } from "../ExpandableTextarea";

type AcpTab = "basic" | "backend" | "tools" | "mcp" | "skills";

const ACP_EXCLUDED_BUNDLED_SKILLS = new Set(["command-execution-guide"]);

export function AcpAgentEditor({
  agent,
  mutate,
  catalog,
  skills
}: {
  agent: AgentDto;
  mutate: (fn: (draft: AgentDto) => void) => void;
  catalog: ToolCatalogItemDto[];
  skills: SkillDto[];
}) {
  useLocale();
  const [tab, setTab] = useState<AcpTab>("basic");
  const [mcpServers, setMcpServers] = useState<McpServerDto[]>([]);
  const acpProfiles = useStore(appStore, (state) => state.acpProfiles);

  useEffect(() => {
    let active = true;
    void endpoints.mcpServers().then((list) => {
      if (active) setMcpServers(list);
    }).catch(() => {});
    return () => { active = false; };
  }, []);

  const tabs: Array<[AcpTab, string]> = [
    ["basic", t("acp.tab_basic")],
    ["backend", t("acp.tab_backend")],
    ["tools", t("acp.tab_platform_tools")],
    ["mcp", t("acp.tab_platform_mcp")],
    ["skills", t("acp.tab_platform_skills")]
  ];

  const acpConfig: AcpAgentConfig = agent.execution.acp ?? {
    profileId: "",
    defaultModelValue: null,
    defaultEffortValue: null,
    defaultModeValue: null,
    appendInstructions: "",
    includeMemories: false,
    exposeSkillDirectory: true
  };

  const setAcp = (patch: Partial<AcpAgentConfig>) => {
    mutate((draft) => {
      const current = draft.execution.acp ?? acpConfig;
      draft.execution.acp = { ...current, ...patch };
    });
  };

  const selectedProfile = acpProfiles.find((item) => item.id === acpConfig.profileId);
  const configOptions = selectedProfile?.detectedCapabilities?.configOptions ?? [];

  return (
    <>
      <div className="tabs" role="tablist">
        {tabs.map(([key, label]) => (
          <button
            key={key}
            role="tab"
            aria-selected={tab === key}
            className={`tab${tab === key ? " active" : ""}`}
            onClick={() => setTab(key)}
          >
            {label}
          </button>
        ))}
      </div>
      <div className="panel-scroll">
        <div className="panel-inner">
          {tab === "basic" ? (
            <div className="card">
              <Field label={t("SettingsView.name")} htmlFor="acp-agent-name">
                <input
                  id="acp-agent-name"
                  className="input"
                  value={agent.card.data.name}
                  onChange={(event) => mutate((draft) => { draft.card.data.name = event.target.value; })}
                />
              </Field>
              <Field label={t("SettingsView.description")} htmlFor="acp-agent-desc">
                <input
                  id="acp-agent-desc"
                  className="input"
                  value={agent.card.data.description}
                  onChange={(event) => mutate((draft) => { draft.card.data.description = event.target.value; })}
                />
              </Field>
              <Field label={t("acp.append_instructions")} hint={t("acp.append_instructions_hint")}>
                <ExpandableTextarea
                  label={t("acp.append_instructions")}
                  value={acpConfig.appendInstructions}
                  onChange={(value) => setAcp({ appendInstructions: value })}
                />
              </Field>
              <Switch
                label={t("acp.include_memories")}
                checked={acpConfig.includeMemories}
                onChange={(checked) => setAcp({ includeMemories: checked })}
              />
            </div>
          ) : null}

          {tab === "backend" ? (
            <div className="card">
              <Field label={t("acp.profile")} htmlFor="acp-agent-profile">
                <select
                  id="acp-agent-profile"
                  className="select"
                  value={acpConfig.profileId}
                  onChange={(event) => setAcp({
                    profileId: event.target.value,
                    defaultModelValue: null,
                    defaultEffortValue: null,
                    defaultModeValue: null
                  })}
                >
                  <option value="">{t("acp.select_profile")}</option>
                  {acpProfiles.map((profile) => (
                    <option key={profile.id} value={profile.id}>
                      {profile.name}{!profile.enabled ? ` (${t("SettingsView.disabled")})` : ""}
                    </option>
                  ))}
                </select>
              </Field>

              <AcpOptionSelect
                id="acp-default-model"
                label={t("acp.default_model")}
                option={findConfigOption(configOptions, "model")}
                value={acpConfig.defaultModelValue ?? ""}
                onChange={(value) => setAcp({ defaultModelValue: value || null })}
              />
              <AcpOptionSelect
                id="acp-default-effort"
                label={t("acp.default_effort")}
                option={findConfigOption(configOptions, "thought_level")}
                value={acpConfig.defaultEffortValue ?? ""}
                onChange={(value) => setAcp({ defaultEffortValue: value || null })}
              />
              <AcpOptionSelect
                id="acp-default-mode"
                label={t("acp.default_mode")}
                option={findConfigOption(configOptions, "mode")}
                value={acpConfig.defaultModeValue ?? ""}
                onChange={(value) => setAcp({ defaultModeValue: value || null })}
              />

              <Switch
                label={t("acp.expose_skill_dir")}
                checked={acpConfig.exposeSkillDirectory}
                onChange={(checked) => setAcp({ exposeSkillDirectory: checked })}
              />

              <div style={{ marginTop: 12 }}>
                <button
                  type="button"
                  className="btn small"
                  onClick={() => navigate(routes.settings("connections"))}
                >
                  {t("acp.section_title")}
                </button>
              </div>
            </div>
          ) : null}

          {tab === "tools" ? (
            <AcpToolsTab agent={agent} mutate={mutate} catalog={catalog} />
          ) : null}

          {tab === "mcp" ? (
            <div className="card">
              <p className="hint">{t("acp.mcp_boundary_hint")}</p>
              {mcpServers.length === 0 ? (
                <EmptyState title={t("SettingsView.no_mcp_servers")} />
              ) : (
                mcpServers.map((server) => (
                  <div className="list-row" key={server.id}>
                    <div className="list-row-content">
                      <div className="list-row-title">
                        <strong>{server.name}</strong>
                        {server.enabled
                          ? <span className="tag ok">{t("SettingsView.enabled")}</span>
                          : <span className="tag">{t("SettingsView.disabled")}</span>}
                        {server.detectedTransport === "http"
                          ? <span className="tag">{t("acp.transport_http")}</span>
                          : server.detectedTransport === "sse"
                            ? <span className="tag">{t("acp.transport_sse")}</span>
                            : <span className="tag">{t("acp.transport_unknown")}</span>}
                        {server.acpPassthrough && server.detectedTransport !== "sse" ? (
                          <span className="tag accent">{t("acp.mcp_passthrough")}</span>
                        ) : null}
                      </div>
                      <div className="sub mono">{server.url}</div>
                    </div>
                  </div>
                ))
              )}
              <div style={{ marginTop: 12 }}>
                <button
                  type="button"
                  className="btn small"
                  onClick={() => navigate(routes.settings("mcp"))}
                >
                  {t("SettingsView.mcp_servers")}
                </button>
              </div>
            </div>
          ) : null}

          {tab === "skills" ? (
            <AcpSkillsTab agent={agent} mutate={mutate} skills={skills} />
          ) : null}
        </div>
      </div>
    </>
  );
}

function AcpOptionSelect({
  id,
  label,
  option,
  value,
  onChange
}: {
  id: string;
  label: string;
  option: AcpConfigOptionDto | undefined;
  value: string;
  onChange: (value: string) => void;
}) {
  useLocale();
  if (!option || option.options.length === 0) return null;
  return (
    <Field label={label} htmlFor={id}>
      <select
        id={id}
        className="select"
        value={value}
        onChange={(event) => onChange(event.target.value)}
      >
        <option value="">{t("acp.follow_backend_default")}</option>
        {option.options.map((choice) => (
          <option key={choice.value} value={choice.value}>
            {choice.name}
          </option>
        ))}
      </select>
    </Field>
  );
}

function AcpToolsTab({
  agent,
  mutate,
  catalog
}: {
  agent: AgentDto;
  mutate: (fn: (draft: AgentDto) => void) => void;
  catalog: ToolCatalogItemDto[];
}) {
  useLocale();
  const tools = agent.execution.tools;
  const setTools = (patch: Partial<ToolPolicy>) =>
    mutate((draft) => {
      draft.execution.tools = { ...draft.execution.tools, ...patch };
    });
  const setOverride = (name: string, value: boolean | null) => {
    mutate((draft) => {
      const next = { ...draft.execution.tools.overrides };
      if (value === null) delete next[name];
      else next[name] = value;
      draft.execution.tools.overrides = next;
    });
  };
  const setApproval = (name: string, value: ApprovalPolicy | null) => {
    mutate((draft) => {
      const next = { ...draft.execution.tools.approvalOverrides };
      if (value === null) delete next[name];
      else next[name] = value;
      draft.execution.tools.approvalOverrides = next;
    });
  };

  return (
    <div>
      <p className="hint">{t("acp.tools_boundary_hint")}</p>
      <div className="card">
        <h3>{t("AgentEditorView.tool_policy")}</h3>
        <Switch
          label={t("AgentEditorView.enable_all_tools_by_default")}
          checked={tools.defaultEnabled}
          onChange={(checked) => setTools({ defaultEnabled: checked })}
        />
        <table className="table agent-policy-table" style={{ marginTop: 12 }}>
          <thead>
            <tr>
              <th>{t("SettingsView.tools")}</th>
              <th>{t("SettingsView.enable")}</th>
              <th>{t("SettingsView.approval")}</th>
            </tr>
          </thead>
          <tbody>
            {catalog.map((tool) => {
              const enabled = tools.overrides[tool.name];
              const approval = tools.approvalOverrides[tool.name];
              return (
                <tr key={tool.name}>
                  <td>
                    <div>{toolLabel(tool)}</div>
                    <div className="small muted mono">{tool.name}</div>
                    {tool.name === "browser_fetch" ? (
                      <div className="small muted">
                        {t("AgentEditorView.disabled_by_default_enable_explicitly", { value1: toolError(tool) ?? "" })}
                      </div>
                    ) : null}
                  </td>
                  <td data-label={t("SettingsView.enable")}>
                    <div className="policy-segmented" role="group" aria-label={t("AgentEditorView.enablement_policy", { value1: toolLabel(tool) })}>
                      {(["default", "on", "off"] as const).map((choice) => {
                        const active = (enabled === undefined ? "default" : enabled ? "on" : "off") === choice;
                        const label = choice === "default" ? t("AgentEditorView.default") : choice === "on" ? t("SettingsView.enable") : t("AgentEditorView.disable");
                        return (
                          <button
                            type="button"
                            key={choice}
                            aria-pressed={active}
                            onClick={() => setOverride(tool.name, choice === "default" ? null : choice === "on")}
                          >
                            {label}
                          </button>
                        );
                      })}
                    </div>
                  </td>
                  <td data-label={t("SettingsView.approval")}>
                    <div className="policy-segmented" role="group" aria-label={t("AgentEditorView.approval_policy", { value1: toolLabel(tool) })}>
                      {(["default", "always", "never"] as const).map((choice) => {
                        const active = (approval ?? "default") === choice;
                        const label = choice === "default" ? t("AgentEditorView.default") : choice === "always" ? t("AgentEditorView.always") : t("AgentEditorView.never");
                        return (
                          <button
                            type="button"
                            key={choice}
                            aria-pressed={active}
                            onClick={() => setApproval(tool.name, choice === "default" ? null : choice)}
                          >
                            {label}
                          </button>
                        );
                      })}
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function AcpSkillsTab({
  agent,
  mutate,
  skills
}: {
  agent: AgentDto;
  mutate: (fn: (draft: AgentDto) => void) => void;
  skills: SkillDto[];
}) {
  useLocale();
  const enabled = new Set(agent.execution.enabledSkillIds);
  const bridgeable = skills.filter(
    (skill) => !(skill.sourceKind === "bundled" && ACP_EXCLUDED_BUNDLED_SKILLS.has(skill.id))
  );

  return (
    <div className="card">
      <h3>{t("AgentEditorView.enabled_skills")}</h3>
      <p className="hint">{t("acp.skills_boundary_hint")}</p>
      {bridgeable.length === 0 ? (
        <EmptyState title={t("AgentEditorView.no_available_skills")} />
      ) : (
        <div className="agent-skill-list">
          {bridgeable.map((skill) => (
            <div key={skill.id} className="agent-skill-row">
              <div className="agent-skill-copy">
                <strong>
                  {skillName(skill)}
                  {skill.sourceKind === "agents" ? <span className="tag" style={{ marginLeft: 6 }}>~/.agents</span> : null}
                </strong>
                <span>{skillDescription(skill) || t("SettingsView.no_description")}</span>
              </div>
              <Switch
                label={t("ConnectionsView.enable", { value1: skillName(skill) })}
                hideLabel
                checked={enabled.has(skill.id)}
                disabled={skill.state === "error" || skill.state === "unloaded"}
                onChange={(checked) => {
                  mutate((draft) => {
                    const next = new Set(draft.execution.enabledSkillIds);
                    if (checked) next.add(skill.id);
                    else next.delete(skill.id);
                    draft.execution.enabledSkillIds = [...next];
                  });
                }}
              />
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function findConfigOption(options: AcpConfigOptionDto[], category: string): AcpConfigOptionDto | undefined {
  return options.find((opt) => opt.category === category || opt.id === category);
}
