import { mkdirSync, existsSync, readFileSync, writeFileSync } from "fs";
import { join } from "path";
import { getCurrentCompanyContext } from "./company-context";

export interface AiosConfig {
  port: number;
  host: string;
  dataDir: string;
  repoDir: string;
  logsDir: string;
  uiDir: string;
  agentHome: string;
  appUser: string;
  publicIp?: string;
  auth: {
    publicBaseUrl: string | null;
    baseUrlMode: "auto" | "explicit";
    domain: string | null;
  };
  scheduler: {
    timezoneOffsetMinutes: number;
    /** IANA zone such as Europe/Copenhagen; follows daylight saving. Overrides the offset when set. */
    timezone: string | null;
  };
  runs: {
    /** Hard stop for a single agent run. */
    timeoutHours: number;
  };
  systemUpdater: {
    repoUrl: string | null;
    branch: string;
    sourceDir: string;
  };
}

const defaultHome = process.env.AIOS_HOME || process.env.HOME || "/home/aios";
export const DEFAULT_SYSTEM_UPDATER_REPO_URL = "https://github.com/hcthisen/AIOS-VPS";
const defaultSystemSourceDir = process.env.AIOS_SYSTEM_SOURCE_DIR || "/var/lib/aios/system-src";

function loadOrInitConfig(path: string): AiosConfig {
  if (existsSync(path)) {
    try {
      const raw = readFileSync(path, "utf-8");
      const parsed = JSON.parse(raw);
      return normalize(parsed);
    } catch {
      // fall through and rewrite
    }
  }
  const seed = normalize({});
  mkdirSync(require("path").dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(seed, null, 2));
  return seed;
}

function normalize(input: Partial<AiosConfig>): AiosConfig {
  const dataDir = input.dataDir
    || process.env.AIOS_DATA_DIR
    || join(process.cwd(), "data");
  const logsDir = input.logsDir
    || process.env.AIOS_LOGS_DIR
    || join(dataDir, "..", "logs");
  let repoDir = input.repoDir
    || process.env.AIOS_REPO_DIR
    || join(defaultHome, "repo");
  const out = {
    port: normalizePort(input.port ?? process.env.PORT),
    host: input.host ?? (process.env.HOST || "0.0.0.0"),
    dataDir,
    repoDir,
    logsDir,
    uiDir: input.uiDir
      || process.env.AIOS_UI_DIR
      || join(__dirname, "..", "..", "ui", "dist"),
    agentHome: input.agentHome
      || process.env.AIOS_HOME
      || process.env.HOME
      || defaultHome,
    appUser: input.appUser || process.env.AIOS_USER || "aios",
    auth: {
      publicBaseUrl: input.auth?.publicBaseUrl ?? null,
      baseUrlMode: input.auth?.baseUrlMode ?? "auto",
      domain: input.auth?.domain ?? null,
    },
    scheduler: {
      timezoneOffsetMinutes: normalizeTimezoneOffsetMinutes(
        input.scheduler?.timezoneOffsetMinutes
          ?? process.env.AIOS_TIMEZONE_OFFSET_MINUTES,
      ),
      timezone: normalizeTimezoneName(input.scheduler?.timezone ?? process.env.AIOS_TIMEZONE),
    },
    runs: {
      timeoutHours: normalizeTimeoutHours(input.runs?.timeoutHours ?? process.env.AIOS_RUN_TIMEOUT_HOURS),
    },
    systemUpdater: {
      repoUrl: input.systemUpdater?.repoUrl ?? DEFAULT_SYSTEM_UPDATER_REPO_URL,
      branch: input.systemUpdater?.branch?.trim() || "main",
      sourceDir: input.systemUpdater?.sourceDir?.trim() || defaultSystemSourceDir,
    },
  };
  Object.defineProperty(out, "repoDir", {
    enumerable: true,
    configurable: true,
    get() {
      return getCurrentCompanyContext()?.repoDir || repoDir;
    },
    set(next: string) {
      repoDir = next;
    },
  });
  return out;
}

export function normalizeTimezoneName(value: unknown): string | null {
  const name = typeof value === "string" ? value.trim() : "";
  if (!name) return null;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: name });
    return name;
  } catch {
    return null;
  }
}

export function normalizeTimeoutHours(value: unknown): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 24;
  return Math.min(Math.max(n, 0.25), 168);
}

function normalizePort(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 && n < 65536 ? n : 3100;
}

function normalizeTimezoneOffsetMinutes(value: unknown): number {
  const n = Number(value);
  const fallback = -new Date().getTimezoneOffset();
  if (!Number.isFinite(n)) return fallback;
  const rounded = Math.round(n / 60) * 60;
  return Math.max(-12 * 60, Math.min(14 * 60, rounded));
}

const configPath = process.env.AIOS_CONFIG
  || join(process.env.AIOS_DATA_DIR || join(process.cwd(), "data"), "config.json");

export const config = loadOrInitConfig(configPath);

export function saveConfig(next: AiosConfig) {
  mkdirSync(require("path").dirname(configPath), { recursive: true });
  writeFileSync(configPath, JSON.stringify(next, null, 2));
  Object.assign(config, next);
}

export function getConfigPath() {
  return configPath;
}

// Ensure data + logs dirs exist on boot.
for (const dir of [config.dataDir, config.logsDir]) {
  try { mkdirSync(dir, { recursive: true }); } catch {}
}
