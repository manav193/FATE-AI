import express from "express";
import helmet from "helmet";
import { createHash,randomUUID } from "node:crypto";
import path from "node:path";
import { existsSync } from "node:fs";
import { z } from "zod";
import { AgentProposalError, codingAgentPrompt, parseAgentProposal, repositorySnapshot, workspaceRoot } from "./agent";
import { allowedCommands, cancelCommand, commandStatus, executeCommand, proposeCommand } from "./commands";
import { gitWorkspaceStatus } from "./git";
import { providerOptions, routingAccounts, UnsupportedModelError } from "./model-routing";
import { getOpenRouterModelCatalog, validatedOpenRouterModel } from "./openrouter-models";
import { discoverOllamaStatus, getUnifiedModelCatalog, invalidateProviderCatalogCache, isModelMarkedNonFree, refreshProviderCatalog, syncBlockedPaidModelsStore } from "./model-catalog";
import { workspaceLimitsTracker } from "./limits-tracker";
import { recordRequest, usageSnapshot } from "./metrics";
import { applyProposal, createProposal, rejectProposal, rollbackApply } from "./proposals";
import { compareChat, NoRouteError, routeChat, routeChatStream, StreamCancelledError, StreamInterruptedError } from "./router";
import { encodeSse } from "./sse";
import { conversationRepository } from "./sqlite-conversations";
import type { ConversationRepository, PersistedMessage } from "./conversations";
import { clearCookieOptions, configuredCorsOrigins, configuredOriginPatterns, cookieOptions, equalSecret, hasConfiguredCorsOrigins, isAllowedOrigin, isConfiguredCorsOrigin, rateLimit, requireAuth, requireCsrf, requireJson, sessionCookieName, sessionToken, trustProxySetting } from "./security";
import { securityStore,SecurityStore } from "./security-store";
import { executeProvider } from "./adapters";
import { chatConcurrencyLimit, defaultProviderBaseUrls, loadProviderAccounts, providerTotalTimeoutMs, streamCheckpointMs } from "./config";
import type { ChatStreamEventName, ProviderName } from "./types";

const messageSchema = z.object({
  role: z.enum(["system", "user", "assistant"]),
  content: z.string().trim().min(1).max(50_000),
});

const baseChatSchema = z.object({
  messages: z.array(messageSchema).min(1).max(100),
  temperature: z.number().min(0).max(2).optional(),
  maxTokens: z.number().int().min(64).max(16_384).optional(),
  preferredAccountId: z.string().trim().min(1).max(200).optional(),
  escalateToGemini: z.boolean().optional(),
  conversationId:z.string().uuid().optional(),userMessageId:z.string().uuid().optional(),assistantMessageId:z.string().uuid().optional(),
});

const chatSchema = baseChatSchema.superRefine((value,context)=>{const ids=[value.conversationId,value.userMessageId,value.assistantMessageId];if(ids.some(Boolean)&&!ids.every(Boolean))context.addIssue({code:"custom",message:"Conversation and message IDs must be provided together"});});

const compareSchema = baseChatSchema.extend({
  accountIds: z.array(z.string().trim().min(1).max(200)).min(1).max(3).optional(),
}).superRefine((value,context)=>{const ids=[value.conversationId,value.userMessageId,value.assistantMessageId];if(ids.some(Boolean)&&!ids.every(Boolean))context.addIssue({code:"custom",message:"Conversation and message IDs must be provided together"});});

const agentSchema = z.object({
  task: z.string().trim().min(3).max(4_000),
  preferredAccountId: z.string().trim().min(1).max(200).optional(),
  escalateToGemini: z.boolean().optional(),
});

const idSchema = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/);
const commandSchema = z.object({ command: z.enum(allowedCommands) });
const conversationIdSchema = z.string().uuid();
const routeMetadataSchema = z.object({ provider: z.string().trim().min(1).max(60), accountId: z.string().trim().min(1).max(240), model: z.string().trim().min(1).max(240), failedAttempts: z.number().int().min(0).max(100), latencyMs: z.number().int().min(0).max(3_600_000).optional(), fallbackUsed: z.boolean().optional(), fallbackReason: z.string().max(240).nullable().optional().transform((value) => value ?? undefined) }).strict();
const persistedUsageSchema=z.object({inputTokens:z.number().int().nonnegative().optional(),outputTokens:z.number().int().nonnegative().optional(),totalTokens:z.number().int().nonnegative().optional(),reasoningTokens:z.number().int().nonnegative().optional()}).strict();
const persistedMessageSchema = z.object({ id: z.string().uuid(), role: z.enum(["user", "assistant"]), text: z.string().max(200_000), createdAt: z.string().datetime(), updatedAt: z.string().datetime().optional(), route: routeMetadataSchema.optional(), error: z.boolean().optional(), streamState: z.enum(["streaming", "complete", "interrupted", "cancelled"]).optional(), recovery: z.string().max(1_000).optional(),generationId:z.string().uuid().optional(),usage:persistedUsageSchema.optional(),finishReason:z.string().max(100).optional() }).strict();
const importedMessageSchema = persistedMessageSchema.omit({ id: true, createdAt: true });
const conversationTitleSchema = z.string().trim().min(1).max(120);
const listConversationsSchema = z.object({ limit: z.coerce.number().int().min(1).max(100).default(30), cursor: z.string().max(500).optional(), search: z.string().trim().min(1).max(120).optional(),archived:z.enum(["true","false","all"]).default("false") }).strict();
const importConversationsSchema = z.object({importId:z.string().uuid(), conversations: z.array(z.object({ title: conversationTitleSchema, createdAt: z.string().datetime().optional(), updatedAt: z.string().datetime().optional(), messages: z.array(importedMessageSchema).max(500) }).strict()).min(1).max(100) }).strict();

const credentialsSchema = z.object({ email: z.string().trim().toLowerCase().email().max(254), password: z.string().min(12).max(128), displayName: z.string().trim().min(1).max(80).optional() }).strict();
const workspaceNameSchema=z.string().trim().min(1).max(80).regex(/^[^\u0000-\u001f\u007f]+$/);
const roleSchema=z.enum(["owner","admin","member","viewer"]);
const providerNameSchema = z.enum(["openrouter","groq","openai","gemini","anthropic","cerebras","mistral","cloudflare","nvidia","sambanova","ollama","openai-compatible"]);
const optionalLimitSchema = z.number().int().positive().max(1_000_000).nullable().optional();
const vaultCreateSchema = z.object({ provider:providerNameSchema,label:z.string().trim().min(1).max(80),apiKey:z.string().trim().max(500).default(""),model:z.string().trim().min(1).max(240),priority:z.number().int().min(0).max(10000),enabled:z.boolean().default(true),baseUrl:z.string().trim().max(500).optional(),rpmLimit:optionalLimitSchema,rpdLimit:optionalLimitSchema,tpmLimit:optionalLimitSchema }).strict().superRefine((value,context)=>{if(value.provider!=="ollama"&&value.apiKey.length<8)context.addIssue({code:"custom",path:["apiKey"],message:"API key must be at least 8 characters"});});
const vaultUpdateSchema = z.object({label:z.string().trim().min(1).max(80),model:z.string().trim().min(1).max(240),priority:z.number().int().min(0).max(10000),enabled:z.boolean(),baseUrl:z.string().trim().max(500),rpmLimit:optionalLimitSchema,rpdLimit:optionalLimitSchema,tpmLimit:optionalLimitSchema}).partial().strict();
async function verifiedUsageCost(result:{provider:string;model:string;usage?:{inputTokens?:number;outputTokens?:number}}){if(result.provider!=="openrouter"||!result.usage)return{};const metadata=(await getOpenRouterModelCatalog()).models.find((model)=>model.id===result.model);if(!metadata||metadata.promptPricePerToken===null||metadata.completionPricePerToken===null||result.usage.inputTokens===undefined||result.usage.outputTokens===undefined)return{};return{estimatedCostUsd:result.usage.inputTokens*metadata.promptPricePerToken+result.usage.outputTokens*metadata.completionPricePerToken,pricingVerified:true};}

