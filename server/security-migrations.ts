import type { DatabaseSync } from "node:sqlite";

interface Migration { version:number;up:(database:DatabaseSync)=>void }
function tables(database:DatabaseSync){return new Set((database.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{name:string}>).map((row)=>row.name));}
function columns(database:DatabaseSync,table:string){if(!tables(database).has(table))return new Set<string>();return new Set((database.prepare(`PRAGMA table_info(${table})`).all() as Array<{name:string}>).map((row)=>row.name));}
function add(database:DatabaseSync,table:string,name:string,declaration:string){if(!columns(database,table).has(name))database.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${declaration}`);}

export const securityMigrations:Migration[]=[
  {version:1,up(database){database.exec(`
    CREATE TABLE IF NOT EXISTS users(id TEXT PRIMARY KEY,email TEXT NOT NULL UNIQUE COLLATE NOCASE,normalized_email TEXT,display_name TEXT NOT NULL,password_hash TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'active',email_verified_at TEXT,created_at TEXT NOT NULL,updated_at TEXT,last_login_at TEXT);
    CREATE TABLE IF NOT EXISTS workspaces(id TEXT PRIMARY KEY,owner_id TEXT NOT NULL UNIQUE,name TEXT NOT NULL,owner_user_id TEXT,slug TEXT,status TEXT NOT NULL DEFAULT 'active',created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY,user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,token_hash TEXT NOT NULL UNIQUE,csrf_token TEXT NOT NULL,active_workspace_id TEXT,user_agent_summary TEXT,ip_hash TEXT,created_at TEXT NOT NULL,last_seen_at TEXT,idle_expires_at TEXT,expires_at TEXT NOT NULL,revoked_at TEXT);
    CREATE TABLE IF NOT EXISTS workspace_members(id TEXT PRIMARY KEY,workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,role TEXT NOT NULL CHECK(role IN ('owner','admin','member','viewer')),created_at TEXT NOT NULL,UNIQUE(workspace_id,user_id));
    CREATE TABLE IF NOT EXISTS invitations(id TEXT PRIMARY KEY,workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,email TEXT NOT NULL,normalized_email TEXT NOT NULL,role TEXT NOT NULL CHECK(role IN ('admin','member','viewer')),token_hash TEXT NOT NULL UNIQUE,expires_at TEXT NOT NULL,accepted_at TEXT,revoked_at TEXT,created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS local_workspace_claims(id TEXT PRIMARY KEY,workspace_id TEXT NOT NULL UNIQUE REFERENCES workspaces(id) ON DELETE CASCADE,user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,claimed_at TEXT NOT NULL,UNIQUE(workspace_id,user_id));
    CREATE TABLE IF NOT EXISTS provider_accounts(id TEXT PRIMARY KEY,user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,workspace_id TEXT,provider TEXT NOT NULL,label TEXT NOT NULL,key_encrypted TEXT NOT NULL,key_masked TEXT NOT NULL,model TEXT NOT NULL,priority INTEGER NOT NULL,enabled INTEGER NOT NULL DEFAULT 1,base_url TEXT,health TEXT NOT NULL DEFAULT 'unknown',health_message TEXT,tested_at TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS provider_account_models(id TEXT PRIMARY KEY,user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,workspace_id TEXT,account_id TEXT NOT NULL REFERENCES provider_accounts(id) ON DELETE CASCADE,model_id TEXT NOT NULL,priority INTEGER NOT NULL,enabled INTEGER NOT NULL DEFAULT 1,created_at TEXT NOT NULL,UNIQUE(account_id,model_id));
    CREATE TABLE IF NOT EXISTS audit_events(id TEXT PRIMARY KEY,user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,actor_user_id TEXT,workspace_id TEXT,event_type TEXT NOT NULL,resource_type TEXT NOT NULL,resource_id TEXT,request_id TEXT,metadata_json TEXT NOT NULL DEFAULT '{}',created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS usage_events(id TEXT PRIMARY KEY,user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,workspace_id TEXT,request_id TEXT NOT NULL,kind TEXT NOT NULL,provider TEXT,model TEXT,account_id TEXT,conversation_id TEXT,agent_run_id TEXT,status TEXT NOT NULL,error_category TEXT,latency_ms INTEGER NOT NULL,input_tokens INTEGER,output_tokens INTEGER,total_tokens INTEGER,estimated_cost_usd REAL,pricing_verified INTEGER NOT NULL DEFAULT 0,failover_attempts INTEGER NOT NULL DEFAULT 0,created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS usage_limits(user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,workspace_id TEXT,daily_requests INTEGER,monthly_requests INTEGER,warning_percent INTEGER NOT NULL DEFAULT 80,updated_at TEXT NOT NULL,PRIMARY KEY(user_id));
    CREATE TABLE IF NOT EXISTS user_settings(user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,workspace_id TEXT,preferred_chat_account_id TEXT,preferred_coding_account_id TEXT,updated_at TEXT NOT NULL,PRIMARY KEY(user_id));
    CREATE INDEX IF NOT EXISTS workspace_members_user_idx ON workspace_members(user_id,workspace_id);
    CREATE INDEX IF NOT EXISTS invitations_email_idx ON invitations(normalized_email,expires_at);
  `);}},
  {version:2,up(database){
    add(database,"users","normalized_email","TEXT");add(database,"users","status","TEXT NOT NULL DEFAULT 'active'");add(database,"users","email_verified_at","TEXT");add(database,"users","updated_at","TEXT");add(database,"users","last_login_at","TEXT");
    add(database,"sessions","active_workspace_id","TEXT");add(database,"sessions","user_agent_summary","TEXT");add(database,"sessions","ip_hash","TEXT");add(database,"sessions","last_seen_at","TEXT");add(database,"sessions","idle_expires_at","TEXT");add(database,"sessions","revoked_at","TEXT");
    add(database,"workspaces","owner_user_id","TEXT");add(database,"workspaces","slug","TEXT");add(database,"workspaces","status","TEXT NOT NULL DEFAULT 'active'");
    database.exec("UPDATE users SET normalized_email=LOWER(TRIM(email)),updated_at=COALESCE(updated_at,created_at);UPDATE sessions SET last_seen_at=COALESCE(last_seen_at,created_at),idle_expires_at=COALESCE(idle_expires_at,expires_at);");
    database.exec("CREATE UNIQUE INDEX IF NOT EXISTS users_normalized_email_idx ON users(normalized_email);CREATE UNIQUE INDEX IF NOT EXISTS workspaces_slug_idx ON workspaces(slug) WHERE slug IS NOT NULL;CREATE INDEX IF NOT EXISTS sessions_user_active_idx ON sessions(user_id,revoked_at,expires_at);");
  }},
  {version:3,up(database){
    add(database,"provider_accounts","workspace_id","TEXT");add(database,"provider_account_models","workspace_id","TEXT");add(database,"audit_events","workspace_id","TEXT");add(database,"audit_events","actor_user_id","TEXT");add(database,"usage_events","workspace_id","TEXT");add(database,"usage_limits","workspace_id","TEXT");add(database,"user_settings","workspace_id","TEXT");
    database.exec(`
      UPDATE workspaces SET owner_user_id=NULL WHERE owner_user_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM users WHERE users.id=workspaces.owner_user_id);
      UPDATE workspaces SET owner_user_id=owner_id WHERE owner_user_id IS NULL AND EXISTS(SELECT 1 FROM users WHERE users.id=workspaces.owner_id);
      INSERT OR IGNORE INTO workspace_members(id,workspace_id,user_id,role,created_at) SELECT lower(hex(randomblob(16))),id,owner_user_id,'owner',created_at FROM workspaces WHERE owner_user_id IS NOT NULL AND EXISTS(SELECT 1 FROM users WHERE users.id=workspaces.owner_user_id);
      UPDATE workspaces SET slug=COALESCE(slug,'workspace-'||substr(replace(id,'-',''),1,12));
      UPDATE sessions SET active_workspace_id=COALESCE(active_workspace_id,(SELECT workspace_id FROM workspace_members WHERE user_id=sessions.user_id ORDER BY created_at LIMIT 1));
      UPDATE provider_accounts SET workspace_id=COALESCE(workspace_id,(SELECT workspace_id FROM workspace_members WHERE user_id=provider_accounts.user_id ORDER BY created_at LIMIT 1));
      UPDATE provider_account_models SET workspace_id=COALESCE(workspace_id,(SELECT workspace_id FROM provider_accounts WHERE id=provider_account_models.account_id));
      UPDATE usage_events SET workspace_id=COALESCE(workspace_id,(SELECT workspace_id FROM workspace_members WHERE user_id=usage_events.user_id ORDER BY created_at LIMIT 1));
      UPDATE audit_events SET actor_user_id=COALESCE(actor_user_id,user_id),workspace_id=COALESCE(workspace_id,(SELECT workspace_id FROM workspace_members WHERE user_id=audit_events.user_id ORDER BY created_at LIMIT 1));
    `);
    database.exec("CREATE INDEX IF NOT EXISTS provider_accounts_workspace_idx ON provider_accounts(workspace_id,enabled,priority);CREATE INDEX IF NOT EXISTS usage_workspace_time_idx ON usage_events(workspace_id,created_at DESC);CREATE INDEX IF NOT EXISTS audit_workspace_time_idx ON audit_events(workspace_id,created_at DESC);");
  }},
  {version:4,up(database){database.exec(`
    UPDATE workspaces SET owner_user_id=NULL WHERE owner_user_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM users WHERE users.id=workspaces.owner_user_id);
    UPDATE workspaces SET owner_user_id=owner_id WHERE owner_user_id IS NULL AND EXISTS(SELECT 1 FROM users WHERE users.id=workspaces.owner_id);
    INSERT OR IGNORE INTO workspace_members(id,workspace_id,user_id,role,created_at) SELECT lower(hex(randomblob(16))),id,owner_user_id,'owner',created_at FROM workspaces WHERE owner_user_id IS NOT NULL AND EXISTS(SELECT 1 FROM users WHERE users.id=workspaces.owner_user_id);
  `);}},
  {version:5,up(database){database.exec(`
    CREATE TABLE IF NOT EXISTS workspace_settings(
      workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      preferred_chat_account_id TEXT,
      preferred_coding_account_id TEXT,
      updated_at TEXT NOT NULL,
      PRIMARY KEY(workspace_id,user_id)
    );
    CREATE TABLE IF NOT EXISTS workspace_usage_limits(
      workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
      daily_requests INTEGER,
      monthly_requests INTEGER,
      warning_percent INTEGER NOT NULL DEFAULT 80,
      updated_by TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      updated_at TEXT NOT NULL
    );
    INSERT OR IGNORE INTO workspace_settings(workspace_id,user_id,preferred_chat_account_id,preferred_coding_account_id,updated_at)
      SELECT workspace_id,user_id,preferred_chat_account_id,preferred_coding_account_id,updated_at
      FROM user_settings WHERE workspace_id IS NOT NULL AND EXISTS(SELECT 1 FROM workspace_members WHERE workspace_members.workspace_id=user_settings.workspace_id AND workspace_members.user_id=user_settings.user_id);
    INSERT OR IGNORE INTO workspace_usage_limits(workspace_id,daily_requests,monthly_requests,warning_percent,updated_by,updated_at)
      SELECT workspace_id,daily_requests,monthly_requests,warning_percent,user_id,updated_at
      FROM usage_limits WHERE workspace_id IS NOT NULL AND EXISTS(SELECT 1 FROM workspace_members WHERE workspace_members.workspace_id=usage_limits.workspace_id AND workspace_members.user_id=usage_limits.user_id);
  `);}},
  {version:6,up(database){
    add(database,"provider_accounts","rpm_limit","INTEGER");
    add(database,"provider_accounts","rpd_limit","INTEGER");
    add(database,"provider_accounts","tpm_limit","INTEGER");
    database.exec(`
      CREATE TABLE IF NOT EXISTS provider_key_limits(
        key_id TEXT PRIMARY KEY,
        workspace_id TEXT,
        provider TEXT NOT NULL,
        label TEXT NOT NULL,
        masked_key TEXT NOT NULL,
        rpm_limit INTEGER,
        rpd_limit INTEGER,
        tpm_limit INTEGER,
        header_limit_requests INTEGER,
        header_remaining_requests INTEGER,
        header_reset_requests_at TEXT,
        header_limit_tokens INTEGER,
        header_remaining_tokens INTEGER,
        header_reset_tokens_at TEXT,
        retry_after_ms INTEGER,
        cooldown_until TEXT,
        cooldown_reason TEXT,
        last_error TEXT,
        last_error_status INTEGER,
        last_error_at TEXT,
        consecutive_failures INTEGER NOT NULL DEFAULT 0,
        live_limit REAL,
        live_remaining REAL,
        live_usage REAL,
        live_usage_daily REAL,
        live_is_free_tier INTEGER,
        live_rate_limit_requests INTEGER,
        live_rate_limit_interval TEXT,
        live_fetched_at TEXT,
        last_used_at TEXT,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS provider_key_usage_buckets(
        key_id TEXT NOT NULL,
        workspace_id TEXT,
        bucket_type TEXT NOT NULL CHECK(bucket_type IN ('minute','day')),
        bucket_key TEXT NOT NULL,
        requests INTEGER NOT NULL DEFAULT 0,
        successes INTEGER NOT NULL DEFAULT 0,
        failures INTEGER NOT NULL DEFAULT 0,
        prompt_tokens INTEGER NOT NULL DEFAULT 0,
        completion_tokens INTEGER NOT NULL DEFAULT 0,
        total_tokens INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL,
        PRIMARY KEY(key_id,bucket_type,bucket_key)
      );
      CREATE INDEX IF NOT EXISTS provider_key_limits_workspace_idx ON provider_key_limits(workspace_id,provider);
      CREATE INDEX IF NOT EXISTS provider_key_buckets_lookup_idx ON provider_key_usage_buckets(workspace_id,bucket_type,bucket_key);
    `);
  }},
  {version:7,up(database){
    database.exec(`
      CREATE TABLE IF NOT EXISTS blocked_paid_models(
        block_key TEXT PRIMARY KEY,
        provider TEXT NOT NULL,
        key_id TEXT,
        model_id TEXT NOT NULL,
        reason TEXT NOT NULL,
        status_code INTEGER,
        blocked_at TEXT NOT NULL,
        expires_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS blocked_paid_models_expires_idx ON blocked_paid_models(expires_at);
    `);
  }},
  {version:8,up(database){
    const columns=database.prepare("PRAGMA table_info(blocked_paid_models)").all() as Array<{name:string}>;
    if(!columns.some((col)=>col.name==="block_type")){
      database.exec("ALTER TABLE blocked_paid_models ADD COLUMN block_type TEXT NOT NULL DEFAULT 'paid'");
    }
    database.exec("CREATE INDEX IF NOT EXISTS blocked_paid_models_type_idx ON blocked_paid_models(block_type,expires_at)");
  }},
];

export function applySecurityMigrations(database:DatabaseSync){database.exec("CREATE TABLE IF NOT EXISTS security_schema_migrations(version INTEGER PRIMARY KEY,applied_at TEXT NOT NULL)");const applied=new Set((database.prepare("SELECT version FROM security_schema_migrations").all() as Array<{version:number}>).map((row)=>row.version));for(const migration of securityMigrations){if(applied.has(migration.version))continue;database.exec("BEGIN IMMEDIATE");try{migration.up(database);database.prepare("INSERT INTO security_schema_migrations(version,applied_at) VALUES(?,?)").run(migration.version,new Date().toISOString());database.exec("COMMIT");}catch(error){database.exec("ROLLBACK");throw error;}}return securityMigrations.map((item)=>item.version);}
