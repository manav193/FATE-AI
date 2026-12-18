import { defaultProviderBaseUrls, isProviderName, loadProviderAccounts, maskApiKey, providerModelShortlist } from "./config";
import { keyIdForAccount, LimitsTracker } from "./limits-tracker";
import { defaultPricingLabel, discoveredModelAccountPrefix, getUnifiedModelCatalog, isFreePoolProvider, isModelMarkedNonFree, isModelMarkedUnavailable, isModelVerifiedExplicitFree, type FreeStatus, type UnifiedCatalogModel } from "./model-catalog";
import { getOpenRouterModelCatalog, openRouterModelAccountPrefix, validatedOpenRouterModel, type OpenRouterModelMetadata } from "./openrouter-models";
import type { ProviderAccount, ProviderName } from "./types";

export class UnsupportedModelError extends Error {}

const SAFE_DISCOVERED_MODEL_ID = /^[A-Za-z0-9@][A-Za-z0-9._:/+-]{0,200}$/;
const MAX_DYNAMIC_MODELS_PER_PROVIDER = 3;
const MAX_DROPDOWN_MODELS_PER_PROVIDER = 25;

export function isUltraLargeSlowModel(modelId: string): boolean {
  const lower = modelId.toLowerCase();
  if (/(?:^|[-_/:])(?:23\d|2[4-9]\d|[3-9]\d\d|\d{4,})[bm](?:$|[-_/:])/.test(lower)) return true;
  return /(?:^|[-_/:])(?:ultra|reasoning|omni-[^:]*reasoning)(?:$|[-_/:])/i.test(lower);
}

function publicProvider(account: ProviderAccount, metadata?: Pick<OpenRouterModelMetadata, "capabilities" | "contextLength" | "pricingLabel" | "free" | "available"> & { freeStatus?: FreeStatus }) {
  const free = metadata?.free ?? isFreePoolProvider(account.provider);
  const freeStatus: FreeStatus = metadata?.freeStatus
    ?? (account.provider === "ollama" ? "local_free" : account.provider === "openrouter" ? "free" : "free_tier");
  return {
    id: account.id,
    keyId: keyIdForAccount(account),
    maskedKey: account.provider === "ollama" ? "local" : maskApiKey(account.apiKey),
    label: account.label ?? account.id,
    provider: account.provider,
    model: account.model,
    priority: account.priority,
    enabled: account.enabled,
    local: account.provider === "ollama",
    capabilities: metadata?.capabilities ?? ["chat", "coding"],
    contextLength: metadata?.contextLength ?? 0,
    pricingLabel: metadata?.pricingLabel ?? defaultPricingLabel(account.provider),
    free,
    freeStatus,
    available: metadata?.available ?? true,
  };
}

function isCatalogModelEligible(model: UnifiedCatalogModel, capability: "chat" | "coding", requireFree = true): boolean {
  if (!model.available || isModelMarkedUnavailable(model.provider, model.modelId)) return false;
  if (requireFree && (!model.free || isModelMarkedNonFree(model.provider, model.modelId))) return false;
  if (!model.capabilities.includes("chat")) return false;
  if (capability === "coding" && !model.outputModalities.every((item) => item === "text")) return false;
  return true;
}

function extractModelVersionScore(modelId: string): number {
  const withoutSizesOrDates = modelId
    .toLowerCase()
    .replace(/:\d+(?:\.\d+)?[bm]\b/g, "")
    .replace(/-\d+(?:x\d+)?[bm]\b/g, "")
    .replace(/-(?:20\d{2}|19\d{2})(?:-\d{2}){0,2}\b/g, "")
    .replace(/-\d{2}-\d{2}\b/g, "")
    .replace(/-\d{4}\b/g, "");
  const decimalMatch = withoutSizesOrDates.match(/(?:^|[-_/:a-z])v?(\d{1,2})\.(\d{1,2})(?=$|[-_/:a-z])/);
  if (decimalMatch) {
    return Number(decimalMatch[1]) + Number(decimalMatch[2]) / 100;
  }
  const integerMatch = withoutSizesOrDates.match(/(?:^|[-_/:a-z])v?(\d{1,2})(?=$|[-_/:a-z])/);
  if (integerMatch) {
    const val = Number(integerMatch[1]);
    if (val >= 1 && val <= 20) return val;
  }
  return 0;
}

