import { useSearchNavigation } from "../useSearchNavigation";
import { PopoverLayer } from "../../lib/motion";
import { t, useLocale } from "../../lib/i18n";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { Popover } from "radix-ui";
import { Bot, Check, Search, X } from "lucide-react";
import { agentRuntime, type AgentSummaryDto } from "@llm-chat/contracts";
import { ChannelImg, useChannelAssetUrl } from "../ChannelImg";

function AgentAvatar({ agent }: { agent: AgentSummaryDto | undefined }) {
  useLocale();
  const [failed, setFailed] = useState(false);
  useEffect(() => setFailed(false), [agent?.id, agent?.updatedAt]);
  return <span className="agent-picker-avatar" aria-hidden="true">
    {agent?.hasAvatar && !failed
      ? <ChannelImg src={`/api/agents/${agent.id}/avatar?t=${agent.updatedAt}`} alt="" onError={() => setFailed(true)} />
      : <Bot size={18} />}
  </span>;
}

export function AgentPicker({ agents, value, disabled, onChange, menuItem = false, title }: {
  agents: AgentSummaryDto[]; value: string; disabled: boolean; onChange: (id: string) => void;
  menuItem?: boolean; title?: string | undefined;
}) {
  useLocale();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [avatarFailed, setAvatarFailed] = useState(false);
  const clipId = useId();
  const search = useRef<HTMLInputElement>(null);
  const selected = agents.find((agent) => agent.id === value);
  const triggerAvatarUrl = useChannelAssetUrl(selected?.hasAvatar ? `/api/agents/${selected.id}/avatar?t=${selected.updatedAt}` : undefined);
  useEffect(() => { setAvatarFailed(false); }, [selected?.id, selected?.updatedAt]);
  const matches = useMemo(() => {
    const normalized = query.trim().toLocaleLowerCase();
    return agents.filter((agent) => `${agent.name}\n${agent.description}`.toLocaleLowerCase().includes(normalized));
  }, [agents, query]);
  const navigation = useSearchNavigation({ ids: matches.map(agent => agent.id), query, open,
    selectedId: value, onSelect: id => { setOpen(false); if (id !== value) onChange(id); } });
  useEffect(() => { setOpen(false); }, [value, disabled]);
  const triggerIcon = selected?.hasAvatar && !avatarFailed ? (
    <svg width={26} height={26} viewBox="0 0 26 26" aria-hidden="true" className="agent-trigger-avatar">
      <defs>
        <clipPath id={clipId}><rect x="1" y="1" width="24" height="24" rx="7" /></clipPath>
      </defs>
      <image
        href={triggerAvatarUrl}
        x="1" y="1" width="24" height="24"
        preserveAspectRatio="xMidYMid slice"
        clipPath={`url(#${clipId})`}
        onError={() => setAvatarFailed(true)}
      />
      <rect x="1" y="1" width="24" height="24" rx="7" fill="none" stroke="currentColor" strokeOpacity="0.24" strokeWidth="1" />
    </svg>
  ) : <Bot size={26} aria-hidden="true" />;
  return <Popover.Root open={open} onOpenChange={(next) => { setOpen(next); if (next) setQuery(""); }}>
    <Popover.Trigger asChild>
      <button type="button" className={menuItem ? "agent-menu-item" : "chip composer-agent-select agent-trigger"} aria-label={t("AgentPicker.select_agent")}
        title={title ?? selected?.name ?? t("AgentPicker.select_agent")} disabled={disabled || !agents.length}>
        {triggerIcon}
        {menuItem ? <span><strong>Agent</strong><small>{selected?.name ?? t("Composer.not_selected")}</small></span> : null}
      </button>
    </Popover.Trigger>
    <Popover.Portal><Popover.Content className="picker-popover agent-popover" aria-label={t("AgentPicker.agent_selection")} side="top" align="start" sideOffset={10}
      inert={!open ? true : undefined} aria-hidden={!open || undefined}
      onOpenAutoFocus={(event) => {
        event.preventDefault();
        if (!window.matchMedia("(hover: none) and (pointer: coarse)").matches) search.current?.focus({ preventScroll: true });
      }}><PopoverLayer open={open} onClose={() => setOpen(false)} />
      <header><div><strong>Agent</strong><span>{t("AgentPicker.choose_a_conversation_assistant")}</span></div>
        <button type="button" className="icon-button" aria-label={t("AgentPicker.close_agent_picker")} onClick={() => { setOpen(false); }}><X size={15} /></button>
      </header>
      <label className="search-field"><Search size={15} aria-hidden="true" />
        <input {...navigation.inputProps} ref={search} type="search" aria-label={t("AgentPicker.search_agents")} placeholder={t("AgentPicker.search_names_or_descriptions")} value={query} onChange={(event) => setQuery(event.target.value)} />
      </label>
      <div className="picker-list" id={navigation.listId} role="listbox" aria-label={t("AgentPicker.agent_selection")}>
        {matches.map((agent) => <button {...navigation.optionProps(agent.id)} aria-selected={agent.id === value} type="button" className="model-option agent-option" key={agent.id}
          aria-label={agent.name} aria-pressed={agent.id === value} data-selected={agent.id === value || undefined}
          onClick={() => { setOpen(false); if (agent.id !== value) onChange(agent.id); }}>
          <AgentAvatar agent={agent} />
          <span>
            <span className="agent-option-title">
              <strong>{agent.name}</strong>
              {agentRuntime(agent.execution) === "acp" ? <span className="meta">ACP</span> : null}
            </span>
            {agent.description ? <small>{agent.description}</small> : null}
          </span>
          {agent.id === value ? <Check size={15} aria-hidden="true" /> : null}
        </button>)}
        {!matches.length ? <div className="picker-empty">{t("AgentPicker.no_matching_agents")}</div> : null}
      </div>
    </Popover.Content></Popover.Portal>
  </Popover.Root>;
}
