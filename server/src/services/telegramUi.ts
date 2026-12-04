// Telegram interaction patterns, after Hermes Agent's gateway:
//   - typing indicator while a run is active;
//   - one quiet status message, edited in place, and a loud final answer;
//   - Markdown rendered as Telegram HTML with a plain-text fallback, sensible
//     splitting, and very long answers sent as a file;
//   - files in (photos, documents) and out (MEDIA: /path lines);
//   - inline-button cards for decisions, answered by tap or by replying.
// Everything here uses the plain Bot API; the agent CLIs need no changes.

import { existsSync, statSync } from "fs";
import { mkdir, readFile, writeFile } from "fs/promises";
import { basename, join } from "path";

import { config } from "../config";
import { getCurrentCompanyId } from "../company-context";
import { log } from "../log";
import { getNotificationConfig, telegramApi } from "./notifications";
import { InboxItem, setInboxTelegramMessage } from "./inbox";

const MESSAGE_LIMIT = 3900;
const MAX_CHUNKS = 8;

// ---------- formatting -----------------------------------------------------------

function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function inlineMarkdown(text: string): string {
  const codes: string[] = [];
  let out = text.replace(/`([^`\n]+)`/g, (_, code) => {
    codes.push(`<code>${escapeHtml(code)}</code>`);
    return `\u0000${codes.length - 1}\u0000`;
  });
  out = escapeHtml(out);
  out = out.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, label, url) => `<a href="${url.replace(/"/g, "&quot;")}">${label}</a>`);
  out = out.replace(/\*\*([^*\n]+)\*\*/g, "<b>$1</b>");
  out = out.replace(/__([^_\n]+)__/g, "<b>$1</b>");
  out = out.replace(/(^|[\s(])\*([^*\n]+)\*(?=[\s).,!?:;]|$)/g, "$1<i>$2</i>");
  out = out.replace(/(^|[\s(])_([^_\n]+)_(?=[\s).,!?:;]|$)/g, "$1<i>$2</i>");
  out = out.replace(/~~([^~\n]+)~~/g, "<s>$1</s>");
  return out.replace(/\u0000(\d+)\u0000/g, (_, index) => codes[Number(index)]);
}

/** Markdown (as agents write it) to the HTML subset Telegram accepts. */
export function markdownToTelegramHtml(markdown: string): string {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];
  let fence: { lang: string; body: string[] } | null = null;
  for (const line of lines) {
    const fenceMatch = line.match(/^\s*```\s*([\w+-]*)\s*$/);
    if (fenceMatch) {
      if (fence) {
        const lang = fence.lang ? ` class="language-${fence.lang}"` : "";
        out.push(`<pre><code${lang}>${escapeHtml(fence.body.join("\n"))}</code></pre>`);
        fence = null;
      } else {
        fence = { lang: fenceMatch[1], body: [] };
      }
      continue;
    }
    if (fence) {
      fence.body.push(line);
      continue;
    }
    const heading = line.match(/^\s{0,3}#{1,6}\s+(.+)$/);
    if (heading) {
      out.push(`<b>${inlineMarkdown(heading[1].trim())}</b>`);
      continue;
    }
    const bullet = line.match(/^(\s*)[-*+]\s+(.+)$/);
    if (bullet) {
      out.push(`${bullet[1]}• ${inlineMarkdown(bullet[2])}`);
      continue;
    }
    if (/^\s*([-*_])\1{2,}\s*$/.test(line)) {
      out.push("──────");
      continue;
    }
    out.push(inlineMarkdown(line));
  }
  if (fence) out.push(`<pre><code>${escapeHtml(fence.body.join("\n"))}</code></pre>`);
  return out.join("\n");
}

/** Split on paragraph boundaries without breaking a code block where possible. */
export function splitForTelegram(text: string, limit = MESSAGE_LIMIT): string[] {
  const clean = text.trim();
  if (clean.length <= limit) return clean ? [clean] : [];
  const blocks = clean.split(/\n{2,}/);
  const chunks: string[] = [];
  let current = "";
  const flush = () => {
    if (current.trim()) chunks.push(current.trim());
    current = "";
  };
  for (const block of blocks) {
    if (block.length > limit) {
      flush();
      for (let i = 0; i < block.length; i += limit) chunks.push(block.slice(i, i + limit));
      continue;
    }
    if ((current ? current.length + 2 : 0) + block.length > limit) flush();
    current = current ? `${current}\n\n${block}` : block;
  }
  flush();
  return chunks;
}

/** Pull `MEDIA: /path` lines out of an answer; they are sent as files. */
export function extractMediaPaths(text: string): { text: string; media: string[] } {
  const media: string[] = [];
  const kept = text.split(/\r?\n/).filter((line) => {
    const match = line.match(/^\s*MEDIA:\s*(\S.*?)\s*$/);
    if (!match) return true;
    media.push(match[1].replace(/^["'`]|["'`]$/g, ""));
    return false;
  });
  return { text: kept.join("\n").trim(), media };
}

// ---------- sending ----------------------------------------------------------------

