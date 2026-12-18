import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {mkdir,mkdtemp,rm,writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import path from "node:path";
import test from "node:test";
import type {Server} from "node:http";
import {createApp} from "./app";
import {databaseFilePath} from "./config";
import {resetUnifiedModelCatalogCacheForTests} from "./model-catalog";
import {providerOptions,routingAccounts} from "./model-routing";
import {resetOpenRouterModelCacheForTests} from "./openrouter-models";
import {SecurityStore,validateProviderBaseUrl} from "./security-store";
import {configuredCorsOrigins,cookieOptions,trustProxySetting} from "./security";
import {SqliteConversationRepository} from "./sqlite-conversations";

interface Client{cookie:string;csrf:string;userId:string;workspaceId:string;request:(path:string,init?:RequestInit)=>Promise<Response>}
function cookie(response:Response){return response.headers.get("set-cookie")?.split(";",1)[0]||"";}
async function register(baseUrl:string,email:string):Promise<Client>{const response=await fetch(baseUrl+"/api/auth/register",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({email,password:"correct horse battery staple",displayName:email.split("@")[0]})});assert.equal(response.status,201);const body=await response.json() as {user:{id:string};workspace:{id:string};csrfToken:string};const value=cookie(response);return{cookie:value,csrf:body.csrfToken,userId:body.user.id,workspaceId:body.workspace.id,request:(route,init={})=>{const headers=new Headers(init.headers);headers.set("cookie",value);if(!["GET","HEAD"].includes((init.method||"GET").toUpperCase()))headers.set("x-csrf-token",body.csrfToken);return fetch(baseUrl+route,{...init,headers});}};}
async function withApi(run:(baseUrl:string,store:SecurityStore)=>Promise<void>,options:{filename?:string;loginLimit?:string}={}){const previousKey=process.env.FATE_MASTER_ENCRYPTION_KEY,previousLimit=process.env.FATE_LOGIN_RATE_LIMIT;process.env.FATE_MASTER_ENCRYPTION_KEY=Buffer.alloc(32,7).toString("base64");if(options.loginLimit)process.env.FATE_LOGIN_RATE_LIMIT=options.loginLimit;const filename=options.filename??":memory:",store=new SecurityStore(filename),conversations=new SqliteConversationRepository(filename),server=createApp({security:store,conversations,auth:true}).listen(0,"127.0.0.1");await new Promise<void>((resolve)=>server.once("listening",resolve));const address=(server as Server).address();if(!address||typeof address==="string")throw new Error("No test port");try{await run(`http://127.0.0.1:${address.port}`,store);}finally{await new Promise<void>((resolve)=>server.close(()=>resolve()));store.close();conversations.close();previousKey===undefined?delete process.env.FATE_MASTER_ENCRYPTION_KEY:process.env.FATE_MASTER_ENCRYPTION_KEY=previousKey;previousLimit===undefined?delete process.env.FATE_LOGIN_RATE_LIMIT:process.env.FATE_LOGIN_RATE_LIMIT=previousLimit;}}

test("registration normalizes unique email and stores an Argon2id hash",()=>{const store=new SecurityStore(":memory:");try{const user=store.createUser(" Person@Example.COM "," Person ","correct horse battery staple");assert.equal(user.email,"person@example.com");assert.match(store.passwordHashForUser(user.id)||"",/^argon2id\$/);assert.equal(store.passwordHashForUser(user.id)?.includes("correct horse"),false);assert.throws(()=>store.createUser("person@example.com","Other","correct horse battery staple"));assert.deepEqual(store.migrationVersions(),[1,2,3,4,5,6,7,8]);}finally{store.close();}});

test("secure-cookie override is honored outside production",()=>{const previous=process.env.FATE_COOKIE_SECURE;process.env.FATE_COOKIE_SECURE="true";try{assert.equal(cookieOptions().secure,true);assert.equal(cookieOptions().httpOnly,true);assert.equal(cookieOptions().sameSite,"strict");}finally{previous===undefined?delete process.env.FATE_COOKIE_SECURE:process.env.FATE_COOKIE_SECURE=previous;}});

test("login errors are generic, sessions are hashed, CSRF is required, and cookies are hardened",async()=>withApi(async(baseUrl,store)=>{const client=await register(baseUrl,"secure@example.com");const header=(await fetch(baseUrl+"/api/auth/login",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({email:"secure@example.com",password:"correct horse battery staple"})})).headers.get("set-cookie")||"";assert.match(header,/HttpOnly/i);assert.match(header,/SameSite=Strict/i);const invalid=await fetch(baseUrl+"/api/auth/login",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({email:"missing@example.com",password:"incorrect password value"})});assert.equal(invalid.status,401);assert.deepEqual(await invalid.json(),{error:"Invalid email or password"});assert.equal((await fetch(baseUrl+"/api/conversations",{method:"POST",headers:{cookie:client.cookie,"content-type":"application/json"},body:"{}"})).status,403);const row=store.database.prepare("SELECT token_hash FROM sessions LIMIT 1").get() as {token_hash:string};assert.equal(client.cookie.includes(row.token_hash),false);assert.equal(JSON.stringify(store.database.prepare("SELECT * FROM sessions").all()).includes(client.cookie.split("=")[1]),false);}));

test("JSON mutation endpoints reject ambiguous content types",async()=>withApi(async(baseUrl)=>{const response=await fetch(baseUrl+"/api/auth/register",{method:"POST",headers:{"content-type":"text/plain"},body:"not-json"});assert.equal(response.status,415);assert.match((await response.json() as {error:string}).error,/Content-Type/);}));

