import React, { useEffect, useState } from "react";
import { api } from "../api";
import { Banner } from "../components/Banner";
import { IconButton } from "../components/IconButton";
import { Markdown } from "../components/Markdown";
import { Section } from "../components/Section";
import { Tabs } from "../components/Tabs";
import { formatDateTime, formatRelative, scopeLabel } from "../lib/runs";

export interface InboxItem {
  id: number | string;
  kind: "contract" | "question" | "paused" | "complete" | "info" | string;
  scope: string;
  ref: string | null;
  title: string;
  body: string;
  suggested: string | null;
  actions: Array<{ id: string; label: string }>;
  status: "open" | "answered" | "dismissed" | string;
  answer: string | null;
  run_id: string | null;
  created_at: number | string;
  answered_at: number | string | null;
}

type InboxTab = "open" | "answered";

export function notifyInboxChanged() {
  window.dispatchEvent(new Event("aios-inbox-changed"));
}

export function InboxPage({ navigate }: { navigate: (t: string) => void }) {
  const [tab, setTab] = useState<InboxTab>("open");
  const [items, setItems] = useState<InboxItem[] | null>(null);
  const [openCount, setOpenCount] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [flash, setFlash] = useState<string | null>(null);

  const load = async (which: InboxTab = tab) => {
    try {
      const r = await api<{ items: InboxItem[]; open: number }>(`/api/inbox?status=${which}`);
      setItems(r.items || []);
      setOpenCount(r.open || 0);
      setError(null);
    } catch (e: any) {
      setError(e.message);
      setItems((prev) => prev || []);
    }
  };

  useEffect(() => {
    setItems(null);
    load(tab);
    const t = window.setInterval(() => load(tab), 30_000);
    return () => window.clearInterval(t);
  }, [tab]);

  const onDone = async (message: string | null) => {
    if (message) setFlash(message);
    await load(tab);
    notifyInboxChanged();
  };

  return (
    <div className="col narrow">
      <div className="page-header">
        <div>
          <h2>Inbox</h2>
          <div className="small muted">Decisions and questions AIOS needs from you: contracts to approve, blocked goals, and agent questions.</div>
        </div>
        <div className="page-header-actions">
          <button onClick={() => load(tab)}>Refresh</button>
        </div>
      </div>

      <Tabs
        tabs={[
          { id: "open", label: `Open${openCount ? ` (${openCount})` : ""}` },
          { id: "answered", label: "Answered" },
        ]}
        active={tab}
        onChange={(id) => setTab(id as InboxTab)}
      />

      {flash ? <Banner kind="ok" onDismiss={() => setFlash(null)}>{flash}</Banner> : null}
      {error ? <Banner kind="err" onDismiss={() => setError(null)}>{error}</Banner> : null}

      {items == null ? <div className="muted small">Loading...</div> : null}
      {items != null && !items.length ? (
        <Section>
          <div className="empty-state">
            <b>{tab === "open" ? "Nothing needs you right now." : "No answered items yet."}</b>
            <div className="muted small">
              {tab === "open"
                ? "When a goal needs a contract approved, gets blocked, or an agent asks a question, it shows up here."
                : "Items you answer or act on are kept here for reference."}
            </div>
          </div>
        </Section>
      ) : null}

      {items?.map((item) => (
        <InboxCard key={item.id} item={item} navigate={navigate} onDone={onDone} />
      ))}
    </div>
  );
}

function kindClass(kind: string): string {
  if (kind === "question" || kind === "contract") return "info";
  if (kind === "paused") return "warn";
  if (kind === "complete") return "ok";
  return "";
}

function InboxCard({ item, navigate, onDone }: { item: InboxItem; navigate: (t: string) => void; onDone: (message: string | null) => Promise<void> }) {
  const [text, setText] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const isOpen = item.status === "open";
  const looksLikeGoal = !!item.ref && /(^|[\\/])goals[\\/]/.test(item.ref);

  const answer = async (body: { action?: string; text?: string }, key: string) => {
    setBusy(key);
    setError(null);
    try {
      const r = await api<{ ok: boolean; item: InboxItem; message?: string }>(`/api/inbox/${encodeURIComponent(String(item.id))}/answer`, {
        method: "POST",
        body: JSON.stringify(body),
      });
      setText("");
      await onDone(r.message || `Answered "${item.title}".`);
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(null);
    }
  };

  const dismiss = async () => {
    setBusy("dismiss");
    setError(null);
    try {
      await api(`/api/inbox/${encodeURIComponent(String(item.id))}/dismiss`, { method: "POST" });
      await onDone(null);
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="card inbox-item">
      <div className="inbox-head">
        <div className="col" style={{ gap: 2, minWidth: 0 }}>
          <div className="inbox-title">{item.title}</div>
          <div className="small muted">
            {scopeLabel(item.scope)} {"·"} <span title={formatDateTime(item.created_at)}>{formatRelative(item.created_at)}</span>
            {item.run_id ? <> {"·"} <a onClick={() => navigate(`/runs/${item.run_id}`)}>run</a></> : null}
            {looksLikeGoal ? <> {"·"} <a onClick={() => navigate(`/goals?goal=${encodeURIComponent(item.ref!)}`)}>goal</a></> : null}
          </div>
        </div>
        <span className={`badge ${kindClass(item.kind)}`}>{item.kind}</span>
      </div>

      <Markdown text={item.body} />

      {!isOpen ? (
        <div className="result-lines">
          {item.answer ? (
            <div className="result-line">
              <span className="result-label">Your answer</span>
              <span className="result-value">{item.answer}</span>
            </div>
          ) : null}
          <div className="small muted">
            {item.status}{item.answered_at ? ` ${formatRelative(item.answered_at)}` : ""}
          </div>
        </div>
      ) : (
        <>
          {item.suggested ? (
            <div className="suggested">
              <span className="result-label">Suggested answer</span>
              <div className="suggested-text">{item.suggested}</div>
              <div className="row">
                <IconButton onClick={() => setText(item.suggested || "")}>Use as answer</IconButton>
                <IconButton onClick={() => answer({ text: item.suggested || "" }, "suggested")} disabled={!!busy}>
                  {busy === "suggested" ? "Sending..." : "Send suggestion"}
                </IconButton>
              </div>
            </div>
          ) : null}

          {item.actions?.length ? (
            <div className="row">
              {/* "Use suggestion" is already offered in the suggestion box above. */}
              {item.actions.filter((a) => !(item.suggested && a.id === "use_suggested")).map((a, i) => (
                <button key={a.id} className={i === 0 ? "primary" : ""} onClick={() => answer({ action: a.id }, `action-${a.id}`)} disabled={!!busy}>
                  {busy === `action-${a.id}` ? "Working..." : a.label}
                </button>
              ))}
            </div>
          ) : null}

          <textarea
            className="composer-input"
            placeholder="Write an answer..."
            value={text}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.ctrlKey || e.metaKey) && text.trim()) { e.preventDefault(); answer({ text: text.trim() }, "text"); }
            }}
          />
          <div className="row">
            <button className="ghost" onClick={dismiss} disabled={!!busy}>{busy === "dismiss" ? "Dismissing..." : "Dismiss"}</button>
            <span className="spacer" />
            <button onClick={() => answer({ text: text.trim() }, "text")} disabled={!text.trim() || !!busy}>
              {busy === "text" ? "Sending..." : "Send answer"}
            </button>
          </div>
        </>
      )}

      {error ? <Banner kind="err" onDismiss={() => setError(null)}>{error}</Banner> : null}
    </div>
  );
}
