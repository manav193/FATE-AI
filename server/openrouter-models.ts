export type ModelCapability = "chat" | "coding" | "reasoning" | "vision" | "embedding" | "reranking" | "moderation" | "image-generation";

interface OpenRouterModelPayload {
  id?: unknown;
  name?: unknown;
  description?: unknown;
  context_length?: unknown;
  architecture?: { input_modalities?: unknown; output_modalities?: unknown; modality?: unknown };
  pricing?: Record<string, unknown>;
  supported_parameters?: unknown;
  expiration_date?: unknown;
  top_provider?: unknown;
}

export interface OpenRouterModelMetadata {
  id: string;
  name: string;
  description: string;
  capabilities: ModelCapability[];
  contextLength: number;
  inputModalities: string[];
  outputModalities: string[];
  supportedParameters: string[];
  provider: string;
  promptPricePerToken: number | null;
  completionPricePerToken: number | null;
  pricingLabel: string;
  free: boolean;
  available: boolean;
  expirationDate: string | null;
  source: "openrouter" | "configured";
}

export interface OpenRouterCatalog {
  models: OpenRouterModelMetadata[];
  fetchedAt: string | null;
  expiresAt: string | null;
  stale: boolean;
  source: "openrouter" | "configured";
  error?: string;
}

const MODEL_ENDPOINT = "https://openrouter.ai/api/v1/models";
const MODEL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,119}\/[A-Za-z0-9][A-Za-z0-9._:+-]{0,159}$/;
const MAX_CATALOG_BYTES = Math.min(20 * 1024 * 1024, Math.max(256 * 1024, Number(process.env.OPENROUTER_MODELS_MAX_BYTES) || 8 * 1024 * 1024));
const discoveryTimeoutMs = Math.min(30_000, Math.max(2_000, Number(process.env.OPENROUTER_MODELS_TIMEOUT_MS) || 12_000));
const cacheTtlMs = Math.min(60 * 60_000, Math.max(60_000, Number(process.env.OPENROUTER_MODELS_CACHE_TTL_MS) || 15 * 60_000));
const minimumRefreshIntervalMs = 30_000;
let cached: OpenRouterCatalog | null = null;
let cacheExpiresAt = 0;
let lastRefreshAttemptAt = 0;
let refreshPromise: Promise<OpenRouterCatalog> | null = null;

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string").map((item) => item.toLowerCase()) : [];
}
function configuredModelIds(): string[] {
  const multiple = process.env.OPENROUTER_MODELS?.split(",").map((value) => value.trim()).filter(Boolean) ?? [];
  const single = process.env.OPENROUTER_MODEL?.trim();
  return [...new Set([...multiple, ...(single ? [single] : [])])].slice(0, 50);
}
function numericPrice(value: unknown): number | null {
  const parsed = typeof value === "string" || typeof value === "number" ? Number(value) : Number.NaN;
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}
function dollarsPerMillion(value: number | null): string {
  if (value === null) return "—";
  const amount = value * 1_000_000;
  return amount < 0.01 ? `$${amount.toFixed(4)}` : amount < 1 ? `$${amount.toFixed(2)}` : `$${amount.toFixed(amount >= 100 ? 0 : 2)}`;
}

