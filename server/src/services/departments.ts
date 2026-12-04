// Department + cron + goal parsers. Files are the source of truth.

import { readdir, readFile, stat, writeFile } from "fs/promises";
import { existsSync } from "fs";
import { join } from "path";
import matter from "gray-matter";

import { config } from "../config";
import {
  buildDepartmentContextMd,
  ensureAutomationWorkspace,
  gitRun,
  readAiosYaml,
  rootDisplayNameFromYaml,
} from "./repo";
import { instructionsPath } from "./layout";

export const ROOT_DEPARTMENT_NAME = "_root";
export const DEFAULT_GOAL_SCHEDULE = "0 9 * * *";

export interface CronTask {
  path: string;          // absolute file path
  relPath: string;       // repo-relative
  department: string;
  name: string;
  schedule: string;
  provider?: string;
  paused?: boolean;
  prompt: string;
  /** Per-task hard stop, from `timeout:` (e.g. "2h", "30m"). */
  timeoutMs?: number;
}

export type GoalStatus = "draft" | "active" | "paused" | "blocked" | "complete";

export interface Goal {
  path: string;
  relPath: string;
  department: string;
  name: string;
  status?: GoalStatus;
  schedule: string;
  provider?: string;
  prompt: string;
  state?: Record<string, unknown>;
  /** Work runs between review runs (default 3). */
  reviewEvery?: number;
  timeoutMs?: number;
  /** Approved contract as written in the file. */
  contract?: unknown;
  /** Contract proposed by an intake run, waiting for the owner. */
  proposedContract?: unknown;
}

const GOAL_STATUSES: GoalStatus[] = ["draft", "active", "paused", "blocked", "complete"];

/**
 * Older AIOS versions only ran goals whose status was exactly "active", and
 * agents wrote their own words ("completed", "on hold"). Keep those stopped.
 */
export function normalizeGoalStatus(value: unknown): GoalStatus {
  if (value === undefined || value === null || value === "") return "active";
  const word = String(value).trim().toLowerCase().replace(/[\s-]+/g, "_");
  if (GOAL_STATUSES.includes(word as GoalStatus)) return word as GoalStatus;
  if (["completed", "done", "finished", "achieved", "closed"].includes(word)) return "complete";
  return "paused";
}

/** "90m", "2h", "1d" or a number of hours. */
export function parseDuration(value: unknown): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return Math.round(value * 3_600_000);
  const match = String(value).trim().match(/^(\d+(?:\.\d+)?)\s*(m|min|h|d)?$/i);
  if (!match) return undefined;
  const amount = Number(match[1]);
  const unit = (match[2] || "h").toLowerCase();
  const ms = unit.startsWith("m") ? amount * 60_000 : unit === "d" ? amount * 86_400_000 : amount * 3_600_000;
  // setTimeout overflows past ~24.8 days; cap like the global limit (one week).
  return ms > 0 ? Math.round(Math.min(ms, 168 * 3_600_000)) : undefined;
}

export interface Department {
  name: string;
  displayName?: string;
  path: string;
  contextPath: string;
  isRoot?: boolean;
}

export class DepartmentCreateError extends Error {
  constructor(public code: "bad_request" | "conflict", message: string) {
    super(message);
  }
}

async function safeReaddir(p: string): Promise<string[]> {
  try { return await readdir(p); } catch { return []; }
}

