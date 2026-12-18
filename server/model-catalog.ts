import { createHash } from "node:crypto";
import { defaultProviderBaseUrls, discoveryCacheTtlMs, modelRefreshIntervalMs, ollamaDiscoveryTimeoutMs } from "./config";
import { keyIdForAccount } from "./limits-tracker";
import { getOpenRouterModelCatalog, markOpenRouterModelUnavailable, openRouterModelAccountPrefix, type ModelCapability } from "./openrouter-models";
import type { ProviderAccount, ProviderName } from "./types";

export const discoveredModelAccountPrefix = "discover:";
const DISCOVER_MODEL_ID_PATTERN = /^[A-Za-z0-9@][A-Za-z0-9._:/+-]{0,200}$/;

export interface UnifiedCatalogModel {
  id: string;
  modelId: string;
  routeId: string;
  name: string;
  description: string;
  provider: ProviderName;
  vendor: string;
  capabilities: ModelCapability[];
  contextLength: number;
  inputModalities: string[];
  outputModalities: string[];
  supportedParameters: string[];
  pricingLabel: string;
  free: boolean;
  local: boolean;
  loaded?: boolean;
  available: boolean;
  configuredKeyCount: number;
  source: "openrouter" | "gemini" | "openai-compatible" | "ollama" | "configured";
}

export interface ProviderDiscoveryStatus {
  provider: ProviderName;
  status: "online" | "offline" | "unconfigured" | "degraded";
  modelCount: number;
  loadedModels?: string[];
  message?: string;
  fetchedAt: string | null;
  lastRefreshedAt: string | null;
  stale: boolean;
  source: "live";
}

export interface UnifiedModelCatalog {
  models: UnifiedCatalogModel[];
  providers: ProviderDiscoveryStatus[];
  fetchedAt: string | null;
  stale: boolean;
}

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
}

const providerCatalogCache = new Map<string, CacheEntry<{ models: UnifiedCatalogModel[]; status: ProviderDiscoveryStatus }>>();
const lastGoodProviderSnapshot = new Map<string, { models: UnifiedCatalogModel[]; status: ProviderDiscoveryStatus }>();
let lastGoodOllamaSnapshot: { online: boolean; models: UnifiedCatalogModel[]; loadedModels: string[]; status: ProviderDiscoveryStatus } | null = null;
const unavailableModels = new Map<string, number>();
const lastThrottledRefreshAt = new Map<ProviderName, number>();
const MODEL_UNAVAILABLE_TTL_MS = 5 * 60_000;
const THROTTLED_REFRESH_MIN_INTERVAL_MS = 30_000;
let catalogRefreshTimer: ReturnType<typeof setInterval> | null = null;
let catalogStartupTimer: ReturnType<typeof setTimeout> | null = null;

function unavailableKey(provider: ProviderName, modelId: string): string {
  return `${provider}:${modelId}`;
}

export function isModelMarkedUnavailable(provider: ProviderName, modelId: string): boolean {
  const expiresAt = unavailableModels.get(unavailableKey(provider, modelId));
  if (!expiresAt) return false;
  if (expiresAt <= Date.now()) {
    unavailableModels.delete(unavailableKey(provider, modelId));
    return false;
  }
  return true;
}

function applyUnavailableOverlay(models: UnifiedCatalogModel[]): UnifiedCatalogModel[] {
  return models.map((model) =>
    isModelMarkedUnavailable(model.provider, model.modelId)
      ? { ...model, available: false }
      : model,
  );
}

function clearUnavailableForProvider(provider: ProviderName, recentlyEvictedThresholdMs = 15_000) {
  const now = Date.now();
  for (const [key, expiresAt] of unavailableModels.entries()) {
    if (!key.startsWith(`${provider}:`)) continue;
    const createdAt = expiresAt - MODEL_UNAVAILABLE_TTL_MS;
    if (now - createdAt >= recentlyEvictedThresholdMs) {
      unavailableModels.delete(key);
    }
  }
}

function cacheKey(provider: ProviderName, baseUrl: string, apiKey: string) {
  const keyHash = createHash("sha256").update(apiKey || "").digest("hex").slice(0, 12);
  return `${provider}:${baseUrl}:${keyHash}`;
}

function uniqueKeyCount(accounts: ProviderAccount[], provider: ProviderName): number {
  return new Set(accounts.filter((account) => account.provider === provider).map((account) => keyIdForAccount(account))).size;
}

