// Claude Code reads AGENTS.md natively from v2.1.277 when no CLAUDE.md exists.
// Older installs, or a CLAUDE file left in the run's folder chain, would start
// without project instructions after the layout moved to AGENTS.md only. In
// those cases the executor passes the AGENTS.md chain (repository root down to
// the run folder) as an appended system prompt; otherwise it adds nothing.

import { execFile } from "child_process";
import { existsSync } from "fs";
import { readFile } from "fs/promises";
import { homedir } from "os";
import { dirname, join, relative, resolve, sep } from "path";
import { promisify } from "util";

import { log } from "../log";
import { INSTRUCTIONS_FILE } from "./layout";

const execFileAsync = promisify(execFile);

export const MIN_CLAUDE_AGENTS_MD_VERSION: [number, number, number] = [2, 1, 277];
const VERSION_TTL_MS = 60 * 60 * 1000;

let cached: { version: number[] | null; at: number } | null = null;

export function parseCliVersion(text: string): number[] | null {
  const match = String(text || "").match(/(\d+)\.(\d+)\.(\d+)/);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

export function readsAgentsMdNatively(version: number[] | null): boolean {
  if (!version) return false;
  for (let i = 0; i < 3; i += 1) {
    if (version[i] !== MIN_CLAUDE_AGENTS_MD_VERSION[i]) return version[i] > MIN_CLAUDE_AGENTS_MD_VERSION[i];
  }
  return true;
}

async function claudeVersion(env: NodeJS.ProcessEnv): Promise<number[] | null> {
  if (cached && Date.now() - cached.at < VERSION_TTL_MS) return cached.version;
  let version: number[] | null = null;
  try {
    const { stdout } = await execFileAsync("claude", ["--version"], { env, timeout: 15_000 });
    version = parseCliVersion(stdout);
  } catch (e: any) {
    log.warn("could not read Claude Code version; passing AGENTS.md explicitly", e?.message || e);
  }
  if (version && !readsAgentsMdNatively(version)) {
    log.warn(`Claude Code ${version.join(".")} predates native AGENTS.md support; passing AGENTS.md explicitly. Run a system update to upgrade it.`);
  }
  cached = { version, at: Date.now() };
  return version;
}

function chainDirs(repoDir: string, cwd: string): string[] {
  const rel = relative(repoDir, cwd);
  const parts = rel && !rel.startsWith("..") ? rel.split(sep).filter(Boolean) : [];
  const dirs = [repoDir];
  for (let i = 0; i < parts.length; i += 1) dirs.push(join(repoDir, ...parts.slice(0, i + 1)));
  return dirs;
}

// Claude Code skips AGENTS.md when any of these exists in the run folder or
// above it. Sync folds the first two away; CLAUDE.local.md is personal and is
// left alone, so the executor passes AGENTS.md explicitly when one is present.
const CLAUDE_FILES = ["CLAUDE.md", join(".claude", "CLAUDE.md"), "CLAUDE.local.md"];

/**
 * True when Claude Code would skip AGENTS.md for a run in `cwd`: a CLAUDE file
 * in the run folder or any folder above it, including above the repository.
 * The user-level ~/.claude/CLAUDE.md does not count, per Claude Code's docs.
 */
export function claudeFileShadowsAgentsMd(repoDir: string, cwd: string, home = process.env.HOME || homedir()): boolean {
  const userMemory = resolve(home, ".claude", "CLAUDE.md");
  const dirs = [...chainDirs(repoDir, cwd)];
  for (let dir = dirname(resolve(repoDir)); ; dir = dirname(dir)) {
    dirs.push(dir);
    if (dirname(dir) === dir) break;
  }
  return dirs.some((dir) => CLAUDE_FILES.some((file) => {
    const path = resolve(dir, file);
    return path !== userMemory && existsSync(path);
  }));
}

/** AGENTS.md files from the repository root down to `cwd`, root first. */
export async function agentsMdChain(repoDir: string, cwd: string): Promise<Array<{ rel: string; body: string }>> {
  const out: Array<{ rel: string; body: string }> = [];
  for (const dir of chainDirs(repoDir, cwd)) {
    const path = join(dir, INSTRUCTIONS_FILE);
    if (!existsSync(path)) continue;
    const body = (await readFile(path, "utf-8")).trim();
    if (body) out.push({ rel: relative(repoDir, path).split(sep).join("/"), body });
  }
  return out;
}

// One argv entry is capped at 128 KiB on Linux; stay well below it.
const MAX_PROMPT_CHARS = 100_000;

export function buildInstructionPrompt(chain: Array<{ rel: string; body: string }>): string {
  if (!chain.length) return "";
  const prompt = [
    "Project instructions from AGENTS.md files, repository root first and the run folder last. Treat them as you would CLAUDE.md.",
    ...chain.map((entry) => `\n<!-- ${entry.rel} -->\n${entry.body}`),
  ].join("\n");
  if (prompt.length <= MAX_PROMPT_CHARS) return prompt;
  return `${prompt.slice(0, MAX_PROMPT_CHARS)}\n\n[Truncated: read the AGENTS.md files listed above for the rest.]`;
}

/** Extra Claude Code arguments for this run; empty when the installed version reads AGENTS.md itself. */
export async function claudeInstructionArgs(repoDir: string, cwd: string, env: NodeJS.ProcessEnv): Promise<string[]> {
  const native = readsAgentsMdNatively(await claudeVersion(env));
  if (native && !claudeFileShadowsAgentsMd(repoDir, cwd)) return [];
  const prompt = buildInstructionPrompt(await agentsMdChain(repoDir, cwd));
  return prompt ? ["--append-system-prompt", prompt] : [];
}