function botToken(): string | null {
  const cfg = getNotificationConfig();
  return cfg.channel === "telegram" && cfg.botToken ? cfg.botToken : null;
}

export function telegramChatId(): string | null {
  const cfg = getNotificationConfig();
  return cfg.channel === "telegram" && cfg.chatId ? String(cfg.chatId) : null;
}

export async function tg<T = any>(method: string, body: Record<string, unknown>): Promise<T | null> {
  const token = botToken();
  if (!token) return null;
  return telegramApi<T>(token, method, body);
}

interface SendOptions {
  silent?: boolean;
  replyMarkup?: unknown;
  replyTo?: number;
}

/** Send formatted text; falls back to plain text if Telegram rejects the HTML. Returns the last message id. */
export async function sendFormatted(chatId: string, markdown: string, opts: SendOptions = {}): Promise<number | null> {
  const chunks = splitForTelegram(markdown);
  if (!chunks.length) return null;
  if (chunks.length > MAX_CHUNKS) {
    const preview = chunks[0].slice(0, 1200);
    await sendText(chatId, `${preview}\n\n(The full answer is attached.)`, { silent: true });
    return sendDocument(chatId, Buffer.from(markdown, "utf-8"), "answer.md", { ...opts });
  }
  let last: number | null = null;
  for (let i = 0; i < chunks.length; i += 1) {
    const isLast = i === chunks.length - 1;
    last = await sendText(chatId, chunks[i], {
      silent: opts.silent || !isLast,
      replyMarkup: isLast ? opts.replyMarkup : undefined,
      replyTo: i === 0 ? opts.replyTo : undefined,
    });
  }
  return last;
}

