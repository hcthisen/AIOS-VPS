// The owner's inbox: everything AIOS is waiting on the owner for.
//
// Goals put contract approvals, questions and pauses here. Each item is
// delivered once (as a Telegram card when Telegram is set up, otherwise as a
// plain notification) and answered from Telegram or the dashboard; the answer
// is routed back to whoever created the item.

import { db } from "../db";
import { getCurrentCompanyId } from "../company-context";
import { log } from "../log";
import { sendNotification } from "./notifications";

export type InboxKind = "contract" | "question" | "paused" | "complete" | "info";

export interface InboxAction {
  id: string;
  label: string;
}

export interface InboxItem {
  id: number;
  company_id: number;
  kind: InboxKind;
  scope: string;
  ref: string | null;
  title: string;
  body: string;
  suggested: string | null;
  actions: InboxAction[];
  status: "open" | "answered" | "dismissed";
  answer: string | null;
  run_id: string | null;
  telegram_chat_id: string | null;
  telegram_message_id: number | null;
  created_at: number;
  answered_at: number | null;
}

export interface NewInboxItem {
  kind: InboxKind;
  scope: string;
  ref?: string | null;
  title: string;
  body: string;
  suggested?: string | null;
  actions?: InboxAction[];
  runId?: string | null;
  /** Deliver without a sound (Telegram) or not at all for "info". */
  silent?: boolean;
}

export type InboxDelivery = (item: InboxItem, opts: { silent: boolean }) => Promise<boolean>;
export type InboxAnswerHandler = (item: InboxItem, answer: { action?: string; text?: string }) => Promise<string>;

let delivery: InboxDelivery | null = null;
const handlers = new Map<string, InboxAnswerHandler>();

/** Telegram registers its card sender here; without it items go out as plain notifications. */
export function setInboxDelivery(next: InboxDelivery | null) {
  delivery = next;
}

/** The module that owns `ref` (e.g. "goal:") handles answers for it. */
export function registerInboxHandler(refPrefix: string, handler: InboxAnswerHandler) {
  handlers.set(refPrefix, handler);
}

function rowToItem(row: any): InboxItem {
  let actions: InboxAction[] = [];
  try {
    actions = JSON.parse(row.actions || "[]");
  } catch {}
  return { ...row, actions };
}

export function getInboxItem(id: number): InboxItem | null {
  const row = db.prepare("SELECT * FROM inbox_items WHERE company_id = ? AND id = ?").get(getCurrentCompanyId(), id);
  return row ? rowToItem(row) : null;
}

export function findInboxItemByTelegramMessage(chatId: string, messageId: number): InboxItem | null {
  const row = db.prepare("SELECT * FROM inbox_items WHERE company_id = ? AND telegram_chat_id = ? AND telegram_message_id = ?")
    .get(getCurrentCompanyId(), chatId, messageId);
  return row ? rowToItem(row) : null;
}

export function listInbox(opts: { status?: "open" | "answered" | "dismissed" | "all"; limit?: number } = {}): InboxItem[] {
  const status = opts.status || "open";
  const limit = Math.min(opts.limit ?? 100, 500);
  const rows = status === "all"
    ? db.prepare("SELECT * FROM inbox_items WHERE company_id = ? ORDER BY created_at DESC LIMIT ?").all(getCurrentCompanyId(), limit)
    : db.prepare("SELECT * FROM inbox_items WHERE company_id = ? AND status = ? ORDER BY created_at DESC LIMIT ?").all(getCurrentCompanyId(), status, limit);
  return rows.map(rowToItem);
}

export function countOpenInbox(): number {
  const row = db.prepare("SELECT COUNT(*) AS count FROM inbox_items WHERE company_id = ? AND status = 'open'").get(getCurrentCompanyId()) as { count: number };
  return Number(row.count || 0);
}

/**
 * Open an item. An open item with the same kind and ref is replaced (closed as
 * dismissed) so the owner never sees two cards for the same thing.
 */