export function classifyOpenRouterModel(model: OpenRouterModelPayload, programmingIds: ReadonlySet<string> = new Set()): ModelCapability[] {
  const id = typeof model.id === "string" ? model.id.toLowerCase() : "";
  const name = typeof model.name === "string" ? model.name.toLowerCase() : "";
  const description = typeof model.description === "string" ? model.description.toLowerCase() : "";
  const inputs = strings(model.architecture?.input_modalities);
  const outputs = strings(model.architecture?.output_modalities);
  const modality = typeof model.architecture?.modality === "string" ? model.architecture.modality.toLowerCase() : "";
  const parameters = new Set(strings(model.supported_parameters));
  const haystack = `${id} ${name} ${description}`;
  const capabilities = new Set<ModelCapability>();
  const embedding = outputs.includes("embeddings") || modality.includes("embeddings") || /(?:^|[\s/:-])embed(?:ding)?s?(?:$|[\s/:-])/.test(`${id} ${name}`);
  const reranking = outputs.includes("rerank") || modality.includes("rerank") || /(?:^|[\s/:-])rerank(?:er|ing)?(?:$|[\s/:-])/.test(`${id} ${name}`);
  const moderation = outputs.includes("moderation") || /(?:^|[\s/:-])(moderation|moderator|guard|safety|shield)(?:$|[\s/:-])/.test(`${id} ${name}`);
  const imageGeneration = outputs.includes("image") || modality.endsWith("->image");
  if (embedding) capabilities.add("embedding");
  if (reranking) capabilities.add("reranking");
  if (moderation) capabilities.add("moderation");
  if (imageGeneration) capabilities.add("image-generation");
  const mediaOutput = outputs.some((output) => output !== "text");
  const chat = inputs.includes("text") && outputs.includes("text") && !embedding && !reranking && !moderation && !mediaOutput;
  if (chat) capabilities.add("chat");
  if (chat && inputs.includes("image")) capabilities.add("vision");
  if (chat && (parameters.has("reasoning") || parameters.has("include_reasoning") || parameters.has("reasoning_effort") || /\b(reasoning|thinking)\b|(?:^|[/:-])r1(?:$|[/:-])/.test(haystack))) capabilities.add("reasoning");
  if (chat && (programmingIds.has(id) || parameters.has("tools") || parameters.has("tool_choice") || /\b(code|coding|coder|codestral|devstral|programming|software engineering|agentic)\b/.test(haystack))) capabilities.add("coding");
  return [...capabilities];
}

export function normalizeOpenRouterModel(model: OpenRouterModelPayload, programmingIds: ReadonlySet<string> = new Set(), source: "openrouter" | "configured" = "openrouter"): OpenRouterModelMetadata | null {
  if (typeof model.id !== "string" || !model.id.trim()) return null;
  const id = model.id.trim();
  if (id.length > 240 || !MODEL_ID_PATTERN.test(id)) return null;
  const capabilities = classifyOpenRouterModel(model, programmingIds);
  const rawPricingEntries = Object.values(model.pricing ?? {}).filter((value) => value !== undefined && value !== null);
  const parsedPrices = rawPricingEntries.map(numericPrice);
  const allPricesZero = rawPricingEntries.length > 0 && parsedPrices.every((value) => value === 0);
  const prompt = numericPrice(model.pricing?.prompt);
  const completion = numericPrice(model.pricing?.completion);
  const freeTierId = id.endsWith(":free") || id === "openrouter/free";
  const free = freeTierId && prompt === 0 && completion === 0 && allPricesZero && capabilities.includes("chat");
  const expirationDate = typeof model.expiration_date === "string" ? model.expiration_date : null;
  return {
    id,
    name: typeof model.name === "string" && model.name.trim() ? model.name.trim() : id,
    description: typeof model.description === "string" ? model.description.slice(0, 500) : "",
    capabilities,
    contextLength: typeof model.context_length === "number" && Number.isFinite(model.context_length) ? Math.max(0, model.context_length) : 0,
    inputModalities: strings(model.architecture?.input_modalities),
    outputModalities: strings(model.architecture?.output_modalities),
    supportedParameters: strings(model.supported_parameters),
    provider: id.includes("/") ? id.split("/",1)[0] : "unknown",
    promptPricePerToken: prompt,
    completionPricePerToken: completion,
    pricingLabel: free ? "Free" : prompt === null && completion === null ? "Pricing unavailable" : `${dollarsPerMillion(prompt)} in / ${dollarsPerMillion(completion)} out per 1M`,
    free,
    available: !expirationDate || Date.parse(expirationDate) > Date.now(),
    expirationDate,
    source,
  };
}