function isPreviewOrExperimentalModel(modelId: string): boolean {
  return /(?:^|[-_/])(?:preview|exp|experimental|alpha|canary)(?:$|[-_/0-9.])/i.test(modelId);
}

function isGeneralInstructModel(modelId: string): boolean {
  return /\b(?:instruct|chat|versatile|flash|coder|pro|turbo|plus|it)\b/i.test(modelId);
}

function codingStrengthScore(modelId: string, provider?: ProviderName): number {
  const lower = modelId.toLowerCase();
  if (provider === "ollama" || /(?:^|[-_/:])(?:3b|7b|8b)(?:$|[-_/:])/i.test(lower) && /qwen2\.5-coder|coder/.test(lower)) {
    // Keep local 7B coder as reliable fallback behind 24B-120B cloud coders, ahead of tiny chat models
    return provider === "ollama" ? 0 : -10;
  }
  if (/(?:qwen2\.5-coder|codestral|devstral|deepseek-coder|north-mini-code|starcoder|\bcoder\b)/.test(lower)) return -60;
  if (/(?:gemma-4-(?:26b|31b)|mistral-small|qwen4|nemotron-3\.5-(?:super|lightning)|nemotron-3-super|deepseek-v4)/.test(lower)) return -45;
  if (/(?:allam|laguna-xs|1\.7b|\b[12]b\b)/.test(lower)) return 40;
  return 0;
}

function sortDynamicModels(models: UnifiedCatalogModel[], capability: "chat" | "coding"): UnifiedCatalogModel[] {
  return [...models].sort((left, right) =>
    Number(Boolean(right.loaded)) - Number(Boolean(left.loaded))
    || Number(isUltraLargeSlowModel(left.modelId)) - Number(isUltraLargeSlowModel(right.modelId))
    || (capability === "coding" ? codingStrengthScore(left.modelId, left.provider) - codingStrengthScore(right.modelId, right.provider) : 0)
    || extractModelVersionScore(right.modelId) - extractModelVersionScore(left.modelId)
    || Number(isPreviewOrExperimentalModel(left.modelId)) - Number(isPreviewOrExperimentalModel(right.modelId))
    || (capability === "coding" ? Number(right.capabilities.includes("coding")) - Number(left.capabilities.includes("coding")) : 0)
    || Number(isGeneralInstructModel(right.modelId)) - Number(isGeneralInstructModel(left.modelId))
    || Number(right.free) - Number(left.free)
    || right.contextLength - left.contextLength
    || left.name.localeCompare(right.name),
  );
}

const PAID_BY_DEFAULT_PROVIDERS = new Set<ProviderName>(["openai", "anthropic", "openai-compatible"]);

function isAccountFreeAllowed(
  account: ProviderAccount,
  openRouterMeta?: Map<string, Pick<OpenRouterModelMetadata, "capabilities" | "contextLength" | "pricingLabel" | "free" | "available" | "outputModalities">>,
): boolean {
  const keyId = keyIdForAccount(account);
  if (isModelMarkedUnavailable(account.provider, account.model) || isModelMarkedNonFree(account.provider, account.model, keyId)) {
    return false;
  }
  if (account.provider === "ollama") return true;
  if (account.provider === "openrouter") {
    const model = openRouterMeta?.get(account.model);
    return Boolean(model?.available && model?.free);
  }
  if (PAID_BY_DEFAULT_PROVIDERS.has(account.provider)) {
    return isModelVerifiedExplicitFree(account.provider, account.model);
  }
  return true;
}

