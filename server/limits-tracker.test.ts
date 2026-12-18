import assert from "node:assert/strict";
import type { Server } from "node:http";
import test from "node:test";
import { createApp } from "./app";
import { extractRateLimitHeaders, LimitsTracker, parseResetTimestamp, parseRetryAfterMs } from "./limits-tracker";
import { SecurityStore } from "./security-store";
import { SqliteConversationRepository } from "./sqlite-conversations";
import type { ProviderAccount } from "./types";

test("parses Retry-After and x-ratelimit-* headers accurately", () => {
  const now = Date.parse("2026-12-18T12:00:00.000Z");
  assert.equal(parseRetryAfterMs("45", now), 45_000);
  assert.equal(parseRetryAfterMs("Fri, 18 Dec 2026 12:01:30 GMT", now), 90_000);
  assert.equal(parseResetTimestamp("1m30s", now), "2026-12-18T12:01:30.000Z");

  const headers = new Headers({
    "retry-after": "15",
    "x-ratelimit-limit-requests": "100",
    "x-ratelimit-remaining-requests": "42",
    "x-ratelimit-reset-requests": "30s",
    "x-ratelimit-limit-tokens": "50000",
    "x-ratelimit-remaining-tokens": "12000",
  });
  const captured = extractRateLimitHeaders(headers, now);
  assert.ok(captured);
  assert.equal(captured.retryAfterMs, 15_000);
  assert.equal(captured.limitRequests, 100);
  assert.equal(captured.remainingRequests, 42);
  assert.equal(captured.resetRequestsAt, "2026-12-18T12:00:30.000Z");
  assert.equal(captured.limitTokens, 50_000);
  assert.equal(captured.remainingTokens, 12_000);
});

test("persists 3-layer limits, tokens, headers, and cooldowns in SQLite without leaking raw keys", async () => {
  const store = new SecurityStore(":memory:");
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input) => {
    assert.equal(String(input), "https://openrouter.ai/api/v1/key");
    return new Response(JSON.stringify({
      data: {
        limit: 10,
        limit_remaining: 7.5,
        usage: 2.5,
        usage_daily: 0.4,
        is_free_tier: false,
        rate_limit: { requests: 20, interval: "10s" },
      },
    }), { status: 200, headers: { "content-type": "application/json" } });
  };

  try {
    const accounts: ProviderAccount[] = [
      {
        id: "or-1",
        keyId: "key-or-main",
        label: "OR Main",
        source: "vault",
        provider: "openrouter",
        apiKey: "sk-or-super-secret-value-1234",
        model: "google/gemma-4-26b-a4b-it:free",
        priority: 10,
        enabled: true,
      },
      {
        id: "gem-1",
        keyId: "key-gem-main",
        label: "Gemini Free",
        source: "env",
        provider: "gemini",
        apiKey: "AIza-super-secret-gemini-9876",
        model: "gemini-2.5-flash",
        priority: 20,
        enabled: true,
        rpmLimit: 15,
        rpdLimit: 1500,
      },
      {
        id: "ollama-local",
        keyId: "local:ollama",
        label: "Local Ollama",
        source: "local",
        provider: "ollama",
        apiKey: "ollama-local",
        model: "llama3.2",
        priority: 30,
        enabled: true,
      },
      {
        id: "cf-default",
        keyId: "env:cloudflare:default",
        label: "Cloudflare Workers AI",
        source: "env",
        provider: "cloudflare",
        apiKey: "cf-secret-token-4321",
        model: "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
        priority: 40,
        enabled: true,
        baseUrl: "https://api.cloudflare.com/client/v4/accounts/acct1/ai",
      },
    ];

    const tracker = new LimitsTracker({ store, workspaceId: "ws-1" });
    await tracker.refreshLiveKeyInfo(accounts, "ws-1", true);

    tracker.recordSuccess(accounts[0], {
      text: "hello",
      provider: "openrouter",
      accountId: "or-1",
      model: accounts[0].model,
      usage: { inputTokens: 120, outputTokens: 80, totalTokens: 200 },
    }, "ws-1");

    tracker.recordFailure(accounts[1], {
      accountId: "gem-1",
      keyId: "key-gem-main",
      provider: "gemini",
      retryable: true,
      status: 429,
      reason: "Provider rate limit reached",
      retryAfterMs: 30_000,
      headers: { limitRequests: 15, remainingRequests: 0, retryAfterMs: 30_000, capturedAt: new Date().toISOString() },
    }, "ws-1");

    // Rehydrate in a fresh LimitsTracker to verify SQLite durability
    const reloaded = new LimitsTracker({ store, workspaceId: "ws-1" });
    const snap = reloaded.snapshot(accounts, { workspaceId: "ws-1", ollamaOnline: true });

    const serialized = JSON.stringify(snap);
    assert.equal(serialized.includes("sk-or-super-secret-value-1234"), false);
    assert.equal(serialized.includes("AIza-super-secret-gemini-9876"), false);

    const orStatus = snap.keys.find((k) => k.keyId === "key-or-main")!;
    assert.equal(orStatus.quotaSource, "provider_live");
    assert.equal(orStatus.quotaLabel, "Live key-info");
    assert.equal(orStatus.liveInfo?.remaining, 7.5);
    assert.equal(orStatus.rpdUsed, 1);
    assert.equal(orStatus.promptTokensToday, 120);
    assert.equal(orStatus.completionTokensToday, 80);

    const gemStatus = snap.keys.find((k) => k.keyId === "key-gem-main")!;
    assert.equal(gemStatus.quotaSource, "estimated_header_tracked");
    assert.equal(gemStatus.quotaLabel, "Estimated / Header-tracked");
    assert.equal(gemStatus.status, "cooldown");
    assert.ok(gemStatus.cooldownRemainingMs > 20_000);
    assert.equal(gemStatus.estimatedRemainingRpm, 0);
    assert.equal(gemStatus.estimatedRemainingRpd, 1499);
    assert.equal(gemStatus.lastErrorStatus, 429);

    const ollamaStatus = snap.keys.find((k) => k.keyId === "local:ollama")!;
    assert.equal(ollamaStatus.quotaSource, "local_unlimited");
    assert.equal(ollamaStatus.quotaLabel, "Unlimited (local)");
    assert.equal(ollamaStatus.status, "unlimited");

    const cfStatus = snap.keys.find((k) => k.keyId === "env:cloudflare:default")!;
    assert.match(cfStatus.quotaNote ?? "", /10,000 neurons\/day/);
    assert.equal(serialized.includes("cf-secret-token-4321"), false);

    reloaded.clearCooldown("key-gem-main");
    assert.equal(reloaded.isOnCooldown("key-gem-main"), false);
  } finally {
    globalThis.fetch = originalFetch;
    store.close();
  }
});