test("sessions expire, revoke, rotate after password change, and expose safe device summaries",async()=>withApi(async(baseUrl,store)=>{const client=await register(baseUrl,"sessions@example.com");const second=await fetch(baseUrl+"/api/auth/login",{method:"POST",headers:{"content-type":"application/json","user-agent":"TestBrowser/1.0"},body:JSON.stringify({email:"sessions@example.com",password:"correct horse battery staple"})}),secondBody=await second.json() as {csrfToken:string};const secondCookie=cookie(second),sessions=await(await client.request("/api/auth/sessions")).json() as {sessions:Array<{id:string;device:string;current:boolean}>};assert.equal(sessions.sessions.length,2);assert.equal(JSON.stringify(sessions).includes(secondCookie),false);const other=sessions.sessions.find((item)=>!item.current)!;assert.equal((await client.request(`/api/auth/sessions/${other.id}`,{method:"DELETE"})).status,204);assert.equal((await fetch(baseUrl+"/api/auth/session",{headers:{cookie:secondCookie}})).status,401);const changed=await client.request("/api/auth/password",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({currentPassword:"correct horse battery staple",newPassword:"a much newer correct password"})});assert.equal(changed.status,200);const newCookie=cookie(changed);assert.notEqual(newCookie,client.cookie);assert.equal((await fetch(baseUrl+"/api/auth/session",{headers:{cookie:client.cookie}})).status,401);const active=store.database.prepare("SELECT id FROM sessions WHERE revoked_at IS NULL ORDER BY created_at DESC LIMIT 1").get() as {id:string};store.database.prepare("UPDATE sessions SET idle_expires_at=? WHERE id=?").run(new Date(Date.now()-1000).toISOString(),active.id);assert.equal((await fetch(baseUrl+"/api/auth/session",{headers:{cookie:newCookie}})).status,401);void secondBody;}));

test("session refresh rotates the opaque token and invalidates the prior session",async()=>withApi(async(baseUrl)=>{const client=await register(baseUrl,"refresh@example.com"),response=await client.request("/api/auth/session/refresh",{method:"POST",headers:{"content-type":"application/json"},body:"{}"});assert.equal(response.status,200);const rotated=cookie(response),body=await response.json() as {csrfToken:string};assert.notEqual(rotated,client.cookie);assert.notEqual(body.csrfToken,client.csrf);assert.equal((await fetch(baseUrl+"/api/auth/session",{headers:{cookie:client.cookie}})).status,401);assert.equal((await fetch(baseUrl+"/api/auth/session",{headers:{cookie:rotated}})).status,200);}));

test("login attempts are independently rate limited with Retry-After",async()=>withApi(async(baseUrl)=>{for(let index=0;index<2;index++)assert.equal((await fetch(baseUrl+"/api/auth/login",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({email:"rate@example.com",password:"wrong password value"})})).status,401);const limited=await fetch(baseUrl+"/api/auth/login",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({email:"rate@example.com",password:"wrong password value"})});assert.equal(limited.status,429);assert.ok(Number(limited.headers.get("retry-after"))>0);},{loginLimit:"2"}));

test("workspace roles allow viewer reads but block credentials, escalation, and removing the final owner",async()=>withApi(async(baseUrl,store)=>{const alice=await register(baseUrl,"alice@example.com"),bob=await register(baseUrl,"bob@example.com");const invitation=await alice.request(`/api/workspaces/${alice.workspaceId}/invitations`,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({email:"bob@example.com",role:"viewer"})});assert.equal(invitation.status,201);const inviteBody=await invitation.json() as {invitation:{developmentAcceptToken:string}};assert.equal((await bob.request("/api/invitations/accept",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({token:inviteBody.invitation.developmentAcceptToken})})).status,200);const switched=await bob.request(`/api/workspaces/${alice.workspaceId}/switch`,{method:"POST",headers:{"content-type":"application/json"},body:"{}"}),switchBody=await switched.json() as {workspace:{id:string}};assert.equal(switchBody.workspace.id,alice.workspaceId);assert.equal((await bob.request("/api/vault/accounts",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({provider:"openai",label:"forbidden",apiKey:"sk-forbidden-secret-key",model:"gpt-test",priority:1,enabled:true})})).status,403);const conversation=await alice.request("/api/conversations",{method:"POST",headers:{"content-type":"application/json"},body:"{}"}),conversationId=((await conversation.json()) as {conversation:{id:string}}).conversation.id;assert.equal((await bob.request(`/api/conversations/${conversationId}`)).status,200);const members=store.members(alice.userId,alice.workspaceId),owner=members.find((item)=>item.userId===alice.userId)!;assert.throws(()=>store.changeMemberRole(alice.userId,alice.workspaceId,owner.id,"admin"),/at least one owner/);assert.throws(()=>store.removeMember(alice.userId,alice.workspaceId,owner.id),/at least one owner/);}));

test("cross-workspace conversation IDs are rejected",async()=>withApi(async(baseUrl)=>{const alice=await register(baseUrl,"isolation-alice@example.com"),bob=await register(baseUrl,"isolation-bob@example.com"),created=await alice.request("/api/workspaces",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({name:"Private project"})}),workspace=(await created.json() as {workspace:{id:string}}).workspace;await alice.request(`/api/workspaces/${workspace.id}/switch`,{method:"POST",headers:{"content-type":"application/json"},body:"{}"});const response=await alice.request("/api/conversations",{method:"POST",headers:{"content-type":"application/json"},body:"{}"}),conversation=(await response.json() as {conversation:{id:string}}).conversation;assert.equal((await bob.request(`/api/conversations/${conversation.id}`)).status,404);}));

test("another authenticated user cannot cancel an active generation",async()=>withApi(async(baseUrl,store)=>{const alice=await register(baseUrl,"generation-alice@example.com"),bob=await register(baseUrl,"generation-bob@example.com");store.createAccount(alice.userId,alice.workspaceId,{provider:"groq",label:"Test stream",apiKey:"gsk-test-stream-key",model:"test-model",priority:0,enabled:true});const originalFetch=globalThis.fetch;let providerCancelled=false;globalThis.fetch=async(input,init)=>{const url=typeof input==="string"?input:input instanceof URL?input.href:input.url;if(url.startsWith(baseUrl))return originalFetch(input,init);return new Response(new ReadableStream<Uint8Array>({cancel(){providerCancelled=true;}}),{status:200,headers:{"content-type":"text/event-stream"}});};try{const stream=await alice.request("/api/chat/stream",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({messages:[{role:"user",content:"hold this stream"}]})}),generationId=stream.headers.get("x-generation-id");assert.equal(stream.status,200);assert.ok(generationId);assert.equal((await bob.request(`/api/chat/generations/${generationId}/cancel`,{method:"POST",headers:{"content-type":"application/json"},body:"{}"})).status,404);assert.equal((await alice.request(`/api/chat/generations/${generationId}/cancel`,{method:"POST",headers:{"content-type":"application/json"},body:"{}"})).status,202);await stream.text();assert.equal(providerCancelled,true);}finally{globalThis.fetch=originalFetch;}}));

