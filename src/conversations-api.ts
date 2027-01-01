import { apiFetch, parseApiJson } from "./auth-api";

export interface StoredRoute { provider: string; accountId: string; model: string; failedAttempts: number; latencyMs?: number; fallbackUsed?: boolean; fallbackReason?: string }
export interface StoredMessage { id: string; role: "user" | "assistant"; text: string; createdAt: string; route?: StoredRoute; error?: boolean; streamState?: "streaming" | "complete" | "interrupted" | "cancelled"; recovery?: string;generationId?:string;usage?:{inputTokens?:number;outputTokens?:number;totalTokens?:number};finishReason?:string }
export interface StoredConversation { id: string;workspaceId?:string; title: string;archived?:boolean; createdAt: string; updatedAt: string;lastMessageAt?:string|null; messages: StoredMessage[]; messageCount?: number; loaded?: boolean; lastModel?: string; lastProvider?: string;nextMessageCursor?:string|null }
export interface ConversationPage { items: Array<Omit<StoredConversation, "messages"> & { messageCount: number }>; nextCursor: string | null }

export class ConversationApiError extends Error { constructor(message: string, readonly status: number) { super(message); } }

export function conversationTitle(current: string, messages: Pick<StoredMessage, "role" | "text">[]) {
  const automatic = messages.find((message) => message.role === "user")?.text.slice(0, 46);
  return current === "New conversation" && automatic ? automatic : current;
}

export function recoverOrphanedStream(conversation: StoredConversation): StoredConversation {
  let recovered = false;
  const messages = conversation.messages.map((message) => {
    if (message.streamState !== "streaming") return message;
    recovered = true;
    return { ...message, text: message.text || "Generation interrupted before any text was saved.", streamState: "interrupted" as const, error: true, recovery: "This stream was interrupted when the previous browser session ended." };
  });
  return recovered ? { ...conversation, messages, updatedAt: new Date().toISOString() } : conversation;
}

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await apiFetch(url, init);
  if (response.status === 204) return {} as T;
  let body: T & { error?: string };
  try {
    body = await parseApiJson<T>(response, `Conversation request failed (${response.status})`);
  } catch (error) {
    throw new ConversationApiError(error instanceof Error ? error.message : `Conversation request failed (${response.status})`, response.status);
  }
  if (!response.ok) throw new ConversationApiError(body.error || `Conversation request failed (${response.status})`, response.status);
  return body as T;
}

export async function listConversations(cursor?: string, search?: string) {
  const params = new URLSearchParams({ limit: "30",archived:"all" });
  if (cursor) params.set("cursor", cursor);
  if (search) params.set("search", search);
  return request<ConversationPage>(`/api/conversations?${params}`);
}
export async function searchConversations(query: string) { return request<ConversationPage>(`/api/conversations/search?q=${encodeURIComponent(query)}&limit=30&archived=all`); }
export async function loadConversation(id: string,cursor?:string) { return (await request<{ conversation: StoredConversation }>(`/api/conversations/${id}?limit=100${cursor?`&cursor=${encodeURIComponent(cursor)}`:""}`)).conversation; }
export async function createConversation(title?: string) { return (await request<{ conversation: StoredConversation }>("/api/conversations", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(title ? { title } : {}) })).conversation; }
export async function saveConversation(conversation: StoredConversation) { return (await request<{ conversation: StoredConversation }>(`/api/conversations/${conversation.id}/messages`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ title: conversation.title, messages: conversation.messages }) })).conversation; }
export async function renameConversation(id: string, title: string) { return (await request<{ conversation: StoredConversation }>(`/api/conversations/${id}`, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify({ title }) })).conversation; }
export async function archiveConversation(id:string,archived:boolean){return(await request<{conversation:StoredConversation}>(`/api/conversations/${id}/archive`,{method:"PATCH",headers:{"content-type":"application/json"},body:JSON.stringify({archived})})).conversation;}
export async function deleteConversation(id: string) { await request(`/api/conversations/${id}`, { method: "DELETE" }); }
export async function deleteAllConversations() { return request<{ deleted: number }>("/api/conversations", { method: "DELETE", headers: { "content-type": "application/json" }, body: JSON.stringify({ confirm: "DELETE_ALL" }) }); }

export interface LegacyImportConversation { title: string; createdAt?: string; updatedAt?: string; messages: Array<Omit<StoredMessage, "id" | "createdAt">> }
export function normalizeLegacyConversations(value: unknown): LegacyImportConversation[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 100).flatMap((item): LegacyImportConversation[] => {
    if (!item || typeof item !== "object") return [];
    const source = item as Record<string, unknown>;
    const messages = Array.isArray(source.messages) ? source.messages.slice(0, 500).flatMap((entry): LegacyImportConversation["messages"] => {
      if (!entry || typeof entry !== "object") return [];
      const message = entry as Record<string, unknown>;
      if ((message.role !== "user" && message.role !== "assistant") || typeof message.text !== "string" || message.text.length > 50_000) return [];
      const routeValue = message.route;
      const route = routeValue && typeof routeValue === "object" ? routeValue as Record<string, unknown> : null;
      const safeRoute = route && typeof route.provider === "string" && typeof route.accountId === "string" && typeof route.model === "string" ? { provider: route.provider.slice(0, 60), accountId: route.accountId.slice(0, 240), model: route.model.slice(0, 240), failedAttempts: Math.max(0, Math.min(100, Number(route.failedAttempts) || 0)), ...(typeof route.fallbackUsed === "boolean" ? { fallbackUsed: route.fallbackUsed } : {}), ...(typeof route.fallbackReason === "string" && route.fallbackReason ? { fallbackReason: route.fallbackReason.slice(0, 240) } : {}), ...(Number.isFinite(Number(route.latencyMs)) ? { latencyMs: Math.max(0, Math.min(3_600_000, Math.round(Number(route.latencyMs)))) } : {}) } : undefined;
      return [{ role: message.role, text: message.text, ...(safeRoute ? { route: safeRoute } : {}), ...(message.error === true ? { error: true } : {}), ...(["streaming", "complete", "interrupted", "cancelled"].includes(String(message.streamState)) ? { streamState: message.streamState as StoredMessage["streamState"] } : {}), ...(typeof message.recovery === "string" ? { recovery: message.recovery.slice(0, 1_000) } : {}) }];
    }) : [];
    const date = (candidate: unknown) => { const parsed = typeof candidate === "number" || typeof candidate === "string" ? new Date(candidate) : null; return parsed && Number.isFinite(parsed.getTime()) ? parsed.toISOString() : undefined; };
    return [{ title: typeof source.title === "string" && source.title.trim() ? source.title.trim().slice(0, 120) : "Imported conversation", createdAt: date(source.createdAt), updatedAt: date(source.updatedAt), messages }];
  });
}
export async function importLegacyConversations(importId:string,conversations: LegacyImportConversation[]) { return request<{ imported: number; conversations: StoredConversation[];duplicate:boolean }>("/api/conversations/import", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({importId, conversations }) }); }
export async function exportConversation(id:string){return request<Record<string,unknown>>(`/api/conversations/${id}/export`);}
export async function exportWorkspace(){return request<Record<string,unknown>>("/api/conversations/export");}

export function persistenceFailure(error: unknown): { state: "offline" | "error"; message: string } {
  if (typeof navigator !== "undefined" && !navigator.onLine) return { state: "offline", message: "Offline — conversation changes cannot reach the local server." };
  if (error instanceof ConversationApiError) return { state: "error", message: error.message };
  return { state: "offline", message: "Cannot reach the conversation server." };
}
