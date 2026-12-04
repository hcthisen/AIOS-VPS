// Execution engine: spawn the provider CLI inside a department folder, stream
// stdout/stderr to disk, commit + push on success, release claims, process backlog.

import { spawn, ChildProcess } from "child_process";
import { randomUUID } from "crypto";
import { mkdir, writeFile, appendFile, rm } from "fs/promises";
import { existsSync } from "fs";
import { join } from "path";

import { config } from "../config";
import { getCurrentCompanyId } from "../company-context";
import { db, kvGet, kvSet } from "../db";
import { log } from "../log";
import {
  buildAnthropicAuthEnv, buildOpenAiAuthEnv,
  anthropicAuthDetected, codexAuthDetected,
} from "./provider-auth";
import { readEnvFile, toMap } from "./envFile";
import { Run, createRun, updateRun, runEvents, popBacklog, enqueueBacklog, getRun, listBacklog } from "./runs";
import { claimDepartments, releaseClaimsForRun, expireStaleClaims } from "./claims";
import { gitRun, markInboundSyncPending, setGitWorktreeBlocked, syncRepoWithRemote } from "./repo";
import { runSyncLayer } from "./sync";
import { isSystemUpdateBlocking } from "./systemUpdate";
import { displayProvider, isProviderAuthorized } from "./providerAvailability";
import { processOwnerNotificationOutbox } from "./ownerNotifications";
import { claudeInstructionArgs } from "./claudeCompat";
import { RunEvent, RunStreamParser, renderRunEvent } from "./runStream";
import {
  Movement, RunKind, RunResult, buildResultInstructions, classifyMovement, eventsFilePath,
  readRunResult, resultFilePath, stripFencedResult,
} from "./runResult";

export type Provider = "claude-code" | "codex";
type CodexSandboxMode = "read-only" | "workspace-write" | "danger-full-access" | "bypass";

export interface RunRequest {
  departments: string[];
  trigger: string;            // e.g. "cron:sample/hello.md"
  prompt: string;
  provider?: Provider;
  metadata?: Record<string, unknown>;
  commitOnSuccess?: boolean;
  queueIfBusy?: boolean;
  conversation?: {
    source: "telegram";
    sessionId?: string | null;
  };
  /** What the run is for; decides the result contract appended to the prompt. Defaults to "task", or "chat" for conversations. */
  kind?: RunKind;
  /** Goal file (absolute path) for goal runs. */
  goalPath?: string;
  /** Hard stop for this run; defaults to the configured run timeout (24h). */
  timeoutMs?: number;
}

export interface RunFinishedPayload {
  runId: string;
  conversation: ProviderConversationResult | null;
  result: RunResult | null;
  movement: Movement | null;
  kind: RunKind;
  goalPath: string | null;
}

const activeProcesses = new Map<string, { proc: ChildProcess; companyId: number }>();
const pausedCompanies = new Set<number>();

setGitWorktreeBlocked(() => activeProcessCount() > 0);

function pauseKey(companyId = getCurrentCompanyId()) {
  return `company.${companyId}.globalPause`;
}

export function setGlobalPause(paused: boolean) {
  const companyId = getCurrentCompanyId();
  if (paused) pausedCompanies.add(companyId);
  else pausedCompanies.delete(companyId);
  kvSet(pauseKey(companyId), paused ? "1" : "0");
  log.info(`global-pause: ${paused}`);
}

/** Pause is stored, so a restart (or Update now) does not silently resume a paused company. */
export function isGlobalPaused() {
  const companyId = getCurrentCompanyId();
  if (pausedCompanies.has(companyId)) return true;
  if (kvGet(pauseKey(companyId)) === "1") {
    pausedCompanies.add(companyId);
    return true;
  }
  return false;
}

export function runTimeoutMs(req?: Pick<RunRequest, "timeoutMs">): number {
  if (req?.timeoutMs && req.timeoutMs > 0) return req.timeoutMs;
  return Math.round(config.runs.timeoutHours * 60 * 60 * 1000);
}

// A claim must outlive the run it protects, so it is tied to the run timeout.
const CLAIM_GRACE_MS = 15 * 60 * 1000;

