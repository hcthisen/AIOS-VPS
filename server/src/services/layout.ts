// Repository layout shared by Claude Code and Codex.
//
// Authored structure (committed):
//   <scope>/AGENTS.md              the only instruction file per scope
//   <scope>/.agents/skills/<name>/  the only skill folder per scope
//
// Generated compatibility links (gitignored, recreated on every sync):
//   <scope>/.claude/skills/<name> -> ../../.agents/skills/<name>
//   <scope>/.codex/skills/<name>  -> ../../.agents/skills/<name>
// Claude Code only discovers skills under .claude/skills. Codex discovers
// .agents/skills today; the .codex link keeps older Codex builds working.
//
// migrateScopeLayout() folds the legacy layout into the new one and is safe to
// run on every sync: it only acts when legacy files are present, never writes
// through a symlink, and keeps any displaced copy under .agents/legacy/.

import { existsSync } from "fs";
import { lstat, mkdir, readdir, readFile, realpath, rename, rm, rmdir, symlink, unlink, writeFile } from "fs/promises";
import { join, resolve } from "path";

export const INSTRUCTIONS_FILE = "AGENTS.md";
const LEGACY_INSTRUCTION_FILES = ["CLAUDE.md", join(".claude", "CLAUDE.md")];
const LINK_PARENTS = [".claude", ".codex"];
const IGNORABLE = new Set([".gitkeep", ".DS_Store"]);

export const LAYOUT_GITIGNORE_BLOCK = [
  "# AIOS: generated skill links for Claude Code and Codex (source: .agents/skills)",
  "**/.claude/skills/",
  "**/.codex/skills/",
];

export function instructionsPath(scopePath: string): string {
  return join(scopePath, INSTRUCTIONS_FILE);
}

export function skillsDir(scopePath: string): string {
  return join(scopePath, ".agents", "skills");
}

export interface LayoutResult {
  changed: string[];
  notes: string[];
}

/**
 * Git facts the migration needs to tell an old committed mirror copy apart
 * from a skill a CLI created after the migration. Without git both answer false.
 */
export interface GitHistory {
  /** Any file under this path is in the index. */
  isTracked(absPath: string): Promise<boolean>;
  /** Any commit ever touched this path. */
  everTracked(absPath: string): Promise<boolean>;
}

const NO_GIT: GitHistory = {
  isTracked: async () => false,
  everTracked: async () => false,
};

export async function migrateScopeLayout(
  scopePath: string,
  opts: { legacySkillsFolder?: boolean; git?: GitHistory } = {},
): Promise<LayoutResult> {
  const result: LayoutResult = { changed: [], notes: [] };
  const git = opts.git || NO_GIT;
  for (const rel of LEGACY_INSTRUCTION_FILES) await foldInstructionFile(scopePath, rel, result);
  await rewriteLegacyContextLines(instructionsPath(scopePath), result);

  // The canonical legacy folder first, then the old provider mirrors. The
  // caller turns the legacy folder off at the root when a department is itself
  // named "skills".
  if (opts.legacySkillsFolder !== false) await adoptCanonicalSkills(scopePath, join(scopePath, "skills"), result);
  for (const parent of LINK_PARENTS) await adoptMirrorSkills(scopePath, parent, git, result);
  return result;
}

// --- instructions ---------------------------------------------------------

