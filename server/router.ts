import { randomUUID } from "node:crypto";
import { executeProvider, executeProviderStream, classifyProviderError } from "./adapters";
import { chatMaxInputTokens, chatMaxOutputBytes, compareMaxTokens, compareTimeoutMs, maskApiKey, providerTimeoutMs, providerTotalTimeoutMs, streamFirstTokenTimeoutMs, streamIdleTimeoutMs } from "./config";
import { keyIdForAccount, LimitsTracker } from "./limits-tracker";
import { recordProviderAttempt } from "./metrics";
import { evictUnavailableModel, isModelMarkedNonFree, isModelMarkedUnavailable, isModelVerifiedExplicitFree, markModelNonFree } from "./model-catalog";
import { isUltraLargeSlowModel } from "./model-routing";
import { isOpenRouterModelVerifiedFreeInCache } from "./openrouter-models";
import type { ChatMessage, ChatRequest, FailedAttempt, ProviderAccount, ProviderName, ProviderResult } from "./types";

const MAX_CONSECUTIVE_4XX_PER_PROVIDER = 2;
const PAID_ONLY_DEFAULT_PROVIDERS = new Set<ProviderName>(["openai", "anthropic", "openai-compatible"]);
const TRUNCATION_NOTICE = "\n...[truncated to fit token limit]";

export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4) + 8;
}

function truncateToTokenBudget(content: string, maxTokens: number): string {
  const maxChars = Math.max(128, (maxTokens - 8) * 4);
  if (content.length <= maxChars) return content;
  const keep = Math.max(64, maxChars - TRUNCATION_NOTICE.length);
  return content.slice(0, keep) + TRUNCATION_NOTICE;
}

export function fitMessagesToTokenBudget(messages: ChatMessage[], maxInputTokens = chatMaxInputTokens()): ChatMessage[] {
  if (!messages.length) return [];
  const totalEstimate = messages.reduce((sum, message) => sum + estimateTokens(message.content), 0);
  if (totalEstimate <= maxInputTokens) return messages;

  const systemMessages = messages.filter((message) => message.role === "system");
  const nonSystem = messages.filter((message) => message.role !== "system");
  const budget = Math.max(512, maxInputTokens);

  // Reserve up to 30% of the budget for system instructions when non-system turns exist.
  const systemBudget = nonSystem.length ? Math.max(256, Math.floor(budget * 0.3)) : budget;
  let remaining = budget;
  let systemUsed = 0;
  const keptSystem: ChatMessage[] = [];
  for (const message of systemMessages) {
    const allowed = Math.max(0, systemBudget - systemUsed);
    if (allowed <= 64) break;
    const est = estimateTokens(message.content);
    if (est <= allowed) {
      keptSystem.push(message);
      systemUsed += est;
    } else {
      const trimmed = truncateToTokenBudget(message.content, allowed);
      keptSystem.push({ ...message, content: trimmed });
      systemUsed += estimateTokens(trimmed);
      break;
    }
  }
  remaining = Math.max(256, budget - systemUsed);

  if (!nonSystem.length) return keptSystem;

  // Always preserve the latest message (trimmed if needed), then include as many recent prior turns as fit.
  const latest = nonSystem[nonSystem.length - 1];
  const latestEst = estimateTokens(latest.content);
  const keptTail: ChatMessage[] = [];
  if (latestEst <= remaining) {
    keptTail.push(latest);
    remaining -= latestEst;
  } else {
    const trimmedLatest = truncateToTokenBudget(latest.content, remaining);
    keptTail.push({ ...latest, content: trimmedLatest });
    remaining = 0;
  }

  const keptMiddle: ChatMessage[] = [];
  for (let idx = nonSystem.length - 2; idx >= 0 && remaining > 64; idx -= 1) {
    const candidate = nonSystem[idx];
    const est = estimateTokens(candidate.content);
    if (est <= remaining) {
      keptMiddle.unshift(candidate);
      remaining -= est;
    } else if (remaining >= 256) {
      const trimmed = truncateToTokenBudget(candidate.content, remaining);
      keptMiddle.unshift({ ...candidate, content: trimmed });
      remaining = 0;
      break;
    } else {
      break;
    }
  }

  return [...keptSystem, ...keptMiddle, ...keptTail];
}

