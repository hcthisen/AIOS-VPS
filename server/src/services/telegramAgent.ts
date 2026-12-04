import { db, kvGet, kvSet } from "../db";
import { getCurrentCompanyId, withCompanyContext } from "../company-context";
import { log } from "../log";
import { expireStaleClaims, getClaim, releaseClaimsForRun } from "./claims";
import { Provider, ProviderConversationResult, killRun, startRun } from "./executor";
import { getNotificationConfig, getTelegramPairingState, pickTelegramMessage, sendTelegramMessage, TelegramUpdate } from "./notifications";
import { displayProvider, getProviderAvailability, isProviderAuthorized } from "./providerAvailability";
import { getRun, runEvents, Run } from "./runs";
import { listCompanies } from "./companies";
import {
  telegramVoiceTranscriptionErrorMessage,
  transcribeTelegramVoice,
} from "./telegramTranscription";
import {
  TelegramRunFeedback, TELEGRAM_COMMANDS, deliverInboxCard, downloadTelegramFile, ensureTelegramCommandMenu,
  extractMediaPaths, inboxCardText, inboxKeyboard, markCardAnswered, sendFormatted, sendMediaFiles, tg,
} from "./telegramUi";
import { answerInboxItem, countOpenInbox, findInboxItemByTelegramMessage, getInboxItem, listInbox, setInboxDelivery } from "./inbox";
import { describeActivity } from "./runStream";
import { listDepartments, ROOT_DEPARTMENT_NAME } from "./departments";

type TelegramAgentMessageStatus = "queued" | "running" | "succeeded" | "failed" | "canceled";

interface TelegramAgentConfig {
  enabled: boolean;
  provider: Provider;
  sessionId: string | null;
  offset: number | null;
  resetGeneration: number;
  updatedAt: number;
}

export interface TelegramAgentMessage {
  id: number;
  update_id: number;
  chat_id: string;
  text: string;
  status: TelegramAgentMessageStatus;
  run_id: string | null;
  provider: Provider | null;
  session_id: string | null;
  received_at: number;
  started_at: number | null;
  finished_at: number | null;
  error: string | null;
}

const CONFIG_KEY = "telegram.rootAgent.config";
const DEFAULT_CONFIG: TelegramAgentConfig = {
  enabled: false,
  provider: "claude-code",
  sessionId: null,
  offset: null,
  resetGeneration: 0,
  updatedAt: 0,
};

let pollTimer: NodeJS.Timeout | null = null;
const dispatchingByCompany = new Map<number, Promise<void>>();
let voiceTranscriber: typeof transcribeTelegramVoice = transcribeTelegramVoice;

function scopedKey(key: string): string {
  return `company.${getCurrentCompanyId()}.${key}`;
}

export function getTelegramAgentConfig(): TelegramAgentConfig {
  const raw = kvGet(scopedKey(CONFIG_KEY)) || (getCurrentCompanyId() === 1 ? kvGet(CONFIG_KEY) : null);
  if (!raw) return { ...DEFAULT_CONFIG };
  try {
    const parsed = JSON.parse(raw);
    const provider = parsed?.provider === "codex" ? "codex" : "claude-code";
    return {
      enabled: !!parsed?.enabled,
      provider,
      sessionId: typeof parsed?.sessionId === "string" && parsed.sessionId.trim() ? parsed.sessionId : null,
      offset: Number.isFinite(parsed?.offset) ? Number(parsed.offset) : null,
      resetGeneration: Number.isFinite(parsed?.resetGeneration) ? Number(parsed.resetGeneration) : 0,
      updatedAt: Number.isFinite(parsed?.updatedAt) ? Number(parsed.updatedAt) : 0,
    };
  } catch {
    return { ...DEFAULT_CONFIG };
  }
}

function setTelegramAgentConfig(config: TelegramAgentConfig) {
  kvSet(scopedKey(CONFIG_KEY), JSON.stringify({ ...config, updatedAt: Date.now() }));
}