function getDefaultProvider(): Provider {
  return (process.env.AIOS_DEFAULT_PROVIDER as Provider) || "claude-code";
}

async function pickProvider(requested?: Provider): Promise<Provider> {
  const def = requested || getDefaultProvider();
  if (def === "claude-code") {
    if (await anthropicAuthDetected()) return "claude-code";
    if (await codexAuthDetected()) return "codex";
  } else {
    if (await codexAuthDetected()) return "codex";
    if (await anthropicAuthDetected()) return "claude-code";
  }
  return def;
}

function buildEnv(provider: Provider): NodeJS.ProcessEnv {
  return provider === "claude-code" ? buildAnthropicAuthEnv() : buildOpenAiAuthEnv();
}

function reservedEnvKeys(provider: Provider): string[] {
  const common = ["HOME", "USERPROFILE", "PATH", "FORCE_COLOR", "NO_COLOR", "TERM"];
  if (provider === "claude-code") {
    return [...common, "CLAUDE_CONFIG_DIR", "CLAUDE_CREDENTIALS_PATH", "CLAUDE_LEGACY_CREDENTIALS_PATH"];
  }
  return [...common, "CODEX_HOME"];
}

export async function buildRunEnv(provider: Provider, cwd: string): Promise<NodeJS.ProcessEnv> {
  const baseEnv = buildEnv(provider);
  const envPath = join(cwd, ".env");
  if (!existsSync(envPath)) return baseEnv;

  const envEntries = await readEnvFile(envPath);
  const fileEnv = toMap(envEntries);
  const merged: NodeJS.ProcessEnv = { ...baseEnv, ...fileEnv };
  for (const key of reservedEnvKeys(provider)) {
    const value = baseEnv[key];
    if (typeof value === "undefined") delete merged[key];
    else merged[key] = value;
  }

  const storageAccessKey = merged.AIOS_STORAGE_ACCESS_KEY_ID?.trim();
  const storageSecretKey = merged.AIOS_STORAGE_SECRET_ACCESS_KEY?.trim();
  const storageRegion = merged.AIOS_STORAGE_REGION?.trim();
  if (storageAccessKey) merged.AWS_ACCESS_KEY_ID = storageAccessKey;
  if (storageSecretKey) merged.AWS_SECRET_ACCESS_KEY = storageSecretKey;
  if (storageRegion) {
    merged.AWS_REGION = storageRegion;
    merged.AWS_DEFAULT_REGION = storageRegion;
  }
  return merged;
}

function getCodexSandboxMode(): CodexSandboxMode {
  const configured = String(process.env.AIOS_CODEX_SANDBOX || "danger-full-access").trim() as CodexSandboxMode;
  if (configured === "read-only" || configured === "workspace-write" || configured === "danger-full-access" || configured === "bypass") {
    return configured;
  }
  log.warn("invalid AIOS_CODEX_SANDBOX value; defaulting to danger-full-access", configured);
  return "danger-full-access";
}

function codexResumeAccessArgs(sandbox: CodexSandboxMode): string[] {
  if (sandbox === "bypass" || sandbox === "danger-full-access") {
    return ["--dangerously-bypass-approvals-and-sandbox"];
  }
  if (sandbox === "workspace-write") return ["--full-auto"];
  return [];
}

export interface ProviderConversationResult {
  sessionId: string | null;
  finalMessage: string | null;
}

export function cliArgs(provider: Provider, prompt: string, conversation?: RunRequest["conversation"]): { bin: string; args: string[]; stdin?: string } {
  // Both CLIs read the prompt from stdin and print one JSON event per line.
  // Agents run with full access: Claude Code bypasses permission prompts and
  // Codex runs without a sandbox unless AIOS_CODEX_SANDBOX says otherwise.
  if (provider === "claude-code") {
    const args = ["--print", "--output-format", "stream-json", "--verbose", "--permission-mode", "bypassPermissions"];
    if (conversation) {
      if (conversation.sessionId) args.push("--resume", conversation.sessionId);
      else args.push("--session-id", randomUUID());
    }
    return { bin: "claude", args, stdin: prompt };
  }
  const sandbox = getCodexSandboxMode();
  if (conversation?.sessionId) {
    const args = ["exec", "resume", "--json", "--skip-git-repo-check"];
    args.push(...codexResumeAccessArgs(sandbox));
    args.push(conversation.sessionId, "-");
    return { bin: "codex", args, stdin: prompt };
  }
  const args = ["exec", "--json", "--skip-git-repo-check"];
  if (sandbox === "bypass" || sandbox === "danger-full-access") args.push("--dangerously-bypass-approvals-and-sandbox");
  else args.push("--sandbox", sandbox);
  args.push("-");
  return { bin: "codex", args, stdin: prompt };
}