test("invitations enforce recipient identity, expiration, and transactional acceptance",()=>{const store=new SecurityStore(":memory:");try{const owner=store.createUser("owner@example.com","Owner","correct horse battery staple"),guest=store.createUser("guest@example.com","Guest","correct horse battery staple"),workspace=store.listWorkspaces(owner.id)[0],created=store.createInvitation(owner.id,workspace.id,"guest@example.com","member",60_000);assert.throws(()=>store.acceptInvitation(owner.id,created.token),/invalid or expired/);store.database.prepare("UPDATE invitations SET expires_at=? WHERE id=?").run(new Date(Date.now()-1000).toISOString(),created.invitation.id);assert.throws(()=>store.acceptInvitation(guest.id,created.token),/invalid or expired/);assert.equal(store.listWorkspaces(guest.id).some((item)=>item.id===workspace.id),false);}finally{store.close();}});

test("local workspace claim is explicit, idempotent, and preserves rows",async()=>{const directory=await mkdtemp(path.join(tmpdir(),"fate-claim-")),filename=path.join(directory,"test.sqlite"),conversations=new SqliteConversationRepository(filename);try{const local=await conversations.ensureWorkspace("legacy-local","Local workspace"),conversation=await conversations.create(local.id,"Preserve me");await conversations.appendMessage(local.id,conversation.id,{id:crypto.randomUUID(),role:"user",text:"keep this",createdAt:new Date().toISOString()});const store=new SecurityStore(filename);try{const user=store.createUser("claim@example.com","Claim","correct horse battery staple"),preview=store.localWorkspacePreview(user.id);assert.equal(preview?.conversations,1);assert.equal(preview?.messages,1);const claimed=store.claimLocalWorkspace(user.id,preview!.workspaceId),again=store.claimLocalWorkspace(user.id,preview!.workspaceId);assert.equal(claimed.id,local.id);assert.equal(again.id,local.id);assert.equal((await conversations.load(local.id,conversation.id))?.messages[0].text,"keep this");}finally{store.close();}}finally{conversations.close();await rm(directory,{recursive:true,force:true,maxRetries:2,retryDelay:20}).catch(()=>undefined);}});

test("provider credentials are encrypted and isolated by workspace",()=>{const previous=process.env.FATE_MASTER_ENCRYPTION_KEY;process.env.FATE_MASTER_ENCRYPTION_KEY=Buffer.alloc(32,9).toString("base64");const store=new SecurityStore(":memory:");try{const alice=store.createUser("vault@example.com","Vault","correct horse battery staple"),workspace=store.listWorkspaces(alice.id)[0],other=store.createWorkspace(alice.id,"Other"),key="sk-super-secret-provider-key",account=store.createAccount(alice.id,workspace.id,{provider:"openai",label:"Primary",apiKey:key,model:"gpt-test",priority:1,enabled:true});assert.equal(JSON.stringify(account).includes(key),false);assert.equal(JSON.stringify(store.listAccounts(alice.id,other.id)).includes(account.id),false);assert.equal(store.accountForUser(alice.id,other.id,account.id),null);assert.equal(JSON.stringify(store.database.prepare("SELECT * FROM audit_events").all()).includes(key),false);assert.equal((store.database.prepare("SELECT key_encrypted FROM provider_accounts WHERE id=?").get(account.id) as {key_encrypted:string}).key_encrypted.includes(key),false);}finally{store.close();previous===undefined?delete process.env.FATE_MASTER_ENCRYPTION_KEY:process.env.FATE_MASTER_ENCRYPTION_KEY=previous;}});

test("routing preferences and usage limits remain isolated per workspace",()=>{const store=new SecurityStore(":memory:");try{const user=store.createUser("settings@example.com","Settings","correct horse battery staple"),first=store.listWorkspaces(user.id)[0],second=store.createWorkspace(user.id,"Second");store.setSettings(user.id,first.id,{preferredChatAccountId:"openrouter-model:first",preferredCodingAccountId:null});store.setSettings(user.id,second.id,{preferredChatAccountId:"openrouter-model:second",preferredCodingAccountId:null});store.setUsageLimits(user.id,first.id,{dailyRequests:10,monthlyRequests:100,warningPercent:75});store.setUsageLimits(user.id,second.id,{dailyRequests:20,monthlyRequests:200,warningPercent:90});assert.equal(store.settings(user.id,first.id).preferredChatAccountId,"openrouter-model:first");assert.equal(store.settings(user.id,second.id).preferredChatAccountId,"openrouter-model:second");assert.equal(store.limitStatus(user.id,first.id).daily.limit,10);assert.equal(store.limitStatus(user.id,second.id).daily.limit,20);}finally{store.close();}});

test("account deletion requires password confirmation and cascades solely-owned data",()=>{const store=new SecurityStore(":memory:");try{const user=store.createUser("delete@example.com","Delete","correct horse battery staple");assert.equal(store.deleteAccount(user.id,"wrong password value","DELETE MY ACCOUNT"),false);assert.equal(store.deleteAccount(user.id,"correct horse battery staple","DELETE MY ACCOUNT"),true);assert.equal(store.database.prepare("SELECT 1 FROM users WHERE id=?").get(user.id),undefined);assert.equal(store.database.prepare("SELECT 1 FROM sessions WHERE user_id=?").get(user.id),undefined);}finally{store.close();}});

test("provider base URLs block SSRF targets",()=>{assert.equal(validateProviderBaseUrl("openai","https://api.openai.com/custom"),"https://api.openai.com/custom");assert.equal(validateProviderBaseUrl("cloudflare","https://api.cloudflare.com/client/v4/accounts/acct1/ai"),"https://api.cloudflare.com/client/v4/accounts/acct1/ai");assert.equal(validateProviderBaseUrl("nvidia","https://integrate.api.nvidia.com/v1"),"https://integrate.api.nvidia.com/v1");assert.equal(validateProviderBaseUrl("sambanova","https://api.sambanova.ai/v1"),"https://api.sambanova.ai/v1");assert.equal(validateProviderBaseUrl("ollama","http://localhost:11434"),"http://localhost:11434");assert.equal(validateProviderBaseUrl("openai-compatible","https://api.together.xyz/v1"),"https://api.together.xyz/v1");for(const target of["http://api.openai.com","https://127.0.0.1","https://api.openai.com.evil.test","https://user:pass@api.openai.com","https://api.openai.com:444"])assert.throws(()=>validateProviderBaseUrl("openai",target));assert.throws(()=>validateProviderBaseUrl("ollama","https://example.com"));assert.throws(()=>validateProviderBaseUrl("openai-compatible","https://127.0.0.1/v1"));assert.throws(()=>validateProviderBaseUrl("cloudflare","https://evil.example/ai"));});

