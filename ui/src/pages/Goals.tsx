import React, { useEffect, useRef, useState } from "react";
import { api, apiStream } from "../api";
import { Banner } from "../components/Banner";
import { Drawer } from "../components/Drawer";
import { IconButton } from "../components/IconButton";
import { Markdown } from "../components/Markdown";
import { ProviderSelect } from "../components/ProviderSelect";
import { RunChips } from "../components/RunChips";
import { ScheduleField } from "../components/ScheduleField";
import { Section } from "../components/Section";
import { describeCronSchedule } from "../lib/cron";
import {
  Contract,
  GoalBoardEntry,
  asList,
  goalNeedsAttention,
  goalStatusClass,
  parseContract,
} from "../lib/goals";
import { ProviderId, firstAuthorizedProvider, useProviders } from "../lib/providers";
import { formatDateTime, formatRelative, labelize, scopeLabel, verdictClass } from "../lib/runs";
import { TimeSettings, formatSchedulerDateTime, useTimeSettings } from "../lib/time";

interface Scope {
  name: string;
  label: string;
}

function readHighlight(): string | null {
  return new URLSearchParams(window.location.search).get("goal");
}

export function GoalsPage({ navigate }: { navigate: (t: string) => void }) {
  const [goals, setGoals] = useState<GoalBoardEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [scopes, setScopes] = useState<Scope[]>([]);
  const [creating, setCreating] = useState(false);
  const [completeOpen, setCompleteOpen] = useState(false);
  const [highlight, setHighlight] = useState<string | null>(readHighlight());
  const scrolledTo = useRef<string | null>(null);
  const providers = useProviders();
  const time = useTimeSettings();

  const load = async () => {
    try {
      const r = await api<{ goals: GoalBoardEntry[] }>("/api/goals");
      setGoals(r.goals || []);
      setError(null);
    } catch (e: any) {
      setError(e.message);
      setGoals((prev) => prev || []);
    }
  };

  useEffect(() => {
    load();
    api("/api/departments")
      .then((r: any) => setScopes([
        { name: r.root?.name || "_root", label: r.root?.displayName || "Root" },
        ...(r.departments || []).map((d: any) => ({ name: d.name, label: d.name })),
      ]))
      .catch(() => {});
    const poll = window.setInterval(load, 20_000);
    const es = apiStream("/api/events", {
      onEvent: (event, data) => {
        if (event === "run.finished" && (data?.goalPath || data?.kind === "work" || data?.kind === "review" || data?.kind === "intake")) load();
        if (event === "run.created" && data?.goal_path) load();
      },
    });
    const onPop = () => setHighlight(readHighlight());
    window.addEventListener("popstate", onPop);
    return () => {
      window.clearInterval(poll);
      es.close();
      window.removeEventListener("popstate", onPop);
    };
  }, []);

  useEffect(() => {
    if (!highlight || !goals?.length || scrolledTo.current === highlight) return;
    const target = goals.find((g) => g.path === highlight || g.relPath === highlight);
    if (!target) return;
    if (target.status === "complete") setCompleteOpen(true);
    scrolledTo.current = highlight;
    window.setTimeout(() => {
      document.getElementById(goalDomId(target.path))?.scrollIntoView({ block: "start", behavior: "smooth" });
    }, 50);
  }, [highlight, goals]);

  const list = goals || [];
  const attention = list.filter(goalNeedsAttention);
  const active = list.filter((g) => !goalNeedsAttention(g) && g.status === "active");
  const drafting = list.filter((g) => !goalNeedsAttention(g) && g.status === "draft");
  const complete = list.filter((g) => g.status === "complete");
  const other = list.filter((g) => !attention.includes(g) && !active.includes(g) && !drafting.includes(g) && !complete.includes(g));

  const cardProps = { navigate, time, onChanged: load, highlight };

  return (
    <div className="col">
      <div className="page-header">
        <div>
          <h2>Goals</h2>
          <div className="small muted">Outcomes AIOS works toward on a schedule, with a contract that says when they are done.</div>
        </div>
        <div className="page-header-actions">
          <button onClick={load}>Refresh</button>
          <button className="primary" onClick={() => setCreating(true)}>New goal</button>
        </div>
      </div>

      {error ? <Banner kind="err" onDismiss={() => setError(null)}>{error}</Banner> : null}

      {goals == null ? <div className="muted small">Loading goals...</div> : null}

      {goals != null && !list.length ? (
        <Section>
          <div className="empty-state">
            <b>No goals yet.</b>
            <div className="muted small">Describe an outcome and AIOS turns it into a measurable contract.</div>
            <div><button className="primary" onClick={() => setCreating(true)}>New goal</button></div>
          </div>
        </Section>
      ) : null}

      {attention.length ? (
        <GoalGroup title="Needs your attention" count={attention.length} description="Proposed contracts to approve, and goals that are blocked or paused.">
          {attention.map((g) => <GoalCard key={g.path} goal={g} {...cardProps} />)}
        </GoalGroup>
      ) : null}

      {active.length ? (
        <GoalGroup title="Active" count={active.length}>
          {active.map((g) => <GoalCard key={g.path} goal={g} {...cardProps} />)}
        </GoalGroup>
      ) : null}

      {drafting.length ? (
        <GoalGroup title="Drafting" count={drafting.length} description="AIOS is turning these into a contract. You will find the proposal here and in the Inbox.">
          {drafting.map((g) => <GoalCard key={g.path} goal={g} {...cardProps} />)}
        </GoalGroup>
      ) : null}

      {other.length ? (
        <GoalGroup title="Other" count={other.length}>
          {other.map((g) => <GoalCard key={g.path} goal={g} {...cardProps} />)}
        </GoalGroup>
      ) : null}

      {complete.length ? (
        <div className="goal-group">
          <button type="button" className="goal-group-toggle" onClick={() => setCompleteOpen(!completeOpen)} aria-expanded={completeOpen}>
            <span>{completeOpen ? "▾" : "▸"} Complete</span>
            <span className="badge">{complete.length}</span>
          </button>
          {completeOpen ? (
            <div className="goal-list">
              {complete.map((g) => <GoalCard key={g.path} goal={g} {...cardProps} />)}
            </div>
          ) : null}
        </div>
      ) : null}

      <NewGoalDrawer
        open={creating}
        scopes={scopes}
        providers={providers}
        onClose={() => setCreating(false)}
        onCreated={async () => { setCreating(false); await load(); }}
      />
    </div>
  );
}