export interface StartRunResult { run: Run; accepted: boolean; queued?: boolean; reason?: string; }

export async function startRun(req: RunRequest): Promise<StartRunResult> {
  if (req.provider && !(await isProviderAuthorized(req.provider))) {
    return {
      run: createRun({
        department: req.departments[0] || "unknown",
        trigger: req.trigger,
        provider: req.provider,
        prompt: req.prompt,
        status: "canceled",
      }),
      accepted: false,
      reason: `${displayProvider(req.provider)} is not authorized`,
    };
  }
  if (isGlobalPaused()) {
    return { run: createRun({ department: req.departments[0] || "unknown", trigger: req.trigger, provider: null, prompt: req.prompt, status: "canceled" }), accepted: false, reason: "global pause" };
  }
  if (await isSystemUpdateBlocking()) {
    return { run: createRun({ department: req.departments[0] || "unknown", trigger: req.trigger, provider: null, prompt: req.prompt, status: "canceled" }), accepted: false, reason: "system update in progress" };
  }
  expireStaleClaims();
  const depts = req.departments.length ? req.departments : ["_root"];
  const run = createRun({
    department: depts[0],
    trigger: req.trigger,
    provider: req.provider || null,
    prompt: req.prompt,
    status: "queued",
  });
  updateRun(run.id, { kind: runKind(req), goal_path: req.goalPath || null });

  const claimed = claimDepartments(depts, run.id, runTimeoutMs(req) + CLAIM_GRACE_MS);
  if (!claimed) {
    if (req.queueIfBusy === false) {
      updateRun(run.id, { status: "canceled", error: "department busy; not queued" });
      return { run: getRun(run.id)!, accepted: false, reason: "department busy" };
    }
    // Queue for the first conflicting dept (heartbeat will retry).
    for (const d of depts) enqueueBacklog(d, req.trigger, {
      runId: run.id,
      prompt: req.prompt,
      provider: req.provider,
      departments: depts,
      conversation: req.conversation,
      kind: req.kind,
      goalPath: req.goalPath,
      timeoutMs: req.timeoutMs,
    });
    updateRun(run.id, { status: "queued", error: "department busy; queued to backlog" });
    return { run: getRun(run.id)!, accepted: false, queued: true };
  }

  // Kick off async; respond "accepted".
  void actuallyRun(run.id, depts, req).catch((e) => {
    log.error("run error", run.id, e?.message || e);
  });
  return { run: getRun(run.id)!, accepted: true };
}

async function startQueuedRun(runId: string, req: RunRequest): Promise<StartRunResult | null> {
  const existing = getRun(runId);
  if (!existing || existing.status !== "queued") return null;

  if (req.provider && !(await isProviderAuthorized(req.provider))) {
    updateRun(runId, {
      status: "canceled",
      ended_at: Date.now(),
      error: `${displayProvider(req.provider)} is not authorized`,
    });
    return { run: getRun(runId)!, accepted: false, reason: `${displayProvider(req.provider)} is not authorized` };
  }
  if (isGlobalPaused()) {
    updateRun(runId, { status: "canceled", ended_at: Date.now(), error: "global pause" });
    return { run: getRun(runId)!, accepted: false, reason: "global pause" };
  }
  if (await isSystemUpdateBlocking()) {
    updateRun(runId, { status: "canceled", ended_at: Date.now(), error: "system update in progress" });
    return { run: getRun(runId)!, accepted: false, reason: "system update in progress" };
  }

  expireStaleClaims();
  const depts = req.departments.length ? req.departments : ["_root"];
  const claimed = claimDepartments(depts, runId, runTimeoutMs(req) + CLAIM_GRACE_MS);
  if (!claimed) {
    for (const d of depts) enqueueBacklog(d, req.trigger, {
      runId,
      prompt: req.prompt,
      provider: req.provider,
      departments: depts,
      conversation: req.conversation,
      kind: req.kind,
      goalPath: req.goalPath,
      timeoutMs: req.timeoutMs,
    });
    updateRun(runId, { error: "department busy; queued to backlog" });
    return { run: getRun(runId)!, accepted: false, queued: true };
  }

  void actuallyRun(runId, depts, req).catch((e) => {
    log.error("run error", runId, e?.message || e);
  });
  return { run: getRun(runId)!, accepted: true };
}

