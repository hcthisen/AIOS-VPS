// Goals, the owner inbox, and structured run events for the dashboard.

import { existsSync } from "fs";
import { readFile } from "fs/promises";

import { adminOnly } from "../auth";
import { badRequest, notFound, Router } from "../http";
import { Provider } from "../services/executor";
import {
  approveGoalContract, answerGoal, createGoal, GoalAction, listGoalBoard, requestGoalRun, setGoalStatus,
} from "../services/goals";
import { GoalStatus } from "../services/departments";
import { answerInboxItem, countOpenInbox, dismissInboxItem, listInbox } from "../services/inbox";
import { isProviderAuthorized, displayProvider } from "../services/providerAvailability";
import { eventsFilePath } from "../services/runResult";
import { getRun } from "../services/runs";

const STATUSES: GoalStatus[] = ["active", "paused", "complete"];
const ACTIONS: GoalAction[] = ["work", "review", "intake"];

function requirePath(body: any): string {
  const path = String(body?.path || "").trim();
  if (!path) throw badRequest("path required");
  return path;
}

async function run<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e: any) {
    const message = String(e?.message || e);
    if (/not found/i.test(message)) throw notFound(message);
    throw badRequest(message);
  }
}

export function registerGoalRoutes(router: Router) {
  const guard = adminOnly();

  router.get("/api/goals", async (req, res) => {
    await guard(req, res);
    res.json({ goals: await listGoalBoard() });
  });

  router.post("/api/goals", async (req, res) => {
    await guard(req, res);
    const provider = req.body?.provider === "claude-code" ? "claude-code" : req.body?.provider === "codex" ? "codex" : null;
    if (!provider) throw badRequest("provider must be claude-code or codex");
    if (!(await isProviderAuthorized(provider))) throw badRequest(`${displayProvider(provider)} is not authorized`);
    const path = await run(() => createGoal({
      department: String(req.body?.department || "_root"),
      name: String(req.body?.name || ""),
      text: String(req.body?.text || ""),
      schedule: req.body?.schedule ? String(req.body.schedule) : undefined,
      provider: provider as Provider,
      reviewEvery: Number.isInteger(req.body?.reviewEvery) ? req.body.reviewEvery : undefined,
    }));
    res.json({ ok: true, path });
  });

  router.post("/api/goals/approve", async (req, res) => {
    await guard(req, res);
    const contract = await run(() => approveGoalContract(requirePath(req.body), req.body?.contract));
    res.json({ ok: true, contract });
  });

  router.post("/api/goals/answer", async (req, res) => {
    await guard(req, res);
    const text = String(req.body?.text || "").trim();
    if (!text) throw badRequest("text required");
    await run(() => answerGoal(requirePath(req.body), text));
    res.json({ ok: true });
  });

  router.post("/api/goals/status", async (req, res) => {
    await guard(req, res);
    const status = req.body?.status as GoalStatus;
    if (!STATUSES.includes(status)) throw badRequest("status must be active, paused or complete");
    await run(() => setGoalStatus(requirePath(req.body), status));
    res.json({ ok: true });
  });

  router.post("/api/goals/run", async (req, res) => {
    await guard(req, res);
    const action = req.body?.action as GoalAction;
    if (!ACTIONS.includes(action)) throw badRequest("action must be work, review or intake");
    await run(() => requestGoalRun(requirePath(req.body), action));
    res.json({ ok: true });
  });

  router.get("/api/inbox", async (req, res) => {
    await guard(req, res);
    const status = ["open", "answered", "dismissed", "all"].includes(String(req.query.status)) ? req.query.status as any : "open";
    res.json({ items: listInbox({ status }), open: countOpenInbox() });
  });

  router.post("/api/inbox/:id/answer", async (req, res) => {
    await guard(req, res);
    const id = Number(req.params.id);
    const result = await run(() => answerInboxItem(id, {
      action: req.body?.action ? String(req.body.action) : undefined,
      text: req.body?.text ? String(req.body.text) : undefined,
    }));
    res.json({ ok: true, ...result });
  });

  router.post("/api/inbox/:id/dismiss", async (req, res) => {
    await guard(req, res);
    dismissInboxItem(Number(req.params.id));
    res.json({ ok: true });
  });

  // Structured events (tool calls, messages, usage) recorded for a run.
  router.get("/api/runs/:id/events", async (req, res) => {
    await guard(req, res);
    const runRow = getRun(req.params.id);
    if (!runRow) throw notFound("run not found");
    const path = eventsFilePath(runRow.id);
    if (!existsSync(path)) {
      res.json({ events: [] });
      return;
    }
    const events = (await readFile(path, "utf-8"))
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => {
        try {
          return JSON.parse(line);
        } catch {
          return null;
        }
      })
      .filter(Boolean)
      .slice(-2000);
    res.json({ events });
  });
}
