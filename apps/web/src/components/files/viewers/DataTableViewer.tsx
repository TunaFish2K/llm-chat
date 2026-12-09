import {
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Copy,
  Search,
  X
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import type {
  FilePreviewMetaDto,
  FilePreviewSource,
  FilePreviewTableCellDto,
  FilePreviewTableDto,
  FilePreviewTextDto
} from "@llm-chat/contracts";
import { endpoints } from "../../../lib/api";
import { toastError } from "../../../lib/app-state";
import { useErrorState } from "../../../lib/error-display";
import { t, useLocale } from "../../../lib/i18n";
import { ErrorState, LoadingState } from "../../ui";
import { CodeViewer } from "./CodeViewer";

const ROW_PAGE_SIZE = 200;

export function DataTableViewer({
  source,
  meta,
  compact = false
}: {
  source: FilePreviewSource;
  meta: FilePreviewMetaDto;
  compact?: boolean;
}) {
  if (meta.previewKind === "json") {
    return <JsonTreeViewer source={source} meta={meta} compact={compact} />;
  }
  return <SpreadsheetViewer source={source} meta={meta} compact={compact} />;
}

function SpreadsheetViewer({
  source,
  meta,
  compact
}: {
  source: FilePreviewSource;
  meta: FilePreviewMetaDto;
  compact: boolean;
}) {
  useLocale();
  const [view, setView] = useState<"table" | "source">("table");
  const [sheet, setSheet] = useState<string | undefined>(undefined);
  const [rowOffset, setRowOffset] = useState(0);
  const [query, setQuery] = useState("");
  const [data, setData] = useState<FilePreviewTableDto | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useErrorState(null);
  const [selectedCell, setSelectedCell] = useState<{
    coord: string;
    cell: FilePreviewTableCellDto;
  } | null>(null);
  const [copied, setCopied] = useState(false);

  const sourceKey = JSON.stringify(source);

  const load = useCallback(
    async (opts: { sheet?: string; rowOffset?: number; q?: string }) => {
      setLoading(true);
      setError(null);
      try {
        const res = await endpoints.previewTable(source, {
          ...(opts.sheet ? { sheet: opts.sheet } : {}),
          rowOffset: opts.rowOffset ?? 0,
          rowLimit: ROW_PAGE_SIZE,
          colOffset: 0,
          colLimit: 50,
          ...(opts.q?.trim() ? { q: opts.q.trim() } : {})
        });
        setData(res);
      } catch (cause) {
        setError(cause instanceof Error ? cause : t("FilePreview.load_failed"));
      } finally {
        setLoading(false);
      }
    },
    [sourceKey]
  );

  useEffect(() => {
    setView("table");
    setSheet(undefined);
    setRowOffset(0);
    setQuery("");
    setSelectedCell(null);
    void load({});
  }, [sourceKey, meta.revision, load]);

  const switchSheet = (nextSheet: string) => {
    setSheet(nextSheet);
    setRowOffset(0);
    setSelectedCell(null);
    void load({ sheet: nextSheet, rowOffset: 0, q: query });
  };

  const changePage = (nextOffset: number) => {
    const clamped = Math.max(0, nextOffset);
    setRowOffset(clamped);
    setSelectedCell(null);
    void load({ ...(sheet ? { sheet } : {}), rowOffset: clamped, q: query });
  };

  const submitSearch = (event: React.FormEvent) => {
    event.preventDefault();
    void load({ ...(sheet ? { sheet } : {}), rowOffset: 0, q: query });
    setRowOffset(0);
  };

  const matchSet = useMemo(() => {
    const set = new Set<string>();
    if (data?.searchMatches) {
      for (const m of data.searchMatches) set.add(`${m.row}:${m.col}`);
    }
    return set;
  }, [data?.searchMatches]);

  if (view === "source" && meta.canViewSource) {
    return (
      <div className="fp-dual-shell">
        <div className="fp-subbar">
          <div className="segmented" role="tablist">
            <button type="button" role="tab" aria-selected={false} onClick={() => setView("table")}>
              {t("FilePreview.mode_table")}
            </button>
            <button type="button" role="tab" aria-selected={true} onClick={() => setView("source")}>
              {t("FilePreview.mode_source")}
            </button>
          </div>
        </div>
        <div className="fp-retained-layer">
          <CodeViewer source={source} meta={meta} compact={compact} />
        </div>
      </div>
    );
  }

  return (
    <div className="fp-table-shell">
      <div className="fp-subbar">
        <form className="fp-table-search" onSubmit={submitSearch}>
          <Search size={13} aria-hidden="true" />
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t("FilePreview.table_search_placeholder")}
            aria-label={t("FilePreview.table_search_placeholder")}
          />
          {query ? (
            <button
              type="button"
              className="ws-files-search-clear"
              onClick={() => {
                setQuery("");
                void load({ ...(sheet ? { sheet } : {}), rowOffset: 0 });
              }}
              aria-label={t("FilePreview.close")}
            >
              <X size={12} />
            </button>
          ) : null}
        </form>

        <div className="fp-subbar-actions">
          {data ? (
            <div className="fp-table-pager">
              <button
                type="button"
                className="icon-button"
                disabled={rowOffset <= 0 || loading}
                onClick={() => changePage(rowOffset - ROW_PAGE_SIZE)}
                aria-label={t("FilePreview.table_prev_page")}
              >
                <ChevronLeft size={14} />
              </button>
              <span className="meta">
                {data.totalRows === 0
                  ? "0"
                  : compact
                    ? `${rowOffset + 1}–${Math.min(data.totalRows, rowOffset + data.rows.length)}/${data.totalRows}`
                    : t("FilePreview.table_rows_range", {
                        value1: rowOffset + 1,
                        value2: Math.min(data.totalRows, rowOffset + data.rows.length),
                        value3: data.totalRows
                      })}
              </span>
              <button
                type="button"
                className="icon-button"
                disabled={rowOffset + data.rows.length >= data.totalRows || loading}
                onClick={() => changePage(rowOffset + ROW_PAGE_SIZE)}
                aria-label={t("FilePreview.table_next_page")}
              >
                <ChevronRight size={14} />
              </button>
            </div>
          ) : null}

          {meta.canViewSource ? (
            <div className="segmented" role="tablist">
              <button type="button" role="tab" aria-selected={true} onClick={() => setView("table")}>
                {t("FilePreview.mode_table")}
              </button>
              <button type="button" role="tab" aria-selected={false} onClick={() => setView("source")}>
                {t("FilePreview.mode_source")}
              </button>
            </div>
          ) : null}
        </div>
      </div>

      {loading && !data ? (
        <LoadingState label={t("FilePreview.loading")} />
      ) : error ? (
        <ErrorState message={error} onRetry={() => void load({ ...(sheet ? { sheet } : {}), rowOffset, q: query })} />
      ) : data ? (
        <>
          <div className="fp-table-scroll">
            <table className="fp-grid-table">
              <thead>
                <tr>
                  <th className="fp-grid-rownum" aria-hidden="true">#</th>
                  {data.headers.map((header, ci) => (
                    <th key={ci}>{header}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {data.rows.map((row, ri) => {
                  const absRow = data.rowOffset + ri;
                  return (
                    <tr key={absRow}>
                      <td className="fp-grid-rownum">{absRow + 1}</td>
                      {row.map((cell, ci) => {
                        const absCol = data.colOffset + ci;
                        const coord = `${data.headers[ci] ?? ci + 1}${absRow + 1}`;
                        const isSelected = selectedCell?.coord === coord;
                        const isMatch = matchSet.has(`${absRow}:${absCol}`);
                        return (
                          <td
                            key={ci}
                            data-type={cell.type}
                            data-selected={isSelected || undefined}
                            data-match={isMatch || undefined}
                            title={cell.truncated ? t("FilePreview.table_truncated_note") : cell.display}
                            onClick={() => setSelectedCell({ coord, cell })}
                          >
                            {cell.display}
                          </td>
                        );
                      })}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          {selectedCell ? (
            <div className="fp-cell-inspector">
              <div className="fp-cell-inspector-head">
                <strong className="mono">{selectedCell.coord}</strong>
                {selectedCell.cell.type ? <span className="meta">{selectedCell.cell.type}</span> : null}
                {selectedCell.cell.formula ? (
                  <span className="meta mono">={selectedCell.cell.formula}</span>
                ) : null}
                <button
                  type="button"
                  className="icon-button"
                  onClick={() => {
                    const value = selectedCell.cell.raw !== undefined && selectedCell.cell.raw !== null
                      ? String(selectedCell.cell.raw)
                      : selectedCell.cell.display;
                    void navigator.clipboard?.writeText(value).then(() => {
                      setCopied(true);
                      setTimeout(() => setCopied(false), 1500);
                    }).catch(toastError);
                  }}
                  title={copied ? t("FilePreview.copied") : t("FilePreview.copy_value")}
                  aria-label={t("FilePreview.copy_value")}
                >
                  {copied ? <Check size={14} /> : <Copy size={14} />}
                </button>
                <button
                  type="button"
                  className="icon-button"
                  onClick={() => setSelectedCell(null)}
                  aria-label={t("FilePreview.close")}
                >
                  <X size={14} />
                </button>
              </div>
              <pre className="fp-cell-inspector-value">
                {selectedCell.cell.truncated && selectedCell.cell.raw !== undefined
                  ? String(selectedCell.cell.raw)
                  : selectedCell.cell.display || "—"}
              </pre>
            </div>
          ) : null}

          {data.sheets.length > 1 ? (
            <div className="fp-sheet-tabs" role="tablist">
              {data.sheets.map((name) => (
                <button
                  key={name}
                  type="button"
                  role="tab"
                  aria-selected={data.activeSheet === name}
                  onClick={() => switchSheet(name)}
                >
                  {name}
                </button>
              ))}
            </div>
          ) : null}
        </>
      ) : null}
    </div>
  );
}

/* JSON Tree + Source dual viewer ----------------------------------------- */

function JsonTreeViewer({
  source,
  meta,
  compact
}: {
  source: FilePreviewSource;
  meta: FilePreviewMetaDto;
  compact: boolean;
}) {
  useLocale();
  const [view, setView] = useState<"tree" | "source">("tree");
  const [textData, setTextData] = useState<FilePreviewTextDto | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useErrorState(null);
  const [defaultDepth, setDefaultDepth] = useState(2);
  const [treeKey, setTreeKey] = useState(0);
  const sourceKey = JSON.stringify(source);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await endpoints.previewText(source);
      setTextData(res);
    } catch (cause) {
      setError(cause instanceof Error ? cause : t("FilePreview.load_failed"));
    } finally {
      setLoading(false);
    }
  }, [sourceKey]);

  useEffect(() => {
    void load();
  }, [sourceKey, meta.revision, load]);

  const parsed = useMemo(() => {
    if (!textData || textData.truncated) return { ok: false as const, value: null };
    try {
      return { ok: true as const, value: JSON.parse(textData.lines.join("\n")) as unknown };
    } catch {
      return { ok: false as const, value: null };
    }
  }, [textData]);

  if (loading) return <LoadingState label={t("FilePreview.loading")} />;
  if (error) return <ErrorState message={error} onRetry={() => void load()} />;
  if (!textData) return null;

  const effectiveView = parsed.ok ? view : "source";

  return (
    <div className="fp-dual-shell">
      <div className="fp-subbar">
        {parsed.ok ? (
          <div className="segmented" role="tablist">
            <button type="button" role="tab" aria-selected={effectiveView === "tree"} onClick={() => setView("tree")}>
              {t("FilePreview.mode_tree")}
            </button>
            <button type="button" role="tab" aria-selected={effectiveView === "source"} onClick={() => setView("source")}>
              {t("FilePreview.mode_source")}
            </button>
          </div>
        ) : (
          <span className="meta">JSON</span>
        )}
        {effectiveView === "tree" ? (
          <div className="fp-subbar-actions">
            <button
              type="button"
              className="btn small ghost"
              onClick={() => { setDefaultDepth(20); setTreeKey((k) => k + 1); }}
            >
              {t("FilePreview.json_expand_all")}
            </button>
            <button
              type="button"
              className="btn small ghost"
              onClick={() => { setDefaultDepth(1); setTreeKey((k) => k + 1); }}
            >
              {t("FilePreview.json_collapse_all")}
            </button>
          </div>
        ) : null}
      </div>

      {effectiveView === "tree" ? (
        <div className="fp-json-scroll" key={treeKey}>
          <JsonNode label={null} value={parsed.value} depth={0} defaultDepth={defaultDepth} path="$" />
        </div>
      ) : (
        <div className="fp-retained-layer">
          <CodeViewer source={source} meta={meta} initialData={textData} compact={compact} />
        </div>
      )}
    </div>
  );
}

function JsonNode({
  label,
  value,
  depth,
  defaultDepth,
  path
}: {
  label: string | null;
  value: unknown;
  depth: number;
  defaultDepth: number;
  path: string;
}) {
  const [open, setOpen] = useState(depth < defaultDepth);
  const isArray = Array.isArray(value);
  const isObject = value !== null && typeof value === "object";

  if (!isObject) {
    const kind = value === null ? "null" : typeof value;
    const formatted = typeof value === "string" ? JSON.stringify(value) : String(value);
    return (
      <div className="fp-json-leaf" style={{ paddingLeft: `${depth * 16}px` }}>
        {label !== null ? <span className="fp-json-key">{label}: </span> : null}
        <span className={`fp-json-val fp-json-${kind}`}>{formatted}</span>
      </div>
    );
  }

  const entries = isArray
    ? (value as unknown[]).map((v, i) => [String(i), v] as const)
    : Object.entries(value as Record<string, unknown>);
  const brackets = isArray ? ["[", "]"] : ["{", "}"];

  return (
    <div className="fp-json-branch">
      <button
        type="button"
        className="fp-json-toggle"
        style={{ paddingLeft: `${depth * 16}px` }}
        onClick={() => setOpen((v) => !v)}
        title={path}
      >
        {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        {label !== null ? <span className="fp-json-key">{label}: </span> : null}
        <span className="fp-json-punct">{brackets[0]}</span>
        {!open ? (
          <span className="meta">
            {t("FilePreview.json_items", { value1: entries.length })} {brackets[1]}
          </span>
        ) : null}
      </button>
      {open ? (
        <>
          {entries.slice(0, 500).map(([k, v]) => (
            <JsonNode
              key={k}
              label={k}
              value={v}
              depth={depth + 1}
              defaultDepth={defaultDepth}
              path={isArray ? `${path}[${k}]` : `${path}.${k}`}
            />
          ))}
          <div className="fp-json-close" style={{ paddingLeft: `${depth * 16 + 16}px` }}>
            <span className="fp-json-punct">{brackets[1]}</span>
          </div>
        </>
      ) : null}
    </div>
  );
}