/** Run and always finish: an unexpected error must not leave the run "running" and its claim held. */
async function actuallyRun(runId: string, depts: string[], req: RunRequest) {
  try {
    await actuallyRunInner(runId, depts, req);
  } catch (e: any) {
    log.error("run crashed before it finished", runId, e?.message || e);
    const entry = activeProcesses.get(runId);
    if (entry) {
      try { entry.proc.kill("SIGTERM"); } catch {}
      activeProcesses.delete(runId);
    }
    const current = getRun(runId);
    if (current && (current.status === "queued" || current.status === "running")) {
      await finalize(runId, depts, { exitCode: 1, error: `AIOS error: ${e?.message || e}`, status: "failed" }, null, { kind: runKind(req), goalPath: req.goalPath });
    }
  }
}

async function actuallyRunInner(runId: string, depts: string[], req: RunRequest) {
  const git = await syncRepoWithRemote({ notifyOnRemoteWins: true });
  if (!git.ok) {
    await finalize(runId, depts, { exitCode: 1, error: `git sync failed: ${git.error || "unknown error"}` }, null, { kind: runKind(req), goalPath: req.goalPath });
    return;
  }

  const provider = await pickProvider(req.provider);
  const logDir = join(config.logsDir, "runs", runId.slice(0, 2));
  const logPath = join(logDir, `${runId}.log`);
  await mkdir(logDir, { recursive: true });
  await writeFile(logPath, `# run ${runId}\n# trigger ${req.trigger}\n# provider ${provider}\n# dept ${depts.join(",")}\n# started ${new Date().toISOString()}\n\n`);
  updateRun(runId, { status: "running", log_path: logPath, provider, error: null });

  // Primary department folder is the cwd.
  const cwd = depts[0] === "_root" ? config.repoDir : join(config.repoDir, depts[0]);
  if (!existsSync(cwd)) {
    await finalize(runId, depts, { exitCode: 1, error: `cwd missing: ${cwd}` }, null, { kind: runKind(req), goalPath: req.goalPath });
    return;
  }

  const env = await buildRunEnv(provider, cwd);
  const kind = runKind(req);
  const resultPath = resultFilePath(runId);
  const eventsPath = eventsFilePath(runId);
  await rm(resultPath, { force: true }).catch(() => {});
  env.AIOS_RESULT_FILE = resultPath;
  env.AIOS_RUN_ID = runId;
  const prompt = `${req.prompt}${buildResultInstructions(kind)}`;
  const { bin, args, stdin } = cliArgs(provider, prompt, req.conversation);
  if (provider === "claude-code") {
    try {
      args.push(...(await claudeInstructionArgs(config.repoDir, cwd, env)));
    } catch (e: any) {
      log.warn("could not prepare AGENTS.md fallback for Claude Code; starting without it", e?.message || e);
    }
  }
  const preHead = await headSha();

  let child: ChildProcess;
  try {
    child = spawn(bin, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
  } catch (e: any) {
    await finalize(runId, depts, { exitCode: 1, error: `spawn failed: ${e?.message || e}` }, null, { kind, goalPath: req.goalPath });
    return;
  }
  activeProcesses.set(runId, { proc: child, companyId: getCurrentCompanyId() });

  const writeLog = (text: string) => {
    appendFile(logPath, text).catch(() => {});
    runEvents.emit("run.output", { runId, chunk: text });
  };
  const parser = new RunStreamParser(provider, (event: RunEvent) => {
    appendFile(eventsPath, `${JSON.stringify({ at: Date.now(), ...event })}\n`).catch(() => {});
    writeLog(renderRunEvent(event));
    runEvents.emit("run.event", { runId, event });
  }, (line) => writeLog(`${line}\n`));
  child.stdout?.on("data", (chunk: Buffer) => parser.push(chunk.toString("utf-8")));
  child.stderr?.on("data", (chunk: Buffer) => writeLog(chunk.toString("utf-8")));

  if (stdin && child.stdin) {
    child.stdin.on("error", () => {});
    child.stdin.write(stdin);
    child.stdin.end();
  }

  // Hard stop. SIGTERM first, then SIGKILL if the CLI ignores it.
  const timeoutMs = runTimeoutMs(req);
  let timedOut = false;
  let killTimer: NodeJS.Timeout | null = null;
  const timeoutTimer = setTimeout(() => {
    timedOut = true;
    writeLog(`\n[aios] run exceeded its ${formatDuration(timeoutMs)} limit; stopping it\n`);
    try { child.kill("SIGTERM"); } catch {}
    killTimer = setTimeout(() => { try { child.kill("SIGKILL"); } catch {} }, 30_000);
  }, timeoutMs);

  const { code, signal } = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.on("error", (e) => {
      writeLog(`\n[aios] could not start ${bin}: ${e?.message || e}\n`);
      resolve({ code: 127, signal: null });
    });
    child.on("close", (exitCode, exitSignal) => resolve({ code: exitCode, signal: exitSignal }));
  });
  clearTimeout(timeoutTimer);
  if (killTimer) clearTimeout(killTimer);
  activeProcesses.delete(runId);
  parser.end();

  const finalMessage = parser.finalMessage ? stripFencedResult(parser.finalMessage) : null;
  const conversation: ProviderConversationResult = { sessionId: parser.sessionId, finalMessage };
  const result = kind === "chat" ? null : await readRunResult(runId, parser.finalMessage);

  let commitSha: string | null = null;
  let movement: Movement | null = null;
  if (code === 0 && req.commitOnSuccess !== false) {
    if (activeProcessCount() > 0) {
      markInboundSyncPending("agent finished while another agent is active");
      log.info("deferring git commit until active agents finish", runId);
      movement = "unknown";
    } else {
      await processOwnerNotificationOutbox({ runId }).catch((e) => {
        log.warn("owner notification outbox processing failed", runId, e?.message || e);
      });
      await runSyncLayer({ commit: false }).catch((e) => {
        log.warn("sync after run failed", runId, e?.message || e);
      });
      const committed = await tryCommitAndPush(runId, depts[0], req.trigger).catch((e) => {
        log.warn("commit/push failed", runId, e?.message || e);
        return null;
      });
      commitSha = committed?.head || null;
      movement = await measureMovement(depts[0], committed?.own || null, preHead);
    }
  }

  await recordUsage(runId, depts[0], provider, parser.usage);

  const killed = !timedOut && (signal === "SIGTERM" || signal === "SIGKILL");
  const status = timedOut ? "failed" : killed ? "killed" : code === 0 ? "succeeded" : "failed";
  const error = timedOut
    ? `timed out after ${formatDuration(timeoutMs)}`
    : code === 0 ? null : (parser.errors[parser.errors.length - 1] || `exit ${code}${signal ? ` sig ${signal}` : ""}`);
  updateRun(runId, {
    session_id: parser.sessionId,
    final_message: finalMessage ? finalMessage.slice(0, 20_000) : null,
    outcome: result?.outcome || null,
    summary: result?.summary || null,
    question: result?.question || null,
    waiting_on: result?.waitingOn || null,
    verdict: result?.verdict || null,
    movement,
    tokens_in: parser.usage?.tokensIn ?? null,
    tokens_out: parser.usage?.tokensOut ?? null,
    cost_usd: parser.usage?.costUsd ?? null,
  });
  await finalize(runId, depts, {
    exitCode: code ?? -1,
    error,
    commitSha,
    status,
  }, conversation, { kind, goalPath: req.goalPath, result, movement });
}

