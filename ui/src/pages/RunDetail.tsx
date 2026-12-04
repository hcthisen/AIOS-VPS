import React, { useEffect, useMemo, useRef, useState } from "react";
import { api, apiStream } from "../api";
import { EventTimeline } from "../components/EventTimeline";
import { Markdown } from "../components/Markdown";
import { ResultLines } from "../components/ResultLines";
import { RunChips } from "../components/RunChips";
import { Section } from "../components/Section";
import {
  Run,
  RunEvent,
  formatDateTime,
  formatDuration,
  formatTokens,
  formatUsd,
  isActiveStatus,
  labelize,
  scopeLabel,
} from "../lib/runs";
import type { StoragePublic } from "./files/types";

export function RunDetail({ id, navigate }: { id: string; navigate: (t: string) => void }) {
  const [run, setRun] = useState<Run | null>(null);
  const [text, setText] = useState("");
  const [storage, setStorage] = useState<StoragePublic | null>(null);
  const [events, setEvents] = useState<RunEvent[] | null>(null);
  const [logOpen, setLogOpen] = useState(false);
  const logTouched = useRef(false);
  const ref = useRef<HTMLPreElement>(null);

  const refresh = async () => {
    const r = await api<{ run: Run }>(`/api/runs/${id}`); setRun(r.run);
  };

  useEffect(() => {
    setEvents(null);
    logTouched.current = false;
    setLogOpen(false);
    refresh();
    api<string>(`/api/runs/${id}/log`).then(setText).catch(() => {});
    api<{ events: RunEvent[] }>(`/api/runs/${id}/events`)
      .then((r) => setEvents((live) => [...(r.events || []), ...(live || [])]))
      .catch(() => setEvents((live) => live || []));
    const es = apiStream(`/api/runs/${id}/stream`, {
      onEvent: (event, data) => {
        if (event === "output") setText((t) => t + (data.chunk || ""));
        if (event === "event" && data) {
          const next: RunEvent = { ...data, at: data.at ?? Date.now() };
          setEvents((list) => [...(list || []), next]);
        }
        if (event === "update" && data && typeof data === "object") {
          setRun((current) => (current ? { ...current, ...data } : current));
        }
        if (event === "finished" || event === "update") refresh();
      },
    });
    return () => es.close();
  }, [id]);

  // Legacy runs have no structured events: open the raw log for them.
  useEffect(() => {
    if (logTouched.current || events == null || !run) return;
    if (!events.length && !run.final_message) setLogOpen(true);
  }, [events, run?.final_message]);

  useEffect(() => {
    if (!run?.department) return;
    api<StoragePublic>(`/api/departments/${encodeURIComponent(run.department)}/storage/config`)
      .then(setStorage)
      .catch(() => setStorage(null));
  }, [run?.department]);

  useEffect(() => { if (ref.current) ref.current.scrollTop = ref.current.scrollHeight; }, [text, logOpen]);

  const kill = async () => { await api(`/api/runs/${id}/kill`, { method: "POST" }); refresh(); };

  const rendered = useMemo(
    () => renderLog(text, run?.department, storage, navigate),
    [text, run?.department, storage],
  );

  const active = isActiveStatus(run?.status);

  return (
    <div className="col">
      <a onClick={() => navigate("/runs")} className="small">{"←"} Runs</a>
      <div className="page-header">
        <div>
          <h2>Run <span className="mono">{id}</span></h2>
          {run && (
            <div className="small muted row" style={{ gap: 6 }}>
              <span>{scopeLabel(run.department)} {"·"} {run.trigger} {"·"} {run.provider || "—"}</span>
              <RunChips run={run} showKind />
              {run.commit_sha && <span>commit <code>{run.commit_sha.slice(0, 7)}</code></span>}
            </div>
          )}
        </div>
        <div className="page-header-actions">
          {run?.department ? (
            <button onClick={() => navigate(`/threads/${encodeURIComponent(run.department)}`)}>Open thread</button>
          ) : null}
          {run?.status === "running" && <button className="danger" onClick={kill}>Kill</button>}
        </div>
      </div>

      {run ? <ResultPanel run={run} navigate={navigate} /> : null}

      {run?.final_message ? (
        <Section title="Final answer">
          <Markdown text={run.final_message} />
        </Section>
      ) : null}

      <Section
        title="Events"
        description={active ? "Live: tool calls and agent messages appear as the run works." : "Tool calls, agent messages, usage and errors recorded for this run."}
      >
        {events == null
          ? <div className="muted small">Loading events...</div>
          : <EventTimeline events={events} emptyText={active ? "Waiting for the first event..." : "No structured events were recorded for this run. See the raw log below."} />}
      </Section>

      <details
        className="section raw-log"
        open={logOpen}
        onToggle={(e) => {
          const next = (e.currentTarget as HTMLDetailsElement).open;
          if (next !== logOpen) {
            logTouched.current = true;
            setLogOpen(next);
          }
        }}
      >
        <summary><b>Raw log</b></summary>
        <pre ref={ref} className="log">{rendered}</pre>
      </details>
    </div>
  );
}

