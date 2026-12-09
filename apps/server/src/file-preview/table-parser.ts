import type { FilePreviewTableCellDto, FilePreviewTableDto } from "@llm-chat/contracts";
import { withMessage } from "@llm-chat/i18n";
import { strFromU8, unzipSync } from "fflate";
import * as ssf from "ssf";
import { StoreError } from "../errors";

const MAX_CELL_CHARS = 2_000;
const MAX_JSONL_SAMPLE_ROWS = 1_000;
const MAX_JSONL_COLUMNS = 500;
const MAX_JSONL_DEPTH = 3;
const MAX_SEARCH_MATCHES = 500;

export interface ParsedTableSheet {
  name: string;
  headers: string[];
  rows: FilePreviewTableCellDto[][];
  issues: Array<{ row: number; col?: number; message: string }>;
}

export interface ParsedTableDocument {
  format: "xlsx" | "csv" | "tsv" | "jsonl";
  sheets: ParsedTableSheet[];
}

export function sliceTablePage(
  doc: ParsedTableDocument,
  revision: string,
  options: {
    sheet?: string | undefined;
    rowOffset?: number | undefined;
    rowLimit?: number | undefined;
    colOffset?: number | undefined;
    colLimit?: number | undefined;
    query?: string | undefined;
  }
): FilePreviewTableDto {
  const sheetNames = doc.sheets.map((s) => s.name);
  const active = doc.sheets.find((s) => s.name === options.sheet) ?? doc.sheets[0] ?? {
    name: "Sheet1",
    headers: [],
    rows: [],
    issues: []
  };

  const totalRows = active.rows.length;
  const totalCols = Math.max(
    active.headers.length,
    active.rows.reduce((max, row) => Math.max(max, row.length), 0)
  );
  const rowLimit = Math.max(1, Math.min(500, options.rowLimit ?? 200));
  const colLimit = Math.max(1, Math.min(100, options.colLimit ?? 50));
  const rowOffset = Math.max(0, Math.min(Math.max(0, totalRows - 1), options.rowOffset ?? 0));
  const colOffset = Math.max(0, Math.min(Math.max(0, totalCols - 1), options.colOffset ?? 0));

  const headers: string[] = [];
  for (let c = colOffset; c < Math.min(totalCols, colOffset + colLimit); c += 1) {
    headers.push(active.headers[c] ?? columnIndexToLetter(c));
  }

  const rows: FilePreviewTableCellDto[][] = [];
  for (let r = rowOffset; r < Math.min(totalRows, rowOffset + rowLimit); r += 1) {
    const src = active.rows[r] ?? [];
    const slice: FilePreviewTableCellDto[] = [];
    for (let c = colOffset; c < Math.min(totalCols, colOffset + colLimit); c += 1) {
      slice.push(src[c] ?? { display: "", type: "empty" });
    }
    rows.push(slice);
  }

  const query = options.query?.trim().toLowerCase();
  let searchMatches: Array<{ row: number; col: number }> | undefined;
  if (query) {
    searchMatches = [];
    outer: for (let r = 0; r < active.rows.length; r += 1) {
      const row = active.rows[r]!;
      for (let c = 0; c < row.length; c += 1) {
        if (row[c]!.display.toLowerCase().includes(query)) {
          searchMatches.push({ row: r, col: c });
          if (searchMatches.length >= MAX_SEARCH_MATCHES) break outer;
        }
      }
    }
  }

  return {
    revision,
    format: doc.format,
    sheets: sheetNames,
    activeSheet: active.name,
    totalRows,
    totalCols,
    rowOffset,
    colOffset,
    rowLimit,
    colLimit,
    headers,
    rows,
    ...(active.issues.length ? { issues: active.issues.slice(0, 100) } : {}),
    ...(searchMatches ? { searchMatches } : {})
  };
}

