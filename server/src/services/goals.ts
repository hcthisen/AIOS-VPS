// Goal engine: measurable goals that cannot circle unnoticed.
//
// A goal has a contract (outcome, checks the runner executes, milestones,
// out of scope, ask-me-first). The runner, not the agent, decides what runs
// next: an intake run that proposes the contract, work runs that move
// milestones, and review runs, a fresh session told to assume the goal is not
// progressing, that judge from files and git history instead of the worker's
// own summaries. Stop rules are enforced here:
//   - two work runs without movement trigger a review;
//   - two "circling" verdicts in a row pause the goal and ask the owner;
//   - "done" counts only when the runner's own checks pass and a review agrees;
//   - "nothing to do" sleeps the goal until something in its folder changes.
// Goals written before contracts existed keep running; they get one intake run
// that proposes a contract for the owner to approve.

import { createHash } from "crypto";
import { existsSync } from "fs";
import { readFile, writeFile } from "fs/promises";
import { join, relative, sep } from "path";
import cronParser from "cron-parser";
import matter from "gray-matter";

import { config } from "../config";
import { db } from "../db";
import { getCurrentCompanyId } from "../company-context";
import { log } from "../log";
import { Goal, GoalStatus, listDepartments, listGoals, ROOT_DEPARTMENT_NAME } from "./departments";
import { Provider, RunFinishedPayload, startRun } from "./executor";
import {
  CheckResult, GoalContract, allPassed, contractsEqual, formatContract, normalizeContract, runChecks,
} from "./goalContract";
import { closeInboxItems, createInboxItem, InboxItem, registerInboxHandler } from "./inbox";
import { commitRepoPaths, gitRun, isGitWorktreeBlocked } from "./repo";
import { GoalVerdict, Movement, RunKind, RunOutcome, RunResult } from "./runResult";
import { runEvents } from "./runs";
import { schedulerCronOptions } from "./time";

export const MIN_GOAL_INTERVAL_MS = 10 * 60_000;
export const DEFAULT_REVIEW_EVERY = 3;
const SLEEP_RECHECK_MS = 7 * 24 * 60 * 60 * 1000;

// ---------- runtime state (outside the repo) -------------------------------

export interface GoalRuntime {
  path: string;
  approved_contract: string | null;
  approved_at: number | null;
  proposed_contract: string | null;
  intake_run_id: string | null;
  work_runs_since_review: number;
  no_movement_streak: number;
  circling_streak: number;
  failure_streak: number;
  last_outcome: RunOutcome | null;
  last_verdict: GoalVerdict | null;
  last_verdict_at: number | null;
  last_summary: string | null;
  plan: string | null;
  force_next: GoalAction | null;
  checks_failed: string | null;
  sleep_signature: string | null;
  sleep_since: number | null;
  paused_reason: string | null;
  updated_at: number;
}

export type GoalAction = "intake" | "work" | "review";

export function emptyRuntime(path: string): GoalRuntime {
  return {
    path,
    approved_contract: null,
    approved_at: null,
    proposed_contract: null,
    intake_run_id: null,
    work_runs_since_review: 0,
    no_movement_streak: 0,
    circling_streak: 0,
    failure_streak: 0,
    last_outcome: null,
    last_verdict: null,
    last_verdict_at: null,
    last_summary: null,
    plan: null,
    force_next: null,
    checks_failed: null,
    sleep_signature: null,
    sleep_since: null,
    paused_reason: null,
    updated_at: 0,
  };
}

export function getGoalRuntime(path: string): GoalRuntime {
  const row = db.prepare("SELECT * FROM goal_runtime WHERE company_id = ? AND path = ?").get(getCurrentCompanyId(), path) as GoalRuntime | undefined;
  return row ? { ...emptyRuntime(path), ...row } : emptyRuntime(path);
}

export function saveGoalRuntime(runtime: GoalRuntime) {
  const next = { ...runtime, updated_at: Date.now() };
  const columns = Object.keys(next).filter((key) => key !== "path") as Array<keyof GoalRuntime>;
  db.prepare(`
    INSERT INTO goal_runtime(company_id, path, ${columns.join(", ")})
    VALUES(?, ?, ${columns.map(() => "?").join(", ")})
    ON CONFLICT(company_id, path) DO UPDATE SET ${columns.map((column) => `${column} = excluded.${column}`).join(", ")}
  `).run(getCurrentCompanyId(), next.path, ...columns.map((column) => next[column] as any));
}

function contractOf(json: string | null): GoalContract | null {
  if (!json) return null;
  try {
    return normalizeContract(JSON.parse(json));
  } catch {
    return null;
  }
}

// ---------- decisions (pure) -------------------------------------------------

export interface GoalDecisionInput {
  status: GoalStatus;
  hasApprovedContract: boolean;
  hasProposedContract: boolean;
  intakeAttempted: boolean;
  due: boolean;
  forceNext: GoalAction | null;
  workRunsSinceReview: number;
  reviewEvery: number;
  noMovementStreak: number;
  sleeping: boolean;
}

export interface GoalDecision {
  action: GoalAction | "none";
  reason: string;
}

