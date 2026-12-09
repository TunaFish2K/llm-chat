import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowDownWideNarrow,
  ChevronDown,
  ChevronRight,
  Eye,
  EyeOff,
  LoaderCircle,
  RefreshCw,
  Search,
  X
} from "lucide-react";
import type {
  ConversationDto,
  FileAssetDto,
  MessageDto,
  WorkspaceFileEntryDto,
  WorkspaceFileSort
} from "@llm-chat/contracts";
import { endpoints } from "../../lib/api";
import { appStore } from "../../lib/app-state";
import { useErrorState } from "../../lib/error-display";
import {
  activePreviewItem,
  filePreviewStore,
  openAssetFilePreview,
  openWorkspaceFilePreview
} from "../../lib/file-preview";
import { formatBytes } from "../../lib/format";
import { t, useLocale } from "../../lib/i18n";
import { useStore } from "../../lib/store";
import { EmptyState, ErrorState } from "../ui";
import { FileKindIcon } from "./file-icons";

const EMPTY_MESSAGES: MessageDto[] = [];
const SORT_ORDER: WorkspaceFileSort[] = ["name", "modified", "size"];

interface FlatTreeNode {
  entry: WorkspaceFileEntryDto;
  depth: number;
}

export function WorkspaceFilesPanel({
  conversation,
  mobile = false,
  onAfterSelect
}: {
  conversation: ConversationDto | null;
  mobile?: boolean;
  onAfterSelect?: (() => void) | undefined;
}) {
  useLocale();
  const messages = useStore(appStore, (state) =>
    conversation ? state.messages[conversation.id] ?? EMPTY_MESSAGES : EMPTY_MESSAGES
  );
  const activeItem = useStore(filePreviewStore, (state) => activePreviewItem(state));
  const hasWorkspace = Boolean(conversation?.workspacePath);

  const [section, setSection] = useState<"workspace" | "chat">(hasWorkspace ? "workspace" : "chat");
  const [sort, setSort] = useState<WorkspaceFileSort>("name");
  const [includeHidden, setIncludeHidden] = useState(false);
  const [query, setQuery] = useState("");
  const [rootLabel, setRootLabel] = useState("");
  const [dirs, setDirs] = useState<Record<string, WorkspaceFileEntryDto[]>>({});
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set(["."]));
  const [loadingPaths, setLoadingPaths] = useState<Set<string>>(() => new Set());
  const [searchResults, setSearchResults] = useState<WorkspaceFileEntryDto[] | null>(null);
  const [searchTruncated, setSearchTruncated] = useState(false);
  const [searching, setSearching] = useState(false);
  const [error, setError] = useErrorState(null);
  const searchAbort = useRef<AbortController | null>(null);

  useEffect(() => {
    setSection(conversation?.workspacePath ? "workspace" : "chat");
    setDirs({});
    setExpanded(new Set(["."]));
    setQuery("");
    setSearchResults(null);
    setError(null);
  }, [conversation?.id, conversation?.workspacePath]);

  const conversationAssets = useMemo<FileAssetDto[]>(() => {
    const seen = new Set<string>();
    const list: FileAssetDto[] = [];
    const push = (asset: FileAssetDto) => {
      if (seen.has(asset.id)) return;
      seen.add(asset.id);
      list.push(asset);
    };
    for (const msg of messages) {
      for (const att of msg.attachments) push(att);
      if (msg.imageGenerationJob?.outputAssets) {
        for (const out of msg.imageGenerationJob.outputAssets) push(out);
      }
      for (const gen of msg.generations) {
        for (const call of gen.toolCalls) {
          for (const art of call.artifacts) push(art);
        }
      }
    }
    return list.reverse();
  }, [messages]);

  const loadDirectory = useCallback(
    async (dirPath: string) => {
      if (!conversation?.workspacePath) return;
      setLoadingPaths((prev) => new Set(prev).add(dirPath));
      if (dirPath === ".") setError(null);
      try {
        const res = await endpoints.listWorkspaceFiles(conversation.id, {
          path: dirPath,
          scope: "project",
          includeHidden,
          sort
        });
        if (dirPath === ".") setRootLabel(res.rootLabel);
        setDirs((prev) => ({ ...prev, [dirPath]: res.entries }));
      } catch (cause) {
        if (dirPath === ".") setError(cause instanceof Error ? cause : t("WorkspaceFiles.load_failed"));
      } finally {
        setLoadingPaths((prev) => {
          const next = new Set(prev);
          next.delete(dirPath);
          return next;
        });
      }
    },
    [conversation?.id, conversation?.workspacePath, includeHidden, sort]
  );

  useEffect(() => {
    if (!conversation?.workspacePath || section !== "workspace") return;
    void loadDirectory(".");
  }, [conversation?.id, conversation?.workspacePath, includeHidden, sort, section, loadDirectory]);

  const refresh = () => {
    if (!conversation?.workspacePath) return;
    const targets = [...expanded];
    setDirs({});
    for (const dirPath of targets) void loadDirectory(dirPath);
  };

  useEffect(() => {
    searchAbort.current?.abort();
    const trimmed = query.trim();
    if (!trimmed || !conversation?.workspacePath || section !== "workspace") {
      setSearchResults(null);
      setSearchTruncated(false);
      setSearching(false);
      return;
    }
    const controller = new AbortController();
    searchAbort.current = controller;
    setSearching(true);
    const timer = setTimeout(() => {
      void endpoints
        .searchWorkspaceFiles(conversation.id, trimmed, { scope: "project", includeHidden }, controller.signal)
        .then((res) => {
          if (controller.signal.aborted) return;
          setSearchResults(res.entries);
          setSearchTruncated(res.truncated);
          setSearching(false);
        })
        .catch(() => {
          if (!controller.signal.aborted) setSearching(false);
        });
    }, 240);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [query, conversation?.id, conversation?.workspacePath, includeHidden, section]);

  const flatNodes = useMemo<FlatTreeNode[]>(() => {
    const out: FlatTreeNode[] = [];
    const walk = (dirPath: string, depth: number) => {
      const children = dirs[dirPath];
      if (!children) return;
      for (const entry of children) {
        out.push({ entry, depth });
        if (entry.kind === "directory" && expanded.has(entry.path)) {
          walk(entry.path, depth + 1);
        }
      }
    };
    walk(".", 0);
    return out;
  }, [dirs, expanded]);

  const filteredChatAssets = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return conversationAssets;
    return conversationAssets.filter((a) => a.fileName.toLowerCase().includes(needle));
  }, [conversationAssets, query]);

  const toggleDir = (entry: WorkspaceFileEntryDto) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(entry.path)) {
        next.delete(entry.path);
      } else {
        next.add(entry.path);
        if (!dirs[entry.path]) void loadDirectory(entry.path);
      }
      return next;
    });
  };

  const openWorkspaceEntry = (entry: WorkspaceFileEntryDto, siblings: WorkspaceFileEntryDto[]) => {
    if (!conversation) return;
    const filesOnly = siblings.filter((item) => item.kind === "file");
    openWorkspaceFilePreview(conversation.id, entry.path, {
      scope: "project",
      siblings: filesOnly.map((item) => ({
        path: item.path,
        name: item.name,
        size: item.size,
        previewKind: item.previewKind
      })),
      fullscreen: mobile
    });
    onAfterSelect?.();
  };

  const openChatAsset = (asset: FileAssetDto) => {
    openAssetFilePreview(asset, filteredChatAssets, { fullscreen: mobile });
    onAfterSelect?.();
  };

  const cycleSort = () => {
    const idx = SORT_ORDER.indexOf(sort);
    setSort(SORT_ORDER[(idx + 1) % SORT_ORDER.length]!);
  };

  const sortLabel =
    sort === "modified"
      ? t("WorkspaceFiles.sort_modified")
      : sort === "size"
        ? t("WorkspaceFiles.sort_size")
        : t("WorkspaceFiles.sort_name");

  const activeWsPath =
    activeItem?.source.kind === "workspace" && activeItem.source.conversationId === conversation?.id
      ? activeItem.source.path
      : null;
  const activeAssetId = activeItem?.source.kind === "asset" ? activeItem.source.assetId : null;

  return (
    <div className="ws-files-panel">
      <div className="ws-files-toolbar">
        <div className="ws-files-search">
          <Search size={14} className="ws-files-search-icon" aria-hidden="true" />
          <input
            type="search"
            className="ws-files-search-input"
            placeholder={t("WorkspaceFiles.search_placeholder")}
            aria-label={t("WorkspaceFiles.search_placeholder")}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
          {query ? (
            <button
              type="button"
              className="ws-files-search-clear"
              onClick={() => setQuery("")}
              aria-label={t("FilePreview.close")}
            >
              <X size={13} />
            </button>
          ) : null}
        </div>
        {hasWorkspace && section === "workspace" ? (
          <div className="ws-files-actions">
            <button
              type="button"
              className="icon-button"
              onClick={cycleSort}
              title={sortLabel}
              aria-label={sortLabel}
            >
              <ArrowDownWideNarrow size={15} />
            </button>
            <button
              type="button"
              className="icon-button"
              aria-pressed={includeHidden}
              onClick={() => setIncludeHidden((v) => !v)}
              title={includeHidden ? t("WorkspaceFiles.hide_hidden") : t("WorkspaceFiles.show_hidden")}
              aria-label={includeHidden ? t("WorkspaceFiles.hide_hidden") : t("WorkspaceFiles.show_hidden")}
            >
              {includeHidden ? <Eye size={15} /> : <EyeOff size={15} />}
            </button>
            <button
              type="button"
              className="icon-button"
              onClick={refresh}
              title={t("WorkspaceFiles.refresh")}
              aria-label={t("WorkspaceFiles.refresh")}
            >
              <RefreshCw size={15} className={loadingPaths.has(".") ? "spin" : undefined} />
            </button>
          </div>
        ) : null}
      </div>

      {hasWorkspace ? (
        <div className="ws-files-scope-bar">
          <div className="segmented" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={section === "workspace"}
              onClick={() => setSection("workspace")}
              title={conversation?.workspacePath ?? undefined}
            >
              {rootLabel ? `${t("WorkspaceFiles.workspace_section")} · ${rootLabel}` : t("WorkspaceFiles.workspace_section")}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={section === "chat"}
              onClick={() => setSection("chat")}
            >
              {t("WorkspaceFiles.conversation_files_count", { value1: conversationAssets.length })}
            </button>
          </div>
        </div>
      ) : null}

      <div className="ws-files-list">
        {section === "workspace" && hasWorkspace ? (
          error ? (
            <ErrorState message={error} onRetry={() => void loadDirectory(".")} />
          ) : searchResults !== null ? (
            <>
              {searching ? (
                <div className="ws-files-status">
                  <LoaderCircle size={14} className="spin" />
                  <span>{t("FilePreview.loading")}</span>
                </div>
              ) : null}
              {searchResults.length === 0 && !searching ? (
                <EmptyState title={t("WorkspaceFiles.no_matches")} />
              ) : (
                <>
                  {searchResults.map((entry) => (
                    <button
                      key={entry.path}
                      type="button"
                      className="ws-file-row"
                      data-active={activeWsPath === entry.path ? "true" : undefined}
                      onClick={() => openWorkspaceEntry(entry, searchResults)}
                      title={entry.path}
                    >
                      <FileKindIcon fileName={entry.name} previewKind={entry.previewKind} size={15} />
                      <span className="ws-file-row-text">
                        <span className="ws-file-row-name">{entry.name}</span>
                        {entry.path !== entry.name ? (
                          <span className="ws-file-row-path">{entry.path.slice(0, entry.path.length - entry.name.length - 1)}</span>
                        ) : null}
                      </span>
                      <span className="meta">{formatBytes(entry.size)}</span>
                    </button>
                  ))}
                  {searchTruncated ? (
                    <p className="ws-files-hint meta">{t("WorkspaceFiles.search_truncated")}</p>
                  ) : null}
                </>
              )}
            </>
          ) : loadingPaths.has(".") && flatNodes.length === 0 ? (
            <div className="ws-files-status">
              <LoaderCircle size={15} className="spin" />
              <span>{t("FilePreview.loading")}</span>
            </div>
          ) : flatNodes.length === 0 ? (
            <EmptyState title={t("WorkspaceFiles.empty_directory")} />
          ) : (
            flatNodes.map(({ entry, depth }) => {
              const isDir = entry.kind === "directory";
              const isOpen = isDir && expanded.has(entry.path);
              const isLoading = isDir && loadingPaths.has(entry.path);
              const isActive = !isDir && activeWsPath === entry.path;
              const parentPath = entry.path.includes("/")
                ? entry.path.slice(0, entry.path.lastIndexOf("/"))
                : ".";
              return (
                <button
                  key={entry.path}
                  type="button"
                  className="ws-file-row"
                  data-directory={isDir || undefined}
                  data-active={isActive ? "true" : undefined}
                  style={{ paddingLeft: `${10 + depth * 14}px` }}
                  onClick={() => (isDir ? toggleDir(entry) : openWorkspaceEntry(entry, dirs[parentPath] ?? []))}
                  title={entry.path}
                >
                  <span className="ws-file-chevron" aria-hidden="true">
                    {isDir ? (
                      isLoading ? (
                        <LoaderCircle size={12} className="spin" />
                      ) : isOpen ? (
                        <ChevronDown size={13} />
                      ) : (
                        <ChevronRight size={13} />
                      )
                    ) : null}
                  </span>
                  <FileKindIcon fileName={entry.name} previewKind={entry.previewKind} directory={isDir} open={isOpen} size={15} />
                  <span className="ws-file-row-name">{entry.name}</span>
                  {!isDir ? <span className="meta">{formatBytes(entry.size)}</span> : null}
                </button>
              );
            })
          )
        ) : (
          <>
            {!hasWorkspace ? (
              <p className="ws-files-banner">
                <strong>{t("WorkspaceFiles.no_workspace")}</strong>
                <span>{t("WorkspaceFiles.no_workspace_hint")}</span>
              </p>
            ) : null}
            {filteredChatAssets.length === 0 ? (
              <EmptyState title={query ? t("WorkspaceFiles.no_matches") : t("WorkspaceFiles.no_conversation_files")} />
            ) : (
              filteredChatAssets.map((asset) => (
                <button
                  key={asset.id}
                  type="button"
                  className="ws-file-row"
                  data-active={activeAssetId === asset.id ? "true" : undefined}
                  onClick={() => openChatAsset(asset)}
                  title={asset.fileName}
                >
                  <FileKindIcon fileName={asset.fileName} size={15} />
                  <span className="ws-file-row-name">{asset.fileName}</span>
                  <span className="meta">{formatBytes(asset.byteSize)}</span>
                </button>
              ))
            )}
          </>
        )}
      </div>
    </div>
  );
}
