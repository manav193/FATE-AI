import { maskApiKey } from "./config";
import type { PersistedKeyTelemetryRow, SecurityStore } from "./security-store";
import type { FailedAttempt, ProviderAccount, ProviderName, ProviderResult, RateLimitHeadersSnapshot } from "./types";

export type QuotaSource = "local_unlimited" | "provider_live" | "estimated_header_tracked";
export type KeyRuntimeStatus = "unlimited" | "offline" | "healthy" | "cooldown" | "error";

export interface OpenRouterKeyLiveInfo {
  limit: number | null;
  remaining: number | null;
  usage: number | null;
  usageDaily: number | null;
  isFreeTier: boolean | null;
  rateLimitRequests: number | null;
  rateLimitInterval: string | null;
  fetchedAt: string;
}

export interface KeyLimitStatus {
  keyId: string;
  label: string;
  provider: ProviderName;
  maskedKey: string;
  source: "env" | "vault" | "local";
  models: string[];
  quotaSource: QuotaSource;
  quotaLabel: string;
  quotaNote?: string | null;
  status: KeyRuntimeStatus;
  rpmUsed: number;
  rpmLimit: number | null;
  rpdUsed: number;
  rpdLimit: number | null;
  tpmLimit: number | null;
  estimatedRemainingRpm: number | null;
  estimatedRemainingRpd: number | null;
  estimatedRemainingTokens: number | null;
  promptTokensToday: number;
  completionTokensToday: number;
  totalTokensToday: number;
  headers: RateLimitHeadersSnapshot | null;
  liveInfo: OpenRouterKeyLiveInfo | null;
  cooldownUntil: string | null;
  cooldownRemainingMs: number;
  cooldownReason: string | null;
  lastError: string | null;
  lastErrorStatus: number | null;
  lastErrorAt: string | null;
  lastUsedAt: string | null;
}

export interface LimitsSnapshot {
  generatedAt: string;
  utcDate: string;
  keys: KeyLimitStatus[];
  summary: {
    totalKeys: number;
    healthyKeys: number;
    cooldownKeys: number;
    errorKeys: number;
    offlineKeys: number;
    unlimitedKeys: number;
    requestsToday: number;
    promptTokensToday: number;
    completionTokensToday: number;
    totalTokensToday: number;
  };
}

interface KeyState {
  keyId: string;
  provider: ProviderName;
  label: string;
  maskedKey: string;
  rpmLimit?: number;
  rpdLimit?: number;
  tpmLimit?: number;
  minuteKey: string;
  rpmUsed: number;
  tokensUsedThisMinute: number;
  dayKey: string;
  rpdUsed: number;
  promptTokensToday: number;
  completionTokensToday: number;
  totalTokensToday: number;
  headers: RateLimitHeadersSnapshot | null;
  cooldownUntilMs: number | null;
  cooldownReason: string | null;
  lastError: string | null;
  lastErrorStatus: number | null;
  lastErrorAt: string | null;
  consecutiveFailures: number;
  lastUsedAtMs: number;
  lastUsedAt: string | null;
  liveInfo: OpenRouterKeyLiveInfo | null;
}

function finiteNonNegative(raw: string | null): number | undefined {
  if (!raw || !raw.trim()) return undefined;
  const parsed = Number(raw.trim());
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

export function parseRetryAfterMs(raw: string | null, now = Date.now()): number | undefined {
  if (!raw || !raw.trim()) return undefined;
  const trimmed = raw.trim();
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.round(seconds * 1000);
  }
  const timestamp = Date.parse(trimmed);
  if (Number.isFinite(timestamp)) {
    return Math.max(0, timestamp - now);
  }
  return undefined;
}

function parseDurationMs(raw: string): number | undefined {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return undefined;
  const tokenPattern = /(\d+(?:\.\d+)?)(ms|s|m|h|d)/g;
  let total = 0;
  let matched = 0;
  for (const match of trimmed.matchAll(tokenPattern)) {
    matched += match[0].length;
    const value = Number(match[1]);
    const unit = match[2];
    if (!Number.isFinite(value)) return undefined;
    if (unit === "ms") total += value;
    else if (unit === "s") total += value * 1000;
    else if (unit === "m") total += value * 60_000;
    else if (unit === "h") total += value * 3_600_000;
    else if (unit === "d") total += value * 86_400_000;
  }
  return matched === trimmed.length && total >= 0 ? Math.round(total) : undefined;
}