export async function providerOptions(
  capability: "chat" | "coding",
  suppliedAccounts?: ProviderAccount[],
  options: { escalateToGemini?: boolean } = {},
) {
  const escalateToGemini = Boolean(options.escalateToGemini);
  const rawAccounts = suppliedAccounts !== undefined ? suppliedAccounts : loadProviderAccounts();
  const accounts = escalateToGemini ? rawAccounts : rawAccounts.filter((account) => account.provider !== "gemini");
  const shouldProbeOllama = accounts.some((account) => account.provider === "ollama")
    || (process.env.OLLAMA_ENABLED !== "false" && process.env.NODE_TEST_CONTEXT === undefined);
  const hasDynamic = accounts.some((account) => !account.model.trim()) || shouldProbeOllama;
  const openRouterAccounts = accounts.filter((account) => account.provider === "openrouter");
  const openRouterHasExplicit = openRouterAccounts.some((account) => Boolean(account.model.trim()));

  const unifiedCatalog = hasDynamic
    ? await getUnifiedModelCatalog(accounts, { forceRefresh: false, probeOllama: shouldProbeOllama, includeGemini: escalateToGemini })
    : null;
  const openRouterCatalog = !unifiedCatalog && openRouterHasExplicit
    ? await getOpenRouterModelCatalog(false, undefined, openRouterAccounts[0]?.apiKey)
    : null;

  const openRouterMeta = new Map<string, Pick<OpenRouterModelMetadata, "capabilities" | "contextLength" | "pricingLabel" | "free" | "available" | "outputModalities">>();
  if (unifiedCatalog) {
    for (const item of unifiedCatalog.models) {
      if (item.provider === "openrouter") openRouterMeta.set(item.modelId, item);
    }
  } else if (openRouterCatalog) {
    for (const item of openRouterCatalog.models) {
      openRouterMeta.set(item.id, item);
    }
  }

  const results: Array<ReturnType<typeof publicProvider>> = [];
  const seenIds = new Set<string>();
  const seenTriples = new Set<string>();
  const seenProviderModels = new Set<string>();
  const pushUnique = (entry: ReturnType<typeof publicProvider>) => {
    const triple = `${entry.provider}:${entry.keyId}:${entry.model}`;
    const providerModel = `${entry.provider}:${entry.model}`;
    if (seenIds.has(entry.id) || seenTriples.has(triple) || seenProviderModels.has(providerModel)) return;
    seenIds.add(entry.id);
    seenTriples.add(triple);
    seenProviderModels.add(providerModel);
    results.push(entry);
  };

  for (const account of accounts) {
    if (!account.model.trim()) continue;
    const shortlist = providerModelShortlist(account.provider);
    if (shortlist && !shortlist.includes(account.model)) continue;
    if (!isAccountFreeAllowed(account, openRouterMeta)) continue;
    if (account.provider === "openrouter") {
      const model = openRouterMeta.get(account.model);
      const eligible = Boolean(model?.available && model?.free && model.capabilities.includes("chat") && (capability === "chat" || model.outputModalities.every((item) => item === "text")));
      if (eligible) pushUnique(publicProvider(account, model));
    } else {
      pushUnique(publicProvider(account));
    }
  }

  if (unifiedCatalog) {
    const dynamicByProvider = new Map<ProviderName, ProviderAccount>();
    for (const account of accounts) {
      if (!account.model.trim() && !dynamicByProvider.has(account.provider)) {
        dynamicByProvider.set(account.provider, account);
      }
    }
    if (shouldProbeOllama && !dynamicByProvider.has("ollama")) {
      dynamicByProvider.set("ollama", {
        id: "ollama-local",
        keyId: "local:ollama",
        label: "Local Ollama",
        source: "local",
        provider: "ollama",
        apiKey: "ollama-local",
        model: "",
        priority: 5,
        enabled: true,
        baseUrl: (process.env.OLLAMA_BASE_URL?.trim() || defaultProviderBaseUrls.ollama!).replace(/\/+$/, ""),
      });
    }
    for (const [provider, rep] of dynamicByProvider.entries()) {
      if (provider === "gemini" && !escalateToGemini) continue;
      if (providerModelShortlist(provider)) continue;
      const matching = sortDynamicModels(
        unifiedCatalog.models.filter((item) => item.provider === provider && isCatalogModelEligible(item, capability, true)),
        capability,
      );
      for (const model of matching.slice(0, MAX_DROPDOWN_MODELS_PER_PROVIDER)) {
        const routeId = provider === "openrouter"
          ? `${openRouterModelAccountPrefix}${model.modelId}`
          : `${discoveredModelAccountPrefix}${provider}:${model.modelId}`;
        pushUnique({
          ...publicProvider(rep, model),
          id: routeId,
          model: model.modelId,
        });
      }
    }
  }

  if (capability === "coding") {
    results.sort((left, right) => {
      const scoreDiff = codingStrengthScore(left.model, left.provider) - codingStrengthScore(right.model, right.provider);
      if (scoreDiff !== 0) return scoreDiff;
      return left.priority - right.priority;
    });
  }

  return results;
}

