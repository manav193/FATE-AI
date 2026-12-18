import assert from "node:assert/strict";
import test from "node:test";
import { evictUnavailableModel, getUnifiedModelCatalog, isModelMarkedUnavailable, resetUnifiedModelCatalogCacheForTests } from "./model-catalog";
import { routingAccounts } from "./model-routing";
import { resetOpenRouterModelCacheForTests } from "./openrouter-models";
import type { ProviderAccount } from "./types";

test("merges OpenRouter, Gemini, OpenAI-compatible, and local Ollama models with loaded status", async () => {
  const originalFetch = globalThis.fetch;
  resetOpenRouterModelCacheForTests();
  resetUnifiedModelCatalogCacheForTests();

  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url.includes("openrouter.ai/api/v1/models")) {
      return new Response(JSON.stringify({
        data: url.includes("category=programming")
          ? []
          : [{ id: "google/gemma-4-26b-a4b-it:free", name: "Gemma 4 Free", architecture: { input_modalities: ["text"], output_modalities: ["text"] }, pricing: { prompt: "0", completion: "0" } }],
      }), { status: 200 });
    }
    if (url.includes("generativelanguage.googleapis.com/v1beta/models")) {
      assert.equal(new Headers(init?.headers).get("x-goog-api-key"), "test-gemini-key");
      return new Response(JSON.stringify({
        models: [
          { name: "models/gemini-2.5-flash", displayName: "Gemini 2.5 Flash", inputTokenLimit: 1000000, supportedGenerationMethods: ["generateContent"] },
          { name: "models/embedding-001", displayName: "Embedding", supportedGenerationMethods: ["embedContent"] },
        ],
      }), { status: 200 });
    }
    if (url.includes("api.groq.com/openai/v1/models")) {
      return new Response(JSON.stringify({
        data: [{ id: "llama-3.3-70b-versatile", owned_by: "Meta", context_window: 131072 }],
      }), { status: 200 });
    }
    if (url.includes("api.cloudflare.com/client/v4/accounts/acct1/ai/models/search")) {
      return new Response(JSON.stringify({
        success: true,
        result: [{ name: "@cf/meta/llama-3.3-70b-instruct-fp8-fast", task: { name: "Text Generation" } }],
      }), { status: 200 });
    }
    if (url.includes("integrate.api.nvidia.com/v1/models")) {
      return new Response(JSON.stringify({ data: [{ id: "meta/llama-3.1-70b-instruct" }] }), { status: 200 });
    }
    if (url.includes("api.sambanova.ai/v1/models")) {
      return new Response(JSON.stringify({ data: [{ id: "Meta-Llama-3.3-70B-Instruct" }] }), { status: 200 });
    }
    if (url.includes("localhost:11434/api/tags")) {
      return new Response(JSON.stringify({
        models: [
          { name: "qwen2.5-coder:7b", details: { family: "qwen2", parameter_size: "7B", quantization_level: "Q4_K_M" } },
          { name: "llama3.2:latest", details: { family: "llama", parameter_size: "3B" } },
        ],
      }), { status: 200 });
    }
    if (url.includes("localhost:11434/api/ps")) {
      return new Response(JSON.stringify({
        models: [{ name: "qwen2.5-coder:7b" }],
      }), { status: 200 });
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  try {
    const accounts: ProviderAccount[] = [
      { id: "or-1", provider: "openrouter", apiKey: "test-or-key", model: "google/gemma-4-26b-a4b-it:free", priority: 10, enabled: true },
      { id: "gem-1", provider: "gemini", apiKey: "test-gemini-key", model: "gemini-2.5-flash", priority: 20, enabled: true },
      { id: "groq-1", provider: "groq", apiKey: "test-groq-key", model: "llama-3.1-8b-instant", priority: 30, enabled: true },
      { id: "cf-1", provider: "cloudflare", apiKey: "test-cf-token", model: "@cf/meta/llama-3.3-70b-instruct-fp8-fast", priority: 32, enabled: true, baseUrl: "https://api.cloudflare.com/client/v4/accounts/acct1/ai" },
      { id: "nv-1", provider: "nvidia", apiKey: "test-nv-key", model: "meta/llama-3.1-70b-instruct", priority: 34, enabled: true },
      { id: "sb-1", provider: "sambanova", apiKey: "test-sb-key", model: "Meta-Llama-3.3-70B-Instruct", priority: 36, enabled: true },
      { id: "ollama-local", provider: "ollama", apiKey: "ollama-local", model: "llama3.2:latest", priority: 40, enabled: true, baseUrl: "http://localhost:11434" },
    ];

    const catalog = await getUnifiedModelCatalog(accounts, { forceRefresh: true });
    assert.equal(catalog.models.some((m) => m.provider === "openrouter" && m.free), true);
    assert.equal(catalog.models.some((m) => m.provider === "gemini" && m.modelId === "gemini-2.5-flash"), true);
    assert.equal(catalog.models.some((m) => m.provider === "gemini" && m.modelId === "embedding-001"), false);
    assert.equal(catalog.models.some((m) => m.provider === "groq" && m.modelId === "llama-3.3-70b-versatile"), true);
    assert.equal(catalog.models.some((m) => m.provider === "cloudflare" && m.modelId === "@cf/meta/llama-3.3-70b-instruct-fp8-fast"), true);
    assert.equal(catalog.models.some((m) => m.provider === "nvidia" && m.modelId === "meta/llama-3.1-70b-instruct"), true);
    assert.equal(catalog.models.some((m) => m.provider === "sambanova" && m.modelId === "Meta-Llama-3.3-70B-Instruct"), true);

    const qwen = catalog.models.find((m) => m.provider === "ollama" && m.modelId === "qwen2.5-coder:7b");
    const llama = catalog.models.find((m) => m.provider === "ollama" && m.modelId === "llama3.2:latest");
    assert.equal(qwen?.loaded, true);
    assert.equal(qwen?.local, true);
    assert.equal(qwen?.pricingLabel, "Unlimited (local)");
    assert.equal(llama?.loaded, false);

    // Discovered Gemini model routes cleanly across configured keys with fallback
    const routes = await routingAccounts("chat", "discover:gemini:gemini-2.5-pro", accounts);
    assert.equal(routes[0].provider, "gemini");
    assert.equal(routes[0].model, "gemini-2.5-pro");
    assert.ok(routes.length > 1);
  } finally {
    globalThis.fetch = originalFetch;
    resetOpenRouterModelCacheForTests();
    resetUnifiedModelCatalogCacheForTests();
  }
});

