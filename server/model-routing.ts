import { defaultProviderBaseUrls, isProviderName, loadProviderAccounts } from "./config";
import { keyIdForAccount, LimitsTracker } from "./limits-tracker";
import { discoveredModelAccountPrefix } from "./model-catalog";
import { getOpenRouterModelCatalog, openRouterModelAccountPrefix, validatedOpenRouterModel, type OpenRouterModelMetadata } from "./openrouter-models";
import type { ProviderAccount, ProviderName } from "./types";

export class UnsupportedModelError extends Error {}

const SAFE_DISCOVERED_MODEL_ID = /^[A-Za-z0-9@][A-Za-z0-9._:/+-]{0,200}$/;

function publicProvider(account: ProviderAccount, metadata?: OpenRouterModelMetadata) {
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

export async function providerOptions(capability: "chat" | "coding", suppliedAccounts?: ProviderAccount[]) {
  const accounts = suppliedAccounts !== undefined ? suppliedAccounts : loadProviderAccounts();
  const fixed = accounts.filter((account) => account.provider !== "openrouter").map((account) => publicProvider(account));
  const openRouterAccounts = accounts.filter((account) => account.provider === "openrouter");
  if (!openRouterAccounts.length) return fixed;
  const catalog = await getOpenRouterModelCatalog(false, undefined, openRouterAccounts[0]?.apiKey);
  const metadata = new Map(catalog.models.map((model) => [model.id, model]));
  const eligible = (model: OpenRouterModelMetadata | undefined) => Boolean(model?.available && model.capabilities.includes("chat") && (capability === "chat" || model.outputModalities.every((item) => item === "text")));
  return [...fixed, ...openRouterAccounts.flatMap((account) => { const model = metadata.get(account.model); return eligible(model) ? [publicProvider(account, model)] : []; })];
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
  const openRouterAccounts = accounts.filter((account) => account.provider === "openrouter");

  let eligible = accounts;
  let openRouterMetadata = new Map<string, OpenRouterModelMetadata>();
  if (openRouterAccounts.length) {
    const catalog = await getOpenRouterModelCatalog(false, undefined, openRouterAccounts[0]?.apiKey);
    openRouterMetadata = new Map(catalog.models.map((model) => [model.id, model]));
    eligible = accounts.filter((account) => {
      if (account.provider !== "openrouter") return true;
      const model = openRouterMetadata.get(account.model);
      return Boolean(model?.available && model.capabilities.includes("chat") && (capability === "chat" || model.outputModalities.every((item) => item === "text")));
    });
  }

  const preferredTargetsGemini = Boolean(
    preferredAccountId
    && (
      preferredAccountId.startsWith(`${discoveredModelAccountPrefix}gemini:`)
      || eligible.some((account) => account.provider === "gemini" && (account.id === preferredAccountId || account.model === preferredAccountId))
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
    if (!selected.available) throw new UnsupportedModelError("Selected OpenRouter model is no longer available");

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
    let providerKeys = uniqueKeysByProvider(eligible, rawProvider);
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
