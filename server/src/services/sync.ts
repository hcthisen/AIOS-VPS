// System-managed sync layer.
//
// - Migrate legacy layouts (CLAUDE.md, skills/, .claude/skills, .codex/skills)
//   to one AGENTS.md and one .agents/skills folder per scope.
// - Copy root org.md into every department.
// - Regenerate _org.md (list of departments + one-line summaries) per folder.
// - Link .agents/skills into .claude/skills and .codex/skills (gitignored).
//
// Commits as "aios: sync" so system-generated churn is separable from operator edits.

import { lstat, readFile, writeFile, mkdir } from "fs/promises";
import { existsSync } from "fs";
import { join, relative, sep } from "path";

import { config } from "../config";
import { db } from "../db";
import { getCurrentCompanyId } from "../company-context";
import { ensureRootDepartmentName, getRootDepartment, listDepartments, pruneMissingDepartmentsFromAiosYaml } from "./departments";
import { buildDefaultReadmeMd, buildDepartmentContextMd, buildLegacyReadmeMdV1, ensureAutomationWorkspace, gitRun, rootDisplayNameFromYaml, readAiosYaml, syncRepoWithRemote } from "./repo";
import { getClaim } from "./claims";
import { GitHistory, ensureLayoutGitignore, ensureSkillLinks, instructionsPath, migrateScopeLayout } from "./layout";
import { log } from "../log";
import { sendNotification } from "./notifications";
import { applyOutboxInstructions } from "./outboxInstructions";
import { outboxInstructionsBody } from "./outboxInstructionsBody";

async function writeIfChanged(path: string, content: string): Promise<boolean> {
  try {
    const prev = await readFile(path, "utf-8");
    if (prev === content) return false;
  } catch {}
  await mkdir(require("path").dirname(path), { recursive: true });
  await writeFile(path, content, "utf-8");
  return true;
}