export async function saveTelegramAgentConfig(input: { enabled?: boolean; provider?: Provider }) {
  const current = getTelegramAgentConfig();
  const nextProvider = input.provider || current.provider;
  if (input.provider && !(await isProviderAuthorized(input.provider))) {
    throw new Error(`${displayProvider(input.provider)} is not authorized`);
  }
  if (input.enabled === true && !(await isProviderAuthorized(nextProvider))) {
    throw new Error(`${displayProvider(nextProvider)} is not authorized`);
  }
  const providerChanged = nextProvider !== current.provider;
  const next: TelegramAgentConfig = {
    ...current,
    enabled: typeof input.enabled === "boolean" ? input.enabled : current.enabled,
    provider: nextProvider,
    sessionId: providerChanged ? null : current.sessionId,
    resetGeneration: providerChanged ? current.resetGeneration + 1 : current.resetGeneration,
  };
  setTelegramAgentConfig(next);
  return getTelegramAgentStatus();
}

export async function getTelegramAgentStatus() {
  const config = getTelegramAgentConfig();
  const notification = getNotificationConfig();
  const pairing = getTelegramPairingState();
  const chatId = notification.channel === "telegram" ? notification.chatId || null : null;
  const queued = countMessages("queued");
  const running = countMessages("running");
  const active = getActiveTelegramRun();
  const providers = await getProviderAvailability();
  return {
    enabled: config.enabled,
    provider: config.provider,
    providerAuthorized: providers[config.provider],
    providers: {
      claudeCode: { authorized: providers["claude-code"] },
      codex: { authorized: providers.codex },
    },
    sessionId: config.sessionId,
    paired: !!chatId,
    chatId,
    botUsername: pairing?.botUsername || null,
    queued,
    running,
    activeRunId: active?.id || null,
    resetGeneration: config.resetGeneration,
  };
}

export function isTelegramAgentConfiguredForCurrentCompany(): boolean {
  const config = getTelegramAgentConfig();
  const notification = getNotificationConfig();
  return !!config.enabled && notification.channel === "telegram" && !!notification.botToken && !!notification.chatId;
}

export function resetTelegramAgentSession(): { killed: number; canceled: number; sessionId: null } {
  const current = getTelegramAgentConfig();
  const runIds = activeTelegramRunIds();
  let killed = 0;
  for (const runId of runIds) {
    if (killRun(runId)) killed += 1;
  }
  const canceled = db.prepare(`
    UPDATE telegram_agent_messages
    SET status = 'canceled', finished_at = ?, error = 'session reset from dashboard'
    WHERE company_id = ? AND status IN ('queued', 'running')
  `).run(Date.now(), getCurrentCompanyId()).changes;
  setTelegramAgentConfig({
    ...current,
    sessionId: null,
    resetGeneration: current.resetGeneration + 1,
  });
  return { killed, canceled: Number(canceled), sessionId: null };
}

export function enqueueTelegramAgentMessage(input: { updateId: number; chatId: string; text: string }): boolean {
  const text = input.text.trim();
  if (!text) return false;
  const result = db.prepare(`
    INSERT OR IGNORE INTO telegram_agent_messages(company_id, update_id, chat_id, text, status, received_at)
    VALUES(?, ?, ?, ?, 'queued', ?)
  `).run(getCurrentCompanyId(), input.updateId, input.chatId, text, Date.now());
  return result.changes > 0;
}

export function setTelegramVoiceTranscriberForTests(transcriber: typeof transcribeTelegramVoice | null) {
  voiceTranscriber = transcriber || transcribeTelegramVoice;
}