async function foldInstructionFile(scopePath: string, rel: string, result: LayoutResult) {
  const legacy = join(scopePath, rel);
  const legacyInfo = await lstat(legacy).catch(() => null);
  if (!legacyInfo) return;
  const target = instructionsPath(scopePath);
  const targetInfo = await lstat(target).catch(() => null);
  const legacyName = rel.replace(/\\/g, "/");

  // Never write through a symlink: it could land in another scope's file.
  if (legacyInfo.isSymbolicLink()) {
    if (targetInfo && (await samePath(legacy, target))) {
      await unlink(legacy);
      result.changed.push(legacy);
    } else {
      result.notes.push(`${legacy} is a symlink to another file, so AIOS left it in place. AIOS passes AGENTS.md to Claude Code explicitly while it exists.`);
    }
    return;
  }
  if (!legacyInfo.isFile()) return;
  if (targetInfo?.isSymbolicLink()) {
    if (await samePath(target, legacy)) {
      // AGENTS.md -> CLAUDE.md: turn AGENTS.md into the real file.
      const body = await readFile(legacy, "utf-8");
      await unlink(target);
      await writeFile(target, body, "utf-8");
      await rm(legacy, { force: true });
      result.changed.push(target, legacy);
    } else {
      result.notes.push(`${target} is a symlink, so AIOS did not merge ${legacyName} into it. Merge the two by hand and delete ${legacyName}.`);
    }
    return;
  }
  if (targetInfo && !targetInfo.isFile()) {
    result.notes.push(`${target} is not a regular file, so AIOS left ${legacyName} in place.`);
    return;
  }

  const legacyBody = normalize(await readFile(legacy, "utf-8"));
  if (!targetInfo) {
    await writeFile(target, legacyBody, "utf-8");
    await rm(legacy, { force: true });
    result.changed.push(target, legacy);
    return;
  }

  const current = normalize(await readFile(target, "utf-8"));
  const merged = mergeInstructionBodies(current, legacyBody, legacyName);
  if (merged.body !== current) {
    await writeFile(target, merged.body, "utf-8");
    result.changed.push(target);
  }
  if (merged.appended) {
    result.notes.push(`${target}: ${legacyName} differed from AGENTS.md, so its full text was appended under "Moved from ${legacyName}". Merge it into the sections above.`);
  }
  await rm(legacy, { force: true });
  result.changed.push(legacy);
}

/**
 * Merge a legacy instruction file into AGENTS.md without losing anything.
 * Identical or contained content is dropped; a strict superset replaces the
 * current file; anything else is appended verbatim under a marked heading.
 */
export function mergeInstructionBodies(current: string, legacy: string, legacyName: string): { body: string; appended: boolean } {
  const cur = current.trim();
  const old = legacy.trim();
  if (!old || cur === old || cur.includes(old)) return { body: current, appended: false };
  if (!cur || old.includes(cur)) return { body: ensureTrailingNewline(legacy), appended: false };

  // Managed sections are regenerated by AIOS, so they are not carried over.
  const appendix = stripManagedBlocks(legacy).trim();
  if (!appendix || cur.includes(appendix)) return { body: current, appended: false };

  const body = `${current.trimEnd()}

## Moved from ${legacyName}

AIOS now uses AGENTS.md as the only instruction file. \`${legacyName}\` differed from this file when the two were merged, so its full text follows. Fold what is still needed into the sections above and delete this section.

${appendix}
`;
  return { body, appended: true };
}

const LEGACY_CONTEXT_LINES: Array<[string, string]> = [
  [
    "- Keep department-specific instructions in each department's `CLAUDE.md` and `AGENTS.md`.",
    "- Keep department-specific instructions in each department's `AGENTS.md`.",
  ],
  [
    "- Put reusable local skills in `skills/`.",
    "- Put reusable skills in `.agents/skills/<name>/SKILL.md`; skills in the root `.agents/skills/` are available to every department.",
  ],
  [
    "- `skills/`: reusable local skills and operating procedures for this department.",
    "- `.agents/skills/`: reusable skills for this department (`<name>/SKILL.md`). Skills in the repository root `.agents/skills/` are also available here.",
  ],
  [
    "- `skills/`: reusable local procedures.",
    "- `.agents/skills/`: reusable skills (`<name>/SKILL.md`), available to every department.",
  ],
];

/** Replace AIOS-generated lines that still describe the old layout. Only exact lines are touched. */
export function rewriteLegacyContext(content: string): string {
  let next = content;
  for (const [from, to] of LEGACY_CONTEXT_LINES) next = next.split(from).join(to);
  return next;
}

async function rewriteLegacyContextLines(path: string, result: LayoutResult) {
  if (!(await isRegularFile(path))) return;
  const current = await readFile(path, "utf-8");
  const next = rewriteLegacyContext(current);
  if (next === current) return;
  await writeFile(path, next, "utf-8");
  result.changed.push(path);
}

// --- skills ---------------------------------------------------------------

/** Where displaced copies go so nothing is lost; not scanned as skills by either CLI. */
export function legacyDir(scopePath: string): string {
  return join(scopePath, ".agents", "legacy");
}

