import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { conversationMigrations } from "./conversation-migrations";
import { SqliteConversationRepository } from "./sqlite-conversations";

test("SQLite repository persists messages and complete route metadata without secret fields", async () => {
  const repository = new SqliteConversationRepository(":memory:");
  try {
    const workspace=await repository.ensureWorkspace("user-one");const conversation = await repository.create(workspace.id, "Persistence test");
    assert.match(conversation.id, /^[0-9a-f-]{36}$/);
    const createdAt = new Date().toISOString();
    const updated = await repository.replaceMessages(workspace.id, conversation.id, [
      { id: crypto.randomUUID(), role: "user", text: "hello", createdAt },
      { id: crypto.randomUUID(), role: "assistant", text: "world", createdAt, streamState: "complete", route: { provider: "openrouter", accountId: "route-one", model: "vendor/model", failedAttempts: 2, latencyMs: 321 } },
    ]);
    assert.equal(updated?.messages.length, 2);
    assert.deepEqual(updated?.messages[1].route, { provider: "openrouter", accountId: "route-one", model: "vendor/model", failedAttempts: 2, latencyMs: 321 });
    assert.equal(JSON.stringify(updated).includes("apiKey"), false);
    assert.equal((await repository.load(workspace.id, conversation.id))?.messages[1].text, "world");
  } finally { repository.close(); }
});

test("SQLite repository supports rename, content search, cursor pagination, and cascading delete", async () => {
  const repository = new SqliteConversationRepository(":memory:");
  try {
    const workspace=await repository.ensureWorkspace("user-one");const first = await repository.create(workspace.id, "First");
    const second = await repository.create(workspace.id, "Second");
    await repository.replaceMessages(workspace.id, first.id, [{ id: crypto.randomUUID(), role: "user", text: "needle in message", createdAt: new Date().toISOString() }]);
    assert.equal((await repository.rename(workspace.id, second.id, "Renamed"))?.title, "Renamed");
    const search = await repository.list(workspace.id, { limit: 10, search: "needle" });
    assert.deepEqual(search.items.map((item) => item.id), [first.id]);
    const pageOne = await repository.list(workspace.id, { limit: 1 });
    assert.equal(pageOne.items.length, 1);
    assert.ok(pageOne.nextCursor);
    const pageTwo = await repository.list(workspace.id, { limit: 1, cursor: pageOne.nextCursor! });
    assert.equal(pageTwo.items.length, 1);
    assert.notEqual(pageTwo.items[0].id, pageOne.items[0].id);
    assert.equal(await repository.delete(workspace.id, first.id), true);
    assert.equal(await repository.load(workspace.id, first.id), null);
  } finally { repository.close(); }
});

test("SQLite import generates new stable server IDs", async () => {
  const repository = new SqliteConversationRepository(":memory:");
  try {
    const workspace=await repository.ensureWorkspace("user-one");const result = await repository.import(workspace.id,crypto.randomUUID(), [{ title: "Browser import", messages: [{ role: "user", text: "migrated", streamState: "complete" }] }]);const [imported]=result.conversations;
    assert.match(imported.id, /^[0-9a-f-]{36}$/);
    assert.match(imported.messages[0].id, /^[0-9a-f-]{36}$/);
    assert.equal((await repository.load(workspace.id, imported.id))?.messages[0].text, "migrated");
  } finally { repository.close(); }
});

test("versioned migrations create the complete durable schema",async()=>{const repository=new SqliteConversationRepository(":memory:");try{assert.deepEqual(repository.migrationVersions(),[1,2,3,4,5,6]);assert.equal(repository.ready(),true);const tables=(repository.database.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{name:string}>).map((row)=>row.name);for(const table of ["workspaces","conversations","messages","generations","route_attempts","conversation_imports","conversation_schema_migrations"])assert.equal(tables.includes(table),true,table);}finally{repository.close();}});

test("migrates legacy DB with version 5 missing fallback_used and persists stream/messages cleanly", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "fate-conv-mig-"));
  const dbPath = path.join(dir, "legacy.sqlite");
  const legacyDb = new DatabaseSync(dbPath);
  try {
    legacyDb.exec("CREATE TABLE IF NOT EXISTS conversation_schema_migrations(version INTEGER PRIMARY KEY,applied_at TEXT NOT NULL)");
    for (const m of conversationMigrations.filter((item) => item.version <= 4)) {
      m.up(legacyDb);
      legacyDb.prepare("INSERT INTO conversation_schema_migrations(version,applied_at) VALUES(?,?)").run(m.version, new Date().toISOString());
    }
    // Simulate a prior v5 schema where only fallback_reason was added without fallback_used
    legacyDb.exec("ALTER TABLE messages ADD COLUMN fallback_reason TEXT");
    legacyDb.prepare("INSERT INTO conversation_schema_migrations(version,applied_at) VALUES(5,?)").run(new Date().toISOString());
  } finally {
    legacyDb.close();
  }

  const repository = new SqliteConversationRepository(dbPath);
  try {
    assert.equal(repository.ready(), true);
    const workspace = await repository.ensureWorkspace("user-mig");
    const conversation = await repository.create(workspace.id, "Legacy upgrade");
    const generationId = crypto.randomUUID();
    const userMessageId = crypto.randomUUID();
    const assistantMessageId = crypto.randomUUID();

    await repository.beginGeneration(workspace.id, {
      id: generationId,
      conversationId: conversation.id,
      userMessage: { id: userMessageId, content: "hi", createdAt: new Date().toISOString() },
      assistantMessageId,
      routingMode: "automatic",
    });
    await repository.finalizeGeneration(workspace.id, generationId, {
      status: "complete",
      text: "recovered reply",
      provider: "ollama",
      accountId: "ollama-local",
      model: "qwen2.5-coder:7b",
      latencyMs: 120,
      failedAttempts: 1,
      fallbackUsed: true,
      fallbackReason: "groq 429",
      completedAt: new Date().toISOString(),
    });

    const loaded = await repository.load(workspace.id, conversation.id);
    assert.equal(loaded?.messages[1].route?.fallbackUsed, true);
    assert.equal(loaded?.messages[1].route?.fallbackReason, "groq 429");
  } finally {
    repository.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 2, retryDelay: 20 }).catch(() => undefined);
  }
});

