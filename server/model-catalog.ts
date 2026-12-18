import { createHash } from "node:crypto";
import { defaultProviderBaseUrls, discoveryCacheTtlMs, ollamaDiscoveryTimeoutMs } from "./config";
import { keyIdForAccount } from "./limits-tracker";
import { getOpenRouterModelCatalog, openRouterModelAccountPrefix, type ModelCapability } from "./openrouter-models";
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

function configuredModelsFallback(provider: ProviderName, accounts: ProviderAccount[]): UnifiedCatalogModel[] {
  const providerAccounts = accounts.filter((account) => account.provider === provider);
  const keyCount = uniqueKeyCount(accounts, provider);
  const seen = new Set<string>();
  const models: UnifiedCatalogModel[] = [];
  for (const account of providerAccounts) {
    if (seen.has(account.model)) continue;
    seen.add(account.model);
    const caps = classifyByName(account.model);
    const isLocal = provider === "ollama";
    models.push({
      id: `${provider}:${account.model}`,
      modelId: account.model,
      routeId: provider === "openrouter" ? `${openRouterModelAccountPrefix}${account.model}` : `${discoveredModelAccountPrefix}${provider}:${account.model}`,
      name: account.model,
      description: `Configured ${provider} model`,
      provider,
      vendor: account.model.includes("/") ? account.model.split("/", 1)[0] : provider,
      capabilities: caps.length ? caps : ["chat", "coding"],
      contextLength: 0,
      inputModalities: caps.includes("vision") ? ["text", "image"] : ["text"],
      outputModalities: ["text"],
      supportedParameters: [],
      pricingLabel: defaultPricingLabel(provider),
      free: isFreePoolProvider(provider) || account.model.endsWith(":free"),
      local: isLocal,
      available: true,
      configuredKeyCount: keyCount,
      source: "configured",
    });
  }
  return models;
}

async function discoverGeminiModels(accounts: ProviderAccount[], forceRefresh: boolean, signal?: AbortSignal) {
  const geminiAccounts = accounts.filter((account) => account.provider === "gemini");
  const baseUrl = (geminiAccounts[0]?.baseUrl || defaultProviderBaseUrls.gemini!).replace(/\/+$/, "");
  const apiKey = geminiAccounts[0]?.apiKey || "";
  const key = cacheKey("gemini", baseUrl, apiKey);
  const cached = providerCatalogCache.get(key);
  if (!forceRefresh && cached && cached.expiresAt > Date.now()) {
    return cached.value;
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
        available: true,
        configuredKeyCount: keyCount,
        source: "gemini",
      });
    }

    const fallback = configuredModelsFallback("gemini", accounts);
    const seenIds = new Set(models.map((m) => m.modelId));
    for (const item of fallback) if (!seenIds.has(item.modelId)) models.push(item);

    const nowIso = new Date().toISOString();
    const result = {
      models,
      status: {
        provider: "gemini" as const,
        status: "online" as const,
        modelCount: models.length,
        fetchedAt: nowIso,
      },
    };
    providerCatalogCache.set(key, { value: result, expiresAt: Date.now() + discoveryCacheTtlMs });
    return result;
  } catch {
    const fallback = configuredModelsFallback("gemini", accounts);
    return {
      models: fallback,
      status: {
        provider: "gemini" as const,
        status: "degraded" as const,
        modelCount: fallback.length,
        message: "Gemini live model discovery failed; showing configured models",
        fetchedAt: null,
      },
    };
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
    const fallback = configuredModelsFallback(provider, accounts);
    return {
      models: fallback,
      status: { provider, status: "degraded" as const, modelCount: fallback.length, message: "No base URL configured", fetchedAt: null },
    };
  }

  const key = cacheKey(provider, baseUrl, apiKey);
  const cached = providerCatalogCache.get(key);
  if (!forceRefresh && cached && cached.expiresAt > Date.now()) {
    return cached.value;
  }

  const keyCount = uniqueKeyCount(accounts, provider);
  try {
    const payload = await fetchJsonWithTimeout(
      openAiModelsUrl(baseUrl),
      { accept: "application/json", ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}) },
      8_000,
      signal,
    ) as { data?: Array<{ id?: unknown; owned_by?: unknown; context_window?: unknown; context_length?: unknown; active?: unknown }> };

    const raw = Array.isArray(payload?.data) ? payload.data : [];
    const models: UnifiedCatalogModel[] = [];
    for (const item of raw) {
      if (typeof item?.id !== "string") continue;
      const modelId = item.id.trim();
      if (!modelId || !DISCOVER_MODEL_ID_PATTERN.test(modelId)) continue;
      if (item.active === false) continue;

      const caps = classifyByName(modelId);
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
        outputModalities: caps.includes("embedding") ? ["embeddings"] : ["text"],
        supportedParameters: [],
        pricingLabel: defaultPricingLabel(provider),
        free: isFreePoolProvider(provider),
        local: false,
        available: true,
        configuredKeyCount: keyCount,
        source: "openai-compatible",
      });
    }

    const fallback = configuredModelsFallback(provider, accounts);
    const seenIds = new Set(models.map((m) => m.modelId));
    for (const item of fallback) if (!seenIds.has(item.modelId)) models.push(item);

    const nowIso = new Date().toISOString();
    const result = {
      models,
      status: {
        provider,
        status: "online" as const,
        modelCount: models.length,
        fetchedAt: nowIso,
      },
    };
    providerCatalogCache.set(key, { value: result, expiresAt: Date.now() + discoveryCacheTtlMs });
    return result;
  } catch {
    const fallback = configuredModelsFallback(provider, accounts);
    return {
      models: fallback,
      status: {
        provider,
        status: "degraded" as const,
        modelCount: fallback.length,
        message: `${provider} live model list unavailable; showing configured models`,
        fetchedAt: null,
      },
    };
  }
}

