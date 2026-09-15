import assert from "node:assert/strict";
import test from "node:test";
import { conversationTitle, normalizeLegacyConversations, recoverOrphanedStream } from "./conversations-api.js";

test("legacy migration keeps chat metadata while dropping unknown secret-shaped fields", () => {
  const normalized = normalizeLegacyConversations([{ title: " Legacy ", createdAt: 1_700_000_000_000, apiKey: "drop-me", messages: [{ id: "old", role: "assistant", text: "hello", token: "drop-me", route: { provider: "openrouter", accountId: "route", model: "model", failedAttempts: 1, latencyMs: 45 } }] }]);
  assert.equal(normalized[0].title, "Legacy");
  assert.equal(normalized[0].messages[0].text, "hello");
  assert.equal(normalized[0].messages[0].route?.latencyMs, 45);
  assert.equal(JSON.stringify(normalized).includes("drop-me"), false);
});

test("legacy migration rejects malformed messages and caps input", () => {
  const normalized = normalizeLegacyConversations([{ title: "Valid", messages: [{ role: "tool", text: "no" }, { role: "user", text: "yes" }] }, null]);
  assert.equal(normalized.length, 1);
  assert.deepEqual(normalized[0].messages, [{ role: "user", text: "yes" }]);
});

test("automatic titles never overwrite an explicit rename", () => {
  const messages = [{ role: "user" as const, text: "First durable prompt" }];
  assert.equal(conversationTitle("New conversation", messages), "First durable prompt");
  assert.equal(conversationTitle("My renamed chat", messages), "My renamed chat");
});

test("a persisted streaming placeholder becomes an honest interrupted message on reload", () => {
  const conversation = recoverOrphanedStream({ id: crypto.randomUUID(), title: "Chat", createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), messages: [{ id: crypto.randomUUID(), role: "assistant", text: "partial", createdAt: new Date().toISOString(), streamState: "streaming" }] });
  assert.equal(conversation.messages[0].streamState, "interrupted");
  assert.equal(conversation.messages[0].error, true);
  assert.match(conversation.messages[0].recovery ?? "", /previous browser session/);
});