async function sendText(chatId: string, markdown: string, opts: SendOptions): Promise<number | null> {
  const base: Record<string, unknown> = {
    chat_id: chatId,
    disable_web_page_preview: true,
    disable_notification: !!opts.silent,
  };
  if (opts.replyMarkup) base.reply_markup = opts.replyMarkup;
  if (opts.replyTo) base.reply_parameters = { message_id: opts.replyTo, allow_sending_without_reply: true };
  try {
    const sent = await tg<{ message_id: number }>("sendMessage", { ...base, text: markdownToTelegramHtml(markdown), parse_mode: "HTML" });
    return sent?.message_id ?? null;
  } catch (e: any) {
    if (!/parse|entit|can't|tag/i.test(String(e?.message || e))) throw e;
    const sent = await tg<{ message_id: number }>("sendMessage", { ...base, text: markdown });
    return sent?.message_id ?? null;
  }
}

export async function sendDocument(chatId: string, data: Buffer, filename: string, opts: SendOptions = {}): Promise<number | null> {
  const token = botToken();
  if (!token) return null;
  const form = new FormData();
  form.set("chat_id", chatId);
  form.set("disable_notification", opts.silent ? "true" : "false");
  form.set("document", new Blob([data]), filename);
  const response = await fetch(`https://api.telegram.org/bot${token}/sendDocument`, { method: "POST", body: form });
  const payload: any = await response.json().catch(() => null);
  if (!response.ok || payload?.ok !== true) throw new Error(payload?.description || "sendDocument failed");
  return payload.result?.message_id ?? null;
}

/** Send files named in MEDIA: lines; missing or oversized files are reported, not fatal. */
export async function sendMediaFiles(chatId: string, paths: string[]) {
  for (const path of paths) {
    try {
      if (!existsSync(path) || !statSync(path).isFile()) {
        await sendText(chatId, `(Could not attach ${basename(path)}: file not found.)`, { silent: true });
        continue;
      }
      if (statSync(path).size > 49 * 1024 * 1024) {
        await sendText(chatId, `(Could not attach ${basename(path)}: larger than Telegram's 50 MB limit.)`, { silent: true });
        continue;
      }
      await sendDocument(chatId, await readFile(path), basename(path), { silent: true });
    } catch (e: any) {
      log.warn("telegram file send failed", path, e?.message || e);
    }
  }
}

/** Save an incoming photo or document under the data dir and return its path. */
export async function downloadTelegramFile(fileId: string, preferredName: string): Promise<string> {
  const token = botToken();
  if (!token) throw new Error("Telegram is not configured");
  const file = await telegramApi<{ file_path?: string; file_size?: number }>(token, "getFile", { file_id: fileId });
  if (!file.file_path) throw new Error("Telegram did not return a file path (files over 20 MB cannot be downloaded by bots)");
  const response = await fetch(`https://api.telegram.org/file/bot${token}/${file.file_path}`);
  if (!response.ok) throw new Error(`download failed: HTTP ${response.status}`);
  const dir = join(config.dataDir, "telegram-files", String(getCurrentCompanyId()));
  await mkdir(dir, { recursive: true });
  const safe = basename(preferredName || file.file_path).replace(/[^\w.\-]+/g, "_");
  const path = join(dir, `${new Date().toISOString().replace(/[:.]/g, "-")}-${safe}`);
  await writeFile(path, Buffer.from(await response.arrayBuffer()));
  return path;
}

// ---------- live feedback ----------------------------------------------------------

/**
 * Typing indicator plus one silent status message edited in place while a run
 * works. `finish()` removes the status message so only the final answer rings.
 */
export class TelegramRunFeedback {
  private messageId: number | null = null;
  private typingTimer: NodeJS.Timeout | null = null;
  private editTimer: NodeJS.Timeout | null = null;
  private startedAt = Date.now();
  private activity = "starting";
  private lastRendered = "";
  private stopped = false;

  constructor(private chatId: string, private label = "Working") {}

  async start() {
    this.typing();
    this.typingTimer = setInterval(() => this.typing(), 4500);
    this.typingTimer.unref?.();
    try {
      this.messageId = await sendText(this.chatId, `⏳ ${this.label}…`, { silent: true });
    } catch (e: any) {
      log.warn("telegram status message failed", e?.message || e);
    }
    this.editTimer = setInterval(() => void this.render(), 12_000);
    this.editTimer.unref?.();
  }

  setActivity(activity: string | null) {
    if (activity) this.activity = activity;
  }

  private typing() {
    if (this.stopped) return;
    void tg("sendChatAction", { chat_id: this.chatId, action: "typing" }).catch(() => {});
  }

  private async render() {
    if (!this.messageId || this.stopped) return;
    const minutes = Math.floor((Date.now() - this.startedAt) / 60_000);
    const text = `⏳ ${this.label} — ${minutes < 1 ? "under a minute" : `${minutes} min`}\n${this.activity}`;
    if (text === this.lastRendered) return;
    this.lastRendered = text;
    await tg("editMessageText", { chat_id: this.chatId, message_id: this.messageId, text: text.slice(0, 900) }).catch(() => {});
  }

  async finish() {
    this.stopped = true;
    if (this.typingTimer) clearInterval(this.typingTimer);
    if (this.editTimer) clearInterval(this.editTimer);
    if (this.messageId) await tg("deleteMessage", { chat_id: this.chatId, message_id: this.messageId }).catch(() => {});
  }
}

// ---------- cards -------------------------------------------------------------------

export function inboxKeyboard(item: InboxItem): unknown | undefined {
  if (!item.actions.length) return undefined;
  const buttons = item.actions.map((action) => ({ text: action.label, callback_data: `ib:${item.id}:${action.id}`.slice(0, 64) }));
  const rows: unknown[][] = [];
  for (let i = 0; i < buttons.length; i += 2) rows.push(buttons.slice(i, i + 2));
  return { inline_keyboard: rows };
}

export function inboxCardText(item: InboxItem): string {
  const lines = [`**${item.title}**`, "", item.body];
  if (item.suggested) lines.push("", `Suggested: ${item.suggested}`);
  lines.push("", item.actions.length ? "Tap a button, or reply to this message with your answer." : "Reply to this message with your answer.");
  return lines.join("\n");
}

/** Inbox delivery over Telegram. Returns false when Telegram is not set up, so the inbox falls back to plain notifications. */
export async function deliverInboxCard(item: InboxItem, opts: { silent: boolean }): Promise<boolean> {
  const chatId = telegramChatId();
  if (!chatId || !botToken()) return false;
  const messageId = await sendFormatted(chatId, inboxCardText(item), { silent: opts.silent, replyMarkup: inboxKeyboard(item) });
  if (messageId) setInboxTelegramMessage(item.id, chatId, messageId);
  return true;
}

/** After an answer, replace the buttons with what was decided. */
export async function markCardAnswered(chatId: string, messageId: number, item: InboxItem, outcome: string) {
  const text = `${inboxCardText({ ...item, actions: [] }).split("\n\nReply to this message")[0]}\n\n✓ ${outcome}`;
  await tg("editMessageText", {
    chat_id: chatId,
    message_id: messageId,
    text: markdownToTelegramHtml(text),
    parse_mode: "HTML",
  }).catch(async () => {
    await tg("editMessageReplyMarkup", { chat_id: chatId, message_id: messageId, reply_markup: { inline_keyboard: [] } }).catch(() => {});
  });
}

// ---------- command menu ----------------------------------------------------------

export const TELEGRAM_COMMANDS: Array<{ command: string; description: string }> = [
  { command: "status", description: "What is running and what needs you" },
  { command: "inbox", description: "Questions and approvals waiting for you" },
  { command: "goals", description: "Goals with their latest verdict" },
  { command: "runs", description: "The last few runs" },
  { command: "ask", description: "Ask a department: /ask <department> <message>" },
  { command: "stop", description: "Stop the current root agent turn" },
  { command: "new", description: "Start a fresh root conversation" },
  { command: "help", description: "What this bot can do" },
];

const registeredMenus = new Set<string>();

/** Register the / menu once per bot token. */
export async function ensureTelegramCommandMenu() {
  const token = botToken();
  if (!token || registeredMenus.has(token)) return;
  registeredMenus.add(token);
  try {
    await telegramApi(token, "setMyCommands", { commands: TELEGRAM_COMMANDS });
  } catch (e: any) {
    registeredMenus.delete(token);
    log.warn("could not register Telegram command menu", e?.message || e);
  }
}
