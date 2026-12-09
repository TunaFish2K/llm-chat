import { Presence } from "../lib/motion";
import { t, useLocale, localized } from "../lib/i18n";
import { useEffect, useRef, useState } from "react";
import { agentRuntime, type AgentInput } from "@llm-chat/contracts";
import { endpoints } from "../lib/api";
import { appStore, refreshAgents, toast, toastError } from "../lib/app-state";
import { fileToBase64 } from "../lib/format";
import { linkClick, navigate, routes } from "../lib/router";
import { useStore } from "../lib/store";
import { ConfirmModal, EmptyState, Modal } from "../lib/ui";
import { IconButton } from "../components/ui";
import { Search, Trash2 } from "lucide-react";
import { assetUrl } from "../lib/server-channel";
import { ChannelImg } from "../components/ChannelImg";

export function defaultAgentInput(name: string): AgentInput {
  return {
    card: {
      spec: "chara_card_v2",
      spec_version: "2.0",
      data: {
        name,
        description: "",
        personality: "",
        scenario: "",
        first_mes: "",
        mes_example: "",
        creator_notes: "",
        system_prompt: "",
        post_history_instructions: "",
        alternate_greetings: [],
        tags: [],
        creator: "",
        character_version: "",
        extensions: {}
      }
    },
    execution: {
      modelId: null,
      visionModelId: null,
      search: { provider: "searxng", baseUrl: "" },
      contextPolicy: "auto",
      reasoningEffort: "none",
      reasoningSelection: { mode: "default" },
      generation: {},
      tools: { defaultEnabled: true, overrides: {}, directOverrides: {}, approvalOverrides: {} },
      enabledSkillIds: [],
      maxToolRounds: null,
      maxBackgroundTasks: 2,
      taskLogLimitBytes: 64 * 1024 * 1024
    },
    userProfile: {}
  };
}

