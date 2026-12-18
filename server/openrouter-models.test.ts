import assert from "node:assert/strict";
import test from "node:test";
import { providerOptions, routingAccounts } from "./model-routing";
import { classifyOpenRouterModel, expireOpenRouterModelCacheForTests, getOpenRouterModelCatalog, openRouterModelAccountPrefix, resetOpenRouterModelCacheForTests, validatedOpenRouterModel } from "./openrouter-models";

const environmentNames = ["FATE_PROVIDER_ACCOUNTS_JSON", "OPENROUTER_API_KEY", "OPENROUTER_MODEL", "OPENROUTER_MODELS", "OPENAI_API_KEY", "GROQ_API_KEY", "GEMINI_API_KEY", "ANTHROPIC_API_KEY"] as const;

async function isolatedEnvironment(run: () => Promise<void>) {
  const previous = Object.fromEntries(environmentNames.map((name) => [name, process.env[name]]));
  const originalFetch = globalThis.fetch;
  for (const name of environmentNames) delete process.env[name];
  resetOpenRouterModelCacheForTests();
  try { await run(); }
  finally {
    globalThis.fetch = originalFetch;
    for (const name of environmentNames) previous[name] === undefined ? delete process.env[name] : process.env[name] = previous[name];
    resetOpenRouterModelCacheForTests();
  }
}

test("OpenRouter models are classified conservatively by official modalities and metadata", () => {
  const multimodal = { id: "vendor/coder-reason", name: "Coder Reason", description: "Software engineering model", architecture: { input_modalities: ["text", "image"], output_modalities: ["text"], modality: "text+image->text" }, supported_parameters: ["reasoning"] };
  assert.deepEqual(new Set(classifyOpenRouterModel(multimodal, new Set(["vendor/coder-reason"]))), new Set(["chat", "vision", "reasoning", "coding"]));
  assert.deepEqual(classifyOpenRouterModel({ id: "vendor/embed", architecture: { input_modalities: ["text"], output_modalities: ["embeddings"] } }), ["embedding"]);
  assert.deepEqual(classifyOpenRouterModel({ id: "vendor/rerank", architecture: { input_modalities: ["text"], output_modalities: ["rerank"] } }), ["reranking"]);
  assert.deepEqual(classifyOpenRouterModel({ id: "vendor/model-guard", architecture: { input_modalities: ["text"], output_modalities: ["text"] } }), ["moderation"]);
  assert.deepEqual(classifyOpenRouterModel({ id: "vendor/image", architecture: { input_modalities: ["text"], output_modalities: ["image"] } }), ["image-generation"]);
  assert.deepEqual(classifyOpenRouterModel({ id: "vendor/speech", architecture: { input_modalities: ["text"], output_modalities: ["audio"] } }), []);
  assert.equal(classifyOpenRouterModel({ id: "vendor/mixed", architecture: { input_modalities: ["text"], output_modalities: ["text", "image"] } }).includes("chat"), false);
});

test("model discovery caches metadata and keeps removed configured models as unavailable fallbacks", async () => isolatedEnvironment(async () => {
  process.env.OPENROUTER_API_KEY = "test-openrouter-key";
  process.env.OPENROUTER_MODELS = "manual/old-coder:free";
  let calls = 0;
  globalThis.fetch = async (input) => {
    calls += 1;
    const programming = String(input).includes("category=programming");
    return new Response(JSON.stringify({ data: programming ? [{ id: "vendor/live-coder" }] : [{ id: "vendor/live-coder", name: "Live Coder", context_length: 131072, architecture: { input_modalities: ["text"], output_modalities: ["text"], modality: "text->text" }, pricing: { prompt: "0.000001", completion: "0.000002" }, supported_parameters: ["tools"], expiration_date: null }] }), { status: 200, headers: { "content-type": "application/json" } });
  };
  const first = await getOpenRouterModelCatalog();
  const second = await getOpenRouterModelCatalog();
  assert.equal(calls, 2);
  assert.equal(second.fetchedAt, first.fetchedAt);
  assert.equal(first.models.find((model) => model.id === "vendor/live-coder")?.capabilities.includes("coding"), true);
  assert.equal(first.models.find((model) => model.id === "manual/old-coder:free")?.available, false);
  assert.match(first.models.find((model) => model.id === "vendor/live-coder")?.pricingLabel ?? "", /per 1M/);
}));

test("rate-limited discovery falls back to manual models without exposing credentials", async () => isolatedEnvironment(async () => {
  process.env.OPENROUTER_API_KEY = "test-openrouter-secret-key";
  process.env.OPENROUTER_MODELS = "manual/code-model:free,manual/embed-model";
  let calls = 0;
  let serverAuthorization = "";
  globalThis.fetch = async (_input, init) => {
    calls += 1;
    serverAuthorization = new Headers(init?.headers).get("authorization") ?? "";
    return new Response("rate limited", { status: 429 });
  };
  const catalog = await getOpenRouterModelCatalog();
  assert.equal(catalog.source, "configured");
  assert.equal(catalog.stale, true);
  assert.match(catalog.error ?? "", /rate limited/);
  const chatProviders = await providerOptions("chat");
  assert.equal(chatProviders.some((provider) => provider.model === "manual/embed-model"), false);
  assert.equal(chatProviders.some((provider) => provider.model === "manual/code-model:free"), true);
  assert.equal(JSON.stringify(chatProviders).includes("test-openrouter-secret-key"), false);
  assert.equal(calls, 2);
  assert.equal(serverAuthorization, "Bearer test-openrouter-secret-key");
}));

