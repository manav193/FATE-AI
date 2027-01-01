import dotenv from "dotenv";
import { accessSync, constants as fsConstants, mkdirSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ProviderAccount, ProviderName } from "./types";

export const ALL_PROVIDERS: readonly ProviderName[] = [
  "openai",
  "openrouter",
  "groq",
  "gemini",
  "anthropic",
  "cerebras",
  "mistral",
  "cloudflare",
  "nvidia",
  "sambanova",
  "ollama",
  "openai-compatible",
];

export const defaultProviderBaseUrls: Partial<Record<ProviderName, string>> = {
  openai: "https://api.openai.com",
  openrouter: "https://openrouter.ai/api",
  groq: "https://api.groq.com/openai",
  gemini: "https://generativelanguage.googleapis.com",
  anthropic: "https://api.anthropic.com",
  cerebras: "https://api.cerebras.ai",
  mistral: "https://api.mistral.ai",
  nvidia: "https://integrate.api.nvidia.com/v1",
  sambanova: "https://api.sambanova.ai/v1",
  ollama: "http://localhost:11434",
};

const loadedExternalPaths = new Set<string>();

export function loadExternalProvidersEnv(customPath?: string): { loaded: boolean; applied: number; path?: string } {
  const filePath = (customPath ?? process.env.PROVIDERS_ENV_PATH)?.trim();
  if (!filePath) return { loaded: false, applied: 0 };
  loadedExternalPaths.add(filePath);
  try {
    const raw = readFileSync(filePath, "utf8").replace(/^\uFEFF/, "");
    const parsed = dotenv.parse(raw);
    let applied = 0;
    for (const [key, value] of Object.entries(parsed)) {
      const existing = process.env[key];
      if (existing === undefined || existing === "") {
        process.env[key] = value;
        applied += 1;
      }
    }
    return { loaded: true, applied, path: filePath };
  } catch {
    console.warn(JSON.stringify({ level: "warn", event: "providers_env_unavailable", path: filePath }));
    return { loaded: false, applied: 0, path: filePath };
  }
}

export function resetExternalProvidersEnvCacheForTests() {
  loadedExternalPaths.clear();
}

export function isProviderName(value: unknown): value is ProviderName {
  return typeof value === "string" && (ALL_PROVIDERS as readonly string[]).includes(value);
}

export function maskApiKey(key: string): string {
  const cleaned = key.replace(/\s/g, "");
  if (!cleaned || cleaned === "ollama-local") return "Local (no key)";
  return `••••••••${cleaned.slice(-4) || "key"}`;
}

interface NamedEnvKey {
  label: string;
  apiKey: string;
}

function parseNamedKeys(singleValue: string | undefined, multiValue: string | undefined, provider: ProviderName): NamedEnvKey[] {
  const entries: NamedEnvKey[] = [];
  const seenKeys = new Set<string>();
  const push = (label: string, apiKey: string) => {
    const trimmed = apiKey.trim();
    if (!trimmed || seenKeys.has(trimmed)) return;
    seenKeys.add(trimmed);
    entries.push({ label: label.trim() || `${provider}-key-${entries.length + 1}`, apiKey: trimmed });
  };

  if (singleValue?.trim()) {
    push(`${provider}-default`, singleValue);
  }

  if (multiValue?.trim()) {
    const raw = multiValue.trim();
    if (raw.startsWith("[")) {
      try {
        const parsed = JSON.parse(raw) as unknown;
        if (Array.isArray(parsed)) {
          for (const [index, item] of parsed.entries()) {
            if (typeof item === "string") {
              push(`${provider}-key-${index + 1}`, item);
            } else if (item && typeof item === "object") {
              const obj = item as Record<string, unknown>;
              if (typeof obj.apiKey === "string") {
                push(typeof obj.label === "string" ? obj.label : `${provider}-key-${index + 1}`, obj.apiKey);
              }
            }
          }
          return entries;
        }
      } catch {
        // Fall through to comma-separated parsing.
      }
    }

    for (const part of raw.split(",")) {
      const token = part.trim();
      if (!token) continue;
      const colonMatch = /^([A-Za-z0-9_-]{1,40}):(.+)$/.exec(token);
      if (colonMatch) {
        push(colonMatch[1], colonMatch[2]);
      } else {
        push(`${provider}-key-${entries.length + 1}`, token);
      }
    }
  }

  return entries;
}

