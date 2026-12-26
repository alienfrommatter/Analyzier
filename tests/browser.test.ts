/**
 * Real Chromium through the guarded proxy, against a local test site.
 * "shop.test" stands in for a public website: the proxy's resolver maps it to
 * a public-looking address and the dialler connects that address to the
 * local test server. Every other name or address goes through the real
 * public-address rules. A separate "secret" server counts any request that
 * gets through; it must stay at zero.
 */
import { createServer, request as httpRequest, type Server } from "node:http";
import { connect } from "node:net";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { BrowserProbe } from "@/lib/grader/browser";
import { LighthouseProbe } from "@/lib/grader/lighthouse";
import { EgressProxy, type EgressOptions } from "@/lib/net/egress-proxy";
import { resolvePublic } from "@/lib/net/ssrf";
import type { BrowserRun, LighthouseRun } from "@/lib/grader/types";

const FAKE_PUBLIC = "203.0.113.10";
let site: Server;
let secret: Server;
let sitePort = 0;
let secretPort = 0;
let secretHits = 0;
let dialled: string[] = [];
/** Which host name each dialled address came from, so a failure names the host. */
const nameOf = new Map<string, string>();

const egress = (extra: Partial<EgressOptions> = {}): EgressOptions => ({
  resolve: async (name) => {
    const r = name === "shop.test" ? [{ address: FAKE_PUBLIC, family: 4 as const }] : await resolvePublic(name);
    for (const a of r) nameOf.set(a.address, name);
    return r;
  },
  dial: (address, port) => {
    dialled.push(`${address}:${port}`);
    return address === FAKE_PUBLIC ? connect(sitePort, "127.0.0.1") : connect(port, address);
  },
  ...extra,
});

function pageHtml(title: string, body: string) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title></head><body>${body}</body></html>`;
}

beforeAll(async () => {
  secret = createServer((_req, res) => {
    secretHits++;
    res.end("secret");
  });
  await new Promise<void>((r) => secret.listen(0, "127.0.0.1", r));
  secretPort = (secret.address() as AddressInfo).port;

  site = createServer((req, res) => {
    const s = `http://127.0.0.1:${secretPort}`;
    const pages: Record<string, string> = {
      "/": pageHtml(
        "Shop",
        `<h1>Shop</h1><p>${"Fresh bread every morning. ".repeat(20)}</p>
         <img src="/missing.png" alt="gone">
         <img src="${s}/loopback.png" alt=""><img src="http://localhost:${secretPort}/name.png" alt="">
         <img src="http://[::1]:${secretPort}/v6.png" alt=""><img src="http://10.0.0.1/private.png" alt="">
         <img src="http://shop.test:8080/port.png" alt="">
         <img src="http://127.0.0.1/p80.png" alt=""><img src="http://localhost/p80.png" alt=""><img src="http://[::1]/p80.png" alt="">
         <div id="later"></div>
         <script>
           fetch("http://169.254.169.254/latest/meta-data/").catch(() => {});
           document.getElementById("later").textContent = "${"Added by a script after loading. ".repeat(30)}";
           setTimeout(() => { throw new Error("menu script broke"); }, 10);
         </script>`,
      ),
      "/about": pageHtml("About", `<h1>About</h1><p>${"We bake. ".repeat(40)}</p>`),
      "/away": pageHtml("Away", `<p>Moving</p><script>location.href = "http://elsewhere.test/";</script>`),
    };
    const body = pages[req.url ?? ""];
    if (!body) {
      res.writeHead(404, { "content-type": "text/plain" }).end("not found");
      return;
    }
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(body);
  });
  await new Promise<void>((r) => site.listen(0, "127.0.0.1", r));
  sitePort = (site.address() as AddressInfo).port;
});

afterAll(async () => {
  await new Promise((r) => site.close(r));
  await new Promise((r) => secret.close(r));
});

describe("guarded proxy on its own", () => {
  it("refuses callers without its credentials, private addresses and other ports", async () => {
    dialled = [];
    const p = new EgressProxy(egress());
    const url = new URL(await p.start());
    const ask = (target: string, auth: boolean) =>
      new Promise<number>((resolve) => {
        const r = httpRequest({
          host: url.hostname, port: url.port, method: "GET", path: target,
          headers: auth ? { "Proxy-Authorization": `Basic ${Buffer.from(`${p.username}:${p.password}`).toString("base64")}` } : {},
        });
        r.on("response", (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        });
        r.end();
      });
    expect(await ask("http://shop.test/", false)).toBe(407);
    expect(await ask(`http://127.0.0.1:${secretPort}/`, true)).toBe(403);
    expect(await ask("http://169.254.169.254/latest/meta-data/", true)).toBe(403);
    expect(await ask("http://shop.test:8080/", true)).toBe(403);
    expect(await ask("http://shop.test/about", true)).toBe(200);
    await p.stop();
    expect(dialled).toEqual([`${FAKE_PUBLIC}:80`]);
    expect(secretHits).toBe(0);
  });

  it("stops at the request budget", async () => {
    const p = new EgressProxy(egress({ maxRequests: 1 }));
    const url = new URL(await p.start());
    const auth = { "Proxy-Authorization": `Basic ${Buffer.from(`${p.username}:${p.password}`).toString("base64")}` };
    const get = () =>
      new Promise<number>((resolve) => {
        httpRequest({ host: url.hostname, port: url.port, path: "http://shop.test/about", headers: auth })
          .on("response", (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          })
          .end();
      });
    expect(await get()).toBe(200);
    expect(await get()).toBe(403);
    expect(p.stats.budgetHit).toBe(true);
    await p.stop();
  });
});