async function skillFolders(dir: string): Promise<string[]> {
  if (!(await isRealDirectory(dir))) return [];
  const out: string[] = [];
  for (const name of await readdir(dir)) {
    const path = join(dir, name);
    if ((await isRealDirectory(path)) && existsSync(join(path, "SKILL.md"))) out.push(name);
  }
  return out;
}

/** skills/<name> is the old source of truth: it wins over an existing .agents copy, which is kept under .agents/legacy. */
async function adoptCanonicalSkills(scopePath: string, sourceDir: string, result: LayoutResult) {
  const target = skillsDir(scopePath);
  for (const name of await skillFolders(sourceDir)) {
    const src = join(sourceDir, name);
    const dst = join(target, name);
    await mkdir(target, { recursive: true });
    if (existsSync(dst) || (await isSymlink(dst))) {
      if (await sameTree(src, dst)) {
        await rm(src, { recursive: true, force: true });
        result.changed.push(src);
        continue;
      }
      const parked = await park(scopePath, dst, `${name}-agents-copy`);
      result.notes.push(`${dst}: replaced by skills/${name}; the copy that was already in .agents/skills is kept at ${parked}.`);
    }
    await rename(src, dst);
    result.changed.push(src, dst);
  }
  await removeIfEmpty(sourceDir);
}

/**
 * Real skill folders under .claude/skills or .codex/skills. Copies committed
 * by older AIOS versions are mirrors of skills/: they are dropped when the
 * skill exists, and also when the skill was deleted from skills/ earlier, so
 * removed skills do not come back. Anything else is a skill a CLI created in
 * its own folder and is adopted; a clash with an existing skill is parked.
 */
async function adoptMirrorSkills(scopePath: string, parent: string, git: GitHistory, result: LayoutResult) {
  const sourceDir = join(scopePath, parent, "skills");
  const target = skillsDir(scopePath);
  for (const name of await skillFolders(sourceDir)) {
    const src = join(sourceDir, name);
    const dst = join(target, name);
    const committedMirror = await git.isTracked(src);
    if (existsSync(dst)) {
      if (committedMirror || (await sameTree(src, dst))) {
        await rm(src, { recursive: true, force: true });
        result.changed.push(src);
      } else {
        const parked = await park(scopePath, src, `${name}-from-${parent.replace(/^\./, "")}`);
        result.notes.push(`${src} differed from the existing .agents/skills/${name}; it is kept at ${parked}.`);
        result.changed.push(src, parked);
      }
      continue;
    }
    if (committedMirror && (await git.everTracked(join(scopePath, "skills", name)))) {
      await rm(src, { recursive: true, force: true });
      result.changed.push(src);
      result.notes.push(`${src}: an old copy of a skill that was removed from skills/ earlier; it was not restored (it remains in git history).`);
      continue;
    }
    await mkdir(target, { recursive: true });
    await rename(src, dst);
    result.changed.push(src, dst);
  }
  await removeIfEmpty(sourceDir);
  if (parent === ".codex") await removeIfEmpty(join(scopePath, parent));
}

async function park(scopePath: string, path: string, label: string): Promise<string> {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const dest = join(legacyDir(scopePath), `${label}-${stamp}`);
  await mkdir(legacyDir(scopePath), { recursive: true });
  await rename(path, dest);
  return dest;
}

async function sameTree(a: string, b: string): Promise<boolean> {
  const [left, right] = await Promise.all([lstat(a).catch(() => null), lstat(b).catch(() => null)]);
  if (!left || !right) return false;
  if (left.isSymbolicLink() || right.isSymbolicLink()) return false;
  if (left.isFile() && right.isFile()) return sameFile(a, b);
  if (!left.isDirectory() || !right.isDirectory()) return false;
  const [leftEntries, rightEntries] = await Promise.all([readdir(a), readdir(b)]);
  const names = [...new Set([...leftEntries, ...rightEntries])].filter((entry) => !IGNORABLE.has(entry));
  for (const entry of names) {
    if (!(await sameTree(join(a, entry), join(b, entry)))) return false;
  }
  return true;
}

/**
 * Point <scope>/.claude/skills/<name> and <scope>/.codex/skills/<name> at
 * <scope>/.agents/skills/<name>. Real directories found there (for example a
 * skill a CLI created in its own folder) are adopted into .agents/skills first.
 */