function runKind(req: RunRequest): RunKind {
  return req.kind || (req.conversation ? "chat" : "task");
}

function formatDuration(ms: number): string {
  const hours = ms / 3_600_000;
  if (hours >= 1) return `${Number.isInteger(hours) ? hours : hours.toFixed(1)}h`;
  return `${Math.round(ms / 60_000)}m`;
}

async function headSha(): Promise<string | null> {
  try {
    return (await gitRun(["rev-parse", "HEAD"])).stdout.trim() || null;
  } catch {
    return null;
  }
}

/** What the run's own commit changed inside its scope: nothing, status files only, or real output. */
async function measureMovement(department: string, ownCommit: string | null, preHead: string | null): Promise<Movement> {
  if (!ownCommit) return "none";
  try {
    const { stdout } = await gitRun(["diff-tree", "--no-commit-id", "--name-only", "-r", "-m", "--root", ownCommit]);
    const files = stdout.split(/\r?\n/).filter(Boolean);
    // Root runs often work through department folders, so anything they change counts.
    return classifyMovement(files, department === "_root" ? "" : department);
  } catch (e: any) {
    log.warn("could not measure run movement", preHead, e?.message || e);
    return "unknown";
  }
}

async function finalize(
  runId: string,
  depts: string[],
  info: { exitCode: number; error?: string | null; commitSha?: string | null; status?: Run["status"] },
  conversation?: ProviderConversationResult | null,
  extra: { kind?: RunKind; goalPath?: string; result?: RunResult | null; movement?: Movement | null } = {},
) {
  updateRun(runId, {
    status: info.status ?? (info.exitCode === 0 ? "succeeded" : "failed"),
    ended_at: Date.now(),
    exit_code: info.exitCode,
    error: info.error ?? null,
    commit_sha: info.commitSha ?? null,
  });
  releaseClaimsForRun(runId);
  const payload: RunFinishedPayload = {
    runId,
    conversation: conversation || null,
    result: extra.result ?? null,
    movement: extra.movement ?? null,
    kind: extra.kind || "task",
    goalPath: extra.goalPath || null,
  };
  runEvents.emit("run.finished", payload);

  await processBacklogForDepartments(depts);
}

