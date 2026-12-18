import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadExternalProvidersEnv, loadProviderAccounts, resetExternalProvidersEnvCacheForTests } from "./config";
import { evictUnavailableModel, getUnifiedModelCatalog, markModelNonFree, resetUnifiedModelCatalogCacheForTests } from "./model-catalog";
import { providerOptions, routingAccounts } from "./model-routing";
import { resetOpenRouterModelCacheForTests } from "./openrouter-models";

test("one OpenRouter key can expose multiple model routes", () => {
  const previousKey = process.env.OPENROUTER_API_KEY;
  const previousModels = process.env.OPENROUTER_MODELS;
  const previousJson = process.env.FATE_PROVIDER_ACCOUNTS_JSON;
  try {
    delete process.env.FATE_PROVIDER_ACCOUNTS_JSON;
    process.env.OPENROUTER_API_KEY = "test-openrouter-key";
    process.env.OPENROUTER_MODELS = "cohere/north-mini-code:free, google/gemma-4-31b-it:free,cohere/north-mini-code:free";
    const routes = loadProviderAccounts().filter((account) => account.provider === "openrouter");
    assert.equal(routes.length, 2);
    assert.deepEqual(routes.map((route) => route.model), ["cohere/north-mini-code:free", "google/gemma-4-31b-it:free"]);
    assert.equal(routes.every((route) => route.apiKey === "test-openrouter-key"), true);
  } finally {
    if (previousKey === undefined) delete process.env.OPENROUTER_API_KEY;
    else process.env.OPENROUTER_API_KEY = previousKey;
    if (previousModels === undefined) delete process.env.OPENROUTER_MODELS;
    else process.env.OPENROUTER_MODELS = previousModels;
    if (previousJson === undefined) delete process.env.FATE_PROVIDER_ACCOUNTS_JSON;
    else process.env.FATE_PROVIDER_ACCOUNTS_JSON = previousJson;
  }
});

test("supports multiple named env keys across providers and local Ollama", () => {
  const keys = ["FATE_PROVIDER_ACCOUNTS_JSON", "OPENROUTER_API_KEYS", "GEMINI_API_KEYS", "OLLAMA_ENABLED", "OLLAMA_BASE_URL", "OLLAMA_MODEL"] as const;
  const previous = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  try {
    for (const k of keys) delete process.env[k];
    process.env.OPENROUTER_API_KEYS = "primary:sk-or-primary,backup:sk-or-backup";
    process.env.GEMINI_API_KEYS = "gem-a:AIzaTestKeyA,gem-b:AIzaTestKeyB";
    process.env.OLLAMA_ENABLED = "true";
    process.env.OLLAMA_BASE_URL = "http://localhost:11434";
    process.env.OLLAMA_MODEL = "qwen2.5-coder:7b";

    const accounts = loadProviderAccounts();
    const openrouter = accounts.filter((a) => a.provider === "openrouter");
    const gemini = accounts.filter((a) => a.provider === "gemini");
    const ollama = accounts.filter((a) => a.provider === "ollama");
    assert.equal(openrouter.length, 2);
    assert.deepEqual(openrouter.map((a) => a.label), ["primary", "backup"]);
    assert.equal(gemini.length, 2);
    assert.deepEqual(gemini.map((a) => a.label), ["gem-a", "gem-b"]);
    assert.equal(ollama.length, 1);
    assert.equal(ollama[0].model, "qwen2.5-coder:7b");
  } finally {
    for (const k of keys) previous[k] === undefined ? delete process.env[k] : process.env[k] = previous[k];
  }
});

