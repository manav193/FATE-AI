import { timingSafeEqual } from "node:crypto";
import type { NextFunction, Request, Response } from "express";
import type { AuthSession, SecurityStore } from "./security-store";

export const sessionCookieName = "fate_session";
const safeMethods = new Set(["GET", "HEAD", "OPTIONS"]);
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);
const LOOPBACK_DEV_PREVIEW_ORIGINS = new Set([
  "http://localhost:4173",
  "http://127.0.0.1:4173",
  "http://localhost:5173",
  "http://127.0.0.1:5173",
]);

function isLoopbackHostHeader(hostHeader?: string): boolean {
  if (!hostHeader) return false;
  try {
    const parsed = new URL(`http://${hostHeader}`);
    return LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

function rawConfiguredOriginEntries(): string[] {
  const raw = [process.env.FATE_CORS_ORIGIN, process.env.ALLOWED_ORIGINS].filter((value): value is string => Boolean(value?.trim())).join(",");
  if (!raw) return [];
  return raw.split(",").map((item) => item.trim()).filter((item) => Boolean(item) && item !== "*");
}

export function configuredCorsOrigins(): string[] {
  const origins: string[] = [];
  for (const trimmed of rawConfiguredOriginEntries()) {
    if (trimmed.includes("*")) continue;
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        origins.push(parsed.origin);
      }
    } catch { /* Ignore invalid origins */ }
  }
  return [...new Set(origins)];
}

export interface OriginPattern {
  protocol: "http:" | "https:";
  hostRegex: RegExp;
  cspSource: string;
}

export function configuredOriginPatterns(): OriginPattern[] {
  const patterns: OriginPattern[] = [];
  const seen = new Set<string>();
  for (const trimmed of rawConfiguredOriginEntries()) {
    if (!trimmed.includes("*")) continue;
    const match = /^(https?):\/\/([A-Za-z0-9.*-]+)(?::(\d{1,5}))?\/?$/.exec(trimmed);
    if (!match) continue;
    const protocol = `${match[1].toLowerCase()}:` as "http:" | "https:";
    const hostPattern = match[2].toLowerCase();
    const port = match[3] || "";
    // Require at least two dot-separated labels and reject bare wildcards like * or *.com
    const labels = hostPattern.split(".");
    if (labels.length < 3 || labels.some((label) => !label) || labels.at(-1)!.includes("*") || labels.at(-2)!.includes("*")) {
      continue;
    }
    const key = `${protocol}//${hostPattern}${port ? `:${port}` : ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const escapedHost = hostPattern
      .replace(/[.+?^${}()|[\]\\]/g, "\\$&")
      .replace(/\*/g, "[a-z0-9-]+");
    const portPattern = port ? `:${port}` : "";
    patterns.push({
      protocol,
      hostRegex: new RegExp(`^${escapedHost}${portPattern}$`, "i"),
      cspSource: `${protocol}//${hostPattern}${port ? `:${port}` : ""}`,
    });
  }
  return patterns;
}

export function isConfiguredCorsOrigin(origin: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  if (configuredCorsOrigins().includes(parsed.origin)) return true;
  return configuredOriginPatterns().some((pattern) => pattern.protocol === parsed.protocol && pattern.hostRegex.test(parsed.host));
}

export function hasConfiguredCorsOrigins(): boolean {
  return configuredCorsOrigins().length > 0 || configuredOriginPatterns().length > 0;
}

export function trustProxySetting(): boolean | number | string {
  const raw = process.env.FATE_TRUST_PROXY?.trim();
  if (!raw) return process.env.NODE_ENV === "production" ? 1 : false;
  if (raw === "true") return true;
  if (raw === "false") return false;
  const parsed = Number(raw);
  if (Number.isInteger(parsed) && parsed >= 0) return parsed;
  return raw;
}

export function isAllowedOrigin(origin: string, hostHeader?: string): { valid: boolean; allowed: boolean } {
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return { valid: false, allowed: false };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { valid: true, allowed: false };
  }

  const normalizedOrigin = parsed.origin;
  if (hostHeader && parsed.host.toLowerCase() === hostHeader.toLowerCase()) {
    return { valid: true, allowed: true };
  }
  if (isConfiguredCorsOrigin(normalizedOrigin)) {
    return { valid: true, allowed: true };
  }

  // Allow explicit loopback Vite dev/preview and server loopback origins only when targeting a local loopback server host.
  if (isLoopbackHostHeader(hostHeader) && LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase()) && parsed.protocol === "http:") {
    if (LOOPBACK_DEV_PREVIEW_ORIGINS.has(normalizedOrigin)) {
      return { valid: true, allowed: true };
    }
    const serverPort = String(Number(process.env.PORT) || 4174);
    const hostPort = hostHeader?.includes(":") ? hostHeader.split(":").at(-1) : "";
    if (parsed.port && (parsed.port === serverPort || (hostPort && parsed.port === hostPort))) {
      return { valid: true, allowed: true };
    }
  }

  return { valid: true, allowed: false };
}