function parseIndexedOpenRouterKeys(): NamedEnvKey[] {
  return Object.keys(process.env)
    .map((envName) => {
      const match = /^OPENROUTER_KEY_(\d+)$/.exec(envName);
      return match ? { index: Number(match[1]), envName, value: process.env[envName]?.trim() || "" } : null;
    })
    .filter((entry): entry is { index: number; envName: string; value: string } => Boolean(entry && entry.value))
    .sort((a, b) => a.index - b.index)
    .map((entry) => ({ label: `openrouter-key-${entry.index}`, apiKey: entry.value }));
}

function mergeNamedKeys(...lists: NamedEnvKey[][]): NamedEnvKey[] {
  const merged: NamedEnvKey[] = [];
  const seenKeys = new Set<string>();
  for (const list of lists) {
    for (const item of list) {
      if (!item.apiKey || seenKeys.has(item.apiKey)) continue;
      seenKeys.add(item.apiKey);
      merged.push(item);
    }
  }
  return merged;
}

function parseModelShortlist(listValue?: string, singleValue?: string): string[] {
  const fromList = listValue
    ?.split(",")
    .map((item) => item.trim())
    .filter(Boolean)
    .slice(0, 25) ?? [];
  if (fromList.length) return [...new Set(fromList)];
  const single = singleValue?.trim();
  return single ? [single] : [];
}

const SHORTLIST_ENV_MAP: Partial<Record<ProviderName, string>> = {
  groq: "GROQ_MODELS",
  cloudflare: "CLOUDFLARE_MODELS",
  nvidia: "NVIDIA_MODELS",
  sambanova: "SAMBANOVA_MODELS",
  gemini: "GEMINI_MODELS",
  cerebras: "CEREBRAS_MODELS",
  mistral: "MISTRAL_MODELS",
};

export function providerModelShortlist(provider: ProviderName): string[] | null {
  const envName = SHORTLIST_ENV_MAP[provider];
  if (!envName) return null;
  const raw = process.env[envName];
  if (!raw?.trim()) return null;
  const list = parseModelShortlist(raw);
  return list.length ? list : null;
}

function positiveInt(value: unknown): number | undefined {
  const parsed = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : Number.NaN;
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
}

