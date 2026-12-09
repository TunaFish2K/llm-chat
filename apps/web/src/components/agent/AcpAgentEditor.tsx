import { useEffect, useRef, useState } from "react";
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
import { appStore, refreshAgents, toast, toastError } from "../../lib/app-state";
import { skillDescription, skillName, toolError, toolLabel } from "../../lib/catalog-i18n";
import { fileToBase64 } from "../../lib/format";
import { localized, t, useLocale } from "../../lib/i18n";
import { Presence } from "../../lib/motion";
import { navigate, routes } from "../../lib/router";
import { useStore } from "../../lib/store";
import { ConfirmModal, EmptyState, Field, Switch } from "../../lib/ui";
import { AcpModelPicker, findAcpConfigOption } from "../AcpModelPicker";
import { ChannelImg } from "../ChannelImg";
import { ExpandableTextarea } from "../ExpandableTextarea";
import { InfoHint } from "../InfoHint";

type AcpTab = "basic" | "backend" | "tools" | "mcp" | "skills";

const ACP_EXCLUDED_BUNDLED_SKILLS = new Set(["command-execution-guide"]);

export function AcpAgentEditor({
  agent,
  mutate,
  onChanged,
  catalog,
  skills
}: {
  agent: AgentDto;
  mutate: (fn: (draft: AgentDto) => void) => void;
  onChanged?: (next: AgentDto) => void;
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
  const modelOption = findAcpConfigOption(configOptions, "model");
  const effortOption = findAcpConfigOption(configOptions, "thought_level");
  const modeOption = findAcpConfigOption(configOptions, "mode");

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
        <div className="panel-inner tab-content" key={tab}>
          {tab === "basic" ? (
            <div className="stack">
              <div className="card">
                <AcpAvatarControl agent={agent} onChanged={onChanged} />
                <Field label={t("SettingsView.name")} htmlFor="acp-agent-name">
                  <input
                    id="acp-agent-name"
                    className="input"
                    value={agent.card.data.name}
                    onChange={(event) => mutate((draft) => { draft.card.data.name = event.target.value; })}
                  />
                </Field>
                <Field label={t("SettingsView.description")}>
                  <ExpandableTextarea
                    label={t("SettingsView.description")}
                    value={agent.card.data.description}
                    onChange={(value) => mutate((draft) => { draft.card.data.description = value; })}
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
            </div>
          ) : null}

          {tab === "backend" ? (
            <div className="stack">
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

                <Field label={t("acp.default_model")}>
                  <AcpModelPicker
                    appearance="field"
                    profile={selectedProfile}
                    option={modelOption}
                    value={acpConfig.defaultModelValue ?? null}
                    emptyLabel={t("acp.follow_backend_default")}
                    label={t("acp.default_model")}
                    onChange={(value) => setAcp({ defaultModelValue: value })}
                  />
                </Field>

                {(effortOption?.options.length || modeOption?.options.length) ? (
                  <div className="grid-2">
                    <AcpOptionSelect
                      id="acp-default-effort"
                      label={t("acp.default_effort")}
                      option={effortOption}
                      value={acpConfig.defaultEffortValue ?? ""}
                      onChange={(value) => setAcp({ defaultEffortValue: value || null })}
                    />
                    <AcpOptionSelect
                      id="acp-default-mode"
                      label={t("acp.default_mode")}
                      option={modeOption}
                      value={acpConfig.defaultModeValue ?? ""}
                      onChange={(value) => setAcp({ defaultModeValue: value || null })}
                    />
                  </div>
                ) : null}

                <Switch
                  label={t("acp.expose_skill_dir")}
                  checked={acpConfig.exposeSkillDirectory}
                  onChange={(checked) => setAcp({ exposeSkillDirectory: checked })}
                />

                <div className="acp-section-footer">
                  <button
                    type="button"
                    className="btn small"
                    onClick={() => navigate(routes.settings("connections"))}
                  >
                    {t("acp.section_title")}
                  </button>
                </div>
              </div>
            </div>
          ) : null}

          {tab === "tools" ? (
            <AcpToolsTab agent={agent} mutate={mutate} catalog={catalog} />
          ) : null}

          {tab === "mcp" ? (
            <div className="card">
              <h3>{t("SettingsView.mcp_servers")}</h3>
              <p className="hint">{t("acp.mcp_boundary_hint")}</p>
              {mcpServers.length === 0 ? (
                <EmptyState title={t("SettingsView.no_mcp_servers")} />
              ) : (
                mcpServers.map((server) => (
                  <div className="list-row" key={server.id}>
                    <div className="list-row-content">
                      <div className="list-row-title">
                        <strong>{server.name}</strong>
                        {!server.enabled ? <span className="meta">{t("SettingsView.disabled")}</span> : null}
                        <span className="meta">
                          {server.detectedTransport === "http"
                            ? t("acp.transport_http")
                            : server.detectedTransport === "sse"
                              ? t("acp.transport_sse")
                              : t("acp.transport_unknown")}
                        </span>
                        {server.acpPassthrough && server.detectedTransport !== "sse" ? (
                          <span className="meta">{t("acp.mcp_passthrough")}</span>
                        ) : null}
                      </div>
                      <div className="sub mono">{server.url}</div>
                    </div>
                  </div>
                ))
              )}
              <div className="acp-section-footer">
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

function AcpAvatarControl({
  agent,
  onChanged
}: {
  agent: AgentDto;
  onChanged?: ((next: AgentDto) => void) | undefined;
}) {
  useLocale();
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);

  const upload = async (file: File) => {
    setBusy(true);
    try {
      const dataBase64 = await fileToBase64(file);
      const updated = await endpoints.setAgentAvatar(agent.id, file.name, dataBase64);
      onChanged?.(updated);
      void refreshAgents().catch(toastError);
      toast("success", localized("AgentEditorView.avatar_updated"));
    } catch (error) {
      toastError(error);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="acp-avatar-row">
      {agent.hasAvatar ? (
        <ChannelImg
          className="avatar-img acp-avatar-preview"
          src={`/api/agents/${agent.id}/avatar?t=${agent.updatedAt}`}
          alt={t("AgentEditorView.avatar_for", { value1: agent.name })}
        />
      ) : (
        <span className="avatar-placeholder acp-avatar-preview" aria-hidden="true">
          {agent.name.slice(0, 1)}
        </span>
      )}
      <div className="acp-avatar-actions">
        <input
          ref={input}
          type="file"
          accept="image/png"
          className="sr-only"
          aria-label={t("AgentEditorView.choose_avatar_file")}
          onChange={(event) => {
            const file = event.target.files?.[0];
            event.target.value = "";
            if (file) void upload(file);
          }}
        />
        <div className="row">
          <button type="button" className="btn small" onClick={() => input.current?.click()} disabled={busy}>
            {t("AgentEditorView.upload_png_avatar")}
          </button>
          {agent.hasAvatar ? (
            <button type="button" className="btn small danger" onClick={() => setConfirmRemove(true)} disabled={busy}>
              {t("AgentEditorView.delete_avatar")}
            </button>
          ) : null}
        </div>
        <p className="small muted">{t("AgentEditorView.the_avatar_must_be_a_png_smaller_than_10_mib")}</p>
      </div>
      <Presence>{confirmRemove ? (
        <ConfirmModal
          title={t("AgentEditorView.delete_avatar")}
          message={t("AgentEditorView.delete_this_agent_s_avatar")}
          confirmLabel={t("WorkspaceSidebar.delete_2")}
          danger
          busy={busy}
          onClose={() => setConfirmRemove(false)}
          onConfirm={() => {
            setConfirmRemove(false);
            setBusy(true);
            endpoints
              .deleteAgentAvatar(agent.id)
              .then(async () => {
                const fresh = await endpoints.agent(agent.id);
                onChanged?.(fresh);
                void refreshAgents().catch(toastError);
              })
              .catch(toastError)
              .finally(() => setBusy(false));
          }}
        />
      ) : null}</Presence>
    </div>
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
    <div className="stack">
      <div className="card">
        <h3>{t("AgentEditorView.tool_policy")}</h3>
        <p className="hint">{t("acp.tools_boundary_hint")}</p>
        <Switch
          label={t("AgentEditorView.enable_all_tools_by_default")}
          checked={tools.defaultEnabled}
          onChange={(checked) => setTools({ defaultEnabled: checked })}
        />
        <table className="table agent-policy-table acp-policy-table">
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
              const runtimeErr = !tool.available ? toolError(tool) : undefined;
              const hintText = tool.name === "browser_fetch"
                ? t("AgentEditorView.disabled_by_default_enable_explicitly", { value1: toolError(tool) ?? "" })
                : tool.description;
              return (
                <tr key={tool.name}>
                  <td>
                    <div>{hintText ? <InfoHint text={hintText}>{toolLabel(tool)}</InfoHint> : toolLabel(tool)}</div>
                    <div className="small muted mono">{tool.name}</div>
                    {runtimeErr ? <div className="small text-danger">{runtimeErr}</div> : null}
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
                <strong className="list-row-title">
                  {skillName(skill)}
                  {skill.sourceKind === "agents" ? <span className="meta">~/.agents</span> : null}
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