function openAiModelsUrl(baseUrl: string): string {
  const clean = baseUrl.replace(/\/+$/, "");
  return clean.endsWith("/v1") ? `${clean}/models` : `${clean}/v1/models`;
}

function classifyByName(id: string): ModelCapability[] {
  const lower = id.toLowerCase();
  if (/(?:embed|embedding|text-embedding|nomic-embed|bge-|mxbai-embed)/.test(lower)) return ["embedding"];
  if (/rerank/.test(lower)) return ["reranking"];
  if (/(?:moderation|omni-moderation|llama-guard|shield)/.test(lower)) return ["moderation"];
  if (/(?:dall-e|imagen|flux|stable-diffusion|image-gen)/.test(lower)) return ["image-generation"];
  if (/(?:whisper|transcribe|tts-1|-tts\b|audio-preview)/.test(lower)) return [];

  const caps: ModelCapability[] = ["chat", "coding"];
  if (/(?:vision|vl\b|4o|gemini-1\.5|gemini-2|gemini-3|claude-3|claude-sonnet-4|claude-opus-4|pixtral|llava|minicpm-v|qwen2\.5-vl|qwen3-vl)/.test(lower)) {
    caps.push("vision");
  }
  if (/(?:reason|thinking|deepseek-r1|\br1\b|\bo1\b|\bo3\b|\bo4\b|qwq|2\.5-pro|2\.5-flash)/.test(lower)) {
    caps.push("reasoning");
  }
  return caps;
}

async function fetchJsonWithTimeout(url: string, headers: Record<string, string>, timeoutMs: number, externalSignal?: AbortSignal): Promise<unknown> {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  externalSignal?.addEventListener("abort", cancel, { once: true });
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { method: "GET", signal: controller.signal, headers });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    return await response.json();
  } finally {
    clearTimeout(timer);
    externalSignal?.removeEventListener("abort", cancel);
  }
}

function isFreePoolProvider(provider: ProviderName): boolean {
  return provider === "ollama"
    || provider === "groq"
    || provider === "cloudflare"
    || provider === "nvidia"
    || provider === "sambanova";
}

function defaultPricingLabel(provider: ProviderName): string {
  if (provider === "ollama") return "Unlimited (local)";
  if (provider === "cloudflare") return "Free tier (10,000 neurons/day cap)";
  if (provider === "groq" || provider === "nvidia" || provider === "sambanova") return "Free tier (Estimated / Header-tracked)";
  return "Estimated / Header-tracked";
}

function emptyOrStaleProviderResult(
  provider: ProviderName,
  key: string | null,
  message: string,
  statusKind: "degraded" | "offline" = "degraded",
): { models: UnifiedCatalogModel[]; status: ProviderDiscoveryStatus } {
  const previous = key ? lastGoodProviderSnapshot.get(key) : undefined;
  if (previous) {
    const models = applyUnavailableOverlay(previous.models);
    const value = {
      models,
      status: {
        ...previous.status,
        status: statusKind,
        modelCount: models.length,
        message,
        stale: true,
        source: "live" as const,
      },
    };
    if (key) providerCatalogCache.set(key, { value, expiresAt: Date.now() + 60_000 });
    return value;
  }
  const value = {
    models: [],
    status: {
      provider,
      status: statusKind,
      modelCount: 0,
      message,
      fetchedAt: null,
      lastRefreshedAt: null,
      stale: true,
      source: "live" as const,
    },
  };
  if (key) providerCatalogCache.set(key, { value, expiresAt: Date.now() + 60_000 });
  return value;
}

function errorSummary(error: unknown, fallback: string): string {
  if (error instanceof DOMException && error.name === "AbortError") return `${fallback} (timed out)`;
  if (error instanceof Error && /^HTTP \d{3}$/.test(error.message)) return `${fallback} (${error.message})`;
  return fallback;
}

