import { config } from "../config";

const MIN_OFFSET_MINUTES = -12 * 60;
const MAX_OFFSET_MINUTES = 14 * 60;

export function normalizeTimezoneOffsetMinutes(value: unknown): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return -new Date().getTimezoneOffset();
  const rounded = Math.round(n / 60) * 60;
  return Math.max(MIN_OFFSET_MINUTES, Math.min(MAX_OFFSET_MINUTES, rounded));
}

export function timezoneLabel(offsetMinutes = config.scheduler.timezoneOffsetMinutes): string {
  if (offsetMinutes === 0) return "UTC";
  const sign = offsetMinutes > 0 ? "+" : "-";
  const abs = Math.abs(offsetMinutes);
  const hours = Math.floor(abs / 60);
  const minutes = abs % 60;
  return minutes
    ? `UTC${sign}${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}`
    : `UTC${sign}${String(hours).padStart(2, "0")}`;
}

export function timezoneOffsetToEtcGmt(offsetMinutes = config.scheduler.timezoneOffsetMinutes): string {
  if (offsetMinutes === 0) return "Etc/GMT";
  const hours = offsetMinutes / 60;
  if (!Number.isInteger(hours)) return "Etc/GMT";
  // IANA Etc/GMT signs are intentionally inverted: Etc/GMT-2 means UTC+02.
  return hours > 0 ? `Etc/GMT-${hours}` : `Etc/GMT+${Math.abs(hours)}`;
}

/** The zone cron schedules run in: a named zone when configured (follows daylight saving), else the fixed offset. */
export function schedulerTimezone(): string {
  return config.scheduler.timezone || timezoneOffsetToEtcGmt();
}

export function schedulerCronOptions(currentDate: Date): { currentDate: Date; tz: string } {
  return {
    currentDate,
    tz: schedulerTimezone(),
  };
}

/** Current UTC offset of a named zone, in minutes. */
export function zoneOffsetMinutes(timeZone: string, at = new Date()): number {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
  }).formatToParts(at);
  const get = (type: string) => Number(parts.find((part) => part.type === type)?.value);
  const asUtc = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"));
  return Math.round((asUtc - Math.floor(at.getTime() / 1000) * 1000) / 60000);
}

export function serverTimeSnapshot(now = Date.now()) {
  const named = config.scheduler.timezone;
  const offset = named ? zoneOffsetMinutes(named, new Date(now)) : config.scheduler.timezoneOffsetMinutes;
  return {
    serverNow: now,
    timezone: named,
    timezoneOffsetMinutes: offset,
    timezoneLabel: named ? `${named} (${timezoneLabel(offset)})` : timezoneLabel(),
    cronTimezone: schedulerTimezone(),
    runTimeoutHours: config.runs.timeoutHours,
  };
}