export function parseTableBytes(bytes: Uint8Array, format: "xlsx" | "csv" | "tsv" | "jsonl"): ParsedTableDocument {
  if (format === "xlsx") return parseXlsx(bytes);
  if (format === "jsonl") return parseJsonl(bytes);
  return parseDelimited(bytes, format === "tsv" ? "\t" : ",", format);
}

function decodeTextWithFallback(bytes: Uint8Array): string {
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return text.startsWith("\uFEFF") ? text.slice(1) : text;
  } catch {
    return new TextDecoder("latin1").decode(bytes);
  }
}

function makeCell(value: string, type: FilePreviewTableCellDto["type"] = "string"): FilePreviewTableCellDto {
  if (value.length === 0) return { display: "", type: "empty" };
  if (value.length > MAX_CELL_CHARS) {
    return {
      display: `${value.slice(0, MAX_CELL_CHARS)}…`,
      raw: value.slice(0, 256 * 1024),
      type,
      truncated: true
    };
  }
  return { display: value, type };
}

/** RFC 4180 CSV/TSV parser handling quoted newlines, escaped quotes, and BOM. */
function parseDelimited(bytes: Uint8Array, delimiter: "," | "\t", format: "csv" | "tsv"): ParsedTableDocument {
  const text = decodeTextWithFallback(bytes);
  const rawRows: string[][] = [];
  let row: string[] = [];
  let field = "";
  let inQuotes = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === "\"") {
        if (text[i + 1] === "\"") {
          field += "\"";
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === "\"" && field.length === 0) {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(field);
      field = "";
    } else if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && text[i + 1] === "\n") i += 1;
      row.push(field);
      rawRows.push(row);
      row = [];
      field = "";
    } else {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rawRows.push(row);
  }

  // Drop single trailing empty line common in POSIX text files
  while (rawRows.length > 0 && rawRows[rawRows.length - 1]!.length === 1 && rawRows[rawRows.length - 1]![0] === "") {
    rawRows.pop();
  }

  const maxCols = rawRows.reduce((m, r) => Math.max(m, r.length), 0);
  const headers = Array.from({ length: maxCols }, (_, i) => columnIndexToLetter(i));
  const rows: FilePreviewTableCellDto[][] = rawRows.map((r) =>
    r.map((val) => {
      const trimmed = val.trim();
      if (trimmed !== "" && /^-?\d+(?:\.\d+)?$/.test(trimmed)) {
        return { display: val, raw: Number(trimmed), type: "number" };
      }
      return makeCell(val, "string");
    })
  );

  return {
    format,
    sheets: [{ name: format.toUpperCase(), headers, rows, issues: [] }]
  };
}