function recentOwnerContext(): string {
  try {
    const since = Date.now() - 48 * 60 * 60 * 1000;
    const notifications = db.prepare(`
      SELECT title, source_scope, created_at FROM owner_notifications
      WHERE company_id = ? AND created_at >= ? ORDER BY created_at DESC LIMIT 5
    `).all(getCurrentCompanyId(), since) as Array<{ title: string; source_scope: string; created_at: number }>;
    const open = listInbox({ status: "open", limit: 5 });
    const lines: string[] = [];
    if (notifications.length) {
      lines.push("Notifications AIOS sent the owner in the last 48 hours (they may be replying to one):");
      for (const note of notifications) lines.push(`- ${new Date(note.created_at).toISOString().slice(0, 16)} [${note.source_scope}] ${note.title}`);
    }
    if (open.length) {
      lines.push("Open items waiting for the owner:");
      for (const item of open) lines.push(`- [${item.scope}] ${item.title}`);
    }
    return lines.join("\n");
  } catch {
    return "";
  }
}

export function buildTelegramRootPrompt(messages: TelegramAgentMessage[]): string {
  const body = messages
    .map((message, index) => `Message ${index + 1} (${new Date(message.received_at).toISOString()}):\n${message.text}`)
    .join("\n\n");
  const context = recentOwnerContext();
  return [
    "You were woken up because the owner sent a Telegram chat message to the AIOS Root agent.",
    "You are running from the AIOS repository root and should inspect root files and department folders directly when needed.",
    "For cross-department questions, read the relevant department folders such as */goals/, */cron/, and aios.yaml before answering.",
    "Do not claim you lack workspace or department access unless an actual tool/file operation fails; if it fails, include the exact error briefly.",
    "Reply directly to the owner in a Telegram-friendly chat style: concise, useful, and conversational.",
    "Do not dump raw logs unless the owner explicitly asks for them. If you changed files or started work, summarize the outcome and any next step.",
    "To send the owner a file, put a line `MEDIA: /absolute/path` in your reply; AIOS attaches it. Attachments the owner sent are saved on disk and their paths appear in the message.",
    context ? `\n${context}` : "",
    "",
    "Message from owner via Telegram:",
    body,
    "",
  ].join("\n");
}

export function startTelegramAgent() {
  if (pollTimer) return;
  setInboxDelivery(deliverInboxCard);
  for (const company of listCompanies()) {
    withCompanyContext(company, () => recoverInterruptedMessages());
  }
  scheduleDispatch(500);
}

export function stopTelegramAgent() {
  if (pollTimer) clearTimeout(pollTimer);
  pollTimer = null;
}

function scheduleDispatch(delayMs: number) {
  pollTimer = setTimeout(() => {
    void dispatchLoop();
  }, delayMs);
  pollTimer.unref?.();
}

function dispatchLoop() {
  try {
    for (const company of listCompanies()) {
      const dispatch = withCompanyContext(company, () => dispatchTelegramAgentQueue());
      void dispatch.catch((e: any) => {
        log.warn(`telegram root agent dispatch failed for ${company.slug}`, e?.message || e);
      });
    }
    scheduleDispatch(2_000);
  } catch (e: any) {
    log.warn("telegram root agent dispatch failed", e?.message || e);
    scheduleDispatch(5_000);
  }
}

const lastBusyAck = new Map<number, number>();