export function decideGoalAction(input: GoalDecisionInput): GoalDecision {
  if (input.status === "complete") return { action: "none", reason: "complete" };
  if (input.status === "paused") return { action: "none", reason: "paused" };
  if (input.status === "blocked") return { action: "none", reason: "waiting for the owner" };
  if (input.forceNext) return { action: input.forceNext, reason: "requested" };
  if (input.status === "draft") {
    if (!input.hasProposedContract && !input.intakeAttempted) return { action: "intake", reason: "new goal needs a contract" };
    return { action: "none", reason: "contract waiting for approval" };
  }
  if (!input.due) return { action: "none", reason: "not due" };
  if (!input.hasApprovedContract && !input.hasProposedContract && !input.intakeAttempted) {
    return { action: "intake", reason: "goal has no contract yet" };
  }
  if (input.sleeping) return { action: "none", reason: "nothing to do until something changes" };
  if (input.noMovementStreak >= 2) return { action: "review", reason: "two runs without movement" };
  if (input.workRunsSinceReview >= input.reviewEvery) return { action: "review", reason: `review every ${input.reviewEvery} work runs` };
  return { action: "work", reason: "scheduled" };
}

export interface GoalNotice {
  kind: "contract" | "question" | "paused" | "complete";
  title: string;
  body: string;
  suggested?: string | null;
  silent?: boolean;
}

export interface GoalOutcomeInput {
  kind: RunKind;
  runSucceeded: boolean;
  /** Failed for reasons outside the agent (git, login, restart, owner stop): not counted. */
  infraFailure?: boolean;
  result: RunResult | null;
  movement: Movement | null;
  checks: CheckResult[] | null;
  signature: string;
  now: number;
  hasApprovedContract: boolean;
}

export interface GoalOutcome {
  runtime: GoalRuntime;
  status: GoalStatus | null;
  notice: GoalNotice | null;
}

/** Apply a finished goal run to the runtime. Pure: the caller writes files and sends notices. */
export function applyGoalRunOutcome(previous: GoalRuntime, input: GoalOutcomeInput, goalName: string): GoalOutcome {
  const runtime: GoalRuntime = { ...previous, force_next: null };
  const result = input.result;
  let status: GoalStatus | null = null;
  let notice: GoalNotice | null = null;

  if (!input.runSucceeded) {
    // A failed intake may be retried at the next due time.
    if (input.kind === "intake") runtime.intake_run_id = null;
    if (input.infraFailure) return { runtime, status, notice };
    runtime.failure_streak += 1;
    if (runtime.failure_streak >= 3) {
      status = "paused";
      runtime.paused_reason = "three runs in a row failed";
      notice = { kind: "paused", title: `Goal paused: ${goalName}`, body: "Three runs in a row failed. Check the run logs, then resume the goal." };
    }
    return { runtime, status, notice };
  }
  runtime.failure_streak = 0;

  if (input.kind === "intake") {
    const contract = normalizeContract(result?.contract);
    if (contract) {
      runtime.proposed_contract = JSON.stringify(contract);
      notice = {
        kind: "contract",
        title: `Approve the contract for ${goalName}`,
        body: `${formatContract(contract)}${result?.question ? `\n\n**Question:** ${result.question}` : ""}`,
        suggested: result?.suggestedAnswer || null,
      };
    } else {
      notice = {
        kind: "question",
        title: `Goal needs a measurable definition: ${goalName}`,
        body: result?.question || "The intake run could not turn this goal into checks the runner can verify. Describe what done looks like.",
        suggested: result?.suggestedAnswer || null,
      };
    }
    return { runtime, status, notice };
  }

  if (input.kind === "work") {
    runtime.work_runs_since_review += 1;
    // "unknown" means the commit was deferred behind another agent: no evidence either way.
    if (input.movement === "output") runtime.no_movement_streak = 0;
    else if (input.movement === "none" || input.movement === "state") runtime.no_movement_streak += 1;
    runtime.last_outcome = result?.outcome || null;
    runtime.last_summary = result?.summary || runtime.last_summary;
    runtime.sleep_signature = null;
    runtime.sleep_since = null;
    if (result?.outcome === "nothing_to_do") {
      // Not lack of movement: the goal is waiting. Sleep until its folder changes.
      runtime.no_movement_streak = Math.max(0, runtime.no_movement_streak - 1);
      runtime.sleep_signature = input.signature;
      runtime.sleep_since = input.now;
    }
    if (result?.outcome === "blocked") {
      status = "blocked";
      notice = {
        kind: "question",
        title: `Goal blocked: ${goalName}`,
        body: result.question || result.waitingOn || result.summary || "The goal cannot continue without you.",
        suggested: result.suggestedAnswer,
      };
    }
    // Questions asked while the work continues stay on the run (Threads, run detail); only blocks interrupt the owner.
    if (result?.outcome === "done_claimed") {
      if (!input.hasApprovedContract) runtime.force_next = "review";
      else if (input.checks && allPassed(input.checks)) {
        runtime.force_next = "review";
        runtime.checks_failed = null;
      } else runtime.checks_failed = describeFailedChecks(input.checks);
    }
    return { runtime, status, notice };
  }

  // review
  runtime.work_runs_since_review = 0;
  runtime.no_movement_streak = 0;
  runtime.last_verdict = result?.verdict || null;
  runtime.last_verdict_at = input.now;
  runtime.last_summary = result?.summary || runtime.last_summary;
  if (result?.plan) runtime.plan = result.plan;
  const verdict = result?.verdict || null;
  if (verdict === "circling") {
    runtime.circling_streak += 1;
    if (runtime.circling_streak >= 2) {
      status = "paused";
      runtime.paused_reason = "two reviews in a row found it circling";
      notice = {
        kind: "paused",
        title: `Goal paused: ${goalName} is going in circles`,
        body: [result?.summary, result?.question ? `Question: ${result.question}` : null, runtime.plan ? `Proposed plan:\n${runtime.plan}` : null].filter(Boolean).join("\n\n"),
        suggested: result?.suggestedAnswer,
      };
    }
  } else {
    runtime.circling_streak = 0;
  }
  if (verdict === "blocked") {
    status = "blocked";
    notice = {
      kind: "question",
      title: `Goal blocked: ${goalName}`,
      body: result?.question || result?.summary || "The review found the goal cannot continue without you.",
      suggested: result?.suggestedAnswer,
    };
  }
  if (verdict === "done") {
    const checksOk = !input.hasApprovedContract || (input.checks ? allPassed(input.checks) : false);
    if (checksOk) {
      status = "complete";
      runtime.checks_failed = null;
      notice = { kind: "complete", title: `Goal complete: ${goalName}`, body: result?.summary || "The checks pass and the review agrees the goal is done." };
    } else {
      runtime.checks_failed = describeFailedChecks(input.checks);
    }
  }
  return { runtime, status, notice };
}

