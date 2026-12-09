import { cp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { resolve, sep } from "node:path";
import type { SkillDto } from "@llm-chat/contracts";
import type { Store } from "./database";

export interface StagedSkillRoot {
  rootPath: string;
  skillNames: string[];
}

function normalizeSkillDirName(id: string): string {
  const cleaned = id.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/-+/g, "-").replace(/^-|-$/g, "");
  return (cleaned || "skill").slice(0, 64);
}

function rewriteSkillFrontmatterName(content: string, dirName: string): string {
  const match = content.match(/^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(\r?\n|$)/);
  if (!match) {
    return `---\nname: ${dirName}\ndescription: Platform managed skill ${dirName}\n---\n\n${content}`;
  }
  const frontmatter = match[1]!;
  const body = content.slice(match[0].length);
  const replaced = /^name\s*:/m.test(frontmatter)
    ? frontmatter.replace(/^name\s*:.*$/m, `name: ${dirName}`)
    : `name: ${dirName}\n${frontmatter}`;
  return `---\n${replaced}\n---\n${body}`;
}

export async function materializeAcpSkillRoot(
  store: Store,
  sessionKey: string,
  skills: SkillDto[],
  pinnedRevisions: Record<string, string>
): Promise<StagedSkillRoot | null> {
  if (!skills.length) return null;
  const safeKey = sessionKey.replace(/[^A-Za-z0-9._-]/g, "_");
  const rootPath = resolve(store.dataDir, "acp-skill-roots", safeKey);
  const skillsDir = resolve(rootPath, ".agents", "skills");
  await rm(rootPath, { recursive: true, force: true });
  await mkdir(skillsDir, { recursive: true, mode: 0o700 });

  const skillNames: string[] = [];
  const usedNames = new Set<string>();

  for (const skill of skills) {
    const revision = pinnedRevisions[skill.id] ?? skill.revision;
    const row = store.sqlite.prepare("SELECT path FROM skill_revisions WHERE skill_id = ? AND revision = ?")
      .get(skill.id, revision) as { path?: unknown } | undefined;
    const sourceDir = typeof row?.path === "string" ? row.path : null;
    if (!sourceDir) continue;

    let dirName = normalizeSkillDirName(skill.id);
    if (usedNames.has(dirName)) {
      let suffix = 2;
      while (usedNames.has(`${dirName}-${suffix}`)) suffix += 1;
      dirName = `${dirName}-${suffix}`;
    }
    usedNames.add(dirName);

    const targetDir = resolve(skillsDir, dirName);
    await cp(sourceDir, targetDir, {
      recursive: true,
      filter: (path) => !path.split(sep).some((part) => part === ".git" || part === "node_modules")
    });
    const skillMdPath = resolve(targetDir, "SKILL.md");
    try {
      const raw = await readFile(skillMdPath, "utf8");
      await writeFile(skillMdPath, rewriteSkillFrontmatterName(raw, dirName), { mode: 0o600 });
      skillNames.push(dirName);
    } catch {
      await rm(targetDir, { recursive: true, force: true });
    }
  }

  if (!skillNames.length) {
    await rm(rootPath, { recursive: true, force: true });
    return null;
  }
  return { rootPath, skillNames };
}

export async function cleanupAcpSkillRoot(rootPath: string | null | undefined): Promise<void> {
  if (!rootPath) return;
  await rm(rootPath, { recursive: true, force: true }).catch(() => {});
}

export async function cleanupOrphanedAcpSkillRoots(dataDir: string, activeRoots: ReadonlySet<string>): Promise<void> {
  const base = resolve(dataDir, "acp-skill-roots");
  let entries;
  try {
    entries = await readdir(base, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const full = resolve(base, entry.name);
    if (!activeRoots.has(full)) {
      await rm(full, { recursive: true, force: true }).catch(() => {});
    }
  }
}
