import { useEffect, useState } from "react";
import { Pencil, Plug, Plus, RefreshCw, TerminalSquare, Trash2 } from "lucide-react";
import {
  acpPreset,
  acpPresetDefinitions,
  type AcpPresetId,
  type AcpProfileDto,
  type AcpTerminalAuthSessionDto
} from "@llm-chat/contracts";
import { endpoints } from "../lib/api";
import { appStore, refreshAcpProfiles, toast, toastError } from "../lib/app-state";
import { useErrorState } from "../lib/error-display";
import { localized, t, useLocale } from "../lib/i18n";
import { Presence } from "../lib/motion";
import { useStore } from "../lib/store";
import { ConfirmModal, EmptyState, Field, Modal, Switch } from "../lib/ui";
import { IconButton } from "./ui";

export function AcpConnectionsPanel() {
  useLocale();
  const profiles = useStore(appStore, (state) => state.acpProfiles);
  const [editing, setEditing] = useState<AcpProfileDto | "new" | null>(null);
  const [deleting, setDeleting] = useState<AcpProfileDto | null>(null);
  const [probingId, setProbingId] = useState<string | null>(null);
  const [authModal, setAuthModal] = useState<{ profile: AcpProfileDto; session: AcpTerminalAuthSessionDto } | null>(null);

  const probe = async (profile: AcpProfileDto, discoverConfigOptions: boolean) => {
    setProbingId(profile.id);
    try {
      const result = await endpoints.probeAcpProfile(profile.id, discoverConfigOptions);
      await refreshAcpProfiles();
      if (result.authRequiredError) {
        toast("info", result.authRequiredError);
      } else {
        const name = result.capabilities.agentName
          ? `${result.capabilities.agentName}${result.capabilities.agentVersion ? ` v${result.capabilities.agentVersion}` : ""}`
          : profile.name;
        toast("success", localized("acp.probed_ok", { value1: name }));
      }
    } catch (error) {
      await refreshAcpProfiles().catch(() => {});
      toastError(error);
    } finally {
      setProbingId(null);
    }
  };

  const startTerminalAuth = async (profile: AcpProfileDto) => {
    setProbingId(profile.id);
    try {
      const session = await endpoints.startAcpTerminalAuth(profile.id);
      await refreshAcpProfiles().catch(() => {});
      setAuthModal({ profile, session });
    } catch (error) {
      toastError(error);
    } finally {
      setProbingId(null);
    }
  };

  return (
    <div className="card" data-testid="acp-connections-panel">
      <header className="management-card-header">
        <h3 className="list-row-title">{t("acp.section_title")}</h3>
        <div className="list-row-actions">
          <button className="btn small primary" type="button" onClick={() => setEditing("new")}>
            <Plus size={14} aria-hidden="true" />
            {t("acp.new_profile")}
          </button>
        </div>
      </header>
      <p className="small muted">{t("acp.section_hint")}</p>

      {profiles.length === 0 ? (
        <EmptyState title={t("acp.no_profiles")} hint={t("acp.no_profiles_hint")} />
      ) : (
        profiles.map((profile) => {
          const caps = profile.detectedCapabilities;
          const hasTerminalAuth = Boolean(caps?.authMethods.some((item) => item.type === "terminal"));
          const probing = probingId === profile.id;
          const modelCount = caps?.configOptions?.find((opt) => opt.category === "model" || opt.id === "model")?.options.length ?? 0;
          const presetLabel = acpPreset(profile.preset).label;

          return (
            <div className="list-row" key={profile.id}>
              <div className="list-row-content">
                <div className="list-row-title">
                  <strong>{profile.name}</strong>
                  {presetLabel !== profile.name ? <span className="meta">{presetLabel}</span> : null}
                  {!profile.enabled ? <span className="meta">{t("SettingsView.disabled")}</span> : null}
                  {modelCount > 0 ? <span className="meta">{modelCount} models</span> : null}
                  {caps ? (
                    <span className="meta">
                      {caps.sshSession ? t("acp.ssh_session_yes") : t("acp.ssh_session_no")}
                    </span>
                  ) : null}
                </div>
                <div className="sub mono">
                  {profile.command}{profile.args.length ? ` ${profile.args.join(" ")}` : ""}
                </div>
                {profile.envNames.length > 0 ? (
                  <div className="sub">ENV: {profile.envNames.join(", ")}</div>
                ) : null}
                {caps ? (
                  <div className="sub">
                    {t("acp.capabilities_summary", {
                      value1: caps.protocolVersion,
                      value2: caps.mcpHttp ? t("acp.yes") : t("acp.no"),
                      value3: formatPromptMode(caps.systemPromptMode),
                      value4: caps.additionalDirectories ? t("acp.yes") : t("acp.no")
                    })}
                  </div>
                ) : null}
                {profile.lastError ? (
                  <div className="sub text-danger">{profile.lastError}</div>
                ) : null}
              </div>
              <div className="list-row-actions">
                <button
                  type="button"
                  className="btn small"
                  disabled={probing}
                  onClick={() => void probe(profile, true)}
                >
                  <RefreshCw size={13} className={probing ? "spin" : undefined} aria-hidden="true" />
                  {probing ? t("acp.probing") : t("acp.probe_models")}
                </button>
                <span className="row-actions-quiet">
                  <IconButton
                    label={t("acp.probe")}
                    disabled={probing}
                    onClick={() => void probe(profile, false)}
                  >
                    <Plug size={15} />
                  </IconButton>
                  {hasTerminalAuth || !caps ? (
                    <IconButton
                      label={t("acp.terminal_login")}
                      disabled={probing}
                      onClick={() => void startTerminalAuth(profile)}
                    >
                      <TerminalSquare size={15} />
                    </IconButton>
                  ) : null}
                  <IconButton
                    label={t("SettingsView.edit")}
                    disabled={probing}
                    onClick={() => setEditing(profile)}
                  >
                    <Pencil size={15} />
                  </IconButton>
                  <IconButton
                    label={t("WorkspaceSidebar.delete_2")}
                    danger
                    disabled={probing}
                    onClick={() => setDeleting(profile)}
                  >
                    <Trash2 size={15} />
                  </IconButton>
                </span>
              </div>
            </div>
          );
        })
      )}

      <Presence>{editing ? (
        <AcpProfileEditor
          profile={editing === "new" ? null : editing}
          onClose={() => setEditing(null)}
        />
      ) : null}</Presence>

      <Presence>{deleting ? (
        <ConfirmModal
          title={t("ConnectionsView.delete_connection", { value1: deleting.name })}
          message={t("acp.section_hint")}
          confirmLabel={t("WorkspaceSidebar.delete_2")}
          danger
          onClose={() => setDeleting(null)}
          onConfirm={() => {
            const target = deleting;
            setDeleting(null);
            endpoints.deleteAcpProfile(target.id)
              .then(() => refreshAcpProfiles())
              .catch(toastError);
          }}
        />
      ) : null}</Presence>

      <Presence>{authModal ? (
        <AcpTerminalAuthModal
          profile={authModal.profile}
          initialSession={authModal.session}
          onClose={() => setAuthModal(null)}
          onCompleted={() => {
            const target = authModal.profile;
            setAuthModal(null);
            void probe(target, true);
          }}
        />
      ) : null}</Presence>
    </div>
  );
}

