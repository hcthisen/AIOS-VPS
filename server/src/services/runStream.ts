// One event stream for both CLIs.
//
// Claude Code runs with `--output-format stream-json --verbose` and Codex with
// `exec --json`. Both print one JSON object per line. RunStreamParser turns
// those lines into a small provider-neutral event type that the executor logs,
// streams to the dashboard and Telegram, and uses for the final message,
// session id and usage.

export type RunEvent =
  | { type: "session"; sessionId: string }
  | { type: "text"; text: string }
  | { type: "tool"; name: string; detail: string }
  | { type: "usage"; tokensIn: number | null; tokensOut: number | null; costUsd: number | null }
  | { type: "error"; message: string };

export type StreamProvider = "claude-code" | "codex";

export class RunStreamParser {
  private buffer = "";
  sessionId: string | null = null;
  finalMessage: string | null = null;
  lastText: string | null = null;
  usage: { tokensIn: number | null; tokensOut: number | null; costUsd: number | null } | null = null;
  errors: string[] = [];

  constructor(
    private provider: StreamProvider,
    private onEvent: (event: RunEvent) => void = () => {},
    /** Plain-text stdout lines (CLI errors, warnings) so they still reach the log. */
    private onRawLine: (line: string) => void = () => {},
  ) {}

  /** Feed raw stdout; complete lines are parsed, the remainder is buffered. */
  push(chunk: string): void {
    this.buffer += chunk;
    let index = this.buffer.indexOf("\n");
    while (index >= 0) {
      const line = this.buffer.slice(0, index);
      this.buffer = this.buffer.slice(index + 1);
      this.line(line);
      index = this.buffer.indexOf("\n");
    }
  }

  /** Flush a trailing line without a newline. */
  end(): void {
    if (this.buffer.trim()) this.line(this.buffer);
    this.buffer = "";
    if (!this.finalMessage && this.lastText) this.finalMessage = this.lastText;
  }

  private line(raw: string): void {
    const trimmed = raw.trim();
    if (!trimmed) return;
    if (trimmed[0] !== "{") {
      this.onRawLine(trimmed);
      return;
    }
    let event: any;
    try {
      event = JSON.parse(trimmed);
    } catch {
      this.onRawLine(trimmed);
      return;
    }
    const events = this.provider === "claude-code" ? claudeEvents(event) : codexEvents(event);
    for (const next of events) this.emit(next, event);
  }

  private emit(event: RunEvent, raw: any): void {
    if (event.type === "session") this.sessionId = event.sessionId;
    if (event.type === "text") this.lastText = event.text;
    if (event.type === "usage") this.usage = mergeUsage(this.usage, event);
    if (event.type === "error") this.errors.push(event.message);
    if (this.provider === "claude-code" && raw?.type === "result" && typeof raw.result === "string" && raw.result.trim()) {
      this.finalMessage = raw.result.trim();
    }
    this.onEvent(event);
  }
}

function mergeUsage(
  current: { tokensIn: number | null; tokensOut: number | null; costUsd: number | null } | null,
  next: { tokensIn: number | null; tokensOut: number | null; costUsd: number | null },
) {
  // Claude reports one final total; Codex reports usage per turn, so add up.
  if (!current) return { tokensIn: next.tokensIn, tokensOut: next.tokensOut, costUsd: next.costUsd };
  const add = (a: number | null, b: number | null) => (a === null && b === null ? null : (a || 0) + (b || 0));
  return { tokensIn: add(current.tokensIn, next.tokensIn), tokensOut: add(current.tokensOut, next.tokensOut), costUsd: add(current.costUsd, next.costUsd) };
}

