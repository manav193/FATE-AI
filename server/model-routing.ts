import { loadProviderAccounts } from "./config";
import { getOpenRouterModelCatalog, openRouterModelAccountPrefix, type OpenRouterModelMetadata } from "./openrouter-models";
import type { ProviderAccount } from "./types";

export class UnsupportedModelError extends Error {}

function publicProvider(account: ProviderAccount, metadata?: OpenRouterModelMetadata) {
  return {
    id: account.id,
    provider: account.provider,
    model: account.model,
    priority: account.priority,
    enabled: account.enabled,
    capabilities: metadata?.capabilities ?? ["chat", "coding"],
    contextLength: metadata?.contextLength ?? 0,
    pricingLabel: metadata?.pricingLabel ?? "Provider pricing",
    free: metadata?.free ?? false,
    available: metadata?.available ?? true,
  };
}

export async function providerOptions(capability: "chat" | "coding", suppliedAccounts?:ProviderAccount[]) {
  const accounts = suppliedAccounts !== undefined ? suppliedAccounts : loadProviderAccounts();
  const fixed = accounts.filter((account) => account.provider !== "openrouter").map((account) => publicProvider(account));
  const openRouterAccounts=accounts.filter((account)=>account.provider==="openrouter");
  if (!openRouterAccounts.length) return fixed;
  const catalog = await getOpenRouterModelCatalog(false,undefined,openRouterAccounts[0]?.apiKey);
  const metadata=new Map(catalog.models.map((model)=>[model.id,model]));
  const eligible=(model:OpenRouterModelMetadata|undefined)=>Boolean(model?.available&&model.capabilities.includes("chat")&&(capability==="chat"||model.outputModalities.every((item)=>item==="text")));
  return [...fixed,...openRouterAccounts.flatMap((account)=>{const model=metadata.get(account.model);return eligible(model)?[publicProvider(account,model)]:[];})];
}

export async function routingAccounts(capability: "chat" | "coding", preferredAccountId?: string,suppliedAccounts?:ProviderAccount[]): Promise<ProviderAccount[]> {
  const accounts = suppliedAccounts !== undefined ? suppliedAccounts : loadProviderAccounts();
  const openRouterAccounts = accounts.filter((account) => account.provider === "openrouter");
  if (!openRouterAccounts.length) return accounts;
  const catalog = await getOpenRouterModelCatalog(false,undefined,openRouterAccounts[0]?.apiKey);
  const metadata = new Map(catalog.models.map((model) => [model.id, model]));
  const eligible = accounts.filter((account) => {if(account.provider!=="openrouter")return true;const model=metadata.get(account.model);return Boolean(model?.available&&model.capabilities.includes("chat")&&(capability==="chat"||model.outputModalities.every((item)=>item==="text")));});
  if (!preferredAccountId?.startsWith(openRouterModelAccountPrefix)) return eligible;
  const modelId = preferredAccountId.slice(openRouterModelAccountPrefix.length);
  const selected = metadata.get(modelId);
  if (!selected || !selected.capabilities.includes("chat") || (capability==="coding"&&!selected.outputModalities.every((item)=>item==="text"))) throw new UnsupportedModelError(`Selected OpenRouter model is not ${capability}-compatible`);
  if (!selected.available) throw new UnsupportedModelError("Selected OpenRouter model is no longer available");
  const dynamic: ProviderAccount = { ...openRouterAccounts[0], id: preferredAccountId, model: modelId, priority: -1 };
  return [dynamic, ...eligible.filter((account) => account.model !== modelId)];
}