function formatPromptMode(mode: "standard-append" | "antigravity-meta-append" | "first-turn-fallback"): string {
  if (mode === "standard-append") return t("acp.prompt_standard");
  if (mode === "antigravity-meta-append") return t("acp.prompt_antigravity");
  return t("acp.prompt_fallback");
}

function AcpProfileEditor({
  profile,
  onClose
}: {
  profile: AcpProfileDto | null;
  onClose: () => void;
}) {
  useLocale();
  const [preset, setPreset] = useState<AcpPresetId>(profile?.preset ?? "antigravity");
  const initialPreset = acpPreset(profile?.preset ?? "antigravity");
  const [name, setName] = useState(profile?.name ?? initialPreset.label);
  const [command, setCommand] = useState(profile?.command ?? initialPreset.command);
  const [argsText, setArgsText] = useState((profile?.args ?? [...initialPreset.args]).join("\n"));
  const [envPairs, setEnvPairs] = useState<Array<{ name: string; value: string }>>([]);
  const [enabled, setEnabled] = useState(profile?.enabled ?? true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useErrorState(null);

  const handlePresetChange = (nextPreset: AcpPresetId) => {
    setPreset(nextPreset);
    if (!profile) {
      const def = acpPreset(nextPreset);
      setName(def.label);
      setCommand(def.command);
      setArgsText(def.args.join("\n"));
    }
  };

  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      const args = argsText.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
      const envEntries: Record<string, string> = {};
      for (const pair of envPairs) {
        const key = pair.name.trim();
        if (key) envEntries[key] = pair.value;
      }

      if (profile) {
        await endpoints.updateAcpProfile(profile.id, {
          name: name.trim(),
          preset,
          command: command.trim(),
          args,
          enabled,
          ...(Object.keys(envEntries).length > 0 ? { env: envEntries } : {})
        });
      } else {
        await endpoints.createAcpProfile({
          name: name.trim(),
          preset,
          command: command.trim(),
          args,
          env: envEntries,
          enabled
        });
      }
      await refreshAcpProfiles();
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause : t("SettingsView.could_not_save"));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      title={profile ? t("acp.edit_profile") : t("acp.new_profile")}
      onClose={onClose}
      footer={
        <>
          <button type="button" className="btn" onClick={onClose}>{t("WorkspaceSidebar.cancel")}</button>
          <button
            type="button"
            className="btn primary"
            disabled={busy || !name.trim() || !command.trim()}
            onClick={() => void save()}
          >
            {t("WorkspaceSidebar.save")}
          </button>
        </>
      }
    >
      {error ? <p role="alert" className="text-danger">{error}</p> : null}
      <div className="grid-2">
        <Field label={t("acp.preset")} htmlFor="acp-preset">
          <select
            id="acp-preset"
            className="select"
            value={preset}
            onChange={(event) => handlePresetChange(event.target.value as AcpPresetId)}
          >
            {acpPresetDefinitions.map((def) => (
              <option key={def.id} value={def.id}>{def.label}</option>
            ))}
          </select>
        </Field>
        <Field label={t("SettingsView.name")} htmlFor="acp-name">
          <input
            id="acp-name"
            className="input"
            value={name}
            onChange={(event) => setName(event.target.value)}
          />
        </Field>
      </div>
      <Field label={t("acp.command")} htmlFor="acp-command" hint={acpPreset(preset).description}>
        <input
          id="acp-command"
          className="input mono"
          placeholder="agy"
          value={command}
          onChange={(event) => setCommand(event.target.value)}
        />
      </Field>
      <Field label={t("acp.args")} htmlFor="acp-args">
        <textarea
          id="acp-args"
          className="textarea mono"
          rows={3}
          value={argsText}
          onChange={(event) => setArgsText(event.target.value)}
        />
      </Field>
      <Field
        label={t("acp.env")}
        inlineHint
        hint={
          profile && profile.envNames.length > 0
            ? t("SettingsView.currently_configured_leave_blank_to_keep_existing_values", { value1: profile.envNames.join(", ") })
            : undefined
        }
      >
        <div className="kv-rows">
          {envPairs.map((pair, index) => (
            <div className="kv-row" key={index}>
              <input
                className="input mono"
                placeholder="KEY"
                aria-label={`${t("acp.env")} ${index + 1}`}
                value={pair.name}
                onChange={(event) =>
                  setEnvPairs(envPairs.map((item, i) => (i === index ? { ...item, name: event.target.value } : item)))
                }
              />
              <input
                className="input mono"
                placeholder={t("SettingsView.value")}
                aria-label={`${t("SettingsView.value")} ${index + 1}`}
                value={pair.value}
                onChange={(event) =>
                  setEnvPairs(envPairs.map((item, i) => (i === index ? { ...item, value: event.target.value } : item)))
                }
              />
              <button
                type="button"
                className="btn small"
                onClick={() => setEnvPairs(envPairs.filter((_, i) => i !== index))}
              >
                {t("SettingsView.remove")}
              </button>
            </div>
          ))}
          <div>
            <button
              type="button"
              className="btn small"
              onClick={() => setEnvPairs([...envPairs, { name: "", value: "" }])}
            >
              <Plus size={13} aria-hidden="true" />
              {t("acp.env")}
            </button>
          </div>
        </div>
      </Field>
      <Switch label={t("SettingsView.enable")} checked={enabled} onChange={setEnabled} />
    </Modal>
  );
}

