import { describe, expect, it } from "vitest";
import { assertSafeUrl, isPublicIp, normaliseUrl, SsrfBlockedError } from "@/lib/net/ssrf";
import { safeFetch } from "@/lib/net/http";

// SPEC-023 / FOLLOWUP-001: private, loopback, link-local, metadata and mapped addresses are refused.
describe("SSRF guard", () => {
  it.each(["127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "::1", "fe80::1", "fc00::1", "::ffff:127.0.0.1", "::ffff:169.254.169.254", "203.0.113.5", "224.0.0.1"])(
    "blocks %s",
    (ip) => expect(isPublicIp(ip)).toBe(false),
  );
  it.each(["8.8.8.8", "1.1.1.1", "2001:4860:4860::8888", "41.185.8.1"])("allows %s", (ip) => expect(isPublicIp(ip)).toBe(true));

  it("adds https and strips the fragment", () => {
    expect(normaliseUrl("Example.co.za/page#x").toString()).toBe("https://example.co.za/page");
  });

  it.each([
    "http://127.0.0.1/", "http://169.254.169.254/latest/meta-data/", "http://[::1]/", "http://localhost/", "http://intranet/",
    "http://printer.local/", "ftp://example.com/", "http://user:pass@example.com/", "http://example.com:22/", "file:///etc/passwd",
    "http://0x7f000001/", "http://2130706433/",
  ])("rejects %s before any request", (u) => expect(() => normaliseUrl(u)).toThrow(SsrfBlockedError));

  it("rejects private literal addresses with the DNS check too", async () => {
    await expect(assertSafeUrl("http://10.0.0.5/")).rejects.toThrow(SsrfBlockedError);
  });

  it("safeFetch never throws and never reaches a blocked address", async () => {
    const r = await safeFetch("http://169.254.169.254/latest/meta-data/");
    expect(r.status).toBe(0);
    expect(r.error).toMatch(/public website/i);
  });
});