export async function processTelegramAgentUpdates(updates: TelegramUpdate[]) {
  const agentConfig = getTelegramAgentConfig();
  const notification = getNotificationConfig();
  if (notification.channel !== "telegram" || !notification.chatId) return;
  const pairedChat = String(notification.chatId);
  if (updates.length) await ensureTelegramCommandMenu();

  for (const update of updates) {
    try {
      if (update.callback_query) {
        await handleCallbackQuery(update.callback_query, pairedChat);
        continue;
      }
      const message = pickTelegramMessage(update);
      const chatId = message?.chat?.id ? String(message.chat.id) : "";
      if (chatId !== pairedChat || !message) continue;
      const text = typeof message.text === "string" ? message.text : typeof message.caption === "string" ? message.caption : "";

      // A reply to a card answers that card.
      const repliedTo = message.reply_to_message?.message_id;
      if (repliedTo && text.trim()) {
        const item = findInboxItemByTelegramMessage(chatId, repliedTo);
        if (item && item.status === "open") {
          const answered = await answerInboxItem(item.id, { text });
          await markCardAnswered(chatId, repliedTo, item, answered.message);
          await sendFormatted(chatId, answered.message);
          continue;
        }
      }

      // Only known commands; a pasted path such as /home/aios/... goes to the agent.
      if (typeof message.text === "string" && isKnownCommand(message.text)) {
        await handleCommand(message.text.trim(), chatId);
        continue;
      }

      if (!agentConfig.enabled) continue;
      if (telegramAgentMessageExists(update.update_id)) continue;

      let content = text;
      const attachments = await saveAttachments(message, chatId);
      if (attachments.length) content = `${content}${content ? "\n\n" : ""}${attachments.map((path) => `[Attachment saved at ${path}]`).join("\n")}`;

      const voiceFileId = typeof message.voice?.file_id === "string" ? message.voice.file_id.trim() : "";
      if (!content.trim() && voiceFileId) {
        try {
          const transcript = await voiceTranscriber({ botToken: notification.botToken, fileId: voiceFileId });
          content = `[Voice message transcript]\n${transcript}`;
        } catch (e: any) {
          await sendTelegramReply(chatId, telegramVoiceTranscriptionErrorMessage(e));
          continue;
        }
      }
      if (!content.trim()) continue;

      const quoted = typeof message.reply_to_message?.text === "string" ? message.reply_to_message.text.trim() : "";
      if (quoted) content = `[Replying to: "${quoted.slice(0, 600)}"]\n${content}`;

      if (enqueueTelegramAgentMessage({ updateId: update.update_id, chatId, text: content })) {
        await acknowledgeIfBusy(chatId);
      }
    } catch (e: any) {
      log.warn("telegram update handling failed", update.update_id, e?.message || e);
    }
  }
}

const KNOWN_COMMANDS = new Set(["start", ...TELEGRAM_COMMANDS.map((entry) => entry.command)]);

function isKnownCommand(text: string): boolean {
  const match = text.trim().match(/^\/([a-z_]+)(?:@\w+)?(?:\s|$)/i);
  return !!match && KNOWN_COMMANDS.has(match[1].toLowerCase());
}

async function saveAttachments(message: any, chatId: string): Promise<string[]> {
  const files: Array<{ id: string; name: string }> = [];
  if (Array.isArray(message.photo) && message.photo.length) {
    const largest = message.photo[message.photo.length - 1];
    if (largest?.file_id) files.push({ id: largest.file_id, name: "photo.jpg" });
  }
  if (message.document?.file_id) files.push({ id: message.document.file_id, name: message.document.file_name || "document" });
  const paths: string[] = [];
  for (const file of files) {
    try {
      paths.push(await downloadTelegramFile(file.id, file.name));
    } catch (e: any) {
      await sendTelegramReply(chatId, `Could not save the attachment: ${e?.message || e}`);
    }
  }
  return paths;
}

/** Say "got it" once when a message arrives while the agent is still working. */
async function acknowledgeIfBusy(chatId: string) {
  if (!getActiveTelegramRun()) return;
  const companyId = getCurrentCompanyId();
  const last = lastBusyAck.get(companyId) || 0;
  if (Date.now() - last < 30_000) return;
  lastBusyAck.set(companyId, Date.now());
  await sendFormatted(chatId, "Got it. I'll pick this up as soon as the current turn finishes.", { silent: true }).catch(() => {});
}

