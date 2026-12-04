import { config } from "./config";
import { log } from "./log";
import { createHttpServer, Router } from "./http";
import { sessionMiddleware } from "./auth";
import { companyMiddleware } from "./company-middleware";
import { registerHealthRoutes } from "./routes/health";
import { registerAuthRoutes } from "./routes/auth";
import { registerVpsSetupRoutes } from "./routes/vps-setup";
import { registerProviderAuthRoutes } from "./routes/provider-auth";
import { registerOnboardingRoutes } from "./routes/github";
import { registerDashboardRoutes } from "./routes/dashboard";
import { registerStorageRoutes } from "./routes/storage";
import { registerSettingsRoutes } from "./routes/settings";
import { registerGithubWebhookRoutes } from "./routes/github-webhook";
import { registerCompanyRoutes } from "./routes/companies";
import { attachTerminal } from "./terminal";
import { startHeartbeat } from "./services/heartbeat";
import { maybeServePublicObject } from "./services/publicBaseUrl";
import { reconcileSystemUpdateState } from "./services/systemUpdate";
import { startTelegramAgent } from "./services/telegramAgent";
import { startTelegramUpdates } from "./services/telegramUpdates";
import { processBacklogForDepartments, recoverInterruptedRuns, recoverOrphanedQueuedBacklogRuns } from "./services/executor";
import { listCompanies } from "./services/companies";
import { startGoalEngine } from "./services/goals";
import { registerGoalRoutes } from "./routes/goals";
import { withCompanyContext } from "./company-context";
import { initCompanyContextFallback, repairIncompleteRunnableCompanies } from "./services/companies";

async function main() {
  const router = new Router();
  router.use(sessionMiddleware);
  initCompanyContextFallback();
  router.use(companyMiddleware);

  registerHealthRoutes(router);
  registerAuthRoutes(router);
  registerVpsSetupRoutes(router);
  registerProviderAuthRoutes(router);
  registerOnboardingRoutes(router);
  registerCompanyRoutes(router);
  registerDashboardRoutes(router);
  registerGoalRoutes(router);
  registerStorageRoutes(router);
  registerSettingsRoutes(router);
  registerGithubWebhookRoutes(router);

  const server = createHttpServer(router, {
    uiDir: config.uiDir,
    onMiss: maybeServePublicObject,
  });
  attachTerminal(server);

  server.listen(config.port, config.host, () => {
    log.info(`aios listening on http://${config.host}:${config.port}`);
    log.info(`data dir: ${config.dataDir}`);
    log.info(`repo dir: ${config.repoDir}`);
    log.info(`ui dir: ${config.uiDir}`);
  });

  // Heartbeat kicks in automatically; it self-gates on setupPhase === "complete".
  await reconcileSystemUpdateState().catch((e) => log.warn("system update recovery check failed", String(e?.message || e)));
  const repairedCompanies = repairIncompleteRunnableCompanies();
  if (repairedCompanies) log.warn(`repaired ${repairedCompanies} runnable incomplete compan${repairedCompanies === 1 ? "y" : "ies"}`);
  for (const company of listCompanies()) {
    await withCompanyContext(company, async () => {
      const recoveredBacklogRuns = recoverOrphanedQueuedBacklogRuns();
      if (recoveredBacklogRuns) log.warn(`recovered ${recoveredBacklogRuns} orphaned queued backlog run(s) for ${company.slug}`);
      const interrupted = recoverInterruptedRuns();
      if (interrupted.count) {
        log.warn(`marked ${interrupted.count} interrupted run(s) as failed for ${company.slug}`);
        // Work that queued behind an interrupted run would otherwise wait for an unrelated trigger.
        await processBacklogForDepartments(interrupted.departments).catch((e) => log.warn("backlog after recovery failed", e?.message || e));
      }
    });
  }
  startGoalEngine();
  startHeartbeat();
  startTelegramUpdates();
  startTelegramAgent();

  // Graceful shutdown
  const shutdown = (sig: string) => {
    log.info(`received ${sig}; shutting down`);
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(1), 10_000).unref();
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

main().catch((e) => {
  console.error("fatal:", e);
  process.exit(1);
});
