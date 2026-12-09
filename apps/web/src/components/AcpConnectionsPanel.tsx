import { useEffect, useState } from "react";
import { Plus, RefreshCw, TerminalSquare } from "lucide-react";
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
import { useStore } from "../lib/store";
import { ConfirmModal, EmptyState, Field, Modal, Switch } from "../lib/ui";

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
        <div>
          <h3>{t("acp.section_title")}</h3>
          <p className="small muted">{t("acp.section_hint")}</p>
        </div>
        <div className="list-row-actions">
          <button className="btn small primary" type="button" onClick={() => setEditing("new")}>
            <Plus size={14} aria-hidden="true" />
            {t("acp.new_profile")}
          </button>
        </div>
      </header>

      {profiles.length === 0 ? (
        <EmptyState title={t("acp.no_profiles")} hint={t("acp.no_profiles_hint")} />
      ) : (
        profiles.map((profile) => {
          const caps = profile.detectedCapabilities;
          const hasTerminalAuth = Boolean(caps?.authMethods.some((item) => item.type === "terminal"));
          const probing = probingId === profile.id;
          const modelCount = caps?.configOptions?.find((opt) => opt.category === "model" || opt.id === "model")?.options.length ?? 0;

          return (
            <div className="list-row" key={profile.id}>
              <div className="list-row-content">
                <div className="list-row-title">
                  <strong>{profile.name}</strong>
                  <span className="tag">{acpPreset(profile.preset).label}</span>
                  {profile.enabled
                    ? <span className="tag ok">{t("SettingsView.enabled")}</span>
                    : <span className="tag">{t("SettingsView.disabled")}</span>}
                  {caps ? (
                    <span className="tag">
                      {caps.sshSession ? t("acp.ssh_session_yes") : t("acp.ssh_session_no")}
                    </span>
                  ) : null}
                  {modelCount > 0 ? <span className="tag ok">{modelCount} models</span> : null}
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
                  <div className="sub" style={{ color: "var(--danger)" }}>{profile.lastError}</div>
                ) : null}
              </div>
              <div className="list-row-actions">
                <button
                  type="button"
                  className="btn small"
                  disabled={probing}
                  onClick={() => void probe(profile, false)}
                >
                  <RefreshCw size={13} className={probing ? "spin" : undefined} aria-hidden="true" />
                  {probing ? t("acp.probing") : t("acp.probe")}
                </button>
                <button
                  type="button"
                  className="btn small"
                  disabled={probing}
                  onClick={() => void probe(profile, true)}
                >
                  {t("acp.probe_models")}
                </button>
                {hasTerminalAuth || !caps ? (
                  <button
                    type="button"
                    className="btn small"
                    disabled={probing}
                    onClick={() => void startTerminalAuth(profile)}
                  >
                    <TerminalSquare size={13} aria-hidden="true" />
                    {t("acp.terminal_login")}
                  </button>
                ) : null}
                <button type="button" className="btn small" onClick={() => setEditing(profile)}>
                  {t("SettingsView.edit")}
                </button>
                <button type="button" className="btn small danger" onClick={() => setDeleting(profile)}>
                  {t("WorkspaceSidebar.delete_2")}
                </button>
              </div>
            </div>
          );
        })
      )}

      {editing ? (
        <AcpProfileEditor
          profile={editing === "new" ? null : editing}
          onClose={() => setEditing(null)}
        />
      ) : null}

      {deleting ? (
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
      ) : null}

      {authModal ? (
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
      ) : null}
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
  const [envText, setEnvText] = useState("");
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
      const envLines = envText.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
      for (const line of envLines) {
        const idx = line.indexOf("=");
        if (idx <= 0) throw new Error(`Invalid environment variable entry: ${line}`);
        envEntries[line.slice(0, idx).trim()] = line.slice(idx + 1);
      }

      if (profile) {
        await endpoints.updateAcpProfile(profile.id, {
          name: name.trim(),
          preset,
          command: command.trim(),
          args,
          enabled,
          ...(envLines.length > 0 ? { env: envEntries } : {})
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
      {error ? <p role="alert" style={{ color: "var(--danger)" }}>{error}</p> : null}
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
        htmlFor="acp-env"
        hint={profile && profile.envNames.length > 0 ? `Existing: ${profile.envNames.join(", ")}` : undefined}
      >
        <textarea
          id="acp-env"
          className="textarea mono"
          rows={3}
          placeholder="KEY=VALUE"
          value={envText}
          onChange={(event) => setEnvText(event.target.value)}
        />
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
        <div className="field">
          {session.urls.map((url) => (
            <div key={url} style={{ marginBottom: 4 }}>
              <a className="link-button mono" href={url} target="_blank" rel="noopener noreferrer">
                {url}
              </a>
            </div>
          ))}
        </div>
      ) : null}
      <pre className="code-block mono" style={{ maxHeight: 240, overflow: "auto", whiteSpace: "pre-wrap" }}>
        {session.output || "…"}
      </pre>
      {session.error ? <p role="alert" style={{ color: "var(--danger)" }}>{session.error}</p> : null}
      {session.status === "running" ? (
        <div className="inline-row" style={{ display: "flex", gap: 8, marginTop: 10 }}>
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