async function handleCallbackQuery(query: any, pairedChat: string) {
  const chatId = query?.message?.chat?.id ? String(query.message.chat.id) : "";
  const data = String(query?.data || "");
  const answerToast = (text: string) => tg("answerCallbackQuery", { callback_query_id: query.id, text: text.slice(0, 190) }).catch(() => {});
  if (chatId !== pairedChat) {
    await answerToast("Not allowed from this chat.");
    return;
  }
  const match = data.match(/^ib:(\d+):(.+)$/);
  if (!match) {
    await answerToast("This button has expired.");
    return;
  }
  const item = getInboxItem(Number(match[1]));
  if (!item) {
    await answerToast("This item no longer exists.");
    return;
  }
  if (item.status !== "open") {
    await answerToast("Already answered.");
    await markCardAnswered(chatId, query.message.message_id, item, item.answer || "answered");
    return;
  }
  // Telegram expects an answer within seconds; acknowledge first, then do the work.
  await answerToast("Got it");
  try {
    const result = await answerInboxItem(item.id, { action: match[2] });
    await markCardAnswered(chatId, query.message.message_id, item, result.message);
  } catch (e: any) {
    await sendFormatted(chatId, `Could not apply that: ${e?.message || e}`, { silent: true }).catch(() => {});
  }
}

async function handleCommand(text: string, chatId: string) {
  const [rawCommand, ...rest] = text.split(/\s+/);
  const command = rawCommand.slice(1).split("@")[0].toLowerCase();
  const args = rest.join(" ").trim();
  if (command === "start" || command === "help") {
    await sendFormatted(chatId, [
      "**AIOS**",
      "Write to talk to the Root agent. Send files or voice notes and they are passed along.",
      "",
      ...TELEGRAM_COMMANDS.map((entry) => `/${entry.command} — ${entry.description}`),
    ].join("\n"));
    return;
  }
  if (command === "new") {
    const reset = resetTelegramAgentSession();
    await sendFormatted(chatId, `Started a fresh conversation${reset.killed ? " and stopped the running turn" : ""}.`);
    return;
  }
  if (command === "stop") {
    const active = getActiveTelegramRun();
    if (!active) {
      await sendFormatted(chatId, "Nothing is running right now.");
      return;
    }
    killRun(active.id);
    await sendFormatted(chatId, "Stopping the current turn.");
    return;
  }
  if (command === "status") {
    await sendFormatted(chatId, statusText());
    return;
  }
  if (command === "inbox") {
    const items = listInbox({ status: "open", limit: 10 });
    if (!items.length) {
      await sendFormatted(chatId, "Nothing is waiting for you.");
      return;
    }
    for (const item of items) {
      const messageId = await sendFormatted(chatId, inboxCardText(item), { silent: true, replyMarkup: inboxKeyboard(item) });
      if (messageId) db.prepare("UPDATE inbox_items SET telegram_chat_id = ?, telegram_message_id = ? WHERE company_id = ? AND id = ?").run(chatId, messageId, getCurrentCompanyId(), item.id);
    }
    return;
  }
  if (command === "goals") {
    await sendFormatted(chatId, await goalsText());
    return;
  }
  if (command === "runs") {
    await sendFormatted(chatId, runsText());
    return;
  }
  if (command === "ask") {
    await askDepartment(chatId, args);
    return;
  }
  await sendFormatted(chatId, `Unknown command /${command}. Try /help.`);
}

function statusText(): string {
  const running = db.prepare("SELECT department, trigger, started_at FROM runs WHERE company_id = ? AND status = 'running' ORDER BY started_at").all(getCurrentCompanyId()) as Array<any>;
  const queued = Number((db.prepare("SELECT COUNT(*) AS c FROM runs WHERE company_id = ? AND status = 'queued'").get(getCurrentCompanyId()) as any)?.c || 0);
  const open = countOpenInbox();
  const lines = ["**Status**"];
  if (running.length) {
    lines.push("Running:");
    for (const run of running) lines.push(`• ${run.department}: ${run.trigger} (${Math.max(1, Math.round((Date.now() - run.started_at) / 60_000))} min)`);
  } else {
    lines.push("Nothing running.");
  }
  if (queued) lines.push(`Queued: ${queued}`);
  lines.push(open ? `Waiting for you: ${open} (see /inbox)` : "Nothing waiting for you.");
  return lines.join("\n");
}

