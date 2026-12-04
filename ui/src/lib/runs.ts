// Shared run types and display helpers used by Threads, Goals, Inbox and Run detail.

export type RunStatus = "queued" | "running" | "succeeded" | "failed" | "killed" | "canceled";
export type RunKind = "task" | "work" | "review" | "intake" | "chat";
export type RunOutcome = "progress" | "nothing_to_do" | "blocked" | "done_claimed";
export type RunVerdict = "on_track" | "drifting" | "circling" | "blocked" | "done";
export type RunMovement = "none" | "state" | "output" | "unknown";

export interface Run {
  id: string;
  department: string;
  trigger: string;
  provider: string | null;
  prompt: string | null;
  status: RunStatus | string;
  started_at: number | string;
  ended_at: number | string | null;
  exit_code: number | null;
  error: string | null;
  log_path?: string | null;
  commit_sha: string | null;
  kind?: RunKind | string | null;
  outcome?: RunOutcome | string | null;
  summary?: string | null;
  question?: string | null;
  waiting_on?: string | null;
  verdict?: RunVerdict | string | null;
  movement?: RunMovement | string | null;
  session_id?: string | null;
  final_message?: string | null;
  tokens_in?: number | null;
  tokens_out?: number | null;
  cost_usd?: number | null;
  goal_path?: string | null;
}

export interface RunEvent {
  at?: number;
  type: "session" | "text" | "tool" | "usage" | "error" | string;
  sessionId?: string;
  text?: string;
  name?: string;
  detail?: string;
  tokensIn?: number;
  tokensOut?: number;
  costUsd?: number;
  message?: string;
}

export function isActiveStatus(status: string | null | undefined): boolean {
  return status === "running" || status === "queued";
}

export function statusClass(status: string | null | undefined): string {
  if (status === "succeeded") return "ok";
  if (status === "running" || status === "queued") return "info";
  if (status === "canceled") return "warn";
  if (!status) return "";
  return "err";
}

export function outcomeClass(outcome: string | null | undefined): string {
  if (outcome === "progress" || outcome === "done_claimed") return "ok";
  if (outcome === "blocked") return "err";
  return "";
}

export function verdictClass(verdict: string | null | undefined): string {
  if (verdict === "on_track" || verdict === "done") return "ok";
  if (verdict === "drifting" || verdict === "circling") return "warn";
  if (verdict === "blocked") return "err";
  return "";
}

export function movementClass(movement: string | null | undefined): string {
  if (movement === "state" || movement === "output") return "ok";
  if (movement === "none") return "warn";
  return "";
}

export function labelize(value: string | null | undefined): string {
  return value ? value.replace(/_/g, " ") : "";
}

export function scopeLabel(name: string | null | undefined): string {
  if (!name) return "";
  return name === "_root" ? "Root" : name;
}

export function toEpoch(value: number | string | null | undefined): number | null {
  if (value == null || value === "") return null;
  const n = typeof value === "number" ? value : new Date(value).getTime();
  return Number.isFinite(n) ? n : null;
}

export function formatRelative(value: number | string | null | undefined, now = Date.now()): string {
  const at = toEpoch(value);
  if (at == null) return "";
  const diff = now - at;
  const abs = Math.abs(diff);
  const future = diff < 0;
  const wrap = (s: string) => (future ? `in ${s}` : `${s} ago`);
  if (abs < 45_000) return future ? "in a moment" : "just now";
  if (abs < 3_600_000) return wrap(`${Math.round(abs / 60_000)}m`);
  if (abs < 86_400_000) return wrap(`${Math.round(abs / 3_600_000)}h`);
  if (abs < 7 * 86_400_000) return wrap(`${Math.round(abs / 86_400_000)}d`);
  return new Date(at).toLocaleDateString();
}

export function formatDateTime(value: number | string | null | undefined): string {
  const at = toEpoch(value);
  return at == null ? "" : new Date(at).toLocaleString();
}

export function formatClockTime(value: number | string | null | undefined): string {
  const at = toEpoch(value);
  return at == null ? "" : new Date(at).toLocaleTimeString();
}

export function formatTokens(value: number | null | undefined): string {
  if (typeof value !== "number") return "-";
  return value.toLocaleString();
}

export function formatUsd(value: number | null | undefined): string {
  return typeof value === "number" ? `$${value.toFixed(4)}` : "-";
}

export function formatDuration(start: number | string | null | undefined, end: number | string | null | undefined): string {
  const a = toEpoch(start);
  const b = toEpoch(end);
  if (a == null || b == null || b < a) return "";
  const secs = Math.round((b - a) / 1000);
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  if (mins < 60) return `${mins}m ${secs % 60}s`;
  return `${Math.floor(mins / 60)}h ${mins % 60}m`;
}

export function upsertRun(runs: Run[], next: Run): Run[] {
  const idx = runs.findIndex((r) => r.id === next.id);
  if (idx >= 0) {
    const copy = runs.slice();
    copy[idx] = { ...runs[idx], ...next };
    return copy;
  }
  const out = [...runs, next];
  out.sort((a, b) => (toEpoch(a.started_at) || 0) - (toEpoch(b.started_at) || 0));
  return out;
}
