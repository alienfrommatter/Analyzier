/**
 * Google PageSpeed Insights v5: runs the phone and computer tests in
 * parallel and normalises the answer.
 *
 * Never invents data: if Google does not answer, the result says so and
 * the grade is capped at A (see grade.ts).
 * Security: the API key is sent only to googleapis.com over HTTPS with
 * certificate checks (Node's default); it is never logged or returned.
 */
import type { PageSpeedRun, PsiResult } from "./types";

const ENDPOINT = "https://www.googleapis.com/pagespeedonline/v5/runPagespeed";
const CATEGORIES = ["performance", "accessibility", "best-practices", "seo"];

/** (url) -> {status, body}. Injected in tests. */
export type PsiTransport = (url: string) => Promise<{ status: number; body: string }>;

const defaultTransport: PsiTransport = async (url) => {
  const res = await fetch(url, { signal: AbortSignal.timeout(90_000), headers: { "User-Agent": "HiveNest-Analyzer/2.0" } });
  return { status: res.status, body: await res.text() };
};

export class PageSpeedClient {
  constructor(
    private readonly apiKey: string,
    private readonly transport: PsiTransport = defaultTransport,
  ) {}

  async run(url: string): Promise<PageSpeedRun> {
    if (!this.apiKey) return { error: "Google PageSpeed key is not configured." };
    const out: PageSpeedRun = {};
    await Promise.all(
      (["mobile", "desktop"] as const).map(async (strategy) => {
        const q = new URLSearchParams({ url, strategy, key: this.apiKey });
        for (const c of CATEGORIES) q.append("category", c);
        try {
          const res = await this.transport(`${ENDPOINT}?${q}`);
          if (res.status !== 200) return;
          const data = JSON.parse(res.body);
          if (data?.lighthouseResult) out[strategy] = normalise(data);
        } catch {
          /* no result for this strategy */
        }
      }),
    );
    if (!out.mobile) out.error = "Google PageSpeed did not return a result.";
    return out;
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function normalise(data: any): PsiResult {
  const lh = data.lighthouseResult ?? {};
  const cats = lh.categories ?? {};
  const audits = lh.audits ?? {};
  const score = (k: string) => (typeof cats[k]?.score === "number" ? Math.round(cats[k].score * 100) : null);
  const num = (id: string) => (typeof audits[id]?.numericValue === "number" ? audits[id].numericValue : undefined);

  const catOf: Record<string, string> = {};
  for (const [key, cat] of Object.entries<{ auditRefs?: { id: string }[] }>(cats)) {
    for (const ref of cat.auditRefs ?? []) catOf[ref.id] = key;
  }

  const slim: PsiResult["audits"] = {};
  const opps: PsiResult["opportunities"] = [];
  for (const [id, a] of Object.entries<Record<string, any>>(audits)) {
    const s = typeof a.score === "number" ? a.score : null;
    slim[id] = { score: s, title: String(a.title ?? id), category: catOf[id] ?? "", display: String(a.displayValue ?? "") };
    const savings = a.details?.overallSavingsMs ?? a.metricSavings?.LCP ?? null;
    if (savings && savings > 100 && (s ?? 1) < 0.9) opps.push({ id, title: String(a.title ?? id), savingsMs: Math.round(savings) });
  }
  opps.sort((x, y) => y.savingsMs - x.savingsMs);

  let field: Record<string, unknown> | null = null;
  const le = data.loadingExperience;
  if (le?.metrics && Object.keys(le.metrics).length) {
    field = { overall: le.overall_category ?? null };
    for (const [k, m] of Object.entries<Record<string, unknown>>(le.metrics)) {
      field[k.toLowerCase()] = { value: m.percentile ?? null, rating: m.category ?? null };
    }
  }

  const cls = num("cumulative-layout-shift");
  const metrics: PsiResult["metrics"] = {};
  const set = (k: keyof PsiResult["metrics"], v: number | undefined) => {
    if (v !== undefined) metrics[k] = v;
  };
  set("fcpMs", num("first-contentful-paint"));
  set("lcpMs", num("largest-contentful-paint"));
  set("cls", cls === undefined ? undefined : Math.round(cls * 1000) / 1000);
  set("tbtMs", num("total-blocking-time"));
  set("siMs", num("speed-index"));

  return {
    scores: {
      performance: score("performance"),
      accessibility: score("accessibility"),
      bestPractices: score("best-practices"),
      seo: score("seo"),
    },
    metrics,
    audits: slim,
    opportunities: opps.slice(0, 10),
    totalBytes: num("total-byte-weight") ?? null,
    field,
  };
}
