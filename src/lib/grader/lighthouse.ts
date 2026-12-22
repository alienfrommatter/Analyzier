/**
 * Google's Lighthouse, run on our own worker, for when Google's online
 * PageSpeed test is unavailable (no key, quota, or no answer). Same engine,
 * mobile settings and four categories as PageSpeed; the result is normalised
 * with pagespeed.ts so the checks read it the same way.
 *
 * It is lab data from our server, not Google's: the "no Google data" grade
 * cap still applies, and the checks say where the numbers came from.
 *
 * Security: same rules as grader/browser.ts. Chromium's only network path is
 * net/egress-proxy.ts (public addresses, ports 80/443, pinned, budgets); its
 * own DNS is off and loopback goes through the proxy. Lighthouse runs on a
 * Puppeteer page that answers the proxy's per-run credentials
 * (Playwright cannot do that for a tab Lighthouse opens itself).
 *
 * Used by: grader/crawler.ts (option `lighthouse`), service/scan-service.ts.
 */
import { EgressProxy, type EgressOptions } from "../net/egress-proxy";
import { BROWSER_ARGS } from "./browser";
import { normalise } from "./pagespeed";
import type { LighthouseRun } from "./types";

export interface LighthouseRunner {
  run(url: string): Promise<LighthouseRun>;
}

export interface LighthouseProbeOptions {
  executablePath?: string;
  egress?: EgressOptions;
  timeoutMs?: number;
}

export class LighthouseProbe implements LighthouseRunner {
  constructor(private readonly o: LighthouseProbeOptions = {}) {}

  async run(url: string): Promise<LighthouseRun> {
    const out: LighthouseRun = { engine: "lighthouse", result: null, blocked: [], error: null };
    const proxy = new EgressProxy(this.o.egress);
    let browser: import("puppeteer-core").Browser | null = null;
    let timer: NodeJS.Timeout | undefined;
    try {
      const server = await proxy.start();
      const [{ chromium }, puppeteer, lighthouse, lhPkg] = await Promise.all([
        import("playwright-core"),
        import("puppeteer-core").then((m) => m.default),
        import("lighthouse").then((m) => m.default),
        import("lighthouse/package.json", { with: { type: "json" } }).then((m) => m.default as { version: string }),
      ]);
      browser = await puppeteer.launch({
        executablePath: this.o.executablePath || chromium.executablePath(),
        headless: true,
        // Chromium refuses to run as root with its sandbox on (containers often run as root).
        args: [...(process.getuid?.() === 0 ? ["--no-sandbox"] : []), `--proxy-server=${server}`, "--proxy-bypass-list=<-loopback>", ...BROWSER_ARGS],
      });
      const page = await browser.newPage();
      await page.authenticate({ username: proxy.username, password: proxy.password });
      out.engine = `lighthouse ${lhPkg.version}`;
      const work = lighthouse(
        url,
        {
          output: "json",
          logLevel: "error",
          onlyCategories: ["performance", "accessibility", "best-practices", "seo"],
          maxWaitForLoad: 30_000,
        },
        undefined,
        page,
      );
      const limit = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Lighthouse took too long.")), this.o.timeoutMs ?? 75_000);
      });
      const r = await Promise.race([work, limit]);
      const lhr = r?.lhr;
      if (!lhr) throw new Error("Lighthouse returned no result.");
      if (lhr.runtimeError) throw new Error(`Lighthouse could not test the page (${lhr.runtimeError.code}).`);
      out.result = normalise({ lighthouseResult: lhr });
    } catch (e) {
      out.error = ((e as Error).message.split("\n")[0] || "Lighthouse failed.").slice(0, 200);
    } finally {
      clearTimeout(timer);
      await browser?.close().catch(() => undefined);
      await proxy.stop();
      out.blocked = [...new Set(proxy.stats.blocked)].slice(0, 50);
    }
    return out;
  }
}