async function goalsText(): Promise<string> {
  const { listGoalBoard } = await import("./goals");
  const goals = await listGoalBoard();
  if (!goals.length) return "No goals yet.";
  const lines = ["**Goals**"];
  for (const goal of goals) {
    const total = goal.contract?.milestones.length || 0;
    const progress = total ? ` ${goal.milestonesDone.length}/${total}` : "";
    const verdict = goal.runtime.last_verdict ? ` · ${goal.runtime.last_verdict.replace("_", " ")}` : "";
    lines.push(`• ${goal.relPath}: ${goal.status}${progress}${verdict}${goal.runtime.last_summary ? `\n  ${goal.runtime.last_summary}` : ""}`);
  }
  return lines.join("\n");
}

function runsText(): string {
  const runs = db.prepare(`
    SELECT department, trigger, status, outcome, summary, started_at FROM runs
    WHERE company_id = ? ORDER BY started_at DESC LIMIT 6
  `).all(getCurrentCompanyId()) as Array<any>;
  if (!runs.length) return "No runs yet.";
  return ["**Last runs**", ...runs.map((run) => `• ${new Date(run.started_at).toISOString().slice(5, 16).replace("T", " ")} ${run.department} ${run.status}${run.outcome ? ` (${run.outcome})` : ""}${run.summary ? `: ${run.summary}` : ""}`)].join("\n");
}

/** `/ask <department> <message>`: a one-off run in that department's folder, answered here. */
async function askDepartment(chatId: string, args: string) {
  const [department, ...words] = args.split(/\s+/);
  const question = words.join(" ").trim();
  const departments = (await listDepartments()).map((dept) => dept.name);
  if (!department || !question) {
    await sendFormatted(chatId, `Usage: /ask <department> <message>\nDepartments: ${[ROOT_DEPARTMENT_NAME, ...departments].join(", ")}`);
    return;
  }
  if (department !== ROOT_DEPARTMENT_NAME && !departments.includes(department)) {
    await sendFormatted(chatId, `Unknown department "${department}". Departments: ${departments.join(", ")}`);
    return;
  }
  const config = getTelegramAgentConfig();
  const provider = (await isProviderAuthorized(config.provider)) ? config.provider : (config.provider === "codex" ? "claude-code" : "codex");
  const result = await startRun({
    departments: [department],
    trigger: `telegram:ask:${department}`,
    prompt: [
      `The owner asked this department a question over Telegram. You are running in the ${department} folder.`,
      "Answer in a concise, Telegram-friendly way. To send a file, add a line `MEDIA: /absolute/path`.",
      "",
      question,
    ].join("\n"),
    provider,
    kind: "chat",
  });
  if (!result.accepted && !result.queued) {
    await sendFormatted(chatId, `Could not start: ${result.reason || "unknown reason"}`);
    return;
  }
  void followRunInTelegram(chatId, result.run.id, `Asking ${department}`, result.queued ? "queued behind another run" : undefined)
    .catch((e) => log.warn("telegram ask follow-up failed", e?.message || e));
}

/** Status bubble and typing while a run works, then the formatted answer. */
async function followRunInTelegram(chatId: string, runId: string, label: string, initialActivity?: string) {
  const feedback = new TelegramRunFeedback(chatId, label);
  await feedback.start();
  if (initialActivity) feedback.setActivity(initialActivity);
  const onEvent = (payload: any) => {
    if (payload?.runId === runId) feedback.setActivity(describeActivity(payload.event));
  };
  runEvents.on("run.event", onEvent);
  try {
    const finished = await waitForRunFinished(runId);
    if (finished.run.status === "succeeded") await sendTelegramReply(chatId, finished.conversation?.finalMessage || "Done.");
    else await sendTelegramReply(chatId, `That did not finish: ${finished.run.error || finished.run.status}`);
  } finally {
    runEvents.off("run.event", onEvent);
    await feedback.finish();
  }
}