function parseJsonl(bytes: Uint8Array): ParsedTableDocument {
  const text = decodeTextWithFallback(bytes).replace(/\r\n?/g, "\n");
  const lines = text.split("\n");
  while (lines.length > 0 && lines[lines.length - 1]!.trim() === "") lines.pop();

  const columns: string[] = [];
  const colIndex = new Map<string, number>();
  const ensureCol = (key: string): number => {
    const existing = colIndex.get(key);
    if (existing !== undefined) return existing;
    if (columns.length >= MAX_JSONL_COLUMNS) return -1;
    const idx = columns.length;
    columns.push(key);
    colIndex.set(key, idx);
    return idx;
  };

  const parsedRecords: Array<{ flat: Map<string, unknown> | null; error?: string; rawLine: string }> = [];
  const issues: Array<{ row: number; message: string }> = [];

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (!line.trim()) continue;
    try {
      const value = JSON.parse(line);
      const flat = new Map<string, unknown>();
      if (value && typeof value === "object" && !Array.isArray(value)) {
        flattenObject(value as Record<string, unknown>, "", 0, flat);
      } else {
        flat.set("value", value);
      }
      if (i < MAX_JSONL_SAMPLE_ROWS) {
        for (const key of flat.keys()) ensureCol(key);
      } else {
        for (const key of flat.keys()) {
          if (!colIndex.has(key) && columns.length < MAX_JSONL_COLUMNS) ensureCol(key);
        }
      }
      parsedRecords.push({ flat, rawLine: line });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Invalid JSON";
      issues.push({ row: i + 1, message });
      ensureCol("_error");
      parsedRecords.push({ flat: null, error: message, rawLine: line });
    }
  }

  const rows: FilePreviewTableCellDto[][] = parsedRecords.map((record) => {
    const cells: FilePreviewTableCellDto[] = Array.from({ length: columns.length }, () => ({ display: "", type: "empty" }));
    if (!record.flat) {
      const errCol = colIndex.get("_error");
      if (errCol !== undefined) {
        cells[errCol] = { display: `Error: ${record.error}`, raw: record.rawLine.slice(0, 64 * 1024), type: "error" };
      }
      return cells;
    }
    for (const [key, val] of record.flat) {
      const idx = colIndex.get(key);
      if (idx === undefined) continue;
      if (val === null || val === undefined) {
        cells[idx] = { display: "null", raw: null, type: "empty" };
      } else if (typeof val === "number") {
        cells[idx] = { display: String(val), raw: val, type: "number" };
      } else if (typeof val === "boolean") {
        cells[idx] = { display: String(val), raw: val, type: "boolean" };
      } else if (Array.isArray(val)) {
        const json = JSON.stringify(val);
        const display = `[${val.length}] ${json}`;
        cells[idx] = makeCell(display, "string");
      } else if (typeof val === "object") {
        cells[idx] = makeCell(JSON.stringify(val), "string");
      } else {
        cells[idx] = makeCell(String(val), "string");
      }
    }
    return cells;
  });

  return {
    format: "jsonl",
    sheets: [{ name: "JSONL", headers: columns, rows, issues }]
  };
}

function flattenObject(obj: Record<string, unknown>, prefix: string, depth: number, out: Map<string, unknown>): void {
  for (const [key, value] of Object.entries(obj)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (depth < MAX_JSONL_DEPTH - 1 && value && typeof value === "object" && !Array.isArray(value)) {
      const entries = Object.keys(value as Record<string, unknown>);
      if (entries.length > 0 && entries.length <= 40) {
        flattenObject(value as Record<string, unknown>, path, depth + 1, out);
        continue;
      }
    }
    out.set(path, value);
  }
}

/* Zero-CVE OOXML .xlsx parser using existing fflate + ssf ----------------- */

const MAX_XLSX_UNZIPPED_BYTES = 128 * 1024 * 1024;
const MAX_XLSX_SHEETS = 100;
const MAX_XLSX_ROWS_PER_SHEET = 50_000;