async function discoverGeminiModels(accounts: ProviderAccount[], forceRefresh: boolean, signal?: AbortSignal) {
  const geminiAccounts = accounts.filter((account) => account.provider === "gemini");
  const baseUrl = (geminiAccounts[0]?.baseUrl || defaultProviderBaseUrls.gemini!).replace(/\/+$/, "");
  const apiKey = geminiAccounts[0]?.apiKey || "";
  const key = cacheKey("gemini", baseUrl, apiKey);
  const cached = providerCatalogCache.get(key);
  if (!forceRefresh && cached && cached.expiresAt > Date.now()) {
    return { ...cached.value, models: applyUnavailableOverlay(cached.value.models) };
  }

  const keyCount = uniqueKeyCount(accounts, "gemini");
  try {
    const payload = await fetchJsonWithTimeout(
      `${baseUrl}/v1beta/models`,
      { accept: "application/json", "x-goog-api-key": apiKey },
      10_000,
      signal,
    ) as { models?: Array<{ name?: unknown; displayName?: unknown; description?: unknown; inputTokenLimit?: unknown; supportedGenerationMethods?: unknown }> };

    const rawModels = Array.isArray(payload?.models) ? payload.models : [];
    const models: UnifiedCatalogModel[] = [];
    for (const item of rawModels) {
      if (typeof item?.name !== "string") continue;
      const methods = Array.isArray(item.supportedGenerationMethods)
        ? item.supportedGenerationMethods.filter((m): m is string => typeof m === "string")
        : [];
      if (!methods.includes("generateContent")) continue;

      const modelId = item.name.replace(/^models\//, "").trim();
      if (!modelId || !DISCOVER_MODEL_ID_PATTERN.test(modelId)) continue;
      const caps = classifyByName(modelId);
      if (!caps.includes("chat")) continue;

      models.push({
        id: `gemini:${modelId}`,
        modelId,
        routeId: `${discoveredModelAccountPrefix}gemini:${modelId}`,
        name: typeof item.displayName === "string" && item.displayName.trim() ? item.displayName.trim() : modelId,
        description: typeof item.description === "string" ? item.description.slice(0, 500) : "",
        provider: "gemini",
        vendor: "google",
        capabilities: caps,
        contextLength: typeof item.inputTokenLimit === "number" && Number.isFinite(item.inputTokenLimit) ? item.inputTokenLimit : 0,
        inputModalities: caps.includes("vision") ? ["text", "image"] : ["text"],
        outputModalities: ["text"],
        supportedParameters: ["generateContent"],
        pricingLabel: "Estimated / Header-tracked",
        free: false,
        local: false,
        available: !isModelMarkedUnavailable("gemini", modelId),
        configuredKeyCount: keyCount,
        source: "gemini",
      });
    }

    clearUnavailableForProvider("gemini");
    const overlaid = applyUnavailableOverlay(models);
    const nowIso = new Date().toISOString();
    const result = {
      models: overlaid,
      status: {
        provider: "gemini" as const,
        status: "online" as const,
        modelCount: overlaid.length,
        fetchedAt: nowIso,
        lastRefreshedAt: nowIso,
        stale: false,
        source: "live" as const,
      },
    };
    lastGoodProviderSnapshot.set(key, result);
    providerCatalogCache.set(key, { value: result, expiresAt: Date.now() + discoveryCacheTtlMs });
    return result;
  } catch (error) {
    return emptyOrStaleProviderResult("gemini", key, errorSummary(error, "Gemini live model discovery failed"));
  }
}

async function discoverOpenAiCompatibleModels(
  provider: "openai" | "groq" | "cerebras" | "mistral" | "nvidia" | "sambanova" | "openai-compatible",
  accounts: ProviderAccount[],
  forceRefresh: boolean,
  signal?: AbortSignal,
) {
  const providerAccounts = accounts.filter((account) => account.provider === provider);
  const baseUrl = (providerAccounts[0]?.baseUrl || defaultProviderBaseUrls[provider] || "").replace(/\/+$/, "");
  const apiKey = providerAccounts[0]?.apiKey || "";
  if (!baseUrl) {
    return emptyOrStaleProviderResult(provider, null, "No base URL configured");
  }

  const key = cacheKey(provider, baseUrl, apiKey);
  const cached = providerCatalogCache.get(key);
  if (!forceRefresh && cached && cached.expiresAt > Date.now()) {
    return { ...cached.value, models: applyUnavailableOverlay(cached.value.models) };
  }

  const keyCount = uniqueKeyCount(accounts, provider);
  try {
    const payload = await fetchJsonWithTimeout(
      openAiModelsUrl(baseUrl),
      { accept: "application/json", ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) },
      8_000,
      signal,
    ) as { data?: Array<{ id?: unknown; owned_by?: unknown; context_window?: unknown; context_length?: unknown; active?: unknown; type?: unknown; modality?: unknown }> };

    const raw = Array.isArray(payload?.data) ? payload.data : [];
    const models: UnifiedCatalogModel[] = [];
    for (const item of raw) {
      if (typeof item?.id !== "string") continue;
      const modelId = item.id.trim();
      if (!modelId || !DISCOVER_MODEL_ID_PATTERN.test(modelId)) continue;
      if (item.active === false) continue;

      const metaType = typeof item.type === "string" ? item.type.toLowerCase() : "";
      const metaModality = typeof item.modality === "string" ? item.modality.toLowerCase() : "";
      if (/(?:embed|audio|speech|whisper|tts|image|rerank|moderation)/.test(`${metaType} ${metaModality}`)) continue;

      const caps = classifyByName(modelId);
      if (!caps.includes("chat")) continue;

      const contextLength = typeof item.context_window === "number"
        ? item.context_window
        : typeof item.context_length === "number"
          ? item.context_length
          : 0;

      models.push({
        id: `${provider}:${modelId}`,
        modelId,
        routeId: `${discoveredModelAccountPrefix}${provider}:${modelId}`,
        name: modelId,
        description: typeof item.owned_by === "string" ? `Owned by ${item.owned_by}` : `${provider} model`,
        provider,
        vendor: typeof item.owned_by === "string" ? item.owned_by : provider,
        capabilities: caps,
        contextLength: Number.isFinite(contextLength) ? contextLength : 0,
        inputModalities: caps.includes("vision") ? ["text", "image"] : ["text"],
        outputModalities: ["text"],
        supportedParameters: [],
        pricingLabel: defaultPricingLabel(provider),
        free: isFreePoolProvider(provider),
        local: false,
        available: !isModelMarkedUnavailable(provider, modelId),
        configuredKeyCount: keyCount,
        source: "openai-compatible",
      });
    }

    clearUnavailableForProvider(provider);
    const overlaid = applyUnavailableOverlay(models);
    const nowIso = new Date().toISOString();
    const result = {
      models: overlaid,
      status: {
        provider,
        status: "online" as const,
        modelCount: overlaid.length,
        fetchedAt: nowIso,
        lastRefreshedAt: nowIso,
        stale: false,
        source: "live" as const,
      },
    };
    lastGoodProviderSnapshot.set(key, result);
    providerCatalogCache.set(key, { value: result, expiresAt: Date.now() + discoveryCacheTtlMs });
    return result;
  } catch (error) {
    return emptyOrStaleProviderResult(provider, key, errorSummary(error, `${provider} live model discovery failed`));
  }
}