function ResultPanel({ run, navigate }: { run: Run; navigate: (t: string) => void }) {
  const fields: Array<[string, React.ReactNode]> = [];
  if (run.kind) fields.push(["Kind", run.kind]);
  if (run.outcome) fields.push(["Outcome", labelize(run.outcome)]);
  if (run.verdict) fields.push(["Verdict", labelize(run.verdict)]);
  if (run.movement) fields.push(["Movement", labelize(run.movement)]);
  fields.push(["Started", formatDateTime(run.started_at) || "—"]);
  if (run.ended_at) fields.push(["Duration", formatDuration(run.started_at, run.ended_at) || "—"]);
  if (run.exit_code != null) fields.push(["Exit code", String(run.exit_code)]);
  if (run.tokens_in != null || run.tokens_out != null) {
    fields.push(["Tokens", `${formatTokens(run.tokens_in)} in · ${formatTokens(run.tokens_out)} out`]);
  }
  if (run.cost_usd != null) fields.push(["Cost", formatUsd(run.cost_usd)]);
  if (run.session_id) fields.push(["Session", <code key="s" className="break-all">{run.session_id}</code>]);
  if (run.goal_path) {
    fields.push(["Goal", <a key="g" className="break-all" onClick={() => navigate(`/goals?goal=${encodeURIComponent(run.goal_path!)}`)}>{goalLabel(run.goal_path)}</a>]);
  }
  return (
    <Section title="Result">
      <ResultLines run={run} />
      <div className="result-grid">
        {fields.map(([label, value]) => (
          <div key={label} className="small">
            <span className="muted">{label}</span><br />
            <b>{value}</b>
          </div>
        ))}
      </div>
    </Section>
  );
}

function goalLabel(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  const idx = parts.lastIndexOf("goals");
  return idx > 0 ? parts.slice(Math.max(0, idx - 1)).join("/") : parts.slice(-2).join("/");
}

