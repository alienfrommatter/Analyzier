/**
 * SSRF protection: clients type any address into the scanner, so the server
 * must never be tricked into fetching private or internal systems (cloud
 * metadata at 169.254.169.254, localhost admin panels, the office LAN...).
 *
 * Rules:
 *  - http/https only, no "user:password@" in the address, common web ports only.
 *  - Literal IP addresses must be public.
 *  - Host names are resolved and EVERY address must be public. The same check
 *    runs inside the connection (guardedLookup), so a DNS answer cannot change
 *    between the check and the connection (DNS rebinding), and every redirect
 *    hop is checked again.
 *
 * Called by: net/http.ts, grader/crawler.ts, service/watch-service.ts.
 */
import { BlockList, isIP } from "node:net";
import { lookup as dnsLookup } from "node:dns";
import type { LookupAddress } from "node:dns";

export class SsrfBlockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SsrfBlockedError";
  }
}

const ALLOWED_PORTS = new Set(["", "80", "443", "8080", "8443"]);

const blocked = new BlockList();
for (const [net, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16],
  ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) blocked.addSubnet(net, prefix, "ipv4");
for (const [net, prefix] of [
  ["::", 128], ["::1", 128], ["fc00::", 7], ["fe80::", 10], ["fec0::", 10], ["ff00::", 8],
  ["2001:db8::", 32], ["64:ff9b::", 96], ["64:ff9b:1::", 48], ["100::", 64], ["2002::", 16],
] as const) blocked.addSubnet(net, prefix, "ipv6");

/** True only for addresses on the public internet. */
export function isPublicIp(ip: string): boolean {
  const v = isIP(ip);
  if (v === 4) return !blocked.check(ip, "ipv4");
  if (v === 6) {
    const lower = ip.toLowerCase();
    // IPv4-mapped (::ffff:a.b.c.d) and IPv4-compatible forms: check the IPv4 part.
    const mapped = lower.match(/^::(?:ffff:)?(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isPublicIp(mapped[1]);
    const hexMapped = lower.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (hexMapped) {
      const a = parseInt(hexMapped[1], 16);
      const b = parseInt(hexMapped[2], 16);
      return isPublicIp(`${a >> 8}.${a & 255}.${b >> 8}.${b & 255}`);
    }
    return !blocked.check(ip, "ipv6");
  }
  return false;
}

/**
 * Validates and normalises an address WITHOUT a DNS lookup.
 * Adds https:// when no scheme is given ("acme.co.za" -> "https://acme.co.za/").
 */
export function normaliseUrl(input: string): URL {
  const raw = input.trim();
  if (raw === "" || raw.length > 2048) throw new SsrfBlockedError("Enter a website address.");
  if (/^[a-z][a-z0-9+.-]*:/i.test(raw) && !/^https?:\/\//i.test(raw)) {
    throw new SsrfBlockedError("Only http and https addresses can be checked.");
  }
  let url: URL;
  try {
    url = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
  } catch {
    throw new SsrfBlockedError("That is not a valid website address.");
  }
  if (url.username || url.password) throw new SsrfBlockedError("Addresses with a username or password are not allowed.");
  if (!ALLOWED_PORTS.has(url.port)) throw new SsrfBlockedError("Only standard web ports can be checked.");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (host === "" || (!isIP(host) && !host.includes("."))) throw new SsrfBlockedError("Address is not a public website.");
  if (/(^|\.)(localhost|local|internal|intranet|lan|home\.arpa)$/i.test(host)) {
    throw new SsrfBlockedError("Address is not a public website.");
  }
  if (isIP(host) && !isPublicIp(host)) throw new SsrfBlockedError("Address is not a public website.");
  url.hash = "";
  return url;
}

/** Resolves every address for a host; throws unless all are public. */
export function resolvePublic(host: string): Promise<LookupAddress[]> {
  return new Promise((resolve, reject) => {
    if (isIP(host)) {
      return isPublicIp(host)
        ? resolve([{ address: host, family: isIP(host) }])
        : reject(new SsrfBlockedError("Address is not a public website."));
    }
    dnsLookup(host, { all: true, verbatim: true }, (err, addresses) => {
      if (err) return reject(err);
      if (!addresses.length) return reject(new Error("No address found"));
      if (addresses.some((a) => !isPublicIp(a.address))) {
        return reject(new SsrfBlockedError("Address points to a private network."));
      }
      resolve(addresses);
    });
  });
}

/** Full up-front check with DNS: gives a clear error before a scan starts. */
export async function assertSafeUrl(input: string): Promise<URL> {
  const url = normaliseUrl(input);
  await resolvePublic(url.hostname.replace(/^\[|\]$/g, ""));
  return url;
}

/**
 * Drop-in `lookup` for sockets: refuses private answers at connect time, so
 * the address we checked is the address we connect to.
 */
export function guardedLookup(
  hostname: string,
  options: { all?: boolean } | number | undefined,
  callback: (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void,
): void {
  const wantAll = typeof options === "object" && options?.all === true;
  resolvePublic(hostname).then(
    (addrs) => (wantAll ? callback(null, addrs) : callback(null, addrs[0].address, addrs[0].family)),
    (err) => callback(err as NodeJS.ErrnoException, wantAll ? [] : "", 0),
  );
}