export async function processBacklogForDepartments(depts: string[]) {
  for (const d of depts) {
    const next = popBacklog(d);
    if (!next) continue;
    try {
      const payload = JSON.parse(next.payload);
      const originalRunId = typeof payload.runId === "string" ? payload.runId : null;
      const replay: RunRequest = {
        departments: payload.departments || [d],
        trigger: next.trigger,
        prompt: payload.prompt,
        provider: payload.provider,
        conversation: payload.conversation,
        kind: payload.kind,
        goalPath: payload.goalPath,
        timeoutMs: payload.timeoutMs,
      };
      const resumed = originalRunId ? await startQueuedRun(originalRunId, replay) : null;
      if (!resumed) {
        await startRun({ ...replay, trigger: `backlog:${next.trigger}` });
      }
    } catch (e: any) {
      log.warn("failed to dispatch backlog item", next.id, e?.message || e);
    }
  }
}

export function recoverOrphanedQueuedBacklogRuns(): number {
  const queued = db.prepare(`
    SELECT id FROM runs
    WHERE company_id = ?
      AND status = 'queued'
      AND error = 'department busy; queued to backlog'
  `).all(getCurrentCompanyId()) as Array<{ id: string }>;
  if (!queued.length) return 0;

  const referencedRunIds = new Set<string>();
  for (const item of listBacklog()) {
    try {
      const payload = JSON.parse(item.payload);
      if (typeof payload.runId === "string") referencedRunIds.add(payload.runId);
    } catch {}
  }

  let recovered = 0;
  const now = Date.now();
  for (const run of queued) {
    if (referencedRunIds.has(run.id)) continue;
    const claimed = db.prepare("SELECT 1 FROM claims WHERE company_id = ? AND run_id = ?").get(getCurrentCompanyId(), run.id);
    if (claimed) continue;
    updateRun(run.id, {
      status: "canceled",
      ended_at: now,
      error: "backlog item already dispatched or removed",
    });
    recovered += 1;
  }
  return recovered;
}