test("allows loopback Vite dev/preview origins while rejecting disallowed cross-site origins", async () => withApi(async (baseUrl) => {
  const client = await register(baseUrl, "origins@example.com");

  for (const origin of ["http://localhost:4173", "http://127.0.0.1:4173", "http://localhost:5173", "http://127.0.0.1:5173"]) {
    const allowed = await client.request("/api/conversations", {
      method: "POST",
      headers: { "content-type": "application/json", origin },
      body: "{}",
    });
    assert.equal(allowed.status, 201, `Expected ${origin} to be allowed`);
    assert.equal(allowed.headers.get("access-control-allow-origin"), origin);
    assert.notEqual(allowed.headers.get("access-control-allow-origin"), "*");
  }

  for (const origin of ["https://evil.example", "http://localhost.evil.test:4173", "http://localhost:9999", "null"]) {
    const rejected = await client.request("/api/conversations", {
      method: "POST",
      headers: { "content-type": "application/json", origin },
      body: "{}",
    });
    assert.equal(rejected.status, 403, `Expected ${origin} to be rejected`);
  }

  const previousCors = process.env.FATE_CORS_ORIGIN;
  process.env.FATE_CORS_ORIGIN = "https://app.fate-ai.example";
  try {
    const configuredAllowed = await client.request("/api/conversations", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://app.fate-ai.example" },
      body: "{}",
    });
    assert.equal(configuredAllowed.status, 201);
    assert.equal(configuredAllowed.headers.get("access-control-allow-origin"), "https://app.fate-ai.example");

    const unconfiguredRejected = await client.request("/api/conversations", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://other.fate-ai.example" },
      body: "{}",
    });
    assert.equal(unconfiguredRejected.status, 403);
  } finally {
    previousCors === undefined ? delete process.env.FATE_CORS_ORIGIN : process.env.FATE_CORS_ORIGIN = previousCors;
  }
}));

test("PUT /api/settings accepts valid runtime, discovered, and OpenRouter route IDs and rejects invalid ones", async () => {
  const prevGroq = process.env.GROQ_API_KEY;
  process.env.GROQ_API_KEY = "gsk_test_settings_validation_key";
  try {
    await withApi(async (baseUrl) => {
      const client = await register(baseUrl, "route-settings@example.com");

      for (const routeId of [
        "ollama-local",
        "groq-default",
        "discover:groq:llama-3.3-70b-versatile",
        "openrouter-model:vendor/model+plus:free",
        null,
      ]) {
        const res = await client.request("/api/settings", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ preferredChatAccountId: routeId, preferredCodingAccountId: null }),
        });
        assert.equal(res.status, 200, `Expected ${String(routeId)} to be accepted`);
        const body = await res.json() as { settings: { preferredChatAccountId: string | null } };
        assert.equal(body.settings.preferredChatAccountId, routeId);
      }

      const unknownRoute = await client.request("/api/settings", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ preferredChatAccountId: "does-not-belong-to-workspace", preferredCodingAccountId: null }),
      });
      assert.equal(unknownRoute.status, 400);

      const badChars = await client.request("/api/settings", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ preferredChatAccountId: "bad;route", preferredCodingAccountId: null, extra: true }),
      });
      assert.equal(badChars.status, 400);
    });
  } finally {
    prevGroq === undefined ? delete process.env.GROQ_API_KEY : process.env.GROQ_API_KEY = prevGroq;
  }
});

