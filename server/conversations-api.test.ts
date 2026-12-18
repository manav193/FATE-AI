import assert from "node:assert/strict";
import test from "node:test";
import type { Server } from "node:http";
import { createApp } from "./app";
import type { ConversationRepository } from "./conversations";
import { SqliteConversationRepository } from "./sqlite-conversations";

async function withApi(repository: ConversationRepository, run: (baseUrl: string) => Promise<void>) {
  const server = createApp({ conversations: repository }).listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const address = (server as Server).address();
  if (!address || typeof address === "string") throw new Error("API test server did not bind");
  try { await run(`http://127.0.0.1:${address.port}`); }
  finally { await new Promise<void>((resolve) => server.close(() => resolve())); repository.close?.(); }
}

test("conversation API creates, saves, loads, renames, searches, paginates, and deletes", async () => {
  await withApi(new SqliteConversationRepository(":memory:"), async (baseUrl) => {
    const createdResponse = await fetch(`${baseUrl}/api/conversations`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ title: "API conversation" }) });
    assert.equal(createdResponse.status, 201);
    const created = await createdResponse.json() as { conversation: { id: string } };
    const messageId = crypto.randomUUID();
    const generationId=crypto.randomUUID();const saveResponse = await fetch(`${baseUrl}/api/conversations/${created.conversation.id}/messages`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ title: "Automatic title", messages: [{ id: messageId, role: "assistant", text: "searchable answer", createdAt: new Date().toISOString(), streamState: "complete",generationId,usage:{inputTokens:2,outputTokens:3,totalTokens:5},finishReason:"stop", route: { provider: "groq", accountId: "groq-one", model: "model-one", failedAttempts: 1, latencyMs: 88 } }] }) });
    assert.equal(saveResponse.status, 200);
    const loadedResponse = await fetch(`${baseUrl}/api/conversations/${created.conversation.id}`);
    const loaded = await loadedResponse.json() as { conversation: { title: string; messages: Array<{ route?: { latencyMs?: number };generationId?:string;usage?:{totalTokens?:number};finishReason?:string }> } };
    assert.equal(loaded.conversation.title, "Automatic title");
    assert.equal(loaded.conversation.messages[0].route?.latencyMs, 88);
    assert.equal(loaded.conversation.messages[0].generationId,generationId);assert.equal(loaded.conversation.messages[0].usage?.totalTokens,5);assert.equal(loaded.conversation.messages[0].finishReason,"stop");
    assert.equal((await fetch(`${baseUrl}/api/conversations/${created.conversation.id}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ title: "Renamed title" }) })).status, 200);
    const search = await (await fetch(`${baseUrl}/api/conversations/search?q=searchable&limit=10`)).json() as { items: Array<{ id: string }> };
    assert.deepEqual(search.items.map((item) => item.id), [created.conversation.id]);
    await fetch(`${baseUrl}/api/conversations`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ title: "Second" }) });
    const firstPage = await (await fetch(`${baseUrl}/api/conversations?limit=1`)).json() as { items: unknown[]; nextCursor: string };
    assert.equal(firstPage.items.length, 1);
    assert.ok(firstPage.nextCursor);
    const importId=crypto.randomUUID();
    const importedResponse = await fetch(`${baseUrl}/api/conversations/import`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({importId, conversations: [{ title: "Browser history", messages: [{ role: "user", text: "imported safely" }] }] }) });
    assert.equal(importedResponse.status, 201);
    const imported = await importedResponse.json() as { conversations: Array<{ id: string; messages: Array<{ id: string }> }> };
    assert.match(imported.conversations[0].id, /^[0-9a-f-]{36}$/);
    assert.match(imported.conversations[0].messages[0].id, /^[0-9a-f-]{36}$/);
    const replayResponse=await fetch(`${baseUrl}/api/conversations/import`,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({importId,conversations:[{title:"Browser history",messages:[{role:"user",text:"imported safely"}]}]})});
    assert.equal(replayResponse.status,200);
    assert.deepEqual(await replayResponse.json(),{imported:0,conversations:[],duplicate:true});
    const archivedResponse=await fetch(`${baseUrl}/api/conversations/${created.conversation.id}/archive`,{method:"PATCH",headers:{"content-type":"application/json"},body:JSON.stringify({archived:true})});
    assert.equal(archivedResponse.status,200);
    const activePage=await(await fetch(`${baseUrl}/api/conversations?archived=false`)).json() as {items:Array<{id:string}>};
    assert.equal(activePage.items.some((item)=>item.id===created.conversation.id),false);
    const archivedPage=await(await fetch(`${baseUrl}/api/conversations?archived=true`)).json() as {items:Array<{id:string}>};
    assert.equal(archivedPage.items.some((item)=>item.id===created.conversation.id),true);
    const exportedResponse=await fetch(`${baseUrl}/api/conversations/${created.conversation.id}/export`);
    assert.equal(exportedResponse.status,200);
    const exported=await exportedResponse.json() as {providerLogNotice:string;conversation:{messages:Array<Record<string,unknown>>}};
    assert.match(exported.providerLogNotice,/provider/i);
    assert.equal(JSON.stringify(exported).includes("apiKey"),false);
    assert.equal((await fetch(`${baseUrl}/api/conversations/${created.conversation.id}`, { method: "DELETE" })).status, 204);
    assert.equal((await fetch(`${baseUrl}/api/conversations/${created.conversation.id}`)).status, 404);
  });
});

test("conversation API rejects invalid IDs, unexpected secret fields, and unsafe pagination", async () => {
  await withApi(new SqliteConversationRepository(":memory:"), async (baseUrl) => {
    assert.equal((await fetch(`${baseUrl}/api/conversations/not-an-id`)).status, 400);
    const created = await (await fetch(`${baseUrl}/api/conversations`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" })).json() as { conversation: { id: string } };
    const response = await fetch(`${baseUrl}/api/conversations/${created.conversation.id}/messages`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ messages: [{ id: crypto.randomUUID(), role: "user", text: "hello", createdAt: new Date().toISOString(), apiKey: "must-not-store" }] }) });
    assert.equal(response.status, 400);
    const unsafeImport = await fetch(`${baseUrl}/api/conversations/import`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({importId:crypto.randomUUID(), conversations: [{ title: "Unsafe", messages: [{ role: "user", text: "hello", apiKey: "must-not-store" }] }] }) });
    assert.equal(unsafeImport.status, 400);
    assert.equal((await fetch(`${baseUrl}/api/conversations?limit=1000`)).status, 400);
    assert.equal((await fetch(`${baseUrl}/api/conversations?cursor=invalid`)).status, 400);
  });
});

test("conversation API returns an honest database error", async () => {
  const unavailable = new Proxy({}, { get: (_target, property) => property === "close" ? () => undefined : async () => { throw new Error("database path is unavailable"); } }) as ConversationRepository;
  await withApi(unavailable, async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/conversations`);
    assert.equal(response.status, 503);
    assert.deepEqual(await response.json(), { error: "Conversation database unavailable" });
  });
});

