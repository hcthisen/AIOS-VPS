export type GoalStatus = "draft" | "active" | "paused" | "blocked" | "complete";

export interface Contract {
  outcome: string;
  done_when: string[];
  milestones: Array<{ title: string; proof: string }>;
  not_now: string[];
  ask_me_first: string[];
}

export interface GoalRuntime {
  work_runs_since_review?: number | null;
  no_movement_streak?: number | null;
  circling_streak?: number | null;
  last_outcome?: string | null;
  last_verdict?: string | null;
  last_verdict_at?: number | string | null;
  last_summary?: string | null;
  plan?: string | string[] | null;
  checks_failed?: string | string[] | null;
  paused_reason?: string | null;
  force_next?: string | boolean | null;
  sleeping?: boolean;
}

export interface GoalRecentRun {
  id: string;
  kind: string | null;
  status: string;
  outcome: string | null;
  verdict: string | null;
  movement: string | null;
  summary: string | null;
  started_at: number | string;
}

export interface GoalBoardEntry {
  path: string;
  relPath: string;
  department: string;
  name: string;
  status: GoalStatus | string;
  schedule: string | null;
  provider: string | null;
  text: string;
  contract: Contract | null;
  proposedContract: Contract | null;
  milestonesDone: string[];
  runtime: GoalRuntime;
  nextRunAt: number | null;
  inFlight: boolean;
  recentRuns: GoalRecentRun[];
}

export function goalNeedsAttention(goal: GoalBoardEntry): boolean {
  if (goal.status === "complete") return false;
  return !!goal.proposedContract || goal.status === "blocked" || goal.status === "paused";
}

export function goalStatusClass(status: string): string {
  if (status === "active") return "ok";
  if (status === "draft") return "info";
  if (status === "paused") return "warn";
  if (status === "blocked") return "err";
  return "";
}

export function asList(value: string | string[] | null | undefined): string[] {
  if (!value) return [];
  if (Array.isArray(value)) return value.map((v) => String(v)).filter((v) => v.trim());
  return [String(value)].filter((v) => v.trim());
}

// Coerces user-edited JSON into a contract, throwing a readable error when the
// shape is wrong so the owner can fix it before approving.
export function parseContract(raw: string): Contract {
  let parsed: any;
  try {
    parsed = JSON.parse(raw);
  } catch (e: any) {
    throw new Error(`Contract is not valid JSON: ${e.message}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Contract must be a JSON object.");
  const strings = (key: string): string[] => {
    const v = parsed[key];
    if (v == null) return [];
    if (!Array.isArray(v)) throw new Error(`"${key}" must be a list of strings.`);
    return v.map((x: any) => String(x).trim()).filter(Boolean);
  };
  const outcome = String(parsed.outcome || "").trim();
  if (!outcome) throw new Error('"outcome" is required.');
  const milestonesRaw = parsed.milestones == null ? [] : parsed.milestones;
  if (!Array.isArray(milestonesRaw)) throw new Error('"milestones" must be a list of { title, proof }.');
  const milestones = milestonesRaw.map((m: any) => {
    if (typeof m === "string") return { title: m.trim(), proof: "" };
    return { title: String(m?.title || "").trim(), proof: String(m?.proof || "").trim() };
  }).filter((m: { title: string }) => m.title);
  return {
    outcome,
    done_when: strings("done_when"),
    milestones,
    not_now: strings("not_now"),
    ask_me_first: strings("ask_me_first"),
  };
}
