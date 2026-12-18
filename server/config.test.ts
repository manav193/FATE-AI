import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { loadExternalProvidersEnv, loadProviderAccounts, resetExternalProvidersEnvCacheForTests } from "./config";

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
