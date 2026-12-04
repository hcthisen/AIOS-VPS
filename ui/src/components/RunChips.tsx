import React from "react";
import {
  Run,
  labelize,
  movementClass,
  outcomeClass,
  statusClass,
  verdictClass,
} from "../lib/runs";

export function RunChips({ run, showStatus = true, showKind = false }: { run: Partial<Run>; showStatus?: boolean; showKind?: boolean }) {
  return (
    <>
      {showStatus && run.status ? <span className={`badge ${statusClass(run.status)}`}>{run.status}</span> : null}
      {showKind && run.kind ? <span className="badge" title="Run kind">{run.kind}</span> : null}
      {run.outcome ? <span className={`badge ${outcomeClass(run.outcome)}`} title="Outcome">{labelize(run.outcome)}</span> : null}
      {run.verdict ? <span className={`badge ${verdictClass(run.verdict)}`} title="Review verdict">{labelize(run.verdict)}</span> : null}
      {run.movement ? <span className={`badge ${movementClass(run.movement)}`} title="Movement">movement: {labelize(run.movement)}</span> : null}
    </>
  );
}
