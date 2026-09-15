import assert from "node:assert/strict";
import test from "node:test";
import { filterCatalogModels, isChatSelectable, modelsForPreset, type FilterableCatalogModel } from "./model-catalog.js";

const models: FilterableCatalogModel[] = [
  { id: "vendor/chat-pro", name: "Chat Pro", capabilities: ["chat", "reasoning"], free: false, available: true, contextLength: 128_000 },
  { id: "vendor/code-free", name: "Code Free", capabilities: ["chat", "coding"], free: true, available: true, contextLength: 64_000 },
  { id: "vendor/vision", name: "Vision", capabilities: ["chat", "vision"], free: false, available: true, contextLength: 32_000 },
  { id: "vendor/embed", name: "Embedding", capabilities: ["embedding"], free: true, available: true },
  { id: "vendor/removed", name: "Removed Chat", capabilities: ["chat"], free: true, available: false },
];

test("catalog filters combine search, free pricing, and capability", () => {
  assert.deepEqual(filterCatalogModels(models, { search: "code", freeOnly: true, capability: "coding" }).map((model) => model.id), ["vendor/code-free"]);
  assert.deepEqual(filterCatalogModels(models, { search: "", freeOnly: false, capability: "embedding" }).map((model) => model.id), ["vendor/embed"]);
});

test("normal chat selection rejects specialized and unavailable models", () => {
  assert.equal(isChatSelectable(models[0]), true);
  assert.equal(isChatSelectable(models.find((model)=>model.id==="vendor/embed")!), false);
  assert.equal(isChatSelectable(models.find((model)=>model.id==="vendor/removed")!), false);
});

test("recommended presets select only available chat routes without duplicating models", () => {
  assert.deepEqual(modelsForPreset(models,"fast-free").map((model)=>model.id),["vendor/code-free"]);
  assert.deepEqual(modelsForPreset(models,"coding").map((model)=>model.id),["vendor/code-free"]);
  assert.deepEqual(modelsForPreset(models,"multimodal").map((model)=>model.id),["vendor/vision"]);
  const balanced=modelsForPreset(models,"balanced");
  assert.equal(balanced.every(isChatSelectable),true);
  assert.equal(new Set(balanced.map((model)=>model.id)).size,balanced.length);
  assert.equal(balanced.some((model)=>model.capabilities.includes("embedding")),false);
});