test("workspace isolation and ordered message pagination are enforced by the repository",async()=>{const repository=new SqliteConversationRepository(":memory:");try{const alice=await repository.ensureWorkspace("alice"),bob=await repository.ensureWorkspace("bob"),conversation=await repository.create(alice.id,"Many messages"),createdAt=new Date().toISOString();await repository.replaceMessages(alice.id,conversation.id,Array.from({length:120},(_,index)=>({id:crypto.randomUUID(),role:index%2?"assistant" as const:"user" as const,text:`message-${String(index).padStart(3,"0")}`,createdAt:new Date(Date.parse(createdAt)+index).toISOString(),streamState:"complete" as const})));assert.equal(await repository.load(bob.id,conversation.id),null);const newest=await repository.load(alice.id,conversation.id,{limit:50});assert.equal(newest?.messages[0].text,"message-070");assert.equal(newest?.messages.at(-1)?.text,"message-119");assert.ok(newest?.nextMessageCursor);const older=await repository.load(alice.id,conversation.id,{limit:50,cursor:newest!.nextMessageCursor!});assert.equal(older?.messages[0].text,"message-020");assert.equal(older?.messages.at(-1)?.text,"message-069");}finally{repository.close();}});

test("stream checkpoints, cancellation, route attempts, and completion are idempotent",async()=>{const repository=new SqliteConversationRepository(":memory:");try{const workspace=await repository.ensureWorkspace("stream-owner"),conversation=await repository.create(workspace.id,"Streaming"),generationId=crypto.randomUUID(),assistantMessageId=crypto.randomUUID();assert.ok(await repository.beginGeneration(workspace.id,{id:generationId,conversationId:conversation.id,userMessage:{id:crypto.randomUUID(),content:"hello",createdAt:new Date().toISOString()},assistantMessageId,routingMode:"manual",preferredAccountId:"route-one"}));await repository.checkpointGeneration(workspace.id,generationId,"partial");const startedAt=new Date().toISOString();await repository.recordRouteAttempt(workspace.id,generationId,{provider:"openai",accountId:"route-one",model:"model-one",position:1,status:"failed",errorCategory:"rate_limit",httpStatus:429,latencyMs:21,startedAt,completedAt:new Date().toISOString()});const completedAt=new Date().toISOString();assert.equal(await repository.finalizeGeneration(workspace.id,generationId,{status:"cancelled",text:"partial",provider:"openai",accountId:"route-one",model:"model-one",latencyMs:25,failedAttempts:1,completedAt}),true);assert.equal(await repository.finalizeGeneration(workspace.id,generationId,{status:"complete",text:"must not overwrite",failedAttempts:0,completedAt:new Date().toISOString()}),true);const loaded=await repository.load(workspace.id,conversation.id);const assistant=loaded?.messages.find((item)=>item.id===assistantMessageId);assert.equal(assistant?.text,"partial");assert.equal(assistant?.streamState,"cancelled");assert.equal(loaded?.generations?.[0].status,"cancelled");assert.equal(loaded?.routeAttempts?.[0].errorCategory,"rate_limit");assert.equal(JSON.stringify(loaded).includes("upstream body"),false);}finally{repository.close();}});

test("browser imports are idempotent and roll back atomically",async()=>{const repository=new SqliteConversationRepository(":memory:");try{const workspace=await repository.ensureWorkspace("import-owner"),importId=crypto.randomUUID(),items=[{title:"Imported once",messages:[{role:"user" as const,text:"safe",streamState:"complete" as const}]}];const first=await repository.import(workspace.id,importId,items),second=await repository.import(workspace.id,importId,items);assert.equal(first.conversations.length,1);assert.equal(second.duplicate,true);assert.equal((await repository.list(workspace.id,{limit:10,archived:"all"})).items.length,1);await assert.rejects(()=>repository.import(workspace.id,crypto.randomUUID(),[{title:"A".repeat(121),messages:[]},{title:"Should roll back",messages:[]}]),/CHECK constraint/);assert.equal((await repository.list(workspace.id,{limit:10,archived:"all"})).items.length,1);}finally{repository.close();}});
