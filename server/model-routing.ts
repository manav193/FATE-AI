import { defaultProviderBaseUrls, isProviderName, loadProviderAccounts } from "./config";
import { keyIdForAccount, LimitsTracker } from "./limits-tracker";
import { discoveredModelAccountPrefix, getUnifiedModelCatalog, isModelMarkedUnavailable, type UnifiedCatalogModel } from "./model-catalog";
import { getOpenRouterModelCatalog, openRouterModelAccountPrefix, validatedOpenRouterModel, type OpenRouterModelMetadata } from "./openrouter-models";
import type { ProviderAccount, ProviderName } from "./types";

export class UnsupportedModelError extends Error {}

const SAFE_DISCOVERED_MODEL_ID = /^[A-Za-z0-9@][A-Za-z0-9._:/+-]{0,200}$/;
const MAX_DYNAMIC_MODELS_PER_PROVIDER = 5;

function publicProvider(account: ProviderAccount, metadata?: Pick<OpenRouterModelMetadata, "capabilities" | "contextLength" | "pricingLabel" | "free" | "available">) {
  return {
    id: account.id,
    keyId: keyIdForAccount(account),
    label: account.label ?? account.id,
    provider: account.provider,
    model: account.model,
    priority: account.priority,
    enabled: account.enabled,
    local: account.provider === "ollama",
    capabilities: metadata?.capabilities ?? ["chat", "coding"],
    contextLength: metadata?.contextLength ?? 0,
    pricingLabel: metadata?.pricingLabel ?? (account.provider === "ollama" ? "Unlimited (local)" : "Estimated / Header-tracked"),
    free: metadata?.free ?? account.provider === "ollama",
    available: metadata?.available ?? true,
  };
}

function isCatalogModelEligible(model: UnifiedCatalogModel, capability: "chat" | "coding", requireFreeOpenRouter: boolean): boolean {
  if (!model.available || isModelMarkedUnavailable(model.provider, model.modelId)) return false;
  if (!model.capabilities.includes("chat")) return false;
  if (capability === "coding" && !model.outputModalities.every((item) => item === "text")) return false;
  if (requireFreeOpenRouter && model.provider === "openrouter" && !model.free) return false;
  return true;
}

function sortDynamicModels(models: UnifiedCatalogModel[], capability: "chat" | "coding"): UnifiedCatalogModel[] {
  return [...models].sort((left, right) =>
    Number(Boolean(right.loaded)) - Number(Boolean(left.loaded))
    || (capability === "coding" ? Number(right.capabilities.includes("coding")) - Number(left.capabilities.includes("coding")) : 0)
    || Number(right.free) - Number(left.free)
    || left.name.localeCompare(right.name),
  );
}

export async function providerOptions(capability: "chat" | "coding", suppliedAccounts?: ProviderAccount[]) {
  const accounts = suppliedAccounts !== undefined ? suppliedAccounts : loadProviderAccounts();
  const hasDynamic = accounts.some((account) => !account.model.trim());
  const openRouterAccounts = accounts.filter((account) => account.provider === "openrouter");
  const openRouterHasExplicit = openRouterAccounts.some((account) => Boolean(account.model.trim()));

  const unifiedCatalog = hasDynamic
    ? await getUnifiedModelCatalog(accounts, { forceRefresh: false, probeOllama: accounts.some((account) => account.provider === "ollama") })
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
  const pushUnique = (entry: ReturnType<typeof publicProvider>) => {
    if (seenIds.has(entry.id)) return;
    seenIds.add(entry.id);
    results.push(entry);
  };

  for (const account of accounts) {
    if (!account.model.trim()) continue;
    if (isModelMarkedUnavailable(account.provider, account.model)) continue;
    if (account.provider === "openrouter") {
      const model = openRouterMeta.get(account.model);
      const eligible = Boolean(model?.available && model.capabilities.includes("chat") && (capability === "chat" || model.outputModalities.every((item) => item === "text")));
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
    for (const [provider, rep] of dynamicByProvider.entries()) {
      const matching = sortDynamicModels(
        unifiedCatalog.models.filter((item) => item.provider === provider && isCatalogModelEligible(item, capability, provider === "openrouter")),
        capability,
      );
      for (const model of matching.slice(0, provider === "openrouter" ? 50 : 25)) {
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
  const hasDynamic = accounts.some((account) => !account.model.trim());
  const openRouterAccounts = accounts.filter((account) => account.provider === "openrouter");
  const openRouterHasExplicit = openRouterAccounts.some((account) => Boolean(account.model.trim()));

  const unifiedCatalog = hasDynamic
    ? await getUnifiedModelCatalog(accounts, { forceRefresh: false, probeOllama: accounts.some((account) => account.provider === "ollama") })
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
    if (isModelMarkedUnavailable(account.provider, account.model)) continue;
    if (account.provider === "openrouter") {
      const model = openRouterMetadata.get(account.model);
      if (model?.available && model.capabilities.includes("chat") && (capability === "chat" || model.outputModalities.every((item) => item === "text"))) {
        eligible.push(account);
      }
    } else {
      eligible.push(account);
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
    for (const [provider, rawKeys] of dynamicKeysByProvider.entries()) {
      const keys = uniqueKeysByProvider(rawKeys, provider);
      const liveModels = sortDynamicModels(
        unifiedCatalog.models.filter((item) => item.provider === provider && isCatalogModelEligible(item, capability, provider === "openrouter")),
        capability,
      ).slice(0, MAX_DYNAMIC_MODELS_PER_PROVIDER);
      for (const [modelIndex, model] of liveModels.entries()) {
        for (const [keyIndex, keyAccount] of keys.entries()) {
          eligible.push({
            ...keyAccount,
            id: modelIndex === 0 && keyIndex === 0 ? keyAccount.id : `${keyAccount.id}:${modelIndex + 1}:${keyIndex + 1}`,
            keyId: keyIdForAccount(keyAccount),
            model: model.modelId,
            priority: keyAccount.priority + modelIndex * 0.1 + keyIndex * 0.01,
          });
        }
      }
    }
  }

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
      throw new UnsupportedModelError("No OpenRouter API key is configured");
    }
    const selected = openRouterMetadata.get(modelId);
    if (!selected || !selected.capabilities.includes("chat") || (capability === "coding" && !selected.outputModalities.every((item) => item === "text"))) {
      throw new UnsupportedModelError(`Selected OpenRouter model is not ${capability}-compatible`);
    }
    if (!selected.available || isModelMarkedUnavailable("openrouter", modelId)) throw new UnsupportedModelError("Selected OpenRouter model is no longer available");

    const openRouterKeys = uniqueKeysByProvider(openRouterAccounts, "openrouter");
    const rankedKeys = tracker ? tracker.selectRoutes(openRouterKeys) : openRouterKeys;
    const dynamicRoutes: ProviderAccount[] = (rankedKeys.length ? rankedKeys : openRouterKeys).map((keyAccount, index) => ({
      ...keyAccount,
      id: index === 0 ? preferredAccountId : `${preferredAccountId}#${index + 1}`,
      keyId: keyIdForAccount(keyAccount),
      model: modelId,
      priority: -100 + index,
    }));
    const fallbacks = eligible.filter((account) => account.model !== modelId);
    return [...dynamicRoutes, ...fallbacks];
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
    return [...dynamicRoutes, ...fallbacks];
  }

  return eligible;
}