function describeFailedChecks(checks: CheckResult[] | null): string | null {
  if (!checks?.length) return null;
  const failed = checks.filter((check) => !check.ok);
  return failed.length ? failed.map((check) => `${check.check} -> ${check.detail}`).join("\n") : null;
}

// ---------- goal files --------------------------------------------------------

interface GoalFile {
  data: Record<string, any>;
  body: string;
}

async function readGoalFile(path: string): Promise<GoalFile | null> {
  if (!existsSync(path)) return null;
  // Passing options disables gray-matter's content cache, whose shared objects must not be mutated.
  const parsed = matter(await readFile(path, "utf-8"), {});
  return { data: JSON.parse(JSON.stringify(parsed.data || {})), body: parsed.content };
}

async function writeGoalFile(path: string, file: GoalFile) {
  const data: Record<string, any> = {};
  for (const [key, value] of Object.entries(file.data)) if (value !== undefined) data[key] = value;
  await writeFile(path, matter.stringify(file.body.startsWith("\n") ? file.body : `\n${file.body}`, data), "utf-8");
}

// Goal files are changed from run follow-ups and from owner actions; one queue
// keeps two writers (and their git commits) from interleaving.
let goalQueue: Promise<unknown> = Promise.resolve();

function serialized<T>(fn: () => Promise<T>): Promise<T> {
  const next = goalQueue.then(fn, fn);
  goalQueue = next.catch(() => {});
  return next;
}

async function commitGoal(path: string, message: string) {
  if (isGitWorktreeBlocked()) return; // the next run's commit picks it up
  await commitRepoPaths([path], message).catch((e) => log.warn("could not commit goal file", path, e?.message || e));
}

function scopeDir(goal: Pick<Goal, "department">): string {
  return goal.department === ROOT_DEPARTMENT_NAME ? config.repoDir : join(config.repoDir, goal.department);
}

function scopeRel(goal: Pick<Goal, "department">): string {
  return goal.department === ROOT_DEPARTMENT_NAME ? "" : goal.department;
}

function goalTitle(goal: Pick<Goal, "name" | "department">): string {
  return goal.department === ROOT_DEPARTMENT_NAME ? goal.name : `${goal.department}/${goal.name}`;
}

/** Changes whenever the goal file or anything committed in its folder changes. */
export async function goalSignature(goal: Pick<Goal, "path" | "department">): Promise<string> {
  const hash = createHash("sha1");
  hash.update(existsSync(goal.path) ? await readFile(goal.path) : "");
  try {
    const rel = scopeRel(goal);
    hash.update((await gitRun(["rev-parse", rel ? `HEAD:${rel}` : "HEAD^{tree}"])).stdout.trim());
  } catch {}
  return hash.digest("hex");
}

function isDue(goal: Goal, now: number): boolean {
  if (!isGoalScheduleAllowed(goal.schedule)) return false;
  const state = db.prepare("SELECT last_fired FROM goal_state WHERE company_id = ? AND path = ?").get(getCurrentCompanyId(), goal.path) as { last_fired: number } | undefined;
  try {
    const next = cronParser.parseExpression(goal.schedule, schedulerCronOptions(new Date(state?.last_fired || now - 60_000))).next().getTime();
    return next <= now;
  } catch {
    return false;
  }
}

function markFired(goal: Goal, now: number) {
  db.prepare(`INSERT INTO goal_state(company_id, path, last_fired) VALUES(?, ?, ?)
              ON CONFLICT(path) DO UPDATE SET company_id = excluded.company_id, last_fired = excluded.last_fired`).run(getCurrentCompanyId(), goal.path, now);
}

export function isGoalScheduleAllowed(schedule: string, minIntervalMs = MIN_GOAL_INTERVAL_MS): boolean {
  try {
    const it = cronParser.parseExpression(schedule, schedulerCronOptions(new Date()));
    const first = it.next().getTime();
    const second = it.next().getTime();
    return second - first >= minIntervalMs;
  } catch {
    return true;
  }
}

function goalRunInFlight(path: string): boolean {
  return !!db.prepare("SELECT 1 FROM runs WHERE company_id = ? AND goal_path = ? AND status IN ('queued', 'running') LIMIT 1").get(getCurrentCompanyId(), path);
}

function milestonesDone(goal: Goal): string[] {
  const done = (goal.state as any)?.milestones_done;
  return Array.isArray(done) ? done.map(String) : [];
}