async function discoverCloudflareModels(accounts: ProviderAccount[], forceRefresh: boolean, signal?: AbortSignal) {
  const cfAccounts = accounts.filter((account) => account.provider === "cloudflare");
  const baseUrl = (cfAccounts[0]?.baseUrl || "").replace(/\/+$/, "");
  const apiKey = cfAccounts[0]?.apiKey || "";
  if (!baseUrl) {
    return emptyOrStaleProviderResult("cloudflare", null, "Cloudflare account ID missing");
  }

  const key = cacheKey("cloudflare", baseUrl, apiKey);
  const cached = providerCatalogCache.get(key);
  if (!forceRefresh && cached && cached.expiresAt > Date.now()) {
    return { ...cached.value, models: applyUnavailableOverlay(cached.value.models) };
  }

  const keyCount = uniqueKeyCount(accounts, "cloudflare");
  try {
    const payload = await fetchJsonWithTimeout(
      `${baseUrl}/models/search`,
      { accept: "application/json", authorization: `Bearer ${apiKey}` },
      8_000,
      signal,
    ) as { result?: Array<{ id?: unknown; name?: unknown; description?: unknown; task?: { name?: unknown } }> };

    const raw = Array.isArray(payload?.result) ? payload.result : [];
    const models: UnifiedCatalogModel[] = [];
    for (const item of raw) {
      const modelId = typeof item?.name === "string" && item.name.trim()
        ? item.name.trim()
        : typeof item?.id === "string" && item.id.trim()
          ? item.id.trim()
          : "";
      if (!modelId || !DISCOVER_MODEL_ID_PATTERN.test(modelId)) continue;
      const taskName = typeof item?.task?.name === "string" ? item.task.name.toLowerCase() : "";
      if (taskName && !taskName.includes("text generation")) continue;
      const caps = classifyByName(modelId);
      if (!caps.includes("chat")) continue;

      models.push({
        id: `cloudflare:${modelId}`,
        modelId,
        routeId: `${discoveredModelAccountPrefix}cloudflare:${modelId}`,
        name: modelId,
        description: typeof item.description === "string" ? item.description.slice(0, 500) : "Cloudflare Workers AI model",
        provider: "cloudflare",
        vendor: "cloudflare",
        capabilities: caps,
        contextLength: 0,
        inputModalities: caps.includes("vision") ? ["text", "image"] : ["text"],
        outputModalities: ["text"],
        supportedParameters: [],
        pricingLabel: "Free tier (10,000 neurons/day cap)",
        free: true,
        local: false,
        available: !isModelMarkedUnavailable("cloudflare", modelId),
        configuredKeyCount: keyCount,
        source: "openai-compatible",
      });
    }

    clearUnavailableForProvider("cloudflare");
    const overlaid = applyUnavailableOverlay(models);
    const nowIso = new Date().toISOString();
    const result = {
      models: overlaid,
      status: {
        provider: "cloudflare" as const,
        status: "online" as const,
        modelCount: overlaid.length,
        message: "Free tier: 10,000 neurons/day cap",
        fetchedAt: nowIso,
        lastRefreshedAt: nowIso,
        stale: false,
        source: "live" as const,
      },
    };
    lastGoodProviderSnapshot.set(key, result);
    providerCatalogCache.set(key, { value: result, expiresAt: Date.now() + discoveryCacheTtlMs });
    return result;
  } catch (error) {
    return emptyOrStaleProviderResult("cloudflare", key, errorSummary(error, "Cloudflare live model search failed"));
  }
}

