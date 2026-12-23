/**
 * Background jobs (Stack Standard §1: pg-boss on the service's own PostgreSQL).
 * Services depend on the small JobQueue interface, so tests can run jobs
 * directly; production uses PgBossQueue, and src/worker.ts does the work.
 *
 * Idempotency: one scan job per scan row (singletonKey), so a retried send
 * never runs the same scan twice at once.
 */
import { PgBoss } from "pg-boss";

export const SCAN_QUEUE = "analyzer-scan";
export const WATCH_QUEUE = "analyzer-watch-tick";
/** Daily: deletes results older than the retention period (DECISION-008 §2.13). */
export const RETENTION_QUEUE = "analyzer-retention";

export interface JobQueue {
  enqueueScan(scanId: number): Promise<void>;
}

export class PgBossQueue implements JobQueue {
  private ready: Promise<PgBoss> | null = null;
  constructor(private readonly connectionString: string) {}

  /** Started lazily; the web app only sends jobs, the worker processes them. */
  boss(): Promise<PgBoss> {
    if (!this.ready) {
      this.ready = (async () => {
        const boss = new PgBoss({ connectionString: this.connectionString, schema: "pgboss" });
        boss.on("error", (e) => console.error("[jobs]", e.message)); // never log job data (may hold addresses)
        await boss.start();
        await boss.createQueue(SCAN_QUEUE, { retryLimit: 2, retryDelay: 30, retryBackoff: true, expireInSeconds: 300 });
        await boss.createQueue(WATCH_QUEUE, { retryLimit: 0, expireInSeconds: 600 });
        await boss.createQueue(RETENTION_QUEUE, { retryLimit: 1, retryDelay: 600, expireInSeconds: 3600 });
        return boss;
      })();
    }
    return this.ready;
  }

  async enqueueScan(scanId: number): Promise<void> {
    await (await this.boss()).send(SCAN_QUEUE, { scanId }, { singletonKey: `scan-${scanId}` });
  }
}