function parseXlsx(bytes: Uint8Array): ParsedTableDocument {
  let unpacked = 0;
  let files: Record<string, Uint8Array>;
  try {
    files = unzipSync(bytes, {
      filter(file) {
        const name = file.name.replaceAll("\\", "/");
        if (!name.endsWith(".xml") && !name.endsWith(".rels")) return false;
        unpacked += file.originalSize;
        if (unpacked > MAX_XLSX_UNZIPPED_BYTES) {
          throw withMessage(new StoreError("preview_too_large", "文件超出直接预览体积上限"), "error.preview_too_large");
        }
        return true;
      }
    });
  } catch (error) {
    if (error instanceof StoreError) throw error;
    throw withMessage(new StoreError("preview_corrupt_archive", "无法解析压缩包或 Office 文档"), "error.preview_corrupt_archive");
  }

  const getXml = (path: string): string | null => {
    const clean = path.replace(/^\/+/, "");
    const raw = files[clean] ?? files[`xl/${clean}`];
    return raw ? strFromU8(raw) : null;
  };

  const workbookXml = getXml("xl/workbook.xml");
  if (!workbookXml) {
    throw withMessage(new StoreError("preview_corrupt_archive", "无法解析压缩包或 Office 文档"), "error.preview_corrupt_archive");
  }

  const relsXml = getXml("xl/_rels/workbook.xml.rels") ?? "";
  const relTargets = parseRelationships(relsXml);
  const sharedStrings = parseSharedStrings(getXml("xl/sharedStrings.xml") ?? "");
  const styles = parseWorkbookStyles(getXml("xl/styles.xml") ?? "");
  const date1904 = /\bdate1904="(?:1|true)"/i.test(workbookXml);

  const sheetSpecs: Array<{ name: string; target: string }> = [];
  const sheetTagRegex = /<(?:[a-zA-Z0-9_]+:)?sheet\b([^>]*)\/?>/g;
  for (const match of workbookXml.matchAll(sheetTagRegex)) {
    const attrs = parseXmlAttributes(match[1] ?? "");
    const name = decodeXmlEntities(attrs.name ?? `Sheet${sheetSpecs.length + 1}`);
    const rId = attrs["r:id"] ?? attrs.id;
    const target = rId ? relTargets.get(rId) : undefined;
    if (target) {
      const normalizedTarget = target.startsWith("/") ? target.slice(1) : target.startsWith("xl/") ? target : `xl/${target}`;
      sheetSpecs.push({ name, target: normalizedTarget });
    }
    if (sheetSpecs.length >= MAX_XLSX_SHEETS) break;
  }

  const sheets: ParsedTableSheet[] = sheetSpecs.map((spec) => {
    const xml = getXml(spec.target) ?? "";
    return parseWorksheetXml(spec.name, xml, sharedStrings, styles, date1904);
  });

  if (sheets.length === 0) {
    sheets.push({ name: "Sheet1", headers: [], rows: [], issues: [] });
  }

  return { format: "xlsx", sheets };
}

function parseSharedStrings(xml: string): string[] {
  if (!xml) return [];
  const result: string[] = [];
  const siRegex = /<(?:[a-zA-Z0-9_]+:)?si\b[^>]*>([\s\S]*?)<\/(?:[a-zA-Z0-9_]+:)?si>/g;
  const tRegex = /<(?:[a-zA-Z0-9_]+:)?t\b[^>]*>([\s\S]*?)<\/(?:[a-zA-Z0-9_]+:)?t>/g;
  for (const match of xml.matchAll(siRegex)) {
    const inner = match[1] ?? "";
    let text = "";
    for (const tMatch of inner.matchAll(tRegex)) {
      text += decodeXmlEntities(tMatch[1] ?? "");
    }
    result.push(text);
  }
  return result;
}

interface WorkbookStyles {
  cellXfNumFmtIds: number[];
  customNumFmts: Map<number, string>;
}

function parseWorkbookStyles(xml: string): WorkbookStyles {
  const customNumFmts = new Map<number, string>();
  const cellXfNumFmtIds: number[] = [];
  if (!xml) return { cellXfNumFmtIds, customNumFmts };

  for (const match of xml.matchAll(/<(?:[a-zA-Z0-9_]+:)?numFmt\b([^>]*)\/?>/g)) {
    const attrs = parseXmlAttributes(match[1] ?? "");
    const id = Number(attrs.numFmtId);
    if (Number.isInteger(id) && attrs.formatCode) {
      customNumFmts.set(id, decodeXmlEntities(attrs.formatCode));
    }
  }

  const cellXfsBlock = /<(?:[a-zA-Z0-9_]+:)?cellXfs\b[^>]*>([\s\S]*?)<\/(?:[a-zA-Z0-9_]+:)?cellXfs>/.exec(xml)?.[1] ?? "";
  for (const match of cellXfsBlock.matchAll(/<(?:[a-zA-Z0-9_]+:)?xf\b([^>]*)\/?>/g)) {
    const attrs = parseXmlAttributes(match[1] ?? "");
    cellXfNumFmtIds.push(Number(attrs.numFmtId ?? 0) || 0);
  }

  return { cellXfNumFmtIds, customNumFmts };
}