export async function createInboxItem(input: NewInboxItem): Promise<InboxItem> {
  const companyId = getCurrentCompanyId();
  if (input.ref) {
    db.prepare("UPDATE inbox_items SET status = 'dismissed', answered_at = ? WHERE company_id = ? AND status = 'open' AND kind = ? AND ref = ?")
      .run(Date.now(), companyId, input.kind, input.ref);
  }
  const result = db.prepare(`
    INSERT INTO inbox_items(company_id, kind, scope, ref, title, body, suggested, actions, status, run_id, created_at)
    VALUES(?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)
  `).run(
    companyId,
    input.kind,
    input.scope,
    input.ref || null,
    input.title,
    input.body,
    input.suggested || null,
    JSON.stringify(input.actions || []),
    input.runId || null,
    Date.now(),
  );
  const item = getInboxItem(Number(result.lastInsertRowid))!;
  if (input.kind !== "info") await deliver(item, !!input.silent);
  return item;
}

async function deliver(item: InboxItem, silent: boolean) {
  try {
    if (delivery && (await delivery(item, { silent }))) return;
  } catch (e: any) {
    log.warn("inbox card delivery failed; falling back to a notification", e?.message || e);
  }
  const lines = [item.title, "", item.body];
  if (item.suggested) lines.push("", `Suggested answer: ${item.suggested}`);
  lines.push("", "Answer in the AIOS dashboard inbox.");
  await sendNotification(lines.join("\n"), item.title).catch(() => {});
}

export function setInboxTelegramMessage(id: number, chatId: string, messageId: number) {
  db.prepare("UPDATE inbox_items SET telegram_chat_id = ?, telegram_message_id = ? WHERE company_id = ? AND id = ?")
    .run(chatId, messageId, getCurrentCompanyId(), id);
}

/** Close items that no longer need the owner (e.g. a goal resumed on its own). */
export function closeInboxItems(ref: string, kinds?: InboxKind[]) {
  const companyId = getCurrentCompanyId();
  if (kinds?.length) {
    const placeholders = kinds.map(() => "?").join(",");
    db.prepare(`UPDATE inbox_items SET status = 'dismissed', answered_at = ? WHERE company_id = ? AND status = 'open' AND ref = ? AND kind IN (${placeholders})`)
      .run(Date.now(), companyId, ref, ...kinds);
  } else {
    db.prepare("UPDATE inbox_items SET status = 'dismissed', answered_at = ? WHERE company_id = ? AND status = 'open' AND ref = ?")
      .run(Date.now(), companyId, ref);
  }
}

/** Apply the owner's answer: a button action, free text, or both. Returns a short confirmation. */
export async function answerInboxItem(id: number, answer: { action?: string; text?: string }): Promise<{ item: InboxItem; message: string }> {
  const item = getInboxItem(id);
  if (!item) throw new Error("inbox item not found");
  if (item.status !== "open") return { item, message: "This was already answered." };
  const text = (answer.text || "").trim();
  const action = answer.action === "use_suggested" && item.suggested ? undefined : answer.action;
  const resolvedText = answer.action === "use_suggested" && item.suggested ? item.suggested : text;
  if (!action && !resolvedText && item.kind !== "info" && item.kind !== "complete") {
    throw new Error("answer needs an action or text");
  }

  let message = "Noted.";
  const prefix = item.ref ? item.ref.split(":")[0] + ":" : "";
  const handler = handlers.get(prefix);
  if (handler) message = await handler(item, { action, text: resolvedText || undefined });

  db.prepare("UPDATE inbox_items SET status = 'answered', answer = ?, answered_at = ? WHERE company_id = ? AND id = ?")
    .run(action ? (resolvedText ? `${action}: ${resolvedText}` : action) : resolvedText || "dismissed", Date.now(), getCurrentCompanyId(), id);
  return { item: getInboxItem(id)!, message };
}

export function dismissInboxItem(id: number) {
  db.prepare("UPDATE inbox_items SET status = 'dismissed', answered_at = ? WHERE company_id = ? AND id = ? AND status = 'open'")
    .run(Date.now(), getCurrentCompanyId(), id);
}
