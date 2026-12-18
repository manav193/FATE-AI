import assert from "node:assert/strict";
import {mkdtemp,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import path from "node:path";
import test from "node:test";
import type {Server} from "node:http";
import {createApp} from "./app";
import {SecurityStore,validateProviderBaseUrl} from "./security-store";
import {cookieOptions} from "./security";
import {SqliteConversationRepository} from "./sqlite-conversations";

interface Client{cookie:string;csrf:string;userId:string;workspaceId:string;request:(path:string,init?:RequestInit)=>Promise<Response>}
function cookie(response:Response){return response.headers.get("set-cookie")?.split(";",1)[0]||"";}
async function register(baseUrl:string,email:string):Promise<Client>{const response=await fetch(baseUrl+"/api/auth/register",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({email,password:"correct horse battery staple",displayName:email.split("@")[0]})});assert.equal(response.status,201);const body=await response.json() as {user:{id:string};workspace:{id:string};csrfToken:string};const value=cookie(response);return{cookie:value,csrf:body.csrfToken,userId:body.user.id,workspaceId:body.workspace.id,request:(route,init={})=>{const headers=new Headers(init.headers);headers.set("cookie",value);if(!["GET","HEAD"].includes((init.method||"GET").toUpperCase()))headers.set("x-csrf-token",body.csrfToken);return fetch(baseUrl+route,{...init,headers});}};}
async function withApi(run:(baseUrl:string,store:SecurityStore)=>Promise<void>,options:{filename?:string;loginLimit?:string}={}){const previousKey=process.env.FATE_MASTER_ENCRYPTION_KEY,previousLimit=process.env.FATE_LOGIN_RATE_LIMIT;process.env.FATE_MASTER_ENCRYPTION_KEY=Buffer.alloc(32,7).toString("base64");if(options.loginLimit)process.env.FATE_LOGIN_RATE_LIMIT=options.loginLimit;const filename=options.filename??":memory:",store=new SecurityStore(filename),conversations=new SqliteConversationRepository(filename),server=createApp({security:store,conversations,auth:true}).listen(0,"127.0.0.1");await new Promise<void>((resolve)=>server.once("listening",resolve));const address=(server as Server).address();if(!address||typeof address==="string")throw new Error("No test port");try{await run(`http://127.0.0.1:${address.port}`,store);}finally{await new Promise<void>((resolve)=>server.close(()=>resolve()));store.close();conversations.close();previousKey===undefined?delete process.env.FATE_MASTER_ENCRYPTION_KEY:process.env.FATE_MASTER_ENCRYPTION_KEY=previousKey;previousLimit===undefined?delete process.env.FATE_LOGIN_RATE_LIMIT:process.env.FATE_LOGIN_RATE_LIMIT=previousLimit;}}

test("registration normalizes unique email and stores an Argon2id hash",()=>{const store=new SecurityStore(":memory:");try{const user=store.createUser(" Person@Example.COM "," Person ","correct horse battery staple");assert.equal(user.email,"person@example.com");assert.match(store.passwordHashForUser(user.id)||"",/^argon2id\$/);assert.equal(store.passwordHashForUser(user.id)?.includes("correct horse"),false);assert.throws(()=>store.createUser("person@example.com","Other","correct horse battery staple"));assert.deepEqual(store.migrationVersions(),[1,2,3,4,5,6]);}finally{store.close();}});

test("secure-cookie override is honored outside production",()=>{const previous=process.env.FATE_COOKIE_SECURE;process.env.FATE_COOKIE_SECURE="true";try{assert.equal(cookieOptions().secure,true);assert.equal(cookieOptions().httpOnly,true);assert.equal(cookieOptions().sameSite,"strict");}finally{previous===undefined?delete process.env.FATE_COOKIE_SECURE:process.env.FATE_COOKIE_SECURE=previous;}});

