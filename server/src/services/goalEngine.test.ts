import { afterEach, beforeEach, describe, it } from "node:test";
import { strict as assert } from "node:assert";
import { execFile } from "child_process";
import { promisify } from "util";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "fs/promises";
import { join } from "path";
import { tmpdir } from "os";
import matter from "gray-matter";

import { config } from "../config";
import { db } from "../db";
import { getCurrentCompanyId } from "../company-context";
import { RunFinishedPayload } from "./executor";
import { answerGoal, approveGoalContract, getGoalRuntime, listGoalBoard, startGoalEngine } from "./goals";
import { answerInboxItem, listInbox } from "./inbox";
import { normalizeRunResult } from "./runResult";
import { createRun, runEvents, updateRun } from "./runs";

const execFileAsync = promisify(execFile);

async function waitFor(check: () => Promise<boolean> | boolean, label: string) {
  for (let i = 0; i < 100; i += 1) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`timed out waiting for ${label}`);
}

function finishRun(goalPath: string, kind: "intake" | "work" | "review", result: any, movement: RunFinishedPayload["movement"] = "output") {
  const run = createRun({ department: "sales", trigger: `goal:test (${kind})`, provider: "codex", prompt: "p" });
  updateRun(run.id, { status: "succeeded", kind, goal_path: goalPath });
  const payload: RunFinishedPayload = { runId: run.id, conversation: null, result: normalizeRunResult(result), movement, kind, goalPath };
  runEvents.emit("run.finished", payload);
  return run.id;
}

describe("goal engine with goal files", () => {
  let repo = "";
  let goalPath = "";
  const prevRepoDir = config.repoDir;

  beforeEach(async () => {
    repo = await mkdtemp(join(tmpdir(), "aios-goal-engine-"));
    config.repoDir = repo;
    await mkdir(join(repo, "sales", "goals"), { recursive: true });
    await writeFile(join(repo, "aios.yaml"), "version: 1\ndepartments:\n  - sales\n");
    await writeFile(join(repo, "sales", "AGENTS.md"), "# Sales\n");
    goalPath = join(repo, "sales", "goals", "launch.md");
    // A goal written before contracts existed.
    await writeFile(goalPath, "---\nstatus: active\nschedule: \"0 9 * * *\"\nprovider: codex\nstate: {}\n---\n\nLaunch the spring campaign.\n");
    await execFileAsync("git", ["init"], { cwd: repo });
    await execFileAsync("git", ["-c", "user.email=t@example.test", "-c", "user.name=t", "add", "-A"], { cwd: repo });
    await execFileAsync("git", ["-c", "user.email=t@example.test", "-c", "user.name=t", "commit", "-m", "init"], { cwd: repo });
    process.env.GIT_AUTHOR_NAME = "t";
    process.env.GIT_AUTHOR_EMAIL = "t@example.test";
    process.env.GIT_COMMITTER_NAME = "t";
    process.env.GIT_COMMITTER_EMAIL = "t@example.test";
    startGoalEngine();
  });

  afterEach(async () => {
    db.prepare("DELETE FROM goal_runtime WHERE company_id = ? AND path = ?").run(getCurrentCompanyId(), goalPath);
    db.prepare("DELETE FROM inbox_items WHERE company_id = ? AND ref = ?").run(getCurrentCompanyId(), `goal:${goalPath}`);
    config.repoDir = prevRepoDir;
    await rm(repo, { recursive: true, force: true });
  });

  it("proposes a contract, takes approval, protects it, and handles a blocked run and the owner's answer", async () => {
    // Intake proposes a contract and asks for approval.
    finishRun(goalPath, "intake", {
      outcome: "progress",
      contract: { outcome: "Campaign live", done_when: ["file: campaign/live.md"], milestones: [{ title: "Brief", proof: "campaign/brief.md" }] },
    });
    await waitFor(async () => !!matter(await readFile(goalPath, "utf-8"), {}).data.proposed_contract, "proposed contract in the goal file");
    const card = listInbox().find((item) => item.ref === `goal:${goalPath}`);
    assert.equal(card?.kind, "contract");
    assert.deepEqual(card?.actions.map((action) => action.id), ["approve", "pause"]);

    // Approving from the inbox writes the contract into the file.
    await answerInboxItem(card!.id, { action: "approve" });
    let file = matter(await readFile(goalPath, "utf-8"), {});
    assert.equal(file.data.contract.outcome, "Campaign live");
    assert.equal(file.data.proposed_contract, undefined);
    assert.ok(getGoalRuntime(goalPath).approved_contract);

    // An agent that edits the contract during a work run gets it restored.
    file.data.contract.outcome = "Something easier";
    await writeFile(goalPath, matter.stringify(file.content, file.data));
    finishRun(goalPath, "work", { outcome: "progress", summary: "drafted brief" });
    await waitFor(async () => matter(await readFile(goalPath, "utf-8"), {}).data.contract.outcome === "Campaign live", "contract restored");

    // A blocked run blocks the goal and asks the owner.
    finishRun(goalPath, "work", { outcome: "blocked", question: "Which budget?", suggested_answer: "5000 DKK" });
    await waitFor(async () => matter(await readFile(goalPath, "utf-8"), {}).data.status === "blocked", "goal blocked");
    await waitFor(() => listInbox().some((item) => item.ref === `goal:${goalPath}` && item.kind === "question"), "question in the inbox");
    const question = listInbox().find((item) => item.ref === `goal:${goalPath}` && item.kind === "question");
    assert.equal(question?.suggested, "5000 DKK");

    // The owner's answer lands in the goal file and reactivates it.
    await answerGoal(goalPath, "Use 4000 DKK");
    file = matter(await readFile(goalPath, "utf-8"), {});
    assert.equal(file.data.status, "active");
    assert.match(file.content, /## Owner answers[\s\S]*Use 4000 DKK/);
    assert.equal(getGoalRuntime(goalPath).force_next, "work");

    const board = (await listGoalBoard()).find((entry) => entry.path === goalPath);
    assert.equal(board?.contract?.outcome, "Campaign live");
    assert.equal(board?.status, "active");
  });

  it("refuses to approve a contract without a runnable check", async () => {
    await assert.rejects(approveGoalContract(goalPath, { outcome: "vague" }), /at least one/);
  });
});