describe("real browser through the proxy", () => {
  let run: BrowserRun;

  beforeAll(async () => {
    dialled = [];
    secretHits = 0;
    run = await new BrowserProbe({ egress: egress(), settleMs: 300 }).run("http://shop.test/", ["http://shop.test/about", "http://shop.test/away"]);
  }, 60_000);

  it("runs and measures the pages", () => {
    expect(run.error).toBeNull();
    expect(run.engine).toMatch(/^chromium /);
    expect(run.pages.map((p) => p.url)).toEqual(["http://shop.test/", "http://shop.test/about", "http://shop.test/away"]);
    const [home, about] = run.pages;
    expect(home.status).toBe(200);
    expect(home.warm).toBe(false);
    expect(about.warm).toBe(true);
    expect(about.loadMs).toBeGreaterThan(0);
    expect(home.ttfbMs).not.toBeNull();
  });

  it("sees script errors, this site's missing files and words added by scripts", () => {
    const home = run.pages[0];
    expect(home.jsErrors.join(" ")).toContain("menu script broke");
    expect(home.failedFiles).toContainEqual({ url: "http://shop.test/missing.png", status: 404 });
    expect(home.renderedWords).toBeGreaterThan(150);
  });

  it("never reaches loopback, private, metadata addresses or other ports", () => {
    expect(secretHits).toBe(0);
    expect(dialled.filter((d) => !d.startsWith(`${FAKE_PUBLIC}:`)).map((d) => `${d} ${nameOf.get(d.slice(0, d.lastIndexOf(":"))) ?? "(no name)"}`)).toEqual([]);
    // Other ports are refused before any lookup; on ports 80/443 the address rule refuses these.
    for (const b of ["127.0.0.1", "localhost", "::1", "10.0.0.1", "169.254.169.254", "port 8080", `port ${secretPort}`]) expect(run.blocked).toContain(b);
  });

  it("stops measuring a page that sends the browser to another website", () => {
    expect(run.pages[2].error).toMatch(/another website/);
    expect(dialled.some((d) => d.includes("elsewhere"))).toBe(false);
  });
});

describe("Lighthouse through the proxy", () => {
  let run: LighthouseRun;

  beforeAll(async () => {
    dialled = [];
    secretHits = 0;
    // Phone, then desktop (the deadline leaves time for it), through the same guarded proxy.
    run = await new LighthouseProbe({ egress: egress() }).run("http://shop.test/", { desktopDeadline: Date.now() + 200_000 });
  }, 240_000);

  it("produces Google-style scores and timings", () => {
    expect(run.error).toBeNull();
    expect(run.engine).toMatch(/^lighthouse \d/);
    expect(run.result?.scores.performance).toBeGreaterThan(0);
    expect(run.result?.scores.seo).toBeGreaterThan(0);
    expect(run.result?.metrics.lcpMs).toBeGreaterThan(0);
    expect(Object.keys(run.result?.audits ?? {}).length).toBeGreaterThan(20);
  });

  it("also runs the desktop test, with Google's desktop settings", () => {
    expect(run.desktopError).toBeNull();
    expect(run.desktop?.scores.performance).toBeGreaterThan(0);
    expect(run.desktop?.metrics.lcpMs).toBeGreaterThan(0);
  });

  it("skips the desktop test when there isn't time, keeping the phone result", async () => {
    const quick = await new LighthouseProbe({ egress: egress() }).run("http://shop.test/", { desktopDeadline: Date.now() + 1_000 });
    expect(quick.result?.scores.performance).toBeGreaterThan(0);
    expect(quick.desktop).toBeNull();
    expect(quick.desktopError).toMatch(/not enough time/);
  }, 120_000);

  it("never reaches loopback, private, metadata addresses or other ports", () => {
    expect(secretHits).toBe(0);
    expect(dialled.length).toBeGreaterThan(0);
    expect(dialled.filter((d) => !d.startsWith(`${FAKE_PUBLIC}:`)).map((d) => `${d} ${nameOf.get(d.slice(0, d.lastIndexOf(":"))) ?? "(no name)"}`)).toEqual([]);
    for (const b of ["127.0.0.1", "localhost", "10.0.0.1", "169.254.169.254", "port 8080"]) expect(run.blocked).toContain(b);
  });
});