function AcpTerminalAuthModal({
  profile,
  initialSession,
  onClose,
  onCompleted
}: {
  profile: AcpProfileDto;
  initialSession: AcpTerminalAuthSessionDto;
  onClose: () => void;
  onCompleted: () => void;
}) {
  useLocale();
  const [session, setSession] = useState<AcpTerminalAuthSessionDto>(initialSession);
  const [input, setInput] = useState("");
  const [sending, setSending] = useState(false);

  useEffect(() => {
    if (session.status !== "running") return;
    const timer = setInterval(() => {
      void endpoints.getAcpTerminalAuth(session.id)
        .then((next) => setSession(next))
        .catch(() => {});
    }, 800);
    return () => clearInterval(timer);
  }, [session.id, session.status]);

  const sendCode = async () => {
    if (!input.trim()) return;
    setSending(true);
    try {
      const next = await endpoints.sendAcpTerminalAuthInput(session.id, `${input.trim()}\r`);
      setSession(next);
      setInput("");
    } catch (error) {
      toastError(error);
    } finally {
      setSending(false);
    }
  };

  const handleClose = () => {
    if (session.status === "running") {
      void endpoints.cancelAcpTerminalAuth(session.id).catch(() => {});
    }
    onClose();
  };

  return (
    <Modal
      title={`${t("acp.terminal_login_title")} — ${profile.name}`}
      onClose={handleClose}
      footer={
        <>
          <button type="button" className="btn" onClick={handleClose}>{t("WorkspaceSidebar.cancel")}</button>
          {session.status === "completed" ? (
            <button type="button" className="btn primary" onClick={onCompleted}>{t("acp.probe_models")}</button>
          ) : null}
        </>
      }
    >
      <p className="small muted">{t("acp.terminal_login_hint")}</p>
      {session.urls.length > 0 ? (
        <div className="acp-terminal-urls">
          {session.urls.map((url) => (
            <a key={url} className="link-button mono" href={url} target="_blank" rel="noopener noreferrer">
              {url}
            </a>
          ))}
        </div>
      ) : null}
      <pre className="code-block mono acp-terminal-output">
        {session.output || "…"}
      </pre>
      {session.error ? <p role="alert" className="text-danger">{session.error}</p> : null}
      {session.status === "running" ? (
        <div className="acp-terminal-input-row">
          <input
            className="input mono"
            placeholder={t("acp.terminal_login_code_placeholder")}
            value={input}
            onChange={(event) => setInput(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") void sendCode();
            }}
          />
          <button
            type="button"
            className="btn primary"
            disabled={sending || !input.trim()}
            onClick={() => void sendCode()}
          >
            {t("acp.terminal_login_send")}
          </button>
        </div>
      ) : null}
    </Modal>
  );
}
