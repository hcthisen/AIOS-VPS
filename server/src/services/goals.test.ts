import { describe, it } from "node:test";
import { strict as assert } from "node:assert";

import { applyGoalRunOutcome, decideGoalAction, emptyRuntime, GoalDecisionInput, GoalOutcomeInput, isInfrastructureFailure } from "./goals";
import { normalizeRunResult } from "./runResult";

const base: GoalDecisionInput = {
  status: "active",
  hasApprovedContract: true,
  hasProposedContract: false,
  intakeAttempted: true,
  due: true,
  forceNext: null,
  workRunsSinceReview: 0,
  reviewEvery: 3,
  noMovementStreak: 0,
  sleeping: false,
};

const outcomeBase: GoalOutcomeInput = {
  kind: "work",
  runSucceeded: true,
  result: null,
  movement: "output",
  checks: null,
  signature: "sig",
  now: 1_000,
  hasApprovedContract: true,
};

describe("goal decisions", () => {
  it("works on schedule and reviews every few work runs", () => {
    assert.equal(decideGoalAction(base).action, "work");
    assert.equal(decideGoalAction({ ...base, workRunsSinceReview: 3 }).action, "review");
    assert.equal(decideGoalAction({ ...base, due: false }).action, "none");
  });

  it("reviews after two runs without movement", () => {
    assert.equal(decideGoalAction({ ...base, noMovementStreak: 2 }).action, "review");
  });

  it("sleeps while there is nothing to do and nothing changed", () => {
    assert.deepEqual(decideGoalAction({ ...base, sleeping: true }), { action: "none", reason: "nothing to do until something changes" });
  });

  it("runs an intake for new drafts and for goals written before contracts", () => {
    assert.equal(decideGoalAction({ ...base, status: "draft", hasApprovedContract: false, intakeAttempted: false, due: false }).action, "intake");
    assert.equal(decideGoalAction({ ...base, status: "draft", hasApprovedContract: false, hasProposedContract: true }).action, "none");
    assert.equal(decideGoalAction({ ...base, hasApprovedContract: false, intakeAttempted: false }).action, "intake");
    // A legacy goal keeps working after its single intake, even before approval.
    assert.equal(decideGoalAction({ ...base, hasApprovedContract: false, hasProposedContract: true }).action, "work");
  });

  it("never runs paused, blocked or complete goals, and honours requests", () => {
    for (const status of ["paused", "blocked", "complete"] as const) assert.equal(decideGoalAction({ ...base, status }).action, "none");
    assert.equal(decideGoalAction({ ...base, due: false, forceNext: "review" }).action, "review");
  });
});