function uniqueKeysByProvider(accounts: ProviderAccount[], provider: ProviderName): ProviderAccount[] {
  const seen = new Set<string>();
  const keys: ProviderAccount[] = [];
  for (const account of accounts) {
    if (account.provider !== provider || !account.enabled) continue;
    const keyId = keyIdForAccount(account);
    if (seen.has(keyId)) continue;
    seen.add(keyId);
    keys.push(account);
  }
  return keys;
}

export async function routingAccounts(
  capability: "chat" | "coding",
  preferredAccountId?: string,
  suppliedAccounts?: ProviderAccount[],
  tracker?: LimitsTracker,
  options: { escalateToGemini?: boolean } = {},
): Promise<ProviderAccount[]> {
  const accounts = suppliedAccounts !== undefined ? suppliedAccounts : loadProviderAccounts();
  const shouldProbeOllama = accounts.some((account) => account.provider === "ollama")
    || (process.env.OLLAMA_ENABLED !== "false" && process.env.NODE_TEST_CONTEXT === undefined);
  const hasDynamic = accounts.some((account) => !account.model.trim()) || shouldProbeOllama;
  const openRouterAccounts = accounts.filter((account) => account.provider === "openrouter");
  const openRouterHasExplicit = openRouterAccounts.some((account) => Boolean(account.model.trim()));

  const unifiedCatalog = hasDynamic
    ? await getUnifiedModelCatalog(accounts, { forceRefresh: false, probeOllama: shouldProbeOllama })
    : null;

  let openRouterMetadata = new Map<string, OpenRouterModelMetadata>();
  if (unifiedCatalog) {
    for (const item of unifiedCatalog.models) {
      if (item.provider === "openrouter") {
        openRouterMetadata.set(item.modelId, {
          id: item.modelId,
          name: item.name,
          description: item.description,
          capabilities: item.capabilities,
          contextLength: item.contextLength,
          inputModalities: item.inputModalities,
          outputModalities: item.outputModalities,
          supportedParameters: item.supportedParameters,
          provider: item.vendor,
          promptPricePerToken: null,
          completionPricePerToken: null,
          pricingLabel: item.pricingLabel,
          free: item.free,
          available: item.available,
          expirationDate: null,
          source: item.source === "openrouter" ? "openrouter" : "configured",
        });
      }
    }
  } else if (openRouterHasExplicit || preferredAccountId?.startsWith(openRouterModelAccountPrefix)) {
    const catalog = await getOpenRouterModelCatalog(false, undefined, openRouterAccounts[0]?.apiKey);
    openRouterMetadata = new Map(catalog.models.map((model) => [model.id, model]));
  }

  let eligible: ProviderAccount[] = [];
  for (const account of accounts) {
    if (!account.model.trim()) continue;
    const shortlist = providerModelShortlist(account.provider);
    if (shortlist && !shortlist.includes(account.model)) continue;
    if (!isAccountFreeAllowed(account, openRouterMetadata)) continue;
    if (account.provider === "openrouter") {
      const model = openRouterMetadata.get(account.model);
      if (model?.available && model?.free && model.capabilities.includes("chat") && (capability === "chat" || model.outputModalities.every((item) => item === "text"))) {
        const codingShift = capability === "coding" ? codingStrengthScore(account.model, account.provider) : 0;
        const slowShift = isUltraLargeSlowModel(account.model) ? 50 : 0;
        const effectivePriority = account.priority + slowShift + codingShift;
        eligible.push(effectivePriority === account.priority ? account : { ...account, priority: effectivePriority });
      }
    } else {
      const codingShift = capability === "coding" ? codingStrengthScore(account.model, account.provider) : 0;
      const slowShift = !shortlist && isUltraLargeSlowModel(account.model) ? 50 : 0;
      const effectivePriority = account.priority + slowShift + codingShift;
      eligible.push(effectivePriority === account.priority ? account : { ...account, priority: effectivePriority });
    }
  }

  if (unifiedCatalog) {
    const dynamicKeysByProvider = new Map<ProviderName, ProviderAccount[]>();
    for (const account of accounts) {
      if (!account.enabled || account.model.trim()) continue;
      const list = dynamicKeysByProvider.get(account.provider) ?? [];
      list.push(account);
      dynamicKeysByProvider.set(account.provider, list);
    }
    if (shouldProbeOllama && !dynamicKeysByProvider.has("ollama")) {
      dynamicKeysByProvider.set("ollama", [{
        id: "ollama-local",
        keyId: "local:ollama",
        label: "Local Ollama",
        source: "local",
        provider: "ollama",
        apiKey: "ollama-local",
        model: "",
        priority: 5,
        enabled: true,
        baseUrl: (process.env.OLLAMA_BASE_URL?.trim() || defaultProviderBaseUrls.ollama!).replace(/\/+$/, ""),
      }]);
    }
    for (const [provider, rawKeys] of dynamicKeysByProvider.entries()) {
      if (providerModelShortlist(provider)) continue;
      const keys = uniqueKeysByProvider(rawKeys, provider);
      const liveModels = sortDynamicModels(
        unifiedCatalog.models.filter((item) => item.provider === provider && isCatalogModelEligible(item, capability, true)),
        capability,
      ).slice(0, MAX_DYNAMIC_MODELS_PER_PROVIDER);
      for (const [modelIndex, model] of liveModels.entries()) {
        for (const [keyIndex, keyAccount] of keys.entries()) {
          const keyId = keyIdForAccount(keyAccount);
          if (isModelMarkedNonFree(provider, model.modelId, keyId)) continue;
          eligible.push({
            ...keyAccount,
            id: modelIndex === 0 && keyIndex === 0 ? keyAccount.id : `${keyAccount.id}:${modelIndex + 1}:${keyIndex + 1}`,
            keyId,
            model: model.modelId,
            priority: keyAccount.priority + modelIndex * 0.1 + keyIndex * 0.01 + (capability === "coding" ? codingStrengthScore(model.modelId, provider) : 0),
          });
        }
      }
    }
  }

  const dedupeRoutes = (routes: ProviderAccount[]): ProviderAccount[] => {
    const ordered = [...routes].sort((left, right) => left.priority - right.priority);
    const seen = new Set<string>();
    const out: ProviderAccount[] = [];
    for (const route of ordered) {
      const key = `${route.provider}:${keyIdForAccount(route)}:${route.model}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(route);
    }
    return out;
  };

  const preferredTargetsGemini = Boolean(
    preferredAccountId
    && (
      preferredAccountId.startsWith(`${discoveredModelAccountPrefix}gemini:`)
      || accounts.some((account) => account.provider === "gemini" && (account.id === preferredAccountId || account.model === preferredAccountId))
    ),
  );
  if (!options.escalateToGemini && !preferredTargetsGemini) {
    eligible = eligible.filter((account) => account.provider !== "gemini");
  }

  if (preferredAccountId?.startsWith(openRouterModelAccountPrefix)) {
    const modelId = preferredAccountId.slice(openRouterModelAccountPrefix.length);
    if (!openRouterAccounts.length) {
      await validatedOpenRouterModel(modelId, capability);
      return dedupeRoutes(eligible);
    }
    let selected = openRouterMetadata.get(modelId);
    if (!selected) {
      const fullOrCatalog = await getOpenRouterModelCatalog(false, undefined, openRouterAccounts[0]?.apiKey);
      selected = fullOrCatalog.models.find((item) => item.id === modelId);
    }
    // Graceful zero-paid fallback: if saved or requested route is non-free, fall back to verified free routes
    if (isModelMarkedNonFree("openrouter", modelId) || (selected && !selected.free)) {
      return dedupeRoutes(eligible);
    }
    if (!selected || !selected.capabilities.includes("chat") || (capability === "coding" && !selected.outputModalities.every((item) => item === "text"))) {
      throw new UnsupportedModelError(`Selected OpenRouter model is not ${capability}-compatible`);
    }
    if (!selected.available || isModelMarkedUnavailable("openrouter", modelId)) throw new UnsupportedModelError("Selected OpenRouter model is no longer available");

    const openRouterKeys = uniqueKeysByProvider(openRouterAccounts, "openrouter");
    const rankedKeys = tracker ? tracker.selectRoutes(openRouterKeys) : openRouterKeys;
    const dynamicRoutes: ProviderAccount[] = (rankedKeys.length ? rankedKeys : openRouterKeys)
      .filter((keyAccount) => !isModelMarkedNonFree("openrouter", modelId, keyIdForAccount(keyAccount)))
      .map((keyAccount, index) => ({
        ...keyAccount,
        id: index === 0 ? preferredAccountId : `${preferredAccountId}#${index + 1}`,
        keyId: keyIdForAccount(keyAccount),
        model: modelId,
        priority: -100 + index,
      }));
    const fallbacks = eligible.filter((account) => account.model !== modelId);
    return dedupeRoutes([...dynamicRoutes, ...fallbacks]);
  }

  if (preferredAccountId?.startsWith(discoveredModelAccountPrefix)) {
    const rest = preferredAccountId.slice(discoveredModelAccountPrefix.length);
    const separator = rest.indexOf(":");
    const rawProvider = separator > 0 ? rest.slice(0, separator) : "";
    const modelId = separator > 0 ? rest.slice(separator + 1) : "";
    if (!isProviderName(rawProvider) || !SAFE_DISCOVERED_MODEL_ID.test(modelId) || modelId.includes("..")) {
      throw new UnsupportedModelError("Invalid discovered model route");
    }
    if (isModelMarkedUnavailable(rawProvider, modelId)) {
      throw new UnsupportedModelError(`Selected ${rawProvider} model is currently unavailable`);
    }
    const shortlist = providerModelShortlist(rawProvider);
    if (shortlist && !shortlist.includes(modelId)) {
      throw new UnsupportedModelError(`Selected ${rawProvider} model is not in the configured ${rawProvider} shortlist`);
    }
    // Graceful zero-paid fallback: skip paid/unverified-free routes and use verified free pool instead
    if (
      isModelMarkedNonFree(rawProvider, modelId)
      || (PAID_BY_DEFAULT_PROVIDERS.has(rawProvider) && !isModelVerifiedExplicitFree(rawProvider, modelId))
    ) {
      return dedupeRoutes(eligible);
    }
    let providerKeys = uniqueKeysByProvider(accounts.filter((account) => account.provider === rawProvider && account.enabled), rawProvider);
    if (!providerKeys.length && rawProvider === "ollama" && process.env.OLLAMA_ENABLED !== "false") {
      providerKeys = [{
        id: "ollama-local",
        keyId: "local:ollama",
        label: "Local Ollama",
        source: "local",
        provider: "ollama",
        apiKey: "ollama-local",
        model: modelId,
        priority: 50,
        enabled: true,
        baseUrl: (process.env.OLLAMA_BASE_URL?.trim() || defaultProviderBaseUrls.ollama!).replace(/\/+$/, ""),
      }];
    }
    if (!providerKeys.length) {
      throw new UnsupportedModelError(`No API key is configured for ${rawProvider}`);
    }
    const rankedKeys = tracker ? tracker.selectRoutes(providerKeys) : providerKeys;
    const dynamicRoutes: ProviderAccount[] = (rankedKeys.length ? rankedKeys : providerKeys).map((keyAccount, index) => ({
      ...keyAccount,
      id: index === 0 ? preferredAccountId : `${preferredAccountId}#${index + 1}`,
      keyId: keyIdForAccount(keyAccount),
      model: modelId,
      priority: -100 + index,
    }));
    const fallbacks = eligible.filter((account) => !(account.provider === rawProvider && account.model === modelId));
    return dedupeRoutes([...dynamicRoutes, ...fallbacks]);
  }

  return dedupeRoutes(eligible);
}
