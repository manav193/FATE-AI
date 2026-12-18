import type { DatabaseSync } from "node:sqlite";

interface Migration { version:number;up:(database:DatabaseSync)=>void }
function columns(database:DatabaseSync,table:string){return new Set((database.prepare(`PRAGMA table_info(${table})`).all() as Array<{name:string}>).map((column)=>column.name));}
function addColumn(database:DatabaseSync,table:string,name:string,declaration:string){if(!columns(database,table).has(name))database.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${declaration}`);}

export const conversationMigrations:Migration[]=[
  {version:1,up(database){database.exec(`
    CREATE TABLE IF NOT EXISTS workspaces(id TEXT PRIMARY KEY,owner_id TEXT NOT NULL UNIQUE,owner_user_id TEXT,name TEXT NOT NULL,slug TEXT,status TEXT NOT NULL DEFAULT 'active',created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS conversations(id TEXT PRIMARY KEY,user_id TEXT,workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,title TEXT NOT NULL CHECK(length(title) BETWEEN 1 AND 120),archived INTEGER NOT NULL DEFAULT 0,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,last_message_at TEXT);
    CREATE TABLE IF NOT EXISTS messages(id TEXT PRIMARY KEY,conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,ordinal INTEGER NOT NULL,role TEXT NOT NULL CHECK(role IN ('user','assistant')),content TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'complete',created_at TEXT NOT NULL,updated_at TEXT NOT NULL,provider TEXT,account_id TEXT,model TEXT,latency_ms INTEGER,failed_attempts INTEGER NOT NULL DEFAULT 0,is_error INTEGER NOT NULL DEFAULT 0,stream_state TEXT,recovery TEXT,generation_id TEXT,input_tokens INTEGER,output_tokens INTEGER,total_tokens INTEGER,reasoning_tokens INTEGER,finish_reason TEXT,UNIQUE(conversation_id,ordinal));
  `);}},
  {version:2,up(database){
    addColumn(database,"conversations","user_id","TEXT");addColumn(database,"conversations","workspace_id","TEXT REFERENCES workspaces(id) ON DELETE CASCADE");addColumn(database,"conversations","archived","INTEGER NOT NULL DEFAULT 0");addColumn(database,"conversations","last_message_at","TEXT");
    addColumn(database,"messages","status","TEXT NOT NULL DEFAULT 'complete'");addColumn(database,"messages","updated_at","TEXT");addColumn(database,"messages","generation_id","TEXT");addColumn(database,"messages","input_tokens","INTEGER");addColumn(database,"messages","output_tokens","INTEGER");addColumn(database,"messages","total_tokens","INTEGER");addColumn(database,"messages","reasoning_tokens","INTEGER");addColumn(database,"messages","finish_reason","TEXT");
    addColumn(database,"messages","stream_state","TEXT");database.exec("UPDATE messages SET updated_at=COALESCE(updated_at,created_at),status=COALESCE(stream_state,NULLIF(status,''),'complete');UPDATE conversations SET last_message_at=COALESCE(last_message_at,(SELECT MAX(created_at) FROM messages WHERE conversation_id=conversations.id));");
  }},
  {version:3,up(database){database.exec(`
    CREATE TABLE IF NOT EXISTS generations(id TEXT PRIMARY KEY,conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,assistant_message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,provider TEXT,account_id TEXT,model TEXT,routing_mode TEXT NOT NULL CHECK(routing_mode IN ('automatic','manual')),preferred_account_id TEXT,status TEXT NOT NULL,finish_reason TEXT,latency_ms INTEGER,input_tokens INTEGER,output_tokens INTEGER,reasoning_tokens INTEGER,failed_attempts INTEGER NOT NULL DEFAULT 0,created_at TEXT NOT NULL,completed_at TEXT,UNIQUE(assistant_message_id));
    CREATE TABLE IF NOT EXISTS route_attempts(id TEXT PRIMARY KEY,generation_id TEXT NOT NULL REFERENCES generations(id) ON DELETE CASCADE,provider TEXT NOT NULL,account_id TEXT NOT NULL,model TEXT NOT NULL,position INTEGER NOT NULL,status TEXT NOT NULL,error_category TEXT,http_status INTEGER,latency_ms INTEGER,started_at TEXT NOT NULL,completed_at TEXT,UNIQUE(generation_id,position));
    CREATE TABLE IF NOT EXISTS conversation_imports(id TEXT PRIMARY KEY,workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,external_id TEXT NOT NULL,conversation_count INTEGER NOT NULL,message_count INTEGER NOT NULL,created_at TEXT NOT NULL,UNIQUE(workspace_id,external_id));
    CREATE INDEX IF NOT EXISTS conversations_workspace_list_idx ON conversations(workspace_id,archived,last_message_at DESC,updated_at DESC,id DESC);
    CREATE INDEX IF NOT EXISTS conversations_workspace_title_idx ON conversations(workspace_id,title COLLATE NOCASE);
    CREATE INDEX IF NOT EXISTS messages_conversation_order_idx ON messages(conversation_id,ordinal);
    CREATE INDEX IF NOT EXISTS messages_content_idx ON messages(content);
    CREATE INDEX IF NOT EXISTS generations_conversation_idx ON generations(conversation_id,created_at DESC);
    CREATE INDEX IF NOT EXISTS generations_status_idx ON generations(status,created_at);
    CREATE INDEX IF NOT EXISTS route_attempts_generation_idx ON route_attempts(generation_id,position);
  `);}},
  {version:4,up(database){addColumn(database,"workspaces","owner_user_id","TEXT");addColumn(database,"workspaces","slug","TEXT");addColumn(database,"workspaces","status","TEXT NOT NULL DEFAULT 'active'");database.exec("UPDATE workspaces SET slug=COALESCE(slug,'workspace-'||substr(replace(id,'-',''),1,12));CREATE UNIQUE INDEX IF NOT EXISTS workspaces_slug_idx ON workspaces(slug) WHERE slug IS NOT NULL;");}},
  {version:5,up(database){addColumn(database,"messages","fallback_used","INTEGER");addColumn(database,"messages","fallback_reason","TEXT");}},
  {version:6,up(database){addColumn(database,"messages","fallback_used","INTEGER");addColumn(database,"messages","fallback_reason","TEXT");}},
];

export function applyConversationMigrations(database:DatabaseSync){database.exec("CREATE TABLE IF NOT EXISTS conversation_schema_migrations(version INTEGER PRIMARY KEY,applied_at TEXT NOT NULL)");const applied=new Set((database.prepare("SELECT version FROM conversation_schema_migrations").all() as Array<{version:number}>).map((row)=>row.version));for(const migration of conversationMigrations){if(applied.has(migration.version))continue;database.exec("BEGIN IMMEDIATE");try{migration.up(database);database.prepare("INSERT INTO conversation_schema_migrations(version,applied_at) VALUES(?,?)").run(migration.version,new Date().toISOString());database.exec("COMMIT");}catch(error){database.exec("ROLLBACK");throw error;}}return conversationMigrations.map((migration)=>migration.version);}
