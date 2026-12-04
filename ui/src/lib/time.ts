import { useEffect, useState } from "react";
import { api } from "../api";

export interface TimeSettings {
  serverNow: number;
  timezone: string | null;
  timezoneOffsetMinutes: number;
  timezoneLabel: string;
  cronTimezone: string;
  runTimeoutHours: number | null;
}

// Loads the scheduler time settings once and reloads when Settings saves them.
export function useTimeSettings(): TimeSettings | null {
  const [snapshot, setSnapshot] = useState<TimeSettings | null>(null);
  useEffect(() => {
    let canceled = false;
    const load = () => {
      api<TimeSettings>("/api/settings/time")
        .then((next) => { if (!canceled) setSnapshot(next); })
        .catch(() => {});
    };
    load();
    window.addEventListener("aios-time-settings-changed", load);
    return () => {
      canceled = true;
      window.removeEventListener("aios-time-settings-changed", load);
    };
  }, []);
  return snapshot;
}

// Formats an instant in the scheduler's timezone: the named IANA zone when set,
// otherwise the fixed UTC offset.
export function formatSchedulerDateTime(epochMs: number, settings: TimeSettings | null): string {
  if (!settings) return new Date(epochMs).toLocaleString();
  if (settings.timezone) {
    try {
      const text = new Intl.DateTimeFormat(undefined, {
        timeZone: settings.timezone,
        weekday: "short",
        month: "short",
        day: "numeric",
        hour: "2-digit",
        minute: "2-digit",
      }).format(new Date(epochMs));
      return `${text} ${settings.timezoneLabel || settings.timezone}`;
    } catch {
      // Fall through to the fixed offset.
    }
  }
  const shifted = new Date(epochMs + settings.timezoneOffsetMinutes * 60_000);
  const y = shifted.getUTCFullYear();
  const mo = String(shifted.getUTCMonth() + 1).padStart(2, "0");
  const d = String(shifted.getUTCDate()).padStart(2, "0");
  const hh = String(shifted.getUTCHours()).padStart(2, "0");
  const mm = String(shifted.getUTCMinutes()).padStart(2, "0");
  return `${y}-${mo}-${d} ${hh}:${mm} ${settings.timezoneLabel}`;
}

export function formatZoneTime(epochMs: number, timeZone: string): string {
  try {
    return new Intl.DateTimeFormat(undefined, {
      timeZone,
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false,
    }).format(new Date(epochMs));
  } catch {
    return "";
  }
}