function preDispatchPaidBlockReason(account: ProviderAccount): string | null {
  const keyId = keyIdForAccount(account);
  if (isModelMarkedNonFree(account.provider, account.model, keyId)) {
    return "Blocked runtime non-free or billing-gated model";
  }
  if (PAID_ONLY_DEFAULT_PROVIDERS.has(account.provider) && !isModelVerifiedExplicitFree(account.provider, account.model)) {
    return `Paid-only provider ${account.provider} blocked by zero-paid-models policy`;
  }
  if (account.provider === "openrouter") {
    const cachedFree = isOpenRouterModelVerifiedFreeInCache(account.model);
    if (cachedFree === false || (cachedFree === null && !account.model.endsWith(":free"))) {
      return "Paid or unverified OpenRouter model blocked by zero-paid-models policy";
    }
  }
  if (isModelMarkedUnavailable(account.provider, account.model)) {
    return "Model is currently marked unavailable";
  }
  return null;
}

function isClientOrModelFailure(attempt: Pick<FailedAttempt, "status" | "modelUnavailable" | "tokenLimitExceeded">): boolean {
  if (attempt.tokenLimitExceeded) return false;
  return Boolean(attempt.modelUnavailable) || attempt.status === 400 || attempt.status === 404 || attempt.status === 410 || attempt.status === 422;
}

function nextEligibleRoute(
  orderedAccounts: ProviderAccount[],
  startIndex: number,
  providerBadFailures: Map<ProviderName, number>,
  tracker?: LimitsTracker,
): ProviderAccount | null {
  for (let idx = startIndex; idx < orderedAccounts.length; idx += 1) {
    const candidate = orderedAccounts[idx];
    if ((providerBadFailures.get(candidate.provider) ?? 0) >= MAX_CONSECUTIVE_4XX_PER_PROVIDER) continue;
    if (tracker && tracker.isOnCooldown(keyIdForAccount(candidate))) continue;
    return candidate;
  }
  return null;
}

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
  totalTimeoutMs?: number;
  onModelUnavailable?: (account: ProviderAccount) => void;
}

function safeMaskedKeyLabel(account: ProviderAccount): string {
  const base = (account.label || account.keyId || account.id)
    .replace(/\b(?:sk-[A-Za-z0-9_-]{6,}|AIza[A-Za-z0-9_-]{6,}|gsk_[A-Za-z0-9_-]{6,}|nvapi-[A-Za-z0-9_-]{6,})/g, "[redacted]");
  if (account.provider === "ollama") return `${base} (local)`;
  const masked = maskApiKey(account.apiKey);
  return masked ? `${base} (${masked})` : base;
}

