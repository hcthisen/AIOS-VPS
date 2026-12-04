// Goal contracts and the checks the runner executes itself.
//
// A contract states what "done" means in terms the runner can verify without
// asking the agent: a file that must exist, a command that must exit 0, or a
// URL that must answer. Agents never decide on their own that a goal is done.

import { spawn } from "child_process";
import { existsSync, statSync } from "fs";
import { isAbsolute, join, normalize, relative } from "path";

export interface GoalMilestone {
  title: string;
  proof: string;
}

export interface GoalContract {
  outcome: string;
  done_when: string[];
  milestones: GoalMilestone[];
  not_now: string[];
  ask_me_first: string[];
}

export interface CheckResult {
  check: string;
  ok: boolean;
  detail: string;
}

function strings(value: unknown): string[] {
  if (!Array.isArray(value)) return typeof value === "string" && value.trim() ? [value.trim()] : [];
  return value
    .map((entry) => {
      if (typeof entry === "string") return entry.trim();
      if (entry && typeof entry === "object") {
        const [key, val] = Object.entries(entry)[0] || [];
        if (key && typeof val === "string") return `${key}: ${val}`.trim();
      }
      return "";
    })
    .filter(Boolean);
}

/** Normalize a contract from YAML or agent JSON; null when it has no outcome or no runnable check. */
export function normalizeContract(raw: unknown): GoalContract | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const input = raw as Record<string, unknown>;
  const outcome = typeof input.outcome === "string" ? input.outcome.trim() : "";
  const doneWhen = strings(input.done_when ?? input.doneWhen).filter((check) => parseCheck(check) !== null);
  if (!outcome || !doneWhen.length) return null;
  const milestones = Array.isArray(input.milestones)
    ? input.milestones
      .map((entry: any) => (typeof entry === "string"
        ? { title: entry.trim(), proof: "" }
        : { title: String(entry?.title || "").trim(), proof: String(entry?.proof || "").trim() }))
      .filter((milestone) => milestone.title)
    : [];
  return {
    outcome,
    done_when: doneWhen,
    milestones,
    not_now: strings(input.not_now ?? input.notNow),
    ask_me_first: strings(input.ask_me_first ?? input.askMeFirst),
  };
}

export function contractsEqual(a: GoalContract | null, b: GoalContract | null): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

export type ParsedCheck = { type: "file"; value: string } | { type: "command"; value: string } | { type: "url"; value: string };

export function parseCheck(check: string): ParsedCheck | null {
  const match = String(check || "").match(/^\s*(file|command|url)\s*:\s*(.+?)\s*$/i);
  if (!match) return null;
  const type = match[1].toLowerCase() as ParsedCheck["type"];
  const value = match[2];
  if (type === "url" && !/^https?:\/\//i.test(value)) return null;
  return { type, value };
}

/** Run every done_when check from the goal's folder. */
export async function runChecks(contract: GoalContract, scopeDir: string, env: NodeJS.ProcessEnv = process.env): Promise<CheckResult[]> {
  const results: CheckResult[] = [];
  for (const check of contract.done_when) {
    const parsed = parseCheck(check);
    if (!parsed) {
      results.push({ check, ok: false, detail: "not a file:, command: or url: check" });
      continue;
    }
    try {
      if (parsed.type === "file") results.push({ check, ...fileCheck(scopeDir, parsed.value) });
      else if (parsed.type === "command") results.push({ check, ...(await commandCheck(scopeDir, parsed.value, env)) });
      else results.push({ check, ...(await urlCheck(parsed.value)) });
    } catch (e: any) {
      results.push({ check, ok: false, detail: String(e?.message || e) });
    }
  }
  return results;
}

export function allPassed(results: CheckResult[]): boolean {
  return results.length > 0 && results.every((result) => result.ok);
}

function fileCheck(scopeDir: string, value: string): { ok: boolean; detail: string } {
  const target = isAbsolute(value) ? normalize(value) : normalize(join(scopeDir, value));
  if (!existsSync(target)) return { ok: false, detail: `missing: ${relative(scopeDir, target) || value}` };
  const info = statSync(target);
  if (info.isFile() && info.size === 0) return { ok: false, detail: "file is empty" };
  return { ok: true, detail: info.isDirectory() ? "folder exists" : `${info.size} bytes` };
}

function commandCheck(scopeDir: string, command: string, env: NodeJS.ProcessEnv): Promise<{ ok: boolean; detail: string }> {
  return new Promise((resolve) => {
    const child = spawn(command, { cwd: scopeDir, env, shell: true, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    const keep = (chunk: Buffer) => { output = `${output}${chunk.toString("utf-8")}`.slice(-600); };
    child.stdout?.on("data", keep);
    child.stderr?.on("data", keep);
    // Checks run inside the goal queue and the heartbeat; keep them short.
    const timer = setTimeout(() => { try { child.kill("SIGKILL"); } catch {} }, 60 * 1000);
    child.on("error", (e) => { clearTimeout(timer); resolve({ ok: false, detail: String(e?.message || e) }); });
    child.on("exit", (code) => {
      clearTimeout(timer);
      const tail = output.trim().split(/\r?\n/).slice(-3).join(" | ");
      resolve({ ok: code === 0, detail: `exit ${code}${tail ? `: ${tail}` : ""}` });
    });
  });
}

async function urlCheck(url: string): Promise<{ ok: boolean; detail: string }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);
  try {
    const response = await fetch(url, { signal: controller.signal, redirect: "follow" });
    return { ok: response.ok, detail: `HTTP ${response.status}` };
  } finally {
    clearTimeout(timer);
  }
}

export function formatContract(contract: GoalContract, milestonesDone: string[] = []): string {
  const done = new Set(milestonesDone.map((title) => title.trim().toLowerCase()));
  const sections = [
    `**Outcome:** ${contract.outcome}`,
    ["**Done when** (AIOS checks these itself):", ...contract.done_when.map((check) => `- \`${check}\``)].join("\n"),
  ];
  if (contract.milestones.length) {
    sections.push(["**Milestones:**", ...contract.milestones.map((milestone) => `- [${done.has(milestone.title.toLowerCase()) ? "x" : " "}] ${milestone.title}${milestone.proof ? ` (proof: ${milestone.proof})` : ""}`)].join("\n"));
  }
  if (contract.not_now.length) sections.push(`**Not now:** ${contract.not_now.join("; ")}`);
  if (contract.ask_me_first.length) sections.push(`**Ask the owner first about:** ${contract.ask_me_first.join("; ")}`);
  return sections.join("\n\n");
}