// ---------- prompts -----------------------------------------------------------

function recentRunsText(path: string, limit = 5): string {
  const rows = db.prepare(`
    SELECT kind, status, outcome, verdict, movement, summary, started_at FROM runs
    WHERE company_id = ? AND goal_path = ? ORDER BY started_at DESC LIMIT ?
  `).all(getCurrentCompanyId(), path, limit) as Array<any>;
  if (!rows.length) return "No earlier runs recorded.";
  return rows.map((row) => `- ${new Date(row.started_at).toISOString().slice(0, 16)} ${row.kind || "work"} ${row.status}${row.outcome ? ` outcome=${row.outcome}` : ""}${row.verdict ? ` verdict=${row.verdict}` : ""}${row.movement ? ` movement=${row.movement}` : ""}${row.summary ? `: ${row.summary}` : ""}`).join("\n");
}

async function scopeHistory(goal: Goal, sinceMs: number | null): Promise<string> {
  const args = ["log", "--stat", "--format=%n%h %ad %s", "--date=short", "-n", "15"];
  if (sinceMs) args.push(`--since=${new Date(sinceMs).toISOString()}`);
  args.push("--", scopeRel(goal) || ".");
  try {
    const out = (await gitRun(args)).stdout.trim();
    return out ? out.slice(0, 8000) : "No commits in this folder in that period.";
  } catch {
    return "Git history unavailable.";
  }
}

function contractSection(goal: Goal, runtime: GoalRuntime): string {
  const approved = contractOf(runtime.approved_contract);
  if (approved) return formatContract(approved, milestonesDone(goal));
  return "No approved contract yet. Work toward the goal as the owner described it.";
}

export function buildWorkPrompt(goal: Goal, runtime: GoalRuntime): string {
  return [
    "You are working on a long-running AIOS goal. AIOS decides when this goal runs, when it is reviewed and when it is done; you move it forward.",
    `Goal file: ${goal.relPath}`,
    "",
    "The owner's goal, in their words (owner answers are at the end):",
    goal.prompt || "(empty)",
    "",
    "Contract:",
    contractSection(goal, runtime),
    runtime.plan ? `\nPlan from the last review:\n${runtime.plan}` : "",
    runtime.checks_failed ? `\nThese done-checks failed last time; fix what they check:\n${runtime.checks_failed}` : "",
    "",
    "Recent runs:",
    recentRunsText(goal.path),
    "",
    "How to work:",
    "- Move the next unfinished milestone forward with real work, not planning documents about the work.",
    "- Record progress in the goal file's `state` only: `state.milestones_done` (list of milestone titles with proof in place) and short `state.notes`. Keep state small.",
    "- Do not edit `contract`, `status`, `schedule` or `review_every` in the goal file; AIOS owns them and will restore them.",
    "- Decide provisional choices yourself and note them in `state.decisions`. Only stop for things listed under 'ask the owner first' or that you truly cannot find out.",
    "- If every milestone is done and the done-checks should pass, report outcome \"done_claimed\"; AIOS runs the checks and a review before closing the goal.",
  ].filter((line) => line !== "").join("\n");
}

export async function buildReviewPrompt(goal: Goal, runtime: GoalRuntime, checks: CheckResult[] | null): Promise<string> {
  return [
    "You are reviewing a long-running AIOS goal with fresh eyes. Assume it is NOT progressing and find out why.",
    "Do not trust earlier run summaries or notes in the goal file: verify against the actual files and the git history below.",
    `Goal file: ${goal.relPath}`,
    "",
    "The owner's goal, in their words:",
    goal.prompt || "(empty)",
    "",
    "Contract:",
    contractSection(goal, runtime),
    checks ? `\nDone-checks right now:\n${checks.map((check) => `- ${check.ok ? "PASS" : "FAIL"} ${check.check} (${check.detail})`).join("\n")}` : "",
    runtime.plan ? `\nPlan the work runs were following:\n${runtime.plan}` : "",
    "",
    "Recent runs (as recorded by AIOS, not by the agent):",
    recentRunsText(goal.path, 8),
    "",
    "Git history of this folder since the last review:",
    await scopeHistory(goal, runtime.last_verdict_at),
    "",
    "Answer four questions: Is the goal measurably closer than at the last review? What has been repeated? Is the plan still right? What, if anything, must the owner decide?",
    "Then set `verdict`: on_track, drifting (moving but off course), circling (repeating without progress), blocked (needs the owner), or done (the outcome is achieved).",
    "Write the corrected plan for the next work runs in `plan`. You may fix `state` in the goal file; do not edit `contract`, `status` or `schedule`.",
  ].filter((line) => line !== "").join("\n");
}

export function buildIntakePrompt(goal: Goal, ownerFeedback?: string | null): string {
  return [
    "Turn the owner's goal below into a contract that makes it measurable. Do not start the work itself.",
    `Goal file: ${goal.relPath} (folder: ${scopeRel(goal) || "repository root"})`,
    "",
    "The owner's goal, in their words:",
    goal.prompt || "(empty)",
    ownerFeedback ? `\nThe owner's feedback on the previous proposal:\n${ownerFeedback}` : "",
    "",
    "Look at the folder's files first so the contract fits what already exists.",
    "The contract needs:",
    "- outcome: one sentence describing the end state.",
    "- done_when: at least one check AIOS can run itself, each written as \"file: <path relative to the goal's folder>\", \"command: <shell command that exits 0 only when done>\" or \"url: <https URL that must answer 2xx>\".",
    "- milestones: 3 to 6 steps, each with a proof (what will exist when it is done).",
    "- not_now: tempting work that is out of scope.",
    "- ask_me_first: decisions that must stay with the owner (money, publishing, sending, scope changes).",
    "Make your best guess where the owner was vague and ask only what you cannot decide in `question`.",
  ].filter((line) => line !== "").join("\n");
}