test("loads PROVIDERS_ENV_PATH with BOM safety without overriding existing env vars, and merges indexed OpenRouter + native providers", async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "fate-providers-env-"));
  const envFile = path.join(dir, "providers.env");
  const keys = [
    "PROVIDERS_ENV_PATH", "FATE_PROVIDER_ACCOUNTS_JSON",
    "OPENROUTER_API_KEY", "OPENROUTER_API_KEYS", "OPENROUTER_KEY_1", "OPENROUTER_KEY_2",
    "CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_API_TOKEN", "NVIDIA_API_KEY", "SAMBANOVA_API_KEY",
    "OLLAMA_ENABLED", "OLLAMA_BASE_URL", "OLLAMA_MODEL",
  ] as const;
  const previous = Object.fromEntries(keys.map((k) => [k, process.env[k]]));

  try {
    for (const k of keys) delete process.env[k];
    resetExternalProvidersEnvCacheForTests();

    // Pre-set OPENROUTER_KEY_1 so external file must NOT override it
    process.env.OPENROUTER_KEY_1 = "sk-or-override-wins";
    // Empty placeholder in .env should be populated by providers.env
    process.env.NVIDIA_API_KEY = "";

    const content = "\uFEFF" + [
      "OPENROUTER_KEY_1=sk-or-from-file-ignored",
      "OPENROUTER_KEY_2=sk-or-key-2-from-file",
      "CLOUDFLARE_ACCOUNT_ID=cf-acct-123",
      "CLOUDFLARE_API_TOKEN=cf-token-secret",
      "NVIDIA_API_KEY=nvapi-secret-key",
      "SAMBANOVA_API_KEY=sambanova-secret-key",
    ].join("\n");
    await writeFile(envFile, content, "utf8");

    process.env.PROVIDERS_ENV_PATH = envFile;
    const accounts = loadProviderAccounts();

    assert.equal(process.env.OPENROUTER_KEY_1, "sk-or-override-wins");
    assert.equal(process.env.OPENROUTER_KEY_2, "sk-or-key-2-from-file");
    assert.equal(process.env.NVIDIA_API_KEY, "nvapi-secret-key");

    const openrouter = accounts.filter((a) => a.provider === "openrouter");
    assert.equal(openrouter.length, 2);
    assert.deepEqual(openrouter.map((a) => a.apiKey), ["sk-or-override-wins", "sk-or-key-2-from-file"]);
    assert.equal(accounts.find((a) => a.provider === "cloudflare")?.baseUrl, "https://api.cloudflare.com/client/v4/accounts/cf-acct-123/ai");
    assert.equal(accounts.find((a) => a.provider === "nvidia")?.baseUrl, "https://integrate.api.nvidia.com/v1");
    assert.equal(accounts.find((a) => a.provider === "sambanova")?.baseUrl, "https://api.sambanova.ai/v1");

    // Missing file should gracefully skip without throwing
    const missing = loadExternalProvidersEnv(path.join(dir, "does-not-exist.env"));
    assert.equal(missing.loaded, false);
  } finally {
    resetExternalProvidersEnvCacheForTests();
    for (const k of keys) previous[k] === undefined ? delete process.env[k] : process.env[k] = previous[k];
    await rm(dir, { recursive: true, force: true });
  }
});