function fromEnvironment(): ProviderAccount[] {
  const accounts: ProviderAccount[] = [];

  // 1. Local Ollama first (default fallback chain: Local Ollama -> Free Cloud -> Gemini manual escalation)
  const ollamaConfigured = Boolean(process.env.OLLAMA_BASE_URL?.trim() || process.env.OLLAMA_MODEL?.trim() || process.env.OLLAMA_ENABLED === "true");
  if (ollamaConfigured && process.env.OLLAMA_ENABLED !== "false") {
    accounts.push({
      id: "ollama-local",
      keyId: "local:ollama",
      label: "Local Ollama",
      source: "local",
      provider: "ollama",
      apiKey: "ollama-local",
      model: process.env.OLLAMA_MODEL?.trim() || "",
      priority: 5,
      enabled: true,
      baseUrl: (process.env.OLLAMA_BASE_URL?.trim() || defaultProviderBaseUrls.ollama!).replace(/\/+$/, ""),
    });
  }

  // 2. OpenRouter (supports OPENROUTER_API_KEY, OPENROUTER_API_KEYS, and OPENROUTER_KEY_1..N)
  const openRouterKeys = mergeNamedKeys(
    parseNamedKeys(process.env.OPENROUTER_API_KEY, process.env.OPENROUTER_API_KEYS, "openrouter"),
    parseIndexedOpenRouterKeys(),
  );
  if (openRouterKeys.length) {
    const configuredModels = process.env.OPENROUTER_MODELS
      ?.split(",")
      .map((model) => model.trim())
      .filter(Boolean)
      .slice(0, 25);
    const singleModel = process.env.OPENROUTER_MODEL?.trim();
    const models = configuredModels?.length
      ? [...new Set(configuredModels)]
      : singleModel
        ? [singleModel]
        : [""];
    for (const [keyIndex, keyEntry] of openRouterKeys.entries()) {
      const keyId = keyIndex === 0 && keyEntry.label === "openrouter-default" ? "env:openrouter:default" : `env:openrouter:${keyEntry.label}`;
      for (const [modelIndex, model] of models.entries()) {
        const isFree = !model || model.endsWith(":free");
        accounts.push({
          id: keyIndex === 0 ? `openrouter-${modelIndex + 1}` : `openrouter-${keyIndex + 1}-${modelIndex + 1}`,
          keyId,
          label: keyEntry.label,
          source: "env",
          provider: "openrouter",
          apiKey: keyEntry.apiKey,
          model,
          priority: (isFree ? 20 : 120) + accounts.length * 2,
          enabled: true,
          baseUrl: "https://openrouter.ai/api",
          rpmLimit: positiveInt(process.env.OPENROUTER_RPM_LIMIT),
          rpdLimit: positiveInt(process.env.OPENROUTER_RPD_LIMIT),
        });
      }
    }
  }

  // 3. Cloudflare Workers AI (CLOUDFLARE_ACCOUNT_ID + CLOUDFLARE_API_TOKEN)
  const cfAccountId = process.env.CLOUDFLARE_ACCOUNT_ID?.trim();
  const cfToken = process.env.CLOUDFLARE_API_TOKEN?.trim();
  if (cfAccountId && cfToken) {
    const cfModels = parseModelShortlist(process.env.CLOUDFLARE_MODELS, process.env.CLOUDFLARE_MODEL);
    const effectiveCfModels = cfModels.length ? cfModels : [""];
    for (const [modelIndex, model] of effectiveCfModels.entries()) {
      accounts.push({
        id: modelIndex === 0 ? "cloudflare-default" : `cloudflare-default:${modelIndex + 1}`,
        keyId: "env:cloudflare:default",
        label: "Cloudflare Workers AI",
        source: "env",
        provider: "cloudflare",
        apiKey: cfToken,
        model,
        priority: 30 + modelIndex * 0.1,
        enabled: true,
        baseUrl: `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(cfAccountId)}/ai`,
      });
    }
  }

  const standardProviders: Array<{
    provider: Exclude<ProviderName, "openrouter" | "cloudflare" | "ollama" | "openai-compatible">;
    basePriority: number;
    single?: string;
    multi?: string;
    model?: string;
    models?: string;
    rpmLimit?: number;
    rpdLimit?: number;
  }> = [
    { provider: "groq", basePriority: 10, single: process.env.GROQ_API_KEY, multi: process.env.GROQ_API_KEYS, model: process.env.GROQ_MODEL, models: process.env.GROQ_MODELS, rpmLimit: positiveInt(process.env.GROQ_RPM_LIMIT), rpdLimit: positiveInt(process.env.GROQ_RPD_LIMIT) },
    { provider: "nvidia", basePriority: 40, single: process.env.NVIDIA_API_KEY, multi: process.env.NVIDIA_API_KEYS, model: process.env.NVIDIA_MODEL, models: process.env.NVIDIA_MODELS, rpmLimit: positiveInt(process.env.NVIDIA_RPM_LIMIT), rpdLimit: positiveInt(process.env.NVIDIA_RPD_LIMIT) },
    { provider: "sambanova", basePriority: 50, single: process.env.SAMBANOVA_API_KEY, multi: process.env.SAMBANOVA_API_KEYS, model: process.env.SAMBANOVA_MODEL, models: process.env.SAMBANOVA_MODELS, rpmLimit: positiveInt(process.env.SAMBANOVA_RPM_LIMIT), rpdLimit: positiveInt(process.env.SAMBANOVA_RPD_LIMIT) },
    { provider: "cerebras", basePriority: 60, single: process.env.CEREBRAS_API_KEY, multi: process.env.CEREBRAS_API_KEYS, model: process.env.CEREBRAS_MODEL, models: process.env.CEREBRAS_MODELS, rpmLimit: positiveInt(process.env.CEREBRAS_RPM_LIMIT), rpdLimit: positiveInt(process.env.CEREBRAS_RPD_LIMIT) },
    { provider: "mistral", basePriority: 70, single: process.env.MISTRAL_API_KEY, multi: process.env.MISTRAL_API_KEYS, model: process.env.MISTRAL_MODEL, models: process.env.MISTRAL_MODELS, rpmLimit: positiveInt(process.env.MISTRAL_RPM_LIMIT), rpdLimit: positiveInt(process.env.MISTRAL_RPD_LIMIT) },
    { provider: "openai", basePriority: 110, single: process.env.OPENAI_API_KEY, multi: process.env.OPENAI_API_KEYS, model: process.env.OPENAI_MODEL, rpmLimit: positiveInt(process.env.OPENAI_RPM_LIMIT), rpdLimit: positiveInt(process.env.OPENAI_RPD_LIMIT) },
    { provider: "anthropic", basePriority: 130, single: process.env.ANTHROPIC_API_KEY, multi: process.env.ANTHROPIC_API_KEYS, model: process.env.ANTHROPIC_MODEL, rpmLimit: positiveInt(process.env.ANTHROPIC_RPM_LIMIT), rpdLimit: positiveInt(process.env.ANTHROPIC_RPD_LIMIT) },
    { provider: "gemini", basePriority: 200, single: process.env.GEMINI_API_KEY, multi: process.env.GEMINI_API_KEYS, model: process.env.GEMINI_MODEL, models: process.env.GEMINI_MODELS, rpmLimit: positiveInt(process.env.GEMINI_RPM_LIMIT), rpdLimit: positiveInt(process.env.GEMINI_RPD_LIMIT) },
  ];

  for (const entry of standardProviders) {
    const keys = parseNamedKeys(entry.single, entry.multi, entry.provider);
    const parsedModels = parseModelShortlist(entry.models, entry.model);
    const effectiveModels = parsedModels.length ? parsedModels : [""];
    for (const [modelIndex, model] of effectiveModels.entries()) {
      for (const [index, keyEntry] of keys.entries()) {
        const isFirstDefault = index === 0 && keyEntry.label === `${entry.provider}-default`;
        const baseId = isFirstDefault ? `${entry.provider}-default` : `${entry.provider}-${keyEntry.label}`;
        accounts.push({
          id: modelIndex === 0 ? baseId : `${baseId}:${modelIndex + 1}`,
          keyId: `env:${entry.provider}:${keyEntry.label}`,
          label: keyEntry.label,
          source: "env",
          provider: entry.provider,
          apiKey: keyEntry.apiKey,
          model,
          priority: entry.basePriority + modelIndex * 0.1 + index * 0.01,
          enabled: true,
          baseUrl: defaultProviderBaseUrls[entry.provider],
          rpmLimit: entry.rpmLimit,
          rpdLimit: entry.rpdLimit,
        });
      }
    }
  }

  const compatKeys = parseNamedKeys(process.env.OPENAI_COMPATIBLE_API_KEY, process.env.OPENAI_COMPATIBLE_API_KEYS, "openai-compatible");
  const compatBaseUrl = process.env.OPENAI_COMPATIBLE_BASE_URL?.trim();
  if (compatKeys.length && compatBaseUrl) {
    for (const [index, keyEntry] of compatKeys.entries()) {
      const label = index === 0 && process.env.OPENAI_COMPATIBLE_LABEL?.trim() ? process.env.OPENAI_COMPATIBLE_LABEL.trim() : keyEntry.label;
      accounts.push({
        id: index === 0 ? "openai-compatible-default" : `openai-compatible-${label}`,
        keyId: `env:openai-compatible:${label}`,
        label,
        source: "env",
        provider: "openai-compatible",
        apiKey: keyEntry.apiKey,
        model: process.env.OPENAI_COMPATIBLE_MODEL?.trim() || "",
        priority: 140 + index,
        enabled: true,
        baseUrl: compatBaseUrl.replace(/\/+$/, ""),
      });
    }
  }

  return accounts;
}

