/**
 * The only network path the scan browser has (blueprint 14 §10, SPEC-023).
 *
 * A browser resolves DNS itself, so pointing it at a URL would skip our
 * address checks. Instead the browser is started with this proxy as its sole
 * route and with its own DNS switched off (see grader/browser.ts). Every
 * request therefore arrives here by host name, and this proxy:
 *   - allows ports 80 and 443 only;
 *   - resolves the name with resolvePublic (all answers must be public) and
 *     connects to that exact address (no second lookup, so no DNS rebinding);
 *   - refuses IP literals that are not public (loopback, private, metadata...);
 *   - stops after a request and byte budget for the whole scan;
 *   - accepts only the browser it was started for (random proxy credentials),
 *     and listens on 127.0.0.1 only.
 * HTTPS stays end-to-end encrypted (CONNECT tunnel); nothing is decrypted.
 *
 * Used by: grader/browser.ts.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import type { LookupAddress } from "node:dns";
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { connect as netConnect, type Socket } from "node:net";
import { resolvePublic } from "./ssrf";

export interface EgressOptions {
  /** DNS with the public-address rule (tests may swap it). */
  resolve?: (host: string) => Promise<LookupAddress[]>;
  /** Opens the outbound TCP connection to an already-checked address (tests may swap it). */
  dial?: (address: string, port: number) => Socket;
  allowedPorts?: number[];
  /** Whole-scan limits. */
  maxRequests?: number;
  maxBytes?: number;
  /** A tunnel with no traffic for this long is closed. */
  idleMs?: number;
}

export interface EgressStats {
  requests: number;
  bytes: number;
  /** Hosts (or reasons) that were refused, first 50. */
  blocked: string[];
  budgetHit: boolean;
}

const HOP = new Set(["proxy-connection", "proxy-authorization", "connection", "keep-alive", "te", "trailer", "upgrade"]);

export class EgressProxy {
  readonly stats: EgressStats = { requests: 0, bytes: 0, blocked: [], budgetHit: false };
  readonly username = "scan";
  readonly password = randomBytes(18).toString("base64url");
  private server: Server | null = null;
  private readonly sockets = new Set<Socket>();
  private readonly o: Required<EgressOptions>;

  constructor(opts: EgressOptions = {}) {
    this.o = {
      resolve: opts.resolve ?? resolvePublic,
      dial: opts.dial ?? ((address, port) => netConnect({ host: address, port })),
      allowedPorts: opts.allowedPorts ?? [80, 443],
      maxRequests: opts.maxRequests ?? 2000,
      maxBytes: opts.maxBytes ?? 80 * 1024 * 1024,
      idleMs: opts.idleMs ?? 30_000,
    };
  }

