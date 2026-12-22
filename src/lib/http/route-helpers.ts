/**
 * Shared bits for the API route handlers: bounded JSON body reading,
 * client IP, CORS for the public scanner, and safe error responses.
 * Security: bodies over 16 KB are refused before parsing; X-Forwarded-For
 * is trusted only when TRUST_PROXY=1 (behind our own reverse proxy);
 * unexpected errors return a plain message, never a stack trace.
 */
import { CoreUnavailableError } from "../auth/core-service-key";
import "server-only";
import { NextResponse, type NextRequest } from "next/server";

const MAX_BODY = 16 * 1024;

export class BodyError extends Error {}

export async function readJson(req: NextRequest): Promise<unknown> {
  if (req.method === "GET" || req.method === "HEAD") return null;
  const len = Number(req.headers.get("content-length") ?? 0);
  if (len > MAX_BODY) throw new BodyError("too large");
  const text = await req.text();
  if (text.length > MAX_BODY) throw new BodyError("too large");
  if (!text.trim()) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new BodyError("not json");
  }
}

export function clientIp(req: NextRequest, trustProxy: boolean): string {
  if (trustProxy) {
    const fwd = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
    if (fwd) return fwd;
  }
  return req.headers.get("x-real-ip") ?? "unknown";
}

export function corsHeaders(origin: string | null, allowed: string[]): Record<string, string> {
  if (!origin || !allowed.includes(origin)) return {};
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "600",
    Vary: "Origin",
  };
}

export function json(status: number, body: unknown, headers: Record<string, string> = {}) {
  return NextResponse.json(body, { status, headers: { "Cache-Control": "no-store", ...headers } });
}

export function safeError(e: unknown, headers: Record<string, string> = {}) {
  if (e instanceof CoreUnavailableError) {
    console.error("[api] Core unavailable:", e.message);
    return json(503, { error: "Unavailable", message: "We could not confirm who is calling right now. Please try again shortly." }, { ...headers, "Retry-After": "30" });
  }
  if (e instanceof BodyError) return json(400, { error: "Invalid request", message: "Send a JSON body under 16 KB." }, headers);
  console.error("[api] unexpected error:", e instanceof Error ? e.message : "unknown");
  return json(500, { error: "Server error", message: "Something went wrong on our side. Please try again." }, headers);
}