function fromJson(value: string): ProviderAccount[] {
  const parsed: unknown = JSON.parse(value);
  if (!Array.isArray(parsed)) throw new Error("FATE_PROVIDER_ACCOUNTS_JSON must be an array");

  return parsed.map((item, index) => {
    if (!item || typeof item !== "object") throw new Error("Provider account at index " + index + " is invalid");
    const account = item as Record<string, unknown>;
    const provider = account.provider;
    if (!isProviderName(provider)) {
      throw new Error("Unsupported provider at index " + index);
    }
    const apiKey = typeof account.apiKey === "string" ? account.apiKey : provider === "ollama" ? "ollama-local" : "";
    if (provider !== "ollama" && apiKey.length < 8) {
      throw new Error("Provider account at index " + index + " has no usable apiKey");
    }

    const id = typeof account.id === "string" ? account.id : provider + "-" + (index + 1);
    return {
      id,
      keyId: typeof account.keyId === "string" ? account.keyId : id,
      label: typeof account.label === "string" ? account.label : id,
      source: provider === "ollama" ? "local" : "env",
      provider,
      apiKey,
      model: typeof account.model === "string" ? account.model : "",
      priority: typeof account.priority === "number" ? account.priority : (index + 1) * 10,
      enabled: account.enabled !== false,
      baseUrl: typeof account.baseUrl === "string" ? account.baseUrl : defaultProviderBaseUrls[provider],
      rpmLimit: positiveInt(account.rpmLimit),
      rpdLimit: positiveInt(account.rpdLimit),
      tpmLimit: positiveInt(account.tpmLimit),
    };
  });
}

