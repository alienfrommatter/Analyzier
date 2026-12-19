/**
 * Outbound HTTP for crawling client websites, safe by construction:
 *  - every connection goes through guardedLookup (public addresses only),
 *  - redirects are followed by hand (max 5) and each hop is re-validated,
 *  - certificates are verified (Node's default; never switched off),
 *  - bodies are capped at MAX_BODY and requests time out.
 *
 * Also: tlsProbe() reads the negotiated HTTP version (ALPN) and how many days
 * the certificate has left, used by the "modern connection" check and by
 * Website Watch.
 *
 * Called by: grader/crawler.ts, service/watch-service.ts.
 */
import { Agent, fetch as undiciFetch } from "undici";
import { connect as tlsConnect } from "node:tls";
import { guardedLookup, normaliseUrl, resolvePublic, SsrfBlockedError } from "./ssrf";
import type { FetchResult } from "../grader/types";

export const USER_AGENT = "Mozilla/5.0 (compatible; HiveNestAnalyzer/2.0; +https://hivenest.co.za/analyzer)";
const MAX_BODY = 3_000_000;
const MAX_REDIRECTS = 5;

let agent: Agent | null = null;
function dispatcher(): Agent {
  // One shared connection pool; every new connection uses the guarded lookup.
  agent ??= new Agent({
    connect: { lookup: guardedLookup as never, timeout: 8_000 },
    headersTimeout: 20_000,
    bodyTimeout: 20_000,
  });
  return agent;
}

function failed(url: string, error: string): FetchResult {
  return { url, finalUrl: url, status: 0, ttfbMs: null, loadMs: null, headers: {}, body: "", error };
}

async function readCapped(body: ReadableStream<Uint8Array> | null): Promise<string> {
  if (!body) return "";
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  while (size < MAX_BODY) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    size += value.byteLength;
  }
  await reader.cancel().catch(() => undefined);
  return Buffer.concat(chunks).subarray(0, MAX_BODY).toString("utf8");
}

/** GET a public web address. Never throws: failures come back as status 0. */
export async function safeFetch(input: string, timeoutMs = 20_000): Promise<FetchResult> {
  const started = performance.now();
  let current: URL;
  try {
    current = normaliseUrl(input);
  } catch (e) {
    return failed(input, (e as Error).message);
  }
  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const res = await undiciFetch(current, {
        method: "GET",
        redirect: "manual",
        dispatcher: dispatcher(),
        signal: AbortSignal.timeout(timeoutMs),
        headers: { "User-Agent": USER_AGENT, Accept: "text/html,application/xhtml+xml,*/*;q=0.8" },
      });
      const ttfb = Math.round(performance.now() - started);
      const location = res.headers.get("location");
      if (res.status >= 300 && res.status < 400 && location) {
        await res.body?.cancel().catch(() => undefined);
        current = normaliseUrl(new URL(location, current).toString()); // re-validated every hop
        continue;
      }
      const body = await readCapped(res.body as ReadableStream<Uint8Array> | null);
      const headers: Record<string, string> = {};
      res.headers.forEach((v, k) => (headers[k.toLowerCase()] = v));
      return {
        url: input,
        finalUrl: current.toString(),
        status: res.status,
        ttfbMs: ttfb,
        loadMs: Math.round(performance.now() - started),
        headers,
        body,
        error: null,
      };
    }
    return failed(input, "Too many redirects.");
  } catch (e) {
    const err = e as Error & { cause?: Error };
    const blocked = err instanceof SsrfBlockedError || err.cause instanceof SsrfBlockedError;
    return failed(input, blocked ? "Address is not a public website." : err.cause?.message || err.message || "Request failed");
  }
}

export interface TlsInfo {
  /** "2" when the server offers HTTP/2, "1.1" otherwise. */
  httpVersion: string | null;
  daysLeft: number | null;
}

/**
 * Connects to port 443 of a PUBLIC address only and reads the negotiated
 * protocol and certificate expiry. Certificate validity is not trusted
 * here (we only read dates); real fetches always verify certificates.
 */
export async function tlsProbe(host: string): Promise<TlsInfo> {
  let ip: string;
  try {
    ip = (await resolvePublic(host))[0].address;
  } catch {
    return { httpVersion: null, daysLeft: null };
  }
  return new Promise((resolve) => {
    const done = (v: TlsInfo) => {
      socket.destroy();
      resolve(v);
    };
    const socket = tlsConnect({
      host: ip,
      port: 443,
      servername: host,
      ALPNProtocols: ["h2", "http/1.1"],
      rejectUnauthorized: false,
      timeout: 8_000,
    });
    socket.once("secureConnect", () => {
      const cert = socket.getPeerCertificate();
      const validTo = cert?.valid_to ? Date.parse(cert.valid_to) : NaN;
      done({
        httpVersion: socket.alpnProtocol === "h2" ? "2" : "1.1",
        daysLeft: Number.isNaN(validTo) ? null : Math.floor((validTo - Date.now()) / 86_400_000),
      });
    });
    socket.once("timeout", () => done({ httpVersion: null, daysLeft: null }));
    socket.once("error", () => done({ httpVersion: null, daysLeft: null }));
  });
}