async function readFirstLineDescription(contextPath: string): Promise<string> {
  try {
    const raw = await readFile(contextPath, "utf-8");
    const lines = raw.split(/\r?\n/);
    for (const ln of lines) {
      const cleaned = ln.replace(/^#+\s*/, "").trim();
      if (cleaned) return cleaned.slice(0, 200);
    }
  } catch {}
  return "(no AGENTS.md)";
}

async function ensureRootReadme(rootName: string): Promise<boolean> {
  const path = join(config.repoDir, "README.md");
  const next = buildDefaultReadmeMd(rootName);
  if (!existsSync(path)) {
    await writeFile(path, next, "utf-8");
    return true;
  }
  const current = await readFile(path, "utf-8").catch(() => "");
  const isOldScaffold = /^# .+\r?\n\r?\nManaged by AIOS\. See `aios\.yaml` for the department list\.\r?\n?$/.test(current);
  const isOldGeneratedReadme = current.includes("Active goals are evaluated once per heartbeat");
  const generatedName = current.match(/^# (.+)\r?\n/)?.[1] ?? rootName;
  const isLegacyLayoutReadme = current.replace(/\r\n/g, "\n") === buildLegacyReadmeMdV1(generatedName);
  if (!isOldScaffold && !isOldGeneratedReadme && !isLegacyLayoutReadme) return false;
  if (current === next) return false;
  await writeFile(path, next, "utf-8");
  return true;
}

export interface SyncResult {
  changed: string[];
  conflicts: Array<{ path: string; message: string }>;
  removedDepartments: string[];
  /** Files changed by moving a legacy layout to AGENTS.md and .agents/skills. */
  migrated: string[];
  migrationNotes: string[];
}

export async function runSyncLayer(opts: { commit?: boolean } = { commit: true }): Promise<SyncResult> {
  const out: SyncResult = { changed: [], conflicts: [], removedDepartments: [], migrated: [], migrationNotes: [] };
  const removedDepartments = await pruneMissingDepartmentsFromAiosYaml();
  if (removedDepartments.length) {
    out.removedDepartments.push(...removedDepartments);
    out.changed.push(join(config.repoDir, "aios.yaml"));
    clearRemovedDepartmentState(removedDepartments);
  }
  const root = await getRootDepartment();
  const depts = await listDepartments();
  const scopes = [root, ...depts];
  const yaml = await readAiosYaml();
  const rootNamePath = await ensureRootDepartmentName();
  if (rootNamePath) out.changed.push(rootNamePath);

  // 0. Layout: one AGENTS.md and one .agents/skills per scope. Legacy files are
  // folded in on every sync, so repos updated from older AIOS versions and files
  // a CLI recreates later are both handled. Scopes with a running agent are
  // skipped and picked up on a later sync.
  if (await ensureLayoutGitignore(config.repoDir)) out.changed.push(join(config.repoDir, ".gitignore"));
  const idleScopes = scopes.filter((scope) => !isScopeBusy(scope.name));
  const git = repoGitHistory();
  for (const scope of idleScopes) {
    try {
      const legacySkillsFolder = !(scope.isRoot && depts.some((dept) => dept.name === "skills"));
      const migrated = await migrateScopeLayout(scope.path, { legacySkillsFolder, git });
      out.migrated.push(...migrated.changed);
      out.migrationNotes.push(...migrated.notes);
    } catch (e: any) {
      out.conflicts.push({ path: scope.path, message: `layout migration failed: ${String(e?.message || e)}` });
    }
  }
  out.changed.push(...out.migrated);

  // 1. Missing instruction files are bootstrap-only: create generic AIOS
  // guidance when AGENTS.md is absent, otherwise preserve the operator's file.
  // 1b. Ensure root/departments have the standard automation folders,
  // default non-destructive skills, and owner-notification instructions.
  // Busy scopes wait until they have been migrated, so nothing here races the
  // migration of a scope that still has its old layout.
  for (const scope of idleScopes) {
    try {
      await ensureGenericProviderInstructions(scope, scope.isRoot ? rootDisplayNameFromYaml(yaml) : scope.name, out);
      out.changed.push(...(await ensureAutomationWorkspace(scope.path)));
      if (await applyOutboxInstructions(scope.name)) {
        out.changed.push(instructionsPath(scope.path));
      }
    } catch (e: any) {
      out.conflicts.push({ path: scope.path, message: `workspace setup failed: ${String(e?.message || e)}` });
    }
  }
  if (await ensureRootReadme(rootDisplayNameFromYaml(yaml))) {
    out.changed.push(join(config.repoDir, "README.md"));
  }

  // 2. org.md propagation.
  const rootOrg = join(config.repoDir, "org.md");
  if (existsSync(rootOrg)) {
    const orgBody = await readFile(rootOrg, "utf-8");
    for (const dept of depts) {
      const dst = join(dept.path, "org.md");
      if (await writeIfChanged(dst, orgBody)) out.changed.push(dst);
    }
  }

  // 3. _org.md per department.
  const summaries: Array<{ name: string; line: string }> = [];
  for (const dept of depts) {
    summaries.push({ name: dept.name, line: await readFirstLineDescription(dept.contextPath) });
  }
  const orgMap = [
    "# Organization map (auto-generated by AIOS; do not edit by hand)",
    "",
    ...summaries.map((summary) => `- **${summary.name}**: ${summary.line}`),
    "",
  ].join("\n");
  for (const dept of scopes) {
    const dst = join(dept.path, "_org.md");
    if (await writeIfChanged(dst, orgMap)) out.changed.push(dst);
  }

  // 4. Skill links. .agents/skills is the only skill folder; Claude Code reads
  //    .claude/skills and older Codex builds read .codex/skills, so link each
  //    skill there. The links are gitignored and rebuilt here every time.
  for (const scope of idleScopes) {
    try {
      const linked = await ensureSkillLinks(scope.path, git);
      out.migrated.push(...linked.changed);
      out.migrationNotes.push(...linked.notes);
      out.changed.push(...linked.changed);
    } catch (e: any) {
      out.conflicts.push({ path: scope.path, message: `skill links failed: ${String(e?.message || e)}` });
    }
  }

  // 5. Older AIOS versions committed the provider skill copies. They are links
  //    now and gitignored, so drop them from the index explicitly (git would
  //    otherwise keep following a Windows junction and never see the change).
  try {
    const untracked = await untrackGeneratedSkillLinks(idleScopes.map((scope) => scope.path));
    out.migrated.push(...untracked);
    out.changed.push(...untracked);
  } catch (e: any) {
    out.conflicts.push({ path: config.repoDir, message: `could not untrack generated skill links: ${String(e?.message || e)}` });
  }

  if (out.changed.length && opts.commit !== false) {
    try {
      await gitRun(["add", "-A"]);
      const { stdout: status } = await gitRun(["status", "--porcelain"]);
      if (status.trim()) {
        const message = out.migrated.length ? "aios: move instructions to AGENTS.md and skills to .agents/skills" : "aios: sync";
        await gitRun(["commit", "-m", message]);
        await syncRepoWithRemote({ notifyOnRemoteWins: true });
      }
    } catch (e: any) {
      log.warn("sync: commit/push failed", e?.message || e);
    }
  }

  if (out.migrationNotes.length) {
    const lines = out.migrationNotes.map((note) => `- ${note}`).join("\n");
    await notifyOnce("AIOS layout update", `AIOS moved this repository to one AGENTS.md and one .agents/skills folder per scope. Older copies remain in git history or under .agents/legacy/. Review these items:\n${lines}`);
  }

  if (out.conflicts.length) {
    const lines = out.conflicts.map((conflict) => `- ${conflict.path}: ${conflict.message}`).join("\n");
    await notifyOnce("AIOS sync conflict", `AIOS sync detected conflicts and left files unchanged.\n${lines}`);
  }

  return out;
}

function clearRemovedDepartmentState(departments: string[]) {
  for (const department of departments) {
    const abs = join(config.repoDir, department);
    db.prepare("DELETE FROM backlog WHERE company_id = ? AND department = ?").run(getCurrentCompanyId(), department);
    db.prepare("DELETE FROM claims WHERE company_id = ? AND department = ?").run(getCurrentCompanyId(), department);
    db.prepare("DELETE FROM cron_state WHERE company_id = ? AND (path = ? OR path LIKE ?)").run(getCurrentCompanyId(), abs, `${abs}%`);
    db.prepare("DELETE FROM goal_state WHERE company_id = ? AND (path = ? OR path LIKE ?)").run(getCurrentCompanyId(), abs, `${abs}%`);
  }
}

async function ensureGenericProviderInstructions(
  scope: { name: string; path: string; isRoot?: boolean },
  displayName: string,
  out: SyncResult,
) {
  const agents = instructionsPath(scope.path);
  // lstat, not existsSync: a dangling AGENTS.md symlink must not be written through.
  if (await lstat(agents).catch(() => null)) return;

  const body = scope.isRoot
    ? buildGenericRootContextMd(displayName)
    : buildDepartmentContextMd(scope.name);
  await writeFile(agents, body, "utf-8");
  out.changed.push(agents);
}

/**
 * Older AIOS versions committed copies under .claude/skills and .codex/skills.
 * Those entries are links now (and gitignored), so remove them from the index
 * by path. Other tracked files in those folders are left alone.
 */
async function untrackGeneratedSkillLinks(scopePaths: string[]): Promise<string[]> {
  if (!existsSync(join(config.repoDir, ".git"))) return [];
  const removed: string[] = [];
  for (const scope of scopePaths) {
    for (const parent of [".claude", ".codex"]) {
      const linkDir = join(scope, parent, "skills");
      const { stdout } = await gitRun(["ls-files", "--", repoRel(linkDir)]);
      const tracked = stdout.split(/\r?\n/).filter(Boolean);
      if (!tracked.length) continue;
      const linkRel = repoRel(linkDir);
      const stale = [];
      for (const file of tracked) {
        const name = file.slice(linkRel.length + 1).split("/")[0];
        const info = await lstat(join(linkDir, name)).catch(() => null);
        if (info?.isSymbolicLink()) stale.push(file);
      }
      if (!stale.length) continue;
      await gitRun(["update-index", "--force-remove", "--", ...stale]);
      removed.push(...stale.map((file) => join(config.repoDir, file)));
    }
  }
  return removed;
}

function repoRel(abs: string): string {
  return relative(config.repoDir, abs).split(sep).join("/");
}

function repoGitHistory(): GitHistory | undefined {
  if (!existsSync(join(config.repoDir, ".git"))) return undefined;
  const ask = async (args: string[]) => {
    try {
      return !!(await gitRun(args)).stdout.trim();
    } catch {
      return false;
    }
  };
  return {
    isTracked: (abs) => ask(["ls-files", "--", repoRel(abs)]),
    everTracked: (abs) => ask(["log", "--all", "--format=%H", "-n", "1", "--", repoRel(abs)]),
  };
}

// The same conflict can persist across many heartbeats; tell the owner once
// per distinct message instead of every minute.
const lastNotified = new Map<string, string>();

async function notifyOnce(title: string, body: string) {
  const key = `${config.repoDir}\u0000${title}`;
  if (lastNotified.get(key) === body) return;
  lastNotified.set(key, body);
  await sendNotification(body, title).catch(() => {});
}

function isScopeBusy(name: string): boolean {
  const claim = getClaim(name);
  return !!claim && claim.expires_at > Date.now();
}

function buildGenericRootContextMd(displayName: string): string {
  const name = String(displayName || "Root").trim() || "Root";
  return `# ${name} AIOS root

One-line summary: Generic AIOS root workspace instructions. Add organization-specific context in \`org.md\` when available.

## Scope of this repository
- This repository is managed by AIOS as an autonomous operating workspace.
- \`_root\` is the repository root and can be used for maintenance or cross-department work.
- Top-level folders listed in \`aios.yaml\` are department scopes.

## Local structure
- \`cron/\`: scheduled prompts for recurring work.
- \`goals/\`: long-running objectives or scheduled wakeups.
- \`.agents/skills/\`: reusable skills (\`<name>/SKILL.md\`), available to every department.
- \`webhooks/\`: prompt files for public webhook handlers.
- \`outbox/\`: owner-facing notifications for dashboard, Telegram, or email delivery.

## Working rules
- Use written files in this repository as the source of truth.
- Prefer local department files when work is scoped to one department.
- Use \`aios.yaml\` and department folders to understand available scopes.
- If \`org.md\` or \`_org.md\` exists, read it before cross-department work.

${managedOwnerNotificationsBlock()}
`;
}

function managedOwnerNotificationsBlock(): string {
  return `<!-- aios:managed:owner-notifications start -->
${outboxInstructionsBody()}
<!-- aios:managed:owner-notifications end -->`;
}
