import assert from "node:assert/strict";
import test from "node:test";
import { executeProviderStream } from "./adapters";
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