test("gracefully skips offline local Ollama during unified discovery without crashing", async () => {
  const originalFetch = globalThis.fetch;
  resetUnifiedModelCatalogCacheForTests();

  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.includes("localhost:11434")) {
      throw new TypeError("connect ECONNREFUSED 127.0.0.1:11434");
    }
    if (url.includes("api.groq.com/openai/v1/models")) {
      return new Response(JSON.stringify({ data: [{ id: "llama-3.1-8b-instant" }] }), { status: 200 });
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  try {
    const accounts: ProviderAccount[] = [
      { id: "groq-1", provider: "groq", apiKey: "test-groq-key", model: "llama-3.1-8b-instant", priority: 10, enabled: true },
      { id: "ollama-local", provider: "ollama", apiKey: "ollama-local", model: "llama3.2", priority: 20, enabled: true, baseUrl: "http://localhost:11434" },
    ];
    const catalog = await getUnifiedModelCatalog(accounts, { forceRefresh: true, probeOllama: true });
    assert.equal(catalog.models.some((m) => m.provider === "groq"), true);
    assert.equal(catalog.providers.find((p) => p.provider === "ollama")?.status, "offline");
  } finally {
    globalThis.fetch = originalFetch;
    resetUnifiedModelCatalogCacheForTests();
  }
});

test("enforces live-only catalogs with zero hardcoded fallbacks, stale retention, and 404 eviction", async () => {
  const originalFetch = globalThis.fetch;
  resetUnifiedModelCatalogCacheForTests();

  const accounts: ProviderAccount[] = [
    { id: "groq-1", provider: "groq", apiKey: "gsk-test-catalog-key", model: "", priority: 10, enabled: true },
  ];

  let mode: "fail" | "live" = "fail";
  let modelFetchCount = 0;
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.includes("api.groq.com/openai/v1/models")) {
      modelFetchCount += 1;
      if (mode === "fail") {
        return new Response("upstream error", { status: 500 });
      }
      return new Response(JSON.stringify({
        data: [
          { id: "llama-3.3-70b-versatile", owned_by: "Meta" },
          { id: "whisper-large-v3", owned_by: "OpenAI" },
          { id: "text-embedding-3-small", owned_by: "OpenAI" },
        ],
      }), { status: 200 });
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  try {
    // 1. Failing cold discovery yields zero hardcoded models
    const coldFail = await getUnifiedModelCatalog(accounts, { forceRefresh: true, probeOllama: false });
    assert.equal(coldFail.models.length, 0);
    assert.equal(coldFail.stale, true);
    assert.equal(coldFail.providers[0]?.source, "live");
    assert.equal(coldFail.providers[0]?.lastRefreshedAt, null);

    // 2. Live discovery populates chat models only and records live metadata
    mode = "live";
    const live = await getUnifiedModelCatalog(accounts, { forceRefresh: true, probeOllama: false });
    assert.deepEqual(live.models.map((m) => m.modelId), ["llama-3.3-70b-versatile"]);
    assert.equal(live.stale, false);
    assert.equal(live.providers[0]?.source, "live");
    assert.ok(live.providers[0]?.lastRefreshedAt);

    // 3. Subsequent transient failure retains last known-good snapshot as stale
    mode = "fail";
    const stale = await getUnifiedModelCatalog(accounts, { forceRefresh: true, probeOllama: false });
    assert.deepEqual(stale.models.map((m) => m.modelId), ["llama-3.3-70b-versatile"]);
    assert.equal(stale.stale, true);
    assert.equal(stale.providers[0]?.lastRefreshedAt, live.providers[0]?.lastRefreshedAt);

    // 4. 404 eviction marks model unavailable immediately and throttles repeat refreshes
    const firstEvict = evictUnavailableModel("groq", "llama-3.3-70b-versatile", accounts);
    assert.equal(firstEvict.evicted, true);
    assert.equal(firstEvict.refreshTriggered, true);
    assert.equal(isModelMarkedUnavailable("groq", "llama-3.3-70b-versatile"), true);

    const secondEvict = evictUnavailableModel("groq", "llama-3.3-70b-versatile", accounts);
    assert.equal(secondEvict.refreshTriggered, false);

    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(modelFetchCount, 4);
  } finally {
    globalThis.fetch = originalFetch;
    resetUnifiedModelCatalogCacheForTests();
  }
});