export async function ensureSkillLinks(scopePath: string, git: GitHistory = NO_GIT): Promise<LayoutResult> {
  const result: LayoutResult = { changed: [], notes: [] };
  for (const parent of LINK_PARENTS) await adoptMirrorSkills(scopePath, parent, git, result);

  const source = skillsDir(scopePath);
  const names = (await isRealDirectory(source))
    ? (await readdir(source)).filter((name) => existsSync(join(source, name, "SKILL.md")))
    : [];

  for (const parent of LINK_PARENTS) {
    const linkDir = join(scopePath, parent, "skills");
    if (!names.length && !existsSync(linkDir)) continue;
    await mkdir(linkDir, { recursive: true });
    for (const entry of await readdir(linkDir)) {
      const path = join(linkDir, entry);
      if (!(await isSymlink(path))) continue;
      const expected = await realpath(join(source, entry)).catch(() => null);
      const actual = await realpath(path).catch(() => null);
      if (!names.includes(entry) || !expected || actual !== expected) await unlinkDir(path);
    }
    for (const name of names) {
      const path = join(linkDir, name);
      if (existsSync(path) || (await isSymlink(path))) continue;
      await linkDirectory(join(source, name), path);
    }
    await removeIfEmpty(linkDir);
    await removeIfEmpty(join(scopePath, parent));
  }
  return result;
}

async function linkDirectory(target: string, path: string) {
  if (process.platform === "win32") {
    await symlink(resolve(target), path, "junction");
    return;
  }
  await symlink(join("..", "..", ".agents", "skills", target.split(/[\\/]/).pop() as string), path, "dir");
}

async function unlinkDir(path: string) {
  if (process.platform === "win32") await rmdir(path).catch(() => unlink(path));
  else await unlink(path);
}

// --- gitignore ------------------------------------------------------------

export async function ensureLayoutGitignore(repoDir: string): Promise<boolean> {
  const path = join(repoDir, ".gitignore");
  const current = existsSync(path) ? await readFile(path, "utf-8") : "";
  const lines = current.split(/\r?\n/).map((line) => line.trim());
  const missing = LAYOUT_GITIGNORE_BLOCK.slice(1).filter((pattern) => !lines.includes(pattern));
  if (!missing.length) return false;
  const block = lines.includes(LAYOUT_GITIGNORE_BLOCK[0]) ? missing : [LAYOUT_GITIGNORE_BLOCK[0], ...missing];
  const prefix = current && !current.endsWith("\n") ? `${current}\n` : current;
  const spacer = prefix.trim() ? "\n" : "";
  await writeFile(path, `${prefix}${spacer}${block.join("\n")}\n`, "utf-8");
  return true;
}

// --- helpers --------------------------------------------------------------

function normalize(text: string): string {
  return text.replace(/\r\n/g, "\n");
}

function ensureTrailingNewline(text: string): string {
  return text.endsWith("\n") ? text : `${text}\n`;
}

function stripManagedBlocks(text: string): string {
  return text.replace(/<!-- aios:managed:([\w-]+) start -->[\s\S]*?<!-- aios:managed:\1 end -->/g, "");
}

async function samePath(a: string, b: string): Promise<boolean> {
  const [left, right] = await Promise.all([realpath(a).catch(() => null), realpath(b).catch(() => null)]);
  return !!left && left === right;
}

async function sameFile(a: string, b: string): Promise<boolean> {
  const [left, right] = await Promise.all([readFile(a), readFile(b)]);
  return left.equals(right);
}

async function isRegularFile(path: string): Promise<boolean> {
  const info = await lstat(path).catch(() => null);
  return !!info?.isFile();
}

async function isRealDirectory(path: string): Promise<boolean> {
  const info = await lstat(path).catch(() => null);
  return !!info?.isDirectory() && !info.isSymbolicLink();
}

async function isSymlink(path: string): Promise<boolean> {
  const info = await lstat(path).catch(() => null);
  return !!info?.isSymbolicLink();
}

async function removeIfEmpty(path: string) {
  if (!(await isRealDirectory(path))) return;
  const entries = await readdir(path);
  if (entries.some((entry) => !IGNORABLE.has(entry))) return;
  await rm(path, { recursive: true, force: true });
}