async function discoverAnthropicModels(accounts: ProviderAccount[], forceRefresh: boolean, signal?: AbortSignal) {
  const providerAccounts = accounts.filter((account) => account.provider === "anthropic");
  const baseUrl = (providerAccounts[0]?.baseUrl || defaultProviderBaseUrls.anthropic!).replace(/\/+$/, "");
  const apiKey = providerAccounts[0]?.apiKey || "";
  const key = cacheKey("anthropic", baseUrl, apiKey);
  const cached = providerCatalogCache.get(key);
  if (!forceRefresh && cached && cached.expiresAt > Date.now()) {
    return { ...cached.value, models: applyUnavailableOverlay(cached.value.models) };
  }

  const keyCount = uniqueKeyCount(accounts, "anthropic");
  try {
    const payload = await fetchJsonWithTimeout(
      `${baseUrl}/v1/models`,
      { accept: "application/json", "x-api-key": apiKey, "anthropic-version": "2023-06-01" },
      8_000,
      signal,
    ) as { data?: Array<{ id?: unknown; display_name?: unknown }> };

    const raw = Array.isArray(payload?.data) ? payload.data : [];
    const models: UnifiedCatalogModel[] = [];
    for (const item of raw) {
      if (typeof item?.id !== "string") continue;
      const modelId = item.id.trim();
      if (!modelId || !DISCOVER_MODEL_ID_PATTERN.test(modelId)) continue;
      const caps = classifyByName(modelId);
      if (!caps.includes("chat")) continue;
      models.push({
        id: `anthropic:${modelId}`,
        modelId,
        routeId: `${discoveredModelAccountPrefix}anthropic:${modelId}`,
        name: typeof item.display_name === "string" && item.display_name.trim() ? item.display_name.trim() : modelId,
        description: "Anthropic model",
        provider: "anthropic",
        vendor: "anthropic",
        capabilities: caps,
        contextLength: 200_000,
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        supportedParameters: [],
        pricingLabel: "Estimated / Header-tracked",
        free: false,
        local: false,
        available: !isModelMarkedUnavailable("anthropic", modelId),
        configuredKeyCount: keyCount,
        source: "openai-compatible",
      });
    }

    clearUnavailableForProvider("anthropic");
    const overlaid = applyUnavailableOverlay(models);
    const nowIso = new Date().toISOString();
    const result = {
      models: overlaid,
      status: {
        provider: "anthropic" as const,
        status: "online" as const,
        modelCount: overlaid.length,
        fetchedAt: nowIso,
        lastRefreshedAt: nowIso,
        stale: false,
        source: "live" as const,
      },
    };
    lastGoodProviderSnapshot.set(key, result);
    providerCatalogCache.set(key, { value: result, expiresAt: Date.now() + discoveryCacheTtlMs });
    return result;
  } catch (error) {
    return emptyOrStaleProviderResult("anthropic", key, errorSummary(error, "Anthropic live model discovery failed"));
  }
}