export function loadProviderAccounts(): ProviderAccount[] {
  const extPath = process.env.PROVIDERS_ENV_PATH?.trim();
  if (extPath && !loadedExternalPaths.has(extPath)) {
    loadExternalProvidersEnv(extPath);
  }
  const json = process.env.FATE_PROVIDER_ACCOUNTS_JSON?.trim();
  let accounts: ProviderAccount[];
  if (json) {
    try {
      accounts = fromJson(json);
    } catch (error) {
      console.warn(JSON.stringify({
        level: "warn",
        event: "provider_accounts_json_invalid",
        message: error instanceof Error ? error.message.slice(0, 200) : "Invalid FATE_PROVIDER_ACCOUNTS_JSON",
      }));
      accounts = fromEnvironment();
    }
  } else {
    accounts = fromEnvironment();
  }
  return accounts.filter((account) => account.enabled).sort((a, b) => a.priority - b.priority);
}

export const providerTimeoutMs = Math.min(120_000, Math.max(5_000, Number(process.env.PROVIDER_TIMEOUT_MS) || 25_000));
export const compareTimeoutMs = Math.min(60_000, Math.max(5_000, Number(process.env.COMPARE_TIMEOUT_MS) || 20_000));
export const ollamaDiscoveryTimeoutMs = Math.min(10_000, Math.max(500, Number(process.env.OLLAMA_TIMEOUT_MS) || 2_000));
export function providerTotalTimeoutMs() {
  return Math.min(180_000, Math.max(10_000, Number(process.env.PROVIDER_TOTAL_TIMEOUT_MS) || 50_000));
}
export function streamFirstTokenTimeoutMs() {
  return Math.min(90_000, Math.max(5_000, Number(process.env.STREAM_FIRST_TOKEN_TIMEOUT_MS) || 20_000));
}
export function streamIdleTimeoutMs() {
  return Math.min(120_000, Math.max(5_000, Number(process.env.STREAM_IDLE_TIMEOUT_MS) || 25_000));
}
export function chatMaxTokens() {
  return Math.min(16_384, Math.max(256, Number(process.env.FATE_CHAT_MAX_TOKENS) || 4_096));
}
export function compareMaxTokens() {
  return Math.min(8_192, Math.max(256, Number(process.env.FATE_COMPARE_MAX_TOKENS) || 1_536));
}
export function agentMaxTokens() {
  return Math.min(16_384, Math.max(512, Number(process.env.FATE_AGENT_MAX_TOKENS) || 4_096));
}
export function agentMaxContextChars() {
  return Math.min(150_000, Math.max(8_000, Number(process.env.FATE_AGENT_MAX_CONTEXT_CHARS) || 48_000));
}
export function chatMaxInputTokens() {
  return Math.min(128_000, Math.max(2_048, Number(process.env.FATE_CHAT_MAX_INPUT_TOKENS) || 24_000));
}
export function modelRefreshMinutes() {
  const parsed = Number(process.env.FATE_MODEL_REFRESH_MINUTES);
  return Number.isFinite(parsed) && parsed > 0 ? Math.min(1440, Math.max(1, Math.round(parsed))) : 30;
}
export function modelRefreshIntervalMs() {
  return modelRefreshMinutes() * 60_000;
}
export const discoveryCacheTtlMs = process.env.DISCOVERY_CACHE_TTL_MS
  ? Math.min(24 * 60 * 60_000, Math.max(30_000, Number(process.env.DISCOVERY_CACHE_TTL_MS) || 30 * 60_000))
  : modelRefreshIntervalMs();