// ---------- heartbeat ----------------------------------------------------------

/** Called by the heartbeat each tick for the current company. */
export async function runGoalsTick(now = Date.now()) {
  const goals = await listGoals();
  for (const goal of goals) {
    try {
      // Same queue as run follow-ups and owner actions, so a tick never works from stale runtime.
      await serialized(() => tickGoal(goal, now));
    } catch (e: any) {
      log.warn(`goal tick failed for ${goal.relPath}`, e?.message || e);
    }
  }
}

// A goal whose run could not start (provider logged out, system update) waits before retrying.
const startBackoff = new Map<string, number>();
const START_BACKOFF_MS = 30 * 60 * 1000;

async function tickGoal(goal: Goal, now: number) {
  if (goalRunInFlight(goal.path)) return;
  if ((startBackoff.get(snapshotKey(goal.path)) || 0) > now) return;
  const runtime = getGoalRuntime(goal.path);
  await adoptOwnerContractEdits(goal, runtime);

  const due = isDue(goal, now);
  const signature = await goalSignature(goal);
  const sleeping = !!runtime.sleep_signature
    && runtime.sleep_signature === signature
    && !!runtime.sleep_since
    && now - runtime.sleep_since < SLEEP_RECHECK_MS;
  const decision = decideGoalAction({
    status: goal.status || "active",
    hasApprovedContract: !!contractOf(runtime.approved_contract),
    hasProposedContract: !!contractOf(runtime.proposed_contract),
    intakeAttempted: !!runtime.intake_run_id,
    due,
    forceNext: runtime.force_next,
    workRunsSinceReview: runtime.work_runs_since_review,
    reviewEvery: goal.reviewEvery || DEFAULT_REVIEW_EVERY,
    noMovementStreak: runtime.no_movement_streak,
    sleeping,
  });
  if (due) markFired(goal, now);
  if (decision.action === "none") return;
  await startGoalRun(goal, runtime, decision.action);
}

/**
 * A contract the owner edited in the repo (for example on GitHub) becomes the
 * approved one. A contract an agent wrote is never adopted this way.
 */
async function adoptOwnerContractEdits(goal: Goal, runtime: GoalRuntime) {
  const fileContract = normalizeContract(goal.contract);
  if (!fileContract) return;
  const approved = contractOf(runtime.approved_contract);
  if (approved && contractsEqual(approved, fileContract)) return;
  if (await goalLastEditedByAgent(goal.path)) return;
  runtime.approved_contract = JSON.stringify(fileContract);
  runtime.approved_at = Date.now();
  saveGoalRuntime(runtime);
}

/**
 * Who last changed the goal file: uncommitted changes and "aios: run ..."
 * commits come from agents; anything else (owner commits, AIOS approvals) does not.
 */
async function goalLastEditedByAgent(path: string, runId?: string): Promise<boolean> {
  try {
    const rel = relative(config.repoDir, path).split(sep).join("/");
    if ((await gitRun(["status", "--porcelain", "--", rel])).stdout.trim()) return true;
    const subject = (await gitRun(["log", "-1", "--format=%s", "--", rel])).stdout.trim();
    return runId ? subject.includes(`aios: run ${runId}`) : subject.startsWith("aios: run ");
  } catch {
    return false;
  }
}

// Status and schedule as they were when a goal run started, to restore agent edits.
const runSnapshots = new Map<string, { status: GoalStatus; schedule: string }>();
function snapshotKey(path: string) {
  return `${getCurrentCompanyId()}:${path}`;
}

async function startGoalRun(goal: Goal, runtime: GoalRuntime, action: GoalAction, ownerFeedback?: string | null) {
  let prompt: string;
  if (action === "intake") prompt = buildIntakePrompt(goal, ownerFeedback);
  else if (action === "review") {
    const approved = contractOf(runtime.approved_contract);
    const checks = approved ? await runChecks(approved, scopeDir(goal)) : null;
    prompt = await buildReviewPrompt(goal, runtime, checks);
  } else prompt = buildWorkPrompt(goal, runtime);

  const result = await startRun({
    departments: [goal.department],
    trigger: `goal:${goal.relPath}${action === "work" ? "" : ` (${action})`}`,
    prompt,
    provider: (goal.provider as Provider) || undefined,
    kind: action,
    goalPath: goal.path,
    timeoutMs: goal.timeoutMs,
  });
  const next = { ...runtime, force_next: null as GoalAction | null };
  const started = result.accepted || !!result.queued;
  if (!started) {
    log.warn(`goal ${goal.relPath} ${action} run not started: ${result.reason || "unknown"}; retrying in 30 minutes`);
    next.force_next = runtime.force_next;
    startBackoff.set(snapshotKey(goal.path), Date.now() + START_BACKOFF_MS);
  } else {
    startBackoff.delete(snapshotKey(goal.path));
  }
  if (action === "intake" && started) next.intake_run_id = result.run.id;
  if (started) runSnapshots.set(snapshotKey(goal.path), { status: goal.status || "active", schedule: goal.schedule });
  // A queued run keeps its request; clear the force flag either way so it is not started twice.
  saveGoalRuntime(next);
}

