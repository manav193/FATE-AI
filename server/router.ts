import { randomUUID } from "node:crypto";
import { executeProvider, executeProviderStream, classifyProviderError } from "./adapters";
import { chatMaxOutputBytes, maskApiKey, providerTimeoutMs } from "./config";
import { keyIdForAccount, LimitsTracker } from "./limits-tracker";
import { recordProviderAttempt } from "./metrics";
import { evictUnavailableModel } from "./model-catalog";
import type { ChatRequest, FailedAttempt, ProviderAccount, ProviderResult } from "./types";

export class NoRouteError extends Error {
  constructor(readonly attempts: FailedAttempt[]) {
    super(attempts.length ? "Every configured provider route failed" : "No provider accounts are configured");
  }
}

export class StreamCancelledError extends Error {
  constructor() { super("Generation was cancelled"); }
}

export class StreamInterruptedError extends Error {
  constructor(readonly attempt: FailedAttempt, readonly attempts: FailedAttempt[], readonly partialText: string) {
    super("The provider stream stopped after returning partial text");
  }
}

export interface RouteStreamCallbacks {
  onAttempt?: (account: ProviderAccount, attemptNumber: number) => unknown;
  onRoute?: (account: ProviderAccount, failedAttempts: number) => unknown;
  onToken: (text: string) => void;
  onFailover?: (attempt: FailedAttempt) => unknown;
}

export interface RouterOptions {
  requestId?: string;
  onModelUnavailable?: (account: ProviderAccount) => void;
}

function safeMaskedKeyLabel(account: ProviderAccount): string {
  const base = (account.label || account.keyId || account.id)
    .replace(/\b(?:sk-[A-Za-z0-9_-]{6,}|AIza[A-Za-z0-9_-]{6,}|gsk_[A-Za-z0-9_-]{6,}|nvapi-[A-Za-z0-9_-]{6,})/g, "[redacted]");
  if (account.provider === "ollama") return `${base} (local)`;
  const masked = maskApiKey(account.apiKey);
  return masked ? `${base} (${masked})` : base;
}

export function failoverReasonCode(attempt: Pick<FailedAttempt, "status" | "reason" | "modelUnavailable">): string {
  if (attempt.modelUnavailable || attempt.status === 404 || attempt.status === 410) return "model_unavailable";
  if (attempt.status === 429) return "429";
  if (attempt.status === 408 || /timed out/i.test(attempt.reason)) return "timeout";
  if (attempt.status !== undefined && attempt.status >= 500) return "5xx";
  if (/offline|unreachable|connection failed/i.test(attempt.reason)) return "offline";
  if (attempt.status === 401 || attempt.status === 403 || attempt.status === 402) return "auth_or_credit";
  return "error";
}

export function summarizeFallbackReason(attempts: FailedAttempt[]): string | undefined {
  if (!attempts.length) return undefined;
  const first = attempts[0];
  const code = failoverReasonCode(first);
  const extra = attempts.length > 1 ? ` (+${attempts.length - 1} more)` : "";
  return `${first.provider} ${code}${extra}`.slice(0, 200);
}

function logRouterEvent(event: "router_attempt" | "router_failover" | "router_success", payload: Record<string, unknown>) {
  console.info(JSON.stringify({ level: "info", event, timestamp: new Date().toISOString(), ...payload }));
}

function cooldownAttempts(accounts: ProviderAccount[], tracker: LimitsTracker): FailedAttempt[] {
  return accounts
    .filter((account) => account.enabled)
    .map((account) => {
      const keyId = keyIdForAccount(account);
      const remainingMs = tracker.cooldownRemainingMs(keyId);
      return {
        accountId: account.id,
        keyId,
        provider: account.provider,
        retryable: true,
        status: 429,
        retryAfterMs: remainingMs,
        reason: `Route is in cooldown (${Math.max(1, Math.ceil(remainingMs / 1000))}s remaining)`,
      };
    });
}