test("enforces zero-paid-models policy across discovery endpoints and blocks/skips paid routes on dispatch", async () => {
  const prevEnv = {
    OPENROUTER_API_KEY: process.env.OPENROUTER_API_KEY,
    OPENAI_API_KEY: process.env.OPENAI_API_KEY,
    ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
    GROQ_API_KEY: process.env.GROQ_API_KEY,
    OLLAMA_ENABLED: process.env.OLLAMA_ENABLED,
  };
  const originalFetch = globalThis.fetch;
  const upstreamCalls: string[] = [];
  process.env.OPENROUTER_API_KEY = "sk-or-test-key";
  process.env.OPENAI_API_KEY = "sk-openai-test-key";
  process.env.ANTHROPIC_API_KEY = "sk-ant-test-key";
  delete process.env.GROQ_API_KEY;
  process.env.OLLAMA_ENABLED = "false";
  resetOpenRouterModelCacheForTests();
  resetUnifiedModelCatalogCacheForTests();

  try {
    await withApi(async (baseUrl) => {
      const client = await register(baseUrl, "zero-paid@example.com");
      globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.startsWith(baseUrl)) return originalFetch(input, init);
        upstreamCalls.push(url);
        if (url.startsWith("https://openrouter.ai/api/v1/models")) {
          return new Response(
            JSON.stringify({
              data: [
                { id: "vendor/paid-chat", name: "Paid Chat", context_length: 32000, pricing: { prompt: "0.0005", completion: "0.0015" } },
                { id: "vendor/unknown-price", name: "Unknown Price", context_length: 16000, pricing: {} },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url === "https://openrouter.ai/api/v1/key") {
          return new Response(JSON.stringify({ data: { is_free_tier: true } }), { status: 200, headers: { "content-type": "application/json" } });
        }
        if (url === "https://api.openai.com/v1/models") {
          return new Response(JSON.stringify({ data: [{ id: "gpt-4.1" }] }), { status: 200, headers: { "content-type": "application/json" } });
        }
        if (url === "https://api.groq.com/openai/v1/models") {
          return new Response(
            JSON.stringify({
              data: [
                { id: "groq-paid-pro", object: "model", billing_required: true },
                { id: "llama-3.1-8b-instant", object: "model", context_window: 131072 },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url === "https://api.groq.com/openai/v1/chat/completions") {
          return new Response(
            JSON.stringify({
              model: "llama-3.1-8b-instant",
              choices: [{ message: { content: "Free Groq reply" } }],
              usage: { prompt_tokens: 5, completion_tokens: 3 },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        return new Response(JSON.stringify({ error: { message: `Unexpected upstream URL: ${url}` } }), { status: 500 });
      }) as typeof fetch;

      const modelsRes = await client.request("/api/models?refresh=true");
      assert.equal(modelsRes.status, 200);
      const modelsBody = await modelsRes.json() as {
        models: Array<{ provider: string; model: string }>;
        excludedPaidCount: number;
      };
      assert.equal(modelsBody.models.length, 0);
      assert.ok(modelsBody.excludedPaidCount >= 2);

      const orRes = await client.request("/api/openrouter/models?refresh=true");
      assert.equal(orRes.status, 200);
      const orBody = await orRes.json() as { models: Array<{ id: string }>; excludedPaidCount: number };
      assert.equal(orBody.models.length, 0);
      assert.equal(orBody.excludedPaidCount, 2);

      const providersRes = await client.request("/api/providers");
      assert.equal(providersRes.status, 200);
      const providersBody = await providersRes.json() as { providers: Array<{ provider: string; model: string }> };
      assert.equal(providersBody.providers.length, 0);

      const codingProvidersRes = await client.request("/api/providers?capability=coding");
      assert.equal(codingProvidersRes.status, 200);
      const codingProvidersBody = await codingProvidersRes.json() as { providers: Array<{ provider: string; model: string }> };
      assert.equal(codingProvidersBody.providers.length, 0);

      const paidVaultProvider = await client.request("/api/vault/accounts", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ provider: "openai", label: "Paid OpenAI", model: "gpt-4.1", apiKey: "sk-test-openai" }),
      });
      assert.equal(paidVaultProvider.status, 400);

      const paidOpenRouterVault = await client.request("/api/vault/accounts", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ provider: "openrouter", label: "Paid OR", model: "vendor/paid-chat", apiKey: "sk-or-test" }),
      });
      assert.equal(paidOpenRouterVault.status, 400);

      upstreamCalls.length = 0;
      const blockedChat = await client.request("/api/chat", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          task: "chat",
          preferredAccountId: "openrouter-model:vendor/paid-chat",
          messages: [{ role: "user", content: "hi" }],
        }),
      });
      assert.equal(blockedChat.status, 503);

      const blockedStream = await client.request("/api/chat/stream", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          task: "chat",
          preferredAccountId: "discover:openai:gpt-4.1",
          messages: [{ role: "user", content: "hi" }],
        }),
      });
      assert.equal(blockedStream.status, 503);

      const blockedCompare = await client.request("/api/compare", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          accountIds: ["openrouter-model:vendor/paid-chat", "discover:openai:gpt-4.1"],
          messages: [{ role: "user", content: "hi" }],
        }),
      });
      assert.equal(blockedCompare.status, 503);

      const blockedAgent = await client.request("/api/agent/run", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          task: "list files",
          preferredAccountId: "openrouter-model:vendor/paid-chat",
        }),
      });
      assert.equal(blockedAgent.status, 503);
      assert.equal(
        upstreamCalls.some((url) => url.includes("/chat/completions") || url.includes("/messages")),
        false,
      );

      // Now configure a free-tier Groq key alongside paid routes and ensure forced paid selection falls back to free Groq
      process.env.GROQ_API_KEY = "gsk_free_test_key";
      resetUnifiedModelCatalogCacheForTests();
      const mixedModels = await (await client.request("/api/models?refresh=true")).json() as {
        models: Array<{ provider: string; modelId: string }>;
      };
      assert.deepEqual(mixedModels.models.map((item) => `${item.provider}:${item.modelId}`), ["groq:llama-3.1-8b-instant"]);
      const mixedProviders = await (await client.request("/api/providers")).json() as { providers: Array<{ provider: string; model: string; free: boolean }> };
      assert.equal(mixedProviders.providers.length, 1);
      assert.equal(mixedProviders.providers.every((item) => item.free === true), true);

      upstreamCalls.length = 0;
      const fallbackChat = await client.request("/api/chat", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          task: "chat",
          preferredAccountId: "openrouter-model:vendor/paid-chat",
          messages: [{ role: "user", content: "hello" }],
        }),
      });
      assert.equal(fallbackChat.status, 200);
      const chatBody = await fallbackChat.json() as { message: string; route: { provider: string; model: string } };
      assert.equal(chatBody.route.provider, "groq");
      assert.equal(chatBody.route.model, "llama-3.1-8b-instant");
      assert.equal(chatBody.message, "Free Groq reply");
      assert.equal(upstreamCalls.some((url) => url.includes("openrouter.ai/api/v1/chat/completions")), false);
      assert.equal(upstreamCalls.some((url) => url.includes("api.openai.com/v1/chat/completions")), false);
    });
  } finally {
    globalThis.fetch = originalFetch;
    for (const [key, value] of Object.entries(prevEnv)) {
      value === undefined ? delete process.env[key] : (process.env[key] = value);
    }
    resetOpenRouterModelCacheForTests();
    resetUnifiedModelCatalogCacheForTests();
  }
});

