import assert from "node:assert/strict";
import test from "node:test";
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