export function failoverReasonCode(attempt: Pick<FailedAttempt, "status" | "reason" | "modelUnavailable" | "billingRequired" | "tokenLimitExceeded">): string {
  if (attempt.billingRequired) return "billing_required";
  if (attempt.tokenLimitExceeded || attempt.status === 413) return "token_limit";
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

function logRouterEvent(event: "router_attempt" | "router_failover" | "router_success" | "router_abort" | "router_error" | "compare_attempt" | "compare_error", payload: Record<string, unknown>) {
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
  const providerBadFailures = new Map<ProviderName, number>();
  const requestId = options.requestId || randomUUID();
  const orderedAccounts = tracker.selectRoutes(accounts, request.preferredAccountId, Date.now(), { escalateToGemini: request.escalateToGemini });
  if (!orderedAccounts.length && accounts.some((account) => account.enabled)) {
    throw new NoRouteError(cooldownAttempts(accounts, tracker));
  }

  const deadline = Date.now() + (options.totalTimeoutMs ?? providerTotalTimeoutMs());
  let activeInputBudget = chatMaxInputTokens();

  for (const [index, account] of orderedAccounts.entries()) {
    const blockedReason = preDispatchPaidBlockReason(account);
    if (blockedReason) {
      const attempt: FailedAttempt = {
        accountId: account.id,
        keyId: keyIdForAccount(account),
        provider: account.provider,
        retryable: false,
        reason: blockedReason,
        billingRequired: true,
      };
      attempts.push(attempt);
      const nextAccount = nextEligibleRoute(orderedAccounts, index + 1, providerBadFailures, tracker);
      logRouterEvent("router_failover", {
        requestId,
        fromProvider: account.provider,
        fromModel: account.model,
        reason: "paid_model_blocked",
        statusCode: null,
        errorDetail: blockedReason,
        latencyMs: 0,
        nextProvider: nextAccount?.provider ?? null,
        nextModel: nextAccount?.model ?? null,
      });
      continue;
    }
    if (tracker.isOnCooldown(keyIdForAccount(account))) {
      continue;
    }
    if ((providerBadFailures.get(account.provider) ?? 0) >= MAX_CONSECUTIVE_4XX_PER_PROVIDER) {
      continue;
    }
    const remainingBudget = deadline - Date.now();
    if (attempts.length > 0 && remainingBudget < 1_500) {
      break;
    }
    const attemptTimeoutMs = Math.max(1_000, Math.min(providerTimeoutMs, remainingBudget > 0 ? remainingBudget : providerTimeoutMs));
    const isFallback = attempts.length > 0;
    logRouterEvent("router_attempt", {
      requestId,
      provider: account.provider,
      keyLabel: safeMaskedKeyLabel(account),
      model: account.model,
      attemptIndex: attempts.length + 1,
      isFallback,
    });
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), attemptTimeoutMs);
    const startedAt = Date.now();
    const fittedMessages = fitMessagesToTokenBudget(request.messages, activeInputBudget);
    const effectiveRequest: ChatRequest = fittedMessages === request.messages ? request : { ...request, messages: fittedMessages };

    try {
      const result = await executeProvider(account, effectiveRequest, controller.signal);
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
      if (attempt.tokenLimitExceeded) {
        activeInputBudget = Math.max(2_048, Math.floor(activeInputBudget * 0.5));
      }
      if (isClientOrModelFailure(attempt)) {
        providerBadFailures.set(account.provider, (providerBadFailures.get(account.provider) ?? 0) + 1);
      }
      if (attempt.billingRequired) {
        markModelNonFree(
          account.provider,
          account.model,
          accounts,
          keyIdForAccount(account),
          attempt.status === 402 || /paid (?:plan|tier|only|model)/i.test(attempt.errorDetail || ""),
          { reason: attempt.errorDetail ?? attempt.reason, statusCode: attempt.status },
        );
      }
      if (attempt.modelUnavailable) {
        if (options.onModelUnavailable) options.onModelUnavailable(account);
        else evictUnavailableModel(account.provider, account.model, accounts, { reason: attempt.errorDetail ?? attempt.reason, statusCode: attempt.status ?? 404, keyId: keyIdForAccount(account) });
      }
      attempts.push(attempt);
      const nextAccount = nextEligibleRoute(orderedAccounts, index + 1, providerBadFailures, tracker);
      logRouterEvent("router_failover", {
        requestId,
        fromProvider: account.provider,
        fromModel: account.model,
        reason: failoverReasonCode(attempt),
        statusCode: attempt.status ?? null,
        errorDetail: attempt.errorDetail ?? attempt.reason,
        latencyMs,
        nextProvider: nextAccount?.provider ?? null,
        nextModel: nextAccount?.model ?? null,
      });
    } finally {
      clearTimeout(timer);
    }
  }

  logRouterEvent("router_error", {
    requestId,
    attempts: attempts.length,
    reason: summarizeFallbackReason(attempts) ?? "no_healthy_route",
  });
  throw new NoRouteError(attempts);
}

