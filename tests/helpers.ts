/**
 * Test helpers: an in-memory PostgreSQL (PGlite) with the real Drizzle
 * migrations, a fake job queue, local signing keys for service tokens,
 * and a fake website served from a map of address -> page.
 * Nothing here touches the network.
 */
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { migrate } from "drizzle-orm/pglite/migrator";
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type JWK } from "jose";
import * as schema from "@/lib/db/schema";
import type { Db } from "@/lib/db/client";
import type { FetchResult } from "@/lib/grader/types";
import type { JobQueue } from "@/lib/jobs/queue";
import { ServiceTokenVerifier } from "@/lib/auth/service-token";
import { GraderStore } from "@/lib/service/store";
import { PlanService } from "@/lib/service/plans";
import { ScanService, type CrawlerFactory } from "@/lib/service/scan-service";
import { WatchService, type WatchDeps } from "@/lib/service/watch-service";
import { SiteCrawler } from "@/lib/grader/crawler";

export async function testDb(): Promise<Db> {
  const client = new PGlite();
  const db = drizzle(client, { schema });
  await migrate(db, { migrationsFolder: "./drizzle" });
  // PGlite runs as a superuser, which skips row-level security. Account-scoped
  // work switches to this ordinary role (GraderStore tenantRole) so RLS applies,
  // as it does in production where the app never connects as a superuser.
  await client.exec(`
    create role analyzer_app nologin;
    grant usage on schema public to analyzer_app;
    grant select, insert, update, delete on all tables in schema public to analyzer_app;
    grant usage, select on all sequences in schema public to analyzer_app;
    grant execute on all functions in schema public to analyzer_app;
  `);
  return db as unknown as Db;
}

/** Records scan ids instead of queueing; tests then call scans.run(id). */
export class FakeQueue implements JobQueue {
  ids: number[] = [];
  async enqueueScan(id: number) {
    this.ids.push(id);
  }
}

export type Page = { status?: number; body?: string; headers?: Record<string, string>; ttfbMs?: number; finalUrl?: string };

/** Fetcher over a fixed map; anything missing is a 404. */
export function fakeWeb(pages: Record<string, Page>, log: string[] = []) {
  return async (url: string): Promise<FetchResult> => {
    log.push(url);
    const key = Object.keys(pages).find((k) => k === url || k.replace(/\/$/, "") === url.replace(/\/$/, ""));
    const p = key ? pages[key] : { status: 404, body: "Not found" };
    return {
      url, finalUrl: p.finalUrl ?? url, status: p.status ?? 200, ttfbMs: p.ttfbMs ?? 120, loadMs: 300,
      headers: { "content-type": "text/html; charset=utf-8", ...(p.headers ?? {}) }, body: p.body ?? "", error: p.status === 0 ? "Could not connect" : null,
    };
  };
}

export function html(title: string, inner: string, head = "") {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title><meta name="description" content="${title} - quality plumbing services in Cape Town, fast and friendly.">${head}</head>
<body><header><nav><a href="/">Home</a><a href="/services">Services</a><a href="/about">About</a><a href="/contact">Contact</a></nav></header>
<main><h1>${title}</h1>${inner}</main><footer><a href="/privacy">Privacy</a> © ${new Date().getFullYear()}</footer></body></html>`;
}

export const para = (n: number) => `<p>${"We fix leaking pipes and geysers quickly. ".repeat(n)}</p>`;

/** A small, decent website at https://example.co.za. */
export function goodSite(): Record<string, Page> {
  const b = "https://example.co.za";
  return {
    [`${b}/`]: { body: html("Example Plumbing", para(40) + `<a href="tel:+27215550100">Call us</a>`), headers: { "strict-transport-security": "max-age=31536000" } },
    [`${b}/services`]: { body: html("Our services", para(30)) },
    [`${b}/about`]: { body: html("About us", para(30)) },
    [`${b}/contact`]: { body: html("Contact", para(10)) },
    [`${b}/privacy`]: { body: html("Privacy", para(10)) },
    [`${b}/robots.txt`]: { body: "User-agent: *\nAllow: /\nSitemap: https://example.co.za/sitemap.xml", headers: { "content-type": "text/plain" } },
    [`${b}/sitemap.xml`]: { body: `<?xml version="1.0"?><urlset><url><loc>${b}/</loc></url></urlset>`, headers: { "content-type": "application/xml" } },
    [`http://example.co.za/`]: { finalUrl: `${b}/` },
  };
}

export function crawlerFactory(pages: Record<string, Page>, log: string[] = []): CrawlerFactory {
  return (max) => new SiteCrawler({ maxPages: max, fetcher: fakeWeb(pages, log) });
}

export async function services(pages: Record<string, Page> = goodSite(), opts: { freeScanLimit?: number; watch?: WatchDeps } = {}) {
  const db = await testDb();
  const store = new GraderStore(db, { tenantRole: "analyzer_app" });
  const queue = new FakeQueue();
  const crawlers = crawlerFactory(pages);
  const watchDeps = opts.watch ?? { fetcher: fakeWeb(pages), certDays: async () => 90 };
  /** Same wiring as server/services.ts: services bound to a (scoped) store. */
  const scoped = (st: GraderStore) => {
    const plans = new PlanService(st, { freeScanLimit: opts.freeScanLimit ?? 10 });
    return { store: st, plans, scans: new ScanService(st, plans, crawlers, queue), watch: new WatchService(st, plans, watchDeps) };
  };
  const { plans, scans } = scoped(store);
  return { db, store, plans, queue, scans, scoped };
}

/** Local RS256 keys standing in for Core's JWKS. */
export async function tokenKit() {
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const jwk: JWK = { ...(await exportJWK(publicKey)), kid: "test", alg: "RS256", use: "sig" };
  const verifier = new ServiceTokenVerifier(createLocalJWKSet({ keys: [jwk] }), "https://core.test");
  const sign = async (claims: Record<string, unknown>, opts: { exp?: string; iss?: string; key?: CryptoKey } = {}) => {
    let j = new SignJWT(claims).setProtectedHeader({ alg: "RS256", kid: "test" }).setIssuedAt().setExpirationTime(opts.exp ?? "5m");
    if (opts.iss !== undefined) j = j.setIssuer(opts.iss);
    return `Bearer ${await j.sign(opts.key ?? privateKey)}`;
  };
  return { verifier, sign };
}
