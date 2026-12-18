import assert from "node:assert/strict";
import test from "node:test";
import { executeProvider, executeProviderStream } from "./adapters";
import type { ProviderAccount, ProviderName } from "./types";

function account(provider: ProviderName): ProviderAccount {
  return { id: `${provider}-test`, provider, apiKey: "test-provider-key", model: "test-model", priority: 1, enabled: true };
}

test("all supported providers parse real streaming response formats", async () => {
  const originalFetch = globalThis.fetch;
  const urls: string[] = [];
  const bodies: Array<Record<string, unknown>> = [];
  const headers: Headers[] = [];
  globalThis.fetch = async (input, init) => {
    urls.push(String(input));
    bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
    headers.push(new Headers(init?.headers));
    const payload = String(input).includes("anthropic")
      ? 'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"anthropic token"}}\n\nevent: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n'
      : String(input).includes("generativelanguage")
        ? 'data: {"candidates":[{"content":{"parts":[{"text":"gemini token"}]},"finishReason":"STOP"}]}\n\n'
        : 'data: {"choices":[{"delta":{"content":"openai token"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n';
    return new Response(payload, { status: 200, headers: { "content-type": "text/event-stream" } });
  };
  try {
    for (const provider of ["openai", "openrouter", "groq", "gemini", "anthropic"] as const) {
      let visible = "";
      let ready = false;
      const result = await executeProviderStream(account(provider), { messages: [{ role: "user", content: "hello" }] }, new AbortController().signal, { onReady: () => { ready = true; }, onToken: (token) => { visible += token; } });
      assert.equal(ready, true);
      assert.equal(result.text, provider === "gemini" ? "gemini token" : provider === "anthropic" ? "anthropic token" : "openai token");
      assert.equal(visible, result.text);
      assert.equal(result.finishReason,provider==="anthropic"?"end_turn":provider==="gemini"?"STOP":"stop");
    }
    assert.match(urls[1], /openrouter\.ai\/api\/v1\/chat\/completions/);
    assert.match(urls[2], /api\.groq\.com\/openai\/v1\/chat\/completions/);
    assert.match(urls[3], /:streamGenerateContent/);
    assert.equal(urls[3].includes("test-provider-key"), false);
    assert.equal(headers[3].get("x-goog-api-key"), "test-provider-key");
    assert.equal(bodies[0].stream, true);
    assert.equal(bodies[4].stream, true);
  } finally { globalThis.fetch = originalFetch; }
});

test("successful JSON responses remain a non-streaming fallback", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ choices: [{ message: { content: "complete fallback" } }] }), { status: 200, headers: { "content-type": "application/json" } });
  try {
    const tokens: string[] = [];
    const result = await executeProviderStream(account("openai"), { messages: [{ role: "user", content: "hello" }] }, new AbortController().signal, { onReady: () => undefined, onToken: (token) => tokens.push(token) });
    assert.equal(result.text, "complete fallback");
    assert.deepEqual(tokens, ["complete fallback"]);
  } finally { globalThis.fetch = originalFetch; }
});

test("cerebras, mistral, ollama, and openai-compatible stream and capture rate-limit headers", async () => {
  const originalFetch = globalThis.fetch;
  const urls: string[] = [];
  const authHeaders: Array<string | null> = [];
  globalThis.fetch = async (input, init) => {
    urls.push(String(input));
    authHeaders.push(new Headers(init?.headers).get("authorization"));
    return new Response('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', {
      status: 200,
      headers: {
        "content-type": "text/event-stream",
        "x-ratelimit-limit-requests": "60",
        "x-ratelimit-remaining-requests": "59",
      },
    });
  };
  try {
    for (const provider of ["cerebras", "mistral", "ollama"] as const) {
      const result = await executeProviderStream(account(provider), { messages: [{ role: "user", content: "hi" }] }, new AbortController().signal, { onReady: () => undefined, onToken: () => undefined });
      assert.equal(result.text, "ok");
      assert.equal(result.headers?.remainingRequests, 59);
    }
    const compat = await executeProviderStream(
      { id: "compat", provider: "openai-compatible", apiKey: "test-compat-key", model: "qwen-2.5", priority: 1, enabled: true, baseUrl: "https://api.together.xyz/v1" },
      { messages: [{ role: "user", content: "hi" }] },
      new AbortController().signal,
      { onReady: () => undefined, onToken: () => undefined },
    );
    assert.equal(compat.text, "ok");
    assert.equal(urls[0], "https://api.cerebras.ai/v1/chat/completions");
    assert.equal(urls[1], "https://api.mistral.ai/v1/chat/completions");
    assert.equal(urls[2], "http://localhost:11434/v1/chat/completions");
    assert.equal(urls[3], "https://api.together.xyz/v1/chat/completions");
    assert.equal(authHeaders[3], "Bearer test-compat-key");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("cloudflare, nvidia, sambanova stream cleanly and gemini uses x-goog-api-key header without query param", async () => {
  const originalFetch = globalThis.fetch;
  const urls: string[] = [];
  const headerMaps: Headers[] = [];
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    urls.push(url);
    headerMaps.push(new Headers(init?.headers));
    if (url.includes("generativelanguage")) {
      return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: "gemini ok" }] }, finishReason: "STOP" }] }), { status: 200 });
    }
    return new Response('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });
  };
  try {
    await executeProviderStream(
      { id: "cf", provider: "cloudflare", apiKey: "cf-tok", model: "@cf/meta/llama-3.1-8b-instruct", priority: 1, enabled: true, baseUrl: "https://api.cloudflare.com/client/v4/accounts/acct1/ai" },
      { messages: [{ role: "user", content: "hi" }] },
      new AbortController().signal,
      { onReady: () => undefined, onToken: () => undefined },
    );
    await executeProviderStream(account("nvidia"), { messages: [{ role: "user", content: "hi" }] }, new AbortController().signal, { onReady: () => undefined, onToken: () => undefined });
    await executeProviderStream(account("sambanova"), { messages: [{ role: "user", content: "hi" }] }, new AbortController().signal, { onReady: () => undefined, onToken: () => undefined });
    const gem = await executeProvider(
      { id: "gem", provider: "gemini", apiKey: "AIza-header-only", model: "gemini-2.5-flash", priority: 1, enabled: true },
      { messages: [{ role: "user", content: "hi" }] },
      new AbortController().signal,
    );

    assert.equal(urls[0], "https://api.cloudflare.com/client/v4/accounts/acct1/ai/v1/chat/completions");
    assert.equal(urls[1], "https://integrate.api.nvidia.com/v1/chat/completions");
    assert.equal(urls[2], "https://api.sambanova.ai/v1/chat/completions");
    assert.equal(urls[3].includes("?key="), false);
    assert.equal(urls[3].includes("AIza-header-only"), false);
    assert.equal(headerMaps[3].get("x-goog-api-key"), "AIza-header-only");
    assert.equal(gem.text, "gemini ok");
  } finally {
    globalThis.fetch = originalFetch;
  }
});
