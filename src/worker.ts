/**
 * Background worker (Stack Standard §1): runs website checks and the
 * Website Watch round from the pg-boss queue in PostgreSQL.
 *   development: npm run worker      production: node dist/worker.js
 * Several workers can run at once; pg-boss hands each job to one of them.
 * Fairness: at most 3 checks at a time per worker, so one customer cannot
 * hold every slot (blueprint 14 §11.3).
 */
import { SCAN_QUEUE, WATCH_QUEUE } from "./lib/jobs/queue";
import { getServices } from "./lib/server/services";

async function main() {
  const s = getServices();
  const boss = await s.queue.boss();

  await boss.work<{ scanId: number }>(SCAN_QUEUE, { localConcurrency: 3, batchSize: 1 }, async ([job]) => {
    await s.scans.run(Number(job.data.scanId));
  });

  // Every 5 minutes: check the watches that are due (hourly/daily/weekly per site).
  await boss.schedule(WATCH_QUEUE, "*/5 * * * *");
  await boss.work(WATCH_QUEUE, { batchSize: 1 }, async () => {
    const n = await s.watch.runDue(50);
    if (n) console.info(`[watch] checked ${n} site(s)`);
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