export async function routeChat(
  accounts: ProviderAccount[],
  request: ChatRequest,
  tracker: LimitsTracker = new LimitsTracker(),
  workspaceId?: string,
  options: RouterOptions = {},
): Promise<{ result: ProviderResult; attempts: FailedAttempt[]; fallbackUsed: boolean; fallbackReason?: string }> {
  const attempts: FailedAttempt[] = [];
  const requestId = options.requestId || randomUUID();
  const orderedAccounts = tracker.selectRoutes(accounts, request.preferredAccountId, Date.now(), { escalateToGemini: request.escalateToGemini });
  if (!orderedAccounts.length && accounts.some((account) => account.enabled)) {
    throw new NoRouteError(cooldownAttempts(accounts, tracker));
  }

  for (const [index, account] of orderedAccounts.entries()) {
    const isFallback = index > 0;
    logRouterEvent("router_attempt", {
      requestId,
      provider: account.provider,
      keyLabel: safeMaskedKeyLabel(account),
      model: account.model,
      attemptIndex: index + 1,
      isFallback,
    });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), providerTimeoutMs);
    const startedAt = Date.now();

    try {
      const result = await executeProvider(account, request, controller.signal);
      const latencyMs = Date.now() - startedAt;
      recordProviderAttempt(account.provider, true, latencyMs);
      tracker.recordSuccess(account, result, workspaceId);
      const fallbackUsed = attempts.length > 0;
      const fallbackReason = summarizeFallbackReason(attempts);
      logRouterEvent("router_success", {
        requestId,
        provider: account.provider,
        model: account.model,
        latencyMs,
        fallbackUsed,
      });
      return { result, attempts, fallbackUsed, ...(fallbackReason ? { fallbackReason } : {}) };
    } catch (error) {
      const latencyMs = Date.now() - startedAt;
      recordProviderAttempt(account.provider, false, latencyMs);
      const classified = classifyProviderError(error);
      const attempt: FailedAttempt = { accountId: account.id, keyId: keyIdForAccount(account), provider: account.provider, ...classified };
      tracker.recordFailure(account, attempt, workspaceId);
      if (attempt.modelUnavailable) {
        if (options.onModelUnavailable) options.onModelUnavailable(account);
        else evictUnavailableModel(account.provider, account.model, accounts);
      }
      attempts.push(attempt);
      const nextAccount = orderedAccounts[index + 1] ?? null;
      logRouterEvent("router_failover", {
        requestId,
        fromProvider: account.provider,
        fromModel: account.model,
        reason: failoverReasonCode(attempt),
        statusCode: attempt.status ?? null,
        latencyMs,
        nextProvider: nextAccount?.provider ?? null,
        nextModel: nextAccount?.model ?? null,
      });
    } finally {
      clearTimeout(timer);
    }
  }

  throw new NoRouteError(attempts);
}