test("manual *_MODELS shortlists strictly lock provider routes in priority order while keeping OpenRouter auto :free discovery", async () => {
  const keys = [
    "FATE_PROVIDER_ACCOUNTS_JSON",
    "GROQ_API_KEY", "GROQ_MODEL", "GROQ_MODELS",
    "CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_API_TOKEN", "CLOUDFLARE_MODELS",
    "NVIDIA_API_KEY", "NVIDIA_MODELS",
    "SAMBANOVA_API_KEY", "SAMBANOVA_MODELS",
    "GEMINI_API_KEY", "GEMINI_MODELS",
    "OPENROUTER_API_KEY", "OPENROUTER_MODEL", "OPENROUTER_MODELS",
    "OLLAMA_ENABLED",
  ] as const;
  const previous = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  const originalFetch = globalThis.fetch;

  try {
    for (const k of keys) delete process.env[k];
    resetOpenRouterModelCacheForTests();
    resetUnifiedModelCatalogCacheForTests();
    process.env.OLLAMA_ENABLED = "false";

    process.env.GROQ_API_KEY = "gsk_shortlist_test";
    process.env.GROQ_MODEL = "llama-3.1-8b-instant";
    process.env.GROQ_MODELS = "allam-2-7b";

    process.env.CLOUDFLARE_ACCOUNT_ID = "cf-acct";
    process.env.CLOUDFLARE_API_TOKEN = "cf-token-shortlist";
    process.env.CLOUDFLARE_MODELS = "@cf/mistral/mistral-7b-instruct-v0.2-lora,@cf/ibm-granite/granite-4.0-h-micro";

    process.env.NVIDIA_API_KEY = "nvapi-shortlist";
    process.env.NVIDIA_MODELS = "nvidia/nemotron-3.5-bolt-e4b,thinkingmachines/inkling-2-mini";

    process.env.SAMBANOVA_API_KEY = "sb-shortlist";
    process.env.SAMBANOVA_MODELS = "GLM-5.3";

    process.env.GEMINI_API_KEY = "AIza-shortlist";
    process.env.GEMINI_MODELS = "gemini-3.1-flash-lite,gemini-3.5-flash";

    process.env.OPENROUTER_API_KEY = "sk-or-auto-free";

    const fetchedUrls: string[] = [];
    globalThis.fetch = (async (input: Parameters<typeof fetch>[0]) => {
      const url = String(input);
      fetchedUrls.push(url);
      if (url.startsWith("https://openrouter.ai/api/v1/models")) {
        return new Response(
          JSON.stringify({
            data: [
              { id: "vendor/or-auto:free", name: "OR Auto Free", architecture: { input_modalities: ["text"], output_modalities: ["text"] }, pricing: { prompt: "0", completion: "0" } },
              { id: "vendor/or-paid", name: "OR Paid", architecture: { input_modalities: ["text"], output_modalities: ["text"] }, pricing: { prompt: "0.001", completion: "0.002" } },
            ],
          }),
          { status: 200 },
        );
      }
      return new Response("unexpected discovery fetch", { status: 500 });
    }) as typeof fetch;

    const accounts = loadProviderAccounts();
    const byProvider = (provider: string) => accounts.filter((a) => a.provider === provider).map((a) => a.model);
    assert.deepEqual(byProvider("groq"), ["allam-2-7b"]);
    assert.deepEqual(byProvider("cloudflare"), ["@cf/mistral/mistral-7b-instruct-v0.2-lora", "@cf/ibm-granite/granite-4.0-h-micro"]);
    assert.deepEqual(byProvider("nvidia"), ["nvidia/nemotron-3.5-bolt-e4b", "thinkingmachines/inkling-2-mini"]);
    assert.deepEqual(byProvider("sambanova"), ["GLM-5.3"]);
    assert.deepEqual(byProvider("gemini"), ["gemini-3.1-flash-lite", "gemini-3.5-flash"]);

    const catalogDefault = await getUnifiedModelCatalog(accounts, { forceRefresh: true, probeOllama: false, includeGemini: false });
    assert.deepEqual(
      catalogDefault.models.filter((m) => m.provider === "openrouter").map((m) => m.modelId),
      ["vendor/or-auto:free"],
    );
    assert.deepEqual(
      catalogDefault.models.filter((m) => m.provider === "nvidia").map((m) => m.modelId),
      ["nvidia/nemotron-3.5-bolt-e4b", "thinkingmachines/inkling-2-mini"],
    );
    assert.equal(catalogDefault.models.some((m) => m.provider === "gemini"), false);
    assert.equal(fetchedUrls.some((u) => u.includes("api.groq.com") || u.includes("api.cloudflare.com") || u.includes("integrate.api.nvidia.com") || u.includes("generativelanguage.googleapis.com")), false);

    const optionsDefault = await providerOptions("chat", accounts, { escalateToGemini: false });
    assert.equal(optionsDefault.some((o) => o.provider === "gemini"), false);
    assert.equal(optionsDefault.some((o) => o.model === "llama-3.1-8b-instant"), false);
    assert.deepEqual(optionsDefault.filter((o) => o.provider === "nvidia").map((o) => o.model), ["nvidia/nemotron-3.5-bolt-e4b", "thinkingmachines/inkling-2-mini"]);

    const optionsEscalated = await providerOptions("chat", accounts, { escalateToGemini: true });
    assert.deepEqual(optionsEscalated.filter((o) => o.provider === "gemini").map((o) => o.model), ["gemini-3.1-flash-lite", "gemini-3.5-flash"]);

    const routesDefault = await routingAccounts("chat", undefined, accounts, undefined, { escalateToGemini: false });
    assert.equal(routesDefault.some((r) => r.provider === "gemini"), false);
    assert.equal(routesDefault.some((r) => r.provider === "openrouter" && r.model === "vendor/or-auto:free"), true);

    // Runtime 404 and 402 blocks still hide deprecated/billed shortlisted models cleanly
    evictUnavailableModel("nvidia", "nvidia/nemotron-3.5-bolt-e4b", accounts);
    markModelNonFree("sambanova", "GLM-5.3", accounts);
    const afterBlock = await routingAccounts("chat", undefined, accounts, undefined, { escalateToGemini: false });
    assert.equal(afterBlock.some((r) => r.model === "nvidia/nemotron-3.5-bolt-e4b"), false);
    assert.equal(afterBlock.some((r) => r.model === "thinkingmachines/inkling-2-mini"), true);
    assert.equal(afterBlock.some((r) => r.model === "GLM-5.3"), false);
  } finally {
    globalThis.fetch = originalFetch;
    resetOpenRouterModelCacheForTests();
    resetUnifiedModelCatalogCacheForTests();
    for (const k of keys) previous[k] === undefined ? delete process.env[k] : process.env[k] = previous[k];
  }
});