function configuredFallback(id: string, available: boolean): OpenRouterModelMetadata {
  const lower = id.toLowerCase();
  const outputModalities = lower.includes("embed") ? ["embeddings"]
    : lower.includes("rerank") ? ["rerank"]
      : /(?:dall-e|flux|stable-diffusion|imagegen|image-generation)/.test(lower) ? ["image"]
        : /(?:whisper|transcri|text-to-speech|[/:-]tts|video-generation)/.test(lower) ? ["audio"]
          : ["text"];
  const textPayload: OpenRouterModelPayload = {
    id,
    name: id,
    description: "Manually configured OpenRouter fallback model.",
    context_length: 0,
    architecture: { input_modalities: ["text", ...(lower.includes("vision") || lower.includes("vl") ? ["image"] : [])], output_modalities: outputModalities, modality: `text->${outputModalities[0]}` },
    pricing: id.endsWith(":free") ? { prompt: "0", completion: "0" } : {},
    supported_parameters: /reason|thinking|r1/.test(lower) ? ["reasoning"] : [],
  };
  return { ...normalizeOpenRouterModel(textPayload, new Set(), "configured")!, available };
}

async function fetchJson(url: string, signal: AbortSignal, apiKeyOverride?: string): Promise<unknown> {
  const apiKey = apiKeyOverride || process.env.OPENROUTER_API_KEY;
  const response = await fetch(url, { signal, headers: { accept: "application/json", ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}), "HTTP-Referer": "https://github.com/manav193/FATE-AI", "X-Title": "FATE AI" } });
  if (!response.ok) throw new Error(response.status === 429 ? "OpenRouter model discovery is rate limited" : `OpenRouter model discovery failed (${response.status})`);
  const length=Number(response.headers.get("content-length"));if(Number.isFinite(length)&&length>MAX_CATALOG_BYTES){await response.body?.cancel();throw new Error("OpenRouter model catalog exceeded the response-size limit");}
  if(!response.body)throw new Error("OpenRouter returned an empty model catalog");
  const reader=response.body.getReader();const decoder=new TextDecoder();let text="";let bytes=0;
  try{while(true){const {done,value}=await reader.read();if(done)break;bytes+=value.byteLength;if(bytes>MAX_CATALOG_BYTES){await reader.cancel();throw new Error("OpenRouter model catalog exceeded the response-size limit");}text+=decoder.decode(value,{stream:true});}text+=decoder.decode();}
  finally{reader.releaseLock();}
  try{return JSON.parse(text) as unknown;}catch{throw new Error("OpenRouter returned malformed model metadata");}
}

async function refreshCatalog(externalSignal?:AbortSignal, apiKeyOverride?: string): Promise<OpenRouterCatalog> {
  const controller = new AbortController();
  const cancel=()=>controller.abort();externalSignal?.addEventListener("abort",cancel,{once:true});
  const timer = setTimeout(() => controller.abort(), discoveryTimeoutMs);
  try {
    const [allResult, programmingResult] = await Promise.allSettled([
      fetchJson(`${MODEL_ENDPOINT}?output_modalities=all`, controller.signal, apiKeyOverride),
      fetchJson(`${MODEL_ENDPOINT}?category=programming`, controller.signal, apiKeyOverride),
    ]);
    if (allResult.status === "rejected") throw allResult.reason;
    const allData = (allResult.value as { data?: unknown }).data;
    if (!Array.isArray(allData)) throw new Error("OpenRouter returned an invalid model catalog");
    const programmingData = programmingResult.status === "fulfilled" && Array.isArray((programmingResult.value as { data?: unknown }).data) ? (programmingResult.value as { data: Array<{ id?: unknown }> }).data : [];
    const programmingIds = new Set(programmingData.flatMap((item) => typeof item.id === "string" ? [item.id.toLowerCase()] : []));
    const models = allData.map((item) => normalizeOpenRouterModel(item as OpenRouterModelPayload, programmingIds)).filter((item): item is OpenRouterModelMetadata => Boolean(item));
    const discovered = new Set(models.map((model) => model.id));
    for (const id of configuredModelIds()) if (!discovered.has(id)) models.push(configuredFallback(id, false));
    models.sort((left, right) => Number(right.available) - Number(left.available) || Number(right.free) - Number(left.free) || left.name.localeCompare(right.name));
    const now = Date.now();
    cached = { models, fetchedAt: new Date(now).toISOString(), expiresAt: new Date(now + cacheTtlMs).toISOString(), stale: false, source: "openrouter" };
    cacheExpiresAt = now + cacheTtlMs;
    return cached;
  } finally { clearTimeout(timer);externalSignal?.removeEventListener("abort",cancel); }
}