test("persists runtime 402/billing blocks in SQLite across store and cache resets", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "fate-paid-persist-"));
  const dbPath = path.join(dir, "fate.sqlite");
  const prevGroq = process.env.GROQ_API_KEY;
  const prevOllama = process.env.OLLAMA_ENABLED;
  const originalFetch = globalThis.fetch;
  process.env.GROQ_API_KEY = "gsk_persist_test";
  process.env.OLLAMA_ENABLED = "false";
  resetOpenRouterModelCacheForTests();
  resetUnifiedModelCatalogCacheForTests();

  const chatDispatchedModels: string[] = [];
  let localBaseUrl = "";
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (localBaseUrl && url.startsWith(localBaseUrl)) return originalFetch(input, init);
    if (url === "https://api.groq.com/openai/v1/models") {
      return new Response(
        JSON.stringify({
          data: [
            { id: "groq-paid-gate", object: "model", context_window: 131072 },
            { id: "groq-free-ok", object: "model", context_window: 131072 },
          ],
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    if (url === "https://api.groq.com/openai/v1/chat/completions") {
      const payload = JSON.parse(String(init?.body || "{}")) as { model?: string };
      chatDispatchedModels.push(payload.model || "");
      if (payload.model === "groq-paid-gate") {
        return new Response(
          JSON.stringify({ error: { message: "Payment required: billing credits needed" } }),
          { status: 402, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          model: payload.model || "groq-free-ok",
          choices: [{ message: { content: "Recovered free model reply" } }],
          usage: { prompt_tokens: 4, completion_tokens: 3 },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response("Not Found", { status: 404 });
  }) as typeof fetch;

  try {
    await withApi(async (baseUrl, store) => {
      localBaseUrl = baseUrl;
      const client = await register(baseUrl, "persist@example.com");
      const firstChat = await client.request("/api/chat", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          task: "chat",
          preferredAccountId: "discover:groq:groq-paid-gate",
          messages: [{ role: "user", content: "hi" }],
        }),
      });
      assert.equal(firstChat.status, 200);
      const firstBody = await firstChat.json() as { route: { model: string } };
      assert.equal(firstBody.route.model, "groq-free-ok");
      assert.deepEqual(chatDispatchedModels, ["groq-paid-gate", "groq-free-ok"]);
      assert.ok(store.listBlockedPaidModels().length >= 1);
    }, { filename: dbPath });

    // Simulate server restart: clear all in-memory catalog caches and reopen same SQLite file
    resetOpenRouterModelCacheForTests();
    resetUnifiedModelCatalogCacheForTests();
    chatDispatchedModels.length = 0;

    await withApi(async (baseUrl) => {
      localBaseUrl = baseUrl;
      const loginRes = await fetch(baseUrl + "/api/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: "persist@example.com", password: "correct horse battery staple" }),
      });
      assert.equal(loginRes.status, 200);
      const loginBody = await loginRes.json() as { csrfToken: string };
      const authCookie = cookie(loginRes);
      const authedFetch = (route: string, init: RequestInit = {}) => {
        const headers = new Headers(init.headers);
        headers.set("cookie", authCookie);
        if (!["GET", "HEAD"].includes((init.method || "GET").toUpperCase())) {
          headers.set("x-csrf-token", loginBody.csrfToken);
        }
        return fetch(baseUrl + route, { ...init, headers });
      };

      const modelsAfterRestart = await (await authedFetch("/api/models?refresh=true")).json() as {
        models: Array<{ provider: string; modelId: string }>;
        excludedPaidCount: number;
      };
      assert.deepEqual(modelsAfterRestart.models.map((item) => item.modelId), ["groq-free-ok"]);
      assert.ok(modelsAfterRestart.excludedPaidCount >= 1);

      const secondChat = await authedFetch("/api/chat", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          task: "chat",
          preferredAccountId: "discover:groq:groq-paid-gate",
          messages: [{ role: "user", content: "second turn" }],
        }),
      });
      assert.equal(secondChat.status, 200);
      const secondBody = await secondChat.json() as { route: { model: string } };
      assert.equal(secondBody.route.model, "groq-free-ok");
      // Never dispatches to groq-paid-gate after restart!
      assert.deepEqual(chatDispatchedModels, ["groq-free-ok"]);
    }, { filename: dbPath });
  } finally {
    globalThis.fetch = originalFetch;
    prevGroq === undefined ? delete process.env.GROQ_API_KEY : (process.env.GROQ_API_KEY = prevGroq);
    prevOllama === undefined ? delete process.env.OLLAMA_ENABLED : (process.env.OLLAMA_ENABLED = prevOllama);
    resetOpenRouterModelCacheForTests();
    resetUnifiedModelCatalogCacheForTests();
    await rm(dir, { recursive: true, force: true });
  }
});

test("hides Gemini from /api/providers and /api/models by default unless escalateToGemini=true", async () => {
  const prevGemini = process.env.GEMINI_API_KEY;
  const prevGroq = process.env.GROQ_API_KEY;
  const prevOllama = process.env.OLLAMA_ENABLED;
  const originalFetch = globalThis.fetch;
  process.env.GEMINI_API_KEY = "AIza-hide-default-test";
  process.env.GROQ_API_KEY = "gsk_hide_default_test";
  process.env.OLLAMA_ENABLED = "false";
  resetUnifiedModelCatalogCacheForTests();

  try {
    await withApi(async (baseUrl) => {
      const client = await register(baseUrl, "gemini-hide@example.com");
      globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.startsWith(baseUrl)) return originalFetch(input, init);
        if (url.includes("generativelanguage.googleapis.com/v1beta/models")) {
          return new Response(
            JSON.stringify({
              models: [
                { name: "models/gemini-3.7-flash", supportedGenerationMethods: ["generateContent"] },
                { name: "models/gemini-3.1-pro-preview", supportedGenerationMethods: ["generateContent"] },
                { name: "models/gemini-3.1-flash-image", supportedGenerationMethods: ["generateContent"] },
                { name: "models/gemini-4-argon", supportedGenerationMethods: ["generateContent"] },
              ],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url === "https://api.groq.com/openai/v1/models") {
          return new Response(JSON.stringify({ data: [{ id: "allam-2-7b" }] }), { status: 200 });
        }
        return new Response("Not found", { status: 404 });
      }) as typeof fetch;

      const defaultProviders = await (await client.request("/api/providers")).json() as {
        providers: Array<{ provider: string; model: string }>;
      };
      assert.equal(defaultProviders.providers.some((item) => item.provider === "gemini"), false);
      assert.deepEqual(defaultProviders.providers.map((item) => `${item.provider}:${item.model}`), ["groq:allam-2-7b"]);

      const defaultModels = await (await client.request("/api/models")).json() as {
        models: Array<{ provider: string; modelId: string }>;
      };
      assert.equal(defaultModels.models.some((item) => item.provider === "gemini"), false);

      const escalatedProviders = await (await client.request("/api/providers?escalateToGemini=true")).json() as {
        providers: Array<{ provider: string; model: string }>;
      };
      const geminiModels = escalatedProviders.providers.filter((item) => item.provider === "gemini").map((item) => item.model);
      assert.deepEqual(geminiModels, ["gemini-3.7-flash"]);
    });
  } finally {
    globalThis.fetch = originalFetch;
    prevGemini === undefined ? delete process.env.GEMINI_API_KEY : (process.env.GEMINI_API_KEY = prevGemini);
    prevGroq === undefined ? delete process.env.GROQ_API_KEY : (process.env.GROQ_API_KEY = prevGroq);
    prevOllama === undefined ? delete process.env.OLLAMA_ENABLED : (process.env.OLLAMA_ENABLED = prevOllama);
    resetUnifiedModelCatalogCacheForTests();
  }
});