test("a failed refresh reuses the last successful catalog and redacts arbitrary upstream errors", async () => isolatedEnvironment(async () => {
  const secret = "sk-never-return-this-value";
  let fail = false;
  globalThis.fetch = async (input) => {
    if (fail) throw new Error(`network failure with ${secret}`);
    return new Response(JSON.stringify({ data: String(input).includes("category=programming") ? [] : [{ id: "vendor/cached-chat", architecture: { input_modalities: ["text"], output_modalities: ["text"] } }] }), { status: 200 });
  };
  const fresh = await getOpenRouterModelCatalog();
  fail = true;
  expireOpenRouterModelCacheForTests();
  const stale = await getOpenRouterModelCatalog();
  assert.equal(stale.stale, true);
  assert.equal(stale.source, "openrouter");
  assert.equal(stale.models[0]?.id, fresh.models[0]?.id);
  assert.equal(JSON.stringify(stale).includes(secret), false);
  assert.equal(stale.error, "OpenRouter model discovery failed");
}));

test("server registry rejects unknown and specialized browser model IDs", async () => isolatedEnvironment(async () => {
  globalThis.fetch = async (input) => new Response(JSON.stringify({ data: String(input).includes("category=programming") ? [] : [
    { id: "vendor/live-chat", architecture: { input_modalities: ["text"], output_modalities: ["text"] } },
    { id: "vendor/embed", architecture: { input_modalities: ["text"], output_modalities: ["embeddings"] } },
  ] }), { status: 200 });
  assert.equal((await validatedOpenRouterModel("vendor/live-chat")).id, "vendor/live-chat");
  await assert.rejects(validatedOpenRouterModel("vendor/embed"), /not chat-compatible/);
  await assert.rejects(validatedOpenRouterModel("vendor/not-in-registry"), /not present/);
  await assert.rejects(validatedOpenRouterModel("..\\.env"), /Invalid OpenRouter model ID/);
}));

test("a selected discovered model is routed first while available configured fallback remains", async () => isolatedEnvironment(async () => {
  process.env.OPENROUTER_API_KEY = "test-openrouter-key";
  process.env.OPENROUTER_MODELS = "manual/fallback-chat:free,manual/removed-chat:free";
  globalThis.fetch = async (input) => new Response(JSON.stringify({ data: String(input).includes("category=programming") ? [] : [
    { id: "vendor/live-chat:free", name: "Live Chat", context_length: 32000, architecture: { input_modalities: ["text"], output_modalities: ["text"] }, pricing: { prompt: "0", completion: "0" }, supported_parameters: [] },
    { id: "manual/fallback-chat:free", architecture: { input_modalities: ["text"], output_modalities: ["text"] }, pricing: { prompt: "0", completion: "0" } },
  ] }), { status: 200 });
  const selectedId = openRouterModelAccountPrefix + "vendor/live-chat:free";
  const accounts = await routingAccounts("chat", selectedId);
  assert.equal(accounts[0].id, selectedId);
  assert.equal(accounts[0].model, "vendor/live-chat:free");
  assert.equal(accounts.some((account) => account.model === "manual/fallback-chat:free"), true);
  assert.equal(accounts.some((account) => account.model === "manual/removed-chat:free"), false);
}));

test("returns zero hardcoded models when discovery fails without manual env overrides", async () => isolatedEnvironment(async () => {
  process.env.OPENROUTER_API_KEY = "test-openrouter-key";
  globalThis.fetch = async () => new Response("unavailable", { status: 503 });

  const catalog = await getOpenRouterModelCatalog(true);
  assert.equal(catalog.models.length, 0);
  assert.equal(catalog.stale, true);

  const routes = await routingAccounts("chat", undefined, [
    { id: "openrouter-1", provider: "openrouter", apiKey: "test-openrouter-key", model: "", priority: 20, enabled: true },
  ]);
  assert.equal(routes.length, 0);
}));

test("strictly verifies zero prompt, completion, request, and image pricing even for :free suffixes", async () => isolatedEnvironment(async () => {
  process.env.OPENROUTER_API_KEY = "test-openrouter-key";
  globalThis.fetch = async (input) => new Response(JSON.stringify({
    data: String(input).includes("category=programming")
      ? []
      : [
          { id: "vendor/true-free:free", architecture: { input_modalities: ["text"], output_modalities: ["text"] }, pricing: { prompt: "0", completion: "0", request: "0", image: "0" } },
          { id: "vendor/hidden-req-fee:free", architecture: { input_modalities: ["text"], output_modalities: ["text"] }, pricing: { prompt: "0", completion: "0", request: "0.001" } },
          { id: "vendor/hidden-img-fee:free", architecture: { input_modalities: ["text"], output_modalities: ["text"] }, pricing: { prompt: "0", completion: "0", image: "0.01" } },
          { id: "vendor/missing-pricing:free", architecture: { input_modalities: ["text"], output_modalities: ["text"] } },
        ],
  }), { status: 200 });

  const catalog = await getOpenRouterModelCatalog(true);
  assert.equal(catalog.models.find((m) => m.id === "vendor/true-free:free")?.free, true);
  assert.equal(catalog.models.find((m) => m.id === "vendor/hidden-req-fee:free")?.free, false);
  assert.equal(catalog.models.find((m) => m.id === "vendor/hidden-img-fee:free")?.free, false);
  assert.equal(catalog.models.find((m) => m.id === "vendor/missing-pricing:free")?.free, false);

  const routes = await routingAccounts("chat", undefined, [
    { id: "openrouter-1", provider: "openrouter", apiKey: "test-openrouter-key", model: "", priority: 20, enabled: true },
  ]);
  assert.deepEqual(routes.map((r) => r.model), ["vendor/true-free:free"]);
}));
