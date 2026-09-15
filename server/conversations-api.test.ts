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