export async function dispatchTelegramAgentQueue() {
  const companyId = getCurrentCompanyId();
  const existing = dispatchingByCompany.get(companyId);
  if (existing) return;

  const dispatch = doDispatchTelegramAgentQueue().finally(() => {
    dispatchingByCompany.delete(companyId);
  });
  dispatchingByCompany.set(companyId, dispatch);
  await dispatch;
}

async function doDispatchTelegramAgentQueue() {
  while (true) {
    const config = getTelegramAgentConfig();
    const notification = getNotificationConfig();
    if (!config.enabled || notification.channel !== "telegram" || !notification.chatId) return;
    if (rootClaimBlocksTelegramDispatch()) return;

    const messages = queuedMessages();
    if (!messages.length) return;

    const generation = config.resetGeneration;
    if (!(await isProviderAuthorized(config.provider))) {
      markMessagesFinished(messages, "failed", config.sessionId, `${displayProvider(config.provider)} is not authorized`);
      await sendTelegramReply(notification.chatId, `${displayProvider(config.provider)} is not authorized in AIOS. Open Settings and connect or select an authorized operator.`);
      return;
    }
    const prompt = buildTelegramRootPrompt(messages);
    const result = await startRun({
      departments: ["_root"],
      trigger: "telegram:root",
      prompt,
      provider: config.provider,
      queueIfBusy: false,
      conversation: {
        source: "telegram",
        sessionId: config.sessionId,
      },
    });

    if (!result.accepted) return;

    markMessagesRunning(messages, result.run.id, config.provider, config.sessionId);
    const feedback = new TelegramRunFeedback(notification.chatId, "Working");
    await feedback.start();
    const runId = result.run.id;
    const onEvent = (payload: any) => {
      if (payload?.runId === runId) feedback.setActivity(describeActivity(payload.event));
    };
    runEvents.on("run.event", onEvent);
    let finished: { run: Run; conversation: ProviderConversationResult | null };
    try {
      finished = await waitForRunFinished(runId);
    } finally {
      runEvents.off("run.event", onEvent);
      await feedback.finish();
    }
    const latest = getTelegramAgentConfig();
    if (latest.resetGeneration !== generation) return;

    const run = finished.run;
    const conversation = finished.conversation;
    if (run.status === "succeeded" && conversation?.sessionId) {
      setTelegramAgentConfig({ ...latest, sessionId: conversation.sessionId });
    }

    if (run.status === "succeeded") {
      markMessagesFinished(messages, "succeeded", conversation?.sessionId || latest.sessionId, null);
      await sendTelegramReply(notification.chatId, conversation?.finalMessage || "Done.");
    } else {
      const error = run.error || `run ${run.status}`;
      markMessagesFinished(messages, "failed", latest.sessionId, error);
      await sendTelegramReply(notification.chatId, `The Root agent did not finish successfully: ${error}`);
    }
  }
}

function rootClaimBlocksTelegramDispatch(): boolean {
  expireStaleClaims();
  const claim = getClaim("_root");
  if (!claim) return false;

  const run = getRun(claim.run_id);
  if (run && (run.status === "queued" || run.status === "running")) return true;

  releaseClaimsForRun(claim.run_id);
  log.warn("released stale Telegram root claim", claim.run_id);
  return false;
}

function queuedMessages(): TelegramAgentMessage[] {
  return db.prepare(`
    SELECT * FROM telegram_agent_messages
    WHERE company_id = ? AND status = 'queued'
    ORDER BY id ASC
  `).all(getCurrentCompanyId()) as TelegramAgentMessage[];
}