function parseWorksheetXml(
  name: string,
  xml: string,
  sharedStrings: string[],
  styles: WorkbookStyles,
  date1904: boolean
): ParsedTableSheet {
  const rowsByIndex = new Map<number, Map<number, FilePreviewTableCellDto>>();
  const issues: Array<{ row: number; col?: number; message: string }> = [];
  let maxRow = -1;
  let maxCol = -1;

  const rowRegex = /<(?:[a-zA-Z0-9_]+:)?row\b([^>]*)>([\s\S]*?)<\/(?:[a-zA-Z0-9_]+:)?row>/g;
  const cellRegex = /<(?:[a-zA-Z0-9_]+:)?c\b([^>]*)(?:\/>|>([\s\S]*?)<\/(?:[a-zA-Z0-9_]+:)?c>)/g;

  let implicitRow = 0;
  for (const rowMatch of xml.matchAll(rowRegex)) {
    const rowAttrs = parseXmlAttributes(rowMatch[1] ?? "");
    const rowIdx = rowAttrs.r ? Math.max(0, Number(rowAttrs.r) - 1) : implicitRow;
    implicitRow = rowIdx + 1;
    if (rowIdx >= MAX_XLSX_ROWS_PER_SHEET) break;

    const cellMap = new Map<number, FilePreviewTableCellDto>();
    let implicitCol = 0;
    const rowInner = rowMatch[2] ?? "";

    for (const cellMatch of rowInner.matchAll(cellRegex)) {
      const attrs = parseXmlAttributes(cellMatch[1] ?? "");
      const body = cellMatch[2] ?? "";
      const refCoords = attrs.r ? parseCellRef(attrs.r) : null;
      const colIdx = refCoords ? refCoords.col : implicitCol;
      implicitCol = colIdx + 1;

      const cellType = attrs.t ?? "n";
      const styleIdx = attrs.s !== undefined ? Number(attrs.s) : -1;
      const formulaMatch = /<(?:[a-zA-Z0-9_]+:)?f\b[^>]*>([\s\S]*?)<\/(?:[a-zA-Z0-9_]+:)?f>/.exec(body);
      const formula = formulaMatch ? decodeXmlEntities(formulaMatch[1] ?? "") : null;
      const valMatch = /<(?:[a-zA-Z0-9_]+:)?v\b[^>]*>([\s\S]*?)<\/(?:[a-zA-Z0-9_]+:)?v>/.exec(body);
      const rawVal = valMatch ? decodeXmlEntities(valMatch[1] ?? "") : null;

      let cell: FilePreviewTableCellDto;
      if (cellType === "s" && rawVal !== null) {
        const str = sharedStrings[Number(rawVal)] ?? "";
        cell = makeCell(str, "string");
      } else if (cellType === "inlineStr") {
        let str = "";
        for (const tMatch of body.matchAll(/<(?:[a-zA-Z0-9_]+:)?t\b[^>]*>([\s\S]*?)<\/(?:[a-zA-Z0-9_]+:)?t>/g)) {
          str += decodeXmlEntities(tMatch[1] ?? "");
        }
        cell = makeCell(str, "string");
      } else if (cellType === "str") {
        cell = makeCell(rawVal ?? "", "string");
      } else if (cellType === "b") {
        const bool = rawVal === "1" || rawVal?.toLowerCase() === "true";
        cell = { display: bool ? "TRUE" : "FALSE", raw: bool, type: "boolean" };
      } else if (cellType === "e") {
        const errText = rawVal ?? "#ERROR";
        cell = { display: errText, raw: errText, type: "error" };
        issues.push({ row: rowIdx + 1, col: colIdx + 1, message: errText });
      } else if (rawVal !== null && rawVal !== "") {
        const num = Number(rawVal);
        if (Number.isFinite(num)) {
          const numFmtId = styleIdx >= 0 ? styles.cellXfNumFmtIds[styleIdx] ?? 0 : 0;
          const customFmt = styles.customNumFmts.get(numFmtId);
          let display = rawVal;
          let type: FilePreviewTableCellDto["type"] = "number";
          let fmtLabel: string | null = customFmt ?? (numFmtId > 0 ? String(numFmtId) : null);
          try {
            const fmtArg = customFmt ?? (numFmtId > 0 ? numFmtId : "General");
            if (isDateNumFmt(numFmtId, customFmt)) {
              type = "date";
              display = formatExcelDate(num, date1904);
            } else if (fmtArg !== "General") {
              display = ssf.format(fmtArg, num, { date1904 });
            } else {
              display = String(num);
            }
          } catch {
            display = String(num);
          }
          cell = { display, raw: num, type, ...(fmtLabel ? { format: fmtLabel } : {}) };
        } else {
          cell = makeCell(rawVal, "string");
        }
      } else if (formula) {
        cell = { display: `=${formula}`, formula, type: "string" };
      } else {
        continue;
      }

      if (formula && !cell.formula) cell.formula = formula;
      cellMap.set(colIdx, cell);
      if (colIdx > maxCol) maxCol = colIdx;
    }

    if (cellMap.size > 0) {
      rowsByIndex.set(rowIdx, cellMap);
      if (rowIdx > maxRow) maxRow = rowIdx;
    }
  }

  const colCount = Math.min(maxCol + 1, 500);
  const headers = Array.from({ length: Math.max(0, colCount) }, (_, c) => columnIndexToLetter(c));
  const rows: FilePreviewTableCellDto[][] = [];
  for (let r = 0; r <= maxRow; r += 1) {
    const map = rowsByIndex.get(r);
    const out: FilePreviewTableCellDto[] = [];
    for (let c = 0; c < colCount; c += 1) {
      out.push(map?.get(c) ?? { display: "", type: "empty" });
    }
    rows.push(out);
  }

  return { name, headers, rows, issues };
}

