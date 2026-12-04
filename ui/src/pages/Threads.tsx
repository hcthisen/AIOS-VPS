import React, { useEffect, useRef, useState } from "react";
import { api, apiStream } from "../api";
import { Banner } from "../components/Banner";
import { EventTimeline, countTools } from "../components/EventTimeline";
import { Markdown } from "../components/Markdown";
import { ProviderSelect } from "../components/ProviderSelect";
import { ResultLines } from "../components/ResultLines";
import { RunChips } from "../components/RunChips";
import { ProviderId, useProviders } from "../lib/providers";
import {
  Run,
  RunEvent,
  formatDateTime,
  formatRelative,
  isActiveStatus,
  scopeLabel,
  upsertRun,
} from "../lib/runs";

interface Scope {
  name: string;
  label: string;
}

interface ManualRunResult {
  run: Run | null;
  accepted: boolean;
  queued?: boolean;
  reason?: string;
}

const THREAD_LIMIT = 30;

export function ThreadsPage({ scope: routeScope, navigate }: { scope: string | null; navigate: (t: string) => void }) {
  const [scopes, setScopes] = useState<Scope[]>([]);
  const [scopesError, setScopesError] = useState<string | null>(null);
  const [runs, setRuns] = useState<Run[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [live, setLive] = useState<Record<string, RunEvent[]>>({});
  const [, setTick] = useState(0);
  const runsRef = useRef<Run[]>([]);
  const endRef = useRef<HTMLDivElement>(null);
  const scrollPending = useRef(false);
  runsRef.current = runs;

  const scope = routeScope || scopes[0]?.name || "";

  useEffect(() => {
    api("/api/departments")
      .then((r: any) => setScopes([
        { name: r.root?.name || "_root", label: r.root?.displayName || "Root" },
        ...(r.departments || []).map((d: any) => ({ name: d.name, label: d.name })),
      ]))
      .catch((e) => setScopesError(e.message));
  }, []);

  // Relative timestamps refresh once a minute.
  useEffect(() => {
    const t = window.setInterval(() => setTick((n) => n + 1), 60_000);
    return () => window.clearInterval(t);
  }, []);

  useEffect(() => {
    if (!scope) return;
    let canceled = false;
    const load = async () => {
      const r = await api<{ runs: Run[] }>(`/api/runs?department=${encodeURIComponent(scope)}&limit=${THREAD_LIMIT}`);
      return (r.runs || []).slice().reverse();
    };
    setRuns([]);
    setLive({});
    setError(null);
    setLoading(true);
    load()
      .then((rows) => {
        if (canceled) return;
        scrollPending.current = true;
        setRuns(rows);
      })
      .catch((e) => { if (!canceled) setError(e.message); })
      .finally(() => { if (!canceled) setLoading(false); });
    // Safety net in case the event stream drops.
    const poll = window.setInterval(() => {
      load().then((rows) => { if (!canceled) setRuns(rows); }).catch(() => {});
    }, 30_000);
    return () => {
      canceled = true;
      window.clearInterval(poll);
    };
  }, [scope]);

  useEffect(() => {
    if (!scope) return;
    const refreshRun = async (id: string) => {
      try {
        const r = await api<{ run: Run }>(`/api/runs/${encodeURIComponent(id)}`);
        if (r.run) setRuns((rows) => upsertRun(rows, r.run));
      } catch {}
    };
    const known = (id: unknown) => typeof id === "string" && runsRef.current.some((r) => r.id === id);
    const es = apiStream("/api/events", {
      onEvent: (event, data) => {
        if (event === "run.created") {
          const row = data as Run;
          if (row?.id && row.department === scope) {
            scrollPending.current = true;
            setRuns((rows) => upsertRun(rows, row));
          }
        } else if (event === "run.updated") {
          if (known(data?.id)) {
            setRuns((rows) => rows.map((r) => (r.id === data.id ? { ...r, ...(data.patch || {}) } : r)));
          }
        } else if (event === "run.finished") {
          if (known(data?.runId)) refreshRun(data.runId);
        } else if (event === "run.event") {
          const id = data?.runId;
          if (known(id) && data.event) {
            const next: RunEvent = { ...data.event, at: data.event.at ?? Date.now() };
            setLive((map) => ({ ...map, [id]: [...(map[id] || []), next] }));
          }
        }
      },
    });
    return () => es.close();
  }, [scope]);

  useEffect(() => {
    if (!scrollPending.current || !runs.length) return;
    scrollPending.current = false;
    endRef.current?.scrollIntoView({ block: "end" });
  }, [runs]);

  const selectScope = (name: string) => navigate(`/threads/${encodeURIComponent(name)}`);
  const currentLabel = scopes.find((s) => s.name === scope)?.label || scopeLabel(scope);

  const onSent = (result: ManualRunResult) => {
    if (result.run && result.run.department === scope) {
      scrollPending.current = true;
      setRuns((rows) => upsertRun(rows, result.run!));
    }
  };

  return (
    <div className="threads-layout">
      <aside className="thread-scopes" aria-label="Scopes">
        <div className="small muted thread-scopes-title">Scopes</div>
        {scopes.map((s) => (
          <a key={s.name} className={s.name === scope ? "active" : ""} onClick={() => selectScope(s.name)}>
            {s.label}
          </a>
        ))}
        {scopesError ? <div className="small" style={{ color: "var(--danger)" }}>{scopesError}</div> : null}
      </aside>

      <section className="thread-main">
        <div className="thread-header">
          <div>
            <h2>{currentLabel || "Threads"}</h2>
            <div className="small muted">
              Conversation built from the last {THREAD_LIMIT} runs in this scope. Every message starts a fresh agent in this folder.
            </div>
          </div>
          <select
            className="thread-scope-select"
            value={scope}
            onChange={(e) => selectScope(e.target.value)}
            aria-label="Scope"
          >
            {!scopes.length && <option value="">Loading scopes...</option>}
            {scopes.map((s) => <option key={s.name} value={s.name}>{s.label}</option>)}
          </select>
        </div>

        {error ? <Banner kind="err" onDismiss={() => setError(null)}>{error}</Banner> : null}

        <div className="thread-messages">
          {loading && !runs.length ? <div className="muted small">Loading conversation...</div> : null}
          {!loading && !runs.length && !error && scope ? (
            <div className="thread-empty">
              <b>No runs in {currentLabel} yet.</b>
              <div className="small muted">Send a message below. The agent starts in this folder and follows its AGENTS.md.</div>
            </div>
          ) : null}
          {runs.map((run) => (
            <ThreadMessage key={run.id} run={run} liveEvents={live[run.id] || []} navigate={navigate} />
          ))}
          <div ref={endRef} />
        </div>

        {scope ? <Composer key={scope} scope={scope} scopeLabel={currentLabel} onSent={onSent} /> : null}
      </section>
    </div>
  );
}

function ThreadMessage({ run, liveEvents, navigate }: { run: Run; liveEvents: RunEvent[]; navigate: (t: string) => void }) {
  const active = isActiveStatus(run.status);
  const prompt = (run.prompt || "").trim();
  const longPrompt = prompt.split("\n").length > 6 || prompt.length > 600;
  const [promptOpen, setPromptOpen] = useState(false);
  const [toolsOpen, setToolsOpen] = useState(false);
  const [loaded, setLoaded] = useState<RunEvent[] | null>(null);
  const [liveOffset, setLiveOffset] = useState(0);
  const [loadError, setLoadError] = useState<string | null>(null);

  useEffect(() => {
    if (!toolsOpen || loaded) return;
    let canceled = false;
    const offset = liveEvents.length;
    api<{ events: RunEvent[] }>(`/api/runs/${encodeURIComponent(run.id)}/events`)
      .then((r) => {
        if (canceled) return;
        setLoaded(r.events || []);
        setLiveOffset(offset);
      })
      .catch((e) => { if (!canceled) setLoadError(e.message); });
    return () => { canceled = true; };
  }, [toolsOpen, loaded, run.id]);

  const events = loaded ? [...loaded, ...liveEvents.slice(liveOffset)] : liveEvents;
  const activity = events.filter((e) => e.type === "tool" || e.type === "text" || e.type === "error");
  const toolCount = countTools(events);
  const lastText = [...liveEvents].reverse().find((e) => e.type === "text" && e.text?.trim());
  const lastTool = [...liveEvents].reverse().find((e) => e.type === "tool");

  return (
    <article className={`thread-msg ${active ? "is-active" : ""}`}>
      <div className="thread-msg-head">
        <span className="thread-trigger">{run.trigger || "run"}</span>
        <span className="muted" title={formatDateTime(run.started_at)}>{formatRelative(run.started_at)}</span>
        {run.provider ? <span className="muted">{run.provider}</span> : null}
        <RunChips run={run} showKind={!!run.kind && run.kind !== "chat"} />
        <span className="spacer" />
        <a className="small" onClick={() => navigate(`/runs/${run.id}`)}>Details</a>
      </div>

      {prompt ? (
        <div className="thread-prompt-wrap">
          <div className={`thread-prompt ${longPrompt && !promptOpen ? "collapsed" : ""}`}>{prompt}</div>
          {longPrompt ? (
            <button type="button" className="link-btn" onClick={() => setPromptOpen(!promptOpen)}>
              {promptOpen ? "Show less" : "Show full prompt"}
            </button>
          ) : null}
        </div>
      ) : null}

      <div className="thread-reply">
        <button type="button" className="link-btn" onClick={() => setToolsOpen(!toolsOpen)} aria-expanded={toolsOpen}>
          {toolsOpen ? "▾" : "▸"} Activity
          {loaded || liveEvents.length ? ` (${toolCount} tool call${toolCount === 1 ? "" : "s"})` : ""}
        </button>
        {toolsOpen ? (
          <div className="thread-activity">
            {loadError ? <div className="small" style={{ color: "var(--danger)" }}>{loadError}</div> : null}
            {!loaded && !loadError ? <div className="muted small">Loading activity...</div> : null}
            {loaded ? <EventTimeline events={activity} emptyText="No tool activity recorded for this run." /> : null}
          </div>
        ) : null}

        {active && !run.final_message ? (
          <div className="thread-working">
            <div className="small muted">
              <span className="pulse-dot" /> {run.status === "queued" ? "Queued, waiting for the scope to free up" : "Working"}
              {lastTool?.name ? ` · ${lastTool.name}` : ""}
            </div>
            {lastText?.text ? <Markdown className="md-live" text={lastText.text} /> : null}
          </div>
        ) : null}

        {run.final_message ? <Markdown text={run.final_message} /> : null}

        {!active && !run.final_message && !run.summary && !run.error ? (
          <div className="small muted">No final answer recorded. Open the details for the raw log.</div>
        ) : null}

        <ResultLines run={run} />
      </div>
    </article>
  );
}

function Composer({ scope, scopeLabel: label, onSent }: { scope: string; scopeLabel: string; onSent: (r: ManualRunResult) => void }) {
  const providers = useProviders();
  const [provider, setProvider] = useState<"" | ProviderId>("");
  const [prompt, setPrompt] = useState("");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<{ kind: "ok" | "warn" | "err"; text: string } | null>(null);

  const providerOk = providers.isAuthorized(provider);
  const canSend = !!prompt.trim() && !busy && providers.hasAuthorizedProvider && providerOk;

  const send = async () => {
    if (!canSend) return;
    setBusy(true);
    setNotice(null);
    try {
      const r = await api<ManualRunResult>("/api/manual-run", {
        method: "POST",
        body: JSON.stringify({ department: scope, prompt: prompt.trim(), provider: provider || undefined }),
      });
      onSent(r);
      if (r.accepted) {
        setPrompt("");
        setNotice(null);
      } else if (r.queued) {
        setPrompt("");
        setNotice({ kind: "warn", text: `Queued: ${r.reason || "this scope is busy"}. It starts when the current run finishes.` });
      } else {
        setNotice({ kind: "err", text: `Not started: ${r.reason || "the run was rejected"}.` });
      }
    } catch (e: any) {
      setNotice({ kind: "err", text: e.message });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="thread-composer">
      {notice ? <Banner kind={notice.kind} onDismiss={() => setNotice(null)}>{notice.text}</Banner> : null}
      {providers.loaded && !providers.hasAuthorizedProvider ? (
        <div className="small muted">Connect Claude Code or Codex in Settings before running agents.</div>
      ) : null}
      <textarea
        className="composer-input"
        placeholder={`Message ${label}... (Ctrl/Cmd+Enter to send)`}
        value={prompt}
        onChange={(e) => setPrompt(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
            e.preventDefault();
            send();
          }
        }}
      />
      <div className="row composer-actions">
        <ProviderSelect className="composer-provider" value={provider} onChange={setProvider} providers={providers} allowDefault />
        <span className="spacer" />
        <button className="primary" onClick={send} disabled={!canSend}>{busy ? "Sending..." : "Send"}</button>
      </div>
    </div>
  );
}
