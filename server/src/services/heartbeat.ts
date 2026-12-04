// Heartbeat scanner: pull repo → run sync → scan cron/goals → enqueue triggers.

import cronParser from "cron-parser";
import { db } from "../db";
import { log } from "../log";
import { checkRemoteForUpdates, gitRun, isGitWorktreeBlocked, reconcilePendingRepoSync, RepoSyncResult, syncRepoWithRemote } from "./repo";
import { listCronTasks } from "./departments";
import { runGoalsTick } from "./goals";
import { startRun, isGlobalPaused, runTimeoutMs } from "./executor";
import { runSyncLayer } from "./sync";
import { getSetupPhase } from "../setup-phase";
import { isSystemUpdateBlocking } from "./systemUpdate";
import { processOwnerNotificationOutbox, retryPendingOwnerNotifications } from "./ownerNotifications";
import { schedulerCronOptions } from "./time";
import { getCurrentCompanyId, withCompanyContext } from "../company-context";
import { hasLocalAiosRepo, listCompanies } from "./companies";

const DEFAULT_INTERVAL_MS = 60_000;
export { MIN_GOAL_INTERVAL_MS, isGoalScheduleAllowed } from "./goals";
let heartbeatTimer: NodeJS.Timeout | null = null;
let running = false;
let lastTickAt = 0;
let lastTickError: string | null = null;
let lastGitSync: RepoSyncResult | null = null;

export function startHeartbeat(intervalMs = DEFAULT_INTERVAL_MS) {
  if (heartbeatTimer) return;
  log.info(`heartbeat: starting at ${intervalMs}ms`);
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await runAllCompaniesHeartbeatTick();
      lastTickError = null;
    } catch (e: any) {
      lastTickError = String(e?.message || e);
      log.error("heartbeat tick failed", lastTickError);
    } finally {
      lastTickAt = Date.now();
      running = false;
    }
  };
  heartbeatTimer = setInterval(tick, intervalMs);
  // Run one immediately but don't block startup.
  setTimeout(tick, 500);
}

export function stopHeartbeat() {
  if (heartbeatTimer) clearInterval(heartbeatTimer);
  heartbeatTimer = null;
}

export function heartbeatStatus() {
  return { running: !!heartbeatTimer, lastTickAt, lastTickError, lastGitSync };
}

export async function runHeartbeatTick() {
  if (getSetupPhase() !== "complete") return; // nothing to do until onboarding is finished
  if (isGlobalPaused()) return;
  if (await isSystemUpdateBlocking()) return;

  const remote = await checkRemoteForUpdates().catch((e) => {
    log.warn("heartbeat: remote check failed:", e?.message || e);
    return null;
  });
  if (remote?.changed) {
    const git = await reconcilePendingRepoSync("heartbeat remote update");
    if (git) lastGitSync = git;
    if (git && !git.ok) {
      log.warn("heartbeat: git sync failed:", git.error);
      return;
    }
  }
  if (!isGitWorktreeBlocked()) {
    await runSyncLayer().catch((e) => log.warn("sync after pull failed", e?.message || e));
    const outbox = await processOwnerNotificationOutbox().catch((e) => {
      log.warn("owner notification outbox processing failed", e?.message || e);
      return null;
    });
    if (outbox?.deletedPaths.length) {
      await commitOutboxCleanup().catch((e) => log.warn("owner notification cleanup commit failed", e?.message || e));
    }
  }
  await retryPendingOwnerNotifications().catch((e) => log.warn("owner notification retry failed", e?.message || e));

  const now = Date.now();

  // Cron tasks
  const tasks = await listCronTasks();
  for (const t of tasks) {
    if (t.paused) continue;
    const state = db.prepare("SELECT * FROM cron_state WHERE company_id = ? AND path = ?").get(getCurrentCompanyId(), t.path) as { last_fired: number; paused: number } | undefined;
    const lastFired = state?.last_fired ?? 0;
    let next: number;
    try {
      const it = cronParser.parseExpression(t.schedule, schedulerCronOptions(new Date(lastFired || now - 60_000)));
      next = it.next().getTime();
    } catch (e: any) {
      log.warn(`invalid cron '${t.schedule}' in ${t.relPath}`);
      continue;
    }
    if (next <= now) {
      db.prepare(`INSERT INTO cron_state(company_id, path, last_fired, paused) VALUES(?, ?, ?, 0)
                  ON CONFLICT(path) DO UPDATE SET company_id=excluded.company_id, last_fired=excluded.last_fired`).run(getCurrentCompanyId(), t.path, now);
      // Never stack a second copy of a job that is still queued or running.
      const trigger = `cron:${t.relPath}`;
      const staleBefore = now - runTimeoutMs({ timeoutMs: t.timeoutMs }) - 60 * 60 * 1000;
      const pending = db.prepare("SELECT 1 FROM runs WHERE company_id = ? AND trigger IN (?, ?) AND status IN ('queued', 'running') AND started_at > ? LIMIT 1")
        .get(getCurrentCompanyId(), trigger, `backlog:${trigger}`, staleBefore);
      if (pending) {
        log.info(`skipping ${trigger}: previous run still queued or running`);
        continue;
      }
      await startRun({
        departments: [t.department],
        trigger,
        prompt: t.prompt,
        provider: (t.provider as any) || undefined,
        kind: "task",
        timeoutMs: t.timeoutMs,
      });
    }
  }

  // Goals: the goal engine decides intake, work or review runs and applies stop rules.
  await runGoalsTick(now);
}

export async function runAllCompaniesHeartbeatTick() {
  for (const company of listHeartbeatCompanies()) {
    await withCompanyContext(company, async () => {
      await runHeartbeatTick();
    });
  }
}

export function listHeartbeatCompanies() {
  return listCompanies().filter((entry) => entry.setupPhase === "complete" || hasLocalAiosRepo(entry));
}

async function commitOutboxCleanup() {
  await gitRun(["add", "-A"]);
  const { stdout } = await gitRun(["status", "--porcelain"]);
  if (!stdout.trim()) return;
  await gitRun(["commit", "-m", "aios: process owner notifications"]);
  lastGitSync = await syncRepoWithRemote({ notifyOnRemoteWins: true });
}
