// Every non-chat run ends by writing a small result that the runner reads.
// The agent writes JSON to $AIOS_RESULT_FILE (outside the repository, so it is
// never committed). A fenced ```aios-result block in the final message is
// accepted as a fallback. The runner, not the agent, acts on the result.

import { existsSync } from "fs";
import { readFile } from "fs/promises";
import { join } from "path";

import { config } from "../config";

export type RunOutcome = "progress" | "nothing_to_do" | "blocked" | "done_claimed";
export type GoalVerdict = "on_track" | "drifting" | "circling" | "blocked" | "done";
export type RunKind = "task" | "work" | "review" | "intake" | "chat";

export interface RunResult {
  outcome: RunOutcome | null;
  summary: string | null;
  waitingOn: string | null;
  question: string | null;
  suggestedAnswer: string | null;
  verdict: GoalVerdict | null;
  contract: Record<string, unknown> | null;
  plan: string | null;
}

const OUTCOMES: RunOutcome[] = ["progress", "nothing_to_do", "blocked", "done_claimed"];
const VERDICTS: GoalVerdict[] = ["on_track", "drifting", "circling", "blocked", "done"];

export function resultFilePath(runId: string): string {
  return join(config.logsDir, "runs", runId.slice(0, 2), `${runId}.result.json`);
}

export function eventsFilePath(runId: string): string {
  return join(config.logsDir, "runs", runId.slice(0, 2), `${runId}.jsonl`);
}

export function buildResultInstructions(kind: RunKind): string {
  if (kind === "chat") return "";
  const fields = [
    '  "outcome": "progress" | "nothing_to_do" | "blocked" | "done_claimed",',
    '  "summary": "one line: what changed, or why nothing did",',
    '  "waiting_on": "what would unblock or wake this, or null",',
    '  "question": "one question only the owner can answer, or null",',
    '  "suggested_answer": "your recommended answer to that question, or null"',
  ];
  if (kind === "review") fields.push('  ,"verdict": "on_track" | "drifting" | "circling" | "blocked" | "done"', '  ,"plan": "the corrected plan for the next work runs, in a few lines"');
  if (kind === "intake") fields.push('  ,"contract": { "outcome": "...", "done_when": ["file: path", "command: shell command", "url: https://..."], "milestones": [{"title": "...", "proof": "..."}], "not_now": ["..."], "ask_me_first": ["..."] }');
  return [
    "",
    "---",
    "When you finish, write your result as JSON to the file named in the AIOS_RESULT_FILE environment variable (create it; it lives outside the repository):",
    "{",
    ...fields,
    "}",
    "Use \"nothing_to_do\" when there is genuinely nothing useful to do right now: that is a good result, not a failure. Do not invent work to look busy.",
    "Use \"blocked\" only when you cannot continue without something you cannot get yourself; decide everything else yourself and note it.",
    "If you cannot write the file, end your final message with the same JSON inside a ```aios-result fenced block.",
  ].join("\n");
}

function str(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const clean = value.trim();
  return clean && clean.toLowerCase() !== "null" ? clean : null;
}

export function normalizeRunResult(raw: any): RunResult {
  const outcomeRaw = str(raw?.outcome)?.toLowerCase().replace(/[\s-]+/g, "_") || null;
  const outcome = outcomeRaw === "done" ? "done_claimed" : (OUTCOMES.includes(outcomeRaw as RunOutcome) ? outcomeRaw as RunOutcome : null);
  const verdictRaw = str(raw?.verdict)?.toLowerCase().replace(/[\s-]+/g, "_") || null;
  return {
    outcome,
    summary: str(raw?.summary),
    waitingOn: str(raw?.waiting_on ?? raw?.waitingOn),
    question: str(raw?.question),
    suggestedAnswer: str(raw?.suggested_answer ?? raw?.suggestedAnswer),
    verdict: VERDICTS.includes(verdictRaw as GoalVerdict) ? verdictRaw as GoalVerdict : null,
    contract: raw?.contract && typeof raw.contract === "object" && !Array.isArray(raw.contract) ? raw.contract : null,
    plan: str(raw?.plan),
  };
}

export function extractFencedResult(text: string | null | undefined): any | null {
  if (!text) return null;
  const match = text.match(/```aios-result\s*\n([\s\S]*?)```/);
  if (!match) return null;
  try {
    return JSON.parse(match[1]);
  } catch {
    return null;
  }
}

export async function readRunResult(runId: string, finalMessage: string | null): Promise<RunResult | null> {
  const path = resultFilePath(runId);
  if (existsSync(path)) {
    try {
      return normalizeRunResult(JSON.parse(await readFile(path, "utf-8")));
    } catch {
      // fall through to the fenced block
    }
  }
  const fenced = extractFencedResult(finalMessage);
  return fenced ? normalizeRunResult(fenced) : null;
}

/** Drop the fenced result block from a message meant for a human. */
export function stripFencedResult(text: string): string {
  return text.replace(/```aios-result\s*\n[\s\S]*?```/g, "").trim();
}

// ---------- movement ------------------------------------------------------

export type Movement = "none" | "state" | "output" | "unknown";

// Files that record status rather than produce work.
const STATE_PATTERNS = [
  /(^|\/)goals\//,
  /(^|\/)cron\//,
  /(^|\/)logs\//,
  /(^|\/)outbox\//,
  /(^|\/)_org\.md$/,
  /(^|\/)org\.md$/,
  /(^|\/)\.gitkeep$/,
];

/**
 * Classify a run's commit by what it changed inside its own scope.
 * `scopeRel` is the department folder ("" for root). Root runs ignore files
 * inside department folders, which belong to those departments.
 */
export function classifyMovement(files: string[], scopeRel: string, departmentFolders: string[] = []): Movement {
  const prefix = scopeRel ? `${scopeRel.replace(/\/+$/, "")}/` : "";
  const inScope = files
    .map((file) => file.replace(/\\/g, "/"))
    .filter((file) => (prefix ? file.startsWith(prefix) : !departmentFolders.some((dept) => file.startsWith(`${dept}/`))))
    .map((file) => file.slice(prefix.length));
  if (!inScope.length) return "none";
  return inScope.every((file) => STATE_PATTERNS.some((pattern) => pattern.test(file))) ? "state" : "output";
}
