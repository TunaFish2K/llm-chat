import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  isBufferLikelyBinary,
  listWorkspaceDirectory,
  normalizeRelativeWorkspacePath,
  openScopedWorkspaceFile,
  resolveScopedWorkspaceTarget,
  searchWorkspaceFiles
} from "./workspace-files";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("workspace-files", () => {
  it("lists directories grouped before files, respects hidden toggle and sorts", async () => {
    const root = await makeTempDir("llm-chat-ws-list-");
    await mkdir(join(root, "src"));
    await mkdir(join(root, ".secret-dir"));
    await writeFile(join(root, "README.md"), "# Hello\n");
    await writeFile(join(root, "big.txt"), "x".repeat(500));
    await writeFile(join(root, ".env"), "SECRET=1\n");

    const defaultList = await listWorkspaceDirectory(root, { scope: "project" });
    expect(defaultList.entries.map((e) => e.name)).toEqual(["src", "big.txt", "README.md"]);
    expect(defaultList.entries[0]?.kind).toBe("directory");
    expect(defaultList.entries[2]?.previewKind).toBe("markdown");

    const withHidden = await listWorkspaceDirectory(root, { scope: "project", includeHidden: true });
    expect(withHidden.entries.map((e) => e.name)).toContain(".secret-dir");
    expect(withHidden.entries.map((e) => e.name)).toContain(".env");

    const bySize = await listWorkspaceDirectory(root, { scope: "project", sort: "size" });
    expect(bySize.entries.filter((e) => e.kind === "file").map((e) => e.name)).toEqual(["big.txt", "README.md"]);
  });

  it("rejects path traversal and symlink escapes outside workspace", async () => {
    const root = await makeTempDir("llm-chat-ws-safe-");
    const outside = await makeTempDir("llm-chat-ws-outside-");
    await writeFile(join(outside, "secret.txt"), "top secret");
    await writeFile(join(root, "inside.txt"), "ok");
    await symlink(join(outside, "secret.txt"), join(root, "escape-link.txt"));

    expect(() => normalizeRelativeWorkspacePath("../secret.txt")).toThrow();
    expect(() => normalizeRelativeWorkspacePath("/etc/passwd")).toThrow();
    await expect(resolveScopedWorkspaceTarget(root, "escape-link.txt")).rejects.toThrow();
    await expect(openScopedWorkspaceFile(root, "escape-link.txt")).rejects.toThrow();

    // Listing silently drops symlink pointing outside workspace
    const listing = await listWorkspaceDirectory(root, { scope: "project" });
    expect(listing.entries.map((e) => e.name)).toEqual(["inside.txt"]);

    // Legitimate file opens cleanly with revision
    const opened = await openScopedWorkspaceFile(root, "inside.txt");
    try {
      expect(opened.size).toBe(2);
      expect(opened.revision).toContain(":2:");
    } finally {
      await opened.handle.close();
    }
  });

  it("searches nested workspace files while skipping node_modules and hidden dirs", async () => {
    const root = await makeTempDir("llm-chat-ws-search-");
    await mkdir(join(root, "docs", "guides"), { recursive: true });
    await mkdir(join(root, "node_modules", "pkg"), { recursive: true });
    await writeFile(join(root, "docs", "guides", "report-2026.pdf"), "%PDF-1.4");
    await writeFile(join(root, "node_modules", "pkg", "report-2026.pdf"), "%PDF-1.4");

    const res = await searchWorkspaceFiles(root, { query: "report 2026", scope: "project" });
    expect(res.entries.map((e) => e.path)).toEqual(["docs/guides/report-2026.pdf"]);
    expect(res.truncated).toBe(false);
  });

  it("sniffs UTF-8 text vs binary buffers accurately", () => {
    expect(isBufferLikelyBinary(Buffer.from("Hello 世界\nconst x = 1;\n", "utf8"))).toBe(false);
    expect(isBufferLikelyBinary(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]))).toBe(true);
    expect(isBufferLikelyBinary(new Uint8Array([0xff, 0xfe, 0xfd, 0xfc]))).toBe(true);
  });
});