async function discoverCloudflareModels(accounts: ProviderAccount[], forceRefresh: boolean, signal?: AbortSignal) {
  const cfAccounts = accounts.filter((account) => account.provider === "cloudflare");
  const baseUrl = (cfAccounts[0]?.baseUrl || "").replace(/\/+$/, "");
  const apiKey = cfAccounts[0]?.apiKey || "";
  if (!baseUrl) {
    const fallback = configuredModelsFallback("cloudflare", accounts);
    return {
      models: fallback,
      status: { provider: "cloudflare" as const, status: "degraded" as const, modelCount: fallback.length, message: "Cloudflare account ID missing", fetchedAt: null },
    };
  }

  const key = cacheKey("cloudflare", baseUrl, apiKey);
  const cached = providerCatalogCache.get(key);
  if (!forceRefresh && cached && cached.expiresAt > Date.now()) {
    return cached.value;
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
      let caps: ModelCapability[];
      if (taskName.includes("embedding")) caps = ["embedding"];
      else if (taskName.includes("image")) caps = ["image-generation"];
      else if (taskName && !taskName.includes("text generation")) caps = classifyByName(modelId);
      else caps = classifyByName(modelId);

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
        outputModalities: caps.includes("embedding") ? ["embeddings"] : caps.includes("image-generation") ? ["image"] : ["text"],
        supportedParameters: [],
        pricingLabel: "Free tier (10,000 neurons/day cap)",
        free: true,
        local: false,
        available: true,
        configuredKeyCount: keyCount,
        source: "openai-compatible",
      });
    }

    const fallback = configuredModelsFallback("cloudflare", accounts);
    const seenIds = new Set(models.map((m) => m.modelId));
    for (const item of fallback) if (!seenIds.has(item.modelId)) models.push(item);

    const nowIso = new Date().toISOString();
    const result = {
      models,
      status: {
        provider: "cloudflare" as const,
        status: "online" as const,
        modelCount: models.length,
        message: "Free tier: 10,000 neurons/day cap",
        fetchedAt: nowIso,
      },
    };
    providerCatalogCache.set(key, { value: result, expiresAt: Date.now() + discoveryCacheTtlMs });
    return result;
  } catch {
    const fallback = configuredModelsFallback("cloudflare", accounts);
    return {
      models: fallback,
      status: {
        provider: "cloudflare" as const,
        status: "degraded" as const,
        modelCount: fallback.length,
        message: "Cloudflare live model search unavailable; showing configured models",
        fetchedAt: null,
      },
    };
  }
}

async function discoverAnthropicModels(accounts: ProviderAccount[], forceRefresh: boolean, signal?: AbortSignal) {
  const providerAccounts = accounts.filter((account) => account.provider === "anthropic");
  const baseUrl = (providerAccounts[0]?.baseUrl || defaultProviderBaseUrls.anthropic!).replace(/\/+$/, "");
  const apiKey = providerAccounts[0]?.apiKey || "";
  const key = cacheKey("anthropic", baseUrl, apiKey);
  const cached = providerCatalogCache.get(key);
  if (!forceRefresh && cached && cached.expiresAt > Date.now()) {
    return cached.value;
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
      models.push({
        id: `anthropic:${modelId}`,
        modelId,
        routeId: `${discoveredModelAccountPrefix}anthropic:${modelId}`,
        name: typeof item.display_name === "string" && item.display_name.trim() ? item.display_name.trim() : modelId,
        description: "Anthropic model",
        provider: "anthropic",
        vendor: "anthropic",
        capabilities: caps.length ? caps : ["chat", "coding", "vision"],
        contextLength: 200_000,
        inputModalities: ["text", "image"],
        outputModalities: ["text"],
        supportedParameters: [],
        pricingLabel: "Estimated / Header-tracked",
        free: false,
        local: false,
        available: true,
        configuredKeyCount: keyCount,
        source: "configured",
      });
    }

    const fallback = configuredModelsFallback("anthropic", accounts);
    const seenIds = new Set(models.map((m) => m.modelId));
    for (const item of fallback) if (!seenIds.has(item.modelId)) models.push(item);

    const nowIso = new Date().toISOString();
    const result = {
      models,
      status: { provider: "anthropic" as const, status: "online" as const, modelCount: models.length, fetchedAt: nowIso },
    };
    providerCatalogCache.set(key, { value: result, expiresAt: Date.now() + discoveryCacheTtlMs });
    return result;
  } catch {
    const fallback = configuredModelsFallback("anthropic", accounts);
    return {
      models: fallback,
      status: { provider: "anthropic" as const, status: "degraded" as const, modelCount: fallback.length, fetchedAt: null },
    };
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

    const loadedModels = [...loadedSet];
    const nowIso = new Date().toISOString();
    return {
      online: true,
      models,
      loadedModels,
      status: {
        provider: "ollama",
        status: "online",
        modelCount: models.length,
        loadedModels,
        message: loadedModels.length ? `${loadedModels.length} loaded in memory` : "Online",
        fetchedAt: nowIso,
      },
    };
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
        fetchedAt: null,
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
            available: model.available,
            configuredKeyCount: keyCount,
            source: model.source === "openrouter" ? "openrouter" as const : "configured" as const,
          })),
          status: {
            provider: "openrouter" as const,
            status: catalog.stale ? "degraded" as const : "online" as const,
            modelCount: catalog.models.length,
            ...(catalog.error ? { message: catalog.error } : {}),
            fetchedAt: catalog.fetchedAt,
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
    stale: openRouterStale,
  };
}

export function resetUnifiedModelCatalogCacheForTests() {
  providerCatalogCache.clear();
}
