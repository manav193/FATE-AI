import assert from "node:assert/strict";
import test from "node:test";
import { LimitsTracker } from "./limits-tracker";
import { isModelMarkedUnavailable, resetUnifiedModelCatalogCacheForTests } from "./model-catalog";
import { NoRouteError, routeChat, routeChatStream, StreamCancelledError, StreamInterruptedError } from "./router";
import type { ProviderAccount } from "./types";

const accounts: ProviderAccount[] = [
  {
    id: "primary",
    provider: "openai",
    apiKey: "test-primary-key",
    model: "test-model",
    priority: 10,
    enabled: true,
  },
  {
    id: "standby",
    provider: "openai",
    apiKey: "test-standby-key",
    model: "test-model",
    priority: 20,
    enabled: true,
  },
];

test("fails over from a rate-limited account to the next account", async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    if (calls === 1) {
      return new Response(JSON.stringify({ error: { message: "rate limited" } }), {
        status: 429,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ choices: [{ message: { content: "continued successfully" } }] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };

  try {
    const routed = await routeChat(accounts, { messages: [{ role: "user", content: "continue" }] });
    assert.equal(routed.result.accountId, "standby");
    assert.equal(routed.result.text, "continued successfully");
    assert.equal(routed.attempts.length, 1);
    assert.equal(routed.attempts[0].status, 429);
    assert.equal(calls, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("reports a clear error when no account is configured", async () => {
  await assert.rejects(
    () => routeChat([], { messages: [{ role: "user", content: "hello" }] }),
    (error: unknown) => error instanceof NoRouteError && error.attempts.length === 0,
  );
});

test("moves a manually selected account to the front while keeping failover", async () => {
  const originalFetch = globalThis.fetch;
  const keys: string[] = [];
  globalThis.fetch = async (_input, init) => {
    keys.push((init?.headers as Record<string, string>).authorization);
    return new Response(JSON.stringify({ choices: [{ message: { content: "manual route" } }] }), { status: 200 });
  };
  try {
    const routed = await routeChat(accounts, {
      messages: [{ role: "user", content: "hello" }],
      preferredAccountId: "standby",
    });
    assert.equal(routed.result.accountId, "standby");
    assert.equal(keys[0], "Bearer test-standby-key");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("routes native Groq accounts through the OpenAI-compatible endpoint", async () => {
  const originalFetch = globalThis.fetch;
  let requestedUrl = "";
  globalThis.fetch = async (input) => {
    requestedUrl = String(input);
    return new Response(JSON.stringify({ choices: [{ message: { content: "groq connected" } }] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };

  try {
    const routed = await routeChat(
      [{
        id: "groq-free",
        provider: "groq",
        apiKey: "test-groq-key",
        model: "llama-3.1-8b-instant",
        priority: 10,
        enabled: true,
      }],
      { messages: [{ role: "user", content: "hello" }] },
    );
    assert.equal(routed.result.provider, "groq");
    assert.equal(routed.result.text, "groq connected");
    assert.equal(requestedUrl, "https://api.groq.com/openai/v1/chat/completions");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("routes native OpenRouter accounts through its OpenAI-compatible endpoint", async () => {
  const originalFetch = globalThis.fetch;
  let requestedUrl = "";
  let requestedHeaders: unknown;
  globalThis.fetch = async (input, init) => {
    requestedUrl = String(input);
    requestedHeaders = init?.headers;
    return new Response(JSON.stringify({ choices: [{ message: { content: "openrouter connected" } }] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };

  try {
    const routed = await routeChat(
      [{ id: "openrouter-free", provider: "openrouter", apiKey: "test-openrouter-key", model: "google/gemma-4-26b-a4b-it:free", priority: 10, enabled: true }],
      { messages: [{ role: "user", content: "hello" }] },
    );
    assert.equal(routed.result.provider, "openrouter");
    assert.equal(requestedUrl, "https://openrouter.ai/api/v1/chat/completions");
    assert.equal((requestedHeaders as Record<string, string>)["X-Title"], "FATE AI");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("skips an invalid account and continues to another provider", async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    if (calls === 1) {
      return new Response(JSON.stringify({ error: { message: "invalid key" } }), {
        status: 401,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ choices: [{ message: { content: "fallback worked" } }] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };

  try {
    const routed = await routeChat(
      [
        accounts[0],
        {
          id: "groq-fallback",
          provider: "groq",
          apiKey: "test-groq-key",
          model: "llama-3.1-8b-instant",
          priority: 20,
          enabled: true,
        },
      ],
      { messages: [{ role: "user", content: "continue" }] },
    );
    assert.equal(routed.result.provider, "groq");
    assert.equal(routed.result.text, "fallback worked");
    assert.equal(routed.attempts[0].status, 401);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("streaming failover happens only before visible tokens", async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    if (calls === 1) return new Response(JSON.stringify({ error: { message: "rate limited" } }), { status: 429 });
    return new Response('data: {"choices":[{"delta":{"content":"safe fallback"}}]}\n\ndata: [DONE]\n\n', { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  try {
    let visible = "";
    const failovers: string[] = [];
    const routed = await routeChatStream(accounts, { messages: [{ role: "user", content: "hello" }] }, new AbortController().signal, { onToken: (token) => { visible += token; }, onFailover: (attempt) => failovers.push(attempt.accountId) });
    assert.equal(routed.result.accountId, "standby");
    assert.equal(visible, "safe fallback");
    assert.deepEqual(failovers, ["primary"]);
  } finally { globalThis.fetch = originalFetch; }
});

test("mid-stream malformed data preserves partial text and never mixes providers", async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return new Response('data: {"choices":[{"delta":{"content":"partial"}}]}\n\ndata: {malformed}\n\n', { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  try {
    let visible = "";
    await assert.rejects(
      () => routeChatStream(accounts, { messages: [{ role: "user", content: "hello" }] }, new AbortController().signal, { onToken: (token) => { visible += token; } }),
      (error: unknown) => error instanceof StreamInterruptedError && error.partialText === "partial",
    );
    assert.equal(visible, "partial");
    assert.equal(calls, 1);
  } finally { globalThis.fetch = originalFetch; }
});

test("a stream that closes without its terminal marker is interrupted after partial text", async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return new Response('data: {"choices":[{"delta":{"content":"unfinished"}}]}\n\n', { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  try {
    await assert.rejects(
      () => routeChatStream(accounts, { messages: [{ role: "user", content: "hello" }] }, new AbortController().signal, { onToken: () => undefined }),
      (error: unknown) => error instanceof StreamInterruptedError && /disconnected/.test(error.attempt.reason),
    );
    assert.equal(calls, 1);
  } finally { globalThis.fetch = originalFetch; }
});

test("aborting a stream cancels its reader and cleans up without failover", async () => {
  const originalFetch = globalThis.fetch;
  let readerCancelled = false;
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    return new Response(new ReadableStream<Uint8Array>({ cancel() { readerCancelled = true; } }), { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  const controller = new AbortController();
  try {
    const routed = routeChatStream(accounts, { messages: [{ role: "user", content: "hello" }] }, controller.signal, { onToken: () => undefined });
    setTimeout(() => controller.abort(), 20);
    await assert.rejects(routed, (error: unknown) => error instanceof StreamCancelledError);
    assert.equal(readerCancelled, true);
    assert.equal(calls, 1);
  } finally { globalThis.fetch = originalFetch; }
});

test("a provider timeout before text aborts that stream and fails over", async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  let timedOutBodyCancelled = false;
  globalThis.fetch = async () => {
    calls += 1;
    if (calls === 1) return new Response(new ReadableStream<Uint8Array>({ cancel() { timedOutBodyCancelled = true; } }), { status: 200, headers: { "content-type": "text/event-stream" } });
    return new Response('data: {"choices":[{"delta":{"content":"after timeout"}}]}\n\ndata: [DONE]\n\n', { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  try {
    const failures: string[] = [];
    const routed = await routeChatStream(accounts, { messages: [{ role: "user", content: "hello" }] }, new AbortController().signal, { onToken: () => undefined, onFailover: (attempt) => failures.push(attempt.reason) }, 20);
    assert.equal(routed.result.accountId, "standby");
    assert.equal(timedOutBodyCancelled, true);
    assert.deepEqual(failures, ["Provider stream timed out"]);
  } finally { globalThis.fetch = originalFetch; }
});

test("streamed upstream errors are redacted and output limits are enforced",async()=>{const originalFetch=globalThis.fetch;const secret="sk-upstream-secret";let mode:"secret"|"large"="secret";globalThis.fetch=async()=>mode==="secret"?new Response(`data: {"error":{"message":"${secret}"}}\n\n`,{status:200,headers:{"content-type":"text/event-stream"}}):new Response('data: {"choices":[{"delta":{"content":"too large"}}]}\n\ndata: [DONE]\n\n',{status:200,headers:{"content-type":"text/event-stream"}});try{await assert.rejects(()=>routeChatStream([accounts[0]],{messages:[{role:"user",content:"hello"}]},new AbortController().signal,{onToken:()=>undefined}),(error:unknown)=>error instanceof NoRouteError&&!JSON.stringify(error.attempts).includes(secret)&&/streaming error/.test(error.attempts[0].reason));mode="large";await assert.rejects(()=>routeChatStream([accounts[0]],{messages:[{role:"user",content:"hello"}]},new AbortController().signal,{onToken:()=>undefined},1000,5),(error:unknown)=>error instanceof NoRouteError&&/output-size limit/.test(error.attempts[0].reason));}finally{globalThis.fetch=originalFetch;}});

test("rotates least-used healthy key per provider and puts 429 keys on Retry-After cooldown", async () => {
  const originalFetch = globalThis.fetch;
  const tracker = new LimitsTracker();
  const pool: ProviderAccount[] = [
    { id: "key-a", keyId: "key-a", label: "Key A", provider: "groq", apiKey: "gsk-secret-a", model: "llama-3.1-8b-instant", priority: 10, enabled: true },
    { id: "key-b", keyId: "key-b", label: "Key B", provider: "groq", apiKey: "gsk-secret-b", model: "llama-3.1-8b-instant", priority: 20, enabled: true },
  ];
  const seenKeys: string[] = [];
  let failFirst = true;
  globalThis.fetch = async (_input, init) => {
    const auth = new Headers(init?.headers).get("authorization") || "";
    seenKeys.push(auth);
    if (failFirst && auth === "Bearer gsk-secret-a") {
      failFirst = false;
      return new Response(JSON.stringify({ error: { message: "rate limit" } }), {
        status: 429,
        headers: {
          "content-type": "application/json",
          "retry-after": "120",
          "x-ratelimit-limit-requests": "30",
          "x-ratelimit-remaining-requests": "0",
        },
      });
    }
    return new Response(JSON.stringify({
      choices: [{ message: { content: `ok from ${auth}` } }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
    }), {
      status: 200,
      headers: {
        "content-type": "application/json",
        "x-ratelimit-limit-requests": "30",
        "x-ratelimit-remaining-requests": "29",
      },
    });
  };

  try {
    // 1st request: key-a fails with 429 (Retry-After: 120s) -> fails over to key-b
    const first = await routeChat(pool, { messages: [{ role: "user", content: "hi" }] }, tracker);
    assert.equal(first.result.accountId, "key-b");
    assert.equal(first.attempts.length, 1);
    assert.equal(first.attempts[0].retryAfterMs, 120_000);
    assert.equal(tracker.isOnCooldown("key-a"), true);
    assert.ok(tracker.cooldownRemainingMs("key-a") >= 115_000);

    // 2nd request: key-a is skipped while in cooldown -> goes straight to key-b
    const second = await routeChat(pool, { messages: [{ role: "user", content: "hi again" }] }, tracker);
    assert.equal(second.result.accountId, "key-b");
    assert.equal(second.attempts.length, 0);

    // Clear cooldown on key-a: now key-a (1 use) < key-b (2 uses), so least-used healthy key-a runs first!
    tracker.clearCooldown("key-a");
    const third = await routeChat(pool, { messages: [{ role: "user", content: "back to least used" }] }, tracker);
    assert.equal(third.result.accountId, "key-a");
    assert.deepEqual(seenKeys, [
      "Bearer gsk-secret-a",
      "Bearer gsk-secret-b",
      "Bearer gsk-secret-b",
      "Bearer gsk-secret-a",
    ]);

    const snap = tracker.snapshot(pool);
    assert.equal(JSON.stringify(snap).includes("gsk-secret-a"), false);
    assert.equal(JSON.stringify(snap).includes("gsk-secret-b"), false);
    assert.equal(snap.keys.find((k) => k.keyId === "key-a")?.totalTokensToday, 15);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("gracefully skips offline local Ollama and falls back to cloud provider", async () => {
  const originalFetch = globalThis.fetch;
  const tracker = new LimitsTracker();
  const pool: ProviderAccount[] = [
    { id: "ollama-local", keyId: "local:ollama", label: "Local Ollama", provider: "ollama", apiKey: "ollama-local", model: "llama3.2", priority: 10, enabled: true, baseUrl: "http://localhost:11434" },
    { id: "cerebras-1", keyId: "cerebras-1", label: "Cerebras", provider: "cerebras", apiKey: "csk-test-key", model: "llama-3.3-70b", priority: 20, enabled: true },
  ];
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.includes("localhost:11434")) {
      throw new TypeError("fetch failed: ECONNREFUSED");
    }
    assert.equal(url, "https://api.cerebras.ai/v1/chat/completions");
    return new Response(JSON.stringify({ choices: [{ message: { content: "cerebras fallback" } }] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };

  try {
    const routed = await routeChat(pool, { messages: [{ role: "user", content: "hello" }] }, tracker);
    assert.equal(routed.result.provider, "cerebras");
    assert.equal(routed.result.text, "cerebras fallback");
    assert.equal(routed.attempts[0].provider, "ollama");
    assert.match(routed.attempts[0].reason, /offline or unreachable/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("protects Gemini credits by default and escalates Local Ollama -> Free Cloud -> Gemini only when opted in", async () => {
  const originalFetch = globalThis.fetch;
  const tracker = new LimitsTracker();
  const pool: ProviderAccount[] = [
    { id: "ollama-local", keyId: "local:ollama", provider: "ollama", apiKey: "ollama-local", model: "qwen2.5-coder:7b", priority: 5, enabled: true, baseUrl: "http://localhost:11434" },
    { id: "groq-free", keyId: "groq-free", provider: "groq", apiKey: "gsk-test", model: "llama-3.1-8b-instant", priority: 10, enabled: true },
    { id: "gemini-paid", keyId: "gemini-paid", provider: "gemini", apiKey: "AIza-test", model: "gemini-2.5-flash", priority: 200, enabled: true },
  ];
  const calledProviders: string[] = [];
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.includes("localhost:11434")) {
      calledProviders.push("ollama");
      throw new TypeError("fetch failed: ECONNREFUSED");
    }
    if (url.includes("api.groq.com")) {
      calledProviders.push("groq");
      return new Response(JSON.stringify({ error: { message: "rate limit" } }), { status: 429, headers: { "retry-after": "60" } });
    }
    if (url.includes("generativelanguage.googleapis.com")) {
      calledProviders.push("gemini");
      return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: "escalated to gemini" }] }, finishReason: "STOP" }] }), { status: 200 });
    }
    throw new Error(`Unexpected URL: ${url}`);
  };

  try {
    // Without escalateToGemini, Gemini is NOT called after Ollama + Groq fail
    await assert.rejects(
      () => routeChat(pool, { messages: [{ role: "user", content: "hi" }] }, tracker),
      (err: unknown) => err instanceof NoRouteError,
    );
    assert.deepEqual(calledProviders, ["ollama", "groq"]);

    // Clear cooldowns and retry WITH escalateToGemini: true
    tracker.clearCooldown("local:ollama");
    tracker.clearCooldown("groq-free");
    calledProviders.length = 0;

    const escalated = await routeChat(pool, { messages: [{ role: "user", content: "hi" }], escalateToGemini: true }, tracker);
    assert.equal(escalated.result.provider, "gemini");
    assert.equal(escalated.result.text, "escalated to gemini");
    assert.deepEqual(calledProviders, ["ollama", "groq", "gemini"]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("marks 404 unavailable models, fails over with metadata, and logs structured events without secrets", async () => {
  const originalFetch = globalThis.fetch;
  const originalInfo = console.info;
  resetUnifiedModelCatalogCacheForTests();
  const secretKey = "gsk_super_secret_must_never_leak_987654321";
  const logs: string[] = [];
  console.info = (...args: unknown[]) => {
    logs.push(args.map((arg) => String(arg)).join(" "));
  };

  const pool: ProviderAccount[] = [
    { id: "groq-bad", keyId: "env:groq:primary", label: "groq-primary", provider: "groq", apiKey: secretKey, model: "deprecated-model-404", priority: 10, enabled: true },
    { id: "groq-good", keyId: "env:groq:primary", label: "groq-primary", provider: "groq", apiKey: secretKey, model: "live-model-ok", priority: 20, enabled: true },
  ];

  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url.endsWith("/models")) {
      return new Response(JSON.stringify({ data: [{ id: "live-model-ok" }] }), { status: 200 });
    }
    const payload = JSON.parse(String(init?.body || "{}")) as { model?: string };
    if (payload.model === "deprecated-model-404") {
      return new Response(JSON.stringify({ error: { message: "The model deprecated-model-404 does not exist" } }), { status: 404 });
    }
    return new Response(JSON.stringify({ choices: [{ message: { content: "recovered response" } }] }), { status: 200 });
  };

  try {
    const routed = await routeChat(pool, { messages: [{ role: "user", content: "hello" }] }, new LimitsTracker(), undefined, { requestId: "req-test-404" });
    assert.equal(routed.result.model, "live-model-ok");
    assert.equal(routed.fallbackUsed, true);
    assert.equal(routed.fallbackReason, "groq model_unavailable");
    assert.equal(isModelMarkedUnavailable("groq", "deprecated-model-404"), true);

    const parsedLogs = logs.map((line) => { try { return JSON.parse(line) as Record<string, unknown>; } catch { return null; } }).filter((v): v is Record<string, unknown> => Boolean(v));
    assert.equal(logs.some((line) => line.includes(secretKey)), false);
    assert.equal(parsedLogs.some((e) => e.event === "router_attempt" && e.requestId === "req-test-404" && e.model === "deprecated-model-404" && e.isFallback === false), true);
    assert.equal(parsedLogs.some((e) => e.event === "router_failover" && e.requestId === "req-test-404" && e.reason === "model_unavailable" && e.statusCode === 404 && e.nextModel === "live-model-ok"), true);
    assert.equal(parsedLogs.some((e) => e.event === "router_success" && e.requestId === "req-test-404" && e.model === "live-model-ok" && e.fallbackUsed === true), true);
  } finally {
    globalThis.fetch = originalFetch;
    console.info = originalInfo;
    resetUnifiedModelCatalogCacheForTests();
  }
});
