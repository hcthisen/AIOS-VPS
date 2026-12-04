import { mkdir, writeFile, chmod } from "fs/promises";
import { join } from "path";

import { adminOnly } from "../auth";
import { config, normalizeTimeoutHours, normalizeTimezoneName, saveConfig } from "../config";
import { badRequest, conflict, Router } from "../http";
import { currentGitHubRepoFullName, ensureGitHubPushWebhook, getGithubCreds, setGithubCreds, verifyPat } from "../services/github";
import { log } from "../log";
import {
  approveTelegramPairing,
  getNotificationConfig,
  getTelegramPairingState,
  primeTelegramPairing,
  sendNotification,
  setNotificationConfig,
  syncTelegramPairing,
} from "../services/notifications";
import {
  getSystemUpdateSnapshot,
  saveSystemUpdaterConfig,
  startSystemUpdate,
  validateSystemUpdaterInput,
} from "../services/systemUpdate";
import { activeProcessCount } from "../services/executor";
import {
  getTelegramAgentStatus,
  resetTelegramAgentSession,
  saveTelegramAgentConfig,
} from "../services/telegramAgent";
import { getTelegramTranscriptionStatus } from "../services/telegramTranscription";
import { pollCurrentCompanyTelegramUpdatesOnce } from "../services/telegramUpdates";
import { normalizeTimezoneOffsetMinutes, serverTimeSnapshot } from "../services/time";
import { listCompanies } from "../services/companies";
import { withCompanyContext } from "../company-context";

function githubStatus() {
  const creds = getGithubCreds();
  return {
    connected: !!creds,
    mode: creds?.mode || null,
    username: creds?.username || null,
    hasPrivateKey: !!creds?.privateKeyPath,
  };
}

function redactNotifications() {
  const configValue = getNotificationConfig();
  if (configValue.channel === "telegram") {
    const pairing = getTelegramPairingState();
    return {
      channel: "telegram",
      chatId: configValue.chatId || null,
      paired: !!configValue.chatId,
      botName: pairing?.botName,
      botUsername: pairing?.botUsername,
    };
  }
  if (configValue.channel === "email") {
    return {
      channel: "email",
      from: configValue.from,
      to: configValue.to,
      smtpHost: configValue.smtpHost,
      smtpPort: configValue.smtpPort,
      smtpUser: configValue.smtpUser,
      secure: configValue.secure,
    };
  }
  return { channel: "none" };
}

async function saveGithubConnection(body: any) {
  const mode = String(body?.mode || "pat");
  if (mode === "pat") {
    const token = String(body?.token || "");
    if (!token) throw badRequest("token required");
    const verified = await verifyPat(token);
    if (!verified.ok) throw badRequest(`github verify failed: ${verified.error}`);
    setGithubCreds({ mode: "pat", username: verified.login, token });
    const webhooks: any[] = [];
    for (const company of listCompanies()) {
      const fullName = company.repoFullName || await withCompanyContext(company, () => currentGitHubRepoFullName(company.repoDir));
      if (!fullName) continue;
      const webhook = await withCompanyContext(company, () => ensureGitHubPushWebhook(token, fullName, {
        path: `/github/webhook/${company.slug}`,
        secret: company.webhookSecret,
      }));
      webhooks.push({ company: company.slug, fullName, webhook });
      if (webhook && !webhook.ok) log.warn(`github webhook setup failed for ${fullName}: ${webhook.error}`);
    }
    return { ok: true, mode, login: verified.login, webhooks };
  }

  if (mode !== "deploy_key") throw badRequest("unsupported github mode");
  const privateKey = String(body?.privateKey || "").trim();
  if (!privateKey.includes("PRIVATE KEY")) throw badRequest("private SSH key required");
  const keyPath = join(config.dataDir, "github_deploy_key");
  await mkdir(config.dataDir, { recursive: true });
  await writeFile(keyPath, `${privateKey}\n`, "utf-8");
  try { await chmod(keyPath, 0o600); } catch {}
  setGithubCreds({ mode: "deploy_key", privateKeyPath: keyPath });
  return { ok: true, mode };
}

async function saveNotifications(body: any) {
  const channel = String(body?.channel || "").trim();
  if (channel === "telegram") {
    const botToken = String(body?.botToken || "").trim();
    if (!botToken) throw badRequest("botToken required");
    const pairing = await primeTelegramPairing(botToken);
    setNotificationConfig({ channel: "telegram", botToken, chatId: null });
    return { ok: true, paired: false, ...pairing };
  }

  if (channel === "email") {
    const required = ["from", "to", "smtpHost", "smtpPort"];
    for (const key of required) if (!body[key]) throw badRequest(`${key} required`);
    setNotificationConfig({
      channel: "email",
      from: String(body.from),
      to: String(body.to),
      smtpHost: String(body.smtpHost),
      smtpPort: Number(body.smtpPort),
      smtpUser: body.smtpUser ? String(body.smtpUser) : undefined,
      smtpPass: body.smtpPass ? String(body.smtpPass) : undefined,
      secure: !!body.secure,
    });
    return { ok: true };
  }

  if (channel === "none") {
    setNotificationConfig({ channel: "none" });
    return { ok: true };
  }

  throw badRequest("unknown channel");
}

async function respondSystemUpdateStatus(res: any, opts: { forceCheck?: boolean; refreshIfStale?: boolean } = {}) {
  const snapshot = await getSystemUpdateSnapshot(opts);
  const active = activeProcessCount("all");
  res.json({
    ...snapshot,
    activeProcesses: active,
    canStartUpdate: snapshot.canStartUpdate && active === 0,
  });
}

