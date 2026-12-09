import { useReadingMode } from "./lib/reading-mode";
import { Presence } from "./lib/motion";
import { useAnimationDuration } from "./lib/animation-preferences";
import { HistoryRendering } from "./lib/history-rendering";
import { GlobalFileUploads } from "./components/FileUploads";
import { useErrorState } from "./lib/error-display";
import { t, useLocale, localized } from "./lib/i18n";
import { initOfflineHistory, isOffline } from "./lib/offline-history";
import { lazy, memo, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { ArrowLeft } from "lucide-react";
import { dismissBackLayer, parentRoute, requestMobileBack, useEscapeKey, useMobileBackGesture } from "./lib/mobile-navigation";
import { endpoints } from "./lib/api";
import { appStore, bootstrap, dismissToast, presentToasts, initAuthGate, refreshTaskCounts, startAppEvents, stopAppEvents, toast } from "./lib/app-state";
import type { InspectionTarget } from "./lib/inspection";
import { applyUpdate, getPwaState, initPwa, subscribePwa } from "./lib/pwa";
import { navigate, navigateAfterPaint, replaceRoute, routes, useRoute, type Route } from "./lib/router";
import { useStore } from "./lib/store";
import { useChatTypography } from "./lib/chat-typography";
import { useTheme } from "./lib/theme";
import { displayStore, useDisplayPreferences } from "./lib/local-display";
import { ErrorState, LoadingState } from "./components/ui";
import {
  AppFrame,
  LEFT_MAX,
  LEFT_MIN,
  MobileAppBar,
  MobileDrawer,
  RAIL_WIDTH,
  ResizeHandle,
  RIGHT_MAX,
  RIGHT_MIN,
  ToastStack,
  routeTitle,
  useMediaQuery,
  useStoredNumber
} from "./components/layout";
import { ChatView } from "./views/ChatView";
import { InspectorPanel, type RightDockTab } from "./views/InspectorPanel";
import { LoginView } from "./views/LoginView";
import { WorkspaceSidebar } from "./views/WorkspaceSidebar";
import { QuickTour } from "./components/QuickTour";
import { ImagePreview } from "./components/ImagePreview";
import { ConversationSearch } from "./components/ConversationSearch";
import { filePreviewStore, resetFilePreviewOnRouteChange } from "./lib/file-preview";

const FilePreviewModal = lazy(() =>
  import("./components/files/FilePreviewModal").then((module) => ({ default: module.FilePreviewModal }))
);

const AgentsView = lazy(() => import("./views/AgentsView").then((module) => ({ default: module.AgentsView })));
const AgentEditorView = lazy(() =>
  import("./views/AgentEditorView").then((module) => ({ default: module.AgentEditorView }))
);
const SettingsView = lazy(() => import("./views/SettingsView").then((module) => ({ default: module.SettingsView })));
const ImageStudioView = lazy(() => import("./views/ImageStudioView").then((module) => ({ default: module.ImageStudioView })));

/** Owns shell geometry, authentication and routing. */
export function App() {
  useLocale();
  const sourceId = useStore(appStore, state => state.sourceId);
  const auth = useStore(appStore, (state) => state.auth);
  const shell = useRef({ sourceId, key: sourceId ?? "initial" });
  if (sourceId && shell.current.sourceId && sourceId !== shell.current.sourceId) shell.current.key = sourceId;
  if (sourceId) shell.current.sourceId = sourceId;
  const settings = useStore(appStore, (state) => state.settings);
  const conversations = useStore(appStore, (state) => state.conversations);
  const agents = useStore(appStore, (state) => state.agents);
  const toasts = useStore(appStore, (state) => state.toasts);
  const route = useRoute();
  const { reading, enter: enterReading, exit: exitReading } = useReadingMode(
    route.name === "chat" && route.view === "chat" && route.conversationId ? `${sourceId}:${route.conversationId}` : null);
  const initialConversation = useRef(route.name === "chat" ? route.conversationId ?? undefined : undefined);
  const mobile = useMediaQuery("(max-width: 767px)");
  const [navDrawer, setNavDrawer] = useState(false);
  const [historyPause, setHistoryPause] = useState(0);
  const drawerExitDuration = useAnimationDuration("sidebar", "exit");
  const historyTicket = useRef(0);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [rightDockTab, setRightDockTab] = useState<RightDockTab>("inspector");
  const [inspection, setInspection] = useState<InspectionTarget | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const previewOpen = useStore(filePreviewStore, (state) => state.open);
  const previewFullscreen = useStore(filePreviewStore, (state) => state.fullscreen);
  const previewRevision = useStore(filePreviewStore, (state) => state.revision);
  const openNav = useCallback(() => setNavDrawer(true), []);
  const openSearch = useCallback(() => {
    setSearchOpen(true);
  }, []);
  const navigateFromDrawer = useCallback((path: string) => {
    const ticket = ++historyTicket.current;
    navigateAfterPaint(path, () => flushSync(() => { setHistoryPause(ticket); setNavDrawer(false); }));
  }, []);
  const finishDrawerExit = () => setHistoryPause(current => current === historyPause ? 0 : current);
  useEffect(() => {
    if (!historyPause) return;
    // A cancelled presence callback must never leave a destination waiting forever.
    const timer = setTimeout(() => setHistoryPause(current => current === historyPause ? 0 : current), drawerExitDuration + 100);
    return () => clearTimeout(timer);
  }, [historyPause, drawerExitDuration]);
  const toggleSidebar = useCallback(() => mobile ? setNavDrawer(true) : setSidebarCollapsed(value => !value), [mobile]);
  const toggleInspector = useCallback(() => {
    setInspectorOpen((open) => {
      if (open && rightDockTab !== "inspector") {
        setRightDockTab("inspector");
        return true;
      }
      if (!open) setRightDockTab("inspector");
      return !open;
    });
  }, [rightDockTab]);
  const toggleFiles = useCallback(() => {
    setInspectorOpen((open) => {
      if (open && rightDockTab !== "files") {
        setRightDockTab("files");
        return true;
      }
      if (!open) setRightDockTab("files");
      return !open;
    });
  }, [rightDockTab]);
  const inspect = useCallback((target: InspectionTarget) => {
    setInspection(target);
    setRightDockTab("inspector");
    setInspectorOpen(true);
  }, []);
  const back = () => {
    if (dismissBackLayer()) return;
    const parent = parentRoute(route);
    if (parent) navigate(parent);
    else setNavDrawer(true);
  };
  const backOffset = useMobileBackGesture(mobile && auth !== "required", back);
  useEscapeKey();
  useEffect(() => {
    if (!mobile) return;
    window.addEventListener("llm-chat:back", back);
    return () => window.removeEventListener("llm-chat:back", back);
  }, [mobile, route]);

  const [leftWidth, setLeftWidth] = useStoredNumber("llm-chat.sidebar-width", 276, LEFT_MIN, LEFT_MAX);
  const [rightWidth, setRightWidth] = useStoredNumber("llm-chat.inspector-width", 360, RIGHT_MIN, RIGHT_MAX);
  const [pwa, setPwa] = useState(getPwaState());
  const applyingUpdate = pwa.updateStatus === "applying";
  const preferencesApplied = useRef(false);
  const display = useDisplayPreferences(settings);
  const displayInitialized = useStore(displayStore, (state) => state.initialized);
  useTheme(display);
  useChatTypography(settings);

  useEffect(() => {
    const disposeAuth = initAuthGate();
    const draftWarning = () => toast("error", localized("App.cannot_save_your_draft_locally_unsent_content_may_be_lost"));
    window.addEventListener("llm-chat:draft-storage-unavailable", draftWarning);
    const unsubscribePwa = subscribePwa(setPwa);
    initPwa();
    void bootstrap(initialConversation.current);
    return () => { disposeAuth(); unsubscribePwa(); window.removeEventListener("llm-chat:draft-storage-unavailable", draftWarning); };
  }, []);

  useEffect(() => {
    // Release SSE held by workers from older releases before activating a new
    // worker. A failed update reconnects; server-side generation keeps running.
    if (auth !== "ready" || applyingUpdate) return;
    initOfflineHistory();
    startAppEvents();
    void refreshTaskCounts();
    return stopAppEvents;
  }, [auth, applyingUpdate]);

  useEffect(() => {
    const reconnect = () => void bootstrap(location.pathname.match(/^\/c\/([^/]+)/)?.[1], true).then(() => { startAppEvents(); });
    const cleared = () => { if (isOffline()) void bootstrap(); };
    window.addEventListener("llm-chat:offline-reconnected", reconnect);
    window.addEventListener("llm-chat:offline-cleared", cleared);
    return () => { window.removeEventListener("llm-chat:offline-reconnected", reconnect); window.removeEventListener("llm-chat:offline-cleared", cleared); };
  }, []);

  /* The stored sidebar preference applies once, then the session owns it. */
  useEffect(() => {
    if (!settings || !displayInitialized || preferencesApplied.current) return;
    preferencesApplied.current = true;
    setSidebarCollapsed(display.sidebarCollapsed);
  }, [settings, displayInitialized, display.sidebarCollapsed]);

  useEffect(() => {
    if (auth !== "ready" || reading) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return;
      const key = event.key.toLowerCase();
      if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && key === "k") {
        event.preventDefault();
        setNavDrawer(false);
        setSearchOpen((open) => !open);
        return;
      }
      const hasDialog = Boolean(document.querySelector('[role="dialog"][aria-modal="true"]'));
      if (hasDialog) return;
      if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && key === "e" && route.name === "chat" && route.conversationId) {
        event.preventDefault();
        toggleFiles();
        return;
      }
      if ((event.altKey && !event.metaKey && !event.ctrlKey && !event.shiftKey && key === "n") ||
          ((event.metaKey || event.ctrlKey) && event.shiftKey && !event.altKey && key === "o")) {
        event.preventDefault();
        navigate(routes.chat());
        return;
      }
      if (event.key === "/" && !event.metaKey && !event.ctrlKey && !event.altKey && route.name === "chat" && route.view === "chat") {
        const target = event.target instanceof Element ? event.target : null;
        if (target?.closest("input, textarea, select, [contenteditable='true']")) return;
        event.preventDefault();
        window.dispatchEvent(new Event("llm-chat:focus-composer"));
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [auth, reading, route.name, route.name === "chat" ? route.view : ""]);

  useEffect(() => {
    setNavDrawer(false);
    setInspection(null);
    resetFilePreviewOnRouteChange(route.name === "chat" ? route.conversationId : null);
    if (route.name !== "chat" || !route.conversationId) setInspectorOpen(false);
  }, [route]);

  useEffect(() => {
    if (!previewOpen || previewFullscreen || mobile || route.name !== "chat" || !route.conversationId) return;
    setRightDockTab("preview");
    setInspectorOpen(true);
    if (rightWidth < 460) setRightWidth(520);
  }, [previewOpen, previewFullscreen, previewRevision, mobile, route.name, route.name === "chat" ? route.conversationId : null]);

  const conversation =
    route.name === "chat" && route.conversationId
      ? conversations.find((item) => item.id === route.conversationId) ?? null
      : null;
  const showInspector = route.name === "chat" && Boolean(conversation) && inspectorOpen;
  const leftTrack = mobile || reading ? 0 : sidebarCollapsed ? RAIL_WIDTH : leftWidth;
  const rightTrack = mobile || reading || !showInspector ? 0 : rightWidth;

  if (auth === "required") return <LoginView />;

  const inspector = (
    <InspectorPanel
      hidden={reading}
      mobile={mobile}
      activeTab={rightDockTab}
      onTabChange={setRightDockTab}
      conversation={conversation}
      target={inspection}
      onClose={() => setInspectorOpen(false)}
    />
  );

  return (
    <AppFrame key={shell.current.key} reading={reading}
      left={leftTrack}
      right={rightTrack}
      sidebarCollapsed={sidebarCollapsed}
      inspectorOpen={showInspector}
    >
      {!mobile ? (
        <WorkspaceSidebar
          hidden={reading}
          route={route}
          compact={sidebarCollapsed}
          onOpenSearch={openSearch}
          onToggleCompact={() => setSidebarCollapsed((value) => !value)}
        />
      ) : null}
      {!mobile && !reading && !sidebarCollapsed ? (
        <ResizeHandle
          side="left"
          position={leftTrack}
          value={leftWidth}
          min={LEFT_MIN}
          max={LEFT_MAX}
          onChange={setLeftWidth}
        />
      ) : null}

      <main className="workspace-main">
        <ToastStack toasts={toasts} onDismiss={dismissToast} onPresentationChange={presentToasts}
          suspended={reading || (mobile && (navDrawer || showInspector))}
          updateAvailable={pwa.updateAvailable} onApplyUpdate={applyUpdate}
          updating={["checking", "downloading", "applying", "repairing"].includes(pwa.updateStatus)} updateError={pwa.updateError} />
        {route.name !== "chat" ? (
          <MobileAppBar
            title={routeTitle(route, conversations, agents)}
            onOpenNav={openNav}
            onBack={parentRoute(route) ? requestMobileBack : undefined}
            onOpenInspector={null}
          />
        ) : null}
        <Suspense fallback={<LoadingState label={t("App.loading_the_interface")} />}>
          <HistoryRendering value={historyPause === 0}><RouteView
            route={route}
            reading={reading}
            onEnterReading={enterReading}
            onExitReading={exitReading}
            mobile={mobile}
            sidebarCollapsed={sidebarCollapsed}
            onToggleSidebar={toggleSidebar}
            inspectorOpen={showInspector && rightDockTab === "inspector"}
            filesOpen={showInspector && (rightDockTab === "files" || rightDockTab === "preview")}
            onToggleFiles={toggleFiles}
            onToggleInspector={toggleInspector}
            onInspect={inspect}
          /></HistoryRendering>
        </Suspense>
      </main>

      {!mobile && showInspector ? (
        <>
          {!reading ? <ResizeHandle
            side="right"
            position={rightWidth}
            value={rightWidth}
            min={RIGHT_MIN}
            max={RIGHT_MAX}
            onChange={setRightWidth}
          /> : null}
          {inspector}
        </>
      ) : null}

      {mobile && !reading ? <Presence onExitComplete={finishDrawerExit}>{navDrawer ? (
        <MobileDrawer side="left" closeLabel={t("App.close_navigation")} onClose={() => setNavDrawer(false)}>
          <WorkspaceSidebar
            route={route}
            onClose={() => setNavDrawer(false)}
            onNavigate={navigateFromDrawer}
            onOpenSearch={openSearch}
            compact={false}
          />
        </MobileDrawer>
      ) : null}</Presence> : null}
      {mobile && !reading ? <Presence>{showInspector ? (
        <MobileDrawer side="right" closeLabel={t("App.close_inspector")} onClose={() => setInspectorOpen(false)}>
          {inspector}
        </MobileDrawer>
      ) : null}</Presence> : null}

      {mobile && !reading ? <div className="mobile-back-feedback" aria-hidden="true" data-active={backOffset > 0 || undefined}
        data-ready={backOffset >= 64 || undefined} style={{ transform: `translateX(${backOffset - 44}px)` }}><ArrowLeft size={20} /></div> : null}
      <Presence>{searchOpen ? (
        <ConversationSearch
          onClose={() => setSearchOpen(false)}
          onEnterReading={route.name === "chat" && route.view === "chat" && conversation ? enterReading : undefined}
        />
      ) : null}</Presence>
      <GlobalFileUploads />
      <QuickTour />
      <ImagePreview />
      <Suspense fallback={null}>
        <FilePreviewModal mobile={mobile} hasDock={!mobile && route.name === "chat" && Boolean(conversation)} />
      </Suspense>
    </AppFrame>
  );
}

const RouteView = memo(function RouteView({
  route,
  reading,
  onEnterReading,
  onExitReading,
  mobile,
  sidebarCollapsed,
  inspectorOpen,
  filesOpen,
  onToggleSidebar,
  onToggleFiles,
  onToggleInspector,
  onInspect
}: {
  route: Route;
  reading: boolean;
  onEnterReading: () => void;
  onExitReading: () => void;
  mobile: boolean;
  sidebarCollapsed: boolean;
  inspectorOpen: boolean;
  filesOpen: boolean;
  onToggleSidebar: () => void;
  onToggleFiles: () => void;
  onToggleInspector: () => void;
  onInspect: (target: InspectionTarget) => void;
}) {
  useLocale();
  if (route.name === "agents") {
    return (
      <section className="admin-shell">
        {route.agentId ? <AgentEditorView key={route.agentId} agentId={route.agentId} /> : <AgentsView />}
      </section>
    );
  }
  if (route.name === "settings") {
    return (
      <section className="admin-shell">
        <SettingsView section={route.section} />
      </section>
    );
  }
  if (route.name === "images") {
    return <ImageStudioView key={route.sessionId ?? "new"} sessionId={route.sessionId} mobile={mobile} />;
  }
  if (route.name === "tasks") return <LegacyTaskRedirect taskId={route.taskId} />;
  return (
    <ChatView
      reading={reading}
      onEnterReading={onEnterReading}
      onExitReading={onExitReading}
      key={route.conversationId ?? "new"}
      conversationId={route.conversationId}
      view={route.view}
      taskId={route.taskId}
      mobile={mobile}
      sidebarCollapsed={sidebarCollapsed}
      onToggleSidebar={onToggleSidebar}
      inspectorOpen={inspectorOpen}
      filesOpen={filesOpen}
      onToggleFiles={onToggleFiles}
      onToggleInspector={onToggleInspector}
      onInspect={onInspect}
      onViewChange={(view) =>
        navigate(
          view === "tasks"
            ? route.conversationId
              ? routes.conversationTasks(route.conversationId)
              : routes.chat()
            : routes.chat(route.conversationId, view)
        )
      }
    />
  );
});

/** Old `/tasks/:id` links still resolve: look the task up, then rewrite the URL. */
function LegacyTaskRedirect({ taskId }: { taskId: string | null }) {
  useLocale();
  const [error, setError] = useErrorState(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let active = true;
    if (!taskId) {
      replaceRoute(routes.chat());
      return () => {
        active = false;
      };
    }
    setError(null);
    void endpoints
      .backgroundTask(taskId)
      .then(({ task }) => {
        if (active) replaceRoute(routes.conversationTasks(task.conversationId, task.id));
      })
      .catch((cause) => {
        if (active) setError(cause instanceof Error ? cause : t("App.could_not_load_the_task"));
      });
    return () => {
      active = false;
    };
  }, [taskId, attempt]);

  return error ? (
    <ErrorState message={error} onRetry={() => setAttempt((value) => value + 1)} />
  ) : (
    <LoadingState label={t("App.opening_conversation_tasks")} />
  );
}
