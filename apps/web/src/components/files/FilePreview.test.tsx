import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FileAssetDto } from "@llm-chat/contracts";
import { endpoints } from "../../lib/api";
import { closeFilePreview, filePreviewStore, openAssetFilePreview } from "../../lib/file-preview";
import { Markdown, MarkdownWorkspaceProvider } from "../../lib/markdown";
import { makeConversation } from "../../../test/fixtures";
import { AssetGallery } from "../chat/atoms";
import { FilePreviewModal } from "./FilePreviewModal";
import { FilePreviewPane } from "./FilePreviewPane";
import { WorkspaceFilesPanel } from "./WorkspaceFilesPanel";

afterEach(() => {
  closeFilePreview();
  vi.restoreAllMocks();
});

const sampleAsset: FileAssetDto = {
  id: "00000000-0000-4000-8000-000000000042",
  kind: "file",
  fileName: "report.pdf",
  mimeType: "application/pdf",
  byteSize: 2048,
  sha256: "a".repeat(64),
  url: `/api/files/00000000-0000-4000-8000-000000000042?v=${"a".repeat(64)}`,
  createdAt: 100
};

describe("File preview UI & workspace files panel", () => {
  it("opens preview on AssetGallery file click while retaining explicit download link", async () => {
    const user = userEvent.setup();
    render(<AssetGallery assets={[sampleAsset]} />);

    const previewBtn = screen.getByRole("button", { name: /预览 report\.pdf/ });
    await user.click(previewBtn);

    expect(filePreviewStore.get().open).toBe(true);
    expect(filePreviewStore.get().items[0]?.source).toEqual({ kind: "asset", assetId: sampleAsset.id });

    const downloadLink = screen.getByRole("link", { name: /下载 report\.pdf/ });
    expect(downloadLink).toHaveAttribute("download", "report.pdf");
  });

  it("opens preview when clicking a local /api/files Markdown link", async () => {
    const user = userEvent.setup();
    render(<Markdown text={`[年度报告](${sampleAsset.url})`} />);

    const link = screen.getByRole("link", { name: "年度报告" });
    await user.click(link);

    expect(filePreviewStore.get().open).toBe(true);
    expect(filePreviewStore.get().items[0]?.fileName).toBe("年度报告");
  });

  it("browses workspace directories lazily and opens clicked files in preview", async () => {
    const user = userEvent.setup();
    const conv = makeConversation({ id: "00000000-0000-4000-8000-000000000010", workspacePath: "/tmp/demo" });

    vi.spyOn(endpoints, "listWorkspaceFiles").mockImplementation(async (_id, opts) => {
      if (!opts?.path || opts.path === ".") {
        return {
          scope: "project",
          rootLabel: "demo",
          path: ".",
          entries: [
            { name: "src", path: "src", kind: "directory", size: 0, modifiedAt: 1, hidden: false, extension: "", previewKind: null },
            { name: "README.md", path: "README.md", kind: "file", size: 512, modifiedAt: 1, hidden: false, extension: "md", previewKind: "markdown" }
          ]
        };
      }
      return {
        scope: "project",
        rootLabel: "demo",
        path: "src",
        entries: [
          { name: "index.ts", path: "src/index.ts", kind: "file", size: 128, modifiedAt: 1, hidden: false, extension: "ts", previewKind: "code" }
        ]
      };
    });

    render(<WorkspaceFilesPanel conversation={conv} />);

    expect(await screen.findByText("README.md")).toBeInTheDocument();
    await user.click(screen.getByText("src"));
    const indexBtn = await screen.findByText("index.ts");
    await user.click(indexBtn);

    expect(filePreviewStore.get().open).toBe(true);
    expect(filePreviewStore.get().items[0]?.source).toEqual({
      kind: "workspace",
      conversationId: conv.id,
      path: "src/index.ts",
      scope: "project"
    });
  });

  it("renders Markdown frontmatter + Preview/Source toggle, Excel cell details, encrypted PDF prompt, and ZIP breadcrumb drill-down", async () => {
    const user = userEvent.setup();

    // 1. Markdown preview + source toggle
    vi.spyOn(endpoints, "previewMeta").mockResolvedValueOnce({
      fileName: "guide.md",
      relativePath: "guide.md",
      zipEntry: null,
      byteSize: 120,
      modifiedAt: 1,
      revision: "rev-md",
      sha256: null,
      mimeType: "text/markdown",
      extension: "md",
      previewKind: "markdown",
      canPreview: true,
      canViewSource: true,
      tooLargeReason: null,
      language: "markdown"
    });
    vi.spyOn(endpoints, "previewText").mockResolvedValueOnce({
      revision: "rev-md",
      mode: "highlighted",
      language: "markdown",
      totalLines: 4,
      lineOffset: 0,
      lines: ["---", "author: Ada", "---", "# Hello MD"],
      tokens: [[["---", "#24292e", "#adbac7"]], [["author: Ada", "#24292e", "#adbac7"]], [["---", "#24292e", "#adbac7"]], [["# Hello MD", "#005cc5", "#6cb6ff"]]],
      frontmatter: [{ key: "author", value: "Ada" }],
      body: "# Hello MD",
      truncated: false
    });

    openAssetFilePreview({ ...sampleAsset, fileName: "guide.md", mimeType: "text/markdown" });
    const { rerender } = render(<FilePreviewPane mode="dock" />);

    expect(await screen.findByText("author")).toBeInTheDocument();
    expect(screen.getByText("Ada")).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Hello MD" })).toBeInTheDocument();

    await user.click(screen.getByRole("tab", { name: "源码" }));
    expect(screen.getByRole("button", { name: "自动换行" })).toBeInTheDocument();

    // 2. Spreadsheet grid + cell inspector
    vi.spyOn(endpoints, "previewMeta").mockResolvedValueOnce({
      fileName: "sales.xlsx",
      relativePath: null,
      zipEntry: null,
      byteSize: 1024,
      modifiedAt: 1,
      revision: "rev-xlsx",
      sha256: null,
      mimeType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      extension: "xlsx",
      previewKind: "spreadsheet",
      canPreview: true,
      canViewSource: false,
      tooLargeReason: null,
      language: null
    });
    vi.spyOn(endpoints, "previewTable").mockResolvedValueOnce({
      revision: "rev-xlsx",
      format: "xlsx",
      sheets: ["Q1", "Q2"],
      activeSheet: "Q1",
      totalRows: 1,
      totalCols: 2,
      rowOffset: 0,
      colOffset: 0,
      rowLimit: 200,
      colLimit: 50,
      headers: ["A", "B"],
      rows: [[{ display: "Widget", type: "string" }, { display: "25.00%", raw: 0.25, formula: "1/4", type: "number" }]]
    });

    openAssetFilePreview({ ...sampleAsset, id: "00000000-0000-4000-8000-000000000043", fileName: "sales.xlsx" });
    rerender(<FilePreviewPane mode="dock" />);

    const cell = await screen.findByText("25.00%");
    await user.click(cell);
    expect(screen.getByText("B1")).toBeInTheDocument();
    expect(screen.getByText("=1/4")).toBeInTheDocument();
    expect(screen.getByRole("tab", { name: "Q2" })).toBeInTheDocument();

    // 3. Encrypted PDF password prompt
    vi.spyOn(endpoints, "previewMeta").mockResolvedValueOnce({
      fileName: "secret.pdf",
      relativePath: null,
      zipEntry: null,
      byteSize: 4096,
      modifiedAt: 1,
      revision: "rev-pdf",
      sha256: null,
      mimeType: "application/pdf",
      extension: "pdf",
      previewKind: "pdf",
      canPreview: true,
      canViewSource: false,
      tooLargeReason: null,
      language: null
    });
    vi.spyOn(endpoints, "previewPdfInfo").mockResolvedValueOnce({
      revision: "rev-pdf",
      pageCount: 0,
      encrypted: true,
      outline: []
    });

    openAssetFilePreview({ ...sampleAsset, id: "00000000-0000-4000-8000-000000000044", fileName: "secret.pdf" });
    rerender(<FilePreviewPane mode="dock" />);

    expect(await screen.findByText("此 PDF 已加密")).toBeInTheDocument();

    // 4. ZIP archive drill-down + breadcrumb back
    vi.spyOn(endpoints, "previewMeta").mockResolvedValueOnce({
      fileName: "pack.zip",
      relativePath: null,
      zipEntry: null,
      byteSize: 900,
      modifiedAt: 1,
      revision: "rev-zip",
      sha256: null,
      mimeType: "application/zip",
      extension: "zip",
      previewKind: "zip",
      canPreview: true,
      canViewSource: false,
      tooLargeReason: null,
      language: null
    });
    vi.spyOn(endpoints, "previewDocument").mockResolvedValueOnce({
      kind: "zip",
      revision: "rev-zip",
      entryCount: 1,
      totalUncompressedBytes: 30,
      totalCompressedBytes: 25,
      entries: [{ path: "notes.txt", name: "notes.txt", directory: false, size: 30, compressedSize: 25, previewKind: "code" }],
      truncated: false
    });
    vi.spyOn(endpoints, "previewMeta").mockResolvedValueOnce({
      fileName: "notes.txt",
      relativePath: null,
      zipEntry: "notes.txt",
      byteSize: 30,
      modifiedAt: 1,
      revision: "rev-zip::notes.txt",
      sha256: null,
      mimeType: "text/plain",
      extension: "txt",
      previewKind: "code",
      canPreview: true,
      canViewSource: true,
      tooLargeReason: null,
      language: null
    });
    vi.spyOn(endpoints, "previewText").mockResolvedValueOnce({
      revision: "rev-zip::notes.txt",
      mode: "plain",
      language: null,
      totalLines: 1,
      lineOffset: 0,
      lines: ["inside zip"],
      truncated: false
    });

    openAssetFilePreview({ ...sampleAsset, id: "00000000-0000-4000-8000-000000000045", fileName: "pack.zip" });
    rerender(<FilePreviewPane mode="dock" />);

    await user.click(await screen.findByText("notes.txt"));
    expect(await screen.findByRole("button", { name: /pack\.zip/ })).toBeInTheDocument();
  });

  it("closes fullscreen FilePreviewModal on Escape", async () => {
    const user = userEvent.setup();
    vi.spyOn(endpoints, "previewMeta").mockResolvedValue({
      fileName: "data.bin",
      relativePath: null,
      zipEntry: null,
      byteSize: 10,
      modifiedAt: 1,
      revision: "rev-bin",
      sha256: null,
      mimeType: "application/octet-stream",
      extension: "bin",
      previewKind: "binary",
      canPreview: false,
      canViewSource: false,
      tooLargeReason: null,
      language: null
    });
    vi.spyOn(endpoints, "previewDocument").mockResolvedValue({
      kind: "binary",
      revision: "rev-bin",
      hexPreview: [{ offset: "0000", hex: "00 01", ascii: ".." }]
    });

    openAssetFilePreview(sampleAsset, undefined, { fullscreen: true });
    render(<FilePreviewModal mobile={false} hasDock={true} />);

    expect(await screen.findByRole("dialog", { name: "文件预览" })).toBeInTheDocument();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(filePreviewStore.get().open).toBe(false));
  });

  it("resolves workspace relative images and links inside Markdown files", async () => {
    const user = userEvent.setup();
    render(
      <MarkdownWorkspaceProvider
        value={{
          conversationId: "00000000-0000-4000-8000-000000000010",
          scope: "project",
          filePath: "docs/overview.md"
        }}
      >
        <Markdown text={"![Diagram](./architecture.png)\n\nSee [server.ts](../src/server.ts)."} />
      </MarkdownWorkspaceProvider>
    );

    const img = await screen.findByRole("img", { name: "Diagram" });
    expect(img.getAttribute("src")).toContain("/api/preview/raw?");
    expect(img.getAttribute("src")).toContain("path=docs%2Farchitecture.png");

    const fileBtn = screen.getByRole("button", { name: "server.ts" });
    await user.click(fileBtn);
    expect(filePreviewStore.get().open).toBe(true);
    expect(filePreviewStore.get().items[0]?.source).toEqual({
      kind: "workspace",
      conversationId: "00000000-0000-4000-8000-000000000010",
      scope: "project",
      path: "src/server.ts"
    });
  });
});
