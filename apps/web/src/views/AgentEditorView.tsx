import { useResource } from "../lib/resource";
import { Presence } from "../lib/motion";
import { ModelPicker } from "../components/ModelPicker";
import { agentRuntime, effectiveReasoningSelection } from "@llm-chat/contracts";
import { AcpAgentEditor } from "../components/agent/AcpAgentEditor";
import { EnvironmentSettings } from "../components/EnvironmentSettings";
import { InfoHint } from "../components/InfoHint";
import { ReasoningSelect } from "../components/ReasoningControl";
import { toolLabel, toolDescription, toolError, skillName, skillDescription } from "../lib/catalog-i18n";
import { useErrorState } from "../lib/error-display";
import { t, useLocale, localized } from "../lib/i18n";
import { useEffect, useRef, useState } from "react";
import { ArrowDown, ArrowUp, Plus, Trash2 } from "lucide-react";
import type {
  AgentDto,
  ApprovalPolicy,
  CharacterBook,
  ContextPolicy,
  GenerationOverrides,
  SkillDto,
  ToolCatalogItemDto,
  ToolPolicy
} from "@llm-chat/contracts";
import { endpoints } from "../lib/api";
import { appStore, refreshAgents, toast, toastError } from "../lib/app-state";
import { fileToBase64 } from "../lib/format";
import { navigate, routes } from "../lib/router";
import { useStore } from "../lib/store";
import { ConfirmModal, EmptyState, ErrorState, Field, LoadingState, Switch } from "../lib/ui";
import { ExpandableTextarea } from "../components/ExpandableTextarea";
import { RoleplayTab } from "../components/agent/RoleplayTab";
import { ChannelImg } from "../components/ChannelImg";

const CONTEXT_POLICIES: ContextPolicy[] = ["auto", "trim", "summarize", "full"];
function getTABS() { return [
  ["card", t("AgentEditorView.character_card")],
  ["roleplay", t("AgentEditorView.roleplay")],
  ["avatar", t("AgentEditorView.avatar")],
  ["execution", t("AgentEditorView.execution_settings")],
  ["tools", t("SettingsView.tools")],
  ["skills", "Skill"],
  ["user", t("SettingsView.user_profile")]
] as const; }
type Tab = ReturnType<typeof getTABS>[number][0];

export function AgentEditorView({ agentId }: { agentId: string }) {
  return <AgentEditorContent key={agentId} agentId={agentId} />;
}

