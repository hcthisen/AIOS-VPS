import React from "react";
import type { Run } from "../lib/runs";

// Summary, question, waiting-on and error lines recorded for a run.
export function ResultLines({ run }: { run: Run }) {
  const rows: Array<[string, string, string]> = [];
  if (run.summary) rows.push(["Summary", run.summary, ""]);
  if (run.question) rows.push(["Question", run.question, "warn"]);
  if (run.waiting_on) rows.push(["Waiting on", run.waiting_on, "warn"]);
  if (run.error) rows.push(["Error", run.error, "err"]);
  if (!rows.length) return null;
  return (
    <div className="result-lines">
      {rows.map(([label, value, kind]) => (
        <div key={label} className={`result-line ${kind}`}>
          <span className="result-label">{label}</span>
          <span className="result-value">{value}</span>
        </div>
      ))}
    </div>
  );
}
