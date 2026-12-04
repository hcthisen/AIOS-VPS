import React, { useState } from "react";
import type { RunEvent } from "../lib/runs";
import { formatClockTime, formatTokens, formatUsd } from "../lib/runs";
import { Markdown } from "./Markdown";

// Structured run events: tool calls, interim agent text, usage and errors.
export function EventTimeline({
  events,
  includeText = true,
  emptyText = "No events recorded.",
}: {
  events: RunEvent[];
  includeText?: boolean;
  emptyText?: string;
}) {
  const visible = events.filter((e) => includeText || e.type !== "text");
  if (!visible.length) return <div className="muted small">{emptyText}</div>;
  return (
    <ol className="event-timeline">
      {visible.map((event, idx) => <EventRow key={idx} event={event} />)}
    </ol>
  );
}

function EventRow({ event }: { event: RunEvent }) {
  const [open, setOpen] = useState(false);
  const time = event.at ? formatClockTime(event.at) : "";
  if (event.type === "tool") {
    const detail = (event.detail || "").trim();
    const long = detail.length > 140 || detail.includes("\n");
    return (
      <li className="event-row tool">
        <span className="event-kind">tool</span>
        <div className="event-body">
          <span className="mono event-name">{event.name || "tool"}</span>
          {detail ? (
            long ? (
              <>
                <button type="button" className="event-toggle" onClick={() => setOpen(!open)}>
                  {open ? "hide" : firstLine(detail)}
                </button>
                {open ? <pre className="event-detail">{detail}</pre> : null}
              </>
            ) : <span className="mono muted event-inline">{detail}</span>
          ) : null}
        </div>
        {time ? <span className="event-time">{time}</span> : null}
      </li>
    );
  }
  if (event.type === "text") {
    const text = (event.text || "").trim();
    if (!text) return null;
    const long = text.length > 280;
    return (
      <li className="event-row text">
        <span className="event-kind">text</span>
        <div className="event-body">
          <div className={`event-text ${long && !open ? "clamped" : ""}`}><Markdown text={text} /></div>
          {long ? <button type="button" className="event-toggle" onClick={() => setOpen(!open)}>{open ? "show less" : "show more"}</button> : null}
        </div>
        {time ? <span className="event-time">{time}</span> : null}
      </li>
    );
  }
  if (event.type === "usage") {
    return (
      <li className="event-row usage">
        <span className="event-kind">usage</span>
        <div className="event-body small muted">
          in {formatTokens(event.tokensIn)} · out {formatTokens(event.tokensOut)}
          {typeof event.costUsd === "number" ? ` · ${formatUsd(event.costUsd)}` : ""}
        </div>
        {time ? <span className="event-time">{time}</span> : null}
      </li>
    );
  }
  if (event.type === "session") {
    return (
      <li className="event-row session">
        <span className="event-kind">session</span>
        <div className="event-body small muted mono">{event.sessionId || "started"}</div>
        {time ? <span className="event-time">{time}</span> : null}
      </li>
    );
  }
  if (event.type === "error") {
    return (
      <li className="event-row error">
        <span className="event-kind">error</span>
        <div className="event-body event-error">{event.message || event.text || "error"}</div>
        {time ? <span className="event-time">{time}</span> : null}
      </li>
    );
  }
  return (
    <li className="event-row">
      <span className="event-kind">{event.type}</span>
      <div className="event-body small muted">{event.text || event.message || event.detail || ""}</div>
      {time ? <span className="event-time">{time}</span> : null}
    </li>
  );
}

function firstLine(text: string): string {
  const line = text.split("\n")[0];
  return line.length > 120 ? `${line.slice(0, 117)}...` : `${line}${text.includes("\n") ? " ..." : ""}`;
}

export function countTools(events: RunEvent[]): number {
  return events.filter((e) => e.type === "tool").length;
}