export function parseResetTimestamp(raw: string | null, now = Date.now()): string | undefined {
  if (!raw || !raw.trim()) return undefined;
  const trimmed = raw.trim();
  const durationMs = parseDurationMs(trimmed);
  if (durationMs !== undefined) {
    return new Date(now + durationMs).toISOString();
  }
  const numeric = Number(trimmed);
  if (Number.isFinite(numeric) && numeric >= 0) {
    if (numeric >= 1_000_000_000_000) return new Date(numeric).toISOString();
    if (numeric >= 1_000_000_000) return new Date(numeric * 1000).toISOString();
    return new Date(now + numeric * 1000).toISOString();
  }
  const parsed = Date.parse(trimmed);
  if (Number.isFinite(parsed)) {
    return new Date(parsed).toISOString();
  }
  return undefined;
}

export function extractRateLimitHeaders(headers: Headers, now = Date.now()): RateLimitHeadersSnapshot | undefined {
  const rawRetryAfter = headers.get("retry-after");
  const retryAfterMs = parseRetryAfterMs(rawRetryAfter, now);
  const limitRequests = finiteNonNegative(
    headers.get("x-ratelimit-limit-requests")
      ?? headers.get("x-ratelimit-limit")
      ?? headers.get("anthropic-ratelimit-requests-limit"),
  );
  const remainingRequests = finiteNonNegative(
    headers.get("x-ratelimit-remaining-requests")
      ?? headers.get("x-ratelimit-remaining")
      ?? headers.get("anthropic-ratelimit-requests-remaining"),
  );
  const resetRequestsAt = parseResetTimestamp(
    headers.get("x-ratelimit-reset-requests")
      ?? headers.get("x-ratelimit-reset")
      ?? headers.get("anthropic-ratelimit-requests-reset"),
    now,
  );
  const limitTokens = finiteNonNegative(
    headers.get("x-ratelimit-limit-tokens")
      ?? headers.get("anthropic-ratelimit-tokens-limit"),
  );
  const remainingTokens = finiteNonNegative(
    headers.get("x-ratelimit-remaining-tokens")
      ?? headers.get("anthropic-ratelimit-tokens-remaining"),
  );
  const resetTokensAt = parseResetTimestamp(
    headers.get("x-ratelimit-reset-tokens")
      ?? headers.get("anthropic-ratelimit-tokens-reset"),
    now,
  );

  if (
    retryAfterMs === undefined
    && limitRequests === undefined
    && remainingRequests === undefined
    && resetRequestsAt === undefined
    && limitTokens === undefined
    && remainingTokens === undefined
    && resetTokensAt === undefined
  ) {
    return undefined;
  }

  return {
    ...(limitRequests !== undefined ? { limitRequests } : {}),
    ...(remainingRequests !== undefined ? { remainingRequests } : {}),
    ...(resetRequestsAt !== undefined ? { resetRequestsAt } : {}),
    ...(limitTokens !== undefined ? { limitTokens } : {}),
    ...(remainingTokens !== undefined ? { remainingTokens } : {}),
    ...(resetTokensAt !== undefined ? { resetTokensAt } : {}),
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    ...(rawRetryAfter ? { rawRetryAfter: rawRetryAfter.slice(0, 64) } : {}),
    capturedAt: new Date(now).toISOString(),
  };
}

function nullableNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export async function fetchOpenRouterKeyInfo(apiKey: string, signal?: AbortSignal): Promise<OpenRouterKeyLiveInfo | null> {
  if (!apiKey || apiKey === "ollama-local") return null;
  const controller = new AbortController();
  const cancel = () => controller.abort();
  signal?.addEventListener("abort", cancel, { once: true });
  const timer = setTimeout(() => controller.abort(), 5_000);
  try {
    const response = await fetch("https://openrouter.ai/api/v1/key", {
      method: "GET",
      signal: controller.signal,
      headers: {
        accept: "application/json",
        authorization: `Bearer ${apiKey}`,
        "HTTP-Referer": "https://github.com/manav193/FATE-AI",
        "X-Title": "FATE AI",
      },
    });
    if (!response.ok) return null;
    const body = await response.json().catch(() => null) as { data?: Record<string, unknown> } | null;
    const data = body?.data;
    if (!data || typeof data !== "object") return null;
    const rateLimit = data.rate_limit && typeof data.rate_limit === "object" ? data.rate_limit as Record<string, unknown> : undefined;
    return {
      limit: nullableNumber(data.limit),
      remaining: nullableNumber(data.limit_remaining),
      usage: nullableNumber(data.usage),
      usageDaily: nullableNumber(data.usage_daily),
      isFreeTier: typeof data.is_free_tier === "boolean" ? data.is_free_tier : null,
      rateLimitRequests: (nullableNumber(rateLimit?.requests) ?? 0) > 0 ? nullableNumber(rateLimit?.requests) : null,
      rateLimitInterval: typeof rateLimit?.interval === "string" ? rateLimit.interval : null,
      fetchedAt: new Date().toISOString(),
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", cancel);
  }
}

export function keyIdForAccount(account: ProviderAccount): string {
  return account.keyId ?? account.id;
}

const LIVE_KEY_CACHE_TTL_MS = 60_000;
const MAX_COOLDOWN_MS = 60 * 60_000;

export class LimitsTracker {
  private readonly states = new Map<string, KeyState>();
  private readonly store?: SecurityStore;
  private readonly workspaceId?: string;
  private hydratedAt = 0;

  constructor(options: { store?: SecurityStore; workspaceId?: string } = {}) {
    this.store = options.store;
    this.workspaceId = options.workspaceId;
  }

  private hydrate(workspaceId?: string, now = Date.now()) {
    const store = this.store;
    const scope = workspaceId ?? this.workspaceId;
    if (!store) return;
    if (now - this.hydratedAt < 1_000 && this.states.size > 0) return;
    const rows: PersistedKeyTelemetryRow[] = store.getKeyTelemetry(scope ?? null, new Date(now));
    const nowIso = new Date(now).toISOString();
    const minuteKey = nowIso.slice(0, 16);
    const dayKey = nowIso.slice(0, 10);
    for (const row of rows) {
      const existing = this.states.get(row.keyId);
      const cooldownMs = row.cooldownUntil ? Date.parse(row.cooldownUntil) : null;
      const validCooldown = cooldownMs && Number.isFinite(cooldownMs) && cooldownMs > now ? cooldownMs : null;
      if (!existing) {
        this.states.set(row.keyId, {
          keyId: row.keyId,
          provider: row.provider,
          label: row.label,
          maskedKey: row.maskedKey,
          rpmLimit: row.rpmLimit ?? undefined,
          rpdLimit: row.rpdLimit ?? undefined,
          tpmLimit: row.tpmLimit ?? undefined,
          minuteKey,
          rpmUsed: row.rpmUsed,
          tokensUsedThisMinute: row.tokensUsedThisMinute ?? 0,
          dayKey,
          rpdUsed: row.rpdUsed,
          promptTokensToday: row.promptTokensToday,
          completionTokensToday: row.completionTokensToday,
          totalTokensToday: row.totalTokensToday,
          headers: row.headers,
          cooldownUntilMs: validCooldown,
          cooldownReason: validCooldown ? row.cooldownReason : null,
          lastError: row.lastError,
          lastErrorStatus: row.lastErrorStatus,
          lastErrorAt: row.lastErrorAt,
          consecutiveFailures: row.consecutiveFailures,
          lastUsedAtMs: row.lastUsedAt ? Date.parse(row.lastUsedAt) || 0 : 0,
          lastUsedAt: row.lastUsedAt,
          liveInfo: row.liveInfo,
        });
      } else {
        existing.rpmUsed = Math.max(existing.minuteKey === minuteKey ? existing.rpmUsed : 0, row.rpmUsed);
        existing.tokensUsedThisMinute = Math.max(existing.minuteKey === minuteKey ? existing.tokensUsedThisMinute : 0, row.tokensUsedThisMinute ?? 0);
        existing.minuteKey = minuteKey;
        existing.rpdUsed = Math.max(existing.dayKey === dayKey ? existing.rpdUsed : 0, row.rpdUsed);
        existing.dayKey = dayKey;
        existing.promptTokensToday = Math.max(existing.promptTokensToday, row.promptTokensToday);
        existing.completionTokensToday = Math.max(existing.completionTokensToday, row.completionTokensToday);
        existing.totalTokensToday = Math.max(existing.totalTokensToday, row.totalTokensToday);
        if (!existing.liveInfo && row.liveInfo) existing.liveInfo = row.liveInfo;
        if (!existing.headers && row.headers) existing.headers = row.headers;
      }
    }
    this.hydratedAt = now;
  }

  private ensureState(account: ProviderAccount, now = Date.now()): KeyState {
    this.hydrate(this.workspaceId, now);
    const keyId = keyIdForAccount(account);
    const nowIso = new Date(now).toISOString();
    const minuteKey = nowIso.slice(0, 16);
    const dayKey = nowIso.slice(0, 10);
    let state = this.states.get(keyId);
    if (!state) {
      state = {
        keyId,
        provider: account.provider,
        label: account.label || account.id,
        maskedKey: maskApiKey(account.apiKey),
        rpmLimit: account.rpmLimit,
        rpdLimit: account.rpdLimit,
        tpmLimit: account.tpmLimit,
        minuteKey,
        rpmUsed: 0,
        tokensUsedThisMinute: 0,
        dayKey,
        rpdUsed: 0,
        promptTokensToday: 0,
        completionTokensToday: 0,
        totalTokensToday: 0,
        headers: null,
        cooldownUntilMs: null,
        cooldownReason: null,
        lastError: null,
        lastErrorStatus: null,
        lastErrorAt: null,
        consecutiveFailures: 0,
        lastUsedAtMs: 0,
        lastUsedAt: null,
        liveInfo: null,
      };
      this.states.set(keyId, state);
    } else {
      if (state.minuteKey !== minuteKey) {
        state.minuteKey = minuteKey;
        state.rpmUsed = 0;
        state.tokensUsedThisMinute = 0;
      }
      if (state.dayKey !== dayKey) {
        state.dayKey = dayKey;
        state.rpdUsed = 0;
        state.promptTokensToday = 0;
        state.completionTokensToday = 0;
        state.totalTokensToday = 0;
      }
      if (account.label) state.label = account.label;
      if (account.rpmLimit !== undefined) state.rpmLimit = account.rpmLimit;
      if (account.rpdLimit !== undefined) state.rpdLimit = account.rpdLimit;
      if (account.tpmLimit !== undefined) state.tpmLimit = account.tpmLimit;
    }
    return state;
  }

  isOnCooldown(keyId: string, now = Date.now()): boolean {
    this.hydrate(this.workspaceId, now);
    const state = this.states.get(keyId);
    return Boolean(state?.cooldownUntilMs && state.cooldownUntilMs > now);
  }

  cooldownRemainingMs(keyId: string, now = Date.now()): number {
    this.hydrate(this.workspaceId, now);
    const until = this.states.get(keyId)?.cooldownUntilMs;
    return until && until > now ? until - now : 0;
  }

  clearCooldown(keyId: string) {
    const state = this.states.get(keyId);
    if (state) {
      state.cooldownUntilMs = null;
      state.cooldownReason = null;
      state.consecutiveFailures = 0;
      if (state.headers?.remainingRequests === 0) delete state.headers.remainingRequests;
      if (state.headers?.remainingTokens === 0) delete state.headers.remainingTokens;
    }
    this.store?.clearKeyCooldown(keyId);
  }

  selectRoutes(
    accounts: ProviderAccount[],
    preferredAccountId?: string,
    now = Date.now(),
    options: { escalateToGemini?: boolean } = {},
  ): ProviderAccount[] {
    this.hydrate(this.workspaceId, now);
    const enabled = accounts.filter((account) => account.enabled);
    if (!enabled.length) return [];

    const preferredTargetsGemini = Boolean(
      preferredAccountId
      && (
        preferredAccountId.startsWith("discover:gemini:")
        || enabled.some((account) => account.provider === "gemini" && (account.id === preferredAccountId || account.id.startsWith(`${preferredAccountId}#`) || account.model === preferredAccountId))
      ),
    );
    const allowGemini = options.escalateToGemini === true || preferredTargetsGemini;
    const permitted = allowGemini ? enabled : enabled.filter((account) => account.provider !== "gemini");
    if (!permitted.length) return [];

    const healthy = permitted.filter((account) => !this.isOnCooldown(keyIdForAccount(account), now));
    if (!healthy.length) return [];

    const usageFor = (account: ProviderAccount) => {
      const state = this.ensureState(account, now);
      const reqResetValid = !state.headers?.resetRequestsAt || Date.parse(state.headers.resetRequestsAt) > now;
      const tokResetValid = !state.headers?.resetTokensAt || Date.parse(state.headers.resetTokensAt) > now;
      const quotaExhausted = account.provider !== "ollama" && Boolean(
        (state.rpmLimit && state.rpmUsed >= state.rpmLimit)
        || (state.rpdLimit && state.rpdUsed >= state.rpdLimit)
        || (state.tpmLimit && state.tokensUsedThisMinute >= state.tpmLimit)
        || (reqResetValid && state.headers?.remainingRequests === 0)
        || (tokResetValid && state.headers?.remainingTokens === 0),
      );
      return { quotaExhausted, rpm: state.rpmUsed, rpd: state.rpdUsed, lastUsedAtMs: state.lastUsedAtMs };
    };

    const compareWithinProvider = (left: ProviderAccount, right: ProviderAccount) => {
      const a = usageFor(left);
      const b = usageFor(right);
      return (
        Number(a.quotaExhausted) - Number(b.quotaExhausted)
        || a.rpm - b.rpm
        || a.rpd - b.rpd
        || left.priority - right.priority
        || a.lastUsedAtMs - b.lastUsedAtMs
      );
    };

    // Group healthy routes by provider, ordering providers by their best priority
    // (pushing Gemini after non-Gemini routes when escalated in auto-fallback).
    const byProvider = new Map<ProviderName, ProviderAccount[]>();
    for (const account of healthy) {
      const list = byProvider.get(account.provider) ?? [];
      list.push(account);
      byProvider.set(account.provider, list);
    }

    const providerOrder = [...byProvider.entries()]
      .map(([provider, list]) => ({
        provider,
        isGeminiFallback: provider === "gemini" && !preferredTargetsGemini,
        minPriority: Math.min(...list.map((item) => item.priority)),
        sorted: [...list].sort(compareWithinProvider),
      }))
      .sort((a, b) => Number(a.isGeminiFallback) - Number(b.isGeminiFallback) || a.minPriority - b.minPriority);

    const ranked = providerOrder.flatMap((entry) => entry.sorted);
    if (!preferredAccountId) return ranked;

    const preferred = ranked.filter((account) =>
      account.id === preferredAccountId
      || account.id.startsWith(`${preferredAccountId}#`)
      || account.model === preferredAccountId
    );
    if (!preferred.length) return ranked;
    const preferredIds = new Set(preferred.map((account) => `${account.id}:${account.model}`));
    return [...preferred, ...ranked.filter((account) => !preferredIds.has(`${account.id}:${account.model}`))];
  }

  recordSuccess(account: ProviderAccount, result: ProviderResult, workspaceId?: string, now = Date.now()) {
    const state = this.ensureState(account, now);
    const nowIso = new Date(now).toISOString();
    state.rpmUsed += 1;
    state.rpdUsed += 1;
    const prompt = result.usage?.inputTokens ?? 0;
    const completion = result.usage?.outputTokens ?? 0;
    const total = result.usage?.totalTokens ?? prompt + completion;
    state.tokensUsedThisMinute += total;
    state.promptTokensToday += prompt;
    state.completionTokensToday += completion;
    state.totalTokensToday += total;
    if (result.headers) state.headers = result.headers;
    state.cooldownUntilMs = null;
    state.cooldownReason = null;
    state.consecutiveFailures = 0;
    state.lastUsedAtMs = now;
    state.lastUsedAt = nowIso;

    this.store?.recordKeyTelemetry({
      keyId: state.keyId,
      workspaceId: workspaceId ?? this.workspaceId ?? null,
      provider: account.provider,
      label: state.label,
      maskedKey: state.maskedKey,
      rpmLimit: state.rpmLimit,
      rpdLimit: state.rpdLimit,
      tpmLimit: state.tpmLimit,
      success: true,
      promptTokens: result.usage?.inputTokens,
      completionTokens: result.usage?.outputTokens,
      totalTokens: result.usage?.totalTokens,
      headers: result.headers,
      cooldownUntil: null,
      cooldownReason: null,
      consecutiveFailures: 0,
      lastUsedAt: nowIso,
    });
  }

  private isModelOrPromptScopedFailure(attempt: FailedAttempt): boolean {
    if (attempt.modelUnavailable || attempt.tokenLimitExceeded) return true;
    if ((attempt.status === 400 || attempt.status === 413 || attempt.status === 422) && !attempt.billingRequired) return true;
    // Model-level billing/paid gates are already permanently evicted per model via markModelNonFree;
    // avoid blacklisting the entire API key for other free models on the same key.
    if (attempt.billingRequired && attempt.status !== 401 && attempt.status !== 403) return true;
    return false;
  }

  recordFailure(account: ProviderAccount, attempt: FailedAttempt, workspaceId?: string, now = Date.now()): number {
    const state = this.ensureState(account, now);
    const nowIso = new Date(now).toISOString();
    state.rpmUsed += 1;
    state.rpdUsed += 1;
    state.lastUsedAtMs = now;
    state.lastUsedAt = nowIso;
    if (attempt.headers) state.headers = attempt.headers;

    const modelScoped = this.isModelOrPromptScopedFailure(attempt);
    if (!modelScoped) {
      state.consecutiveFailures += 1;
      state.lastError = attempt.reason;
      state.lastErrorStatus = attempt.status ?? null;
      state.lastErrorAt = nowIso;
    }

    const cooldownMs = modelScoped ? 0 : this.computeCooldownMs(attempt, state.consecutiveFailures, now);
    if (cooldownMs > 0) {
      state.cooldownUntilMs = now + cooldownMs;
      state.cooldownReason = attempt.reason;
    }

    this.store?.recordKeyTelemetry({
      keyId: state.keyId,
      workspaceId: workspaceId ?? this.workspaceId ?? null,
      provider: account.provider,
      label: state.label,
      maskedKey: state.maskedKey,
      rpmLimit: state.rpmLimit,
      rpdLimit: state.rpdLimit,
      tpmLimit: state.tpmLimit,
      success: false,
      headers: attempt.headers,
      cooldownUntil: state.cooldownUntilMs ? new Date(state.cooldownUntilMs).toISOString() : null,
      cooldownReason: state.cooldownReason,
      lastError: state.lastError,
      lastErrorStatus: state.lastErrorStatus,
      lastErrorAt: state.lastErrorAt,
      consecutiveFailures: state.consecutiveFailures,
      lastUsedAt: nowIso,
    });

    return cooldownMs;
  }

  private computeCooldownMs(attempt: FailedAttempt, failures: number, now: number): number {
    const retryAfter = attempt.retryAfterMs ?? attempt.headers?.retryAfterMs;
    if (retryAfter !== undefined && retryAfter > 0) {
      return Math.min(MAX_COOLDOWN_MS, Math.max(1_000, retryAfter));
    }
    if (attempt.status === 429) {
      const resetIso = attempt.headers?.resetRequestsAt ?? attempt.headers?.resetTokensAt;
      if (resetIso) {
        const delta = Date.parse(resetIso) - now;
        if (Number.isFinite(delta) && delta > 0 && delta <= 15 * 60_000) {
          return Math.max(1_000, delta);
        }
      }
      return Math.min(300_000, 30_000 * 2 ** Math.min(failures - 1, 3));
    }
    if (attempt.status === 401 || attempt.status === 403 || attempt.status === 402) {
      return 5 * 60_000;
    }
    if ((attempt.status !== undefined && attempt.status >= 500) || /timed out/i.test(attempt.reason)) {
      return Math.min(240_000, 20_000 * 2 ** Math.min(failures - 1, 3));
    }
    if (/offline|unreachable|connection failed/i.test(attempt.reason)) {
      return 30_000;
    }
    return attempt.retryable ? 15_000 : 60_000;
  }

  async refreshLiveKeyInfo(accounts: ProviderAccount[], workspaceId?: string, force = false, signal?: AbortSignal): Promise<void> {
    this.hydrate(workspaceId ?? this.workspaceId);
    const seenKeys = new Set<string>();
    const targets: Array<{ keyId: string; account: ProviderAccount }> = [];
    for (const account of accounts) {
      if (account.provider !== "openrouter") continue;
      const keyId = keyIdForAccount(account);
      if (seenKeys.has(keyId)) continue;
      seenKeys.add(keyId);
      const state = this.ensureState(account);
      const fetchedAtMs = state.liveInfo ? Date.parse(state.liveInfo.fetchedAt) : 0;
      if (!force && fetchedAtMs && Date.now() - fetchedAtMs < LIVE_KEY_CACHE_TTL_MS) continue;
      targets.push({ keyId, account });
    }

    await Promise.all(targets.map(async ({ keyId, account }) => {
      const info = await fetchOpenRouterKeyInfo(account.apiKey, signal);
      if (!info) return;
      const state = this.ensureState(account);
      state.liveInfo = info;
      this.store?.upsertKeyLiveInfo({
        keyId,
        workspaceId: workspaceId ?? this.workspaceId ?? null,
        provider: account.provider,
        label: state.label,
        maskedKey: state.maskedKey,
        limit: info.limit,
        remaining: info.remaining,
        usage: info.usage,
        usageDaily: info.usageDaily,
        isFreeTier: info.isFreeTier,
        rateLimitRequests: info.rateLimitRequests,
        rateLimitInterval: info.rateLimitInterval,
        fetchedAt: info.fetchedAt,
      });
    }));
  }

  snapshot(accounts: ProviderAccount[], options: { workspaceId?: string; ollamaOnline?: boolean; now?: number } = {}): LimitsSnapshot {
    const now = options.now ?? Date.now();
    this.hydrate(options.workspaceId ?? this.workspaceId, now);
    const nowIso = new Date(now).toISOString();

    // Group accounts by physical keyId so multi-model OpenRouter keys appear once with all their models
    const grouped = new Map<string, { account: ProviderAccount; models: string[] }>();
    for (const account of accounts) {
      const keyId = keyIdForAccount(account);
      const entry = grouped.get(keyId);
      if (!entry) {
        grouped.set(keyId, { account, models: [account.model] });
      } else if (!entry.models.includes(account.model)) {
        entry.models.push(account.model);
      }
    }

    const keys: KeyLimitStatus[] = [];
    for (const [keyId, { account, models }] of grouped.entries()) {
      const state = this.ensureState(account, now);
      const cooldownRemainingMs = state.cooldownUntilMs && state.cooldownUntilMs > now ? state.cooldownUntilMs - now : 0;
      const cooldownUntil = cooldownRemainingMs > 0 && state.cooldownUntilMs ? new Date(state.cooldownUntilMs).toISOString() : null;
      const isLocal = account.provider === "ollama";

      const quotaSource: QuotaSource = isLocal
        ? "local_unlimited"
        : account.provider === "openrouter" && state.liveInfo
          ? "provider_live"
          : "estimated_header_tracked";

      const quotaLabel = isLocal
        ? "Unlimited (local)"
        : quotaSource === "provider_live"
          ? "Live key-info"
          : "Estimated / Header-tracked";

      const quotaNote = account.provider === "cloudflare"
        ? "Free tier capped at 10,000 neurons/day"
        : account.provider === "ollama"
          ? "Unlimited local inference"
          : account.provider === "gemini"
            ? "Manual escalation default (protects monthly credits)"
            : null;

      let status: KeyRuntimeStatus;
      if (isLocal) {
        status = options.ollamaOnline === false ? "offline" : cooldownRemainingMs > 0 ? "cooldown" : "unlimited";
      } else if (cooldownRemainingMs > 0) {
        status = "cooldown";
      } else if (state.lastErrorStatus === 401 || state.lastErrorStatus === 403 || state.lastErrorStatus === 402) {
        status = "error";
      } else {
        status = "healthy";
      }

      const liveRpmLimit = state.liveInfo && state.liveInfo.rateLimitRequests !== null && state.liveInfo.rateLimitRequests > 0 ? state.liveInfo.rateLimitRequests : null;
      const rpmLimit = state.headers?.limitRequests ?? state.rpmLimit ?? liveRpmLimit;
      const rpdLimit = state.rpdLimit ?? null;
      const tpmLimit = state.headers?.limitTokens ?? state.tpmLimit ?? null;

      const headerReqResetValid = !state.headers?.resetRequestsAt || Date.parse(state.headers.resetRequestsAt) > now;
      const estimatedRemainingRpm = isLocal
        ? null
        : state.headers?.remainingRequests !== undefined && headerReqResetValid
          ? state.headers.remainingRequests
          : rpmLimit !== null
            ? Math.max(0, rpmLimit - state.rpmUsed)
            : null;

      const estimatedRemainingRpd = isLocal
        ? null
        : rpdLimit !== null
          ? Math.max(0, rpdLimit - state.rpdUsed)
          : null;

      const headerTokResetValid = !state.headers?.resetTokensAt || Date.parse(state.headers.resetTokensAt) > now;
      const estimatedRemainingTokens = isLocal
        ? null
        : state.headers?.remainingTokens !== undefined && headerTokResetValid
          ? state.headers.remainingTokens
          : null;

      keys.push({
        keyId,
        label: state.label,
        provider: account.provider,
        maskedKey: state.maskedKey,
        source: account.source ?? (isLocal ? "local" : "env"),
        models,
        quotaSource,
        quotaLabel,
        quotaNote,
        status,
        rpmUsed: state.rpmUsed,
        rpmLimit,
        rpdUsed: state.rpdUsed,
        rpdLimit,
        tpmLimit,
        estimatedRemainingRpm,
        estimatedRemainingRpd,
        estimatedRemainingTokens,
        promptTokensToday: state.promptTokensToday,
        completionTokensToday: state.completionTokensToday,
        totalTokensToday: state.totalTokensToday,
        headers: state.headers,
        liveInfo: state.liveInfo,
        cooldownUntil,
        cooldownRemainingMs,
        cooldownReason: cooldownRemainingMs > 0 ? state.cooldownReason : null,
        lastError: state.lastError,
        lastErrorStatus: state.lastErrorStatus,
        lastErrorAt: state.lastErrorAt,
        lastUsedAt: state.lastUsedAt,
      });
    }

    return {
      generatedAt: nowIso,
      utcDate: nowIso.slice(0, 10),
      keys,
      summary: {
        totalKeys: keys.length,
        healthyKeys: keys.filter((k) => k.status === "healthy").length,
        cooldownKeys: keys.filter((k) => k.status === "cooldown").length,
        errorKeys: keys.filter((k) => k.status === "error").length,
        offlineKeys: keys.filter((k) => k.status === "offline").length,
        unlimitedKeys: keys.filter((k) => k.status === "unlimited").length,
        requestsToday: keys.reduce((sum, k) => sum + k.rpdUsed, 0),
        promptTokensToday: keys.reduce((sum, k) => sum + k.promptTokensToday, 0),
        completionTokensToday: keys.reduce((sum, k) => sum + k.completionTokensToday, 0),
        totalTokensToday: keys.reduce((sum, k) => sum + k.totalTokensToday, 0),
      },
    };
  }
}

const storeTrackers = new WeakMap<SecurityStore, Map<string, LimitsTracker>>();
const defaultMemoryTrackers = new Map<string, LimitsTracker>();

export function workspaceLimitsTracker(store?: SecurityStore, workspaceId = "default"): LimitsTracker {
  const map = store
    ? (storeTrackers.get(store) ?? (() => { const m = new Map<string, LimitsTracker>(); storeTrackers.set(store, m); return m; })())
    : defaultMemoryTrackers;
  let tracker = map.get(workspaceId);
  if (!tracker) {
    tracker = new LimitsTracker({ store, workspaceId: workspaceId === "default" ? undefined : workspaceId });
    map.set(workspaceId, tracker);
  }
  return tracker;
}

export function resetLimitsTrackersForTests() {
  defaultMemoryTrackers.clear();
}
