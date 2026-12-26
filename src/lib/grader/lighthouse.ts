/**
 * Google's Lighthouse, run on our own worker, for when Google's online
 * PageSpeed test is unavailable (no key, quota, or no answer). Same engine and
 * four categories as PageSpeed: first with Google's phone settings, then, if the
 * check still has time (`desktopDeadline`), with Google's desktop settings
 * (lighthouse's own desktopConfig), in the same browser. Results are normalised
 * with pagespeed.ts so the checks read them the same way.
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
 * Browser binary: Playwright's chrome-headless-shell, the same build Playwright's own
 * headless runs use. Full Chrome, even headless, still calls Google on its own:
 * CI caught it reaching accounts.google.com (sign-in), android.clients.google.com (push
 * messaging check-in) and www.google.com through the proxy, on every run. The shell
 * has none of those services. Full Chrome is only a fallback if the shell is missing.
 *
 * Used by: grader/crawler.ts (option `lighthouse`), service/scan-service.ts.
 */
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { EgressProxy, type EgressOptions } from "../net/egress-proxy";
import { BROWSER_ARGS } from "./browser";
import { normalise } from "./pagespeed";
import type { LighthouseRun } from "./types";

export interface LighthouseRunOptions {
  /** Epoch ms: run the desktop test too, only if it can start 20 s before this and finish by it. */
  desktopDeadline?: number;
}

export interface LighthouseRunner {
  run(url: string, opts?: LighthouseRunOptions): Promise<LighthouseRun>;
}

/** The desktop test must be able to start this long before the deadline. */
const DESKTOP_MIN_MS = 20_000;
/** At most this long for the desktop test. */
const DESKTOP_MAX_MS = 60_000;

export interface LighthouseProbeOptions {
  executablePath?: string;
  egress?: EgressOptions;
  timeoutMs?: number;
}

/**
 * Playwright installs chrome-headless-shell next to full Chromium, with the same revision:
 *   <browsers>/chromium-<rev>/...  and  <browsers>/chromium_headless_shell-<rev>/<platform dir>/<binary>
 * Playwright has no public call for the shell's path, so derive it; null if it isn't there.
 */
export function headlessShellPath(fullChromium: string): string | null {
  const m = /^(.*)[\\/]chromium-(\d+)[\\/]/.exec(fullChromium);
  if (!m) return null;
  const dir = join(m[1], `chromium_headless_shell-${m[2]}`);
  if (!existsSync(dir)) return null;
  for (const sub of readdirSync(dir, { withFileTypes: true })) {
    if (!sub.isDirectory()) continue;
    for (const bin of ["chrome-headless-shell", "headless_shell", "chrome-headless-shell.exe", "headless_shell.exe"]) {
      const p = join(dir, sub.name, bin);
      if (existsSync(p)) return p;
    }
  }
  return null;
}

export class LighthouseProbe implements LighthouseRunner {
  constructor(private readonly o: LighthouseProbeOptions = {}) {}

  async run(url: string, opts: LighthouseRunOptions = {}): Promise<LighthouseRun> {
    const out: LighthouseRun = { engine: "lighthouse", result: null, desktop: null, desktopError: null, blocked: [], error: null };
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
      const shell = this.o.executablePath ? null : headlessShellPath(chromium.executablePath());
      browser = await puppeteer.launch({
        executablePath: this.o.executablePath || shell || chromium.executablePath(),
        headless: shell ? "shell" : true,
        // Chromium refuses to run as root with its sandbox on (containers often run as root).
        args: [...(process.getuid?.() === 0 ? ["--no-sandbox"] : []), `--proxy-server=${server}`, "--proxy-bypass-list=<-loopback>", ...BROWSER_ARGS],
      });
      out.engine = `lighthouse ${lhPkg.version}`;
      const flags = {
        output: "json" as const,
        logLevel: "error" as const,
        onlyCategories: ["performance", "accessibility", "best-practices", "seo"],
        maxWaitForLoad: 30_000,
      };
      // One test on a fresh tab (each test needs its own tab and the proxy's per-run login).
      const test = async (config: unknown, ms: number) => {
        const page = await browser!.newPage();
        await page.authenticate({ username: proxy.username, password: proxy.password });
        const limit = new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("Lighthouse took too long.")), ms);
        });
        try {
          const r = await Promise.race([lighthouse(url, flags, config as never, page), limit]);
          const lhr = r?.lhr;
          if (!lhr) throw new Error("Lighthouse returned no result.");
          if (lhr.runtimeError) throw new Error(`Lighthouse could not test the page (${lhr.runtimeError.code}).`);
          return normalise({ lighthouseResult: lhr });
        } finally {
          clearTimeout(timer);
          await page.close().catch(() => undefined);
        }
      };

      out.result = await test(undefined, this.o.timeoutMs ?? 75_000); // phone (Lighthouse's default settings)

      // Desktop, only if there is time left in the whole check (the phone result is never risked).
      const left = opts.desktopDeadline === undefined ? 0 : opts.desktopDeadline - Date.now();
      if (left >= DESKTOP_MIN_MS) {
        const { desktopConfig } = await import("lighthouse");
        out.desktop = await test(desktopConfig, Math.min(DESKTOP_MAX_MS, left)).catch((e: Error) => {
          out.desktopError = (e.message.split("\n")[0] || "Lighthouse failed.").slice(0, 200);
          return null;
        });
      } else {
        out.desktopError = opts.desktopDeadline === undefined ? "Not asked for." : "Skipped: not enough time left in this check.";
      }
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