export async function routeChatStream(
  accounts: ProviderAccount[],
  request: ChatRequest,
  clientSignal: AbortSignal,
  callbacks: RouteStreamCallbacks,
  timeoutMs?: number,
  outputLimitBytes = chatMaxOutputBytes(),
  tracker: LimitsTracker = new LimitsTracker(),
  workspaceId?: string,
  options: RouterOptions = {},
): Promise<{ result: ProviderResult; attempts: FailedAttempt[]; fallbackUsed: boolean; fallbackReason?: string }> {
  const attempts: FailedAttempt[] = [];
  const providerBadFailures = new Map<ProviderName, number>();
  const requestId = options.requestId || randomUUID();
  const orderedAccounts = tracker.selectRoutes(accounts, request.preferredAccountId, Date.now(), { escalateToGemini: request.escalateToGemini });
  if (!orderedAccounts.length && accounts.some((account) => account.enabled)) {
    throw new NoRouteError(cooldownAttempts(accounts, tracker));
  }
  const firstTokenTimeoutMs = timeoutMs ?? streamFirstTokenTimeoutMs();
  const idleTimeoutMs = timeoutMs ?? streamIdleTimeoutMs();
  const maxStreamDurationMs = timeoutMs !== undefined ? Math.max(timeoutMs * 6, 30_000) : Math.max(firstTokenTimeoutMs * 6, 180_000);
  let activeInputBudget = chatMaxInputTokens();

  for (const [index, account] of orderedAccounts.entries()) {
    if (clientSignal.aborted) throw new StreamCancelledError();
    const blockedReason = preDispatchPaidBlockReason(account);
    if (blockedReason) {
      const attempt: FailedAttempt = {
        accountId: account.id,
        keyId: keyIdForAccount(account),
        provider: account.provider,
        retryable: false,
        reason: blockedReason,
        billingRequired: true,
      };
      attempts.push(attempt);
      const nextAccount = nextEligibleRoute(orderedAccounts, index + 1, providerBadFailures, tracker);
      logRouterEvent("router_failover", {
        requestId,
        fromProvider: account.provider,
        fromModel: account.model,
        reason: "paid_model_blocked",
        statusCode: null,
        errorDetail: blockedReason,
        latencyMs: 0,
        nextProvider: nextAccount?.provider ?? null,
        nextModel: nextAccount?.model ?? null,
      });
      await callbacks.onFailover?.(attempt);
      continue;
    }
    if (tracker.isOnCooldown(keyIdForAccount(account))) {
      continue;
    }
    if ((providerBadFailures.get(account.provider) ?? 0) >= MAX_CONSECUTIVE_4XX_PER_PROVIDER) {
      continue;
    }
    const isFallback = attempts.length > 0;
    const attemptNumber = attempts.length + 1;
    logRouterEvent("router_attempt", {
      requestId,
      provider: account.provider,
      keyLabel: safeMaskedKeyLabel(account),
      model: account.model,
      attemptIndex: attemptNumber,
      isFallback,
    });
    await callbacks.onAttempt?.(account, attemptNumber);
    const controller = new AbortController();
    let timedOut = false;
    const onClientAbort = () => controller.abort();
    clientSignal.addEventListener("abort", onClientAbort, { once: true });
    let activityTimer = setTimeout(() => { timedOut = true; controller.abort(); }, firstTokenTimeoutMs);
    const maxDurationTimer = setTimeout(() => { timedOut = true; controller.abort(); }, maxStreamDurationMs);
    const resetIdleTimer = () => {
      clearTimeout(activityTimer);
      activityTimer = setTimeout(() => { timedOut = true; controller.abort(); }, idleTimeoutMs);
    };
    const startedAt = Date.now();
    let partialText = "";
    let outputBytes = 0;
    const fittedMessages = fitMessagesToTokenBudget(request.messages, activeInputBudget);
    const effectiveRequest: ChatRequest = fittedMessages === request.messages ? request : { ...request, messages: fittedMessages };
    try {
      const result = await executeProviderStream(account, effectiveRequest, controller.signal, {
        onReady: () => { void callbacks.onRoute?.(account, attempts.length); },
        onToken: (text) => {
          resetIdleTimer();
          const bytes = Buffer.byteLength(text, "utf8");
          if (outputBytes + bytes > outputLimitBytes) {
            controller.abort();
            throw new Error("Provider stream exceeded the output-size limit");
          }
          outputBytes += bytes;
          partialText += text;
          callbacks.onToken(text);
        },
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
      if (clientSignal.aborted) {
        logRouterEvent("router_abort", {
          requestId,
          provider: account.provider,
          model: account.model,
          attemptIndex: attemptNumber,
          latencyMs,
          reason: "client_aborted",
        });
        throw new StreamCancelledError();
      }
      const classified = timedOut ? { retryable: true, reason: "Provider stream timed out" } : classifyProviderError(error);
      const attempt: FailedAttempt = { accountId: account.id, keyId: keyIdForAccount(account), provider: account.provider, ...classified };
      tracker.recordFailure(account, attempt, workspaceId);
      if (attempt.tokenLimitExceeded) {
        activeInputBudget = Math.max(2_048, Math.floor(activeInputBudget * 0.5));
      }
      if (isClientOrModelFailure(attempt)) {
        providerBadFailures.set(account.provider, (providerBadFailures.get(account.provider) ?? 0) + 1);
      }
      if (attempt.billingRequired) {
        markModelNonFree(
          account.provider,
          account.model,
          accounts,
          keyIdForAccount(account),
          attempt.status === 402 || /paid (?:plan|tier|only|model)/i.test(attempt.errorDetail || ""),
          { reason: attempt.errorDetail ?? attempt.reason, statusCode: attempt.status },
        );
      }
      if (attempt.modelUnavailable) {
        if (options.onModelUnavailable) options.onModelUnavailable(account);
        else evictUnavailableModel(account.provider, account.model, accounts, { reason: attempt.errorDetail ?? attempt.reason, statusCode: attempt.status ?? 404, keyId: keyIdForAccount(account) });
      }
      attempts.push(attempt);
      if (partialText) {
        logRouterEvent("router_error", {
          requestId,
          provider: account.provider,
          model: account.model,
          attemptIndex: attemptNumber,
          latencyMs,
          reason: failoverReasonCode(attempt),
          statusCode: attempt.status ?? null,
          errorDetail: attempt.errorDetail ?? attempt.reason,
          partial: true,
        });
        throw new StreamInterruptedError(attempt, attempts, partialText);
      }
      const nextAccount = nextEligibleRoute(orderedAccounts, index + 1, providerBadFailures, tracker);
      logRouterEvent("router_failover", {
        requestId,
        fromProvider: account.provider,
        fromModel: account.model,
        reason: failoverReasonCode(attempt),
        statusCode: attempt.status ?? null,
        errorDetail: attempt.errorDetail ?? attempt.reason,
        latencyMs,
        nextProvider: nextAccount?.provider ?? null,
        nextModel: nextAccount?.model ?? null,
      });
      await callbacks.onFailover?.(attempt);
    } finally {
      clearTimeout(activityTimer);
      clearTimeout(maxDurationTimer);
      clientSignal.removeEventListener("abort", onClientAbort);
    }
  }
  logRouterEvent("router_error", {
    requestId,
    attempts: attempts.length,
    reason: summarizeFallbackReason(attempts) ?? "no_healthy_route",
  });
  throw new NoRouteError(attempts);
}

export async function compareChat(
  accounts: ProviderAccount[],
  request: ChatRequest,
  tracker: LimitsTracker = new LimitsTracker(),
  workspaceId?: string,
  options: RouterOptions & { timeoutMs?: number } = {},
) {
  const requestId = options.requestId || randomUUID();
  const timeoutMs = options.timeoutMs ?? compareTimeoutMs;
  const compareDeadline = Date.now() + Math.max(timeoutMs + 10_000, Math.min(Math.round(timeoutMs * 1.75), 45_000));
  const orderedAccounts = tracker.selectRoutes(accounts, request.preferredAccountId, Date.now(), { escalateToGemini: request.escalateToGemini });
  const preEligible = orderedAccounts.filter((account) => !preDispatchPaidBlockReason(account));
  const poolToRank = preEligible.length ? preEligible : orderedAccounts;
  const fastFirst = [
    ...poolToRank.filter((account) => !isUltraLargeSlowModel(account.model)),
    ...poolToRank.filter((account) => isUltraLargeSlowModel(account.model)),
  ];

  // Pick explicitly requested accounts (up to 3) when provided; otherwise auto-pick up to 3 distinct provider slots
  const selected: ProviderAccount[] = [];
  const usedProviders = new Set<ProviderName>();
  const claimedModels = new Set<string>();
  const modelKey = (account: ProviderAccount) => `${account.provider}:${account.model}`;

  const requestedIds = request.accountIds?.map((id) => id.trim()).filter(Boolean) ?? [];
  if (requestedIds.length > 0) {
    const seenRequested = new Set<string>();
    for (const id of requestedIds) {
      if (selected.length >= 3 || seenRequested.has(id)) continue;
      seenRequested.add(id);
      const match = fastFirst.find((account) => account.id === id)
        ?? orderedAccounts.find((account) => account.id === id);
      if (!match || claimedModels.has(modelKey(match))) continue;
      selected.push(match);
      usedProviders.add(match.provider);
      claimedModels.add(modelKey(match));
    }
  } else {
    for (const account of fastFirst) {
      if (selected.length >= 3) break;
      if (usedProviders.has(account.provider) || claimedModels.has(modelKey(account))) continue;
      selected.push(account);
      usedProviders.add(account.provider);
      claimedModels.add(modelKey(account));
    }
    for (const account of fastFirst) {
      if (selected.length >= 3) break;
      if (claimedModels.has(modelKey(account))) continue;
      selected.push(account);
      claimedModels.add(modelKey(account));
    }
  }

  const claimReplacement = (failedProvider: ProviderName): ProviderAccount | null => {
    const isCandidateReady = (candidate: ProviderAccount) =>
      !claimedModels.has(modelKey(candidate))
      && !preDispatchPaidBlockReason(candidate)
      && !tracker.isOnCooldown(keyIdForAccount(candidate));

    const sameProvider = fastFirst.find((candidate) => candidate.provider === failedProvider && isCandidateReady(candidate));
    if (sameProvider) {
      claimedModels.add(modelKey(sameProvider));
      return sameProvider;
    }
    const diffProvider = fastFirst.find((candidate) => !usedProviders.has(candidate.provider) && isCandidateReady(candidate));
    if (diffProvider) {
      usedProviders.add(diffProvider.provider);
      claimedModels.add(modelKey(diffProvider));
      return diffProvider;
    }
    const anyRemaining = fastFirst.find(isCandidateReady);
    if (anyRemaining) {
      claimedModels.add(modelKey(anyRemaining));
      return anyRemaining;
    }
    return null;
  };

  type SlotOutcome =
    | { ok: true; provider: ProviderName; accountId: string; model: string; text: string; usage?: ProviderResult["usage"]; finishReason?: string; latencyMs: number }
    | { ok: false; provider: ProviderName; accountId: string; model: string; latencyMs: number; status?: number; reason: string };

  const fittedMessages = fitMessagesToTokenBudget(request.messages, chatMaxInputTokens());
  const compareRequest: ChatRequest = {
    ...request,
    messages: fittedMessages,
    maxTokens: request.maxTokens ?? compareMaxTokens(),
  };
  const attemptOne = async (account: ProviderAccount, attemptBudgetMs: number): Promise<{ outcome: SlotOutcome; retryableSlotFailure: boolean }> => {
    const blockedReason = preDispatchPaidBlockReason(account);
    if (blockedReason) {
      logRouterEvent("compare_error", {
        requestId,
        provider: account.provider,
        keyLabel: safeMaskedKeyLabel(account),
        model: account.model,
        reason: "paid_model_blocked",
        statusCode: null,
        errorDetail: blockedReason,
        latencyMs: 0,
      });
      return {
        outcome: {
          ok: false as const,
          provider: account.provider,
          accountId: account.id,
          model: account.model,
          latencyMs: 0,
          reason: blockedReason,
        },
        retryableSlotFailure: false,
      };
    }
    logRouterEvent("compare_attempt", {
      requestId,
      provider: account.provider,
      keyLabel: safeMaskedKeyLabel(account),
      model: account.model,
    });
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, Math.max(1_000, attemptBudgetMs));
    const startedAt = Date.now();
    try {
      const result = await executeProvider(account, compareRequest, controller.signal);
      const latencyMs = Date.now() - startedAt;
      recordProviderAttempt(account.provider, true, latencyMs);
      tracker.recordSuccess(account, result, workspaceId);
      return { outcome: { ok: true as const, ...result, latencyMs }, retryableSlotFailure: false };
    } catch (error) {
      const latencyMs = Date.now() - startedAt;
      recordProviderAttempt(account.provider, false, latencyMs);
      const classified = timedOut
        ? { retryable: true, reason: `Provider compare timed out after ${Math.round(attemptBudgetMs / 1000)}s`, errorDetail: "Compare request exceeded timeout" }
        : classifyProviderError(error);
      const attempt: FailedAttempt = { accountId: account.id, keyId: keyIdForAccount(account), provider: account.provider, ...classified };
      tracker.recordFailure(account, attempt, workspaceId);
      if (attempt.billingRequired) {
        markModelNonFree(
          account.provider,
          account.model,
          accounts,
          keyIdForAccount(account),
          attempt.status === 402 || /paid (?:plan|tier|only|model)/i.test(attempt.errorDetail || ""),
          { reason: attempt.errorDetail ?? attempt.reason, statusCode: attempt.status },
        );
      }
      if (attempt.modelUnavailable) {
        if (options.onModelUnavailable) options.onModelUnavailable(account);
        else evictUnavailableModel(account.provider, account.model, accounts, { reason: attempt.errorDetail ?? attempt.reason, statusCode: attempt.status ?? 404, keyId: keyIdForAccount(account) });
      }
      logRouterEvent("compare_error", {
        requestId,
        provider: account.provider,
        keyLabel: safeMaskedKeyLabel(account),
        model: account.model,
        reason: failoverReasonCode(attempt),
        statusCode: attempt.status ?? null,
        errorDetail: attempt.errorDetail ?? attempt.reason,
        latencyMs,
      });
      const fastRetryableFailure = !timedOut && Boolean(
        attempt.modelUnavailable
        || attempt.billingRequired
        || attempt.tokenLimitExceeded
        || attempt.status === 429
        || attempt.status === 400
        || attempt.status === 401
        || attempt.status === 403
        || (attempt.status !== undefined && attempt.status >= 500)
        || /offline|unreachable|connection failed/i.test(attempt.reason),
      );
      return {
        outcome: {
          ok: false as const,
          provider: account.provider,
          accountId: account.id,
          model: account.model,
          latencyMs,
          status: classified.status,
          reason: classified.reason,
        },
        retryableSlotFailure: fastRetryableFailure,
      };
    } finally {
      clearTimeout(timer);
    }
  };

  return Promise.all(selected.map(async (account) => {
    const first = await attemptOne(account, timeoutMs);
    const remainingBudget = compareDeadline - Date.now();
    if (!first.outcome.ok && first.retryableSlotFailure && remainingBudget >= 4_000) {
      const replacement = claimReplacement(account.provider);
      if (replacement) {
        const retried = await attemptOne(replacement, Math.min(timeoutMs, remainingBudget));
        return retried.outcome;
      }
    }
    return first.outcome;
  }));
}
