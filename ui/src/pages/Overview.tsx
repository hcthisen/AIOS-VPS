import React, { useEffect, useState } from "react";
import { api } from "../api";
import { Section } from "../components/Section";
import { IconButton } from "../components/IconButton";
import { Drawer } from "../components/Drawer";
import { GoalBoardEntry, goalNeedsAttention } from "../lib/goals";

interface OwnerNotification {
  id: number;
  source_scope: string;
  source_path: string;
  run_id: string | null;
  title: string;
  body: string;
  priority: "info" | "warning" | "critical";
  tags: string;
  status: "pending" | "delivered" | "failed" | "no_channel";
  delivery_attempts: number;
  last_error: string | null;
  created_at: number;
  delivered_at: number | null;
  read_at: number | null;
}

export function Overview({ navigate }: { navigate: (t: string) => void }) {
  const [data, setData] = useState<{ runs: any[]; claims: any[] } | null>(null);
  const [controls, setControls] = useState<any>(null);
  const [notifications, setNotifications] = useState<{ notifications: OwnerNotification[]; total: number } | null>(null);
  const [notificationOffset, setNotificationOffset] = useState(0);
  const [notificationQuery, setNotificationQuery] = useState("");
  const [notificationScope, setNotificationScope] = useState("");
  const [notificationPriority, setNotificationPriority] = useState("");
  const [notificationStatus, setNotificationStatus] = useState("");
  const [notificationBusy, setNotificationBusy] = useState<string | null>(null);
  const [selectedNotification, setSelectedNotification] = useState<OwnerNotification | null>(null);
  const notificationLimit = 50;
  const [attention, setAttention] = useState<{ inboxOpen: number | null; goals: GoalBoardEntry[] | null }>({ inboxOpen: null, goals: null });

  const refresh = async () => {
    try {
      setData(await api("/api/runs/active"));
      setControls(await api("/api/controls/status"));
    } catch {}
  };

  useEffect(() => { refresh(); const t = setInterval(refresh, 3000); return () => clearInterval(t); }, []);
  useEffect(() => {
    let canceled = false;
    const load = async () => {
      const params = new URLSearchParams({
        limit: String(notificationLimit),
        offset: String(notificationOffset),
      });
      if (notificationQuery.trim()) params.set("query", notificationQuery.trim());
      if (notificationScope) params.set("scope", notificationScope);
      if (notificationPriority) params.set("priority", notificationPriority);
      if (notificationStatus) params.set("status", notificationStatus);
      try {
        const next = await api<{ notifications: OwnerNotification[]; total: number }>(`/api/notifications?${params.toString()}`);
        if (!canceled) setNotifications(next);
      } catch {}
    };
    load();
    const t = setInterval(load, 5000);
    return () => { canceled = true; clearInterval(t); };
  }, [notificationOffset, notificationQuery, notificationScope, notificationPriority, notificationStatus]);

  useEffect(() => {
    let canceled = false;
    const load = async () => {
      const [inbox, goals] = await Promise.all([
        api<{ open: number }>("/api/inbox?status=open").catch(() => null),
        api<{ goals: GoalBoardEntry[] }>("/api/goals").catch(() => null),
      ]);
      if (canceled) return;
      setAttention({
        inboxOpen: inbox ? inbox.open || 0 : null,
        goals: goals ? (goals.goals || []).filter(goalNeedsAttention) : null,
      });
    };
    load();
    const t = setInterval(load, 30_000);
    return () => { canceled = true; clearInterval(t); };
  }, []);

  const togglePause = async () => {
    if (controls?.paused) await api("/api/controls/resume", { method: "POST" });
    else await api("/api/controls/pause", { method: "POST" });
    refresh();
  };

  const killAll = async () => {
    await api("/api/controls/kill-all", { method: "POST" });
    refresh();
  };

  const reloadNotifications = async () => {
    const params = new URLSearchParams({
      limit: String(notificationLimit),
      offset: String(notificationOffset),
    });
    if (notificationQuery.trim()) params.set("query", notificationQuery.trim());
    if (notificationScope) params.set("scope", notificationScope);
    if (notificationPriority) params.set("priority", notificationPriority);
    if (notificationStatus) params.set("status", notificationStatus);
    setNotifications(await api(`/api/notifications?${params.toString()}`));
  };

  const notificationAction = async (id: number, action: "read" | "unread" | "retry") => {
    const key = `${action}-${id}`;
    setNotificationBusy(key);
    try {
      const result = await api<{ notification?: OwnerNotification }>(`/api/notifications/${id}/${action}`, { method: "POST" });
      if (result.notification && selectedNotification?.id === id) {
        setSelectedNotification(result.notification);
      }
      await reloadNotifications();
    } finally {
      setNotificationBusy(null);
    }
  };

  const openNotification = async (notification: OwnerNotification) => {
    setSelectedNotification(notification);
    if (notification.read_at) return;
    try {
      const result = await api<{ notification: OwnerNotification }>(`/api/notifications/${notification.id}/read`, { method: "POST" });
      setSelectedNotification(result.notification || { ...notification, read_at: Date.now() });
      await reloadNotifications();
    } catch {}
  };

  const resetNotificationFilters = () => {
    setNotificationOffset(0);
    setNotificationQuery("");
    setNotificationScope("");
    setNotificationPriority("");
    setNotificationStatus("");
  };

  return (
    <div className="col">
      <div className="page-header">
        <div>
          <h2>Overview</h2>
          <div className="small muted">
            heartbeat: {controls?.heartbeat?.running ? "on" : "off"}
            {controls?.heartbeat?.lastTickAt ? ` \u00b7 last tick ${new Date(controls.heartbeat.lastTickAt).toLocaleTimeString()}` : ""}
            {controls?.heartbeat?.lastTickError ? ` \u00b7 err: ${controls.heartbeat.lastTickError}` : ""}
          </div>
        </div>
        <div className="page-header-actions">
          <span className={`badge ${controls?.paused ? "warn" : "ok"}`}>
            {controls?.paused ? "paused" : "running"}
          </span>
          <button className="danger" onClick={killAll} disabled={!data?.runs?.length}>
            Kill all + pause
          </button>
          <button className={controls?.paused ? "primary" : "danger"} onClick={togglePause}>
            {controls?.paused ? "Resume" : "Pause all"}
          </button>
        </div>
      </div>

      <div className="attention-cards">
        <button type="button" className="card attention-card" onClick={() => navigate("/inbox")}>
          <span className="small muted">Inbox</span>
          <span className={`attention-count ${attention.inboxOpen ? "warn" : ""}`}>{attention.inboxOpen ?? "-"}</span>
          <span className="small muted">{attention.inboxOpen ? "open item" + (attention.inboxOpen === 1 ? "" : "s") + " waiting for you" : "nothing waiting for you"}</span>
        </button>
        <button type="button" className="card attention-card" onClick={() => navigate("/goals")}>
          <span className="small muted">Goals needing attention</span>
          <span className={`attention-count ${attention.goals?.length ? "warn" : ""}`}>{attention.goals ? attention.goals.length : "-"}</span>
          <span className="small muted">
            {attention.goals?.length ? summarizeAttention(attention.goals) : "no proposals, blocked or paused goals"}
          </span>
        </button>
      </div>

      <Section title="Active claims">
        {!data?.claims?.length ? (
          <div className="muted small">No active claims.</div>
        ) : (
          <div className="col" style={{ gap: 6 }}>
            {data.claims.map((c) => (
              <div key={c.department} className="row small">
                <span className="badge">{c.department}</span>
                <span className="muted">run {c.run_id}</span>
                <span className="spacer" />
                <IconButton onClick={() => navigate(`/runs/${c.run_id}`)}>View</IconButton>
              </div>
            ))}
          </div>
        )}
      </Section>

      <Section
        title="Notifications"
        description="Owner notifications created from root or department outbox files."
        actions={(
          <div className="row">
            <button className="ghost" onClick={resetNotificationFilters}>Reset filters</button>
            <button onClick={reloadNotifications}>Refresh</button>
          </div>
        )}
      >
        <div className="row">
          <input
            style={{ minWidth: 220, flex: "1 1 260px" }}
            placeholder="Search notifications"
            value={notificationQuery}
            onChange={(e) => { setNotificationOffset(0); setNotificationQuery(e.target.value); }}
          />
          <input
            style={{ minWidth: 160, flex: "0 1 180px" }}
            placeholder="Scope"
            value={notificationScope}
            onChange={(e) => { setNotificationOffset(0); setNotificationScope(e.target.value); }}
          />
          <select
            style={{ width: 150 }}
            value={notificationPriority}
            onChange={(e) => { setNotificationOffset(0); setNotificationPriority(e.target.value); }}
          >
            <option value="">Any priority</option>
            <option value="info">Info</option>
            <option value="warning">Warning</option>
            <option value="critical">Critical</option>
          </select>
          <select
            style={{ width: 160 }}
            value={notificationStatus}
            onChange={(e) => { setNotificationOffset(0); setNotificationStatus(e.target.value); }}
          >
            <option value="">Any status</option>
            <option value="delivered">Delivered</option>
            <option value="no_channel">No channel</option>
            <option value="failed">Failed</option>
            <option value="pending">Pending</option>
          </select>
        </div>
        {!notifications?.notifications?.length ? (
          <div className="muted small">No notifications yet.</div>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Message</th>
                  <th>Scope</th>
                  <th>Priority</th>
                  <th>Status</th>
                  <th>Created</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {notifications.notifications.map((notification) => (
                  <tr key={notification.id}>
                    <td>
                      <button
                        className="notification-message-button"
                        onClick={() => openNotification(notification)}
                        title="Open notification"
                      >
                        <div className="col" style={{ gap: 4 }}>
                          <div className={notification.read_at ? "" : "mono"}>
                            <b>{notification.title}</b>
                          </div>
                          <div className="small muted">{preview(notification.body)}</div>
                          {notification.last_error ? <div className="small" style={{ color: "var(--danger)" }}>{notification.last_error}</div> : null}
                        </div>
                      </button>
                    </td>
                    <td>{notification.source_scope === "_root" ? "Root" : notification.source_scope}</td>
                    <td><span className={`badge ${priorityClass(notification.priority)}`}>{notification.priority}</span></td>
                    <td><span className={`badge ${statusClass(notification.status)}`}>{formatStatus(notification.status)}</span></td>
                    <td className="small muted">{new Date(notification.created_at).toLocaleString()}</td>
                    <td>
                      <div className="row" style={{ gap: 6 }}>
                        <IconButton
                          onClick={() => notificationAction(notification.id, notification.read_at ? "unread" : "read")}
                          disabled={notificationBusy === `${notification.read_at ? "unread" : "read"}-${notification.id}`}
                        >
                          {notification.read_at ? "Unread" : "Read"}
                        </IconButton>
                        {(notification.status === "failed" || notification.status === "no_channel" || notification.status === "pending") && (
                          <IconButton
                            onClick={() => notificationAction(notification.id, "retry")}
                            disabled={notificationBusy === `retry-${notification.id}`}
                          >
                            Retry
                          </IconButton>
                        )}
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <div className="row">
          <div className="small muted">
            Showing {notifications?.notifications?.length || 0} of {notifications?.total || 0}
          </div>
          <span className="spacer" />
          <button
            disabled={notificationOffset <= 0}
            onClick={() => setNotificationOffset(Math.max(0, notificationOffset - notificationLimit))}
          >
            Previous
          </button>
          <button
            disabled={!notifications || notificationOffset + notificationLimit >= notifications.total}
            onClick={() => setNotificationOffset(notificationOffset + notificationLimit)}
          >
            Next
          </button>
        </div>
      </Section>

      <Drawer
        open={!!selectedNotification}
        title={selectedNotification?.title || "Notification"}
        onClose={() => setSelectedNotification(null)}
        footer={selectedNotification && (
          <>
            <button className="ghost" onClick={() => setSelectedNotification(null)}>Close</button>
            <IconButton
              onClick={() => notificationAction(selectedNotification.id, selectedNotification.read_at ? "unread" : "read")}
              disabled={notificationBusy === `${selectedNotification.read_at ? "unread" : "read"}-${selectedNotification.id}`}
            >
              {selectedNotification.read_at ? "Mark unread" : "Mark read"}
            </IconButton>
            {(selectedNotification.status === "failed" || selectedNotification.status === "no_channel" || selectedNotification.status === "pending") && (
              <IconButton
                onClick={() => notificationAction(selectedNotification.id, "retry")}
                disabled={notificationBusy === `retry-${selectedNotification.id}`}
              >
                Retry
              </IconButton>
            )}
          </>
        )}
      >
        {selectedNotification && (
          <div className="col">
            <div className="row">
              <span className={`badge ${priorityClass(selectedNotification.priority)}`}>{selectedNotification.priority}</span>
              <span className={`badge ${statusClass(selectedNotification.status)}`}>{formatStatus(selectedNotification.status)}</span>
              <span className="badge">{selectedNotification.source_scope === "_root" ? "Root" : selectedNotification.source_scope}</span>
            </div>
            <div className="small muted">
              Created {new Date(selectedNotification.created_at).toLocaleString()}
              {selectedNotification.delivered_at ? ` · delivered ${new Date(selectedNotification.delivered_at).toLocaleString()}` : ""}
            </div>
            <pre className="notification-body">{selectedNotification.body}</pre>
            {parseTags(selectedNotification.tags).length ? (
              <div className="row" style={{ gap: 6 }}>
                {parseTags(selectedNotification.tags).map((tag) => <span key={tag} className="badge">{tag}</span>)}
              </div>
            ) : null}
            <div className="small muted">
              Source: <code>{selectedNotification.source_path}</code>
              {selectedNotification.run_id ? <> · Run: <a onClick={() => navigate(`/runs/${selectedNotification.run_id}`)}>{selectedNotification.run_id}</a></> : null}
            </div>
            {selectedNotification.last_error ? (
              <div className="banner err">
                <div className="banner-body">{selectedNotification.last_error}</div>
              </div>
            ) : null}
          </div>
        )}
      </Drawer>

      <Section title="Running">
        {!data?.runs?.length ? (
          <div className="muted small">Nothing running right now.</div>
        ) : (
          <div className="col" style={{ gap: 6 }}>
            {data.runs.map((r) => (
              <div key={r.id} className="row small" style={{ justifyContent: "space-between" }}>
                <div className="col" style={{ gap: 2 }}>
                  <div><b>{r.department}</b> \u00b7 {r.trigger}</div>
                  <div className="muted">started {new Date(r.started_at).toLocaleTimeString()}</div>
                </div>
                <button onClick={() => navigate(`/runs/${r.id}`)}>Stream</button>
              </div>
            ))}
          </div>
        )}
      </Section>
    </div>
  );
}

function summarizeAttention(goals: GoalBoardEntry[]): string {
  const proposals = goals.filter((g) => !!g.proposedContract).length;
  const blocked = goals.filter((g) => g.status === "blocked").length;
  const paused = goals.filter((g) => g.status === "paused").length;
  const parts: string[] = [];
  if (proposals) parts.push(`${proposals} to approve`);
  if (blocked) parts.push(`${blocked} blocked`);
  if (paused) parts.push(`${paused} paused`);
  return parts.join(" · ");
}

function preview(text: string): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  return normalized.length > 180 ? `${normalized.slice(0, 177)}...` : normalized;
}

function parseTags(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.map((tag) => String(tag).trim()).filter(Boolean)
      : [];
  } catch {
    return [];
  }
}

function priorityClass(priority: OwnerNotification["priority"]): string {
  if (priority === "critical") return "err";
  if (priority === "warning") return "warn";
  return "";
}

function statusClass(status: OwnerNotification["status"]): string {
  if (status === "delivered") return "ok";
  if (status === "failed") return "err";
  if (status === "no_channel") return "warn";
  return "";
}

function formatStatus(status: OwnerNotification["status"]): string {
  return status.replace(/_/g, " ");
}