export async function discoverOllamaStatus(baseUrlOverride?: string, signal?: AbortSignal): Promise<{
  online: boolean;
  models: UnifiedCatalogModel[];
  loadedModels: string[];
  status: ProviderDiscoveryStatus;
}> {
  const baseUrl = (baseUrlOverride || process.env.OLLAMA_BASE_URL || defaultProviderBaseUrls.ollama!).replace(/\/+$/, "");
  try {
    const [tagsResult, psResult] = await Promise.allSettled([
      fetchJsonWithTimeout(`${baseUrl}/api/tags`, { accept: "application/json" }, ollamaDiscoveryTimeoutMs, signal),
      fetchJsonWithTimeout(`${baseUrl}/api/ps`, { accept: "application/json" }, ollamaDiscoveryTimeoutMs, signal),
    ]);

    if (tagsResult.status === "rejected") {
      throw tagsResult.reason;
    }

    const tagsPayload = tagsResult.value as { models?: Array<{ name?: unknown; model?: unknown; size?: unknown; details?: { family?: unknown; parameter_size?: unknown; quantization_level?: unknown } }> };
    const psPayload = psResult.status === "fulfilled"
      ? (psResult.value as { models?: Array<{ name?: unknown; model?: unknown }> })
      : { models: [] };

    const loadedSet = new Set<string>();
    for (const entry of Array.isArray(psPayload?.models) ? psPayload.models : []) {
      if (typeof entry?.name === "string" && entry.name.trim()) loadedSet.add(entry.name.trim());
      if (typeof entry?.model === "string" && entry.model.trim()) loadedSet.add(entry.model.trim());
    }

    const rawTags = Array.isArray(tagsPayload?.models) ? tagsPayload.models : [];
    const models: UnifiedCatalogModel[] = [];
    for (const item of rawTags) {
      const modelName = typeof item?.name === "string" && item.name.trim()
        ? item.name.trim()
        : typeof item?.model === "string" && item.model.trim()
          ? item.model.trim()
          : "";
      if (!modelName || !DISCOVER_MODEL_ID_PATTERN.test(modelName)) continue;

      const caps = classifyByName(modelName);
      const paramSize = typeof item.details?.parameter_size === "string" ? item.details.parameter_size : "";
      const quant = typeof item.details?.quantization_level === "string" ? item.details.quantization_level : "";
      const family = typeof item.details?.family === "string" ? item.details.family : "ollama";
      const detailsText = [family, paramSize, quant].filter(Boolean).join(" · ");
      const isLoaded = loadedSet.has(modelName);

      models.push({
        id: `ollama:${modelName}`,
        modelId: modelName,
        routeId: `${discoveredModelAccountPrefix}ollama:${modelName}`,
        name: modelName,
        description: detailsText ? `Local Ollama (${detailsText})` : "Local Ollama model",
        provider: "ollama",
        vendor: family || "ollama",
        capabilities: caps.length ? caps : ["chat", "coding"],
        contextLength: 0,
        inputModalities: caps.includes("vision") ? ["text", "image"] : ["text"],
        outputModalities: caps.includes("embedding") ? ["embeddings"] : ["text"],
        supportedParameters: ["local"],
        pricingLabel: "Unlimited (local)",
        free: true,
        local: true,
        loaded: isLoaded,
        available: true,
        configuredKeyCount: 1,
        source: "ollama",
      });
    }

    clearUnavailableForProvider("ollama");
    const loadedModels = [...loadedSet];
    const nowIso = new Date().toISOString();
    const overlaid = applyUnavailableOverlay(models);
    const onlineResult = {
      online: true,
      models: overlaid,
      loadedModels,
      status: {
        provider: "ollama" as const,
        status: "online" as const,
        modelCount: overlaid.length,
        loadedModels,
        message: loadedModels.length ? `${loadedModels.length} loaded in memory` : "Online",
        fetchedAt: nowIso,
        lastRefreshedAt: nowIso,
        stale: false,
        source: "live" as const,
      },
    };
    lastGoodOllamaSnapshot = onlineResult;
    return onlineResult;
  } catch {
    return {
      online: false,
      models: [],
      loadedModels: [],
      status: {
        provider: "ollama",
        status: "offline",
        modelCount: 0,
        loadedModels: [],
        message: "Ollama offline or unreachable (skipped gracefully)",
        fetchedAt: lastGoodOllamaSnapshot?.status.fetchedAt ?? null,
        lastRefreshedAt: lastGoodOllamaSnapshot?.status.lastRefreshedAt ?? null,
        stale: true,
        source: "live",
      },
    };
  }
}