export function registerSettingsRoutes(router: Router) {
  const guard = adminOnly();

  router.get("/api/settings/telegram-agent/status", async (req, res) => {
    await guard(req, res);
    res.json(await getTelegramAgentStatus());
  });

  router.post("/api/settings/telegram-agent/config", async (req, res) => {
    await guard(req, res);
    const provider = String(req.body?.provider || "").trim();
    const parsedProvider = provider === "claude-code" || provider === "codex" ? provider : undefined;
    if (provider && !parsedProvider) {
      throw badRequest("provider must be claude-code or codex");
    }
    try {
      res.json(await saveTelegramAgentConfig({
        enabled: typeof req.body?.enabled === "boolean" ? req.body.enabled : undefined,
        provider: parsedProvider,
      }));
    } catch (e: any) {
      throw badRequest(String(e?.message || e));
    }
  });

  router.post("/api/settings/telegram-agent/reset", async (req, res) => {
    await guard(req, res);
    res.json({ ok: true, ...resetTelegramAgentSession(), status: await getTelegramAgentStatus() });
  });

  router.get("/api/settings/time", async (req, res) => {
    await guard(req, res);
    res.json(serverTimeSnapshot());
  });

  router.post("/api/settings/time", async (req, res) => {
    await guard(req, res);
    const timezoneOffsetMinutes = req.body?.timezoneOffsetMinutes === undefined
      ? config.scheduler.timezoneOffsetMinutes
      : normalizeTimezoneOffsetMinutes(req.body.timezoneOffsetMinutes);
    // A named zone (e.g. Europe/Copenhagen) follows daylight saving; "" clears it.
    let timezone = config.scheduler.timezone;
    if (req.body?.timezone !== undefined) {
      const raw = String(req.body.timezone || "").trim();
      timezone = raw ? normalizeTimezoneName(raw) : null;
      if (raw && !timezone) throw badRequest(`unknown timezone: ${raw}`);
    }
    const runTimeoutHours = req.body?.runTimeoutHours === undefined
      ? config.runs.timeoutHours
      : normalizeTimeoutHours(req.body.runTimeoutHours);
    saveConfig({
      ...config,
      scheduler: {
        ...config.scheduler,
        timezoneOffsetMinutes,
        timezone,
      },
      runs: { ...config.runs, timeoutHours: runTimeoutHours },
    });
    res.json({ ok: true, ...serverTimeSnapshot() });
  });

  router.get("/api/settings/system-update/status", async (req, res) => {
    await guard(req, res);
    await respondSystemUpdateStatus(res, { refreshIfStale: true });
  });

  router.post("/api/settings/system-update/check", async (req, res) => {
    await guard(req, res);
    await respondSystemUpdateStatus(res, { forceCheck: true });
  });

  router.post("/api/settings/system-update/config", async (req, res) => {
    await guard(req, res);
    try {
      validateSystemUpdaterInput(req.body || {});
    } catch (e: any) {
      throw badRequest(String(e?.message || e));
    }
    saveSystemUpdaterConfig({
      repoUrl: req.body?.repoUrl,
      branch: req.body?.branch,
    });
    await respondSystemUpdateStatus(res, { forceCheck: true });
  });

  router.post("/api/settings/system-update/start", async (req, res) => {
    await guard(req, res);
    if (activeProcessCount("all") > 0) throw conflict("wait for active runs to finish before updating");
    try {
      await startSystemUpdate(req.actor?.email || "admin");
    } catch (e: any) {
      throw conflict(String(e?.message || e));
    }
    res.json({ ok: true });
  });

  router.get("/api/settings/github/status", async (req, res) => {
    await guard(req, res);
    res.json(githubStatus());
  });

  router.post("/api/settings/github/connect", async (req, res) => {
    await guard(req, res);
    res.json(await saveGithubConnection(req.body || {}));
  });

  router.get("/api/settings/notifications/config", async (req, res) => {
    await guard(req, res);
    res.json(redactNotifications());
  });

  router.post("/api/settings/notifications/save", async (req, res) => {
    await guard(req, res);
    res.json(await saveNotifications(req.body || {}));
  });

  router.get("/api/settings/notifications/telegram/pairing", async (req, res) => {
    await guard(req, res);
    try {
      await pollCurrentCompanyTelegramUpdatesOnce({ timeout: 0, skipIfBusy: false });
      const pairing = await syncTelegramPairing();
      res.json({ ok: true, ...pairing });
    } catch (e: any) {
      throw badRequest(String(e?.message || e));
    }
  });

  router.get("/api/settings/notifications/telegram/transcription-status", async (req, res) => {
    await guard(req, res);
    res.json(await getTelegramTranscriptionStatus());
  });

  router.post("/api/settings/notifications/telegram/approve", async (req, res) => {
    await guard(req, res);
    const chatId = String(req.body?.chatId || "").trim();
    if (!chatId) throw badRequest("chatId required");
    try {
      const candidate = approveTelegramPairing(chatId);
      res.json({ ok: true, candidate, chatId });
    } catch (e: any) {
      throw badRequest(String(e?.message || e));
    }
  });

  router.post("/api/settings/notifications/test", async (req, res) => {
    await guard(req, res);
    res.json(await sendNotification("AIOS test notification ✓", "AIOS test"));
  });
}