export function normalizeDepartmentName(input: string): string {
  return input
    .trim()
    .toLowerCase()
    .replace(/['"]/g, "")
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[._-]+|[._-]+$/g, "");
}

export async function createDepartment(input: { name: string }): Promise<Department> {
  const name = normalizeDepartmentName(String(input.name || ""));
  if (!name) throw new DepartmentCreateError("bad_request", "department name required");
  if (!/^[a-z0-9][a-z0-9._-]{0,79}$/.test(name)) {
    throw new DepartmentCreateError("bad_request", "department name must use letters, numbers, dots, dashes, or underscores");
  }

  const y = await readAiosYaml();
  const departments = Array.isArray(y?.departments) ? y.departments : [];
  const ignored = Array.isArray(y?.ignored) ? y.ignored : [];
  if (ignored.includes(name)) throw new DepartmentCreateError("conflict", `${name} is listed as ignored in aios.yaml`);

  const deptPath = join(config.repoDir, name);
  if (departments.includes(name) && existsSync(deptPath)) {
    throw new DepartmentCreateError("conflict", "department already exists");
  }
  if (!departments.includes(name) && existsSync(deptPath)) {
    throw new DepartmentCreateError("conflict", `folder already exists: ${name}`);
  }

  await writeDepartmentToAiosYaml(name);
  await ensureAutomationWorkspace(deptPath);

  await writeFile(instructionsPath(deptPath), buildDepartmentContextMd(name), "utf-8");
  await writeFile(join(deptPath, "README.md"), `# ${name}\n\nDepartment managed by AIOS.\n`, "utf-8");

  return {
    name,
    path: deptPath,
    contextPath: instructionsPath(deptPath),
  };
}

export async function getRootDepartment(): Promise<Department> {
  const y = await readAiosYaml();
  return {
    name: ROOT_DEPARTMENT_NAME,
    displayName: rootDisplayNameFromYaml(y),
    path: config.repoDir,
    contextPath: instructionsPath(config.repoDir),
    isRoot: true,
  };
}

export async function updateRootDepartmentName(input: string): Promise<Department> {
  const displayName = String(input || "").trim();
  if (!displayName) throw new DepartmentCreateError("bad_request", "root name required");
  if (displayName.length > 60) throw new DepartmentCreateError("bad_request", "root name must be 60 characters or fewer");
  await writeRootNameToAiosYaml(displayName);
  return getRootDepartment();
}

export async function ensureRootDepartmentName(): Promise<string | null> {
  const y = await readAiosYaml();
  if (String(y?.rootName || y?.root_name || "").trim()) return null;
  await writeRootNameToAiosYaml("Root");
  return join(config.repoDir, "aios.yaml");
}

export async function listDepartments(): Promise<Department[]> {
  const y = await readAiosYaml();
  if (!y?.departments) return [];
  const out: Department[] = [];
  for (const name of y.departments) {
    const path = join(config.repoDir, name);
    if (!(await departmentHasRepoContent(name, path))) continue;
    const s = await stat(path).catch(() => null);
    if (!s?.isDirectory()) continue;
    out.push({
      name,
      path,
      contextPath: instructionsPath(path),
    });
  }
  return out;
}

export async function pruneMissingDepartmentsFromAiosYaml(): Promise<string[]> {
  const y = await readAiosYaml();
  const departments = Array.isArray(y?.departments) ? y.departments : [];
  if (!departments.length) return [];

  const keep: string[] = [];
  const removed: string[] = [];
  for (const name of departments) {
    const path = join(config.repoDir, name);
    if (await departmentHasRepoContent(name, path)) keep.push(name);
    else removed.push(name);
  }
  if (!removed.length) return [];

  const path = join(config.repoDir, "aios.yaml");
  const raw = await readFile(path, "utf-8");
  await writeFile(path, rewriteDepartmentsSection(raw, keep), "utf-8");
  return removed;
}

export async function listCronTasks(): Promise<CronTask[]> {
  const depts = [await getRootDepartment(), ...(await listDepartments())];
  const tasks: CronTask[] = [];
  for (const d of depts) {
    const cronDir = join(d.path, "cron");
    const files = await safeReaddir(cronDir);
    for (const f of files) {
      if (!f.endsWith(".md")) continue;
      const abs = join(cronDir, f);
      try {
        const raw = await readFile(abs, "utf-8");
        const parsed = matter(raw);
        const fm = parsed.data as any;
        const schedule = String(fm.schedule || fm.cron || "").trim();
        if (!schedule) continue;
        tasks.push({
          path: abs,
          relPath: d.isRoot ? `cron/${f}` : `${d.name}/cron/${f}`,
          department: d.name,
          name: f.replace(/\.md$/, ""),
          schedule,
          provider: fm.provider,
          paused: !!fm.paused,
          prompt: parsed.content.trim(),
          timeoutMs: parseDuration(fm.timeout),
        });
      } catch { /* skip */ }
    }
  }
  return tasks;
}

export async function listGoals(): Promise<Goal[]> {
  const depts = [await getRootDepartment(), ...(await listDepartments())];
  const goals: Goal[] = [];
  for (const d of depts) {
    const dir = join(d.path, "goals");
    const files = await safeReaddir(dir);
    for (const f of files) {
      if (!f.endsWith(".md")) continue;
      const abs = join(dir, f);
      try {
        const raw = await readFile(abs, "utf-8");
        const parsed = matter(raw);
        const fm = parsed.data as any;
        goals.push({
          path: abs,
          relPath: d.isRoot ? `goals/${f}` : `${d.name}/goals/${f}`,
          department: d.name,
          name: f.replace(/\.md$/, ""),
          status: normalizeGoalStatus(fm.status),
          schedule: String(fm.schedule || fm.cron || DEFAULT_GOAL_SCHEDULE).trim() || DEFAULT_GOAL_SCHEDULE,
          provider: fm.provider,
          prompt: parsed.content.trim(),
          state: fm.state && typeof fm.state === "object" ? fm.state : {},
          reviewEvery: Number.isInteger(fm.review_every) && fm.review_every > 0 ? fm.review_every : undefined,
          timeoutMs: parseDuration(fm.timeout),
          contract: fm.contract,
          proposedContract: fm.proposed_contract,
        });
      } catch {}
    }
  }
  return goals;
}

async function writeDepartmentToAiosYaml(name: string): Promise<void> {
  const path = join(config.repoDir, "aios.yaml");
  const raw = existsSync(path)
    ? await readFile(path, "utf-8")
    : "version: 1\ndepartments:\n";
  const y = await readAiosYaml();
  const departments = Array.isArray(y?.departments) ? y.departments : [];
  const nextDepartments = departments.includes(name) ? departments : [...departments, name];
  await writeFile(path, rewriteDepartmentsSection(raw, nextDepartments), "utf-8");
}

async function departmentHasRepoContent(name: string, path: string): Promise<boolean> {
  if (!existsSync(path)) return false;
  const s = await stat(path).catch(() => null);
  if (!s?.isDirectory()) return false;

  if (!existsSync(join(config.repoDir, ".git"))) return true;
  try {
    const status = await gitRun(["status", "--porcelain", "--", name]);
    if (status.stdout.trim()) return true;
    const tracked = await gitRun(["ls-files", "--", name]);
    return !!tracked.stdout.trim();
  } catch {
    return true;
  }
}

function rewriteDepartmentsSection(raw: string, departments: string[]): string {
  const lines = raw.replace(/\r\n/g, "\n").split("\n");
  if (lines.length && lines[lines.length - 1] === "") lines.pop();

  const section = [
    "departments:",
    ...departments.map((department) => `  - ${quoteYamlScalar(department)}`),
  ];
  const start = lines.findIndex((line) => /^departments:\s*/.test(line));
  if (start === -1) {
    return [...lines, ...(lines.length ? [""] : []), ...section, ""].join("\n");
  }

  let end = start + 1;
  while (end < lines.length) {
    const line = lines[end];
    if (line.trim() && /^[A-Za-z_][\w-]*:\s*/.test(line)) break;
    end += 1;
  }
  return [...lines.slice(0, start), ...section, ...lines.slice(end), ""].join("\n");
}

function quoteYamlScalar(value: string): string {
  if (/^[A-Za-z0-9._-]+$/.test(value)) return value;
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

async function writeRootNameToAiosYaml(displayName: string): Promise<void> {
  const path = join(config.repoDir, "aios.yaml");
  const raw = existsSync(path)
    ? await readFile(path, "utf-8")
    : "version: 1\ndepartments:\n";
  await writeFile(path, rewriteScalarKey(raw, "rootName", displayName), "utf-8");
}

function rewriteScalarKey(raw: string, key: string, value: string): string {
  const lines = raw.replace(/\r\n/g, "\n").split("\n");
  if (lines.length && lines[lines.length - 1] === "") lines.pop();
  const idx = lines.findIndex((line) => new RegExp(`^${key}:\\s*`).test(line));
  const next = `${key}: ${quoteYamlScalar(value)}`;
  if (idx >= 0) {
    lines[idx] = next;
    return [...lines, ""].join("\n");
  }
  return [next, ...lines, ""].join("\n");
}