test("PUT /api/conversations/:id/messages persists updatedAt and fallback metadata cleanly", async () => {
  await withApi(new SqliteConversationRepository(":memory:"), async (baseUrl) => {
    const created = await (await fetch(`${baseUrl}/api/conversations`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: "Fallback persistence" }),
    })).json() as { conversation: { id: string } };

    const msg1Id = crypto.randomUUID();
    const msg2Id = crypto.randomUUID();
    const t0 = new Date().toISOString();
    const firstSave = await fetch(`${baseUrl}/api/conversations/${created.conversation.id}/messages`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        messages: [
          { id: msg1Id, role: "user", text: "hi", createdAt: t0 },
          {
            id: msg2Id,
            role: "assistant",
            text: "hello from fallback",
            createdAt: t0,
            streamState: "complete",
            route: {
              provider: "ollama",
              accountId: "ollama-local",
              model: "qwen2.5-coder:7b",
              failedAttempts: 2,
              fallbackUsed: true,
              fallbackReason: "cloudflare model_unavailable (+1 more)",
              latencyMs: 320,
            },
          },
        ],
      }),
    });
    assert.equal(firstSave.status, 200);
    const saved = await firstSave.json() as {
      conversation: { messages: Array<{ id: string; updatedAt?: string; route?: { fallbackUsed?: boolean; fallbackReason?: string } }> };
    };
    assert.equal(saved.conversation.messages[1].route?.fallbackUsed, true);
    assert.equal(saved.conversation.messages[1].route?.fallbackReason, "cloudflare model_unavailable (+1 more)");
    assert.ok(saved.conversation.messages[1].updatedAt);

    // Re-saving reloaded messages (including updatedAt and null fallbackReason) must still return 200
    const resaved = await fetch(`${baseUrl}/api/conversations/${created.conversation.id}/messages`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        messages: saved.conversation.messages.map((m) => ({
          ...m,
          ...(m.route ? { route: { ...m.route, fallbackReason: m.route.fallbackReason ?? null } } : {}),
        })),
      }),
    });
    assert.equal(resaved.status, 200);

    // Unexpected unknown route fields remain strictly rejected
    const badRoute = await fetch(`${baseUrl}/api/conversations/${created.conversation.id}/messages`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        messages: [
          {
            id: crypto.randomUUID(),
            role: "assistant",
            text: "bad",
            createdAt: t0,
            route: { provider: "groq", accountId: "a", model: "m", failedAttempts: 0, apiKey: "leak" },
          },
        ],
      }),
    });
    assert.equal(badRoute.status, 400);
  });
});