export async function getUnifiedModelCatalog(
  accounts: ProviderAccount[],
  options: { forceRefresh?: boolean; signal?: AbortSignal; probeOllama?: boolean } = {},
): Promise<UnifiedModelCatalog> {
  const forceRefresh = Boolean(options.forceRefresh);
  const providersPresent = new Set(accounts.map((account) => account.provider));
  const shouldProbeOllama = providersPresent.has("ollama")
    || (options.probeOllama !== false && process.env.OLLAMA_ENABLED !== "false" && (Boolean(process.env.OLLAMA_BASE_URL?.trim()) || process.env.NODE_TEST_CONTEXT === undefined));

  const tasks: Array<Promise<{ models: UnifiedCatalogModel[]; status: ProviderDiscoveryStatus }>> = [];
  let openRouterStale = false;
  let latestFetchedAt: string | null = null;

  if (providersPresent.has("openrouter")) {
    const openRouterAccount = accounts.find((account) => account.provider === "openrouter");
    const keyCount = uniqueKeyCount(accounts, "openrouter");
    tasks.push(
      getOpenRouterModelCatalog(forceRefresh, options.signal, openRouterAccount?.apiKey).then((catalog) => {
        openRouterStale = catalog.stale;
        if (catalog.fetchedAt && (!latestFetchedAt || catalog.fetchedAt > latestFetchedAt)) {
          latestFetchedAt = catalog.fetchedAt;
        }
        return {
          models: catalog.models.map((model) => ({
            id: `openrouter:${model.id}`,
            modelId: model.id,
            routeId: `${openRouterModelAccountPrefix}${model.id}`,
            name: model.name,
            description: model.description,
            provider: "openrouter" as const,
            vendor: model.provider,
            capabilities: model.capabilities,
            contextLength: model.contextLength,
            inputModalities: model.inputModalities,
            outputModalities: model.outputModalities,
            supportedParameters: model.supportedParameters,
            pricingLabel: model.pricingLabel,
            free: model.free,
            local: false,
            available: model.available && !isModelMarkedUnavailable("openrouter", model.id),
            configuredKeyCount: keyCount,
            source: model.source === "openrouter" ? "openrouter" as const : "configured" as const,
          })),
          status: {
            provider: "openrouter" as const,
            status: catalog.stale ? "degraded" as const : "online" as const,
            modelCount: catalog.models.length,
            ...(catalog.error ? { message: catalog.error } : {}),
            fetchedAt: catalog.fetchedAt,
            lastRefreshedAt: catalog.fetchedAt,
            stale: catalog.stale,
            source: "live" as const,
          },
        };
      }),
    );
  }

  if (providersPresent.has("gemini")) {
    tasks.push(discoverGeminiModels(accounts, forceRefresh, options.signal));
  }

  if (providersPresent.has("cloudflare")) {
    tasks.push(discoverCloudflareModels(accounts, forceRefresh, options.signal));
  }

  for (const provider of ["groq", "nvidia", "sambanova", "cerebras", "mistral", "openai", "openai-compatible"] as const) {
    if (providersPresent.has(provider)) {
      tasks.push(discoverOpenAiCompatibleModels(provider, accounts, forceRefresh, options.signal));
    }
  }

  if (providersPresent.has("anthropic")) {
    tasks.push(discoverAnthropicModels(accounts, forceRefresh, options.signal));
  }

  if (shouldProbeOllama) {
    const ollamaAccount = accounts.find((account) => account.provider === "ollama");
    tasks.push(discoverOllamaStatus(ollamaAccount?.baseUrl, options.signal).then(({ models, status }) => ({ models, status })));
  }

  const settled = await Promise.all(tasks);
  const allModels = settled.flatMap((entry) => entry.models);
  const providerStatuses = settled.map((entry) => entry.status);

  for (const status of providerStatuses) {
    if (status.fetchedAt && (!latestFetchedAt || status.fetchedAt > latestFetchedAt)) {
      latestFetchedAt = status.fetchedAt;
    }
  }

  allModels.sort((left, right) =>
    Number(right.available) - Number(left.available)
    || Number(Boolean(right.loaded)) - Number(Boolean(left.loaded))
    || Number(right.local) - Number(left.local)
    || Number(right.free) - Number(left.free)
    || left.name.localeCompare(right.name));

  return {
    models: allModels,
    providers: providerStatuses,
    fetchedAt: latestFetchedAt,
    stale: openRouterStale || providerStatuses.some((entry) => entry.stale),
  };
}