function num(value: unknown): number | null {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function short(text: unknown, max = 160): string {
  const clean = String(text ?? "").replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
}

function claudeToolDetail(name: string, input: any): string {
  if (!input || typeof input !== "object") return "";
  if (typeof input.command === "string") return short(input.command);
  if (typeof input.file_path === "string") return short(input.file_path);
  if (typeof input.path === "string") return short(input.path);
  if (typeof input.pattern === "string") return short(input.pattern);
  if (typeof input.url === "string") return short(input.url);
  if (typeof input.query === "string") return short(input.query);
  if (typeof input.description === "string") return short(input.description);
  return short(JSON.stringify(input));
}

function claudeEvents(event: any): RunEvent[] {
  const out: RunEvent[] = [];
  if (event?.type === "system" && event.subtype === "init" && typeof event.session_id === "string") {
    out.push({ type: "session", sessionId: event.session_id });
  }
  if (event?.type === "assistant" && Array.isArray(event.message?.content)) {
    for (const block of event.message.content) {
      if (block?.type === "text" && typeof block.text === "string" && block.text.trim()) {
        out.push({ type: "text", text: block.text.trim() });
      }
      if (block?.type === "tool_use") {
        const name = String(block.name || "tool");
        out.push({ type: "tool", name, detail: claudeToolDetail(name, block.input) });
      }
    }
  }
  if (event?.type === "result") {
    if (typeof event.session_id === "string") out.push({ type: "session", sessionId: event.session_id });
    const usage = event.usage || {};
    const tokensIn = [usage.input_tokens, usage.cache_creation_input_tokens, usage.cache_read_input_tokens]
      .map(num)
      .reduce<number | null>((sum, value) => (value === null ? sum : (sum || 0) + value), null);
    out.push({ type: "usage", tokensIn, tokensOut: num(usage.output_tokens), costUsd: num(event.total_cost_usd) });
    if (event.is_error || (typeof event.subtype === "string" && event.subtype.startsWith("error"))) {
      out.push({ type: "error", message: short(event.result || event.subtype || "Claude Code reported an error", 400) });
    }
  }
  return out;
}

function codexEvents(event: any): RunEvent[] {
  const out: RunEvent[] = [];
  const type = event?.type;
  if (type === "thread.started" && typeof event.thread_id === "string") {
    out.push({ type: "session", sessionId: event.thread_id });
  }
  const item = event?.item;
  if (type === "item.started" && item?.type === "command_execution") {
    out.push({ type: "tool", name: "shell", detail: short(item.command) });
  }
  if (type === "item.completed" && item) {
    if (item.type === "agent_message" && typeof item.text === "string" && item.text.trim()) {
      out.push({ type: "text", text: item.text.trim() });
    }
    if (item.type === "file_change") {
      const paths = Array.isArray(item.changes) ? item.changes.map((change: any) => change?.path).filter(Boolean) : [];
      out.push({ type: "tool", name: "edit", detail: short(paths.join(", ")) });
    }
    if (item.type === "mcp_tool_call") {
      out.push({ type: "tool", name: `${item.server || "mcp"}.${item.tool || "tool"}`, detail: "" });
    }
    if (item.type === "web_search") {
      out.push({ type: "tool", name: "web_search", detail: short(item.query) });
    }
  }
  if (type === "turn.completed" && event.usage) {
    const usage = event.usage;
    out.push({ type: "usage", tokensIn: num(usage.input_tokens), tokensOut: num(usage.output_tokens), costUsd: null });
  }
  if (type === "turn.failed") {
    out.push({ type: "error", message: short(event.error?.message || "Codex turn failed", 400) });
  }
  if (type === "error" && event.message) {
    out.push({ type: "error", message: short(event.message, 400) });
  }
  return out;
}

/** A readable line for the run log. */
export function renderRunEvent(event: RunEvent): string {
  switch (event.type) {
    case "session": return `[session] ${event.sessionId}\n`;
    case "text": return `\n${event.text}\n\n`;
    case "tool": return `[${event.name}] ${event.detail}\n`;
    case "usage": return `[usage] in=${event.tokensIn ?? "?"} out=${event.tokensOut ?? "?"}${event.costUsd !== null ? ` cost=$${event.costUsd.toFixed(4)}` : ""}\n`;
    case "error": return `[error] ${event.message}\n`;
  }
}

/** Short "what is it doing" label for status messages. */
export function describeActivity(event: RunEvent): string | null {
  if (event.type === "tool") return event.detail ? `${event.name}: ${event.detail}` : event.name;
  if (event.type === "text") return short(event.text, 80);
  return null;
}
