import { randomUUID } from "node:crypto";

export type PersistedMessageStatus = "streaming" | "complete" | "interrupted" | "cancelled";
export type GenerationStatus = "streaming" | "complete" | "interrupted" | "cancelled" | "failed";
export type RouteAttemptStatus = "started" | "succeeded" | "failed" | "cancelled";

export interface WorkspaceRecord { id:string;name:string;createdAt:string;updatedAt:string }
export interface PersistedRoute { provider:string;accountId:string;model:string;failedAttempts:number;latencyMs?:number;fallbackUsed?:boolean;fallbackReason?:string }
export interface PersistedUsage { inputTokens?:number;outputTokens?:number;totalTokens?:number;reasoningTokens?:number }
export interface PersistedMessage { id:string;role:"user"|"assistant";text:string;createdAt:string;updatedAt?:string;route?:PersistedRoute;error?:boolean;streamState?:PersistedMessageStatus;recovery?:string;generationId?:string;usage?:PersistedUsage;finishReason?:string }
export interface GenerationRecord { id:string;conversationId:string;assistantMessageId:string;provider?:string;accountId?:string;model?:string;routingMode:"automatic"|"manual";preferredAccountId?:string;status:GenerationStatus;finishReason?:string;latencyMs?:number;inputTokens?:number;outputTokens?:number;reasoningTokens?:number;failedAttempts:number;createdAt:string;completedAt?:string }
export interface RouteAttemptRecord { id:string;generationId:string;provider:string;accountId:string;model:string;position:number;status:RouteAttemptStatus;errorCategory?:string;httpStatus?:number;latencyMs?:number;startedAt:string;completedAt?:string }
export interface ConversationRecord { id:string;workspaceId:string;title:string;archived:boolean;createdAt:string;updatedAt:string;lastMessageAt:string|null;messages:PersistedMessage[];nextMessageCursor?:string|null;generations?:GenerationRecord[];routeAttempts?:RouteAttemptRecord[] }
export interface ConversationSummary extends Omit<ConversationRecord,"messages"|"generations"|"routeAttempts"|"nextMessageCursor"> { messageCount:number;lastModel?:string;lastProvider?:string }
export interface ConversationPage { items:ConversationSummary[];nextCursor:string|null }
export interface ConversationListOptions { limit:number;cursor?:string;search?:string;archived?:boolean|"all" }
export interface MessagePageOptions { limit:number;cursor?:string }
export interface BeginGenerationInput { id:string;conversationId:string;userMessage:{id:string;content:string;createdAt:string};assistantMessageId:string;routingMode:"automatic"|"manual";preferredAccountId?:string }
export interface FinalizeGenerationInput { status:Exclude<GenerationStatus,"streaming">;text:string;provider?:string;accountId?:string;model?:string;finishReason?:string;latencyMs?:number;inputTokens?:number;outputTokens?:number;reasoningTokens?:number;failedAttempts:number;fallbackUsed?:boolean;fallbackReason?:string;completedAt:string }
export interface RouteAttemptInput { provider:string;accountId:string;model:string;position:number;status:RouteAttemptStatus;errorCategory?:string;httpStatus?:number;latencyMs?:number;startedAt:string;completedAt?:string }
export interface ImportResult { conversations:ConversationRecord[];duplicate:boolean }

export interface ConversationRepository {
  ensureWorkspace(ownerId:string,name?:string,workspaceId?:string):Promise<WorkspaceRecord>;
  create(workspaceId:string,title?:string):Promise<ConversationRecord>;
  list(workspaceId:string,options:ConversationListOptions):Promise<ConversationPage>;
  load(workspaceId:string,id:string,options?:MessagePageOptions):Promise<ConversationRecord|null>;
  rename(workspaceId:string,id:string,title:string):Promise<ConversationRecord|null>;
  archive(workspaceId:string,id:string,archived:boolean):Promise<ConversationRecord|null>;
  replaceMessages(workspaceId:string,id:string,messages:PersistedMessage[],title?:string):Promise<ConversationRecord|null>;
  appendMessage(workspaceId:string,conversationId:string,message:PersistedMessage):Promise<PersistedMessage|null>;
  beginGeneration(workspaceId:string,input:BeginGenerationInput):Promise<GenerationRecord|null>;
  checkpointGeneration(workspaceId:string,generationId:string,text:string):Promise<boolean>;
  finalizeGeneration(workspaceId:string,generationId:string,input:FinalizeGenerationInput):Promise<boolean>;
  recordRouteAttempt(workspaceId:string,generationId:string,input:RouteAttemptInput):Promise<RouteAttemptRecord|null>;
  delete(workspaceId:string,id:string):Promise<boolean>;
  deleteAll(workspaceId:string):Promise<number>;
  exportConversation(workspaceId:string,id:string):Promise<ConversationRecord|null>;
  exportWorkspace(workspaceId:string):Promise<{workspace:WorkspaceRecord;conversations:ConversationRecord[]}>;
  import(workspaceId:string,importId:string,items:Array<{title:string;createdAt?:string;updatedAt?:string;messages:Omit<PersistedMessage,"id"|"createdAt">[]}>):Promise<ImportResult>;
  ready():boolean;
  migrationVersions():number[];
  close?():void;
}

export function stableId(){return randomUUID();}
export function timestamp(){return new Date().toISOString();}