export function chatConcurrencyLimit() { return Math.min(10, Math.max(1, Number(process.env.FATE_CHAT_CONCURRENCY_PER_USER) || 2)); }
export function chatMaxOutputBytes() { return Math.min(192 * 1024, Math.max(8 * 1024, Number(process.env.FATE_CHAT_MAX_OUTPUT_BYTES) || 48 * 1024)); }
export function databaseFilePath(): string {
  const explicit = process.env.FATE_DATABASE_PATH?.trim();
  if (explicit) return explicit;
  const dir = process.env.FATE_DATABASE_DIR?.trim() || process.env.FATE_DATA_DIR?.trim();
  if (dir) return path.join(dir, "fate-ai.sqlite");
  return path.join(process.cwd(), ".fate-ai", "fate-ai.sqlite");
}

export function resolveWritableDatabasePath(filename: string): string {
  if (filename === ":memory:") return filename;
  const resolved = path.resolve(filename);
  const directory = path.dirname(resolved);
  try {
    mkdirSync(directory, { recursive: true });
    accessSync(directory, fsConstants.W_OK);
    return resolved;
  } catch (error) {
    const fallbackDir = path.join(os.tmpdir(), "fate-ai-data");
    const fallbackPath = path.join(fallbackDir, path.basename(resolved) || "fate-ai.sqlite");
    mkdirSync(fallbackDir, { recursive: true });
    console.warn(JSON.stringify({
      level: "warn",
      event: "database_path_fallback",
      configuredDir: directory,
      fallbackPath,
      reason: error instanceof Error ? error.message.slice(0, 160) : "Directory not writable",
    }));
    return fallbackPath;
  }
}

export function streamCheckpointMs(){return Math.min(5_000,Math.max(250,Number(process.env.FATE_STREAM_CHECKPOINT_MS)||750));}