describe("goal stop rules", () => {
  it("counts runs without real output and resets on output", () => {
    let runtime = emptyRuntime("g");
    runtime = applyGoalRunOutcome(runtime, { ...outcomeBase, movement: "state" }, "g").runtime;
    runtime = applyGoalRunOutcome(runtime, { ...outcomeBase, movement: "none" }, "g").runtime;
    assert.equal(runtime.no_movement_streak, 2);
    assert.equal(runtime.work_runs_since_review, 2);
    runtime = applyGoalRunOutcome(runtime, { ...outcomeBase, movement: "output" }, "g").runtime;
    assert.equal(runtime.no_movement_streak, 0);
  });

  it("pauses after two circling verdicts in a row and asks the owner", () => {
    const review = { ...outcomeBase, kind: "review" as const, result: normalizeRunResult({ verdict: "circling", summary: "Same draft rewritten three times" }) };
    const first = applyGoalRunOutcome(emptyRuntime("g"), review, "carport guide");
    assert.equal(first.status, null);
    assert.equal(first.runtime.circling_streak, 1);
    const second = applyGoalRunOutcome(first.runtime, review, "carport guide");
    assert.equal(second.status, "paused");
    assert.equal(second.notice?.kind, "paused");
    const recovered = applyGoalRunOutcome(first.runtime, { ...review, result: normalizeRunResult({ verdict: "on_track" }) }, "g");
    assert.equal(recovered.runtime.circling_streak, 0);
  });

  it("completes only when the checks pass and the review agrees", () => {
    const done = { ...outcomeBase, kind: "review" as const, result: normalizeRunResult({ verdict: "done" }) };
    const failing = applyGoalRunOutcome(emptyRuntime("g"), { ...done, checks: [{ check: "file: guide.md", ok: false, detail: "missing" }] }, "g");
    assert.equal(failing.status, null);
    assert.match(failing.runtime.checks_failed || "", /guide\.md/);
    const passing = applyGoalRunOutcome(emptyRuntime("g"), { ...done, checks: [{ check: "file: guide.md", ok: true, detail: "ok" }] }, "g");
    assert.equal(passing.status, "complete");
  });

  it("sends a claimed done to review only when the checks pass", () => {
    const claimed = { ...outcomeBase, result: normalizeRunResult({ outcome: "done_claimed" }) };
    assert.equal(applyGoalRunOutcome(emptyRuntime("g"), { ...claimed, checks: [{ check: "x", ok: true, detail: "" }] }, "g").runtime.force_next, "review");
    const failed = applyGoalRunOutcome(emptyRuntime("g"), { ...claimed, checks: [{ check: "x", ok: false, detail: "no" }] }, "g");
    assert.equal(failed.runtime.force_next, null);
    assert.ok(failed.runtime.checks_failed);
  });

  it("blocks and asks when a run is blocked, and sleeps on nothing to do", () => {
    const blocked = applyGoalRunOutcome(emptyRuntime("g"), { ...outcomeBase, result: normalizeRunResult({ outcome: "blocked", question: "Which bank account?" }) }, "g");
    assert.equal(blocked.status, "blocked");
    assert.equal(blocked.notice?.body, "Which bank account?");
    const idle = applyGoalRunOutcome(emptyRuntime("g"), { ...outcomeBase, movement: "none", result: normalizeRunResult({ outcome: "nothing_to_do" }) }, "g");
    assert.equal(idle.runtime.sleep_signature, "sig");
    assert.equal(idle.runtime.no_movement_streak, 0);
  });

  it("does not count failures outside the agent, or deferred commits", () => {
    let runtime = emptyRuntime("g");
    for (let i = 0; i < 4; i += 1) runtime = applyGoalRunOutcome(runtime, { ...outcomeBase, runSucceeded: false, infraFailure: true }, "g").runtime;
    assert.equal(runtime.failure_streak, 0);
    runtime = applyGoalRunOutcome(runtime, { ...outcomeBase, movement: "unknown" }, "g").runtime;
    assert.equal(runtime.no_movement_streak, 0);
    assert.equal(isInfrastructureFailure("failed", "git sync failed: no remote"), true);
    assert.equal(isInfrastructureFailure("killed", null), true);
    assert.equal(isInfrastructureFailure("failed", "exit 1"), false);
  });

  it("lets a failed intake be retried", () => {
    const failed = applyGoalRunOutcome({ ...emptyRuntime("g"), intake_run_id: "r1" }, { ...outcomeBase, kind: "intake", runSucceeded: false }, "g");
    assert.equal(failed.runtime.intake_run_id, null);
  });

  it("pauses after three failed runs in a row", () => {
    let runtime = emptyRuntime("g");
    let status = null;
    for (let i = 0; i < 3; i += 1) {
      const next = applyGoalRunOutcome(runtime, { ...outcomeBase, runSucceeded: false }, "g");
      runtime = next.runtime;
      status = next.status;
    }
    assert.equal(status, "paused");
  });

  it("turns an intake into a proposed contract for approval", () => {
    const intake = applyGoalRunOutcome(emptyRuntime("g"), {
      ...outcomeBase,
      kind: "intake",
      result: normalizeRunResult({ contract: { outcome: "Guide live", done_when: ["url: https://example.com/guide"], milestones: [{ title: "Draft", proof: "draft.md" }] } }),
    }, "carport guide");
    assert.ok(intake.runtime.proposed_contract);
    assert.equal(intake.notice?.kind, "contract");
    const vague = applyGoalRunOutcome(emptyRuntime("g"), { ...outcomeBase, kind: "intake", result: normalizeRunResult({ contract: { outcome: "x" } }) }, "g");
    assert.equal(vague.runtime.proposed_contract, null);
    assert.equal(vague.notice?.kind, "question");
  });
});