// ---------- after a run ----------------------------------------------------------

function handleGoalRunFinished(payload: RunFinishedPayload): Promise<void> {
  return serialized(() => applyGoalRunFinished(payload));
}

async function applyGoalRunFinished(payload: RunFinishedPayload) {
  if (!payload.goalPath || payload.kind === "chat" || payload.kind === "task") return;
  const goal = (await listGoals()).find((entry) => entry.path === payload.goalPath);
  if (!goal) return;
  const run = db.prepare("SELECT status, error FROM runs WHERE company_id = ? AND id = ?").get(getCurrentCompanyId(), payload.runId) as { status: string; error: string | null } | undefined;
  const runSucceeded = run?.status === "succeeded";
  const runtime = getGoalRuntime(goal.path);

  await protectRunnerFields(goal, runtime, payload.runId);
  const approved = contractOf(runtime.approved_contract);

  const claimsDone = payload.result?.outcome === "done_claimed" || payload.result?.verdict === "done";
  const checks = approved && runSucceeded && claimsDone ? await runChecks(approved, scopeDir(goal)) : null;
  const outcome = applyGoalRunOutcome(runtime, {
    kind: payload.kind,
    runSucceeded,
    infraFailure: !runSucceeded && isInfrastructureFailure(run?.status, run?.error),
    result: payload.result,
    movement: payload.movement,
    checks,
    signature: await goalSignature(goal),
    now: Date.now(),
    hasApprovedContract: !!approved,
  }, goalTitle(goal));

  saveGoalRuntime(outcome.runtime);
  if (outcome.status) await setGoalFileStatus(goal, outcome.status, outcome.runtime.paused_reason);
  if (outcome.notice) await notifyOwner(goal, outcome.notice, payload.runId);
  if (payload.kind === "intake" && outcome.runtime.proposed_contract) await writeProposedContract(goal, outcome.runtime.proposed_contract);
}

export function isInfrastructureFailure(status: string | undefined, error: string | null | undefined): boolean {
  if (status === "killed" || status === "canceled") return true;
  return /git sync failed|not authorized|interrupted: AIOS restarted|spawn failed|cwd missing|could not start|AIOS error|system update/i.test(error || "");
}

/**
 * Agents may not change the contract, status or schedule of a goal that has a
 * contract. Only edits made by this run are undone; an owner edit that arrived
 * from the remote during the run is adopted instead.
 */
async function protectRunnerFields(goal: Goal, runtime: GoalRuntime, runId: string) {
  const snapshot = runSnapshots.get(snapshotKey(goal.path));
  runSnapshots.delete(snapshotKey(goal.path));
  const approved = contractOf(runtime.approved_contract);
  if (!approved) return;
  const file = await readGoalFile(goal.path);
  if (!file) return;
  const fileContract = normalizeContract(file.data.contract);
  if (!(await goalLastEditedByAgent(goal.path, runId))) {
    if (fileContract && !contractsEqual(fileContract, approved)) {
      runtime.approved_contract = JSON.stringify(fileContract);
      runtime.approved_at = Date.now();
      saveGoalRuntime(runtime);
    }
    return;
  }
  let changed = false;
  if (!contractsEqual(fileContract, approved)) {
    file.data.contract = approved;
    changed = true;
  }
  if (snapshot && file.data.status !== snapshot.status) {
    file.data.status = snapshot.status;
    changed = true;
  }
  if (snapshot && file.data.schedule !== snapshot.schedule) {
    file.data.schedule = snapshot.schedule;
    changed = true;
  }
  if (!changed) return;
  await writeGoalFile(goal.path, file);
  await commitGoal(goal.path, `aios: restore runner-owned fields in ${goal.relPath}`);
}

async function setGoalFileStatus(goal: Goal, status: GoalStatus, reason?: string | null) {
  const file = await readGoalFile(goal.path);
  if (!file) return;
  file.data.status = status;
  await writeGoalFile(goal.path, file);
  await commitGoal(goal.path, `aios: goal ${goal.relPath} ${status}${reason ? ` (${reason})` : ""}`);
}

async function writeProposedContract(goal: Goal, json: string) {
  const file = await readGoalFile(goal.path);
  const contract = contractOf(json);
  if (!file || !contract) return;
  file.data.proposed_contract = contract;
  await writeGoalFile(goal.path, file);
  await commitGoal(goal.path, `aios: propose contract for ${goal.relPath}`);
}

const NOTICE_ACTIONS: Record<GoalNotice["kind"], Array<{ id: string; label: string }>> = {
  contract: [{ id: "approve", label: "Approve" }, { id: "pause", label: "Not now" }],
  question: [],
  paused: [{ id: "resume", label: "Resume" }, { id: "review", label: "Review again" }, { id: "stop", label: "Stop goal" }],
  complete: [],
};

async function notifyOwner(goal: Goal, notice: GoalNotice, runId: string) {
  const actions = [...NOTICE_ACTIONS[notice.kind]];
  if (notice.suggested && notice.kind !== "complete") actions.unshift({ id: "use_suggested", label: "Use suggestion" });
  await createInboxItem({
    kind: notice.kind,
    scope: goal.department,
    ref: `goal:${goal.path}`,
    title: notice.title,
    body: notice.body,
    suggested: notice.suggested || null,
    actions,
    runId,
    // Contract proposals for goals that are already running are not urgent: the goal keeps working meanwhile.
    silent: notice.silent || (notice.kind === "contract" && goal.status !== "draft"),
  });
}