function isDateNumFmt(id: number, customFmt?: string): boolean {
  if ((id >= 14 && id <= 22) || (id >= 45 && id <= 47)) return true;
  if (!customFmt) return false;
  try {
    return ssf.is_date(customFmt);
  } catch {
    return false;
  }
}

function formatExcelDate(serial: number, date1904: boolean): string {
  const baseEpoch = date1904 ? Date.UTC(1904, 0, 1) : Date.UTC(1899, 11, 30);
  const ms = baseEpoch + Math.round(serial * 86_400_000);
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return String(serial);
  const yyyy = d.getUTCFullYear();
  const mm = String(d.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(d.getUTCDate()).padStart(2, "0");
  const hasTime = Math.abs(serial - Math.trunc(serial)) > 1e-6;
  if (!hasTime) return `${yyyy}-${mm}-${dd}`;
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mi = String(d.getUTCMinutes()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd} ${hh}:${mi}`;
}

export function parseRelationships(xml: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const match of xml.matchAll(/<Relationship\b([^>]*)\/?>/g)) {
    const attrs = parseXmlAttributes(match[1] ?? "");
    if (attrs.Id && attrs.Target) {
      map.set(attrs.Id, decodeXmlEntities(attrs.Target));
    }
  }
  return map;
}

export function parseXmlAttributes(attrString: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const match of attrString.matchAll(/([A-Za-z0-9_:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
    out[match[1]!] = match[2] ?? match[3] ?? "";
  }
  return out;
}

export function decodeXmlEntities(input: string): string {
  return input
    .replace(/&#x([0-9a-fA-F]+);/g, (_, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    })
    .replace(/&#(\d+);/g, (_, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    })
    .replace(/&quot;/g, "\"")
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

function parseCellRef(ref: string): { col: number; row: number } | null {
  const match = /^([A-Za-z]+)(\d+)$/.exec(ref.trim());
  if (!match) return null;
  let col = 0;
  for (const ch of match[1]!.toUpperCase()) {
    col = col * 26 + (ch.charCodeAt(0) - 64);
  }
  return { col: col - 1, row: Number(match[2]) - 1 };
}

export function columnIndexToLetter(index: number): string {
  let n = index + 1;
  let result = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    result = String.fromCharCode(65 + rem) + result;
    n = Math.floor((n - 1) / 26);
  }
  return result;
}