export function defaultAcpAgentInput(name: string, profileId: string): AgentInput {
  const base = defaultAgentInput(name);
  return {
    ...base,
    execution: {
      ...base.execution,
      runtime: "acp",
      acp: {
        profileId,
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

let listPosition = { query: "", page: 1 };
export function AgentsView() {
  useLocale();
  const agents = useStore(appStore, (s) => s.agents);
  const models = useStore(appStore, (s) => s.models);
  const acpProfiles = useStore(appStore, (s) => s.acpProfiles);
  const [creating, setCreating] = useState<"llm" | "acp" | false>(false);
  const [newName, setNewName] = useState("");
  const [newAcpProfileId, setNewAcpProfileId] = useState("");
  const [deleting, setDeleting] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState(listPosition.query);
  const [page, setPage] = useState(listPosition.page);
  const filtered = agents.filter((agent) => `${agent.name}\n${agent.description}`.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()));
  const pages = Math.max(1, Math.ceil(filtered.length / 12));
  const currentPage = Math.min(page, pages);
  const visible = filtered.slice((currentPage - 1) * 12, currentPage * 12);
  useEffect(() => { if (!window.matchMedia("(pointer: coarse)").matches) searchInput.current?.focus(); }, []);
  useEffect(() => { listPosition = { query, page: currentPage }; }, [query, currentPage]);

  const create = async () => {
    if (!newName.trim()) return;
    if (creating === "acp" && !newAcpProfileId) return;
    setBusy(true);
    try {
      const payload = creating === "acp"
        ? defaultAcpAgentInput(newName.trim(), newAcpProfileId)
        : defaultAgentInput(newName.trim());
      const agent = await endpoints.createAgent(payload);
      void refreshAgents().catch(toastError);
      setCreating(false);
      setNewName("");
      setNewAcpProfileId("");
      navigate(routes.agents(agent.id));
    } catch (error) {
      toastError(error);
    } finally {
      setBusy(false);
    }
  };

  const importCard = async (file: File) => {
    setBusy(true);
    try {
      const dataBase64 = await fileToBase64(file);
      const agent = await endpoints.importAgent(file.name, dataBase64);
      void refreshAgents().catch(toastError);
      toast("success", localized("AgentsView.imported", { value1: (agent.name) }));
      navigate(routes.agents(agent.id));
    } catch (error) {
      toastError(error);
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    if (!deleting) return;
    setBusy(true);
    try {
      await endpoints.deleteAgent(deleting);
      void refreshAgents().catch(toastError);
      setDeleting(null);
      toast("success", localized("AgentsView.agent_deleted"));
    } catch (error) {
      toastError(error);
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <div className="page-header mobile-redundant-title">
        <h2>Agent</h2>
        <div className="actions">
          <input
            ref={fileInput}
            type="file"
            accept=".json,.png,.charx,application/json,image/png,application/zip"
            className="sr-only"
            aria-label={t("AgentsView.choose_character_card_file")}
            onChange={(event) => {
              const file = event.target.files?.[0];
              event.target.value = "";
              if (file) void importCard(file);
            }}
          />
          <button className="btn" onClick={() => fileInput.current?.click()} disabled={busy}>{t("AgentsView.import_character_card")}</button>
          <button
            className="btn"
            onClick={() => {
              setNewName("");
              setNewAcpProfileId(acpProfiles.find((p) => p.enabled)?.id ?? acpProfiles[0]?.id ?? "");
              setCreating("acp");
            }}
          >{t("acp.create_acp_agent")}</button>
          <button
            className="btn primary"
            onClick={() => {
              setNewName("");
              setCreating("llm");
            }}
          >{t("AgentsView.new_agent")}</button>
        </div>
      </div>
      <div className="panel-scroll">
        <div className="panel-inner agent-directory">
          <label className="search-field">
            <Search size={15} aria-hidden="true" />
            <input ref={searchInput} type="search" aria-label={t("AgentsView.search_agent_list")} placeholder={t("AgentsView.search_agent_names_or_descriptions")} value={query}
              onChange={(event) => { setQuery(event.target.value); setPage(1); }} />
          </label>
          {agents.length === 0 ? (
            <EmptyState title={t("AgentsView.no_agents_yet")} hint={t("AgentsView.create_an_agent_or_import_a_character_card_json_png")} />
          ) : (
            visible.map((agent) => (
              <div key={agent.id} className="list-row agent-list-row">
                <a
                  className="agent-card-main"
                  href={routes.agents(agent.id)}
                  onClick={linkClick(routes.agents(agent.id))}
                  aria-label={t("SettingsView.edit_2", { value1: (agent.name) })}
                >
                  <div className="agent-list-content">
                    {agent.hasAvatar ? (
                      <ChannelImg className="avatar-img" src={`/api/agents/${agent.id}/avatar`} alt="" />
                    ) : (
                      <span className="avatar-placeholder" aria-hidden="true">
                        {agent.name.slice(0, 1)}
                      </span>
                    )}
                    <div className="grow">
                    <div className="list-row-title">
                      <strong className="agent-name-button">{agent.name}</strong>
                      {agent.protected ? <span className="meta">{t("SettingsView.built_in")}</span> : null}
                      {agentRuntime(agent.execution) === "acp" ? <span className="tag accent">ACP</span> : null}
                    </div>
                    <div className="sub">
                      {agent.description
                        ? agent.description.slice(0, 120)
                        : agentRuntime(agent.execution) === "acp"
                          ? (acpProfiles.find((p) => p.id === agent.execution.acp?.profileId)?.name ?? t("acp.select_profile"))
                          : models.find((m) => m.id === agent.modelId)?.displayName ?? t("AgentsView.no_model_configured")}
                    </div>
                  </div>
                  </div>
                </a>
                <div className="list-row-actions">
                  {agentRuntime(agent.execution) !== "acp" ? (
                    <>
                      <a className="btn small ghost" href={assetUrl(`/api/agents/${agent.id}/export?format=json`)} download>{t("AgentsView.export_json")}</a>
                      <a className="btn small ghost" href={assetUrl(`/api/agents/${agent.id}/export?format=png`)} download>{t("AgentsView.export_png")}</a>
                      {agent.roleplayEnabled ? (
                        <a className="btn small ghost" href={assetUrl(`/api/agents/${agent.id}/export?format=charx`)} download>{t("AgentsView.export_charx")}</a>
                      ) : null}
                    </>
                  ) : null}
                  {!agent.protected ? (
                    <IconButton label={t("WorkspaceSidebar.delete_2")} danger onClick={() => setDeleting(agent.id)}><Trash2 size={15} /></IconButton>
                  ) : null}
                </div>
              </div>
            ))
          )}
          {agents.length > 0 && !filtered.length ? <p className="hint">{t("AgentsView.no_matching_agents")}</p> : null}
          <nav className="list-pagination" aria-label={t("AgentsView.agent_pagination")}><span>{t("AgentsView.agents", { value1: (filtered.length), value2: (currentPage), value3: (pages) })}</span>
            <button className="btn small" disabled={currentPage <= 1} onClick={() => setPage(currentPage - 1)}>{t("AgentsView.previous_page")}</button>
            <button className="btn small" disabled={currentPage >= pages} onClick={() => setPage(currentPage + 1)}>{t("AgentsView.next_page")}</button></nav>
        </div>
      </div>
      <Presence>{creating ? (
        <Modal
          title={creating === "acp" ? t("acp.create_acp_agent") : t("AgentsView.new_agent")}
          onClose={() => setCreating(false)}
          footer={
            <>
              <button className="btn" onClick={() => setCreating(false)}>{t("WorkspaceSidebar.cancel")}</button>
              <button
                className="btn primary"
                disabled={busy || !newName.trim() || (creating === "acp" && !newAcpProfileId)}
                onClick={() => void create()}
              >{t("AgentsView.create")}</button>
            </>
          }
        >
          <div className="field">
            <label htmlFor="new-agent-name">{t("SettingsView.name")}</label>
            <input
              id="new-agent-name"
              className="input"
              value={newName}
              onChange={(event) => setNewName(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") void create();
              }}
            />
          </div>
          {creating === "acp" ? (
            <div className="field">
              <label htmlFor="new-agent-acp-profile">{t("acp.profile")}</label>
              {acpProfiles.length === 0 ? (
                <p className="hint">
                  {t("acp.no_profiles_hint")}{" "}
                  <button
                    type="button"
                    className="link-button"
                    onClick={() => { setCreating(false); navigate(routes.settings("connections")); }}
                  >
                    {t("acp.section_title")}
                  </button>
                </p>
              ) : (
                <select
                  id="new-agent-acp-profile"
                  className="select"
                  value={newAcpProfileId}
                  onChange={(event) => setNewAcpProfileId(event.target.value)}
                >
                  <option value="">{t("acp.select_profile")}</option>
                  {acpProfiles.map((profile) => (
                    <option key={profile.id} value={profile.id}>{profile.name}</option>
                  ))}
                </select>
              )}
            </div>
          ) : null}
        </Modal>
      ) : null}</Presence>
      <Presence>{deleting ? (
        <ConfirmModal
          title={t("AgentsView.delete_agent")}
          message={t("AgentsView.conversations_using_this_agent_will_remain_but_you_must_select")}
          confirmLabel={t("WorkspaceSidebar.delete_2")}
          danger
          busy={busy}
          onClose={() => setDeleting(null)}
          onConfirm={() => void remove()}
        />
      ) : null}</Presence>
    </>
  );
}