test("login errors are generic, sessions are hashed, CSRF is required, and cookies are hardened",async()=>withApi(async(baseUrl,store)=>{const client=await register(baseUrl,"secure@example.com");const header=(await fetch(baseUrl+"/api/auth/login",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({email:"secure@example.com",password:"correct horse battery staple"})})).headers.get("set-cookie")||"";assert.match(header,/HttpOnly/i);assert.match(header,/SameSite=Strict/i);const invalid=await fetch(baseUrl+"/api/auth/login",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({email:"missing@example.com",password:"incorrect password value"})});assert.equal(invalid.status,401);assert.deepEqual(await invalid.json(),{error:"Invalid email or password"});assert.equal((await fetch(baseUrl+"/api/conversations",{method:"POST",headers:{cookie:client.cookie,"content-type":"application/json"},body:"{}"})).status,403);const row=store.database.prepare("SELECT token_hash FROM sessions LIMIT 1").get() as {token_hash:string};assert.equal(client.cookie.includes(row.token_hash),false);assert.equal(JSON.stringify(store.database.prepare("SELECT * FROM sessions").all()).includes(client.cookie.split("=")[1]),false);}));

test("JSON mutation endpoints reject ambiguous content types",async()=>withApi(async(baseUrl)=>{const response=await fetch(baseUrl+"/api/auth/register",{method:"POST",headers:{"content-type":"text/plain"},body:"not-json"});assert.equal(response.status,415);assert.match((await response.json() as {error:string}).error,/Content-Type/);}));

test("sessions expire, revoke, rotate after password change, and expose safe device summaries",async()=>withApi(async(baseUrl,store)=>{const client=await register(baseUrl,"sessions@example.com");const second=await fetch(baseUrl+"/api/auth/login",{method:"POST",headers:{"content-type":"application/json","user-agent":"TestBrowser/1.0"},body:JSON.stringify({email:"sessions@example.com",password:"correct horse battery staple"})}),secondBody=await second.json() as {csrfToken:string};const secondCookie=cookie(second),sessions=await(await client.request("/api/auth/sessions")).json() as {sessions:Array<{id:string;device:string;current:boolean}>};assert.equal(sessions.sessions.length,2);assert.equal(JSON.stringify(sessions).includes(secondCookie),false);const other=sessions.sessions.find((item)=>!item.current)!;assert.equal((await client.request(`/api/auth/sessions/${other.id}`,{method:"DELETE"})).status,204);assert.equal((await fetch(baseUrl+"/api/auth/session",{headers:{cookie:secondCookie}})).status,401);const changed=await client.request("/api/auth/password",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({currentPassword:"correct horse battery staple",newPassword:"a much newer correct password"})});assert.equal(changed.status,200);const newCookie=cookie(changed);assert.notEqual(newCookie,client.cookie);assert.equal((await fetch(baseUrl+"/api/auth/session",{headers:{cookie:client.cookie}})).status,401);const active=store.database.prepare("SELECT id FROM sessions WHERE revoked_at IS NULL ORDER BY created_at DESC LIMIT 1").get() as {id:string};store.database.prepare("UPDATE sessions SET idle_expires_at=? WHERE id=?").run(new Date(Date.now()-1000).toISOString(),active.id);assert.equal((await fetch(baseUrl+"/api/auth/session",{headers:{cookie:newCookie}})).status,401);void secondBody;}));

test("session refresh rotates the opaque token and invalidates the prior session",async()=>withApi(async(baseUrl)=>{const client=await register(baseUrl,"refresh@example.com"),response=await client.request("/api/auth/session/refresh",{method:"POST",headers:{"content-type":"application/json"},body:"{}"});assert.equal(response.status,200);const rotated=cookie(response),body=await response.json() as {csrfToken:string};assert.notEqual(rotated,client.cookie);assert.notEqual(body.csrfToken,client.csrf);assert.equal((await fetch(baseUrl+"/api/auth/session",{headers:{cookie:client.cookie}})).status,401);assert.equal((await fetch(baseUrl+"/api/auth/session",{headers:{cookie:rotated}})).status,200);}));

test("login attempts are independently rate limited with Retry-After",async()=>withApi(async(baseUrl)=>{for(let index=0;index<2;index++)assert.equal((await fetch(baseUrl+"/api/auth/login",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({email:"rate@example.com",password:"wrong password value"})})).status,401);const limited=await fetch(baseUrl+"/api/auth/login",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({email:"rate@example.com",password:"wrong password value"})});assert.equal(limited.status,429);assert.ok(Number(limited.headers.get("retry-after"))>0);},{loginLimit:"2"}));