export async function getOpenRouterModelCatalog(forceRefresh = false,signal?:AbortSignal,apiKeyOverride?:string): Promise<OpenRouterCatalog> {
  if (!forceRefresh && cached && cacheExpiresAt > Date.now()) return cached;
  if (forceRefresh && cached && Date.now() - lastRefreshAttemptAt < minimumRefreshIntervalMs) return cached;
  if (refreshPromise) return refreshPromise;
  lastRefreshAttemptAt = Date.now();
  refreshPromise = refreshCatalog(signal,apiKeyOverride).catch((error: unknown) => {
    const message = error instanceof DOMException && error.name === "AbortError" ? "OpenRouter model discovery timed out" : error instanceof Error && error.message.startsWith("OpenRouter ") ? error.message.slice(0,200) : "OpenRouter model discovery failed";
    const retryAt = Date.now() + 60_000;
    cached = cached
      ? { ...cached, expiresAt: new Date(retryAt).toISOString(), stale: true, error: message }
      : { models: configuredModelIds().map((id) => configuredFallback(id, true)), fetchedAt: null, expiresAt: new Date(retryAt).toISOString(), stale: true, source: "configured", error: message };
    cacheExpiresAt = retryAt;
    return cached;
  }).finally(() => { refreshPromise = null; });
  return refreshPromise;
}

export async function validatedOpenRouterModel(modelId:string,usage:"chat"|"coding"|"pool"="pool",apiKeyOverride?:string,requireFree=false){
  if(!MODEL_ID_PATTERN.test(modelId)||modelId.length>240)throw new Error("Invalid OpenRouter model ID");
  const catalog=await getOpenRouterModelCatalog(false,undefined,apiKeyOverride);const model=catalog.models.find((item)=>item.id===modelId);
  if(!model)throw new Error("OpenRouter model is not present in the server registry");
  if(!model.available&&model.source!=="configured")throw new Error("OpenRouter model is unavailable");
  if(requireFree&&!model.free)throw new Error("Only verified free OpenRouter models are allowed");
  const compatible=model.capabilities.includes("chat")&&(usage!=="coding"||model.outputModalities.every((item)=>item==="text"));
  if(!compatible)throw new Error(`OpenRouter model is not ${usage==="coding"?"Coding Agent":"chat"}-compatible`);
  return model;
}

export function isOpenRouterModelVerifiedFreeInCache(modelId: string): boolean | null {
  if (!cached) return null;
  const entry = cached.models.find((item) => item.id === modelId);
  if (!entry) return false;
  return Boolean(entry.free && entry.available);
}

export function markOpenRouterModelUnavailable(modelId: string): boolean {
  if (!cached) return false;
  let changed = false;
  cached = {
    ...cached,
    models: cached.models.map((item) => {
      if (item.id === modelId && item.available) {
        changed = true;
        return { ...item, available: false };
      }
      return item;
    }),
  };
  return changed;
}

export function markOpenRouterModelNonFree(modelId: string): boolean {
  if (!cached) return false;
  let changed = false;
  cached = {
    ...cached,
    models: cached.models.map((item) => {
      if (item.id === modelId && (item.free || item.available)) {
        changed = true;
        return { ...item, free: false, available: false };
      }
      return item;
    }),
  };
  return changed;
}

export function resetOpenRouterModelCacheForTests() { cached = null; cacheExpiresAt = 0; lastRefreshAttemptAt = 0; refreshPromise = null; }
export function expireOpenRouterModelCacheForTests() { cacheExpiresAt = 0; lastRefreshAttemptAt = 0; }
export const openRouterModelAccountPrefix = "openrouter-model:";