function cookies(header?: string): Record<string, string> {
  if (!header) return {};
  return Object.fromEntries(header.split(";").map((part) => part.trim().split("=", 2)).filter(([key, value]) => key && value).map(([key, value]) => [key, decodeURIComponent(value)]));
}
export function sessionToken(request: Request) { return cookies(request.headers.cookie)[sessionCookieName]; }
export function cookieOptions() {
  const rawSameSite = (process.env.FATE_COOKIE_SAMESITE || "strict").trim().toLowerCase();
  const sameSite: "strict" | "lax" | "none" = rawSameSite === "none" ? "none" : rawSameSite === "lax" ? "lax" : "strict";
  const secureOverride = process.env.FATE_COOKIE_SECURE?.trim().toLowerCase();
  const secure = sameSite === "none"
    ? true
    : secureOverride === "false"
      ? false
      : secureOverride === "true" || process.env.NODE_ENV === "production";
  return { httpOnly: true, sameSite, secure, path: "/", maxAge: Math.max(60_000, Number(process.env.FATE_SESSION_TTL_HOURS || 168) * 3_600_000) };
}
export function clearCookieOptions() { const { maxAge: _maxAge, ...options } = cookieOptions(); return options; }
export function equalSecret(left: string, right: string) { const a = Buffer.from(left), b = Buffer.from(right); return a.length === b.length && timingSafeEqual(a, b); }

declare global {
  namespace Express { interface Locals { auth?: AuthSession; requestId?: string } }
}

export function requireAuth(store: SecurityStore) {
  return (request: Request, response: Response, next: NextFunction) => {
    const session = store.session(sessionToken(request));
    if (!session) { response.status(401).json({ error: "Authentication required", requestId: response.locals.requestId }); return; }
    response.locals.auth = session;
    next();
  };
}

export function requireCsrf(request: Request, response: Response, next: NextFunction) {
  if (safeMethods.has(request.method)) { next(); return; }
  const auth = response.locals.auth;
  const token = request.header("x-csrf-token") || "";
  if (!auth || !token || !equalSecret(token, auth.csrfToken)) { response.status(403).json({ error: "CSRF validation failed", requestId: response.locals.requestId }); return; }
  const origin = request.header("origin");
  if (origin) {
    const check = isAllowedOrigin(origin, request.header("host"));
    if (!check.valid) { response.status(403).json({ error: "Request origin is invalid", requestId: response.locals.requestId }); return; }
    if (!check.allowed) { response.status(403).json({ error: "Request origin is not allowed", requestId: response.locals.requestId }); return; }
  }
  next();
}

interface Bucket { count: number; resetAt: number }
export function rateLimit(options: { windowMs: number; max: number; keyPrefix: string;key?:(request:Request)=>string }) {
  const buckets = new Map<string, Bucket>();
  return (request: Request, response: Response, next: NextFunction) => {
    const now = Date.now(); const key = `${options.keyPrefix}:${options.key?.(request)??request.ip??request.socket.remoteAddress??"unknown"}`;
    const current = buckets.get(key);
    const bucket = !current || current.resetAt <= now ? { count: 0, resetAt: now + options.windowMs } : current;
    bucket.count += 1; buckets.set(key, bucket);
    response.setHeader("ratelimit-limit", String(options.max)); response.setHeader("ratelimit-remaining", String(Math.max(0, options.max - bucket.count))); response.setHeader("ratelimit-reset", String(Math.ceil(bucket.resetAt / 1000)));
    if (bucket.count > options.max) { response.setHeader("retry-after", String(Math.ceil((bucket.resetAt - now) / 1000))); response.status(429).json({ error: "Too many requests", requestId: response.locals.requestId }); return; }
    if (buckets.size > 10_000) for (const [entryKey, entry] of buckets) if (entry.resetAt <= now) buckets.delete(entryKey);
    next();
  };
}

export function requireJson(request:Request,response:Response,next:NextFunction){const hasBody=Number(request.headers["content-length"]||0)>0||Boolean(request.headers["transfer-encoding"]);if(["POST","PUT","PATCH"].includes(request.method)&&hasBody&&!request.is("application/json")){response.status(415).json({error:"Content-Type must be application/json",requestId:response.locals.requestId});return;}next();}