test("HTTP /api/models and /api/limits never expose raw keys and support cooldown reset", async () => {
  const previousMaster = process.env.FATE_MASTER_ENCRYPTION_KEY;
  process.env.FATE_MASTER_ENCRYPTION_KEY = Buffer.alloc(32, 5).toString("base64");
  const store = new SecurityStore(":memory:");
  const conversations = new SqliteConversationRepository(":memory:");
  const server = createApp({ security: store, conversations, auth: true }).listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const address = server.address() as Exclude<ReturnType<Server["address"]>, string | null>;
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const originalFetch = globalThis.fetch;
  const secretKey = "gsk_super_secret_key_must_not_leak";

  try {
    const reg = await fetch(`${baseUrl}/api/auth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "limits@example.com", password: "correct horse battery staple", displayName: "Limits" }),
    });
    assert.equal(reg.status, 201);
    const cookie = reg.headers.get("set-cookie")?.split(";", 1)[0] || "";
    const regBody = await reg.json() as { csrfToken: string };
    const authHeaders = { cookie, "x-csrf-token": regBody.csrfToken, "content-type": "application/json" };

    const created = await fetch(`${baseUrl}/api/vault/accounts`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ provider: "groq", label: "Groq Secret", apiKey: secretKey, model: "llama-3.1-8b-instant", priority: 10, enabled: true, rpmLimit: 30, rpdLimit: 1000 }),
    });
    assert.equal(created.status, 201);

    globalThis.fetch = async (input, init) => {
      const url = String(input);
      if (url.startsWith(baseUrl)) return originalFetch(input, init);
      if (url.includes("api.groq.com/openai/v1/models")) {
        return new Response(JSON.stringify({ data: [{ id: "llama-3.1-8b-instant" }] }), { status: 200 });
      }
      if (url.includes("api.groq.com/openai/v1/chat/completions")) {
        return new Response(JSON.stringify({ error: { message: "limit" } }), {
          status: 429,
          headers: { "retry-after": "60", "x-ratelimit-remaining-requests": "0" },
        });
      }
      throw new Error(`Unexpected upstream URL: ${url}`);
    };

    const modelsRes = await fetch(`${baseUrl}/api/models`, { headers: { cookie } });
    assert.equal(modelsRes.status, 200);
    const modelsText = await modelsRes.text();
    assert.equal(modelsText.includes(secretKey), false);
    assert.match(modelsText, /llama-3\.1-8b-instant/);

    // Trigger 429 so cooldown is recorded
    const chatRes = await fetch(`${baseUrl}/api/chat`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ messages: [{ role: "user", content: "hi" }] }),
    });
    assert.equal(chatRes.status, 502);

    const limitsRes = await fetch(`${baseUrl}/api/limits`, { headers: { cookie } });
    assert.equal(limitsRes.status, 200);
    const limitsText = await limitsRes.text();
    assert.equal(limitsText.includes(secretKey), false);
    const limitsBody = JSON.parse(limitsText) as { keys: Array<{ keyId: string; status: string; cooldownRemainingMs: number; quotaLabel: string }> };
    const groqKey = limitsBody.keys.find((k) => k.quotaLabel === "Estimated / Header-tracked")!;
    assert.equal(groqKey.status, "cooldown");
    assert.ok(groqKey.cooldownRemainingMs > 30_000);

    const resetRes = await fetch(`${baseUrl}/api/limits/${encodeURIComponent(groqKey.keyId)}/reset`, {
      method: "POST",
      headers: authHeaders,
      body: "{}",
    });
    assert.equal(resetRes.status, 200);
    const resetBody = await resetRes.json() as { keys: Array<{ keyId: string; status: string }> };
    assert.equal(resetBody.keys.find((k) => k.keyId === groqKey.keyId)?.status, "healthy");
  } finally {
    globalThis.fetch = originalFetch;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    store.close();
    conversations.close();
    previousMaster === undefined ? delete process.env.FATE_MASTER_ENCRYPTION_KEY : process.env.FATE_MASTER_ENCRYPTION_KEY = previousMaster;
  }
});
