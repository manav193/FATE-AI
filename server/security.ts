import { timingSafeEqual } from "node:crypto";
import type { NextFunction, Request, Response } from "express";
import type { AuthSession, SecurityStore } from "./security-store";

export const sessionCookieName = "fate_session";
const safeMethods = new Set(["GET", "HEAD", "OPTIONS"]);

function cookies(header?: string): Record<string, string> {
  if (!header) return {};
  return Object.fromEntries(header.split(";").map((part) => part.trim().split("=", 2)).filter(([key, value]) => key && value).map(([key, value]) => [key, decodeURIComponent(value)]));
}
export function sessionToken(request: Request) { return cookies(request.headers.cookie)[sessionCookieName]; }
export function cookieOptions() {
  const secure = process.env.NODE_ENV === "production" || process.env.FATE_COOKIE_SECURE === "true";
  return { httpOnly: true, sameSite: "strict" as const, secure, path: "/", maxAge: Math.max(60_000, Number(process.env.FATE_SESSION_TTL_HOURS || 168) * 3_600_000) };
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
    try { const parsed = new URL(origin); const host = request.header("host"),configured=process.env.FATE_CORS_ORIGIN; if (parsed.host !== host && origin !== configured) { response.status(403).json({ error: "Request origin is not allowed", requestId: response.locals.requestId }); return; } }
    catch { response.status(403).json({ error: "Request origin is invalid", requestId: response.locals.requestId }); return; }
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
