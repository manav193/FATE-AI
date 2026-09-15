import { executeProvider, executeProviderStream, classifyProviderError } from "./adapters";
import { chatMaxOutputBytes, providerTimeoutMs } from "./config";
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

function ordered(accounts: ProviderAccount[], preferredAccountId?: string) {
  return preferredAccountId
    ? [...accounts].sort((left, right) => Number(right.id === preferredAccountId) - Number(left.id === preferredAccountId))
    : accounts;
}

export async function routeChat(accounts: ProviderAccount[], request: ChatRequest): Promise<{ result: ProviderResult; attempts: FailedAttempt[] }> {
  const attempts: FailedAttempt[] = [];
  const orderedAccounts = ordered(accounts, request.preferredAccountId);

  for (const account of orderedAccounts) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), providerTimeoutMs);
    const startedAt = Date.now();

    try {
      const result = await executeProvider(account, request, controller.signal);
      recordProviderAttempt(account.provider, true, Date.now() - startedAt);
      return { result, attempts };
    } catch (error) {
      recordProviderAttempt(account.provider, false, Date.now() - startedAt);
      const classified = classifyProviderError(error);
      attempts.push({ accountId: account.id, provider: account.provider, ...classified });
    } finally {
      clearTimeout(timer);
    }
  }

  throw new NoRouteError(attempts);
}

export async function routeChatStream(accounts: ProviderAccount[], request: ChatRequest, clientSignal: AbortSignal, callbacks: RouteStreamCallbacks, timeoutMs = providerTimeoutMs, outputLimitBytes = chatMaxOutputBytes()): Promise<{ result: ProviderResult; attempts: FailedAttempt[] }> {
  const attempts: FailedAttempt[] = [];
  const orderedAccounts = ordered(accounts, request.preferredAccountId);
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
      return { result, attempts };
    } catch (error) {
      recordProviderAttempt(account.provider, false, Date.now() - startedAt);
      if (clientSignal.aborted) throw new StreamCancelledError();
      const classified = timedOut ? { retryable: true, reason: "Provider stream timed out" } : classifyProviderError(error);
      const attempt: FailedAttempt = { accountId: account.id, provider: account.provider, ...classified };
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

export async function compareChat(accounts: ProviderAccount[], request: ChatRequest) {
  const selected = accounts.slice(0, 3);
  return Promise.all(selected.map(async (account) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), providerTimeoutMs);
    const startedAt = Date.now();
    try {
      const result = await executeProvider(account, request, controller.signal);
      const latencyMs = Date.now() - startedAt;
      recordProviderAttempt(account.provider, true, latencyMs);
      return { ok: true as const, ...result, latencyMs };
    } catch (error) {
      const latencyMs = Date.now() - startedAt;
      recordProviderAttempt(account.provider, false, latencyMs);
      const classified = classifyProviderError(error);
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