const FILE_REF_RE = /(https?:\/\/[^\s<>()"']+|s3:\/\/[^\s<>()"']+)/g;
const FILES_HEADING_RE = /^(\s*)(Files produced:)\s*$/im;

function renderLog(
  text: string,
  department: string | undefined,
  storage: StoragePublic | null,
  navigate: (t: string) => void,
): React.ReactNode {
  if (!text) return "(no output yet)";
  const match = FILES_HEADING_RE.exec(text);
  if (!match) return text;
  const headIdx = match.index;
  const before = text.slice(0, headIdx);
  const rest = text.slice(headIdx);
  const lines = rest.split("\n");
  return (
    <>
      {before}
      {lines.map((line, i) => (
        <React.Fragment key={i}>
          {renderLine(line, department, storage, navigate)}
          {i < lines.length - 1 ? "\n" : ""}
        </React.Fragment>
      ))}
    </>
  );
}

function renderLine(
  line: string,
  department: string | undefined,
  storage: StoragePublic | null,
  navigate: (t: string) => void,
): React.ReactNode {
  FILE_REF_RE.lastIndex = 0;
  const segments: React.ReactNode[] = [];
  let lastIdx = 0;
  let m: RegExpExecArray | null;
  while ((m = FILE_REF_RE.exec(line))) {
    if (m.index > lastIdx) segments.push(line.slice(lastIdx, m.index));
    const ref = m[0];
    segments.push(<FileLink key={m.index} refText={ref} department={department} storage={storage} navigate={navigate} />);
    lastIdx = m.index + ref.length;
  }
  if (lastIdx < line.length) segments.push(line.slice(lastIdx));
  if (!segments.length) return line;
  return <>{segments}</>;
}

function FileLink({
  refText,
  department,
  storage,
  navigate,
}: {
  refText: string;
  department: string | undefined;
  storage: StoragePublic | null;
  navigate: (t: string) => void;
}) {
  const ref = toFilesHref(refText, department, storage);
  if (!ref) {
    if (/^https?:\/\//i.test(refText)) {
      return <a href={refText} target="_blank" rel="noreferrer" className="log-files-link">{refText}</a>;
    }
    return <span>{refText}</span>;
  }
  return (
    <span
      className="log-files-link"
      onClick={(e) => {
        e.preventDefault();
        navigate(ref);
      }}
    >
      {refText}
    </span>
  );
}

function toFilesHref(refText: string, department: string | undefined, storage: StoragePublic | null): string | null {
  if (refText.startsWith("s3://")) return toFilesHrefFromS3(refText, department, storage);
  return toFilesHrefFromPublicUrl(refText, department, storage);
}

function toFilesHrefFromPublicUrl(url: string, department: string | undefined, storage: StoragePublic | null): string | null {
  if (!department || !storage?.configured) return null;
  const base = storage.publicBaseUrl?.replace(/\/+$/, "");
  if (!base) return null;
  let baseUrl: URL;
  let targetUrl: URL;
  try {
    baseUrl = new URL(base);
    targetUrl = new URL(url);
  } catch {
    return null;
  }
  if (baseUrl.origin !== targetUrl.origin) return null;
  const basePath = baseUrl.pathname.replace(/\/+$/, "");
  const path = targetUrl.pathname;
  if (!path.startsWith(`${basePath}/`) && path !== `${basePath}`) return null;
  const keyTail = decodeObjectPath(path.slice(basePath ? basePath.length + 1 : 1));
  if (!keyTail) return null;
  return buildFilesHref(department, storage, "public", storage.publicPrefix + keyTail);
}

function toFilesHrefFromS3(refText: string, department: string | undefined, storage: StoragePublic | null): string | null {
  if (!department || !storage?.configured) return null;
  const match = refText.match(/^s3:\/\/([^/]+)\/(.+)$/);
  if (!match) return null;
  const [, bucket, rawKey] = match;
  if (bucket !== storage.bucket) return null;
  const key = decodeObjectPath(rawKey);
  if (key.startsWith(storage.publicPrefix)) return buildFilesHref(department, storage, "public", key);
  if (key.startsWith(storage.privatePrefix)) return buildFilesHref(department, storage, "private", key);
  return null;
}

function buildFilesHref(
  department: string,
  storage: StoragePublic,
  visibility: "public" | "private",
  key: string,
): string | null {
  const root = visibility === "public" ? storage.publicPrefix : storage.privatePrefix;
  if (!key.startsWith(root)) return null;
  const keyTail = key.slice(root.length);
  const slash = keyTail.lastIndexOf("/");
  const prefix = slash >= 0 ? keyTail.slice(0, slash + 1) : "";
  const basename = slash >= 0 ? keyTail.slice(slash + 1) : keyTail;
  const params = new URLSearchParams({ tab: "files", visibility });
  if (prefix) params.set("prefix", prefix);
  if (basename) params.set("highlight", basename);
  return `/departments/${encodeURIComponent(department)}?${params.toString()}`;
}

function decodeObjectPath(path: string): string {
  try {
    return path.split("/").map((part) => decodeURIComponent(part)).join("/");
  } catch {
    return path;
  }
}