function GoalGroup({ title, count, description, children }: { title: string; count: number; description?: string; children: React.ReactNode }) {
  return (
    <div className="goal-group">
      <div className="goal-group-head">
        <h3>{title}</h3>
        <span className="badge">{count}</span>
      </div>
      {description ? <div className="small muted">{description}</div> : null}
      <div className="goal-list">{children}</div>
    </div>
  );
}

function goalDomId(path: string): string {
  return `goal-${path.replace(/[^A-Za-z0-9_-]+/g, "-")}`;
}

function GoalCard({
  goal,
  navigate,
  time,
  onChanged,
  highlight,
}: {
  goal: GoalBoardEntry;
  navigate: (t: string) => void;
  time: TimeSettings | null;
  onChanged: () => Promise<void>;
  highlight: string | null;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const [answer, setAnswer] = useState("");
  const [editing, setEditing] = useState(false);
  const [contractDraft, setContractDraft] = useState("");
  const rt = goal.runtime || {};
  const contract = goal.contract;
  const milestones = contract?.milestones || [];
  const done = new Set(goal.milestonesDone || []);
  const doneCount = milestones.filter((m) => done.has(m.title)).length;
  const plan = rt.plan;
  const checksFailed = asList(rt.checks_failed);
  const isHighlighted = !!highlight && (highlight === goal.path || highlight === goal.relPath);

  const act = async (key: string, fn: () => Promise<string | void>) => {
    setBusy(key);
    setNotice(null);
    try {
      const message = await fn();
      if (message) setNotice({ kind: "ok", text: message });
      await onChanged();
    } catch (e: any) {
      setNotice({ kind: "err", text: e.message });
    } finally {
      setBusy(null);
    }
  };

  const post = (url: string, body: any) => api<any>(url, { method: "POST", body: JSON.stringify(body) });

  const runAction = (action: "work" | "review" | "intake") => act(`run-${action}`, async () => {
    const r = await post("/api/goals/run", { path: goal.path, action });
    if (r?.accepted === false || r?.queued) return r.reason ? `Queued: ${r.reason}` : "Queued behind the current run in this scope.";
    const label = action === "work" ? "Work run" : action === "review" ? "Review" : "Contract intake";
    return r?.message || `${label} started.`;
  });

  const setStatus = (status: "active" | "paused" | "complete") => {
    if (status === "complete" && !window.confirm(`Stop "${goal.name}"? AIOS marks it complete and stops scheduling work for it.`)) return;
    return act(`status-${status}`, async () => {
      await post("/api/goals/status", { path: goal.path, status });
      return status === "paused" ? "Paused." : status === "active" ? "Resumed." : "Stopped and marked complete.";
    });
  };

  const approve = (edited?: Contract) => act("approve", async () => {
    await post("/api/goals/approve", edited ? { path: goal.path, contract: edited } : { path: goal.path });
    setEditing(false);
    return "Contract approved. The goal is active.";
  });

  const approveEdited = () => {
    let parsed: Contract;
    try {
      parsed = parseContract(contractDraft);
    } catch (e: any) {
      setNotice({ kind: "err", text: e.message });
      return;
    }
    approve(parsed);
  };

  const sendAnswer = () => act("answer", async () => {
    const text = answer.trim();
    if (!text) return;
    const r = await post("/api/goals/answer", { path: goal.path, text });
    setAnswer("");
    return r?.message || "Answer saved. The next run will see it.";
  });

  // Goals from before contracts keep running without one, so only drafts and finished goals cannot run.
  const canRun = goal.status !== "complete" && goal.status !== "draft";
  const statusIsPausedLike = goal.status === "paused" || goal.status === "blocked";

  return (
    <div id={goalDomId(goal.path)} className={`card goal-card ${isHighlighted ? "highlight" : ""}`}>
      <div className="goal-card-head">
        <div className="col" style={{ gap: 2, minWidth: 0 }}>
          <div className="goal-title">{goal.name}</div>
          <div className="small muted">
            {scopeLabel(goal.department)}
            {goal.provider ? ` · ${goal.provider}` : ""}
            {goal.schedule ? <span title={goal.schedule}>{` · ${describeCronSchedule(goal.schedule)}`}</span> : null}
          </div>
        </div>
        <div className="row goal-badges">
          <span className={`badge ${goalStatusClass(goal.status)}`}>{goal.status}</span>
          {goal.proposedContract ? <span className="badge info">proposal waiting</span> : null}
          {rt.last_verdict ? (
            <span className={`badge ${verdictClass(rt.last_verdict)}`} title={rt.last_verdict_at ? `Reviewed ${formatDateTime(rt.last_verdict_at)}` : "Latest review verdict"}>
              {labelize(rt.last_verdict)}
            </span>
          ) : null}
          {goal.inFlight ? <span className="badge info"><span className="pulse-dot" /> running</span> : null}
          {rt.sleeping ? <span className="badge" title="AIOS is holding off on work runs for this goal until something changes or you step in.">sleeping</span> : null}
        </div>
      </div>

      {milestones.length ? (
        <div className="goal-progress">
          <div className="row small" style={{ gap: 8 }}>
            <span className="muted">Milestones</span>
            <b>{doneCount}/{milestones.length}</b>
          </div>
          <div className="progress-bar" aria-hidden><span style={{ width: `${Math.round((doneCount / milestones.length) * 100)}%` }} /></div>
          <ul className="milestones">
            {milestones.map((m) => (
              <li key={m.title} className={done.has(m.title) ? "done" : ""}>
                <span className="milestone-check" aria-label={done.has(m.title) ? "done" : "not done"}>{done.has(m.title) ? "✓" : ""}</span>
                <span>{m.title}</span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {rt.last_summary ? (
        <div className="result-line">
          <span className="result-label">Latest</span>
          <span className="result-value">{rt.last_summary}</span>
        </div>
      ) : null}
      {rt.paused_reason ? (
        <div className="result-line warn">
          <span className="result-label">Paused because</span>
          <span className="result-value">{rt.paused_reason}</span>
        </div>
      ) : null}
      {checksFailed.length ? (
        <div className="result-line err">
          <span className="result-label">Checks failing</span>
          <span className="result-value">
            {checksFailed.length === 1 ? checksFailed[0] : <ul className="plain-list">{checksFailed.map((c, i) => <li key={i}>{c}</li>)}</ul>}
          </span>
        </div>
      ) : null}

      <div className="small muted goal-meta">
        {goal.nextRunAt && goal.status !== "complete" ? (
          <span>Next run {formatSchedulerDateTime(goal.nextRunAt, time)} ({formatRelative(goal.nextRunAt)})</span>
        ) : null}
        {rt.force_next ? <span>Next forced: {typeof rt.force_next === "string" ? rt.force_next : "yes"}</span> : null}
        {typeof rt.work_runs_since_review === "number" ? <span>{rt.work_runs_since_review} work run{rt.work_runs_since_review === 1 ? "" : "s"} since review</span> : null}
        {rt.no_movement_streak ? <span>no movement x{rt.no_movement_streak}</span> : null}
        {rt.circling_streak ? <span>circling x{rt.circling_streak}</span> : null}
        {rt.last_outcome ? <span>last outcome: {labelize(rt.last_outcome)}</span> : null}
      </div>

      {goal.proposedContract ? (
        <div className="proposal">
          <div className="row" style={{ gap: 8 }}>
            <b>Proposed contract</b>
            <span className="small muted">{goal.contract ? "AIOS suggests replacing the current contract." : "Approve it to start work."}</span>
          </div>
          <ContractView contract={goal.proposedContract} />
          {editing ? (
            <div className="col" style={{ gap: 8 }}>
              <span className="small muted">Edit the contract as JSON: outcome, done_when (file:/command:/url: checks), milestones [{"{"} title, proof {"}"}], not_now, ask_me_first.</span>
              <textarea className="prompt-input contract-editor" value={contractDraft} onChange={(e) => setContractDraft(e.target.value)} spellCheck={false} />
              <div className="row">
                <button className="primary" onClick={approveEdited} disabled={busy === "approve"}>{busy === "approve" ? "Approving..." : "Approve edited contract"}</button>
                <button className="ghost" onClick={() => setEditing(false)}>Cancel</button>
              </div>
            </div>
          ) : (
            <div className="row">
              <button className="primary" onClick={() => approve()} disabled={busy === "approve"}>{busy === "approve" ? "Approving..." : "Approve"}</button>
              <button onClick={() => { setContractDraft(JSON.stringify(goal.proposedContract, null, 2)); setEditing(true); }}>Edit and approve</button>
            </div>
          )}
        </div>
      ) : null}

      {notice ? <Banner kind={notice.kind} onDismiss={() => setNotice(null)}>{notice.text}</Banner> : null}

      <div className="row goal-actions">
        <IconButton onClick={() => runAction("work")} disabled={!canRun || !!busy} title={canRun ? "Start a work run now" : "Approve the proposed contract first"}>
          {busy === "run-work" ? "Starting..." : "Run work now"}
        </IconButton>
        <IconButton onClick={() => runAction("review")} disabled={!canRun || !!busy} title={canRun ? "Review progress now" : "Approve the proposed contract first"}>
          {busy === "run-review" ? "Starting..." : "Review now"}
        </IconButton>
        <IconButton onClick={() => runAction("intake")} disabled={!!busy || goal.status === "complete"} title="Ask AIOS to propose a new contract">
          {busy === "run-intake" ? "Starting..." : "Re-propose contract"}
        </IconButton>
        {goal.status === "active" ? (
          <IconButton onClick={() => setStatus("paused")} disabled={!!busy}>Pause</IconButton>
        ) : null}
        {statusIsPausedLike ? (
          <IconButton onClick={() => setStatus("active")} disabled={!!busy} title="Resume scheduled work">Resume</IconButton>
        ) : null}
        {goal.status === "complete" ? (
          <IconButton onClick={() => setStatus("active")} disabled={!!busy}>Reopen</IconButton>
        ) : (
          <IconButton danger onClick={() => setStatus("complete")} disabled={!!busy}>Stop</IconButton>
        )}
      </div>

      <details className="goal-details">
        <summary>Goal in your words</summary>
        {goal.text?.trim() ? <Markdown text={goal.text} /> : <div className="small muted">No description.</div>}
        <div className="small muted">File: <code>{goal.relPath}</code></div>
      </details>

      {contract ? (
        <details className="goal-details">
          <summary>Contract</summary>
          <ContractView contract={contract} milestonesDone={done} />
        </details>
      ) : null}

      {plan && asList(plan).length ? (
        <details className="goal-details">
          <summary>Plan</summary>
          {Array.isArray(plan)
            ? <ol className="plain-list">{plan.map((p, i) => <li key={i}>{p}</li>)}</ol>
            : <Markdown text={plan} />}
        </details>
      ) : null}

      {goal.recentRuns?.length ? (
        <details className="goal-details">
          <summary>Recent runs ({goal.recentRuns.length})</summary>
          <ul className="goal-runs">
            {goal.recentRuns.map((r) => (
              <li key={r.id}>
                <a onClick={() => navigate(`/runs/${r.id}`)} className="mono small">{r.kind || "run"}</a>
                <span className="small muted" title={formatDateTime(r.started_at)}>{formatRelative(r.started_at)}</span>
                <RunChips run={r} />
                {r.summary ? <span className="small goal-run-summary">{r.summary}</span> : null}
              </li>
            ))}
          </ul>
        </details>
      ) : null}

      {goal.status !== "complete" ? (
        <div className="goal-answer">
          <textarea
            className="composer-input"
            placeholder="Answer a question, add context, or redirect this goal. The next run reads it."
            value={answer}
            onChange={(e) => setAnswer(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); sendAnswer(); }
            }}
          />
          <div className="row">
            <span className="spacer" />
            <button onClick={sendAnswer} disabled={!answer.trim() || busy === "answer"}>{busy === "answer" ? "Sending..." : "Send to goal"}</button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

function ContractView({ contract, milestonesDone }: { contract: Contract; milestonesDone?: Set<string> }) {
  return (
    <div className="contract">
      <div className="contract-row">
        <span className="contract-label">Outcome</span>
        <div>{contract.outcome}</div>
      </div>
      {contract.done_when?.length ? (
        <div className="contract-row">
          <span className="contract-label">Done when</span>
          <ul className="plain-list">
            {contract.done_when.map((check, i) => <li key={i}><CheckLine check={check} /></li>)}
          </ul>
        </div>
      ) : null}
      {contract.milestones?.length ? (
        <div className="contract-row">
          <span className="contract-label">Milestones</span>
          <ol className="plain-list">
            {contract.milestones.map((m, i) => (
              <li key={i}>
                {milestonesDone?.has(m.title) ? <span className="ok-text">{"✓"} </span> : null}
                <b>{m.title}</b>
                {m.proof ? <span className="muted"> {"—"} proof: {m.proof}</span> : null}
              </li>
            ))}
          </ol>
        </div>
      ) : null}
      {contract.not_now?.length ? (
        <div className="contract-row">
          <span className="contract-label">Not now</span>
          <ul className="plain-list">{contract.not_now.map((x, i) => <li key={i}>{x}</li>)}</ul>
        </div>
      ) : null}
      {contract.ask_me_first?.length ? (
        <div className="contract-row">
          <span className="contract-label">Ask me first</span>
          <ul className="plain-list">{contract.ask_me_first.map((x, i) => <li key={i}>{x}</li>)}</ul>
        </div>
      ) : null}
    </div>
  );
}

function CheckLine({ check }: { check: string }) {
  const m = /^\s*(file|command|url)\s*:\s*(.*)$/i.exec(check);
  if (!m) return <span>{check}</span>;
  return (
    <span>
      <span className="badge">{m[1].toLowerCase()}</span> <code>{m[2]}</code>
    </span>
  );
}

function NewGoalDrawer({
  open,
  scopes,
  providers,
  onClose,
  onCreated,
}: {
  open: boolean;
  scopes: Scope[];
  providers: ReturnType<typeof useProviders>;
  onClose: () => void;
  onCreated: () => Promise<void>;
}) {
  const [department, setDepartment] = useState("");
  const [name, setName] = useState("");
  const [text, setText] = useState("");
  const [schedule, setSchedule] = useState("0 9 * * *");
  const [provider, setProvider] = useState<"" | ProviderId>("");
  const [reviewEvery, setReviewEvery] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setError(null);
    if (!department && scopes.length) setDepartment(scopes[0].name);
    if (!provider) setProvider(firstAuthorizedProvider(providers));
  }, [open, scopes.length, providers.loaded]);

  const reviewNum = reviewEvery.trim() ? Number(reviewEvery) : undefined;
  const reviewValid = reviewNum === undefined || (Number.isInteger(reviewNum) && reviewNum >= 1);
  const canSubmit = !!department && !!name.trim() && !!text.trim() && !!provider && providers.isAuthorized(provider) && reviewValid && !busy;

  const submit = async () => {
    if (!canSubmit) return;
    setBusy(true);
    setError(null);
    try {
      await api("/api/goals", {
        method: "POST",
        body: JSON.stringify({
          department,
          name: name.trim(),
          text: text.trim(),
          schedule: schedule.trim() || undefined,
          provider,
          reviewEvery: reviewNum,
        }),
      });
      setName("");
      setText("");
      setReviewEvery("");
      await onCreated();
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Drawer
      open={open}
      title="New goal"
      onClose={onClose}
      footer={(
        <>
          <button className="ghost" onClick={onClose}>Cancel</button>
          <button className="primary" onClick={submit} disabled={!canSubmit}>{busy ? "Creating..." : "Create goal"}</button>
        </>
      )}
    >
      <div className="small muted">
        Describe the outcome in your own words. AIOS starts the goal as a draft, runs an intake, and proposes a contract with checks that prove it is done. Nothing runs on schedule until you approve it.
      </div>
      <label className="col">
        <span className="small muted">Scope</span>
        <select value={department} onChange={(e) => setDepartment(e.target.value)}>
          {!scopes.length && <option value="">Loading scopes...</option>}
          {scopes.map((s) => <option key={s.name} value={s.name}>{s.label}</option>)}
        </select>
      </label>
      <label className="col">
        <span className="small muted">Name</span>
        <input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Launch the pricing page" />
      </label>
      <label className="col">
        <span className="small muted">What do you want to be true?</span>
        <textarea value={text} onChange={(e) => setText(e.target.value)} placeholder="The outcome, why it matters, and anything AIOS should not do." />
      </label>
      <ScheduleField value={schedule} onChange={setSchedule} label="Work schedule" />
      <label className="col">
        <span className="small muted">Provider</span>
        <ProviderSelect value={provider} onChange={setProvider} providers={providers} />
      </label>
      {providers.loaded && !providers.hasAuthorizedProvider ? (
        <div className="small muted">Connect Claude Code or Codex in Settings before creating goals.</div>
      ) : null}
      <label className="col">
        <span className="small muted">Review every N work runs (optional)</span>
        <input type="number" min={1} step={1} value={reviewEvery} onChange={(e) => setReviewEvery(e.target.value)} placeholder="Default cadence" />
        {!reviewValid ? <span className="small" style={{ color: "var(--danger)" }}>Use a whole number of 1 or more.</span> : null}
      </label>
      {error ? <Banner kind="err" onDismiss={() => setError(null)}>{error}</Banner> : null}
    </Drawer>
  );
}