export function createApp(dependencies: { conversations?: ConversationRepository; security?: SecurityStore; auth?: boolean } = {}) {
  const app = express();
  const conversations = dependencies.conversations ?? conversationRepository();
  const authEnabled = dependencies.auth ?? process.env.NODE_TEST_CONTEXT === undefined;
  const security = dependencies.security ?? (authEnabled?securityStore():new SecurityStore(":memory:"));
  syncBlockedPaidModelsStore(security);
  app.disable("x-powered-by");
  app.set("trust proxy", trustProxySetting());
  app.use((request,response,next)=>{const requestId=request.header("x-request-id")?.slice(0,100)||randomUUID();response.locals.requestId=requestId;response.setHeader("x-request-id",requestId);const started=Date.now();response.once("finish",()=>{console.info(JSON.stringify({level:"info",event:"http_request",requestId,method:request.method,path:request.path,status:response.statusCode,durationMs:Date.now()-started}));});next();});
  app.use(helmet({ crossOriginResourcePolicy: { policy: hasConfiguredCorsOrigins() ? "cross-origin" : "same-origin" }, contentSecurityPolicy: { directives: { defaultSrc:["'self'"],scriptSrc:["'self'"],styleSrc:["'self'","'unsafe-inline'"],imgSrc:["'self'","data:"],connectSrc:["'self'", ...configuredCorsOrigins(), ...configuredOriginPatterns().map((pattern) => pattern.cspSource)] } } }));
  app.use((request,response,next)=>{
    const origin=request.header("origin");
    if(!origin){next();return;}
    const check=isAllowedOrigin(origin,request.header("host"));
    if(!check.valid||!check.allowed){
      response.status(403).json({error:check.valid?"Origin is not allowed":"Request origin is invalid",requestId:response.locals.requestId});
      return;
    }
    const host=request.header("host");
    const isCrossOrigin=Boolean(host&&new URL(origin).host.toLowerCase()!==host.toLowerCase());
    if(isCrossOrigin||isConfiguredCorsOrigin(origin)){
      response.setHeader("access-control-allow-origin",origin);
      response.setHeader("vary","origin");
      response.setHeader("access-control-allow-credentials","true");
      if(request.method==="OPTIONS"){
        response.setHeader("access-control-allow-methods","GET,POST,PUT,PATCH,DELETE,OPTIONS");
        response.setHeader("access-control-allow-headers","content-type,x-csrf-token,x-request-id");
        response.status(204).end();
        return;
      }
    }
    next();
  });
  app.use(express.json({ limit: process.env.FATE_JSON_LIMIT || "256kb", strict:true }));
  app.use("/api",requireJson);
  app.use("/api",rateLimit({windowMs:60_000,max:Number(process.env.FATE_API_RATE_LIMIT||300),keyPrefix:"api"}));

  app.get("/api/health", (_request, response) => {
    response.json({ ok: true });
  });

  app.get("/api/readiness", (_request,response)=>{try{security.database.prepare("SELECT 1").get();if(!security.ready()||!conversations.ready())throw new Error("migrations");response.json({ok:true});}catch{response.status(503).json({ok:false,error:"Database unavailable"});}});

  const identityKey=(request:express.Request)=>createHash("sha256").update(`${request.ip||"unknown"}|${typeof request.body?.email==="string"?request.body.email.trim().toLowerCase():"anonymous"}`).digest("base64url");
  const registerRate=rateLimit({windowMs:60*60_000,max:Number(process.env.FATE_REGISTER_RATE_LIMIT||10),keyPrefix:"register",key:identityKey});
  const loginRate=rateLimit({windowMs:15*60_000,max:Number(process.env.FATE_LOGIN_RATE_LIMIT||10),keyPrefix:"login",key:identityKey});
  const sessionContext=(request:express.Request)=>({userAgent:request.header("user-agent"),ip:request.ip||request.socket.remoteAddress,idleMs:Number(process.env.FATE_SESSION_IDLE_MINUTES||60)*60_000});
  app.post("/api/auth/register",registerRate,(request,response)=>{const parsed=credentialsSchema.extend({displayName:z.string().trim().min(1).max(80)}).safeParse(request.body);if(!parsed.success){response.status(400).json({error:"Registration could not be completed"});return;}try{const user=security.createUser(parsed.data.email,parsed.data.displayName,parsed.data.password);const created=security.createSession(user.id,cookieOptions().maxAge,sessionContext(request));response.cookie(sessionCookieName,created.token,cookieOptions());security.audit(user.id,"auth.register","user",user.id,response.locals.requestId||"",{},created.session.workspace.id);response.status(201).json({user,workspace:created.session.workspace,csrfToken:created.session.csrfToken,expiresAt:created.session.expiresAt});}catch{response.status(400).json({error:"Registration could not be completed",requestId:response.locals.requestId});}});
  app.post("/api/auth/login",loginRate,(request,response)=>{const parsed=credentialsSchema.omit({displayName:true}).safeParse(request.body);if(!parsed.success){response.status(401).json({error:"Invalid email or password"});return;}try{const user=security.authenticate(parsed.data.email,parsed.data.password);if(!user){response.status(401).json({error:"Invalid email or password"});return;}security.deleteSession(sessionToken(request));const created=security.createSession(user.id,cookieOptions().maxAge,sessionContext(request));response.cookie(sessionCookieName,created.token,cookieOptions());security.audit(user.id,"auth.login","session",created.session.id,response.locals.requestId||"",{},created.session.workspace.id);response.json({user,workspace:created.session.workspace,csrfToken:created.session.csrfToken,expiresAt:created.session.expiresAt});}catch{response.status(503).json({error:"Authentication service temporarily unavailable",requestId:response.locals.requestId});}});
  app.get("/api/auth/session",(request,response)=>{try{const session=security.session(sessionToken(request));if(!session){response.status(401).json({error:"Authentication required"});return;}response.json({user:session.user,workspace:session.workspace,csrfToken:session.csrfToken,expiresAt:session.expiresAt,idleExpiresAt:session.idleExpiresAt});}catch{response.status(503).json({error:"Session service temporarily unavailable",requestId:response.locals.requestId});}});
  app.post("/api/auth/logout",(request,response)=>{const session=security.session(sessionToken(request));if(!session){response.clearCookie(sessionCookieName,clearCookieOptions());response.status(204).end();return;}const token=request.header("x-csrf-token")||"";if(!equalSecret(token,session.csrfToken)){response.status(403).json({error:"CSRF validation failed"});return;}security.audit(session.user.id,"auth.logout","session",session.id,response.locals.requestId||"");security.deleteSession(sessionToken(request));response.clearCookie(sessionCookieName,clearCookieOptions());response.status(204).end();});

  if(authEnabled){app.use("/api",requireAuth(security));app.use("/api",requireCsrf);}else app.use("/api",async(_request,response,next)=>{let workspace={id:"00000000-0000-4000-8000-000000000001",name:"Test workspace",createdAt:"1970-01-01T00:00:00.000Z",updatedAt:"1970-01-01T00:00:00.000Z"};try{workspace=await conversations.ensureWorkspace("test-user","Test workspace");}catch{/* Let the endpoint return its sanitized database error. */}response.locals.auth={id:"test-session",user:{id:"test-user",email:"test@example.invalid",displayName:"Test User",status:"active",createdAt:"1970-01-01T00:00:00.000Z",updatedAt:"1970-01-01T00:00:00.000Z"},workspace:{...workspace,slug:"test-workspace",status:"active",role:"owner"},csrfToken:"test-csrf",createdAt:"1970-01-01T00:00:00.000Z",lastSeenAt:"1970-01-01T00:00:00.000Z",idleExpiresAt:"2999-01-01T00:00:00.000Z",expiresAt:"2999-01-01T00:00:00.000Z"};next();});
  const userId=(response:express.Response)=>response.locals.auth!.user.id;
  const workspaceId=(response:express.Response)=>response.locals.auth!.workspace.id;
  const conversationWorkspace=async(response:express.Response)=>(await conversations.ensureWorkspace(userId(response),response.locals.auth!.workspace.name,workspaceId(response))).id;
  const logConversationDbError=(response:express.Response,action:string,error:unknown)=>{const code=error&&typeof error==="object"&&"code" in error?String((error as {code?:unknown}).code??""):"";const message=error instanceof Error?error.message.replace(/\s+/g," ").trim().slice(0,200):"Unknown database error";console.error(JSON.stringify({level:"error",event:"conversation_db_error",requestId:response.locals.requestId||"",action,...(code?{code}:{}),message}));};
  const userProviderAccounts=(response:express.Response)=>authEnabled?[...security.routeAccounts(userId(response),workspaceId(response)),...loadProviderAccounts()]:loadProviderAccounts();
  const openRouterDiscoveryKey=(response:express.Response)=>userProviderAccounts(response)?.find((account)=>account.provider==="openrouter")?.apiKey;
  const activeLimitsTracker=(response:express.Response)=>workspaceLimitsTracker(security,workspaceId(response));
  const userWorkspace=(response:express.Response)=>workspaceRoot(authEnabled?workspaceId(response):undefined);
  const workspacePrincipal=(response:express.Response)=>`${userId(response)}:${workspaceId(response)}`;
  const activeGenerations=new Map<string,{userId:string;workspaceId:string;controller:AbortController;startedAt:number}>();
  const activeGenerationCount=(ownerId:string)=>[...activeGenerations.values()].filter((generation)=>generation.userId===ownerId).length;

  const passwordRate=rateLimit({windowMs:60*60_000,max:Number(process.env.FATE_PASSWORD_RATE_LIMIT||5),keyPrefix:"password"});
  const invitationRate=rateLimit({windowMs:60*60_000,max:Number(process.env.FATE_INVITATION_RATE_LIMIT||30),keyPrefix:"invitation"});
  const invitationAcceptRate=rateLimit({windowMs:60*60_000,max:Number(process.env.FATE_INVITATION_ACCEPT_RATE_LIMIT||20),keyPrefix:"invitation-accept"});
  const sessionRefreshRate=rateLimit({windowMs:60*60_000,max:Number(process.env.FATE_SESSION_REFRESH_RATE_LIMIT||30),keyPrefix:"session-refresh"});
  const deletionRate=rateLimit({windowMs:24*60*60_000,max:Number(process.env.FATE_DELETION_RATE_LIMIT||3),keyPrefix:"deletion"});
  app.get("/api/auth/sessions",(_request,response)=>response.json({sessions:security.listSessions(userId(response),response.locals.auth!.id)}));
  app.delete("/api/auth/sessions/:id",(request,response)=>{if(!z.string().uuid().safeParse(request.params.id).success){response.status(400).json({error:"Invalid session ID"});return;}if(request.params.id===response.locals.auth!.id){response.status(400).json({error:"Use logout to revoke the current session"});return;}if(!security.revokeSession(userId(response),request.params.id)){response.status(404).json({error:"Session not found"});return;}security.audit(userId(response),"auth.session_revoked","session",request.params.id,response.locals.requestId||"",{},workspaceId(response));response.status(204).end();});
  app.post("/api/auth/logout-all",(request,response)=>{const parsed=z.object({includeCurrent:z.boolean().default(true)}).strict().safeParse(request.body??{});if(!parsed.success){response.status(400).json({error:"Invalid logout request"});return;}security.audit(userId(response),"auth.logout_all","session",response.locals.auth!.id,response.locals.requestId||"",{includeCurrent:parsed.data.includeCurrent},workspaceId(response));security.revokeAllSessions(userId(response),parsed.data.includeCurrent?undefined:response.locals.auth!.id);if(parsed.data.includeCurrent)response.clearCookie(sessionCookieName,clearCookieOptions());response.status(204).end();});
  app.post("/api/auth/session/refresh",sessionRefreshRate,(request,response)=>{security.revokeSession(userId(response),response.locals.auth!.id);const created=security.createSession(userId(response),cookieOptions().maxAge,{...sessionContext(request),activeWorkspaceId:workspaceId(response)});response.cookie(sessionCookieName,created.token,cookieOptions());security.audit(userId(response),"auth.session_refreshed","session",created.session.id,response.locals.requestId||"",{},workspaceId(response));response.json({user:created.session.user,workspace:created.session.workspace,csrfToken:created.session.csrfToken,expiresAt:created.session.expiresAt,idleExpiresAt:created.session.idleExpiresAt});});
  app.post("/api/auth/password",passwordRate,(request,response)=>{const parsed=z.object({currentPassword:z.string().min(12).max(128),newPassword:z.string().min(12).max(128)}).strict().refine((value)=>value.currentPassword!==value.newPassword,{message:"New password must differ"}).safeParse(request.body);if(!parsed.success){response.status(400).json({error:"Password change could not be completed"});return;}if(!security.changePassword(userId(response),parsed.data.currentPassword,parsed.data.newPassword)){response.status(400).json({error:"Password change could not be completed"});return;}security.revokeAllSessions(userId(response));const created=security.createSession(userId(response),cookieOptions().maxAge,{...sessionContext(request),activeWorkspaceId:workspaceId(response)});response.cookie(sessionCookieName,created.token,cookieOptions());security.audit(userId(response),"auth.password_changed","user",userId(response),response.locals.requestId||"",{},workspaceId(response));response.json({user:created.session.user,workspace:created.session.workspace,csrfToken:created.session.csrfToken,expiresAt:created.session.expiresAt});});
  app.delete("/api/auth/account",deletionRate,(request,response)=>{const parsed=z.object({password:z.string().min(12).max(128),confirmation:z.literal("DELETE MY ACCOUNT")}).strict().safeParse(request.body);if(!parsed.success||!security.deleteAccount(userId(response),parsed.success?parsed.data.password:"",parsed.success?parsed.data.confirmation:"")){response.status(400).json({error:"Account deletion could not be completed"});return;}response.clearCookie(sessionCookieName,clearCookieOptions());response.status(204).end();});

  app.get("/api/workspaces",(_request,response)=>response.json({workspaces:security.listWorkspaces(userId(response)),activeWorkspaceId:workspaceId(response)}));
  app.post("/api/workspaces",(request,response)=>{const parsed=z.object({name:workspaceNameSchema}).strict().safeParse(request.body);if(!parsed.success){response.status(400).json({error:"Invalid workspace"});return;}const workspace=security.createWorkspace(userId(response),parsed.data.name);security.audit(userId(response),"workspace.created","workspace",workspace.id,response.locals.requestId||"",{},workspace.id);response.status(201).json({workspace});});
  app.post("/api/workspaces/:id/switch",(request,response)=>{if(!z.string().uuid().safeParse(request.params.id).success){response.status(400).json({error:"Invalid workspace ID"});return;}try{const workspace=security.switchWorkspace(userId(response),response.locals.auth!.id,request.params.id);response.json({workspace});}catch{response.status(404).json({error:"Workspace not found"});}});
  app.patch("/api/workspaces/:id",(request,response)=>{const parsed=z.object({name:workspaceNameSchema}).strict().safeParse(request.body);if(!parsed.success){response.status(400).json({error:"Invalid workspace update"});return;}try{const workspace=security.renameWorkspace(userId(response),request.params.id,parsed.data.name);security.audit(userId(response),"workspace.renamed","workspace",workspace.id,response.locals.requestId||"",{},workspace.id);response.json({workspace});}catch{response.status(403).json({error:"Workspace access denied"});}});
  app.get("/api/workspaces/:id/members",(request,response)=>{try{response.json({members:security.members(userId(response),request.params.id)});}catch{response.status(404).json({error:"Workspace not found"});}});
  app.post("/api/workspaces/:id/invitations",invitationRate,(request,response)=>{const parsed=z.object({email:z.string().trim().email().max(254),role:z.enum(["admin","member","viewer"])}).strict().safeParse(request.body),target=String(request.params.id);if(!parsed.success){response.status(400).json({error:"Invalid invitation"});return;}try{const created=security.createInvitation(userId(response),target,parsed.data.email,parsed.data.role,Number(process.env.FATE_INVITATION_TTL_HOURS||72)*3600_000);security.audit(userId(response),"invitation.created","invitation",created.invitation.id,response.locals.requestId||"",{role:parsed.data.role},target);response.status(201).json({invitation:{...created.invitation,...(process.env.NODE_ENV!=="production"?{developmentAcceptToken:created.token}:{})},delivery:process.env.NODE_ENV!=="production"?"development-link-only":"not-configured"});}catch{response.status(403).json({error:"Invitation could not be created"});}});
  app.get("/api/invitations",(_request,response)=>response.json({invitations:security.pendingInvitations(userId(response))}));
  app.post("/api/invitations/accept",invitationAcceptRate,(request,response)=>{const parsed=z.object({token:z.string().min(32).max(200)}).strict().safeParse(request.body);if(!parsed.success){response.status(400).json({error:"Invitation is invalid or expired"});return;}try{const workspace=security.acceptInvitation(userId(response),parsed.data.token);security.audit(userId(response),"invitation.accepted","workspace",workspace.id,response.locals.requestId||"",{},workspace.id);response.json({workspace});}catch{response.status(400).json({error:"Invitation is invalid or expired"});}});
  app.post("/api/invitations/:id/reject",invitationRate,(request,response)=>{if(!security.rejectInvitation(userId(response),String(request.params.id))){response.status(404).json({error:"Invitation not found"});return;}response.status(204).end();});
  app.patch("/api/workspaces/:id/members/:memberId",(request,response)=>{const parsed=z.object({role:roleSchema}).strict().safeParse(request.body);if(!parsed.success){response.status(400).json({error:"Invalid member role"});return;}try{response.json({members:security.changeMemberRole(userId(response),request.params.id,request.params.memberId,parsed.data.role)});}catch(error){response.status(403).json({error:error instanceof Error?error.message:"Workspace access denied"});}});
  app.delete("/api/workspaces/:id/members/:memberId",(request,response)=>{try{if(!security.removeMember(userId(response),request.params.id,request.params.memberId)){response.status(404).json({error:"Workspace member not found"});return;}response.status(204).end();}catch(error){response.status(403).json({error:error instanceof Error?error.message:"Workspace access denied"});}});
  app.post("/api/workspaces/:id/leave",(request,response)=>{try{security.leaveWorkspace(userId(response),request.params.id);response.status(204).end();}catch(error){response.status(403).json({error:error instanceof Error?error.message:"Workspace access denied"});}});
  app.delete("/api/workspaces/:id",deletionRate,(request,response)=>{const parsed=z.object({nameConfirmation:z.string().max(80)}).strict().safeParse(request.body);if(!parsed.success){response.status(400).json({error:"Workspace confirmation is required"});return;}try{security.deleteWorkspace(userId(response),String(request.params.id),parsed.data.nameConfirmation);response.status(204).end();}catch(error){response.status(403).json({error:error instanceof Error?error.message:"Workspace deletion failed"});}});
  app.get("/api/workspaces/local-claim",(_request,response)=>response.json({claim:security.localWorkspacePreview(userId(response))}));
  app.post("/api/workspaces/local-claim",(request,response)=>{const parsed=z.object({workspaceId:z.string().uuid(),confirmation:z.literal("CLAIM LOCAL WORKSPACE")}).strict().safeParse(request.body);if(!parsed.success){response.status(400).json({error:"Explicit claim confirmation is required"});return;}try{const workspace=security.claimLocalWorkspace(userId(response),parsed.data.workspaceId);response.json({workspace});}catch{response.status(409).json({error:"Local workspace could not be claimed"});}});

  app.use("/api",(request,response,next)=>{if(!authEnabled){next();return;}try{let required:"viewer"|"member"|"admin"="viewer";if(request.path.startsWith("/vault/")||request.path==="/usage/limits")required="admin";else if(request.path==="/providers"||request.path.startsWith("/openrouter/")||request.path.startsWith("/models")||request.path.startsWith("/limits"))required="member";else if(request.method!=="GET"&&!["/auth/logout","/auth/logout-all"].includes(request.path))required="member";security.authorize(userId(response),workspaceId(response),required);next();}catch{response.status(403).json({error:"Workspace access denied",requestId:response.locals.requestId});}});

  app.get("/api/providers", async (request, response) => {
    try {
      const capability = request.query.capability === "coding" ? "coding" : "chat";
      const escalateToGemini = request.query.escalateToGemini === "true";
      response.json({ providers: await providerOptions(capability, userProviderAccounts(response), { escalateToGemini }) });
    } catch {
      response.status(502).json({ error: "Provider discovery failed", providers: [], requestId: response.locals.requestId });
    }
  });

  app.get("/api/vault/accounts",(_request,response)=>response.json({accounts:security.listAccounts(userId(response),workspaceId(response))}));
  app.get("/api/audit-events",(request,response)=>{const parsed=z.object({limit:z.coerce.number().int().min(1).max(200).default(50)}).safeParse(request.query);if(!parsed.success){response.status(400).json({error:"Invalid audit pagination"});return;}try{response.json({events:security.auditEvents(userId(response),workspaceId(response),parsed.data.limit)});}catch{response.status(403).json({error:"Workspace access denied"});}});
  app.get("/api/settings",(_request,response)=>response.json({settings:security.settings(userId(response),workspaceId(response))}));
  app.put("/api/settings",(request,response)=>{const routeId=z.string().trim().min(1).max(240).regex(/^[A-Za-z0-9_:\/.@+\-#]+$/).nullable();const parsed=z.object({preferredChatAccountId:routeId,preferredCodingAccountId:routeId}).strict().safeParse(request.body);if(!parsed.success){response.status(400).json({error:"Invalid settings"});return;}const allowedExternalIds=new Set([...loadProviderAccounts().map((account)=>account.id),"ollama-local"]);try{response.json({settings:security.setSettings(userId(response),workspaceId(response),parsed.data,allowedExternalIds)});}catch{response.status(400).json({error:"Invalid workspace route selection"});}});
  function triggerWorkspaceCatalogRefresh(response: express.Response, provider?: ProviderName) {
    invalidateProviderCatalogCache(provider);
    const accounts = userProviderAccounts(response);
    if (provider) void refreshProviderCatalog(provider, accounts).catch(() => {});
    else void getUnifiedModelCatalog(accounts, { forceRefresh: true }).catch(() => {});
  }

  app.post("/api/vault/accounts",async(request,response)=>{const parsed=vaultCreateSchema.safeParse(request.body);if(!parsed.success){response.status(400).json({error:"Invalid provider account",details:parsed.error.flatten()});return;}try{if(parsed.data.provider==="openai"||parsed.data.provider==="anthropic"){response.status(400).json({error:"Paid-only providers are excluded under the free-only policy"});return;}if(parsed.data.provider==="openrouter")await validatedOpenRouterModel(parsed.data.model,"pool",parsed.data.apiKey,true);const account=security.createAccount(userId(response),workspaceId(response),parsed.data);security.audit(userId(response),"credential.created","provider_account",account.id,response.locals.requestId||"",{provider:account.provider},workspaceId(response));triggerWorkspaceCatalogRefresh(response,account.provider as ProviderName);response.status(201).json({account});}catch{response.status(400).json({error:"Provider account could not be created"});}});
  app.patch("/api/vault/accounts/:id",async(request,response)=>{const parsed=vaultUpdateSchema.safeParse(request.body);if(!parsed.success){response.status(400).json({error:"Invalid provider account update"});return;}try{const existing=security.accountForUser(userId(response),workspaceId(response),request.params.id);if(!existing){response.status(404).json({error:"Provider account not found"});return;}if(existing.provider==="openrouter"&&parsed.data.model)await validatedOpenRouterModel(parsed.data.model,"pool",existing.apiKey,true);const account=security.updateAccount(userId(response),workspaceId(response),request.params.id,parsed.data);if(existing.provider==="openrouter"&&parsed.data.model)security.addAccountModel(userId(response),workspaceId(response),request.params.id,parsed.data.model);security.audit(userId(response),"credential.changed","provider_account",account!.id,response.locals.requestId||"",{fields:Object.keys(parsed.data)},workspaceId(response));triggerWorkspaceCatalogRefresh(response,existing.provider as ProviderName);response.json({account:security.listAccounts(userId(response),workspaceId(response)).find((item)=>item.id===request.params.id)});}catch{response.status(400).json({error:"Provider account could not be updated"});}});
  const vaultModelSchema=z.object({modelId:z.string().trim().min(3).max(240)}).strict();
  app.post("/api/vault/accounts/:id/models",async(request,response)=>{const parsed=vaultModelSchema.safeParse(request.body);if(!parsed.success){response.status(400).json({error:"Invalid model selection"});return;}try{const existing=security.accountForUser(userId(response),workspaceId(response),request.params.id);if(!existing||existing.provider!=="openrouter"){response.status(404).json({error:"OpenRouter account not found"});return;}await validatedOpenRouterModel(parsed.data.modelId,"pool",existing.apiKey,true);const account=security.addAccountModel(userId(response),workspaceId(response),request.params.id,parsed.data.modelId)!;security.audit(userId(response),"route.added","provider_account",account.id,response.locals.requestId||"",{modelId:parsed.data.modelId},workspaceId(response));triggerWorkspaceCatalogRefresh(response,"openrouter");response.status(201).json({account});}catch{response.status(400).json({error:"Model route could not be added"});}});
  const vaultModelsSchema=z.object({modelIds:z.array(z.string().trim().min(3).max(240)).min(1).max(10)}).strict();
  app.put("/api/vault/accounts/:id/models",async(request,response)=>{const parsed=vaultModelsSchema.safeParse(request.body);if(!parsed.success||new Set(parsed.success?parsed.data.modelIds:[]).size!==(parsed.success?parsed.data.modelIds.length:0)){response.status(400).json({error:"Invalid model selection"});return;}try{const existing=security.accountForUser(userId(response),workspaceId(response),request.params.id);if(!existing||existing.provider!=="openrouter"){response.status(404).json({error:"OpenRouter account not found"});return;}await Promise.all(parsed.data.modelIds.map((modelId)=>validatedOpenRouterModel(modelId,"pool",existing.apiKey,true)));const account=security.replaceAccountModels(userId(response),workspaceId(response),request.params.id,parsed.data.modelIds)!;security.audit(userId(response),"routes.replaced","provider_account",account.id,response.locals.requestId||"",{modelIds:parsed.data.modelIds},workspaceId(response));triggerWorkspaceCatalogRefresh(response,"openrouter");response.json({account});}catch{response.status(400).json({error:"Model routes could not be replaced"});}});
  app.delete("/api/vault/accounts/:id/models",async(request,response)=>{const parsed=vaultModelSchema.safeParse(request.body);if(!parsed.success){response.status(400).json({error:"Invalid model selection"});return;}if(!security.removeAccountModel(userId(response),workspaceId(response),request.params.id,parsed.data.modelId)){response.status(404).json({error:"Model route not found"});return;}security.audit(userId(response),"route.removed","provider_account",request.params.id,response.locals.requestId||"",{modelId:parsed.data.modelId},workspaceId(response));triggerWorkspaceCatalogRefresh(response,"openrouter");response.status(204).end();});
  app.delete("/api/vault/accounts/:id",(request,response)=>{const existing=security.accountForUser(userId(response),workspaceId(response),request.params.id);if(!security.deleteAccountCredential(userId(response),workspaceId(response),request.params.id)){response.status(404).json({error:"Provider account not found"});return;}security.audit(userId(response),"credential.deleted","provider_account",request.params.id,response.locals.requestId||"",{},workspaceId(response));triggerWorkspaceCatalogRefresh(response,existing?.provider as ProviderName|undefined);response.status(204).end();});
  app.post("/api/vault/accounts/:id/test",async(request,response)=>{const account=security.accountForUser(userId(response),workspaceId(response),request.params.id);if(!account){response.status(404).json({error:"Provider account not found"});return;}const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),10_000);try{await executeProvider(account,{messages:[{role:"user",content:"Reply with OK."}],temperature:0},controller.signal);const updated=security.updateHealth(userId(response),workspaceId(response),account.id,true,"Connection succeeded");security.audit(userId(response),"credential.tested","provider_account",account.id,response.locals.requestId||"",{healthy:true},workspaceId(response));response.json({account:updated});}catch{const updated=security.updateHealth(userId(response),workspaceId(response),account.id,false,"Connection failed");security.audit(userId(response),"credential.tested","provider_account",account.id,response.locals.requestId||"",{healthy:false},workspaceId(response));response.status(502).json({error:"Provider connection test failed",account:updated});}finally{clearTimeout(timer);}});

  app.get("/api/openrouter/models", async (request, response) => {
    const controller=new AbortController();const cancel=()=>controller.abort();request.once("aborted",cancel);response.once("close",cancel);
    const catalog = await getOpenRouterModelCatalog(false,controller.signal,openRouterDiscoveryKey(response));
    request.removeListener("aborted",cancel);response.removeListener("close",cancel);
    const freeModels = catalog.models.filter((model) => model.free && !isModelMarkedNonFree("openrouter", model.id));
    response.status(!catalog.stale || freeModels.length ? 200 : 503).json({ ...catalog, models: freeModels, excludedPaidCount: catalog.models.length - freeModels.length });
  });

  app.post("/api/openrouter/models/refresh", async (request, response) => {
    const controller=new AbortController();const cancel=()=>controller.abort();request.once("aborted",cancel);response.once("close",cancel);
    const catalog = await getOpenRouterModelCatalog(true,controller.signal,openRouterDiscoveryKey(response));
    request.removeListener("aborted",cancel);response.removeListener("close",cancel);
    const freeModels = catalog.models.filter((model) => model.free && !isModelMarkedNonFree("openrouter", model.id));
    response.status(!catalog.stale || freeModels.length ? 200 : 503).json({ ...catalog, models: freeModels, excludedPaidCount: catalog.models.length - freeModels.length });
  });

  app.get("/api/models", async (request, response) => {
    const controller=new AbortController();const cancel=()=>controller.abort();request.once("aborted",cancel);response.once("close",cancel);
    try {
      const includeGemini = request.query.escalateToGemini === "true";
      const catalog = await getUnifiedModelCatalog(userProviderAccounts(response), { forceRefresh: false, signal: controller.signal, includeGemini });
      response.json(catalog);
    } catch {
      response.status(502).json({ error: "Unified model discovery failed", models: [], providers: [], fetchedAt: null, stale: true });
    } finally {
      request.removeListener("aborted",cancel);response.removeListener("close",cancel);
    }
  });

  app.post("/api/models/refresh", async (request, response) => {
    const controller=new AbortController();const cancel=()=>controller.abort();request.once("aborted",cancel);response.once("close",cancel);
    try {
      const includeGemini = request.query.escalateToGemini === "true";
      const catalog = await getUnifiedModelCatalog(userProviderAccounts(response), { forceRefresh: true, signal: controller.signal, includeGemini });
      response.json(catalog);
    } catch {
      response.status(502).json({ error: "Unified model discovery failed", models: [], providers: [], fetchedAt: null, stale: true });
    } finally {
      request.removeListener("aborted",cancel);response.removeListener("close",cancel);
    }
  });

  async function buildLimitsResponse(request: express.Request, response: express.Response, forceRefresh: boolean) {
    const controller=new AbortController();const cancel=()=>controller.abort();request.once("aborted",cancel);response.once("close",cancel);
    try {
      const accounts = userProviderAccounts(response);
      const tracker = activeLimitsTracker(response);
      const shouldProbeOllama = accounts.some((account) => account.provider === "ollama")
        || (process.env.OLLAMA_ENABLED !== "false" && (Boolean(process.env.OLLAMA_BASE_URL?.trim()) || process.env.NODE_TEST_CONTEXT === undefined));
      const ollamaAccount = accounts.find((account) => account.provider === "ollama");
      const [ollamaResult] = await Promise.all([
        shouldProbeOllama ? discoverOllamaStatus(ollamaAccount?.baseUrl, controller.signal) : Promise.resolve({ online: false, models: [], loadedModels: [], status: { provider: "ollama" as const, status: "offline" as const, modelCount: 0, fetchedAt: null } }),
        tracker.refreshLiveKeyInfo(accounts, workspaceId(response), forceRefresh, controller.signal),
      ]);
      const effectiveAccounts = !ollamaAccount && shouldProbeOllama
        ? [...accounts, { id: "ollama-local", keyId: "local:ollama", label: "Local Ollama", source: "local" as const, provider: "ollama" as const, apiKey: "ollama-local", model: ollamaResult.models[0]?.modelId || "", priority: 999, enabled: true, baseUrl: (process.env.OLLAMA_BASE_URL?.trim() || defaultProviderBaseUrls.ollama!).replace(/\/+$/, "") }]
        : accounts;
      response.json(tracker.snapshot(effectiveAccounts, { workspaceId: workspaceId(response), ollamaOnline: ollamaResult.online }));
    } finally {
      request.removeListener("aborted",cancel);response.removeListener("close",cancel);
    }
  }

  app.get("/api/limits", async (request, response) => {
    await buildLimitsResponse(request, response, false);
  });

  app.post("/api/limits/refresh", async (request, response) => {
    await buildLimitsResponse(request, response, true);
  });

  app.post("/api/limits/:keyId/reset", async (request, response) => {
    const keyId = String(request.params.keyId || "").trim();
    if (!keyId || keyId.length > 200) { response.status(400).json({ error: "Invalid key ID" }); return; }
    const tracker = activeLimitsTracker(response);
    tracker.clearCooldown(keyId);
    await buildLimitsResponse(request, response, false);
  });

  app.get("/api/usage", (request, response) => {
    const filters=z.object({from:z.string().datetime().optional(),to:z.string().datetime().optional(),provider:z.string().max(60).optional(),model:z.string().max(240).optional(),accountId:z.string().uuid().optional(),conversationId:z.string().uuid().optional(),agentRunId:z.string().max(64).optional()}).safeParse(request.query);
    if(!filters.success){response.status(400).json({error:"Invalid usage filters"});return;}
    const usage=security.usage(userId(response),workspaceId(response),filters.data);
    const buckets=new Map<string,{provider:string;requests:number;successes:number;failures:number;latencyTotal:number}>();
    for(const event of usage.events){if(typeof event.provider!=="string")continue;const bucket=buckets.get(event.provider)??{provider:event.provider,requests:0,successes:0,failures:0,latencyTotal:0};bucket.requests+=1;event.status==="success"?bucket.successes+=1:bucket.failures+=1;bucket.latencyTotal+=Number(event.latency_ms)||0;buckets.set(event.provider,bucket);}
    response.json({...usage,startedAt:usage.events.length?String(usage.events.at(-1)?.created_at):null,providers:[...buckets.values()].map(({latencyTotal,...bucket})=>({...bucket,averageLatencyMs:bucket.requests?Math.round(latencyTotal/bucket.requests):0})),limits:security.limitStatus(userId(response),workspaceId(response))});
  });
  app.put("/api/usage/limits",(request,response)=>{const parsed=z.object({dailyRequests:z.number().int().positive().max(1_000_000).nullable(),monthlyRequests:z.number().int().positive().max(10_000_000).nullable(),warningPercent:z.number().int().min(1).max(100)}).strict().safeParse(request.body);if(!parsed.success){response.status(400).json({error:"Invalid usage limits"});return;}try{response.json({limits:security.setUsageLimits(userId(response),workspaceId(response),parsed.data)});}catch{response.status(403).json({error:"Workspace access denied"});}});
  app.use((request,response,next)=>{if(!authEnabled||request.method!=="POST"||!["/api/chat","/api/chat/stream","/api/compare","/api/agent/run"].includes(request.path)){next();return;}const limits=security.limitStatus(userId(response),workspaceId(response));if(limits.daily.reached||limits.monthly.reached){response.status(429).json({error:"Configured usage limit reached",category:"local_quota",limits});return;}next();});

  app.post("/api/conversations", async (request, response) => {
    const parsed = z.object({ title: conversationTitleSchema.optional() }).strict().safeParse(request.body);
    if (!parsed.success) { response.status(400).json({ error: "Invalid conversation", details: parsed.error.flatten() }); return; }
    try { response.status(201).json({ conversation: await conversations.create(await conversationWorkspace(response),parsed.data.title) }); }
    catch (error) { logConversationDbError(response,"create_conversation",error); response.status(503).json({ error: "Conversation database unavailable" }); }
  });

  app.get("/api/conversations", async (request, response) => {
    const parsed = listConversationsSchema.safeParse(request.query);
    if (!parsed.success) { response.status(400).json({ error: "Invalid conversation pagination", details: parsed.error.flatten() }); return; }
    try { response.json(await conversations.list(await conversationWorkspace(response),{...parsed.data,archived:parsed.data.archived==="all"?"all":parsed.data.archived==="true"})); }
    catch (error) { const isCursor=error instanceof Error&&/cursor/i.test(error.message); if(!isCursor)logConversationDbError(response,"list_conversations",error); response.status(isCursor ? 400 : 503).json({ error: isCursor ? (error as Error).message : "Conversation database unavailable" }); }
  });

  app.get("/api/conversations/search", async (request, response) => {
    const parsed = listConversationsSchema.extend({ q: z.string().trim().min(1).max(120) }).safeParse(request.query);
    if (!parsed.success) { response.status(400).json({ error: "Invalid conversation search", details: parsed.error.flatten() }); return; }
    try { response.json(await conversations.list(await conversationWorkspace(response),{ limit: parsed.data.limit, cursor: parsed.data.cursor, search: parsed.data.q,archived:parsed.data.archived==="all"?"all":parsed.data.archived==="true" })); }
    catch (error) { const isCursor=error instanceof Error&&/cursor/i.test(error.message); if(!isCursor)logConversationDbError(response,"search_conversations",error); response.status(isCursor ? 400 : 503).json({ error: isCursor ? (error as Error).message : "Conversation database unavailable" }); }
  });

  app.post("/api/conversations/import", async (request, response) => {
    const parsed = importConversationsSchema.safeParse(request.body);
    if (!parsed.success) { response.status(400).json({ error: "Invalid conversation import", details: parsed.error.flatten() }); return; }
    try { const imported = await conversations.import(await conversationWorkspace(response),parsed.data.importId,parsed.data.conversations); response.status(imported.duplicate?200:201).json({ imported: imported.conversations.length, conversations: imported.conversations,duplicate:imported.duplicate }); }
    catch (error) { logConversationDbError(response,"import_conversations",error); response.status(503).json({ error: "Conversation database unavailable" }); }
  });

  app.delete("/api/conversations", async (request, response) => {
    const parsed = z.object({ confirm: z.literal("DELETE_ALL") }).strict().safeParse(request.body);
    if (!parsed.success) { response.status(400).json({ error: "Explicit delete confirmation is required" }); return; }
    try { response.json({ deleted: await conversations.deleteAll(await conversationWorkspace(response)) }); }
    catch (error) { logConversationDbError(response,"delete_all_conversations",error); response.status(503).json({ error: "Conversation database unavailable" }); }
  });

  app.get("/api/conversations/export",async(_request,response)=>{try{const data=await conversations.exportWorkspace(await conversationWorkspace(response));response.setHeader("content-disposition",`attachment; filename="fate-workspace-${new Date().toISOString().slice(0,10)}.json"`);response.json({exportedAt:new Date().toISOString(),providerLogNotice:"Deleting FATE data cannot delete logs retained by upstream providers.",...data});}catch(error){logConversationDbError(response,"export_workspace",error);response.status(503).json({error:"Conversation database unavailable"});}});

  app.get("/api/conversations/:id/export",async(request,response)=>{if(!conversationIdSchema.safeParse(request.params.id).success){response.status(400).json({error:"Invalid conversation ID"});return;}try{const conversation=await conversations.exportConversation(await conversationWorkspace(response),request.params.id);if(!conversation){response.status(404).json({error:"Conversation not found"});return;}response.setHeader("content-disposition",`attachment; filename="fate-conversation-${conversation.id}.json"`);response.json({exportedAt:new Date().toISOString(),providerLogNotice:"Deleting FATE data cannot delete logs retained by upstream providers.",conversation});}catch(error){logConversationDbError(response,"export_conversation",error);response.status(503).json({error:"Conversation database unavailable"});}});

  app.get("/api/conversations/:id", async (request, response) => {
    if (!conversationIdSchema.safeParse(request.params.id).success) { response.status(400).json({ error: "Invalid conversation ID" }); return; }
    const query=z.object({limit:z.coerce.number().int().min(1).max(500).default(100),cursor:z.string().max(500).optional()}).safeParse(request.query);if(!query.success){response.status(400).json({error:"Invalid message pagination"});return;}
    try { const conversation = await conversations.load(await conversationWorkspace(response),request.params.id,query.data); if (!conversation) { response.status(404).json({ error: "Conversation not found" }); return; } response.json({ conversation }); }
    catch (error) { logConversationDbError(response,"load_conversation",error); response.status(503).json({ error: "Conversation database unavailable" }); }
  });

  app.patch("/api/conversations/:id", async (request, response) => {
    if (!conversationIdSchema.safeParse(request.params.id).success) { response.status(400).json({ error: "Invalid conversation ID" }); return; }
    const parsed = z.object({ title: conversationTitleSchema }).strict().safeParse(request.body);
    if (!parsed.success) { response.status(400).json({ error: "Invalid conversation title", details: parsed.error.flatten() }); return; }
    try { const conversation = await conversations.rename(await conversationWorkspace(response),request.params.id, parsed.data.title); if (!conversation) { response.status(404).json({ error: "Conversation not found" }); return; } response.json({ conversation }); }
    catch (error) { logConversationDbError(response,"rename_conversation",error); response.status(503).json({ error: "Conversation database unavailable" }); }
  });

  app.put("/api/conversations/:id/messages", async (request, response) => {
    if (!conversationIdSchema.safeParse(request.params.id).success) { response.status(400).json({ error: "Invalid conversation ID" }); return; }
    const parsed = z.object({ title: conversationTitleSchema.optional(), messages: z.array(persistedMessageSchema).max(500) }).strict().safeParse(request.body);
    if (!parsed.success) { response.status(400).json({ error: "Invalid conversation messages", details: parsed.error.flatten() }); return; }
    try { const conversation = await conversations.replaceMessages(await conversationWorkspace(response),request.params.id, parsed.data.messages as PersistedMessage[], parsed.data.title); if (!conversation) { response.status(404).json({ error: "Conversation not found" }); return; } response.json({ conversation }); }
    catch (error) { logConversationDbError(response,"replace_messages",error); response.status(503).json({ error: "Conversation database unavailable" }); }
  });

  app.delete("/api/conversations/:id", async (request, response) => {
    if (!conversationIdSchema.safeParse(request.params.id).success) { response.status(400).json({ error: "Invalid conversation ID" }); return; }
    try { if (!await conversations.delete(await conversationWorkspace(response),request.params.id)) { response.status(404).json({ error: "Conversation not found" }); return; } response.status(204).end(); }
    catch (error) { logConversationDbError(response,"delete_conversation",error); response.status(503).json({ error: "Conversation database unavailable" }); }
  });

  app.patch("/api/conversations/:id/archive",async(request,response)=>{if(!conversationIdSchema.safeParse(request.params.id).success){response.status(400).json({error:"Invalid conversation ID"});return;}const parsed=z.object({archived:z.boolean()}).strict().safeParse(request.body);if(!parsed.success){response.status(400).json({error:"Invalid archive state"});return;}try{const conversation=await conversations.archive(await conversationWorkspace(response),request.params.id,parsed.data.archived);if(!conversation){response.status(404).json({error:"Conversation not found"});return;}response.json({conversation});}catch(error){logConversationDbError(response,"archive_conversation",error);response.status(503).json({error:"Conversation database unavailable"});}});

  app.post("/api/conversations/:id/messages",async(request,response)=>{if(!conversationIdSchema.safeParse(request.params.id).success){response.status(400).json({error:"Invalid conversation ID"});return;}const parsed=persistedMessageSchema.safeParse(request.body);if(!parsed.success||parsed.success&&parsed.data.role!=="user"){response.status(400).json({error:"Invalid user message"});return;}try{const message=await conversations.appendMessage(await conversationWorkspace(response),request.params.id,parsed.data as PersistedMessage);if(!message){response.status(404).json({error:"Conversation not found"});return;}response.status(201).json({message});}catch(error){logConversationDbError(response,"append_message",error);response.status(503).json({error:"Conversation database unavailable"});}});

  app.get("/api/agent/workspace", async (_request, response) => {
    try {
      const root = userWorkspace(response);
      const git = await gitWorkspaceStatus(root);
      response.json({ workspace: root.split(/[\\/]/).at(-1), git, allowedCommands });
    } catch (error) {
      response.status(500).json({ error: error instanceof Error ? error.message : "Workspace inspection failed" });
    }
  });

  app.post("/api/chat", async (request, response) => {
    const parsed = chatSchema.safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: "Invalid chat request", details: parsed.error.flatten() });
      return;
    }

    const tracker = activeLimitsTracker(response);
    let accounts;
    try { accounts = await routingAccounts("chat", parsed.data.preferredAccountId, userProviderAccounts(response), tracker, { escalateToGemini: parsed.data.escalateToGemini }); }
    catch (error) { response.status(400).json({ error: error instanceof Error ? error.message : "Invalid model route" }); return; }
    const startedAt = Date.now();
    try {
      const routed = await routeChat(accounts, parsed.data, tracker, workspaceId(response), { requestId: response.locals.requestId });
      const latencyMs = Date.now() - startedAt;
      recordRequest(true, latencyMs, routed.attempts.length);
      if (authEnabled) security.recordUsage({ userId: userId(response),workspaceId:workspaceId(response), requestId: response.locals.requestId || randomUUID(), kind: "chat", provider: routed.result.provider, model: routed.result.model, accountId: routed.result.accountId, status: "success", latencyMs, failoverAttempts: routed.attempts.length, ...routed.result.usage, ...await verifiedUsageCost(routed.result) });
      response.json({
        message: routed.result.text,
        route: {
          provider: routed.result.provider,
          accountId: routed.result.accountId,
          model: routed.result.model,
          failedAttempts: routed.attempts.length,
          fallbackUsed: routed.fallbackUsed,
          ...(routed.fallbackReason ? { fallbackReason: routed.fallbackReason } : {}),
          latencyMs,
        },
      });
    } catch (error) {
      recordRequest(false, Date.now() - startedAt);
      if (authEnabled) security.recordUsage({ userId: userId(response),workspaceId:workspaceId(response), requestId: response.locals.requestId || randomUUID(), kind: "chat", status: "failure", errorCategory: error instanceof NoRouteError ? "provider_unavailable" : "unknown", latencyMs: Date.now() - startedAt, failoverAttempts: error instanceof NoRouteError ? error.attempts.length : 0 });
      if (error instanceof NoRouteError) {
        response.status(accounts.length ? 502 : 503).json({
          error: error.message,
          attempts: error.attempts.map(({ accountId, provider, status, reason }) => ({ accountId, provider, status, reason })),
        });
        return;
      }
      response.status(500).json({ error: "Unexpected routing failure" });
    }
  });

  app.post("/api/chat/generations/:id/cancel",(request,response)=>{const generationId=z.string().uuid().safeParse(request.params.id);if(!generationId.success){response.status(400).json({error:"Invalid generation ID"});return;}const generation=activeGenerations.get(generationId.data);if(!generation||generation.userId!==userId(response)||generation.workspaceId!==workspaceId(response)){response.status(404).json({error:"Active generation not found"});return;}generation.controller.abort();response.status(202).json({generationId:generationId.data,status:"cancelling"});});

  app.post("/api/chat/stream", async (request, response) => {
    const parsed = chatSchema.safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: "Invalid chat request", details: parsed.error.flatten() });
      return;
    }
    const ownerId=userId(response);if(activeGenerationCount(ownerId)>=chatConcurrencyLimit()){response.status(429).json({error:"Too many active chat generations",category:"concurrency_limit"});return;}
    const generationId=randomUUID();const controller = new AbortController();activeGenerations.set(generationId,{userId:ownerId,workspaceId:workspaceId(response),controller,startedAt:Date.now()});response.setHeader("x-generation-id",generationId);
    const abort = () => { if (!response.writableEnded) controller.abort(); };
    const removeDisconnectListeners = () => { request.removeListener("aborted", abort); response.removeListener("close", abort); };
    request.once("aborted", abort);
    response.once("close", abort);
    let persistenceWorkspaceId:string|null=null;
    if(parsed.data.conversationId&&parsed.data.userMessageId&&parsed.data.assistantMessageId){const last=parsed.data.messages.at(-1);if(last?.role!=="user"){activeGenerations.delete(generationId);removeDisconnectListeners();response.status(400).json({error:"The persisted chat request must end with a user message"});return;}try{persistenceWorkspaceId=await conversationWorkspace(response);const created=await conversations.beginGeneration(persistenceWorkspaceId,{id:generationId,conversationId:parsed.data.conversationId,userMessage:{id:parsed.data.userMessageId,content:last.content,createdAt:new Date().toISOString()},assistantMessageId:parsed.data.assistantMessageId,routingMode:parsed.data.preferredAccountId?"manual":"automatic",preferredAccountId:parsed.data.preferredAccountId});if(!created){activeGenerations.delete(generationId);removeDisconnectListeners();response.status(404).json({error:"Conversation not found"});return;}}catch(error){logConversationDbError(response,"begin_generation",error);activeGenerations.delete(generationId);removeDisconnectListeners();response.status(503).json({error:"Conversation database unavailable"});return;}}
    const tracker = activeLimitsTracker(response);
    const configured = userProviderAccounts(response);
    let accounts;
    try { accounts = await routingAccounts("chat", parsed.data.preferredAccountId, configured, tracker, { escalateToGemini: parsed.data.escalateToGemini }); }
    catch (error) { activeGenerations.delete(generationId);removeDisconnectListeners(); if (!response.destroyed) response.status(400).json({ error: error instanceof Error ? error.message : "Invalid model route" }); return; }
    if (controller.signal.aborted) { activeGenerations.delete(generationId);removeDisconnectListeners(); return; }
    if (!accounts.length) {
      activeGenerations.delete(generationId);removeDisconnectListeners();
      const geminiOnly = configured.length > 0 && configured.every((account) => account.provider === "gemini") && !parsed.data.escalateToGemini;
      response.status(503).json({ error: geminiOnly ? "Gemini credits are protected by default. Enable 'Escalate to Gemini' or configure a free/local route." : "No provider accounts are configured" });
      return;
    }

    response.status(200);
    response.setHeader("content-type", "text/event-stream; charset=utf-8");
    response.setHeader("cache-control", "no-cache, no-transform");
    response.setHeader("connection", "keep-alive");
    response.setHeader("x-accel-buffering", "no");
    response.flushHeaders();
    response.write(": connected\n\n");
    const keepAlive = setInterval(() => { if (!response.destroyed) response.write(": keep-alive\n\n"); }, 15_000);
    let sequence=0;const send = (event: ChatStreamEventName, value: Record<string,unknown>={}) => { if (!response.destroyed && !response.writableEnded) response.write(encodeSse(event, {generationId,sequence:sequence++,...value})); };
    const startedAt = Date.now();
    let activeRoute: { provider: string; accountId: string; model: string; failedAttempts: number } | null = null;
    let activeAttempt:{provider:string;accountId:string;model:string;position:number;startedAt:string;startedMs:number}|null=null,partialText="",checkpointTimer:NodeJS.Timeout|null=null,checkpointChain=Promise.resolve();
    const checkpoint=()=>{if(!persistenceWorkspaceId)return;const text=partialText;checkpointChain=checkpointChain.catch(()=>undefined).then(async()=>{await conversations.checkpointGeneration(persistenceWorkspaceId!,generationId,text);});};
    const scheduleCheckpoint=()=>{if(!persistenceWorkspaceId||checkpointTimer)return;checkpointTimer=setTimeout(()=>{checkpointTimer=null;checkpoint();},streamCheckpointMs());};
    const safeErrorCategory=(status?:number)=>status===401||status===403?"credentials":status===402?"credit_exhausted":status===429?"rate_limit":status&&status>=500?"provider_unavailable":"network";
    try {
      send("generation_started",{startedAt:new Date(startedAt).toISOString()});
      send("reasoning_status",{status:"not_exposed",message:"Hidden reasoning is not streamed."});
      const routed = await routeChatStream(accounts, parsed.data, controller.signal, {
        onAttempt: async(account, attemptNumber) => {activeRoute={provider:account.provider,accountId:account.id,model:account.model,failedAttempts:attemptNumber-1};activeAttempt={provider:account.provider,accountId:account.id,model:account.model,position:attemptNumber,startedAt:new Date().toISOString(),startedMs:Date.now()};if(persistenceWorkspaceId)await conversations.recordRouteAttempt(persistenceWorkspaceId,generationId,{...activeAttempt,status:"started"});send("route_selected", { provider: account.provider, accountId: account.id, model: account.model, attemptNumber,failedAttempts:attemptNumber-1,fallbackUsed:attemptNumber>1 });},
        onRoute: (account, failedAttempts) => {
          activeRoute = { provider: account.provider, accountId: account.id, model: account.model, failedAttempts };
        },
        onFailover: async(failed) => {if(persistenceWorkspaceId&&activeAttempt)await conversations.recordRouteAttempt(persistenceWorkspaceId,generationId,{provider:activeAttempt.provider,accountId:activeAttempt.accountId,model:activeAttempt.model,position:activeAttempt.position,status:"failed",errorCategory:safeErrorCategory(failed.status),httpStatus:failed.status,latencyMs:Date.now()-activeAttempt.startedMs,startedAt:activeAttempt.startedAt,completedAt:new Date().toISOString()});send("route_failed", { provider: failed.provider, accountId: failed.accountId, status: failed.status, reason: failed.reason });},
        onToken: (text) => {partialText+=text;scheduleCheckpoint();send("token_delta", { text });},
      }, undefined, undefined, tracker, workspaceId(response), { requestId: generationId });
      const latencyMs = Date.now() - startedAt;
      const route = { provider: routed.result.provider, accountId: routed.result.accountId, model: routed.result.model, failedAttempts: routed.attempts.length, fallbackUsed: routed.fallbackUsed, ...(routed.fallbackReason ? { fallbackReason: routed.fallbackReason } : {}), latencyMs };
      recordRequest(true, latencyMs, routed.attempts.length);
      if (authEnabled) security.recordUsage({ userId: userId(response),workspaceId:workspaceId(response), requestId: generationId, kind: "chat", provider: routed.result.provider, model: routed.result.model, accountId: routed.result.accountId, status: "success", latencyMs, failoverAttempts: routed.attempts.length, ...routed.result.usage, ...await verifiedUsageCost(routed.result) });
      if(checkpointTimer){clearTimeout(checkpointTimer);checkpointTimer=null;}await checkpointChain;if(persistenceWorkspaceId){const finishedAttempt=activeAttempt as {provider:string;accountId:string;model:string;position:number;startedAt:string;startedMs:number}|null;if(finishedAttempt)await conversations.recordRouteAttempt(persistenceWorkspaceId,generationId,{provider:finishedAttempt.provider,accountId:finishedAttempt.accountId,model:finishedAttempt.model,position:finishedAttempt.position,status:"succeeded",latencyMs:Date.now()-finishedAttempt.startedMs,startedAt:finishedAttempt.startedAt,completedAt:new Date().toISOString()});await conversations.finalizeGeneration(persistenceWorkspaceId,generationId,{status:"complete",text:routed.result.text,provider:routed.result.provider,accountId:routed.result.accountId,model:routed.result.model,finishReason:routed.result.finishReason,latencyMs,inputTokens:routed.result.usage?.inputTokens,outputTokens:routed.result.usage?.outputTokens,failedAttempts:routed.attempts.length,fallbackUsed:routed.fallbackUsed,fallbackReason:routed.fallbackReason,completedAt:new Date().toISOString()});}
      send("usage", { available:Boolean(routed.result.usage),usage:routed.result.usage??null });
      send("generation_completed", { message: routed.result.text, route,usage:routed.result.usage??null,finishReason:routed.result.finishReason??null });
    } catch (error) {
      const failedLatencyMs=Date.now()-startedAt;recordRequest(false, failedLatencyMs);const failedRoute=activeRoute?{...(activeRoute as {provider:string;accountId:string;model:string;failedAttempts:number}),latencyMs:failedLatencyMs}:null;
      if(checkpointTimer){clearTimeout(checkpointTimer);checkpointTimer=null;}await checkpointChain;
      if(persistenceWorkspaceId){
        try {
          checkpoint();await checkpointChain;
          const status=error instanceof StreamCancelledError?"cancelled":error instanceof StreamInterruptedError?"interrupted":"failed",failedAttempt=activeAttempt as {provider:string;accountId:string;model:string;position:number;startedAt:string;startedMs:number}|null;
          if(failedAttempt)await conversations.recordRouteAttempt(persistenceWorkspaceId,generationId,{provider:failedAttempt.provider,accountId:failedAttempt.accountId,model:failedAttempt.model,position:failedAttempt.position,status:error instanceof StreamCancelledError?"cancelled":"failed",errorCategory:error instanceof StreamCancelledError?"cancelled":error instanceof StreamInterruptedError?"network":"provider_unavailable",latencyMs:Date.now()-failedAttempt.startedMs,startedAt:failedAttempt.startedAt,completedAt:new Date().toISOString()});
          await conversations.finalizeGeneration(persistenceWorkspaceId,generationId,{status,text:partialText,provider:failedRoute?.provider,accountId:failedRoute?.accountId,model:failedRoute?.model,latencyMs:failedLatencyMs,failedAttempts:error instanceof NoRouteError?error.attempts.length:failedRoute?.failedAttempts??0,completedAt:new Date().toISOString()});
        } catch { /* Preserve the honest stream error even when durable storage is unavailable. */ }
      }
      if (authEnabled) security.recordUsage({ userId: userId(response),workspaceId:workspaceId(response), requestId: generationId, kind: "chat", status: error instanceof StreamCancelledError ? "cancelled" : error instanceof StreamInterruptedError ? "interrupted" : "failure", errorCategory: error instanceof StreamCancelledError ? "cancelled" : error instanceof StreamInterruptedError ? "network" : "provider_unavailable", latencyMs: Date.now() - startedAt, failoverAttempts: error instanceof NoRouteError ? error.attempts.length : (activeRoute as { failedAttempts:number } | null)?.failedAttempts || 0 });
      if (error instanceof StreamCancelledError) send("generation_cancelled", { message: "Generation stopped by the client", route: failedRoute });
      else if (error instanceof StreamInterruptedError) send("generation_error", { message: error.message, reason: error.attempt.reason, partial: true, recoverable: true, route: failedRoute });
      else if (error instanceof NoRouteError) send("generation_error", { message: error.message, attempts: error.attempts.map(({ accountId, provider, status, reason }) => ({ accountId, provider, status, reason })), partial: false, recoverable: false });
      else send("generation_error", { message: "Unexpected streaming failure", partial: false, recoverable: false, route: failedRoute });
    } finally {
      clearInterval(keepAlive);
      if(checkpointTimer)clearTimeout(checkpointTimer);
      activeGenerations.delete(generationId);
      removeDisconnectListeners();
      if (!response.destroyed && !response.writableEnded) response.end();
    }
  });

  app.post("/api/compare", async (request, response) => {
    const parsed = compareSchema.safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: "Invalid comparison request", details: parsed.error.flatten() });
      return;
    }
    const tracker = activeLimitsTracker(response);
    const configured = userProviderAccounts(response);
    const requestedAccountIds = parsed.data.accountIds
      ? [...new Set(parsed.data.accountIds)]
      : undefined;
    let accounts;
    try {
      if (requestedAccountIds?.length) {
        const baseAccounts = await routingAccounts("chat", undefined, configured, tracker, { escalateToGemini: parsed.data.escalateToGemini });
        const byId = new Map(baseAccounts.map((account) => [account.id, account]));
        for (const accountId of requestedAccountIds) {
          if (byId.has(accountId)) continue;
          const resolved = await routingAccounts("chat", accountId, configured, tracker, { escalateToGemini: parsed.data.escalateToGemini });
          for (const candidate of resolved) {
            if (!byId.has(candidate.id)) byId.set(candidate.id, candidate);
          }
        }
        accounts = [...byId.values()];
      } else {
        accounts = await routingAccounts("chat", parsed.data.preferredAccountId, configured, tracker, { escalateToGemini: parsed.data.escalateToGemini });
      }
    } catch (error) {
      response.status(400).json({ error: error instanceof Error ? error.message : "Invalid model route" });
      return;
    }
    if (!accounts.length) {
      response.status(503).json({ error: "No provider accounts are configured", results: [] });
      return;
    }
    if (requestedAccountIds?.length && !requestedAccountIds.some((id) => accounts.some((account) => account.id === id))) {
      response.status(400).json({ error: "None of the selected comparison models are available", results: [] });
      return;
    }
    const startedAt = Date.now();
    const results = await compareChat(
      accounts,
      requestedAccountIds?.length ? { ...parsed.data, accountIds: requestedAccountIds } : parsed.data,
      tracker,
      workspaceId(response),
      { requestId: response.locals.requestId },
    );
    const successCount = results.filter((item) => item.ok).length;
    recordRequest(successCount > 0, Date.now() - startedAt, results.length - successCount);
    if (authEnabled) for (const result of results) security.recordUsage({ userId: userId(response),workspaceId:workspaceId(response), requestId: response.locals.requestId || randomUUID(), kind: "compare", provider: result.provider, model: result.model, accountId: result.accountId, status: result.ok ? "success" : "failure", errorCategory: result.ok ? undefined : "provider_error", latencyMs: result.latencyMs, failoverAttempts: 0, ...(result.ok ? result.usage : {}), ...(result.ok ? await verifiedUsageCost(result) : {}) });
    response.status(successCount ? 200 : 502).json({ results });
  });

  app.post("/api/agent/run", async (request, response) => {
    const parsed = agentSchema.safeParse(request.body);
    if (!parsed.success) {
      response.status(400).json({ error: "Invalid coding-agent task", details: parsed.error.flatten() });
      return;
    }
    const tracker = activeLimitsTracker(response);
    let accounts;
    try { accounts = await routingAccounts("coding", parsed.data.preferredAccountId, userProviderAccounts(response), tracker, { escalateToGemini: parsed.data.escalateToGemini }); }
    catch (error) { response.status(error instanceof UnsupportedModelError ? 400 : 502).json({ error: error instanceof Error ? error.message : "Coding model discovery failed" }); return; }
    if (!accounts.length) {
      response.status(503).json({ error: "No provider accounts are configured" });
      return;
    }
    const startedAt = Date.now();
    try {
      const snapshot = await repositorySnapshot(userWorkspace(response));
      const prompt = codingAgentPrompt(parsed.data.task, snapshot);
      const maxProposalAttempts = 3;
      let remainingAccounts = [...accounts];
      let totalFailedAttempts = 0;
      const proposalFailures: string[] = [];
      let routed: Awaited<ReturnType<typeof routeChat>> | null = null;
      let structured: ReturnType<typeof parseAgentProposal> | null = null;

      for (let round = 0; round < maxProposalAttempts && remainingAccounts.length > 0; round += 1) {
        const candidateResult = await routeChat(
          remainingAccounts,
          {
            ...prompt,
            ...(round === 0 && parsed.data.preferredAccountId ? { preferredAccountId: parsed.data.preferredAccountId } : {}),
            escalateToGemini: parsed.data.escalateToGemini,
          },
          tracker,
          workspaceId(response),
          { requestId: response.locals.requestId },
        );
        totalFailedAttempts += candidateResult.attempts.length;
        try {
          structured = parseAgentProposal(candidateResult.result.text, {
            provider: candidateResult.result.provider,
            model: candidateResult.result.model,
            requestId: response.locals.requestId,
            finishReason: candidateResult.result.finishReason,
          });
          routed = candidateResult;
          break;
        } catch (parseError) {
          const isProposalFailure = parseError instanceof AgentProposalError || parseError instanceof Error;
          if (!isProposalFailure) throw parseError;
          proposalFailures.push(`${candidateResult.result.provider}:${candidateResult.result.model} invalid_proposal`);
          totalFailedAttempts += 1;
          const failedModelKey = `${candidateResult.result.provider}:${candidateResult.result.model}`;
          const failedAttemptIds = new Set(candidateResult.attempts.map((item) => item.accountId));
          remainingAccounts = remainingAccounts.filter(
            (account) => `${account.provider}:${account.model}` !== failedModelKey && !failedAttemptIds.has(account.id),
          );
          if (round + 1 >= maxProposalAttempts || !remainingAccounts.length) {
            throw parseError;
          }
          console.info(JSON.stringify({
            level: "info",
            event: "agent_proposal_failover",
            timestamp: new Date().toISOString(),
            requestId: response.locals.requestId || "",
            fromProvider: candidateResult.result.provider,
            fromModel: candidateResult.result.model,
            nextProvider: remainingAccounts[0].provider,
            nextModel: remainingAccounts[0].model,
          }));
        }
      }

      if (!routed || !structured) {
        throw new Error("The selected model did not return a valid structured proposal");
      }

      const proposal = await createProposal(snapshot.root, structured, workspacePrincipal(response));
      const git = await gitWorkspaceStatus(snapshot.root);
      const latencyMs = Date.now() - startedAt;
      const fallbackUsed = routed.fallbackUsed || proposalFailures.length > 0;
      const combinedFallbackReason = [routed.fallbackReason, proposalFailures[0]].filter(Boolean).join("; ") || undefined;
      recordRequest(true, latencyMs, totalFailedAttempts);
      if (authEnabled) security.recordUsage({ userId: userId(response),workspaceId:workspaceId(response), requestId: response.locals.requestId || randomUUID(), kind: "agent", provider: routed.result.provider, model: routed.result.model, accountId: routed.result.accountId, agentRunId: proposal.id, status: "success", latencyMs, failoverAttempts: totalFailedAttempts, ...routed.result.usage, ...await verifiedUsageCost(routed.result) });
      response.json({
        proposal,
        repository: snapshot.rootName,
        filesScanned: snapshot.files,
        route: { provider: routed.result.provider, accountId: routed.result.accountId, model: routed.result.model, failedAttempts: totalFailedAttempts, fallbackUsed, ...(combinedFallbackReason ? { fallbackReason: combinedFallbackReason } : {}), latencyMs },
        git,
        mode: "awaiting-approval",
      });
    } catch (error) {
      recordRequest(false, Date.now() - startedAt);
      if (authEnabled) security.recordUsage({ userId: userId(response),workspaceId:workspaceId(response), requestId: response.locals.requestId || randomUUID(), kind: "agent", status: "failure", errorCategory: error instanceof NoRouteError ? "provider_unavailable" : "agent_error", latencyMs: Date.now() - startedAt, failoverAttempts: error instanceof NoRouteError ? error.attempts.length : 0 });
      if (error instanceof NoRouteError) {
        response.status(502).json({ error: error.message });
        return;
      }
      response.status(500).json({ error: error instanceof Error ? error.message : "Coding agent failed" });
    }
  });

  app.post("/api/agent/proposals/:id/apply", async (request, response) => {
    if (!idSchema.safeParse(request.params.id).success) { response.status(400).json({ error: "Invalid proposal ID" }); return; }
    try {
      const applied = await applyProposal(request.params.id, workspacePrincipal(response));
      const git = await gitWorkspaceStatus(userWorkspace(response));
      response.json({ ...applied, git });
    }
    catch (error) { response.status(409).json({ error: error instanceof Error ? error.message : "Proposal could not be applied" }); }
  });

  app.post("/api/agent/proposals/:id/reject", (request, response) => {
    if (!idSchema.safeParse(request.params.id).success) { response.status(400).json({ error: "Invalid proposal ID" }); return; }
    try { response.json({ proposal: rejectProposal(request.params.id, workspacePrincipal(response)) }); }
    catch (error) { response.status(409).json({ error: error instanceof Error ? error.message : "Proposal could not be rejected" }); }
  });

  app.post("/api/agent/rollbacks/:id", async (request, response) => {
    if (!idSchema.safeParse(request.params.id).success) { response.status(400).json({ error: "Invalid rollback ID" }); return; }
    try {
      const rolled = await rollbackApply(request.params.id, workspacePrincipal(response));
      const git = await gitWorkspaceStatus(userWorkspace(response));
      response.json({ ...rolled, git });
    }
    catch (error) { response.status(409).json({ error: error instanceof Error ? error.message : "Rollback failed" }); }
  });

  app.post("/api/agent/commands", async (request, response) => {
    const parsed = commandSchema.safeParse(request.body);
    if (!parsed.success) { response.status(400).json({ error: "Command is not in the allowlist" }); return; }
    try { response.status(201).json({ command: await proposeCommand(userWorkspace(response), parsed.data.command, workspacePrincipal(response)) }); }
    catch (error) { response.status(400).json({ error: error instanceof Error ? error.message : "Command request failed" }); }
  });

  app.post("/api/agent/commands/:id/execute", async (request, response) => {
    if (!idSchema.safeParse(request.params.id).success) { response.status(400).json({ error: "Invalid command ID" }); return; }
    try { response.status(202).json({ command: await executeCommand(request.params.id, userWorkspace(response), workspacePrincipal(response)) }); }
    catch (error) { response.status(409).json({ error: error instanceof Error ? error.message : "Command could not start" }); }
  });

  app.get("/api/agent/commands/:id", (request, response) => {
    if (!idSchema.safeParse(request.params.id).success) { response.status(400).json({ error: "Invalid command ID" }); return; }
    try { response.json({ command: commandStatus(request.params.id, workspacePrincipal(response)) }); }
    catch (error) { response.status(404).json({ error: error instanceof Error ? error.message : "Command was not found" }); }
  });

  app.post("/api/agent/commands/:id/cancel", async (request, response) => {
    if (!idSchema.safeParse(request.params.id).success) { response.status(400).json({ error: "Invalid command ID" }); return; }
    try { response.json({ command: await cancelCommand(request.params.id, workspacePrincipal(response)) }); }
    catch (error) { response.status(409).json({ error: error instanceof Error ? error.message : "Command could not be cancelled" }); }
  });

  if(process.env.NODE_ENV==="production"){
    const publicDirectory=path.join(process.cwd(),"dist");
    app.use("/api",(_request,response)=>{response.status(404).json({error:"API route not found",requestId:response.locals.requestId});});
    if(existsSync(path.join(publicDirectory,"index.html"))){app.use(express.static(publicDirectory,{index:false,maxAge:"1h"}));app.use((request,response,next)=>{if(request.method==="GET"&&!request.path.startsWith("/api/")){response.sendFile(path.join(publicDirectory,"index.html"));return;}next();});}
  }

  app.use((error: unknown, _request: express.Request, response: express.Response, _next: express.NextFunction) => {
    if (error && typeof error === "object" && "status" in error && error.status === 413) {
      response.status(413).json({ error: "Request body exceeds the configured limit", requestId:response.locals.requestId });
      return;
    }
    if (error instanceof SyntaxError) {
      response.status(400).json({ error: "Malformed JSON body", requestId:response.locals.requestId });
      return;
    }
    response.status(500).json({ error: "Unexpected server error", requestId:response.locals.requestId });
  });

  return app;
}