// ---------- owner actions ----------------------------------------------------------

async function findGoal(path: string): Promise<Goal> {
  const goal = (await listGoals()).find((entry) => entry.path === path);
  if (!goal) throw new Error("goal not found");
  return goal;
}

async function appendOwnerAnswer(goal: Goal, text: string) {
  const file = await readGoalFile(goal.path);
  if (!file) return;
  const stamp = new Date().toISOString().slice(0, 16).replace("T", " ");
  const line = `- ${stamp}: ${text.replace(/\r?\n/g, " ").trim()}`;
  if (/\n## Owner answers\s*\n/.test(`\n${file.body}`)) file.body = `${file.body.trimEnd()}\n${line}\n`;
  else file.body = `${file.body.trimEnd()}\n\n## Owner answers\n\n${line}\n`;
  await writeGoalFile(goal.path, file);
}

export function approveGoalContract(path: string, contractInput?: unknown): Promise<GoalContract> {
  return serialized(() => approveGoalContractNow(path, contractInput));
}

async function approveGoalContractNow(path: string, contractInput?: unknown): Promise<GoalContract> {
  const goal = await findGoal(path);
  const runtime = getGoalRuntime(path);
  const contract = normalizeContract(contractInput ?? contractOf(runtime.proposed_contract) ?? goal.proposedContract ?? goal.contract);
  if (!contract) throw new Error("no valid contract to approve: it needs an outcome and at least one file:, command: or url: check");
  runtime.approved_contract = JSON.stringify(contract);
  runtime.approved_at = Date.now();
  runtime.proposed_contract = null;
  runtime.paused_reason = null;
  if (goal.status === "draft") runtime.force_next = "work";
  saveGoalRuntime(runtime);
  const file = await readGoalFile(path);
  if (file) {
    file.data.contract = contract;
    delete file.data.proposed_contract;
    if (file.data.status === "draft") file.data.status = "active";
    await writeGoalFile(path, file);
    await commitGoal(path, `aios: approve contract for ${goal.relPath}`);
  }
  closeInboxItems(`goal:${path}`, ["contract"]);
  return contract;
}

export function answerGoal(path: string, text: string, opts: { aboutContract?: boolean } = {}): Promise<void> {
  return serialized(() => answerGoalNow(path, text, opts));
}

async function answerGoalNow(path: string, text: string, opts: { aboutContract?: boolean } = {}) {
  const goal = await findGoal(path);
  await appendOwnerAnswer(goal, text);
  const runtime = getGoalRuntime(path);
  runtime.paused_reason = null;
  runtime.sleep_signature = null;
  if ((goal.status === "draft" || opts.aboutContract) && !contractOf(runtime.approved_contract)) {
    // Feedback on a proposed contract: propose again with the answer in mind.
    runtime.intake_run_id = null;
    runtime.proposed_contract = null;
    runtime.force_next = "intake";
  } else {
    runtime.force_next = "work";
  }
  saveGoalRuntime(runtime);
  if (goal.status === "blocked" || goal.status === "paused") await setGoalFileStatus(goal, "active");
  else await commitGoal(path, `aios: owner answer for ${goal.relPath}`);
  closeInboxItems(`goal:${path}`, opts.aboutContract ? ["question", "paused", "contract"] : ["question", "paused"]);
}

export function setGoalStatus(path: string, status: GoalStatus): Promise<void> {
  return serialized(() => setGoalStatusNow(path, status));
}

async function setGoalStatusNow(path: string, status: GoalStatus) {
  const goal = await findGoal(path);
  const runtime = getGoalRuntime(path);
  if (status === "active") {
    runtime.paused_reason = null;
    runtime.circling_streak = 0;
    runtime.failure_streak = 0;
    runtime.sleep_signature = null;
  }
  saveGoalRuntime(runtime);
  await setGoalFileStatus(goal, status);
  if (status !== "paused") closeInboxItems(`goal:${path}`, ["paused"]);
}

export function requestGoalRun(path: string, action: GoalAction): Promise<void> {
  return serialized(() => requestGoalRunNow(path, action));
}

async function requestGoalRunNow(path: string, action: GoalAction) {
  const goal = await findGoal(path);
  const runtime = getGoalRuntime(path);
  runtime.force_next = action;
  runtime.sleep_signature = null;
  if (action === "intake") runtime.intake_run_id = null;
  saveGoalRuntime(runtime);
  if (goal.status === "paused" || goal.status === "blocked") await setGoalFileStatus(goal, "active");
}

export async function createGoal(input: { department: string; name: string; text: string; schedule?: string; provider: Provider; reviewEvery?: number }): Promise<string> {
  const departments = await listDepartments();
  const isRoot = input.department === ROOT_DEPARTMENT_NAME;
  if (!isRoot && !departments.some((dept) => dept.name === input.department)) throw new Error(`department not found: ${input.department}`);
  const slug = input.name.trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60);
  if (!slug) throw new Error("goal name required");
  if (!input.text.trim()) throw new Error("describe the goal");
  const dir = join(isRoot ? config.repoDir : join(config.repoDir, input.department), "goals");
  const path = join(dir, `${slug}.md`);
  if (existsSync(path)) throw new Error(`a goal named ${slug} already exists`);
  const { mkdir } = await import("fs/promises");
  await mkdir(dir, { recursive: true });
  const data: Record<string, unknown> = {
    status: "draft",
    schedule: input.schedule?.trim() || "0 9 * * *",
    provider: input.provider,
    state: {},
  };
  if (input.reviewEvery) data.review_every = input.reviewEvery;
  await writeGoalFile(path, { data, body: `\n${input.text.trim()}\n` });
  await commitGoal(path, `aios: new goal ${isRoot ? "" : `${input.department}/`}goals/${slug}.md`);
  return path;
}

