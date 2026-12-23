/**
 * Background worker (Stack Standard §1): runs website checks and the
 * Website Watch round from the pg-boss queue in PostgreSQL.
 *   development: npm run worker
 *   production:  npm run build:worker, then node --conditions=react-server dist/worker.mjs
 * At start-up it checks that Chromium can start (sandbox on unless root) and
 * reports "browser" to Monitoring, so a server that can't run it is noticed at once.
 * Several workers can run at once; pg-boss hands each job to one of them.
 * Monitoring (when MONITORING_URL is set): "worker_heartbeat" every 5 minutes,
 * "scan_engine" healthy after a finished check, unhealthy on an unexpected failure.
 * Fairness: at most 3 checks at a time per worker, so one customer cannot
 * hold every slot (blueprint 14 §11.3).
 */
import { SCAN_QUEUE, WATCH_QUEUE } from "./lib/jobs/queue";
import { config } from "./lib/config";
import { BrowserProbe } from "./lib/grader/browser";
import { getServices } from "./lib/server/services";

async function main() {
  const s = getServices();
  const c = config();
  if (c.ANALYZER_BROWSER) {
    const t = await new BrowserProbe({ executablePath: c.ANALYZER_BROWSER_PATH || undefined }).selfTest();
    if (t.ok) console.info(`[worker] browser ok: ${t.engine}${process.getuid?.() === 0 ? " (running as root: Chromium sandbox off)" : " (sandboxed)"}`);
    else console.error(`[worker] BROWSER CANNOT START. Checks will run without the real-browser test until this is fixed: ${t.error}`);
    await s.monitoring.report("browser", t.ok ? "healthy" : "unhealthy");
  }
  const boss = await s.queue.boss();

  await boss.work<{ scanId: number }>(SCAN_QUEUE, { localConcurrency: 3, batchSize: 1 }, async ([job]) => {
    try {
      const scan = await s.scans.run(Number(job.data.scanId));
      if (scan?.status === "done" || scan?.status === "partial") await s.monitoring.report("scan_engine", "healthy");
    } catch (e) {
      // An unexpected failure (not a site that could not be reached): tell Monitoring, then let the queue retry.
      await s.monitoring.report("scan_engine", "unhealthy");
      throw e;
    }
  });

  // Every 5 minutes: check the watches that are due (hourly/daily/weekly per site).
  await boss.schedule(WATCH_QUEUE, "*/5 * * * *");
  await boss.work(WATCH_QUEUE, { batchSize: 1 }, async () => {
    const n = await s.watch.runDue(50);
    if (n) console.info(`[watch] checked ${n} site(s)`);
    // Heartbeat: the worker and its schedule are alive (metric = sites watched this round).
    await s.monitoring.report("worker_heartbeat", "healthy", n);
  });

  console.info("[worker] ready");
  const stop = async () => {
    await boss.stop({ graceful: true, timeout: 30_000 });
    process.exit(0);
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}

main().catch((e) => {
  console.error("[worker] failed to start:", e instanceof Error ? e.message : e);
  process.exit(1);
});