function markMessagesRunning(messages: TelegramAgentMessage[], runId: string, provider: Provider, sessionId: string | null) {
  const ids = messages.map((message) => message.id);
  if (!ids.length) return;
  const placeholders = ids.map(() => "?").join(",");
  db.prepare(`
    UPDATE telegram_agent_messages
    SET status = 'running', run_id = ?, provider = ?, session_id = ?, started_at = ?
    WHERE company_id = ? AND id IN (${placeholders})
  `).run(runId, provider, sessionId, Date.now(), getCurrentCompanyId(), ...ids);
}

function markMessagesFinished(messages: TelegramAgentMessage[], status: "succeeded" | "failed", sessionId: string | null, error: string | null) {
  const ids = messages.map((message) => message.id);
  if (!ids.length) return;
  const placeholders = ids.map(() => "?").join(",");
  db.prepare(`
    UPDATE telegram_agent_messages
    SET status = ?, session_id = ?, finished_at = ?, error = ?
    WHERE company_id = ? AND id IN (${placeholders})
  `).run(status, sessionId, Date.now(), error, getCurrentCompanyId(), ...ids);
}

function countMessages(status: TelegramAgentMessageStatus): number {
  const row = db.prepare("SELECT COUNT(*) AS count FROM telegram_agent_messages WHERE company_id = ? AND status = ?").get(getCurrentCompanyId(), status) as { count: number };
  return Number(row.count || 0);
}

function telegramAgentMessageExists(updateId: number): boolean {
  const row = db.prepare("SELECT 1 FROM telegram_agent_messages WHERE company_id = ? AND update_id = ?").get(getCurrentCompanyId(), updateId);
  return !!row;
}

function activeTelegramRunIds(): string[] {
  const rows = db.prepare(`
    SELECT DISTINCT run_id AS runId FROM telegram_agent_messages
    WHERE company_id = ? AND status = 'running' AND run_id IS NOT NULL
  `).all(getCurrentCompanyId()) as Array<{ runId: string }>;
  return rows.map((row) => row.runId).filter(Boolean);
}

function getActiveTelegramRun(): Run | null {
  for (const runId of activeTelegramRunIds()) {
    const run = getRun(runId);
    if (run && (run.status === "running" || run.status === "queued")) return run;
  }
  return null;
}

function recoverInterruptedMessages() {
  db.prepare(`
    UPDATE telegram_agent_messages
    SET status = 'queued', run_id = NULL, started_at = NULL, error = 'recovered after server restart'
    WHERE company_id = ? AND status = 'running'
  `).run(getCurrentCompanyId());
}

function waitForRunFinished(runId: string): Promise<{ run: Run; conversation: ProviderConversationResult | null }> {
  const existing = getRun(runId);
  if (existing && !["queued", "running"].includes(existing.status)) {
    return Promise.resolve({ run: existing, conversation: null });
  }
  return new Promise((resolve) => {
    const done = (conversation: ProviderConversationResult | null) => {
      runEvents.off("run.finished", onFinished);
      runEvents.off("run.updated", onUpdated);
      resolve({ run: getRun(runId)!, conversation });
    };
    const onFinished = (payload: any) => {
      if (payload?.runId === runId) done(payload.conversation || null);
    };
    // A queued run can be canceled before it starts (pause, login, update) without a finished event.
    const onUpdated = (payload: any) => {
      if (payload?.id === runId && payload.patch?.status === "canceled") done(null);
    };
    runEvents.on("run.finished", onFinished);
    runEvents.on("run.updated", onUpdated);
  });
}

async function sendTelegramReply(chatId: string, text: string) {
  const { text: body, media } = extractMediaPaths(text || "");
  try {
    if (body) await sendFormatted(chatId, body);
    else if (!media.length) await sendFormatted(chatId, "Done.");
    if (media.length) await sendMediaFiles(chatId, media);
  } catch (e: any) {
    log.warn("telegram root agent reply failed", e?.message || e);
    const sent = await sendTelegramMessage(chatId, (body || "Done.").slice(0, 3900));
    if (!sent.ok) log.warn("telegram plain reply failed", sent.error || "unknown error");
  }
}
