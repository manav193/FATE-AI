import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { createApp } from "./app";
import type { ConversationRepository } from "./conversations";
import { SqliteConversationRepository } from "./sqlite-conversations";

const environmentNames = ["FATE_PROVIDER_ACCOUNTS_JSON", "OPENAI_API_KEY", "OPENAI_MODEL", "OPENROUTER_API_KEY", "GROQ_API_KEY", "GEMINI_API_KEY", "ANTHROPIC_API_KEY","FATE_CHAT_CONCURRENCY_PER_USER"] as const;

async function withStreamingServer(providerFetch: typeof fetch, run: (port: number) => Promise<void>,conversations?:ConversationRepository) {
  const previous = Object.fromEntries(environmentNames.map((name) => [name, process.env[name]]));
  const configuredConcurrency=process.env.FATE_CHAT_CONCURRENCY_PER_USER;
  const originalFetch = globalThis.fetch;
  for (const name of environmentNames) delete process.env[name];
  if(configuredConcurrency)process.env.FATE_CHAT_CONCURRENCY_PER_USER=configuredConcurrency;
  process.env.GROQ_API_KEY = "test-groq-key";
  process.env.GROQ_MODEL = "test-model";
  globalThis.fetch = providerFetch;
  const server = createApp(conversations?{conversations}:{}).listen(0);
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Test server did not bind to a TCP port");
  try { await run(address.port); }
  finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    globalThis.fetch = originalFetch;
    for (const name of environmentNames) previous[name] === undefined ? delete process.env[name] : process.env[name] = previous[name];
  }
}

function streamRequest(port: number, onResponse: (response: http.IncomingMessage, request: http.ClientRequest) => void,extra:Record<string,unknown>={}) {
  const body = JSON.stringify({ messages: [{ role: "user", content: "hello" }],...extra });
  const request = http.request({ host: "127.0.0.1", port, path: "/api/chat/stream", method: "POST", headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) } }, (response) => onResponse(response, request));
  request.end(body);
  return request;
}

test("Express chat stream emits typed lifecycle events with a stable generation ID", async () => {
  await withStreamingServer(async () => new Response('data: {"choices":[{"delta":{"content":"hello streamed"},"finish_reason":"stop"}]}\n\ndata: {"choices":[],"usage":{"prompt_tokens":2,"completion_tokens":3,"total_tokens":5}}\n\ndata: [DONE]\n\n', { status: 200, headers: { "content-type": "text/event-stream" } }), async (port) => {
    const output = await new Promise<string>((resolve, reject) => {
      streamRequest(port, (response) => {
        let value = "";
        response.setEncoding("utf8");
        response.on("data", (chunk) => { value += chunk; });
        response.on("end", () => resolve(value));
        response.on("error", reject);
      }).on("error", reject);
    });
    assert.match(output, /event: generation_started/);
    assert.match(output, /event: route_selected/);
    assert.match(output, /event: token_delta/);
    assert.match(output, /hello streamed/);
    assert.match(output, /event: usage/);
    assert.match(output, /"totalTokens":5/);
    assert.match(output, /event: generation_completed/);
    const ids=[...output.matchAll(/"generationId":"([^"]+)"/g)].map((match)=>match[1]);assert.ok(ids.length>=5);assert.equal(new Set(ids).size,1);assert.match(ids[0],/^[0-9a-f-]{36}$/);
  });
});

test("streaming creates and finalizes one server-owned generation",async()=>{const repository=new SqliteConversationRepository(":memory:");try{const workspace=await repository.ensureWorkspace("test-user"),conversation=await repository.create(workspace.id,"Persisted stream"),userMessageId=crypto.randomUUID(),assistantMessageId=crypto.randomUUID();await withStreamingServer(async()=>new Response('data: {"choices":[{"delta":{"content":"persisted token"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',{status:200,headers:{"content-type":"text/event-stream"}}),async(port)=>{await new Promise<void>((resolve,reject)=>{streamRequest(port,(response)=>{response.resume();response.on("end",resolve);response.on("error",reject);},{conversationId:conversation.id,userMessageId,assistantMessageId}).on("error",reject);});},repository);const loaded=await repository.load(workspace.id,conversation.id);assert.deepEqual(loaded?.messages.map((message)=>message.id),[userMessageId,assistantMessageId]);assert.equal(loaded?.messages[1].text,"persisted token");assert.equal(loaded?.messages[1].streamState,"complete");assert.equal(loaded?.generations?.length,1);assert.equal(loaded?.routeAttempts?.[0].status,"succeeded");}finally{repository.close();}});