async function tryCommitAndPush(runId: string, dept: string, trigger: string): Promise<{ own: string; head: string } | null> {
  let own: string | null = null;
  try {
    // Stage everything and check if there's something to commit.
    await gitRun(["add", "-A"]);
    const { stdout: status } = await gitRun(["status", "--porcelain"]);
    if (!status.trim()) return null;
    await gitRun(["commit", "-m", `aios: run ${runId} (${trigger})`]);
    own = (await gitRun(["rev-parse", "HEAD"])).stdout.trim();
    const sync = await syncRepoWithRemote({ notifyOnRemoteWins: true });
    if (!sync.ok) throw new Error(sync.error || "git sync failed after commit");
    const { stdout } = await gitRun(["rev-parse", "HEAD"]);
    return { own, head: stdout.trim() };
  } catch (e: any) {
    log.warn("git commit/push failed", runId, e?.message || e);
    return own ? { own, head: own } : null;
  }
}

export function killRun(runId: string): boolean {
  const proc = activeProcesses.get(runId);
  if (!proc || proc.companyId !== getCurrentCompanyId()) return false;
  try { proc.proc.kill("SIGTERM"); } catch {}
  return true;
}

export function killAllRuns(): number {
  const companyId = getCurrentCompanyId();
  const runIds = [...activeProcesses.entries()]
    .filter(([, entry]) => entry.companyId === companyId)
    .map(([runId]) => runId);
  for (const runId of runIds) killRun(runId);
  return runIds.length;
}

export function activeProcessCount(scope: "current" | "all" = "current") {
  if (scope === "all") return activeProcesses.size;
  const companyId = getCurrentCompanyId();
  return [...activeProcesses.values()].filter((entry) => entry.companyId === companyId).length;
}

async function recordUsage(
  runId: string,
  department: string,
  provider: Provider,
  usage: { tokensIn: number | null; tokensOut: number | null; costUsd: number | null } | null,
) {
  db.prepare(`
    INSERT INTO usage(company_id, run_id, department, provider, tokens_in, tokens_out, cost_usd, recorded_at, source)
    VALUES(?, ?, ?, ?, ?, ?, ?, ?, 'cli')
  `).run(
    getCurrentCompanyId(),
    runId,
    department,
    provider,
    usage?.tokensIn ?? null,
    usage?.tokensOut ?? null,
    usage?.costUsd ?? null,
    Date.now(),
  );
}

/**
 * Runs left "running" when AIOS stopped (restart, crash, Update now) have no
 * process any more. Mark them failed and free their claims so the scope is not
 * blocked until the claim expires.
 */
export function recoverInterruptedRuns(): { count: number; departments: string[] } {
  const rows = db.prepare("SELECT id, department FROM runs WHERE company_id = ? AND status = 'running'").all(getCurrentCompanyId()) as Array<{ id: string; department: string }>;
  const now = Date.now();
  const departments = new Set<string>();
  for (const row of rows) {
    if (activeProcesses.has(row.id)) continue;
    updateRun(row.id, { status: "failed", ended_at: now, error: "interrupted: AIOS restarted while this run was active" });
    const claimed = db.prepare("SELECT department FROM claims WHERE company_id = ? AND run_id = ?").all(getCurrentCompanyId(), row.id) as Array<{ department: string }>;
    for (const claim of claimed) departments.add(claim.department);
    departments.add(row.department);
    releaseClaimsForRun(row.id);
  }
  return { count: rows.length, departments: [...departments] };
}

export function parseProviderConversationResult(provider: Provider, stdoutText: string): ProviderConversationResult {
  const parser = new RunStreamParser(provider);
  parser.push(stdoutText);
  parser.end();
  return {
    sessionId: parser.sessionId,
    finalMessage: parser.finalMessage ? stripFencedResult(parser.finalMessage) || null : null,
  };
}
