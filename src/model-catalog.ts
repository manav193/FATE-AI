export type ModelCapability = "chat" | "coding" | "reasoning" | "vision" | "embedding" | "reranking" | "moderation" | "image-generation";

export interface FilterableCatalogModel {
  id: string;
  name: string;
  capabilities: ModelCapability[];
  free: boolean;
  available: boolean;
  contextLength?: number;
  provider?: string;
  local?: boolean;
  loaded?: boolean;
}

export type ModelPreset="fast-free"|"coding"|"deep-reasoning"|"multimodal"|"balanced";

export interface CatalogFilters {
  search: string;
  freeOnly: boolean;
  localOnly?: boolean;
  provider?: string;
  capability: ModelCapability | "all";
  limit?: number;
}

export function modelsForPreset<T extends FilterableCatalogModel>(models:T[],preset:ModelPreset):T[]{
  const eligible=models.filter((model)=>model.available&&model.capabilities.includes("chat"));
  const ranked=(items:T[])=>[...items].sort((left,right)=>(right.contextLength??0)-(left.contextLength??0)||left.id.localeCompare(right.id));
  if(preset==="fast-free")return ranked(eligible.filter((model)=>model.free)).slice(0,3);
  if(preset==="coding")return ranked(eligible.filter((model)=>model.capabilities.includes("coding"))).slice(0,4);
  if(preset==="deep-reasoning")return ranked(eligible.filter((model)=>model.capabilities.includes("reasoning"))).slice(0,4);
  if(preset==="multimodal")return ranked(eligible.filter((model)=>model.capabilities.includes("vision"))).slice(0,4);
  const groups=[eligible.filter((model)=>model.free),eligible.filter((model)=>model.capabilities.includes("coding")),eligible.filter((model)=>model.capabilities.includes("reasoning")),eligible.filter((model)=>model.capabilities.includes("vision")),eligible];
  const selected:T[]=[];for(const group of groups){const item=ranked(group).find((model)=>!selected.some((current)=>current.id===model.id));if(item)selected.push(item);if(selected.length===4)break;}return selected;
}

export function isChatSelectable(model: FilterableCatalogModel) {
  return model.available && model.capabilities.includes("chat");
}

export function uniqueCatalogProviders(models: FilterableCatalogModel[]): string[] {
  return [...new Set(models.map((model) => model.provider).filter((value): value is string => Boolean(value)))].sort();
}

export function filterCatalogModels<T extends FilterableCatalogModel>(models: T[], filters: CatalogFilters): T[] {
  const query = filters.search.trim().toLowerCase();
  const providerFilter = filters.provider && filters.provider !== "all" ? filters.provider.toLowerCase() : "";
  return models.filter((model) => {
    if (query && !`${model.name} ${model.id} ${model.provider ?? ""}`.toLowerCase().includes(query)) return false;
    if (filters.freeOnly && !model.free) return false;
    if (filters.localOnly && !model.local) return false;
    if (providerFilter && (model.provider ?? "").toLowerCase() !== providerFilter) return false;
    return filters.capability === "all" || model.capabilities.includes(filters.capability);
  }).slice(0, filters.limit ?? 150);
}