export interface GoalBoardEntry {
  path: string;
  relPath: string;
  department: string;
  name: string;
  status: GoalStatus;
  schedule: string;
  provider: string | null;
  text: string;
  contract: GoalContract | null;
  proposedContract: GoalContract | null;
  milestonesDone: string[];
  runtime: Pick<GoalRuntime, "work_runs_since_review" | "no_movement_streak" | "circling_streak" | "last_outcome" | "last_verdict" | "last_verdict_at" | "last_summary" | "plan" | "checks_failed" | "paused_reason" | "force_next"> & { sleeping: boolean };
  nextRunAt: number | null;
  inFlight: boolean;
  recentRuns: Array<{ id: string; kind: string | null; status: string; outcome: string | null; verdict: string | null; movement: string | null; summary: string | null; started_at: number }>;
}

export async function listGoalBoard(): Promise<GoalBoardEntry[]> {
  const goals = await listGoals();
  const out: GoalBoardEntry[] = [];
  for (const goal of goals) {
    const runtime = getGoalRuntime(goal.path);
    const state = db.prepare("SELECT last_fired FROM goal_state WHERE company_id = ? AND path = ?").get(getCurrentCompanyId(), goal.path) as { last_fired: number } | undefined;
    let nextRunAt: number | null = null;
    try {
      nextRunAt = cronParser.parseExpression(goal.schedule, schedulerCronOptions(new Date(state?.last_fired || Date.now()))).next().getTime();
    } catch {}
    const recentRuns = db.prepare(`
      SELECT id, kind, status, outcome, verdict, movement, summary, started_at FROM runs
      WHERE company_id = ? AND (goal_path = ? OR trigger LIKE ?) ORDER BY started_at DESC LIMIT 8
    `).all(getCurrentCompanyId(), goal.path, `goal:${goal.relPath}%`) as GoalBoardEntry["recentRuns"];
    out.push({
      path: goal.path,
      relPath: goal.relPath,
      department: goal.department,
      name: goal.name,
      status: goal.status || "active",
      schedule: goal.schedule,
      provider: goal.provider || null,
      text: goal.prompt,
      contract: contractOf(runtime.approved_contract) || normalizeContract(goal.contract),
      proposedContract: contractOf(runtime.proposed_contract) || normalizeContract(goal.proposedContract),
      milestonesDone: milestonesDone(goal),
      runtime: {
        work_runs_since_review: runtime.work_runs_since_review,
        no_movement_streak: runtime.no_movement_streak,
        circling_streak: runtime.circling_streak,
        last_outcome: runtime.last_outcome,
        last_verdict: runtime.last_verdict,
        last_verdict_at: runtime.last_verdict_at,
        last_summary: runtime.last_summary,
        plan: runtime.plan,
        checks_failed: runtime.checks_failed,
        paused_reason: runtime.paused_reason,
        force_next: runtime.force_next,
        sleeping: !!runtime.sleep_signature,
      },
      nextRunAt,
      inFlight: goalRunInFlight(goal.path),
      recentRuns,
    });
  }
  return out;
}

// ---------- wiring ----------------------------------------------------------------

async function handleGoalInboxAnswer(item: InboxItem, answer: { action?: string; text?: string }): Promise<string> {
  const path = String(item.ref || "").slice("goal:".length);
  if (answer.action === "approve") {
    await approveGoalContract(path);
    if (answer.text) await answerGoal(path, answer.text);
    return "Contract approved. The goal is active.";
  }
  if (answer.action === "pause" && item.kind === "contract") {
    // "Not now" on a proposal: a draft waits, a goal that was already running keeps running without a contract.
    const goal = await findGoal(path);
    if (goal.status === "draft") {
      await setGoalStatus(path, "paused");
      return "Okay, the goal is parked until you resume it.";
    }
    return "Okay. The goal keeps running as before; you can approve a contract later from the Goals page.";
  }
  if (answer.action === "pause" || answer.action === "stop") {
    await setGoalStatus(path, answer.action === "stop" ? "complete" : "paused");
    return answer.action === "stop" ? "Goal stopped." : "Goal paused.";
  }
  if (answer.action === "resume") {
    await setGoalStatus(path, "active");
    if (answer.text) await answerGoal(path, answer.text);
    return "Goal resumed.";
  }
  if (answer.action === "review") {
    await requestGoalRun(path, "review");
    return "A review run will start shortly.";
  }
  if (answer.text) {
    await answerGoal(path, answer.text, { aboutContract: item.kind === "contract" });
    return item.kind === "contract"
      ? "Thanks. AIOS will propose a revised contract."
      : "Answer saved to the goal. It will continue on the next tick.";
  }
  return "Noted.";
}

let started = false;

export function startGoalEngine() {
  if (started) return;
  started = true;
  registerInboxHandler("goal:", handleGoalInboxAnswer);
  runEvents.on("run.finished", (payload: RunFinishedPayload) => {
    if (!payload?.goalPath) return;
    void handleGoalRunFinished(payload).catch((e) => log.warn("goal follow-up failed", payload.goalPath, e?.message || e));
  });
}