test("persists runtime 404/model_unavailable evictions in SQLite across store and cache resets", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "fate-404-persist-"));
  const dbPath = path.join(dir, "fate.sqlite");
  const prevGroq = process.env.GROQ_API_KEY;
  const prevGroqModel = process.env.GROQ_MODEL;
  const prevNvidia = process.env.NVIDIA_API_KEY;
  const prevNvidiaModel = process.env.NVIDIA_MODEL;
  const prevOllama = process.env.OLLAMA_ENABLED;
  const originalFetch = globalThis.fetch;

  process.env.GROQ_API_KEY = "gsk_404_persist";
  process.env.GROQ_MODEL = "llama-3.1-8b-instant";
  process.env.NVIDIA_API_KEY = "nvapi_404_persist";
  process.env.NVIDIA_MODEL = "z-ai/glm-5.3-flash";
  process.env.OLLAMA_ENABLED = "false";
  resetUnifiedModelCatalogCacheForTests();

  const dispatched: string[] = [];
  let localBaseUrl = "";
  globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (localBaseUrl && url.startsWith(localBaseUrl)) return originalFetch(input, init);
    const payload = init?.body ? (JSON.parse(String(init.body)) as { model?: string }) : {};
    if (url.includes("/chat/completions")) {
      dispatched.push(payload.model || url);
    }
    if (url.includes("api.groq.com")) {
      return new Response(JSON.stringify({ error: { message: "Model llama-3.1-8b-instant does not exist" } }), { status: 404 });
    }
    if (url.includes("integrate.api.nvidia.com")) {
      return new Response(JSON.stringify({ choices: [{ message: { content: "NVIDIA reply" } }] }), { status: 200 });
    }
    return new Response("Not found", { status: 404 });
  }) as typeof fetch;

  try {
    await withApi(async (baseUrl, store) => {
      localBaseUrl = baseUrl;
      const client = await register(baseUrl, "persist404@example.com");
      const firstChat = await client.request("/api/chat", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ messages: [{ role: "user", content: "hi" }] }),
      });
      assert.equal(firstChat.status, 200);
      assert.deepEqual(dispatched, ["llama-3.1-8b-instant", "z-ai/glm-5.3-flash"]);
      const unavail = store.listBlockedPaidModels(new Date(), "unavailable");
      assert.equal(unavail.some((entry) => entry.provider === "groq" && entry.modelId === "llama-3.1-8b-instant"), true);
    }, { filename: dbPath });

    // Simulate restart
    resetUnifiedModelCatalogCacheForTests();
    dispatched.length = 0;

    await withApi(async (baseUrl) => {
      localBaseUrl = baseUrl;
      const loginRes = await fetch(baseUrl + "/api/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email: "persist404@example.com", password: "correct horse battery staple" }),
      });
      const loginBody = await loginRes.json() as { csrfToken: string };
      const authCookie = cookie(loginRes);
      const authedFetch = (route: string, init: RequestInit = {}) => {
        const headers = new Headers(init.headers);
        headers.set("cookie", authCookie);
        if (!["GET", "HEAD"].includes((init.method || "GET").toUpperCase())) {
          headers.set("x-csrf-token", loginBody.csrfToken);
        }
        return fetch(baseUrl + route, { ...init, headers });
      };

      const providersAfterRestart = await (await authedFetch("/api/providers")).json() as {
        providers: Array<{ provider: string; model: string }>;
      };
      assert.equal(providersAfterRestart.providers.some((p) => p.model === "llama-3.1-8b-instant"), false);

      const secondChat = await authedFetch("/api/chat", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ messages: [{ role: "user", content: "hi again" }] }),
      });
      assert.equal(secondChat.status, 200);
      assert.deepEqual(dispatched, ["z-ai/glm-5.3-flash"]);
    }, { filename: dbPath });
  } finally {
    globalThis.fetch = originalFetch;
    prevGroq === undefined ? delete process.env.GROQ_API_KEY : (process.env.GROQ_API_KEY = prevGroq);
    prevGroqModel === undefined ? delete process.env.GROQ_MODEL : (process.env.GROQ_MODEL = prevGroqModel);
    prevNvidia === undefined ? delete process.env.NVIDIA_API_KEY : (process.env.NVIDIA_API_KEY = prevNvidia);
    prevNvidiaModel === undefined ? delete process.env.NVIDIA_MODEL : (process.env.NVIDIA_MODEL = prevNvidiaModel);
    prevOllama === undefined ? delete process.env.OLLAMA_ENABLED : (process.env.OLLAMA_ENABLED = prevOllama);
    resetUnifiedModelCatalogCacheForTests();
    await rm(dir, { recursive: true, force: true });
  }
});