test("workspace roles allow viewer reads but block credentials, escalation, and removing the final owner",async()=>withApi(async(baseUrl,store)=>{const alice=await register(baseUrl,"alice@example.com"),bob=await register(baseUrl,"bob@example.com");const invitation=await alice.request(`/api/workspaces/${alice.workspaceId}/invitations`,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({email:"bob@example.com",role:"viewer"})});assert.equal(invitation.status,201);const inviteBody=await invitation.json() as {invitation:{developmentAcceptToken:string}};assert.equal((await bob.request("/api/invitations/accept",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({token:inviteBody.invitation.developmentAcceptToken})})).status,200);const switched=await bob.request(`/api/workspaces/${alice.workspaceId}/switch`,{method:"POST",headers:{"content-type":"application/json"},body:"{}"}),switchBody=await switched.json() as {workspace:{id:string}};assert.equal(switchBody.workspace.id,alice.workspaceId);assert.equal((await bob.request("/api/vault/accounts",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({provider:"openai",label:"forbidden",apiKey:"sk-forbidden-secret-key",model:"gpt-test",priority:1,enabled:true})})).status,403);const conversation=await alice.request("/api/conversations",{method:"POST",headers:{"content-type":"application/json"},body:"{}"}),conversationId=((await conversation.json()) as {conversation:{id:string}}).conversation.id;assert.equal((await bob.request(`/api/conversations/${conversationId}`)).status,200);const members=store.members(alice.userId,alice.workspaceId),owner=members.find((item)=>item.userId===alice.userId)!;assert.throws(()=>store.changeMemberRole(alice.userId,alice.workspaceId,owner.id,"admin"),/at least one owner/);assert.throws(()=>store.removeMember(alice.userId,alice.workspaceId,owner.id),/at least one owner/);}));

test("cross-workspace conversation IDs are rejected",async()=>withApi(async(baseUrl)=>{const alice=await register(baseUrl,"isolation-alice@example.com"),bob=await register(baseUrl,"isolation-bob@example.com"),created=await alice.request("/api/workspaces",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({name:"Private project"})}),workspace=(await created.json() as {workspace:{id:string}}).workspace;await alice.request(`/api/workspaces/${workspace.id}/switch`,{method:"POST",headers:{"content-type":"application/json"},body:"{}"});const response=await alice.request("/api/conversations",{method:"POST",headers:{"content-type":"application/json"},body:"{}"}),conversation=(await response.json() as {conversation:{id:string}}).conversation;assert.equal((await bob.request(`/api/conversations/${conversation.id}`)).status,404);}));

test("another authenticated user cannot cancel an active generation",async()=>withApi(async(baseUrl,store)=>{const alice=await register(baseUrl,"generation-alice@example.com"),bob=await register(baseUrl,"generation-bob@example.com");store.createAccount(alice.userId,alice.workspaceId,{provider:"openai",label:"Test stream",apiKey:"sk-test-stream-key",model:"test-model",priority:0,enabled:true});const originalFetch=globalThis.fetch;let providerCancelled=false;globalThis.fetch=async(input,init)=>{const url=typeof input==="string"?input:input instanceof URL?input.href:input.url;if(url.startsWith(baseUrl))return originalFetch(input,init);return new Response(new ReadableStream<Uint8Array>({cancel(){providerCancelled=true;}}),{status:200,headers:{"content-type":"text/event-stream"}});};try{const stream=await alice.request("/api/chat/stream",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({messages:[{role:"user",content:"hold this stream"}]})}),generationId=stream.headers.get("x-generation-id");assert.equal(stream.status,200);assert.ok(generationId);assert.equal((await bob.request(`/api/chat/generations/${generationId}/cancel`,{method:"POST",headers:{"content-type":"application/json"},body:"{}"})).status,404);assert.equal((await alice.request(`/api/chat/generations/${generationId}/cancel`,{method:"POST",headers:{"content-type":"application/json"},body:"{}"})).status,202);await stream.text();assert.equal(providerCancelled,true);}finally{globalThis.fetch=originalFetch;}}));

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
