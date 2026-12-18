import assert from "node:assert/strict";
import test from "node:test";
import { filterCatalogModels, isChatSelectable, modelsForPreset, uniqueCatalogProviders, type FilterableCatalogModel } from "./model-catalog.js";

const models: FilterableCatalogModel[] = [
  { id: "vendor/chat-pro", name: "Chat Pro", provider: "openrouter", local: false, capabilities: ["chat", "reasoning"], free: false, available: true, contextLength: 128_000 },
  { id: "vendor/code-free", name: "Code Free", provider: "openrouter", local: false, capabilities: ["chat", "coding"], free: true, available: true, contextLength: 64_000 },
  { id: "gemini:gemini-2.5-flash", name: "Gemini 2.5 Flash", provider: "gemini", local: false, capabilities: ["chat", "vision", "reasoning"], free: false, available: true, contextLength: 1_000_000 },
  { id: "ollama:llama3.2", name: "llama3.2", provider: "ollama", local: true, loaded: true, capabilities: ["chat", "coding"], free: true, available: true, contextLength: 8_192 },
  { id: "vendor/embed", name: "Embedding", provider: "openai", local: false, capabilities: ["embedding"], free: true, available: true },
  { id: "vendor/removed", name: "Removed Chat", provider: "openrouter", local: false, capabilities: ["chat"], free: true, available: false },
];

test("catalog filters combine search, free pricing, local, provider, and capability", () => {
  assert.deepEqual(filterCatalogModels(models, { search: "code", freeOnly: true, capability: "coding" }).map((model) => model.id), ["vendor/code-free"]);
  assert.deepEqual(filterCatalogModels(models, { search: "", freeOnly: false, capability: "embedding" }).map((model) => model.id), ["vendor/embed"]);
  assert.deepEqual(filterCatalogModels(models, { search: "", freeOnly: false, localOnly: true, capability: "all" }).map((model) => model.id), ["ollama:llama3.2"]);
  assert.deepEqual(filterCatalogModels(models, { search: "", freeOnly: false, provider: "gemini", capability: "all" }).map((model) => model.id), ["gemini:gemini-2.5-flash"]);
  assert.deepEqual(uniqueCatalogProviders(models), ["gemini", "ollama", "openai", "openrouter"]);
});

test("normal chat selection rejects specialized and unavailable models", () => {
  assert.equal(isChatSelectable(models[0]), true);
  assert.equal(isChatSelectable(models.find((model)=>model.id==="vendor/embed")!), false);
  assert.equal(isChatSelectable(models.find((model)=>model.id==="vendor/removed")!), false);
});

test("recommended presets select only available chat routes without duplicating models", () => {
  assert.deepEqual(modelsForPreset(models,"fast-free").map((model)=>model.id),["vendor/code-free","ollama:llama3.2"]);
  assert.deepEqual(modelsForPreset(models,"coding").map((model)=>model.id),["vendor/code-free","ollama:llama3.2"]);
  assert.deepEqual(modelsForPreset(models,"multimodal").map((model)=>model.id),["gemini:gemini-2.5-flash"]);
  const balanced=modelsForPreset(models,"balanced");
  assert.equal(balanced.every(isChatSelectable),true);
  assert.equal(new Set(balanced.map((model)=>model.id)).size,balanced.length);
  assert.equal(balanced.some((model)=>model.capabilities.includes("embedding")),false);
});