test("coding agent prioritizes strong coding models, fails over on invalid proposal prose, and returns live git status", async () => {
  const workspacesRoot = await mkdtemp(path.join(tmpdir(), "fate-agent-failover-"));
  const prevWorkspacesRoot = process.env.FATE_AGENT_WORKSPACES_ROOT;
  const prevGroq = process.env.GROQ_API_KEY;
  const prevGroqModels = process.env.GROQ_MODELS;
  const prevCfAcct = process.env.CLOUDFLARE_ACCOUNT_ID;
  const prevCfTok = process.env.CLOUDFLARE_API_TOKEN;
  const prevCfModels = process.env.CLOUDFLARE_MODELS;
  const prevOllama = process.env.OLLAMA_ENABLED;
  const originalFetch = globalThis.fetch;

  process.env.FATE_AGENT_WORKSPACES_ROOT = workspacesRoot;
  process.env.GROQ_API_KEY = "gsk_agent_failover_test";
  process.env.GROQ_MODELS = "allam-2-7b";
  process.env.CLOUDFLARE_ACCOUNT_ID = "cf-agent-acct";
  process.env.CLOUDFLARE_API_TOKEN = "cf_agent_failover_token";
  process.env.CLOUDFLARE_MODELS = "@cf/qwen/qwen2.5-coder-32b-instruct";
  process.env.OLLAMA_ENABLED = "false";
  resetUnifiedModelCatalogCacheForTests();

  const codingDispatched: Array<{ route: string; maxTokens?: number }> = [];
  let localBaseUrl = "";

  try {
    // Priority check: strong 32B cloud coder ranks ahead of local 7B Ollama and tiny allam-2-7b for coding tasks
    const codingOpts = await providerOptions("coding", [
      { id: "ollama-local", keyId: "local:ollama", label: "Local Ollama", source: "local", provider: "ollama", apiKey: "ollama-local", model: "qwen2.5-coder:7b", priority: 5, enabled: true },
      { id: "groq-default", keyId: "env:groq:default", label: "groq", source: "env", provider: "groq", apiKey: "gsk_test", model: "allam-2-7b", priority: 10, enabled: true },
      { id: "cloudflare-default", keyId: "env:cloudflare:default", label: "cloudflare", source: "env", provider: "cloudflare", apiKey: "cf_test", model: "@cf/qwen/qwen2.5-coder-32b-instruct", priority: 30, enabled: true },
    ]);
    assert.deepEqual(codingOpts.map((item) => item.model), [
      "@cf/qwen/qwen2.5-coder-32b-instruct",
      "qwen2.5-coder:7b",
      "allam-2-7b",
    ]);

    const codingRouteModels = (await routingAccounts("coding")).map((item) => item.model);
    assert.equal(codingRouteModels[0], "@cf/qwen/qwen2.5-coder-32b-instruct");
    assert.equal(codingRouteModels[1], "allam-2-7b");

    await withApi(async (baseUrl) => {
      localBaseUrl = baseUrl;
      const client = await register(baseUrl, "coding-failover@example.com");
      const repoDir = path.join(workspacesRoot, client.workspaceId);
      await mkdir(path.join(repoDir, "src"), { recursive: true });
      await writeFile(path.join(repoDir, "src", "index.ts"), "export const x = 1;\n", "utf8");
      execFileSync("git", ["init", "-b", "main"], { cwd: repoDir, stdio: "ignore" });

      globalThis.fetch = (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.startsWith(localBaseUrl)) return originalFetch(input, init);
        const payload = init?.body ? (JSON.parse(String(init.body)) as { model?: string; max_tokens?: number }) : {};
        codingDispatched.push({
          route: `${url.includes("cloudflare") ? "cloudflare" : "groq"}:${payload.model || ""}`,
          maxTokens: payload.max_tokens,
        });
        if (url.includes("cloudflare")) {
          // 1st coding model returns unstructured prose with HTTP 200
          return new Response(
            JSON.stringify({ choices: [{ message: { content: "Here is my explanation instead of JSON." } }] }),
            { status: 200 },
          );
        }
        // 2nd model wraps fenced JSON inside <think>...</think>
        return new Response(
          JSON.stringify({
            choices: [{
              message: {
                content: `<think>Planning change for src/index.ts</think>\n\`\`\`json\n${JSON.stringify({
                  summary: "Export y alongside x",
                  changes: [{ path: "src/index.ts", operation: "update", content: "export const x = 1;\nexport const y = 2;\n" }],
                  suggestedCommands: ["npm test"],
                })}\n\`\`\``,
              },
            }],
          }),
          { status: 200 },
        );
      }) as typeof fetch;

      const runRes = await client.request("/api/agent/run", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ task: "Export y from src/index.ts" }),
      });
      assert.equal(runRes.status, 200);
      const body = await runRes.json() as {
        proposal: { summary: string };
        route: { provider: string; model: string; fallbackUsed: boolean; fallbackReason?: string };
        git: { isRepository: boolean; branch: string | null };
      };
      assert.equal(body.proposal.summary, "Export y alongside x");
      assert.equal(body.route.provider, "groq");
      assert.equal(body.route.model, "allam-2-7b");
      assert.equal(body.route.fallbackUsed, true);
      assert.match(body.route.fallbackReason || "", /invalid_proposal/);
      assert.equal(body.git.isRepository, true);
      assert.equal(body.git.branch, "main");
      assert.deepEqual(codingDispatched, [
        { route: "cloudflare:@cf/qwen/qwen2.5-coder-32b-instruct", maxTokens: 4096 },
        { route: "groq:allam-2-7b", maxTokens: 4096 },
      ]);
    });
  } finally {
    globalThis.fetch = originalFetch;
    prevWorkspacesRoot === undefined ? delete process.env.FATE_AGENT_WORKSPACES_ROOT : (process.env.FATE_AGENT_WORKSPACES_ROOT = prevWorkspacesRoot);
    prevGroq === undefined ? delete process.env.GROQ_API_KEY : (process.env.GROQ_API_KEY = prevGroq);
    prevGroqModels === undefined ? delete process.env.GROQ_MODELS : (process.env.GROQ_MODELS = prevGroqModels);
    prevCfAcct === undefined ? delete process.env.CLOUDFLARE_ACCOUNT_ID : (process.env.CLOUDFLARE_ACCOUNT_ID = prevCfAcct);
    prevCfTok === undefined ? delete process.env.CLOUDFLARE_API_TOKEN : (process.env.CLOUDFLARE_API_TOKEN = prevCfTok);
    prevCfModels === undefined ? delete process.env.CLOUDFLARE_MODELS : (process.env.CLOUDFLARE_MODELS = prevCfModels);
    prevOllama === undefined ? delete process.env.OLLAMA_ENABLED : (process.env.OLLAMA_ENABLED = prevOllama);
    resetUnifiedModelCatalogCacheForTests();
    await rm(workspacesRoot, { recursive: true, force: true });
  }
});

test("cloud deployment helpers resolve FATE_DATABASE_DIR, trust proxy, ALLOWED_ORIGINS, and SameSite/Secure cookies", () => {
  const keys = [
    "FATE_DATABASE_PATH", "FATE_DATABASE_DIR", "FATE_DATA_DIR",
    "FATE_TRUST_PROXY", "NODE_ENV",
    "FATE_CORS_ORIGIN", "ALLOWED_ORIGINS",
    "FATE_COOKIE_SAMESITE", "FATE_COOKIE_SECURE",
  ] as const;
  const prev = Object.fromEntries(keys.map((k) => [k, process.env[k]]));

  try {
    for (const k of keys) delete process.env[k];
    assert.equal(databaseFilePath(), path.join(process.cwd(), ".fate-ai", "fate-ai.sqlite"));

    process.env.FATE_DATABASE_DIR = "/var/fate-data";
    assert.equal(databaseFilePath(), path.join("/var/fate-data", "fate-ai.sqlite"));

    process.env.FATE_DATABASE_PATH = "/custom/path/custom.sqlite";
    assert.equal(databaseFilePath(), "/custom/path/custom.sqlite");

    assert.equal(trustProxySetting(), false);
    process.env.NODE_ENV = "production";
    assert.equal(trustProxySetting(), 1);
    process.env.FATE_TRUST_PROXY = "2";
    assert.equal(trustProxySetting(), 2);

    process.env.ALLOWED_ORIGINS = "https://fate-web.vercel.app, * , invalid-url";
    assert.deepEqual(configuredCorsOrigins(), ["https://fate-web.vercel.app"]);

    process.env.FATE_COOKIE_SECURE = "false";
    assert.equal(cookieOptions().secure, false);
    assert.equal(cookieOptions().sameSite, "strict");

    process.env.FATE_COOKIE_SAMESITE = "none";
    assert.equal(cookieOptions().sameSite, "none");
    assert.equal(cookieOptions().secure, true);
  } finally {
    for (const k of keys) prev[k] === undefined ? delete process.env[k] : (process.env[k] = prev[k]);
  }
});
