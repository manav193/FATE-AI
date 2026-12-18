import { executeProvider, executeProviderStream, classifyProviderError } from "./adapters";
import { chatMaxOutputBytes, providerTimeoutMs } from "./config";
import { keyIdForAccount, LimitsTracker } from "./limits-tracker";
import { recordProviderAttempt } from "./metrics";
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
): Promise<{ result: ProviderResult; attempts: FailedAttempt[] }> {
  const attempts: FailedAttempt[] = [];
  const orderedAccounts = tracker.selectRoutes(accounts, request.preferredAccountId, Date.now(), { escalateToGemini: request.escalateToGemini });
  if (!orderedAccounts.length && accounts.some((account) => account.enabled)) {
    throw new NoRouteError(cooldownAttempts(accounts, tracker));
  }

  for (const account of orderedAccounts) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), providerTimeoutMs);
    const startedAt = Date.now();

    try {
      const result = await executeProvider(account, request, controller.signal);
      recordProviderAttempt(account.provider, true, Date.now() - startedAt);
      tracker.recordSuccess(account, result, workspaceId);
      return { result, attempts };
    } catch (error) {
      recordProviderAttempt(account.provider, false, Date.now() - startedAt);
      const classified = classifyProviderError(error);
      const attempt: FailedAttempt = { accountId: account.id, keyId: keyIdForAccount(account), provider: account.provider, ...classified };
      tracker.recordFailure(account, attempt, workspaceId);
      attempts.push(attempt);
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
): Promise<{ result: ProviderResult; attempts: FailedAttempt[] }> {
  const attempts: FailedAttempt[] = [];
  const orderedAccounts = tracker.selectRoutes(accounts, request.preferredAccountId, Date.now(), { escalateToGemini: request.escalateToGemini });
  if (!orderedAccounts.length && accounts.some((account) => account.enabled)) {
    throw new NoRouteError(cooldownAttempts(accounts, tracker));
  }
  for (const [index, account] of orderedAccounts.entries()) {
    if (clientSignal.aborted) throw new StreamCancelledError();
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
      recordProviderAttempt(account.provider, true, Date.now() - startedAt);
      tracker.recordSuccess(account, result, workspaceId);
      return { result, attempts };
    } catch (error) {
      recordProviderAttempt(account.provider, false, Date.now() - startedAt);
      if (clientSignal.aborted) throw new StreamCancelledError();
      const classified = timedOut ? { retryable: true, reason: "Provider stream timed out" } : classifyProviderError(error);
      const attempt: FailedAttempt = { accountId: account.id, keyId: keyIdForAccount(account), provider: account.provider, ...classified };
      tracker.recordFailure(account, attempt, workspaceId);
      attempts.push(attempt);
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