test("per-user concurrency is enforced and the owner can cancel an active generation",async()=>{
  const previousConcurrency=process.env.FATE_CHAT_CONCURRENCY_PER_USER;process.env.FATE_CHAT_CONCURRENCY_PER_USER="1";let providerCancelled=false;
  await withStreamingServer(async()=>new Response(new ReadableStream<Uint8Array>({cancel(){providerCancelled=true;}}),{status:200,headers:{"content-type":"text/event-stream"}}),async(port)=>{
    await new Promise<void>((resolve,reject)=>{const first=streamRequest(port,(response)=>{let output="",initiated=false;response.setEncoding("utf8");response.on("data",(chunk)=>{output+=chunk;if(initiated||!/generation_started/.test(output))return;initiated=true;const generationId=response.headers["x-generation-id"];if(typeof generationId!=="string")return reject(new Error("Missing generation ID"));const second=streamRequest(port,(secondResponse)=>{assert.equal(secondResponse.statusCode,429);secondResponse.resume();secondResponse.on("end",()=>{const cancel=http.request({host:"127.0.0.1",port,path:`/api/chat/generations/${generationId}/cancel`,method:"POST"},(cancelResponse)=>{assert.equal(cancelResponse.statusCode,202);cancelResponse.resume();});cancel.on("error",reject);cancel.end();});});second.on("error",reject);});response.on("end",()=>{assert.match(output,/event: generation_cancelled/);resolve();});response.on("error",reject);});first.on("error",reject);});
    for(let attempt=0;attempt<50&&!providerCancelled;attempt+=1)await new Promise((resolve)=>setTimeout(resolve,20));assert.equal(providerCancelled,true);
  });
  previousConcurrency===undefined?delete process.env.FATE_CHAT_CONCURRENCY_PER_USER:process.env.FATE_CHAT_CONCURRENCY_PER_USER=previousConcurrency;
});

test("client disconnect aborts and cleans up the provider body", async () => {
  let providerCancelled = false;
  await withStreamingServer(async () => new Response(new ReadableStream<Uint8Array>({ cancel() { providerCancelled = true; } }), { status: 200, headers: { "content-type": "text/event-stream" } }), async (port) => {
    await new Promise<void>((resolve, reject) => {
      const request = streamRequest(port, (response) => {
        response.once("data", () => { response.destroy(); request.destroy(); resolve(); });
        response.on("error", () => resolve());
      });
      request.on("error", (error) => { if ((error as NodeJS.ErrnoException).code === "ECONNRESET") resolve(); else reject(error); });
    });
    for (let attempt = 0; attempt < 50 && !providerCancelled; attempt += 1) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(providerCancelled, true);
  });
});

test("POST /api/compare honors explicit accountIds and validates selection bounds", async () => {
  const previousJson = process.env.FATE_PROVIDER_ACCOUNTS_JSON;
  const previousGroq = process.env.GROQ_API_KEY;
  const previousGroqModel = process.env.GROQ_MODEL;
  const originalFetch = globalThis.fetch;

  delete process.env.GROQ_API_KEY;
  delete process.env.GROQ_MODEL;
  process.env.FATE_PROVIDER_ACCOUNTS_JSON = JSON.stringify([
    { id: "groq-fast", provider: "groq", apiKey: "gsk-test-1", model: "llama-3.1-8b-instant", priority: 10, enabled: true },
    { id: "groq-alt", provider: "groq", apiKey: "gsk-test-1", model: "allam-2-7b", priority: 20, enabled: true },
    { id: "nv-fast", provider: "nvidia", apiKey: "nvapi-test-1", model: "nvidia/nemotron-3.5-bolt-e4b", priority: 30, enabled: true },
  ]);

  globalThis.fetch = async (_input, init) => {
    const payload = JSON.parse(String(init?.body || "{}")) as { model?: string };
    return new Response(JSON.stringify({ choices: [{ message: { content: `compare:${payload.model}` } }] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  };

  const server = createApp({ auth: false }).listen(0);
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Test server did not bind to a TCP port");

  const postCompare = (payload: Record<string, unknown>) =>
    new Promise<{ status: number; body: Record<string, unknown> }>((resolve, reject) => {
      const body = JSON.stringify(payload);
      const req = http.request(
        {
          host: "127.0.0.1",
          port: address.port,
          path: "/api/compare",
          method: "POST",
          headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) },
        },
        (res) => {
          let raw = "";
          res.setEncoding("utf8");
          res.on("data", (chunk) => { raw += chunk; });
          res.on("end", () => resolve({ status: res.statusCode ?? 0, body: JSON.parse(raw) as Record<string, unknown> }));
        },
      );
      req.on("error", reject);
      req.end(body);
    });

  try {
    const picked = await postCompare({
      messages: [{ role: "user", content: "Compare two routes" }],
      accountIds: ["nv-fast", "groq-alt"],
    });
    assert.equal(picked.status, 200);
    const results = picked.body.results as Array<{ ok: boolean; accountId: string; model: string; text?: string }>;
    assert.equal(results.length, 2);
    assert.deepEqual(results.map((item) => item.accountId), ["nv-fast", "groq-alt"]);
    assert.deepEqual(results.map((item) => item.text), ["compare:nvidia/nemotron-3.5-bolt-e4b", "compare:allam-2-7b"]);

    const tooMany = await postCompare({
      messages: [{ role: "user", content: "Too many routes" }],
      accountIds: ["groq-fast", "groq-alt", "nv-fast", "extra-4"],
    });
    assert.equal(tooMany.status, 400);

    const unknown = await postCompare({
      messages: [{ role: "user", content: "Unknown route" }],
      accountIds: ["does-not-exist"],
    });
    assert.equal(unknown.status, 400);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    globalThis.fetch = originalFetch;
    if (previousJson === undefined) delete process.env.FATE_PROVIDER_ACCOUNTS_JSON;
    else process.env.FATE_PROVIDER_ACCOUNTS_JSON = previousJson;
    if (previousGroq === undefined) delete process.env.GROQ_API_KEY;
    else process.env.GROQ_API_KEY = previousGroq;
    if (previousGroqModel === undefined) delete process.env.GROQ_MODEL;
    else process.env.GROQ_MODEL = previousGroqModel;
  }
});