export async function refreshProviderCatalog(provider: ProviderName, accounts: ProviderAccount[], signal?: AbortSignal): Promise<void> {
  if (provider === "openrouter") {
    const account = accounts.find((item) => item.provider === "openrouter");
    if (account) await getOpenRouterModelCatalog(true, signal, account.apiKey);
    return;
  }
  if (provider === "gemini") {
    if (accounts.some((item) => item.provider === "gemini")) await discoverGeminiModels(accounts, true, signal);
    return;
  }
  if (provider === "cloudflare") {
    if (accounts.some((item) => item.provider === "cloudflare")) await discoverCloudflareModels(accounts, true, signal);
    return;
  }
  if (provider === "anthropic") {
    if (accounts.some((item) => item.provider === "anthropic")) await discoverAnthropicModels(accounts, true, signal);
    return;
  }
  if (provider === "ollama") {
    const account = accounts.find((item) => item.provider === "ollama");
    await discoverOllamaStatus(account?.baseUrl, signal);
    return;
  }
  if (accounts.some((item) => item.provider === provider)) {
    await discoverOpenAiCompatibleModels(provider, accounts, true, signal);
  }
}

export function triggerThrottledProviderRefresh(provider: ProviderName, accounts: ProviderAccount[]): boolean {
  const now = Date.now();
  const previous = lastThrottledRefreshAt.get(provider) ?? 0;
  if (now - previous < THROTTLED_REFRESH_MIN_INTERVAL_MS) return false;
  lastThrottledRefreshAt.set(provider, now);
  void refreshProviderCatalog(provider, accounts).catch(() => {});
  return true;
}

export function evictUnavailableModel(provider: ProviderName, modelId: string, accounts: ProviderAccount[]): { evicted: boolean; refreshTriggered: boolean } {
  unavailableModels.set(unavailableKey(provider, modelId), Date.now() + MODEL_UNAVAILABLE_TTL_MS);
  if (provider === "openrouter") {
    markOpenRouterModelUnavailable(modelId);
  } else {
    for (const [key, entry] of providerCatalogCache.entries()) {
      if (!key.startsWith(`${provider}:`)) continue;
      const updatedModels = entry.value.models.map((item) => item.modelId === modelId ? { ...item, available: false } : item);
      providerCatalogCache.set(key, {
        ...entry,
        value: { ...entry.value, models: updatedModels },
      });
    }
  }
  const refreshTriggered = triggerThrottledProviderRefresh(provider, accounts);
  return { evicted: true, refreshTriggered };
}

export function invalidateProviderCatalogCache(provider?: ProviderName) {
  if (!provider) {
    providerCatalogCache.clear();
    lastGoodProviderSnapshot.clear();
    return;
  }
  for (const key of [...providerCatalogCache.keys()]) {
    if (key.startsWith(`${provider}:`)) providerCatalogCache.delete(key);
  }
  for (const key of [...lastGoodProviderSnapshot.keys()]) {
    if (key.startsWith(`${provider}:`)) lastGoodProviderSnapshot.delete(key);
  }
}

export function startCatalogScheduler(getAccounts: () => ProviderAccount[], intervalMs = modelRefreshIntervalMs()) {
  stopCatalogScheduler();
  catalogStartupTimer = setTimeout(() => {
    catalogStartupTimer = null;
    void getUnifiedModelCatalog(getAccounts(), { forceRefresh: true }).catch(() => {});
  }, 250);
  catalogStartupTimer.unref();
  catalogRefreshTimer = setInterval(() => {
    void getUnifiedModelCatalog(getAccounts(), { forceRefresh: true }).catch(() => {});
  }, Math.max(30_000, intervalMs));
  catalogRefreshTimer.unref();
}

export function stopCatalogScheduler() {
  if (catalogStartupTimer) {
    clearTimeout(catalogStartupTimer);
    catalogStartupTimer = null;
  }
  if (catalogRefreshTimer) {
    clearInterval(catalogRefreshTimer);
    catalogRefreshTimer = null;
  }
}

export function resetUnifiedModelCatalogCacheForTests() {
  stopCatalogScheduler();
  providerCatalogCache.clear();
  lastGoodProviderSnapshot.clear();
  lastGoodOllamaSnapshot = null;
  unavailableModels.clear();
  lastThrottledRefreshAt.clear();
}