export async function routeChatStream(
  accounts: ProviderAccount[],
  request: ChatRequest,
  clientSignal: AbortSignal,
  callbacks: RouteStreamCallbacks,
  timeoutMs = providerTimeoutMs,
  outputLimitBytes = chatMaxOutputBytes(),
  tracker: LimitsTracker = new LimitsTracker(),
  workspaceId?: string,
  options: RouterOptions = {},
): Promise<{ result: ProviderResult; attempts: FailedAttempt[]; fallbackUsed: boolean; fallbackReason?: string }> {
  const attempts: FailedAttempt[] = [];
  const requestId = options.requestId || randomUUID();
  const orderedAccounts = tracker.selectRoutes(accounts, request.preferredAccountId, Date.now(), { escalateToGemini: request.escalateToGemini });
  if (!orderedAccounts.length && accounts.some((account) => account.enabled)) {
    throw new NoRouteError(cooldownAttempts(accounts, tracker));
  }
  for (const [index, account] of orderedAccounts.entries()) {
    if (clientSignal.aborted) throw new StreamCancelledError();
    const isFallback = index > 0;
    logRouterEvent("router_attempt", {
      requestId,
      provider: account.provider,
      keyLabel: safeMaskedKeyLabel(account),
      model: account.model,
      attemptIndex: index + 1,
      isFallback,
    });
    await callbacks.onAttempt?.(account, index + 1);
    const controller = new AbortController();
    let timedOut = false;
    const onClientAbort = () => controller.abort();
    clientSignal.addEventListener("abort", onClientAbort, { once: true });
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, timeoutMs);
    const startedAt = Date.now();
    let partialText = "";
    let outputBytes = 0;
    try {
      const result = await executeProviderStream(account, request, controller.signal, {
        onReady: () => {void callbacks.onRoute?.(account, attempts.length);},
        onToken: (text) => { const bytes=Buffer.byteLength(text,"utf8");if(outputBytes+bytes>outputLimitBytes){controller.abort();throw new Error("Provider stream exceeded the output-size limit");}outputBytes+=bytes;partialText += text; callbacks.onToken(text); },
      });
      const latencyMs = Date.now() - startedAt;
      recordProviderAttempt(account.provider, true, latencyMs);
      tracker.recordSuccess(account, result, workspaceId);
      const fallbackUsed = attempts.length > 0;
      const fallbackReason = summarizeFallbackReason(attempts);
      logRouterEvent("router_success", {
        requestId,
        provider: account.provider,
        model: account.model,
        latencyMs,
        fallbackUsed,
      });
      return { result, attempts, fallbackUsed, ...(fallbackReason ? { fallbackReason } : {}) };
    } catch (error) {
      const latencyMs = Date.now() - startedAt;
      recordProviderAttempt(account.provider, false, latencyMs);
      if (clientSignal.aborted) throw new StreamCancelledError();
      const classified = timedOut ? { retryable: true, reason: "Provider stream timed out" } : classifyProviderError(error);
      const attempt: FailedAttempt = { accountId: account.id, keyId: keyIdForAccount(account), provider: account.provider, ...classified };
      tracker.recordFailure(account, attempt, workspaceId);
      if (attempt.modelUnavailable) {
        if (options.onModelUnavailable) options.onModelUnavailable(account);
        else evictUnavailableModel(account.provider, account.model, accounts);
      }
      attempts.push(attempt);
      const nextAccount = orderedAccounts[index + 1] ?? null;
      logRouterEvent("router_failover", {
        requestId,
        fromProvider: account.provider,
        fromModel: account.model,
        reason: failoverReasonCode(attempt),
        statusCode: attempt.status ?? null,
        latencyMs,
        nextProvider: nextAccount?.provider ?? null,
        nextModel: nextAccount?.model ?? null,
      });
      if (partialText) throw new StreamInterruptedError(attempt, attempts, partialText);
      await callbacks.onFailover?.(attempt);
    } finally {
      clearTimeout(timer);
      clientSignal.removeEventListener("abort", onClientAbort);
    }
  }
  throw new NoRouteError(attempts);
}

export async function compareChat(
  accounts: ProviderAccount[],
  request: ChatRequest,
  tracker: LimitsTracker = new LimitsTracker(),
  workspaceId?: string,
) {
  const orderedAccounts = tracker.selectRoutes(accounts, request.preferredAccountId, Date.now(), { escalateToGemini: request.escalateToGemini });
  const selected = orderedAccounts.slice(0, 3);
  return Promise.all(selected.map(async (account) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), providerTimeoutMs);
    const startedAt = Date.now();
    try {
      const result = await executeProvider(account, request, controller.signal);
      const latencyMs = Date.now() - startedAt;
      recordProviderAttempt(account.provider, true, latencyMs);
      tracker.recordSuccess(account, result, workspaceId);
      return { ok: true as const, ...result, latencyMs };
    } catch (error) {
      const latencyMs = Date.now() - startedAt;
      recordProviderAttempt(account.provider, false, latencyMs);
      const classified = classifyProviderError(error);
      const attempt: FailedAttempt = { accountId: account.id, keyId: keyIdForAccount(account), provider: account.provider, ...classified };
      tracker.recordFailure(account, attempt, workspaceId);
      return {
        ok: false as const,
        provider: account.provider,
        accountId: account.id,
        model: account.model,
        latencyMs,
        status: classified.status,
        reason: classified.reason,
      };
    } finally {
      clearTimeout(timer);
    }
  }));
}