function AgentEditorContent({ agentId }: { agentId: string }) {
  useLocale();
  const [agent, setAgent] = useState<AgentDto | null>(null);
  const agentResource = useResource(`agent:${agentId}`, () => endpoints.agent(agentId));
  const catalogResource = useResource(`agent-tools:${agentId}`, () => endpoints.toolCatalog(agentId));
  const skillsResource = useResource("skills", endpoints.skills);
  const error = agentResource.error;
  const [tab, setTab] = useState<Tab>("card");
  const catalog = catalogResource.data ?? [];
  const skills = skillsResource.data ?? [];
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [leavePath, setLeavePath] = useState<string | null>(null);
  const allowLeave = useRef(false);
  useEffect(() => {
    const guard = (event: Event) => {
      if (!dirty || allowLeave.current) return;
      event.preventDefault();
      setLeavePath((event as CustomEvent<{ path: string }>).detail.path);
    };
    window.addEventListener("llm-chat:before-navigate", guard);
    return () => window.removeEventListener("llm-chat:before-navigate", guard);
  }, [dirty]);


  useEffect(() => { if (!dirty && agentResource.data) setAgent(agentResource.data); }, [agentResource.data, dirty]);
  useEffect(() => {
    const refresh = (event: Event) => {
      const resource = (event as CustomEvent<{ resource?: string }>).detail?.resource;
      if (resource === "agents" && !dirty) void agentResource.reload();
      if (resource === "tools" || resource === "agents") void catalogResource.reload();
      if (resource === "skills") void skillsResource.reload();
    };
    window.addEventListener("llm-chat:resource-changed", refresh);
    return () => window.removeEventListener("llm-chat:resource-changed", refresh);
  }, [dirty, agentResource.reload, catalogResource.reload, skillsResource.reload]);

  const mutate = (fn: (draft: AgentDto) => void) => {
    setAgent((current) => {
      if (!current) return current;
      const next: AgentDto = JSON.parse(JSON.stringify(current)) as AgentDto;
      fn(next);
      return next;
    });
    setDirty(true);
  };

  const save = async () => {
    if (!agent) return;
    setSaving(true);
    try {
      const updated = await endpoints.updateAgent(agent.id, {
        card: agent.card,
        execution: agent.execution,
        userProfile: agent.userProfile,
        roleplay: agent.roleplay
      });
      setAgent(updated); agentResource.setData(updated);
      setDirty(false);
      void refreshAgents().catch(toastError);
      toast("success", localized("AgentEditorView.agent_saved"));
    } catch (cause) {
      toastError(cause);
    } finally {
      setSaving(false);
    }
  };

  if (error && !agent) {
    return (
      <div className="panel-scroll">
        <div className="panel-inner">
          <ErrorState message={error} onRetry={() => void agentResource.reload()} />
        </div>
      </div>
    );
  }
  if (!agent) {
    return (
      <div className="panel-scroll">
        <LoadingState label={t("AgentEditorView.loading_agent")} />
      </div>
    );
  }

  const isAcp = agentRuntime(agent.execution) === "acp";

  return (
    <>
      {error || catalogResource.error || skillsResource.error ? <ErrorState message={error || catalogResource.error || skillsResource.error!} onRetry={() => { if (!dirty) void agentResource.reload(); void catalogResource.reload(); void skillsResource.reload(); }} /> : null}
      <div className="page-header mobile-redundant-title">
        <h2>
          {agent.name}
          {agent.protected ? <span className="meta page-title-meta">{t("SettingsView.built_in")}</span> : null}
          {isAcp ? <span className="meta page-title-meta">ACP</span> : null}
        </h2>
        <div className="actions">
          <button className="btn" onClick={() => navigate(routes.agents())}>{t("AgentEditorView.back_to_list")}</button>
          <button className="btn primary" disabled={!dirty || saving} onClick={() => void save()}>
            {saving ? t("AgentEditorView.saving") : dirty ? t("AgentEditorView.save_changes") : t("AgentEditorView.saved")}
          </button>
        </div>
      </div>
      {isAcp ? (
        <AcpAgentEditor
          agent={agent}
          mutate={mutate}
          onChanged={(next) => { setAgent(next); agentResource.setData(next); }}
          catalog={catalog}
          skills={skills}
        />
      ) : (
        <>
      <div className="tabs" role="tablist">
        {getTABS().map(([key, label]) => (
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
          {tab === "card" ? <CardTab agent={agent} mutate={mutate} /> : null}
          {tab === "roleplay" ? (
            <RoleplayTab
              agent={agent}
              mutate={mutate}
              onReplace={(next) => {
                setAgent(next);
                setDirty(false);
              }}
            />
          ) : null}
          {tab === "avatar" ? <AvatarTab agent={agent} onChanged={(next) => setAgent(next)} /> : null}
          {tab === "execution" ? <ExecutionTab agent={agent} mutate={mutate} /> : null}
          {tab === "tools" ? (
            <ToolsTab
              agent={agent}
              mutate={mutate}
              catalog={catalog}
            />
          ) : null}
          {tab === "skills" ? <SkillsTab agent={agent} mutate={mutate} skills={skills} /> : null}
          {tab === "user" ? <UserProfileTab agent={agent} mutate={mutate} /> : null}
        </div>
      </div>
        </>
      )}
      <Presence>{leavePath ? <ConfirmModal title={t("AgentEditorView.discard_unsaved_changes")} message={t("AgentEditorView.changes_to_this_agent_have_not_been_saved")} confirmLabel={t("AgentEditorView.discard_changes")}
        onClose={() => setLeavePath(null)} onConfirm={() => {
          allowLeave.current = true;
          navigate(leavePath);
          allowLeave.current = false;
          setLeavePath(null);
        }} /> : null}</Presence>
    </>
  );
}

function CardTab({ agent, mutate }: { agent: AgentDto; mutate: (fn: (draft: AgentDto) => void) => void }) {
  useLocale();
  const data = agent.card.data;
  const setField = (key: string, value: unknown) =>
    mutate((draft) => {
      (draft.card.data as unknown as Record<string, unknown>)[key] = value;
    });
  const [bookJson, setBookJson] = useState(() => JSON.stringify(data.character_book ?? null, null, 2));
  const [bookError, setBookError] = useErrorState(null);
  const [confirmReset, setConfirmReset] = useState(false);
  const [resetting, setResetting] = useState(false);
  const resetRequest = useRef<symbol | null>(null);
  useEffect(() => () => { resetRequest.current = null; }, [agent.id]);
  const closeReset = () => {
    resetRequest.current = null;
    setConfirmReset(false);
    setResetting(false);
  };
  const resetPrompt = async () => {
    if (resetRequest.current) return;
    const request = Symbol();
    resetRequest.current = request;
    setResetting(true);
    try {
      const defaults = await endpoints.agentDefaults();
      if (resetRequest.current !== request) return;
      mutate((draft) => { draft.execution.baseSystemPrompt = defaults.baseSystemPrompt; });
      closeReset();
    } catch (cause) {
      if (resetRequest.current !== request) return;
      resetRequest.current = null;
      setResetting(false);
      toastError(cause);
    }
  };

  return (
    <div className="stack">
      <Field label={t("SettingsView.name")} htmlFor="agent-name">
        <input
          id="agent-name"
          className="input"
          value={data.name}
          onChange={(event) => setField("name", event.target.value)}
        />
      </Field>
      <Field label={t("SettingsView.description")}>
        <ExpandableTextarea
          label={t("AgentEditorView.character_description")}
          value={data.description}
          onChange={(value) => setField("description", value)}
        />
      </Field>
      <div className="grid-2">
        <Field label={t("AgentEditorView.personality")}>
          <ExpandableTextarea
            label={t("AgentEditorView.character_personality")}
            value={data.personality}
            onChange={(value) => setField("personality", value)}
          />
        </Field>
        <Field label={t("AgentEditorView.scenario")}>
          <ExpandableTextarea
            label={t("AgentEditorView.character_scenario")}
            value={data.scenario}
            onChange={(value) => setField("scenario", value)}
          />
        </Field>
      </div>
      <Field label={t("ChatView.greeting")}>
        <ExpandableTextarea
          label={t("ChatView.greeting")}
          value={data.first_mes}
          onChange={(value) => setField("first_mes", value)}
        />
      </Field>
      <div className="field greeting-editor">
        <div className="field-heading">
          <div>
            <label>{t("AgentEditorView.alternate_greetings")}</label>
          </div>
          <button
            type="button"
            className="btn small"
            onClick={() => setField("alternate_greetings", [...data.alternate_greetings, ""])}
          >
            <Plus size={15} aria-hidden="true" />{t("AgentEditorView.add")}</button>
        </div>
        {data.alternate_greetings.length === 0 ? (
          <p className="small muted">{t("AgentEditorView.no_alternate_greetings_yet")}</p>
        ) : (
          <div className="greeting-editor-list">
            {data.alternate_greetings.map((greeting, index) => (
              <div className="greeting-editor-item" key={index}>
                <div className="greeting-editor-item-header">
                  <span>{t("AgentEditorView.alternative", { value1: (index + 1) })}</span>
                  <div className="row compact">
                    <button
                      type="button"
                      className="btn ghost icon"
                      title={t("AgentEditorView.move_up")}
                      aria-label={t("AgentEditorView.move_alternate_greeting_up", { value1: (index + 1) })}
                      disabled={index === 0}
                      onClick={() => setField("alternate_greetings", data.alternate_greetings.map((item, itemIndex) =>
                        itemIndex === index - 1 ? greeting : itemIndex === index ? data.alternate_greetings[index - 1] : item
                      ))}
                    ><ArrowUp size={15} /></button>
                    <button
                      type="button"
                      className="btn ghost icon"
                      title={t("AgentEditorView.move_down")}
                      aria-label={t("AgentEditorView.move_alternate_greeting_down", { value1: (index + 1) })}
                      disabled={index === data.alternate_greetings.length - 1}
                      onClick={() => setField("alternate_greetings", data.alternate_greetings.map((item, itemIndex) =>
                        itemIndex === index + 1 ? greeting : itemIndex === index ? data.alternate_greetings[index + 1] : item
                      ))}
                    ><ArrowDown size={15} /></button>
                    <button
                      type="button"
                      className="btn ghost icon danger"
                      title={t("WorkspaceSidebar.delete_2")}
                      aria-label={t("AgentEditorView.delete_alternate_greeting", { value1: (index + 1) })}
                      onClick={() => setField("alternate_greetings", data.alternate_greetings.filter((_, itemIndex) => itemIndex !== index))}
                    ><Trash2 size={15} /></button>
                  </div>
                </div>
                <ExpandableTextarea
                  label={t("AgentEditorView.alternate_greeting", { value1: (index + 1) })}
                  value={greeting}
                  onChange={(value) => setField("alternate_greetings", data.alternate_greetings.map((item, itemIndex) =>
                    itemIndex === index ? value : item
                  ))}
                />
              </div>
            ))}
          </div>
        )}
      </div>
      <Field label={t("AgentEditorView.example_dialogue")}>
        <ExpandableTextarea
          label={t("AgentEditorView.example_dialogue")}
          value={data.mes_example}
          onChange={(value) => setField("mes_example", value)}
        />
      </Field>
      <Field label={t("AgentEditorView.base_system_prompt")}>
        <ExpandableTextarea label={t("AgentEditorView.base_system_prompt")} value={agent.execution.baseSystemPrompt ?? ""}
          onChange={(value) => mutate((draft) => { draft.execution.baseSystemPrompt = value; })} />
        <button type="button" className="btn ghost" onClick={() => setConfirmReset(true)}>
          {t("AgentEditorView.reset_default_prompt")}
        </button>
      </Field>
      <Presence>{confirmReset ? <ConfirmModal
        title={t("AgentEditorView.reset_default_prompt_title")}
        message={t("AgentEditorView.reset_default_prompt_message")}
        confirmLabel={resetting ? t("DirectoryPicker.processing") : t("AgentEditorView.reset_default_prompt")}
        confirmDisabled={resetting}
        onClose={closeReset}
        onConfirm={() => void resetPrompt()}
      /> : null}</Presence>
      <Field label={t("AgentEditorView.system_prompt")}>
        <ExpandableTextarea
          label={t("AgentEditorView.system_prompt")}
          value={data.system_prompt}
          onChange={(value) => setField("system_prompt", value)}
        />
      </Field>
      <Field label={t("AgentEditorView.post_history_instructions")}>
        <ExpandableTextarea
          label={t("AgentEditorView.post_history_instructions")}
          value={data.post_history_instructions}
          onChange={(value) => setField("post_history_instructions", value)}
        />
      </Field>
      <Field label={t("AgentEditorView.creator_notes")}>
        <ExpandableTextarea
          label={t("AgentEditorView.creator_notes")}
          value={data.creator_notes}
          onChange={(value) => setField("creator_notes", value)}
        />
      </Field>
      <div className="grid-2">
        <Field label={t("AgentEditorView.tags")} hint={t("AgentEditorView.comma_separated")}>
          <input
            className="input"
            aria-label={t("AgentEditorView.tags")}
            value={data.tags.join(", ")}
            onChange={(event) =>
              setField(
                "tags",
                event.target.value
                  .split(/[,，]/)
                  .map((item) => item.trim())
                  .filter(Boolean)
              )
            }
          />
        </Field>
        <Field label={t("AgentEditorView.creator")}>
          <input
            className="input"
            aria-label={t("AgentEditorView.creator")}
            value={data.creator}
            onChange={(event) => setField("creator", event.target.value)}
          />
        </Field>
      </div>
      <Field label={t("AgentEditorView.character_version")}>
        <input
          className="input"
          aria-label={t("AgentEditorView.character_version")}
          value={data.character_version}
          onChange={(event) => setField("character_version", event.target.value)}
        />
      </Field>
      <Field label={t("AgentEditorView.character_book_json")} hint={t("AgentEditorView.keep_null_to_disable")}>
        <ExpandableTextarea
          label={t("AgentEditorView.character_book_json_2")}
          mono
          value={bookJson}
          onChange={(value) => {
            setBookJson(value);
            try {
              const parsed = JSON.parse(value) as CharacterBook | null;
              setBookError(null);
              setField("character_book", parsed ?? undefined);
            } catch {
              setBookError(localized("AgentEditorView.invalid_json_fix_it_before_saving"));
            }
          }}
        />
        {bookError ? (
          <span className="hint text-danger" role="alert">
            {bookError}
          </span>
        ) : null}
      </Field>
    </div>
  );
}

function AvatarTab({ agent, onChanged }: { agent: AgentDto; onChanged: (agent: AgentDto) => void }) {
  useLocale();
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);

  const upload = async (file: File) => {
    setBusy(true);
    try {
      const dataBase64 = await fileToBase64(file);
      const updated = await endpoints.setAgentAvatar(agent.id, file.name, dataBase64);
      onChanged(updated);
      void refreshAgents().catch(toastError);
      toast("success", localized("AgentEditorView.avatar_updated"));
    } catch (error) {
      toastError(error);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="card">
      <h3>{t("AgentEditorView.avatar")}</h3>
      <div className="row">
        {agent.hasAvatar ? (
          <ChannelImg
            className="avatar-img"
            style={{ width: 96, height: 96 }}
            src={`/api/agents/${agent.id}/avatar?t=${agent.updatedAt}`}
            alt={t("AgentEditorView.avatar_for", { value1: (agent.name) })}
          />
        ) : (
          <span className="avatar-placeholder" style={{ width: 96, height: 96, fontSize: 32 }} aria-hidden="true">
            {agent.name.slice(0, 1)}
          </span>
        )}
        <div>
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
            <button className="btn" onClick={() => input.current?.click()} disabled={busy}>{t("AgentEditorView.upload_png_avatar")}</button>
            {agent.hasAvatar ? (
              <button className="btn danger" onClick={() => setConfirmRemove(true)} disabled={busy}>{t("AgentEditorView.delete_avatar")}</button>
            ) : null}
          </div>
          <p className="small muted">{t("AgentEditorView.the_avatar_must_be_a_png_smaller_than_10_mib")}</p>
        </div>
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
                onChanged(fresh);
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

function ExecutionTab({ agent, mutate }: { agent: AgentDto; mutate: (fn: (draft: AgentDto) => void) => void }) {
  useLocale();
  const models = useStore(appStore, (s) => s.models);
  const connections = useStore(appStore, (s) => s.connections);
  const execution = agent.execution;
  const generation = execution.generation ?? {};
  const selectedModel = models.find((model) => model.id === execution.modelId);
  const setExecution = (patch: Partial<AgentDto["execution"]>) =>
    mutate((draft) => {
      draft.execution = { ...draft.execution, ...patch };
    });
  const setGeneration = (patch: Partial<NonNullable<GenerationOverrides["common"]>>) =>
    mutate((draft) => {
      draft.execution.generation = {
        ...draft.execution.generation,
        common: { ...(draft.execution.generation?.common ?? {}), ...patch }
      };
    });

  return (
    <div>
      <div className="card">
        <EnvironmentSettings value={execution.environment} onChange={environment => setExecution({ environment })} />
        <h3>{t("AgentEditorView.model_and_reasoning")}</h3>
        <Field label={t("InspectorPanel.model")}>
          <ModelPicker value={execution.modelId ?? null} models={models} connections={connections}
            label={t("InspectorPanel.model")} onChange={modelId => setExecution({ modelId })}
            emptyOption={{ label: t("AgentEditorView.no_default_model"), selected: execution.modelId == null,
              onSelect: () => setExecution({ modelId: null }) }} />
        </Field>
        <Field label={t("AgentEditorView.fallback_vision_model")}>
          <ModelPicker value={execution.visionModelId ?? null} models={models} connections={connections} imageInputOnly
            label={t("AgentEditorView.fallback_vision_model")} onChange={visionModelId => setExecution({ visionModelId })}
            emptyOption={{ label: t("AgentEditorView.not_configured"), selected: execution.visionModelId == null,
              onSelect: () => setExecution({ visionModelId: null }) }} />
        </Field>
        <div className="grid-2">
          <Field label={t("AgentEditorView.context_policy")}>
            <select
              className="select"
              aria-label={t("AgentEditorView.context_policy")}
              value={execution.contextPolicy}
              onChange={(event) => setExecution({ contextPolicy: event.target.value as ContextPolicy })}
            >
              {CONTEXT_POLICIES.map((policy) => (
                <option key={policy} value={policy}>
                  {policy}
                </option>
              ))}
            </select>
          </Field>
          <Field label={t("ConnectionsView.reasoning_levels")}>
            <ReasoningSelect model={selectedModel} value={effectiveReasoningSelection(execution)}
              onChange={selection => { if (selection) setExecution({ reasoningSelection: selection, reasoningEffort: "none" }); }} />
          </Field>
        </div>
      </div>

      <div className="card">
        <h3>{t("AgentEditorView.generation_parameter_overrides")}</h3>
        <div className="grid-2">
          <Field label={t("ConnectionsView.temperature")} hint={t("AgentEditorView.0_2_leave_blank_to_use_the_model_default")}>
            <input
              className="input"
              type="number"
              step="0.1"
              min={0}
              max={2}
              aria-label={t("ConnectionsView.temperature")}
              value={generation.common?.temperature ?? ""}
              onChange={(event) =>
                setGeneration({ temperature: event.target.value === "" ? undefined : Number(event.target.value) })
              }
            />
          </Field>
          <Field label="Top-P" hint="0 - 1。">
            <input
              className="input"
              type="number"
              step="0.05"
              min={0}
              max={1}
              aria-label="Top-P"
              value={generation.common?.topP ?? ""}
              onChange={(event) =>
                setGeneration({ topP: event.target.value === "" ? undefined : Number(event.target.value) })
              }
            />
          </Field>
        </div>
        <Field label={t("ConnectionsView.maximum_output_tokens")}>
          <input
            className="input"
            type="number"
            min={1}
            aria-label={t("ConnectionsView.maximum_output_tokens")}
            value={generation.common?.maxOutputTokens ?? ""}
            onChange={(event) =>
              setGeneration({ maxOutputTokens: event.target.value === "" ? undefined : Number(event.target.value) })
            }
          />
        </Field>
        <Field label={t("AgentEditorView.stop_sequences")} hint={t("AgentEditorView.one_per_line_up_to_8")}>
          <textarea
            className="textarea"
            aria-label={t("AgentEditorView.stop_sequences")}
            value={(generation.common?.stopSequences ?? []).join("\n")}
            onChange={(event) =>
              setGeneration({
                stopSequences: event.target.value === "" ? [] : event.target.value.split("\n").filter(Boolean)
              })
            }
          />
        </Field>
      </div>

      <div className="card">
        <h3>{t("AgentEditorView.execution_limits")}</h3>
        <div className="grid-2">
          <Field label={t("AgentEditorView.maximum_tool_rounds")} hint={t("AgentEditorView.maximum_tool_rounds_hint")}>
            <input
              className="input"
              type="number"
              min={1}
              placeholder={t("AgentEditorView.maximum_tool_rounds_placeholder")}
              aria-label={t("AgentEditorView.maximum_tool_rounds")}
              value={execution.maxToolRounds ?? ""}
              onChange={(event) =>
                setExecution({ maxToolRounds: event.target.value === "" ? null : Number(event.target.value) })
              }
            />
          </Field>
          <Field label={t("AgentEditorView.maximum_background_tasks")}>
            <input
              className="input"
              type="number"
              min={0}
              aria-label={t("AgentEditorView.maximum_background_tasks")}
              value={execution.maxBackgroundTasks ?? ""}
              onChange={(event) =>
                setExecution({ maxBackgroundTasks: event.target.value === "" ? null : Number(event.target.value) })
              }
            />
          </Field>
        </div>
        <Field label={t("AgentEditorView.task_log_limit_bytes")}>
          <input
            className="input"
            type="number"
            min={1}
            aria-label={t("AgentEditorView.task_log_limit")}
            value={execution.taskLogLimitBytes ?? ""}
            onChange={(event) =>
              setExecution({ taskLogLimitBytes: event.target.value === "" ? null : Number(event.target.value) })
            }
          />
        </Field>
      </div>
    </div>
  );
}

function ToolsTab({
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

  const setOverride = (key: "overrides" | "directOverrides", name: string, value: boolean | null) => {
    mutate((draft) => {
      const policy = draft.execution.tools;
      const next = { ...(policy[key] ?? {}) };
      if (value === null) delete next[name];
      else next[name] = value;
      (policy as Record<string, unknown>)[key] = next;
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
            <th>{t("AgentEditorView.direct")}</th>
            <th>{t("SettingsView.approval")}</th>
          </tr>
        </thead>
        <tbody>
          {catalog.filter(tool => {
            const env = agent.execution.environment;
            const hideReadonly = env?.type === "container" || (env?.type === "host" && env.sandbox === false);
            return !hideReadonly || tool.name !== "workspace_shell_readonly";
          }).map((tool) => {
            const enabled = tools.overrides[tool.name];
            const direct = tools.directOverrides?.[tool.name];
            const approval = tools.approvalOverrides[tool.name];
            const runtimeErr = !tool.available ? toolError(tool) : undefined;
            const hintText = tool.name === "browser_fetch"
              ? t("AgentEditorView.disabled_by_default_enable_explicitly", { value1: (toolError(tool) ?? "") })
              : tool.name === "workspace_shell_readonly"
                ? t("AgentEditorView.read_only_no_network_no_approval_by_default", { value1: (!tool.available ? toolError(tool) ?? t("detail.runtime_unavailable") : "") })
                : tool.description;
            return (
              <tr key={tool.name}>
                <td>
                  <div>{hintText ? <InfoHint text={hintText}>{toolLabel(tool)}</InfoHint> : toolLabel(tool)}</div>
                  <div className="small muted mono">{tool.name}</div>
                  {runtimeErr ? <div className="small text-danger">{runtimeErr}</div> : null}
                </td>
                <td data-label={t("SettingsView.enable")}>
                  <PolicySelector
                    label={t("AgentEditorView.enablement_policy", { value1: (toolLabel(tool)) })}
                    value={enabled === undefined ? "default" : enabled ? "on" : "off"}
                    options={[["default", t("AgentEditorView.default")], ["on", t("SettingsView.enable")], ["off", t("AgentEditorView.disable")]]}
                    onChange={(value) => {
                      setOverride("overrides", tool.name, value === "default" ? null : value === "on");
                    }}
                  />
                </td>
                <td data-label={t("AgentEditorView.availability_mode")}>
                  <PolicySelector
                    label={t("AgentEditorView.availability_mode_2", { value1: (toolLabel(tool)) })}
                    value={direct === undefined ? "default" : direct ? "direct" : "lazy"}
                    options={[["default", t("AgentEditorView.default")], ["direct", t("AgentEditorView.direct")], ["lazy", t("AgentEditorView.lazy")]]}
                    onChange={(value) => {
                      setOverride("directOverrides", tool.name, value === "default" ? null : value === "direct");
                    }}
                  />
                </td>
                <td data-label={t("SettingsView.approval")}>
                  {agent.execution.environment?.type === "container" && tool.sourceKind === "builtin" && /^(workspace_|background_)/.test(tool.name) ? <span>{t("environment.automatic")}</span> : <PolicySelector
                    label={t("AgentEditorView.approval_policy", { value1: (toolLabel(tool)) })}
                    value={approval ?? "default"}
                    options={[["default", t("AgentEditorView.default")], ["always", t("AgentEditorView.always")], ["never", t("AgentEditorView.never")]]}
                    onChange={(value) => {
                      setApproval(tool.name, value === "default" ? null : value);
                    }}
                  />}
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

function PolicySelector<T extends string>({
  label,
  value,
  options,
  onChange
}: {
  label: string;
  value: T;
  options: Array<[T, string]>;
  onChange: (value: T) => void;
}) {
  useLocale();
  return (
    <div className="policy-segmented" role="group" aria-label={label}>
      {options.map(([option, text]) => (
        <button
          type="button"
          key={option}
          aria-pressed={value === option}
          onClick={() => onChange(option)}
        >{text}</button>
      ))}
    </div>
  );
}

function SkillsTab({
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
  return (
    <div className="card">
      <h3>{t("AgentEditorView.enabled_skills")}</h3>
      {skills.length === 0 ? (
        <EmptyState title={t("AgentEditorView.no_available_skills")} />
      ) : (
        <div className="agent-skill-list">
          {skills.map((skill) => (
            <div key={skill.id} className="agent-skill-row">
              <div className="agent-skill-copy">
                <strong>{skillName(skill)}</strong>
                <span>{skillDescription(skill) || t("SettingsView.no_description")}</span>
              </div>
              <Switch
                label={t("ConnectionsView.enable", { value1: (skillName(skill)) })}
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

function UserProfileTab({ agent, mutate }: { agent: AgentDto; mutate: (fn: (draft: AgentDto) => void) => void }) {
  useLocale();
  return (
    <div className="card">
      <h3>{t("AgentEditorView.user_profile_overrides")}</h3>
      <Field label={t("SettingsView.user_display_name")}>
        <input
          className="input"
          aria-label={t("SettingsView.user_display_name")}
          value={agent.userProfile.displayName ?? ""}
          onChange={(event) =>
            mutate((draft) => {
              draft.userProfile = {
                ...draft.userProfile,
                displayName: event.target.value === "" ? undefined : event.target.value
              };
            })
          }
        />
      </Field>
      <Field label={t("SettingsView.user_description")}>
        <ExpandableTextarea
          label={t("SettingsView.user_description")}
          value={agent.userProfile.description ?? ""}
          onChange={(value) =>
            mutate((draft) => {
              draft.userProfile = {
                ...draft.userProfile,
                description: value === "" ? undefined : value
              };
            })
          }
        />
      </Field>
    </div>
  );
}
