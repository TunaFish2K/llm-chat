import { useSearchNavigation } from "./useSearchNavigation";
import { Highlight } from "./Highlight";
import { useErrorState } from "../lib/error-display";
import { t, useLocale } from "../lib/i18n";
import { conversationDeleted } from "../lib/conversation-lifecycle";
import { saveDisplayPreferences } from "../lib/local-display";
import { offlineStore } from "../lib/offline-history";
import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { BookOpen, Bot, Images, MessageSquare, Settings, SquarePen, SunMoon } from "lucide-react";
import { endpoints } from "../lib/api";
import { appStore, browseOfflineBranch, refreshConversations, selectBranchImmediately, toastError } from "../lib/app-state";
import { conversationEntryTarget, listConversationFamilies, resolveConversationRoot } from "../lib/conversation-tree";
import { formatTime } from "../lib/format";
import { navigate, routes } from "../lib/router";
import { useStore } from "../lib/store";
import { Modal } from "../lib/ui";

export function ConversationSearch({
  onClose,
  onNavigate = navigate,
  onEnterReading
}: {
  onClose: () => void;
  onNavigate?: ((path: string) => void) | undefined;
  onEnterReading?: (() => void) | undefined;
}) {
  useLocale();
  const offline = useStore(offlineStore, (state) => state.offline);
  const [query, setQuery] = useState("");
  const [items, setItems] = useState<Awaited<ReturnType<typeof endpoints.searchConversations>>>([]);
  const [error, setError] = useErrorState(null);
  const [loading, setLoading] = useState(false);
  const [resolvedQuery, setResolvedQuery] = useState("");
  const trimmed = query.trim();
  const emptyMode = !trimmed;
  const resultsCurrent = resolvedQuery === trimmed;
  const input = useRef<HTMLInputElement>(null);
  const conversations = useStore(appStore, (state) => state.conversations);
  useEffect(() => { if (!window.matchMedia("(pointer: coarse)").matches) input.current?.focus(); }, []);
  useEffect(() => {
    const controller = new AbortController();
    let alive = true; setError("");
    if (!query.trim()) { setItems([]); setLoading(false); return; }
    setLoading(true);
    const timer = setTimeout(() => { void endpoints.searchConversations(query.trim(), controller.signal).then((result) => { if (alive) { setItems(result.filter((item) => !conversationDeleted(item.conversationId))); setResolvedQuery(query.trim()); } })
      .catch((cause) => { if (alive) setError(cause.message ?? t("ConversationSearch.search_failed")); }).finally(() => { if (alive) setLoading(false); }); }, 180);
    return () => { alive = false; controller.abort(); clearTimeout(timer); };
  }, [query, offline]);
  useEffect(() => {
    const remove = () => { setItems((current) => current.filter((item) => !conversationDeleted(item.conversationId))); };
    window.addEventListener("llm-chat:conversations-deleted", remove);
    return () => window.removeEventListener("llm-chat:conversations-deleted", remove);
  }, []);

  const open = async (id: string, requireSearchReady = true) => {
    if (requireSearchReady && (loading || !resultsCurrent)) return;
    if (conversationDeleted(id)) return;
    browseOfflineBranch(id); onClose(); onNavigate(routes.chat(id));
    window.dispatchEvent(new Event("llm-chat:reveal-conversation"));
    try {
      const conversation = conversations.find((item) => item.id === id);
      if (conversation) await selectBranchImmediately(resolveConversationRoot(conversation, conversations).id, id);
      void refreshConversations().catch(toastError);
    } catch (cause) { toastError(cause); }
  };

  const quickActions = useMemo(() => {
    const list: Array<{ id: string; label: string; shortcut?: string; icon: ReactNode; run: () => void }> = [
      {
        id: "cmd:new-chat",
        label: t("ConversationSearch.action_new_chat"),
        shortcut: "Alt+N",
        icon: <SquarePen size={16} aria-hidden="true" />,
        run: () => { onClose(); onNavigate(routes.chat()); }
      },
      {
        id: "cmd:toggle-theme",
        label: t("ConversationSearch.action_toggle_theme"),
        icon: <SunMoon size={16} aria-hidden="true" />,
        run: () => {
          const current = document.documentElement.dataset.theme === "light" ? "light" : "dark";
          saveDisplayPreferences({ theme: current === "light" ? "dark" : "light" });
          onClose();
        }
      },
      ...(onEnterReading ? [{
        id: "cmd:reading",
        label: t("ConversationSearch.action_reading_mode"),
        icon: <BookOpen size={16} aria-hidden="true" />,
        run: () => { onClose(); onEnterReading(); }
      }] : []),
      {
        id: "cmd:images",
        label: t("ConversationSearch.action_images"),
        icon: <Images size={16} aria-hidden="true" />,
        run: () => { onClose(); onNavigate(routes.images()); }
      },
      {
        id: "cmd:agents",
        label: t("ConversationSearch.action_agents"),
        icon: <Bot size={16} aria-hidden="true" />,
        run: () => { onClose(); onNavigate(routes.agents()); }
      },
      {
        id: "cmd:settings",
        label: t("ConversationSearch.action_settings"),
        icon: <Settings size={16} aria-hidden="true" />,
        run: () => { onClose(); onNavigate(routes.settings()); }
      }
    ];
    return list;
  }, [onClose, onNavigate, onEnterReading]);

  const recentConversations = useMemo(() => {
    if (!emptyMode) return [];
    return listConversationFamilies(conversations)
      .slice(0, 5)
      .map((family) => ({
        id: conversationEntryTarget(family.root, conversations),
        title: family.root.title || t("WorkspaceSidebar.untitled_conversation"),
        updatedAt: family.latestUpdatedAt
      }));
  }, [conversations, emptyMode]);

  const navIds = useMemo(() => (
    emptyMode
      ? [...quickActions.map((action) => action.id), ...recentConversations.map((item) => `recent:${item.id}`)]
      : items.map((item) => item.conversationId)
  ), [emptyMode, quickActions, recentConversations, items]);

  const navigation = useSearchNavigation({
    ids: navIds,
    query,
    ready: emptyMode ? true : !loading && resultsCurrent,
    onSelect: (id) => {
      if (id.startsWith("cmd:")) {
        quickActions.find((action) => action.id === id)?.run();
      } else if (id.startsWith("recent:")) {
        void open(id.slice(7), false);
      } else {
        void open(id, true);
      }
    }
  });

  return <Modal title={t("WorkspaceSidebar.search_conversations")} onClose={onClose} wide>
    <div className="conversation-search-dialog">
      <input ref={input} className="input" type="search" aria-label={t("ConversationSearch.search_conversation_titles_and_messages")} placeholder={t("ConversationSearch.search_titles_or_message_content")} maxLength={200} value={query}
        {...navigation.inputProps} onChange={(event) => setQuery(event.target.value)} />
      {offline ? <p className="hint">{t("detail.searching_records_synced_to_this_device")}</p> : null}
      {loading ? <p role="status">{t("ConversationSearch.searching")}</p> : error ? <p role="alert">{error}</p> : trimmed && !items.length ? <p>{t("ConversationSearch.no_matching_conversations")}</p> : null}
      <div id={navigation.listId} role="listbox" aria-label={t("WorkspaceSidebar.search_conversations")} className="conversation-search-results" inert={!emptyMode && (loading || !resultsCurrent) ? true : undefined} aria-busy={loading}>
        {emptyMode ? (
          <>
            <div className="conversation-search-section" aria-hidden="true">{t("ConversationSearch.quick_actions")}</div>
            {quickActions.map((action) => (
              <button
                key={action.id}
                type="button"
                data-command
                {...navigation.optionProps(action.id)}
                className="conversation-search-result"
                onClick={action.run}
              >
                {action.icon}
                <strong>{action.label}</strong>
                {action.shortcut ? <kbd>{action.shortcut}</kbd> : null}
              </button>
            ))}
            {recentConversations.length ? (
              <Fragment>
                <div className="conversation-search-section" aria-hidden="true">{t("ConversationSearch.recent_conversations")}</div>
                {recentConversations.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    data-command
                    {...navigation.optionProps(`recent:${item.id}`)}
                    className="conversation-search-result"
                    onClick={() => void open(item.id, false)}
                  >
                    <MessageSquare size={15} aria-hidden="true" />
                    <strong className="truncate">{item.title}</strong>
                    <span className="nowrap">{formatTime(item.updatedAt)}</span>
                  </button>
                ))}
              </Fragment>
            ) : null}
          </>
        ) : items.map((item) => <button {...navigation.optionProps(item.conversationId)} className="conversation-search-result" key={item.conversationId}
          onClick={() => void open(item.conversationId, true)}><strong><Highlight text={item.title} query={query} /></strong>
          <span><Highlight text={item.snippet || t("ConversationSearch.title_match")} query={query} /></span></button>)}
      </div>
      <div className="conversation-search-footer" aria-hidden="true">
        <span>{t("ConversationSearch.shortcut_hint")}</span>
      </div>
    </div>
  </Modal>;
}