  /** Starts listening on 127.0.0.1 and returns the proxy address for the browser. */
  async start(): Promise<string> {
    const server = createServer((req, res) => void this.onRequest(req, res));
    server.on("connect", (req: IncomingMessage, socket: Socket, head: Buffer) => void this.onConnect(req, socket, head));
    server.on("connection", (s: Socket) => {
      this.sockets.add(s);
      s.on("close", () => this.sockets.delete(s));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    this.server = server;
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("proxy did not start");
    return `http://127.0.0.1:${addr.port}`;
  }

  async stop(): Promise<void> {
    for (const s of this.sockets) s.destroy();
    this.sockets.clear();
    await new Promise<void>((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
    this.server = null;
  }

  // ------------------------------------------------------------------

  private authorised(req: IncomingMessage): boolean {
    const want = Buffer.from(`Basic ${Buffer.from(`${this.username}:${this.password}`).toString("base64")}`);
    const got = Buffer.from(String(req.headers["proxy-authorization"] ?? ""));
    return got.length === want.length && timingSafeEqual(got, want);
  }

  private block(what: string): void {
    if (this.stats.blocked.length < 50 && !this.stats.blocked.includes(what)) this.stats.blocked.push(what);
  }

  /** Budget, port and address checks; returns the address to connect to. */
  private async admit(host: string, port: number): Promise<string> {
    if (this.stats.requests >= this.o.maxRequests || this.stats.bytes >= this.o.maxBytes) {
      this.stats.budgetHit = true;
      throw new Refused("budget");
    }
    this.stats.requests++;
    if (!this.o.allowedPorts.includes(port)) throw new Refused(`port ${port}`);
    const name = host.replace(/^\[|\]$/g, "").toLowerCase();
    if (!name || name.length > 253) throw new Refused("bad host");
    let addrs: LookupAddress[];
    try {
      addrs = await this.o.resolve(name);
    } catch {
      throw new Refused(name);
    }
    if (!addrs.length) throw new Refused(name);
    return addrs[0].address;
  }

  private count(n: number): void {
    this.stats.bytes += n;
  }

  /** HTTPS (and WebSocket over TLS): an opaque tunnel to the checked address. */
  private async onConnect(req: IncomingMessage, client: Socket, head: Buffer): Promise<void> {
    client.on("error", () => client.destroy());
    if (!this.authorised(req)) {
      client.end("HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm=\"scan\"\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    const m = /^(\[[0-9a-fA-F:.]+\]|[^:/\s]+):(\d{1,5})$/.exec(req.url ?? "");
    if (!m) {
      this.block("bad request");
      client.end("HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    let address: string;
    try {
      address = await this.admit(m[1], Number(m[2]));
    } catch (e) {
      this.block(e instanceof Refused ? e.message : "error");
      client.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    const upstream = this.o.dial(address, Number(m[2]));
    this.sockets.add(upstream);
    upstream.on("close", () => this.sockets.delete(upstream));
    const done = () => {
      upstream.destroy();
      client.destroy();
    };
    upstream.setTimeout(this.o.idleMs, done);
    client.setTimeout(this.o.idleMs, done);
    upstream.on("error", () => {
      if (client.writable) client.end("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n");
      done();
    });
    upstream.on("connect", () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) upstream.write(head);
      upstream.on("data", (chunk: Buffer) => {
        this.count(chunk.length);
        if (this.stats.bytes > this.o.maxBytes) {
          this.stats.budgetHit = true;
          done();
          return;
        }
        client.write(chunk);
      });
      client.on("data", (chunk: Buffer) => upstream.write(chunk));
      upstream.on("end", () => client.end());
      client.on("end", () => upstream.end());
      client.on("close", done);
    });
  }

  /** Plain HTTP: forwarded to the checked address with the original Host header. */
  private async onRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.authorised(req)) {
      res.writeHead(407, { "Proxy-Authenticate": 'Basic realm="scan"', "Content-Length": "0" }).end();
      return;
    }
    let target: URL;
    try {
      target = new URL(req.url ?? "");
      if (target.protocol !== "http:") throw new Error();
    } catch {
      this.block("bad request");
      res.writeHead(400).end();
      return;
    }
    let address: string;
    const port = Number(target.port || 80);
    try {
      address = await this.admit(target.hostname, port);
    } catch (e) {
      this.block(e instanceof Refused ? e.message : "error");
      res.writeHead(403, { "Content-Length": "0" }).end();
      return;
    }
    const headers: Record<string, string | string[]> = {};
    for (const [k, v] of Object.entries(req.headers)) if (v !== undefined && !HOP.has(k)) headers[k] = v;
    headers.host = target.host;
    const up = httpRequest({
      method: req.method,
      path: `${target.pathname}${target.search}`,
      headers,
      setHost: false,
      timeout: this.o.idleMs,
      createConnection: () => this.o.dial(address, port),
    });
    up.on("timeout", () => up.destroy(new Error("timeout")));
    up.on("error", () => {
      if (!res.headersSent) res.writeHead(502).end();
      else res.destroy();
    });
    up.on("response", (r) => {
      const out: Record<string, string | string[]> = {};
      for (const [k, v] of Object.entries(r.headers)) if (v !== undefined && !HOP.has(k)) out[k] = v;
      res.writeHead(r.statusCode ?? 502, out);
      r.on("data", (chunk: Buffer) => {
        this.count(chunk.length);
        if (this.stats.bytes > this.o.maxBytes) {
          this.stats.budgetHit = true;
          r.destroy();
          res.destroy();
          return;
        }
        res.write(chunk);
      });
      r.on("end", () => res.end());
    });
    req.pipe(up);
  }
}

class Refused extends Error {}
