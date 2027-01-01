import { FormEvent, KeyboardEvent, useEffect, useMemo, useRef, useState } from "react";
import {
  Activity, AlertTriangle, Archive, ArrowUp, BarChart3, Check, ChevronDown, Clipboard, Clock, Code2, Command,
  Building2, Cpu, Download, Gauge, GitBranch, KeyRound, Menu, MessageSquareText, MoreHorizontal, Plus,
  RotateCcw, Search, Settings2, ShieldCheck, Sparkles, SplitSquareVertical, Trash2, X, Zap,
} from "lucide-react";
import type { WorkspaceView } from "./types";
import { commandActuallyPassed, taskAfterSubmission, terminalCommandStates } from "./agent-state";
import { compareSelectionSummary, MAX_COMPARE_MODELS, pruneCompareSelection, toggleCompareSelection } from "./compare-state";
import { filterCatalogModels, modelsForPreset, uniqueCatalogProviders, type ModelCapability, type ModelPreset } from "./model-catalog";
import { consumeChatSse, finalStreamText } from "./chat-stream";
import { archiveConversation,conversationTitle, createConversation as createStoredConversation, deleteAllConversations, deleteConversation as deleteStoredConversation,exportConversation,exportWorkspace, importLegacyConversations, listConversations, loadConversation, normalizeLegacyConversations, persistenceFailure, renameConversation as renameStoredConversation, saveConversation, searchConversations, type StoredConversation, type StoredMessage, type StoredRoute } from "./conversations-api";
import { apiFetch, authenticate,changePassword,createWorkspace, currentSession,deleteAccount,listSessions,listWorkspaces, logout,logoutAll,parseApiJson,revokeSession,switchWorkspace,type ActiveSession,type AuthWorkspace,type SessionState } from "./auth-api";

interface RuntimeProvider { id: string; keyId?: string; maskedKey?: string; label?: string; provider: string; model: string; priority: number; enabled: boolean; local?: boolean; capabilities?: ModelCapability[]; contextLength?: number; pricingLabel?: string; free?: boolean; available?: boolean }
interface CatalogModel { id: string; modelId?: string; routeId?: string; name: string; description: string; provider: string; vendor?: string; capabilities: ModelCapability[]; contextLength: number; inputModalities: string[]; outputModalities: string[]; supportedParameters: string[]; pricingLabel: string; free: boolean; freeStatus?: string; local?: boolean; loaded?: boolean; available: boolean; configuredKeyCount?: number; expirationDate?: string | null; source: string }
interface ProviderDiscoveryStatus { provider: string; status: "online" | "offline" | "unconfigured" | "degraded"; modelCount: number; excludedPaidCount?: number; freeStatus?: string; loadedModels?: string[]; message?: string; fetchedAt: string | null; lastRefreshedAt?: string | null; stale?: boolean; source?: string }
interface UnifiedModelCatalog { models: CatalogModel[]; providers: ProviderDiscoveryStatus[]; excludedPaidCount?: number; fetchedAt: string | null; stale: boolean; error?: string }
interface ModelCatalog { models: CatalogModel[]; excludedPaidCount?: number; fetchedAt: string | null; expiresAt: string | null; stale: boolean; source: string; error?: string }
interface RateLimitHeadersSnapshot { limitRequests?: number; remainingRequests?: number; resetRequestsAt?: string; limitTokens?: number; remainingTokens?: number; resetTokensAt?: string; retryAfterMs?: number; rawRetryAfter?: string; capturedAt: string }
interface KeyLimitStatus {
  keyId: string;
  label: string;
  provider: string;
  maskedKey: string;
  source: "env" | "vault" | "local";
  models: string[];
  quotaSource: "local_unlimited" | "provider_live" | "estimated_header_tracked";
  quotaLabel: string;
  quotaNote?: string | null;
  status: "unlimited" | "offline" | "healthy" | "cooldown" | "error";
  rpmUsed: number;
  rpmLimit: number | null;
  rpdUsed: number;
  rpdLimit: number | null;
  tpmLimit: number | null;
  estimatedRemainingRpm: number | null;
  estimatedRemainingRpd: number | null;
  estimatedRemainingTokens: number | null;
  promptTokensToday: number;
  completionTokensToday: number;
  totalTokensToday: number;
  headers: RateLimitHeadersSnapshot | null;
  liveInfo: { limit: number | null; remaining: number | null; usage: number | null; usageDaily: number | null; isFreeTier: boolean | null; rateLimitRequests: number | null; rateLimitInterval: string | null; fetchedAt: string } | null;
  cooldownUntil: string | null;
  cooldownRemainingMs: number;
  cooldownReason: string | null;
  lastError: string | null;
  lastErrorStatus: number | null;
  lastErrorAt: string | null;
  lastUsedAt: string | null;
}
interface LimitsSnapshot {
  generatedAt: string;
  utcDate: string;
  keys: KeyLimitStatus[];
  summary: { totalKeys: number; healthyKeys: number; cooldownKeys: number; errorKeys: number; offlineKeys: number; unlimitedKeys: number; requestsToday: number; promptTokensToday: number; completionTokensToday: number; totalTokensToday: number };
}
type RuntimeRoute = StoredRoute;
type ChatMessage = StoredMessage;
type Conversation = StoredConversation;
interface Usage { startedAt: string|null; requests: number; successes: number; failures: number; failovers: number; averageLatencyMs: number; totalTokens:number|null;estimatedCostUsd:number|null;measurements:{tokensAvailable:number;costEstimatesAvailable:number};providers: Array<{ provider: string; requests: number; successes: number; failures: number; averageLatencyMs: number }>;limits?:{daily:{used:number;limit:number|null;warning:boolean;reached:boolean};monthly:{used:number;limit:number|null;warning:boolean;reached:boolean}} }
interface ComparisonResult { ok: boolean; provider: string; accountId: string; model: string; latencyMs: number; text?: string; reason?: string }
interface AgentProposal { id: string; summary: string; status: "pending" | "applied" | "rejected" | "expired"; createdAt: string; expiresAt: string; changes: Array<{ path: string; operation: "create" | "update" | "delete" }>; suggestedCommands: string[]; diff: string }
interface GitStatus { isRepository: boolean; branch: string | null; dirty: boolean; changes: string[]; dedicatedAgentBranch: boolean }
interface AgentResult { proposal: AgentProposal; output?: string; repository: string; filesScanned: string[]; mode: string; route: RuntimeRoute; git: GitStatus }
interface AgentCommand { id: string; command: string; state: "pending_approval" | "running" | "succeeded" | "failed" | "cancelled" | "timed_out"; output: string; truncated: boolean; exitCode?: number | null }
interface VaultAccount {id:string;provider:string;label:string;maskedKey:string;model:string;priority:number;enabled:boolean;baseUrl?:string;rpmLimit?:number|null;rpdLimit?:number|null;tpmLimit?:number|null;health:"unknown"|"healthy"|"unhealthy";healthMessage?:string;testedAt?:string;modelRoutes:Array<{id:string;modelId:string;priority:number;enabled:boolean}>}

const STORAGE_KEY = "fate-ai-conversations-v1";
const SELECTED_CONVERSATION_KEY="fate-ai-selected-conversation-v1",MIGRATION_SKIPPED_KEY="fate-ai-migration-skipped-v1",MIGRATION_ID_KEY="fate-ai-migration-id-v1";
const ACCENTS: Record<string, string> = {
  openai: "#53d39d",
  openrouter: "#8b6cff",
  groq: "#f28b55",
  gemini: "#55a7f3",
  anthropic: "#d49a62",
  cerebras: "#e879f9",
  mistral: "#f59e0b",
  cloudflare: "#f97316",
  nvidia: "#76b900",
  sambanova: "#ec4899",
  ollama: "#4adce8",
  "openai-compatible": "#94a3b8",
};
const VAULT_PROVIDERS = ["openrouter", "gemini", "groq", "cloudflare", "nvidia", "sambanova", "cerebras", "mistral", "ollama", "openai-compatible"] as const;
const navGroups: { label: string; items: { name: WorkspaceView; icon: typeof MessageSquareText }[] }[] = [
  { label: "Workspace", items: [{ name: "Chat", icon: MessageSquareText }, { name: "Compare models", icon: SplitSquareVertical }, { name: "Coding agent", icon: Code2 }] },
  { label: "Manage", items: [{ name: "Provider vault", icon: KeyRound }, { name: "Limits & keys", icon: Gauge }, { name: "Usage & cost", icon: BarChart3 }] },
];

function uid() { return crypto.randomUUID(); }
function providerColor(provider: string) { return ACCENTS[provider.toLowerCase()] ?? "#8b6cff"; }
function ProviderMark({ provider, compact = false }: { provider: string; compact?: boolean }) {
  return <div className={compact ? "provider-mark compact" : "provider-mark"} style={{ "--provider": providerColor(provider) } as React.CSSProperties}>{provider.slice(0, 1).toUpperCase()}</div>;
}

function Sidebar({ active, onChange, mobileOpen, onClose, providers, conversations, selectedId, onSelect, onNew, onDelete, onRename,onArchive,onExport, onLoadMore, hasMore, loadingMore }: {
  active: WorkspaceView; onChange: (view: WorkspaceView) => void; mobileOpen: boolean; onClose: () => void;
  providers: RuntimeProvider[]; conversations: Conversation[]; selectedId: string; onSelect: (id: string) => void; onNew: () => void; onDelete: (id: string) => void;
  onRename?: (id: string) => void;onArchive?:(id:string,archived:boolean)=>void;onExport?:(id:string)=>void; onLoadMore?: () => void; hasMore?: boolean; loadingMore?: boolean;
}) {
  return <>
    <button className={"sidebar-scrim " + (mobileOpen ? "show" : "")} aria-label="Close menu" onClick={onClose} />
    <aside className={"sidebar " + (mobileOpen ? "mobile-open" : "")}>
      <div className="brand-row"><div className="brand-symbol"><Sparkles size={18} /></div><div><strong>FATE</strong><span>AI WORKSPACE</span></div><button className="mobile-close" aria-label="Close navigation" onClick={onClose}><X size={18} /></button></div>
      <button className="new-chat" onClick={onNew}><Plus size={17} /> New chat <kbd>Ctrl K</kbd></button>
      <nav>{navGroups.map((group) => <div className="nav-group" key={group.label}><p>{group.label}</p>{group.items.map(({ name, icon: Icon }) => <button key={name} className={active === name ? "nav-item active" : "nav-item"} onClick={() => { onChange(name); onClose(); }}><Icon size={17} /><span>{name}</span>{name === "Coding agent" && <small>Agent</small>}</button>)}</div>)}</nav>
      <div className="history-list"><p>Conversations</p>{conversations.map((item) => <div className={`${item.id === selectedId && active === "Chat" ? "history-item active" : "history-item"}${item.archived?" archived":""}`} key={item.id}><button onClick={() => { onSelect(item.id); onClose(); }}><MessageSquareText size={14} /><span>{item.title}{item.archived?" · Archived":""}</span></button>{onRename && <button aria-label="Rename chat" onClick={() => onRename(item.id)}><MoreHorizontal size={13} /></button>}{onArchive&&<button aria-label={item.archived?"Unarchive chat":"Archive chat"} onClick={()=>onArchive(item.id,!item.archived)}><Archive size={13}/></button>}{onExport&&<button aria-label="Export chat" onClick={()=>onExport(item.id)}><Download size={13}/></button>}<button aria-label="Delete chat" onClick={() => onDelete(item.id)}><Trash2 size={13} /></button></div>)}{hasMore && <button className="history-more" disabled={loadingMore} onClick={onLoadMore}>{loadingMore ? "Loading…" : "Load more"}</button>}{!conversations.length && <span className="history-empty">No saved conversations</span>}</div>
      <div className="sidebar-bottom"><div className={"security-note " + (providers.length ? "connected" : "")}><ShieldCheck size={17} /><div><strong>{providers.length ? "Provider runtime active" : "No provider configured"}</strong><span>{providers.length ? `${providers.length} secure route${providers.length === 1 ? "" : "s"} ready` : "Add an account in Provider Vault"}</span></div></div><div className="profile-row"><div className="avatar">M</div><div><strong>Authenticated user</strong><span>Isolated workspace</span></div><MoreHorizontal size={18} /></div></div>
    </aside>
  </>;
}

function formatContext(tokens: number) {
  if (!tokens) return "Context unknown";
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(tokens % 1_000_000 ? 1 : 0)}M context`;
  return `${Math.round(tokens / 1_000)}K context`;
}

function Topbar({ title, providers, preferredAccountId, escalateToGemini, onRouteChange, onMenu, onSearch, onSettings }: { title: string; providers: RuntimeProvider[]; preferredAccountId: string; escalateToGemini: boolean; onRouteChange: (id: string) => void; onMenu: () => void; onSearch: () => void; onSettings: () => void }) {
  const [catalogOpen, setCatalogOpen] = useState(false);
  const [catalog, setCatalog] = useState<UnifiedModelCatalog | null>(null);
  const [catalogError, setCatalogError] = useState("");
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [modelSearch, setModelSearch] = useState("");
  const [freeOnly, setFreeOnly] = useState(false);
  const [localOnly, setLocalOnly] = useState(false);
  const [providerFilter, setProviderFilter] = useState("all");
  const [capability, setCapability] = useState<ModelCapability | "all">("chat");
  const selected = providers.find((provider) => provider.id === preferredAccountId);
  async function loadCatalog(refresh = false) {
    setCatalogLoading(true); setCatalogError("");
    try {
      const query = escalateToGemini ? "?escalateToGemini=true" : "";
      const response = await apiFetch((refresh ? "/api/models/refresh" : "/api/models") + query, { method: refresh ? "POST" : "GET" });
      const body = await parseApiJson<UnifiedModelCatalog>(response, "Model discovery failed");
      if (!response.ok && !body.models?.length) throw new Error(body.error || "Model discovery failed");
      setCatalog(body); if (body.error) setCatalogError(body.error);
    } catch (reason) { setCatalogError(reason instanceof Error ? reason.message : "Model discovery failed"); }
    finally { setCatalogLoading(false); }
  }
  useEffect(() => { if (catalogOpen) void loadCatalog(); }, [catalogOpen, escalateToGemini]);
  const visibleCatalogModels = useMemo(
    () => (catalog?.models ?? []).filter((model) => model.free && (escalateToGemini || model.provider !== "gemini")),
    [catalog, escalateToGemini],
  );
  const availableProviders = useMemo(() => uniqueCatalogProviders(visibleCatalogModels), [visibleCatalogModels]);
  const visibleModels = useMemo(() => filterCatalogModels(visibleCatalogModels, { search: modelSearch, freeOnly, localOnly, provider: providerFilter, capability }), [visibleCatalogModels, modelSearch, freeOnly, localOnly, providerFilter, capability]);
  const hiddenPaidCount = catalog?.excludedPaidCount ?? (catalog?.providers?.reduce((sum, item) => sum + (item.excludedPaidCount ?? 0), 0) ?? 0);
  const selectedLabel = preferredAccountId
    ? selected?.model ?? preferredAccountId.replace(/^openrouter-model:/, "").replace(/^discover:[^:]+:/, "")
    : "Auto failover";
  return <><header className="topbar"><button className="menu-button" aria-label="Open navigation" onClick={onMenu}><Menu size={20} /></button><div className="topbar-heading"><h1>{title}</h1><p>Official APIs · automatic failover · local-first history</p></div><div className="top-actions"><button className="command-search" onClick={onSearch}><Search size={15} /><span>Search chats</span><kbd>Ctrl /</kbd></button><button className="router-chip catalog-trigger" onClick={() => setCatalogOpen(true)}><span className={providers.length ? "" : "offline-dot"} /><b>{selectedLabel}</b><ChevronDown size={14} /></button><button className="icon-button" aria-label="Settings" onClick={onSettings}><Settings2 size={18} /></button></div></header>{catalogOpen && <div className="modal-backdrop model-backdrop" onMouseDown={() => setCatalogOpen(false)}><section className="model-catalog" onMouseDown={(event) => event.stopPropagation()}><header><div><span className="eyebrow">UNIFIED MODEL CATALOG</span><h2>Choose a model route</h2><p>Discovered across OpenRouter, Gemini, OpenAI-compatible providers, and local Ollama.</p></div><button className="icon-button" aria-label="Close model catalog" onClick={() => setCatalogOpen(false)}><X size={18} /></button></header><div className="catalog-toolbar"><label><Search size={14} /><input value={modelSearch} onChange={(event) => setModelSearch(event.target.value)} placeholder="Search model, ID, or provider…" aria-label="Search unified models" /></label><button className={freeOnly ? "filter-toggle active" : "filter-toggle"} onClick={() => setFreeOnly((value) => !value)}>Free only</button><button className={localOnly ? "filter-toggle active" : "filter-toggle"} onClick={() => setLocalOnly((value) => !value)}>Local</button><select className="catalog-provider-select" aria-label="Filter by provider" value={providerFilter} onChange={(event) => setProviderFilter(event.target.value)}><option value="all">All providers</option>{availableProviders.map((provider) => <option key={provider} value={provider}>{provider}</option>)}</select><button className="secondary-button" disabled={catalogLoading} onClick={() => void loadCatalog(true)}>{catalogLoading ? <Activity className="spin" size={14} /> : <Activity size={14} />} Refresh</button></div><div className="capability-filters">{(["all", "chat", "coding", "reasoning", "vision", "embedding", "reranking", "moderation", "image-generation"] as const).map((value) => <button key={value} className={capability === value ? "active" : ""} onClick={() => setCapability(value)}>{value}</button>)}</div>{catalog?.providers?.length ? <div className="provider-status-strip">{catalog.providers.filter((item) => item.freeStatus !== "paid_excluded").map((item) => { const refreshed = item.lastRefreshedAt ?? item.fetchedAt; return <span className={`provider-pill ${item.status}`} key={item.provider} title={`${item.message || item.status}${item.freeStatus ? ` · Tier: ${item.freeStatus}` : ""}${item.excludedPaidCount ? ` · ${item.excludedPaidCount} paid excluded` : ""} · Source: ${item.source ?? "live"} · Last refreshed: ${refreshed ? new Date(refreshed).toLocaleTimeString() : "never"}`}><i className={`status-dot ${item.status === "online" ? "healthy" : item.status === "degraded" ? "degraded" : "offline"}`} />{item.provider} · {item.status === "offline" ? "Offline" : `${item.modelCount}${item.stale ? " stale" : " free"}`}</span>; })}</div> : null}<div className="catalog-summary"><span>{visibleModels.length}{(catalog?.models.length ?? 0) > 150 ? "+" : ""} shown · {catalog?.models.length ?? 0} free-only models · Free only{hiddenPaidCount > 0 ? ` · ${hiddenPaidCount} paid hidden` : ""}</span><span>{catalog?.stale ? "Stale snapshot retained" : catalog?.fetchedAt ? `Live synced ${new Date(catalog.fetchedAt).toLocaleTimeString()}` : "Discovering live models…"}</span></div>{catalogError && <p className="catalog-error">{catalogError}</p>}<div className="model-list"><button className={!preferredAccountId ? "model-option selected" : "model-option"} onClick={() => { onRouteChange(""); setCatalogOpen(false); }}><strong>Auto failover</strong><span>Least-used healthy free key rotation across priority routes</span></button>{providers.filter((provider) => provider.provider !== "openrouter" && provider.free !== false).map((provider) => <button className={preferredAccountId === provider.id ? "model-option selected" : "model-option"} key={provider.id} onClick={() => { onRouteChange(provider.id); setCatalogOpen(false); }}><strong>{provider.provider.toUpperCase()} · {provider.model}</strong><span>{provider.label ? `${provider.label}${provider.maskedKey && provider.maskedKey !== "local" ? ` (${provider.maskedKey})` : ""} · ` : ""}Free route · fallback enabled</span></button>)}{visibleModels.map((model) => { const selectable = model.available && model.capabilities.includes("chat"); const routeId = model.routeId || `openrouter-model:${model.id}`; return <button className={preferredAccountId === routeId ? "model-option selected" : "model-option"} disabled={!selectable} key={model.id} onClick={() => { onRouteChange(routeId); setCatalogOpen(false); }}><div><strong>{model.name}</strong><small>{model.provider.toUpperCase()} · {model.modelId || model.id}</small></div><div className="model-labels">{model.local && <i className="local-badge">Local</i>}{model.loaded && <i className="loaded-badge">Loaded</i>}{model.freeStatus && <i>{model.freeStatus}</i>}{model.contextLength > 0 && <span>{formatContext(model.contextLength)}</span>}<span>{model.pricingLabel}</span>{model.capabilities.map((item) => <i key={item}>{item}</i>)}{!model.available && <i className="unavailable">Unavailable</i>}</div></button>; })}{!catalogLoading && !visibleModels.length && <div className="catalog-empty">No models match these filters.</div>}</div></section></div>}</>;
}

function MessageContent({text}:{text:string}){const blocks=text.split(/(```[\s\S]*?```)/g).filter(Boolean);return <div className="message-content">{blocks.map((block,index)=>{if(!block.startsWith("```"))return <span key={index}>{block}</span>;const inner=block.slice(3,-3),newline=inner.indexOf("\n"),language=newline>=0?inner.slice(0,newline).trim():"",code=newline>=0?inner.slice(newline+1):inner;return <pre key={index}><code data-language={language||undefined}>{code}</code></pre>;})}</div>}

function ChatView({ conversation, providers, preferredAccountId, escalateToGemini, onToggleGeminiEscalation, onRouteChange, onUpdate, onCompare }: { conversation: Conversation; providers: RuntimeProvider[]; preferredAccountId: string; escalateToGemini: boolean; onToggleGeminiEscalation: () => void; onRouteChange: (id: string) => void; onUpdate: (messages: ChatMessage[]) => void; onCompare: (prompt: string) => void }) {
  const [draft, setDraft] = useState("");
  const [pending, setPending] = useState(false);
  const [loadingOlder,setLoadingOlder]=useState(false);
  const [olderCursor,setOlderCursor]=useState(conversation.nextMessageCursor);
  const messageEnd = useRef<HTMLDivElement>(null);
  const messagesContainer=useRef<HTMLDivElement>(null);const autoScroll=useRef(true);
  const generationController = useRef<AbortController | null>(null);
  const generationId=useRef<string | null>(null);
  const messages = conversation.messages;
  const lastAssistant = [...messages].reverse().find((item) => item.role === "assistant");
  const lastStreamState = lastAssistant?.streamState ?? (lastAssistant?.error ? "interrupted" : lastAssistant ? "complete" : undefined);
  const lastRoute = [...messages].reverse().find((item) => item.route)?.route;
  useEffect(() => { if(autoScroll.current)messageEnd.current?.scrollIntoView({ behavior: pending?"auto":"smooth" }); }, [messages.length, messages.at(-1)?.text.length, pending]);
  useEffect(() => { autoScroll.current=true;setPending(false);generationId.current=null;setOlderCursor(conversation.nextMessageCursor); return () => generationController.current?.abort(); }, [conversation.id]);
  function trackScroll(){const element=messagesContainer.current;if(element)autoScroll.current=element.scrollHeight-element.scrollTop-element.clientHeight<120;}
  async function loadOlder(){if(!olderCursor||loadingOlder)return;setLoadingOlder(true);try{const older=await loadConversation(conversation.id,olderCursor);onUpdate([...older.messages,...messages.filter((message)=>!older.messages.some((olderMessage)=>olderMessage.id===message.id))]);setOlderCursor(older.nextMessageCursor);}finally{setLoadingOlder(false);}}

  async function sendText(value: string, routeOverride?: string, geminiOverride?: boolean) {
    const prompt = value.trim();
    if (!prompt || pending || generationController.current) return;
    const assistantId = uid();
    const now = new Date().toISOString();
    const next = [...messages, { id: uid(), role: "user" as const, text: prompt, createdAt: now }];
    let working: ChatMessage[] = [...next, { id: assistantId, role: "assistant", text: "", createdAt: now, streamState: "streaming" }];
    const updateAssistant = (change: Partial<ChatMessage>) => {
      working = working.map((message) => message.id === assistantId ? { ...message, ...change } : message);
      onUpdate(working);
    };
    const controller = new AbortController();
    generationController.current = controller;
    generationId.current=null;autoScroll.current=true;
    onUpdate(working); setPending(true);
    let completed = false;
    try {
      const history = next.filter((message) => !message.error && !["streaming", "interrupted", "cancelled"].includes(message.streamState ?? "complete")).slice(-100).map(({ role, text }) => ({ role, content: text }));
      const response = await apiFetch("/api/chat/stream", { method: "POST", signal: controller.signal, headers: { "content-type": "application/json", accept: "text/event-stream" }, body: JSON.stringify({ messages: history, preferredAccountId: routeOverride||preferredAccountId || undefined, escalateToGemini: geminiOverride ?? escalateToGemini, conversationId:conversation.id,userMessageId:next.at(-1)!.id,assistantMessageId:assistantId }) });
      const headerGenerationId=response.headers.get("x-generation-id");if(headerGenerationId){generationId.current=headerGenerationId;updateAssistant({generationId:headerGenerationId});}
      if (response.ok && response.headers.get("content-type")?.includes("text/event-stream")) setDraft((current) => current === value ? "" : current);
      await consumeChatSse(response, ({ event, data }) => {
        if(event==="generation_started"&&typeof data.generationId==="string"){generationId.current=data.generationId;updateAssistant({generationId:data.generationId,recovery:"Generation started; selecting a route…"});}
        else if (event === "route_selected") {
          const route: RuntimeRoute = { provider: String(data.provider ?? "router"), accountId: String(data.accountId ?? ""), model: String(data.model ?? "unknown"), failedAttempts: Number(data.failedAttempts ?? Math.max(0, Number(data.attemptNumber ?? 1) - 1)) };
          updateAssistant({ route, recovery: `Connecting to ${route.provider.toUpperCase()} · ${route.model}` });
        } else if (event === "route_failed") {
          updateAssistant({ recovery: `${String(data.provider ?? "Provider").toUpperCase()} failed before streaming; trying the next route.` });
        } else if (event === "token_delta" && typeof data.text === "string") {
          const current = working.find((message) => message.id === assistantId)?.text ?? "";
          updateAssistant({ text: current + data.text, streamState: "streaming", recovery: undefined });
        } else if(event==="usage"){const value=data.usage&&typeof data.usage==="object"?data.usage as Record<string,unknown>:null;const usage=value?{...(typeof value.inputTokens==="number"?{inputTokens:value.inputTokens}:{}),...(typeof value.outputTokens==="number"?{outputTokens:value.outputTokens}:{}),...(typeof value.totalTokens==="number"?{totalTokens:value.totalTokens}:{})}:undefined;updateAssistant({usage});}
        else if (event === "generation_completed") {
          const current = working.find((message) => message.id === assistantId)?.text ?? "";
          const route = data.route && typeof data.route === "object" ? data.route as unknown as RuntimeRoute : working.find((message) => message.id === assistantId)?.route;
          const value=data.usage&&typeof data.usage==="object"?data.usage as Record<string,unknown>:null;const usage=value?{...(typeof value.inputTokens==="number"?{inputTokens:value.inputTokens}:{}),...(typeof value.outputTokens==="number"?{outputTokens:value.outputTokens}:{}),...(typeof value.totalTokens==="number"?{totalTokens:value.totalTokens}:{})}:undefined;
          updateAssistant({ text: finalStreamText(current, typeof data.message === "string" ? data.message : undefined), route, streamState: "complete", error: false, recovery: undefined,usage,finishReason:typeof data.finishReason==="string"?data.finishReason:undefined });
          completed = true;
        } else if (event === "generation_error") {
          const current = working.find((message) => message.id === assistantId)?.text ?? "";
          const reason = typeof data.reason === "string" ? data.reason : typeof data.message === "string" ? data.message : "The stream ended unexpectedly";
          const route=data.route&&typeof data.route==="object"?data.route as unknown as RuntimeRoute:working.find((message)=>message.id===assistantId)?.route;updateAssistant({ text: current || reason,route, streamState: "interrupted", error: true, recovery: current ? `Response interrupted: ${reason}. It was not continued with another provider.` : reason });
        } else if (event === "generation_cancelled") {
          const current = working.find((message) => message.id === assistantId)?.text ?? "";
          const route=data.route&&typeof data.route==="object"?data.route as unknown as RuntimeRoute:working.find((message)=>message.id===assistantId)?.route;updateAssistant({ text: current || "Generation stopped.",route, streamState: "cancelled", error: true, recovery: current ? "Generation stopped. The partial response was preserved." : undefined });
        }
      }, controller.signal);
      if (!completed) throw new Error("Chat stream ended without a completion event");
    } catch (error) {
      const current = working.find((message) => message.id === assistantId);
      if (!completed && !["interrupted", "cancelled"].includes(current?.streamState ?? "streaming")) {
        const cancelled = controller.signal.aborted;
        const reason = cancelled ? "Generation stopped. The partial response was preserved." : error instanceof Error ? error.message : "Connection failed";
        updateAssistant({ text: current?.text || reason, streamState: cancelled ? "cancelled" : "interrupted", error: true, recovery: current?.text ? reason : undefined });
      }
    } finally { if (generationController.current === controller) generationController.current = null;generationId.current=null; setPending(false); }
  }
  function stopGeneration() { const id=generationId.current;if(id)void apiFetch(`/api/chat/generations/${id}/cancel`,{method:"POST"}).catch(()=>undefined);generationController.current?.abort(); }
  function submit(event: FormEvent) { event.preventDefault(); void sendText(draft); }
  function keyDown(event: KeyboardEvent<HTMLTextAreaElement>) { if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); void sendText(draft); } }
  async function copy(text: string) { await navigator.clipboard.writeText(text); }
  function regenerate() { const lastUser = [...messages].reverse().find((item) => item.role === "user"); if (lastUser) void sendText(lastUser.text); }
  function keepPartial(id:string){onUpdate(messages.map((message)=>message.id===id?{...message,error:false,recovery:undefined}:message));}
  function continueElsewhere(message:ChatMessage){const alternate=providers.find((provider)=>provider.id!==message.route?.accountId);if(!alternate)return;onRouteChange(alternate.id);void sendText(`Continue from this partial assistant response without repeating it:\n\n${message.text}`,alternate.id);}

  function escalateLastToGemini() {
    if (!escalateToGemini) onToggleGeminiEscalation();
    const lastUser = [...messages].reverse().find((item) => item.role === "user");
    if (lastUser) void sendText(lastUser.text, undefined, true);
  }

  return <div className="chat-layout"><main className="conversation"><div className="conversation-heading"><div className="conversation-title-group"><span className="eyebrow">ACTIVE SESSION</span><h2>{conversation.title}</h2></div><div className="chat-header-controls"><button type="button" className={`gemini-escalate-toggle ${escalateToGemini ? "active" : ""}`} onClick={onToggleGeminiEscalation} title="Default auto-fallback stays on Local Ollama -> Free Cloud pool. Toggle ON to allow automatic fallback to Gemini monthly credits."><Zap size={13} /><span>{escalateToGemini ? "Gemini escalation: ON" : "Escalate to Gemini"}</span></button><div className="runtime-ready"><span className={providers.length ? "" : "offline-dot"} /> {providers.length} route{providers.length === 1 ? "" : "s"} ready</div></div></div>
    <div className="messages" ref={messagesContainer} onScroll={trackScroll}>{messages.length === 0 && <div className="empty-chat"><div><Sparkles size={22} /></div><h3>What should we work on?</h3><p>Ask anything. Chat history is stored in your server-side account; provider credentials remain encrypted on the server.</p><div className="prompt-chips">{["Write a 7-day launch plan", "Review my product idea", "Create a landing-page brief"].map((text) => <button key={text} onClick={() => void sendText(text)}>{text}</button>)}</div></div>}
      {olderCursor&&<button className="older-messages" disabled={loadingOlder} onClick={()=>void loadOlder()}>{loadingOlder?"Loading older messages…":"Load older messages"}</button>}
      {messages.length > 0 && <div className="date-divider"><span>Today</span></div>}
      {messages.map((message) => <article className={`message ${message.role}${message.error ? " error" : ""}${message.streamState ? ` ${message.streamState}` : ""}`} key={message.id}>{message.role === "assistant" && <div className="assistant-avatar"><Sparkles size={16} /></div>}<div><div className="message-meta">{message.role === "assistant" ? <><strong>FATE</strong><span>{message.route ? `${message.streamState === "streaming" ? "streaming" : "via"} ${message.route.provider.toUpperCase()} · ${message.route.model}` : message.streamState === "streaming" ? "Finding an available route…" : "Router error"}</span>{(message.route?.fallbackUsed || (message.route?.failedAttempts ?? 0) > 0) && <span className="fallback-badge" title={message.route?.fallbackReason ? `Fallback route used (${message.route.fallbackReason})` : `Fallback route used after ${message.route?.failedAttempts ?? 0} failed attempt(s)`}>Fallback{message.route?.fallbackReason ? ` · ${message.route.fallbackReason}` : ""}</span>}</> : <strong>You</strong>}</div><MessageContent text={message.text || (message.streamState === "streaming" ? "Waiting for the first token…" : "")}/>{message.streamState === "streaming" && message.text && <i className="stream-cursor" />}{message.role==="assistant"&&message.streamState==="complete"&&<div className="message-measurements"><span>{message.usage?.totalTokens!==undefined?`${message.usage.totalTokens} tokens`:"Usage unavailable"}</span>{message.finishReason&&<span>Finish: {message.finishReason}</span>}{message.generationId&&<span title={message.generationId}>Generation {message.generationId.slice(0,8)}</span>}</div>}{message.recovery && <div className="stream-recovery">{message.recovery}</div>}{message.role==="assistant"&&message.error&&message.streamState==="interrupted"&&<div className="recovery-actions"><button onClick={regenerate}>Retry from beginning</button>{!escalateToGemini&&<button onClick={escalateLastToGemini}>Escalate to Gemini</button>}<button disabled={!providers.some((provider)=>provider.id!==message.route?.accountId)} onClick={()=>continueElsewhere(message)}>Continue with another model</button><button onClick={()=>keepPartial(message.id)}>Keep partial response</button></div>}{message.role === "assistant" && !message.error && (!message.streamState || message.streamState === "complete") && <div className="answer-actions"><button onClick={() => void copy(message.text)}><Clipboard size={12} /> Copy</button><button onClick={regenerate}>Regenerate</button><button onClick={() => onCompare([...messages].reverse().find((item) => item.role === "user")?.text ?? "")}>Compare</button></div>}</div></article>)}
      {pending && !lastAssistant?.text && <div className="thinking"><Activity className="spin" size={15} /> {lastAssistant?.recovery || (preferredAccountId ? "Connecting to your selected route…" : "Finding the first available provider…")}</div>}
      <div ref={messageEnd} />
      {messages.length > 0 && <section className="route-insight"><div className="insight-icon"><Zap size={17} /></div><div><span>ROUTING INSIGHT</span><strong>{lastRoute ? `${lastRoute.provider.toUpperCase()} ${lastStreamState === "streaming" ? "is streaming" : lastStreamState === "complete" ? "completed the latest response" : "stopped before completion"}` : "Waiting for an available route"}</strong><p>{lastStreamState === "interrupted" ? "Visible partial text is preserved and failover is intentionally blocked to prevent mixed-provider output." : lastRoute?.failedAttempts ? `${lastRoute.failedAttempts} route(s) failed before the first token${lastRoute.fallbackReason ? ` (${lastRoute.fallbackReason})` : ""}; failover recovered safely.` : "Automatic failover is available until the first visible token."}</p></div>{lastRoute && <span className="healthy-label"><i /> {lastStreamState === "streaming" ? "Live" : lastRoute.latencyMs ? `${lastRoute.latencyMs} ms` : lastStreamState === "complete" ? "Complete" : "Stopped"}</span>}</section>}
    </div>
    <form className="composer" onSubmit={submit}><textarea value={draft} onChange={(event) => setDraft(event.target.value)} onKeyDown={keyDown} placeholder={providers.length ? "Message FATE AI…" : "Add a provider account in Provider Vault to start chatting…"} rows={2} /><div className="composer-tools"><label className="route-picker"><Zap size={13} /><select value={preferredAccountId} onChange={(event) => onRouteChange(event.target.value)} disabled={pending} aria-label="Choose provider route"><option value="">Auto failover</option>{providers.map((provider) => <option value={provider.id} key={provider.id}>{provider.provider.toUpperCase()}{provider.label && provider.maskedKey && provider.maskedKey !== "local" ? ` (${provider.label})` : ""} · {provider.model}</option>)}</select><ChevronDown size={13} /></label><span>{pending ? "Failover remains safe only until the first token" : "Selected route runs first; fallback remains active"}</span>{pending ? <button className="stop-button" type="button" onClick={stopGeneration}><X size={15} /> Stop</button> : <button className="send-button" aria-label="Send message" disabled={!draft.trim() || !providers.length}><ArrowUp size={18} /></button>}</div></form>
  </main><aside className="context-panel"><section><span className="eyebrow">RUN DETAILS</span><div className="active-provider"><ProviderMark provider={lastRoute?.provider || providers[0]?.provider || "?"} /><div><strong>{lastRoute?.model || providers[0]?.model || "No provider configured"}</strong><span>{lastRoute?.provider || providers[0]?.provider || "Add an account in Provider Vault"}</span></div>{providers.length > 0 && <i className="status-dot healthy" />}</div></section><section><div className="section-label"><span>Session messages</span><strong>{messages.length}</strong></div><div className="progress"><i style={{ width: Math.min(100, messages.length * 5) + "%" }} /></div></section><section><span className="eyebrow">FAILOVER CHAIN</span><div className="route-list">{providers.map((provider, index) => <div className={lastRoute?.accountId === provider.id ? "route-step active" : "route-step ready"} key={provider.id}><div className="route-index">{index + 1}</div><div><strong>{provider.provider.toUpperCase()}{provider.label ? ` · ${provider.label}` : ""}{provider.maskedKey && provider.maskedKey !== "local" ? ` (${provider.maskedKey})` : ""}</strong><span>{provider.model} · priority {provider.priority}</span></div></div>)}{!providers.length && <p className="no-routes">No provider accounts detected.</p>}</div></section><div className="vault-note"><ShieldCheck size={18} /><div><strong>Credential-safe design</strong><span>Keys load server-side only and never enter browser storage or chat history.</span></div></div></aside></div>;
}

function OpenRouterRegistry({accounts,onChanged}:{accounts:VaultAccount[];onChanged:()=>Promise<void>}){
  const openRouterAccounts=accounts.filter((account)=>account.provider==="openrouter");
  const [accountId,setAccountId]=useState("");const [catalog,setCatalog]=useState<ModelCatalog|null>(null);const [search,setSearch]=useState("");const [providerFilter,setProviderFilter]=useState("all");const [freeOnly,setFreeOnly]=useState(false);const [capability,setCapability]=useState<ModelCapability|"all">("all");const [loading,setLoading]=useState(false);const [error,setError]=useState("");const [changing,setChanging]=useState("");
  const activeAccount=openRouterAccounts.find((account)=>account.id===accountId)??openRouterAccounts[0];
  useEffect(()=>{if(!accountId&&openRouterAccounts[0])setAccountId(openRouterAccounts[0].id);},[accountId,openRouterAccounts.map((account)=>account.id).join(",")]);
  async function load(refresh=false){setLoading(true);setError("");try{const response=await apiFetch(refresh?"/api/openrouter/models/refresh":"/api/openrouter/models",{method:refresh?"POST":"GET"});const body=await response.json() as ModelCatalog&{error?:string};if(!response.ok&&!body.models?.length)throw new Error(body.error||"Registry unavailable");setCatalog(body);if(body.error)setError(body.error);}catch(reason){setError(reason instanceof Error?reason.message:"Registry unavailable");}finally{setLoading(false);}}
  useEffect(()=>{if(!catalog&&!loading)void load();},[]);
  const providers=useMemo(()=>[...new Set((catalog?.models??[]).filter((model)=>model.free).map((model)=>model.provider))].sort(),[catalog]);
  const visible=useMemo(()=>filterCatalogModels((catalog?.models??[]).filter((model)=>model.free),{search,freeOnly:true,capability,limit:200}).filter((model)=>providerFilter==="all"||model.provider===providerFilter),[catalog,search,capability,providerFilter]);
  async function setRoute(modelId:string,add:boolean){if(!activeAccount)return;setChanging(modelId);setError("");try{const response=await apiFetch(`/api/vault/accounts/${activeAccount.id}/models`,{method:add?"POST":"DELETE",headers:{"content-type":"application/json"},body:JSON.stringify({modelId})});const body=response.status===204?{}:await response.json() as {error?:string};if(!response.ok)throw new Error((body as {error?:string}).error||"Routing pool update failed");await onChanged();}catch(reason){setError(reason instanceof Error?reason.message:"Routing pool update failed");}finally{setChanging("");}}
  async function applyPreset(preset:ModelPreset){if(!activeAccount||!catalog)return;const chosen=modelsForPreset(catalog.models.filter((model)=>model.free),preset);if(!chosen.length){setError("No currently available free models match this preset.");return;}setChanging(`preset:${preset}`);setError("");try{const response=await apiFetch(`/api/vault/accounts/${activeAccount.id}/models`,{method:"PUT",headers:{"content-type":"application/json"},body:JSON.stringify({modelIds:chosen.map((model)=>model.id)})});if(!response.ok){const body=await response.json() as {error?:string};throw new Error(body.error||"Preset could not be applied");}await onChanged();}catch(reason){setError(reason instanceof Error?reason.message:"Preset could not be applied");}finally{setChanging("");}}
  return <section className="registry-card"><div className="section-heading"><div><h3>OpenRouter model registry</h3><p>Free-only verified metadata; paid models are strictly excluded.</p></div><button className="secondary-button" disabled={loading} onClick={()=>void load(true)}>{loading?<Activity className="spin" size={14}/>:<Activity size={14}/>} Refresh</button></div>{openRouterAccounts.length?<><div className="registry-controls"><label>Account<select value={activeAccount?.id||""} onChange={(event)=>setAccountId(event.target.value)}>{openRouterAccounts.map((account)=><option value={account.id} key={account.id}>{account.label}</option>)}</select></label><label><Search size={14}/><input value={search} onChange={(event)=>setSearch(event.target.value)} placeholder="Search free models"/></label><label>Provider<select value={providerFilter} onChange={(event)=>setProviderFilter(event.target.value)}><option value="all">All providers</option>{providers.map((provider)=><option key={provider}>{provider}</option>)}</select></label><span className="quota-source-badge local_unlimited">Free only</span></div><div className="capability-filters">{(["all","chat","coding","reasoning","vision","embedding","reranking","moderation","image-generation"] as const).map((value)=><button key={value} className={capability===value?"active":""} onClick={()=>setCapability(value)}>{value}</button>)}</div><div className="preset-row"><span>Presets</span>{([['fast-free','Fast & Free'],['coding','Coding'],['deep-reasoning','Deep Reasoning'],['multimodal','Multimodal'],['balanced','Balanced Failover']] as Array<[ModelPreset,string]>).map(([id,label])=><button className="secondary-button" disabled={changing.startsWith("preset:")} key={id} onClick={()=>void applyPreset(id)}>{label}</button>)}</div></>:<div className="catalog-error">Add an OpenRouter credential account before selecting registry routes.</div>}{error&&<p className="catalog-error" role="alert">{error}</p>}<div className="catalog-summary"><span>{visible.length} shown · {catalog?.models.length??0} free models{catalog?.excludedPaidCount?` · ${catalog.excludedPaidCount} paid hidden`:""}</span><span>{catalog?.stale?"Stale cached/fallback metadata":catalog?.fetchedAt?`Last refreshed ${new Date(catalog.fetchedAt).toLocaleString()}`:"Metadata unavailable"}</span></div><div className="registry-list">{visible.map((model)=>{const selected=Boolean(activeAccount?.modelRoutes.some((route)=>route.modelId===model.id));const routeCompatible=model.available&&model.capabilities.includes("chat")&&model.outputModalities.every((item)=>item==="text");const tools=model.supportedParameters.includes("tools")||model.supportedParameters.includes("tool_choice");const reasoning=model.supportedParameters.some((item)=>item.includes("reasoning"));return <article className={`registry-model ${!model.available?"unavailable":""}`} key={model.id}><div><strong>{model.name}</strong><small>{model.id}</small><p>{model.description||"Description unavailable"}</p></div><div className="registry-metadata"><span>{formatContext(model.contextLength)}</span><span>{model.pricingLabel}</span><span>Input: {model.inputModalities.length?model.inputModalities.join(", "):"unknown"}</span><span>Output: {model.outputModalities.length?model.outputModalities.join(", "):"unknown"}</span>{tools&&<i>tools</i>}{reasoning&&<i>reasoning</i>}{model.capabilities.map((item)=><i key={item}>{item}</i>)}</div><div><span className={model.available?"available-label":"unavailable-label"}>{model.available?"Available":"Unavailable"}</span>{activeAccount&&(selected?<button className="secondary-button" disabled={changing===model.id} onClick={()=>void setRoute(model.id,false)}>Remove</button>:<button className="primary-button" disabled={!routeCompatible||changing===model.id} title={routeCompatible?"Add to automatic failover":"Not compatible with text chat routing"} onClick={()=>void setRoute(model.id,true)}>Add route</button>)}</div></article>})}{!loading&&!visible.length&&<div className="catalog-empty">No registry models match these filters.</div>}</div></section>;
}

function ProviderVault({ providers, onRefresh }: { providers: RuntimeProvider[]; onRefresh: () => void }) {
  const [accounts,setAccounts]=useState<VaultAccount[]>([]);const [error,setError]=useState("");const [busy,setBusy]=useState("");
  const [form,setForm]=useState({provider:"openrouter",label:"",apiKey:"",model:"",priority:10,baseUrl:"",rpmLimit:"",rpdLimit:""});
  async function load(){setError("");try{const response=await apiFetch("/api/vault/accounts");const body=await response.json() as {accounts?:VaultAccount[];error?:string};if(!response.ok)throw new Error(body.error||"Vault unavailable");setAccounts(body.accounts||[]);}catch(reason){setError(reason instanceof Error?reason.message:"Vault unavailable");}}
  useEffect(()=>{void load();},[]);
  async function add(event:FormEvent){event.preventDefault();setBusy("add");setError("");try{const payload={provider:form.provider,label:form.label,apiKey:form.provider==="ollama"&&!form.apiKey.trim()?"ollama-local":form.apiKey,model:form.model,priority:form.priority,enabled:true,...(form.baseUrl.trim()?{baseUrl:form.baseUrl.trim()}:{}),...(form.rpmLimit.trim()?{rpmLimit:Number(form.rpmLimit)}:{}),...(form.rpdLimit.trim()?{rpdLimit:Number(form.rpdLimit)}:{})};const response=await apiFetch("/api/vault/accounts",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(payload)});const body=await response.json() as {error?:string};if(!response.ok)throw new Error(body.error||"Account could not be added");setForm({...form,label:"",apiKey:"",baseUrl:"",rpmLimit:"",rpdLimit:""});await load();onRefresh();}catch(reason){setError(reason instanceof Error?reason.message:"Account could not be added");}finally{setBusy("");}}
  async function change(account:VaultAccount,values:Partial<VaultAccount>){setBusy(account.id);try{const response=await apiFetch(`/api/vault/accounts/${account.id}`,{method:"PATCH",headers:{"content-type":"application/json"},body:JSON.stringify(values)});if(!response.ok)throw new Error("Account update failed");await load();onRefresh();}catch(reason){setError(reason instanceof Error?reason.message:"Account update failed");}finally{setBusy("");}}
  async function test(account:VaultAccount){setBusy(account.id);try{const response=await apiFetch(`/api/vault/accounts/${account.id}/test`,{method:"POST"});if(!response.ok)throw new Error("Connection test failed");await load();}catch(reason){setError(reason instanceof Error?reason.message:"Connection test failed");await load();}finally{setBusy("");}}
  async function remove(account:VaultAccount){if(!window.confirm(`Delete ${account.label}? This cannot be undone.`))return;setBusy(account.id);try{const response=await apiFetch(`/api/vault/accounts/${account.id}`,{method:"DELETE"});if(!response.ok)throw new Error("Delete failed");await load();onRefresh();}catch(reason){setError(reason instanceof Error?reason.message:"Delete failed");}finally{setBusy("");}}
  return <div className="page-scroll"><div className="page-title"><div><span className="eyebrow">ENCRYPTED CONNECTIONS</span><h2>Provider vault</h2><p>Multiple named per-user keys, ordered for least-used healthy rotation and automatic failover.</p></div><button className="secondary-button" onClick={()=>void load()}><Activity size={16}/>Refresh</button></div>{error&&<p className="inline-error" role="alert">{error}</p>}<form className="vault-form vault-form-extended" onSubmit={add}><label>Provider<select value={form.provider} onChange={(event)=>setForm({...form,provider:event.target.value})}>{VAULT_PROVIDERS.map((provider)=><option key={provider}>{provider}</option>)}</select></label><label>Account label<input required maxLength={80} placeholder="e.g. OpenRouter Primary" value={form.label} onChange={(event)=>setForm({...form,label:event.target.value})}/></label><label>API key{form.provider==="ollama"?" (optional)":""}<input required={form.provider!=="ollama"} type="password" autoComplete="off" minLength={form.provider==="ollama"?0:8} placeholder={form.provider==="ollama"?"Local Ollama":""} value={form.apiKey} onChange={(event)=>setForm({...form,apiKey:event.target.value})}/></label><label>Default model<input required maxLength={240} placeholder="e.g. live discovered model ID" value={form.model} onChange={(event)=>setForm({...form,model:event.target.value})}/></label><label>Priority<input required type="number" min={0} max={10000} value={form.priority} onChange={(event)=>setForm({...form,priority:Number(event.target.value)})}/></label><label>Base URL{form.provider==="openai-compatible"?" (required)":" (optional)"}<input required={form.provider==="openai-compatible"} maxLength={500} placeholder={form.provider==="ollama"?"http://localhost:11434":"https://..."} value={form.baseUrl} onChange={(event)=>setForm({...form,baseUrl:event.target.value})}/></label><label>RPM limit (opt)<input type="number" min={1} max={1000000} placeholder="auto" value={form.rpmLimit} onChange={(event)=>setForm({...form,rpmLimit:event.target.value})}/></label><label>RPD limit (opt)<input type="number" min={1} max={1000000} placeholder="auto" value={form.rpdLimit} onChange={(event)=>setForm({...form,rpdLimit:event.target.value})}/></label><button className="primary-button" disabled={busy==="add"}>{busy==="add"?"Encrypting…":"Add account"}</button></form><div className="provider-table">{accounts.map((account,index)=><article className="provider-row vault-account" key={account.id}><span className="priority-number">{String(index+1).padStart(2,"0")}</span><ProviderMark provider={account.provider}/><div className="provider-name"><strong>{account.label}</strong><span>{account.provider.toUpperCase()} · {account.maskedKey}</span></div><label className="provider-model"><small>MODEL</small><input aria-label={`Model for ${account.label}`} value={account.model} onBlur={(event)=>event.target.value!==account.model&&void change(account,{model:event.target.value})} onChange={(event)=>setAccounts((items)=>items.map((item)=>item.id===account.id?{...item,model:event.target.value}:item))}/></label><label>Priority<input className="priority-input" type="number" min={0} max={10000} value={account.priority} onChange={(event)=>setAccounts((items)=>items.map((item)=>item.id===account.id?{...item,priority:Number(event.target.value)}:item))} onBlur={()=>void change(account,{priority:account.priority})}/></label><div className="health-cell"><i className={`status-dot ${account.health==="healthy"?"healthy":account.health==="unhealthy"?"offline":""}`}/><span>{account.health}{account.testedAt?` · ${new Date(account.testedAt).toLocaleString()}`:""}</span></div><div className="vault-actions"><button className="secondary-button" disabled={busy===account.id} onClick={()=>void test(account)}>Test</button><button className="secondary-button" disabled={busy===account.id} onClick={()=>void change(account,{enabled:!account.enabled})}>{account.enabled?"Disable":"Enable"}</button><button className="secondary-button" disabled={busy===account.id} onClick={()=>void remove(account)}>Delete</button></div></article>)}{!accounts.length&&<div className="empty-state"><KeyRound size={26}/><h3>No provider accounts</h3><p>Add an account above. The complete key is encrypted server-side and never returned.</p></div>}</div><OpenRouterRegistry accounts={accounts} onChanged={async()=>{await load();onRefresh();}}/><section className="policy-card"><div><span className="eyebrow">SECURITY</span><h3>Keys remain server-only</h3><p>AES-256-GCM protects credentials at rest. Browser responses contain only masked identifiers.</p></div></section></div>;
}

function formatCooldown(ms: number): string {
  if (ms <= 0) return "0s";
  const totalSec = Math.ceil(ms / 1000);
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return mins > 0 ? `${mins}m ${String(secs).padStart(2, "0")}s` : `${secs}s`;
}

function LimitsAndKeysView() {
  const [snapshot, setSnapshot] = useState<LimitsSnapshot | null>(null);
  const [catalogProviders, setCatalogProviders] = useState<ProviderDiscoveryStatus[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [resettingKey, setResettingKey] = useState("");

  async function load(refresh = false) {
    setLoading(true);
    setError("");
    try {
      const [limitsRes, modelsRes] = await Promise.all([
        apiFetch(refresh ? "/api/limits/refresh" : "/api/limits", { method: refresh ? "POST" : "GET" }),
        apiFetch(refresh ? "/api/models/refresh" : "/api/models", { method: refresh ? "POST" : "GET" }),
      ]);
      const body = await limitsRes.json() as LimitsSnapshot & { error?: string };
      if (!limitsRes.ok) throw new Error(body.error || "Could not load key limits");
      setSnapshot(body);
      if (modelsRes.ok) {
        const modelsBody = await modelsRes.json() as { providers?: ProviderDiscoveryStatus[] };
        setCatalogProviders(modelsBody.providers ?? []);
      }
      setNowMs(Date.now());
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not load key limits");
    } finally {
      setLoading(false);
    }
  }

  async function clearCooldown(keyId: string) {
    setResettingKey(keyId);
    setError("");
    try {
      const response = await apiFetch(`/api/limits/${encodeURIComponent(keyId)}/reset`, { method: "POST" });
      const body = await response.json() as LimitsSnapshot & { error?: string };
      if (!response.ok) throw new Error(body.error || "Could not clear cooldown");
      setSnapshot(body);
      setNowMs(Date.now());
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not clear cooldown");
    } finally {
      setResettingKey("");
    }
  }

  useEffect(() => { void load(false); }, []);
  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, []);

  const keys = snapshot?.keys ?? [];
  const summary = snapshot?.summary;

  return <div className="page-scroll">
    <div className="page-title">
      <div>
        <span className="eyebrow">3-LAYER QUOTA & ROTATION TRACKER</span>
        <h2>Limits & keys status</h2>
        <p>Live provider key-info, captured response headers, and SQLite UTC usage per key. Raw keys never leave the server.</p>
      </div>
      <button className="secondary-button" disabled={loading} onClick={() => void load(true)}>
        <Activity className={loading ? "spin" : ""} size={16} /> Refresh live info
      </button>
    </div>
    {error && <p className="inline-error" role="alert">{error}</p>}
    <div className="metric-grid limits-metric-grid">
      <div className="metric-card"><strong>{summary?.totalKeys ?? 0}</strong><span>Tracked keys</span></div>
      <div className="metric-card"><strong>{(summary?.healthyKeys ?? 0) + (summary?.unlimitedKeys ?? 0)}</strong><span>Healthy / unlimited</span></div>
      <div className="metric-card"><strong>{summary?.cooldownKeys ?? 0}</strong><span>In cooldown</span></div>
      <div className="metric-card"><strong>{summary?.requestsToday ?? 0}</strong><span>Requests today (UTC{snapshot?.utcDate ? ` · ${snapshot.utcDate}` : ""})</span></div>
      <div className="metric-card"><strong>{summary?.totalTokensToday?.toLocaleString() ?? 0}</strong><span>Tokens today ({summary?.promptTokensToday ?? 0} in / {summary?.completionTokensToday ?? 0} out)</span></div>
    </div>

    {catalogProviders.length > 0 && (() => {
      const hiddenPaid = catalogProviders.reduce((sum, item) => sum + (item.excludedPaidCount ?? 0), 0);
      const visibleProviders = catalogProviders.filter((item) => item.freeStatus !== "paid_excluded");
      return <div className="provider-status-strip limits-sync-strip">
        {visibleProviders.map((item) => {
          const refreshed = item.lastRefreshedAt ?? item.fetchedAt;
          return <span className={`provider-pill ${item.status}`} key={item.provider} title={`${item.message || item.status} · Source: ${item.source ?? "live"} · Last refreshed: ${refreshed ? new Date(refreshed).toLocaleString() : "never"}`}>
            <i className={`status-dot ${item.status === "online" ? "healthy" : item.status === "degraded" ? "degraded" : "offline"}`} />
            {item.provider} · {item.status === "offline" ? "Offline" : `${item.modelCount} ${item.stale ? "stale" : "free"}`}
            {refreshed ? ` · ${new Date(refreshed).toLocaleTimeString()}` : ""}
          </span>;
        })}
        {hiddenPaid > 0 && <span className="provider-pill online" title="Paid or non-free models stripped automatically">Free only · {hiddenPaid} paid hidden</span>}
      </div>;
    })()}
    <div className="limits-grid">
      {keys.map((key) => {
        const remainingMs = key.cooldownUntil ? Math.max(0, Date.parse(key.cooldownUntil) - nowMs) : 0;
        const inCooldown = remainingMs > 0;
        const effectiveStatus = inCooldown ? "cooldown" : key.status === "cooldown" ? "healthy" : key.status;
        return <article className={`limit-card status-${effectiveStatus}`} key={key.keyId}>
          <header className="limit-card-header">
            <ProviderMark provider={key.provider} />
            <div className="limit-title">
              <div className="limit-title-row">
                <strong>{key.label}</strong>
                <span className={`source-badge ${key.source}`}>{key.source}</span>
                <span className={`quota-source-badge ${key.quotaSource}`}>{key.quotaLabel}</span>
                {key.quotaNote && <span className="quota-note-badge">{key.quotaNote}</span>}
              </div>
              <small>{key.provider.toUpperCase()} · {key.maskedKey} · {key.models.length} model{key.models.length === 1 ? "" : "s"}</small>
            </div>
            <div className={`key-status-pill ${effectiveStatus}`}>
              <i className={`status-dot ${effectiveStatus === "healthy" || effectiveStatus === "unlimited" ? "healthy" : effectiveStatus === "cooldown" ? "degraded" : "offline"}`} />
              <span>{effectiveStatus === "unlimited" ? "Unlimited (local)" : effectiveStatus === "cooldown" ? `Cooldown ${formatCooldown(remainingMs)}` : effectiveStatus}</span>
            </div>
          </header>

          <div className="limit-metrics">
            <div>
              <small>RPM (current min)</small>
              <strong>{key.rpmUsed}{key.rpmLimit !== null ? ` / ${key.rpmLimit}` : ""}</strong>
              <span>{key.quotaSource === "local_unlimited" ? "Unlimited (local)" : key.estimatedRemainingRpm !== null ? `${key.estimatedRemainingRpm} est. left` : "Limit unknown"}</span>
            </div>
            <div>
              <small>RPD (UTC day)</small>
              <strong>{key.rpdUsed}{key.rpdLimit !== null ? ` / ${key.rpdLimit}` : ""}</strong>
              <span>{key.quotaSource === "local_unlimited" ? "Unlimited (local)" : key.estimatedRemainingRpd !== null ? `${key.estimatedRemainingRpd} est. left` : "Tracked in SQLite"}</span>
            </div>
            <div>
              <small>Tokens today (UTC)</small>
              <strong>{key.totalTokensToday.toLocaleString()}</strong>
              <span>{key.promptTokensToday.toLocaleString()} prompt · {key.completionTokensToday.toLocaleString()} completion</span>
            </div>
            <div>
              <small>Live credit / headers</small>
              {key.liveInfo ? <>
                <strong>{key.liveInfo.remaining !== null ? `$${key.liveInfo.remaining.toFixed(4)} left` : key.liveInfo.isFreeTier ? "Free tier" : "Active"}</strong>
                <span>{key.liveInfo.usageDaily !== null ? `$${key.liveInfo.usageDaily.toFixed(4)} today` : key.liveInfo.rateLimitRequests ? `${key.liveInfo.rateLimitRequests}/${key.liveInfo.rateLimitInterval ?? "interval"}` : "Live key-info"}</span>
              </> : key.headers ? <>
                <strong>{key.headers.remainingRequests !== undefined ? `${key.headers.remainingRequests} req left` : key.headers.remainingTokens !== undefined ? `${key.headers.remainingTokens} tok left` : "Headers captured"}</strong>
                <span>{key.headers.resetRequestsAt ? `Resets ${new Date(key.headers.resetRequestsAt).toLocaleTimeString()}` : `Captured ${new Date(key.headers.capturedAt).toLocaleTimeString()}`}</span>
              </> : <>
                <strong>{key.quotaSource === "local_unlimited" ? "Unlimited (local)" : "No headers yet"}</strong>
                <span>{key.quotaLabel}</span>
              </>}
            </div>
          </div>

          {(inCooldown || key.lastError) && <div className="limit-alerts">
            {inCooldown && <div className="limit-cooldown-bar">
              <Clock size={14} />
              <span>Cooldown active: <b>{formatCooldown(remainingMs)}</b>{key.cooldownReason ? ` — ${key.cooldownReason}` : ""}</span>
              <button className="secondary-button" disabled={resettingKey === key.keyId} onClick={() => void clearCooldown(key.keyId)}>
                <RotateCcw size={12} /> Clear cooldown
              </button>
            </div>}
            {key.lastError && <div className="limit-error-bar">
              <AlertTriangle size={14} />
              <span>Last error{key.lastErrorStatus ? ` (HTTP ${key.lastErrorStatus})` : ""}: {key.lastError}{key.lastErrorAt ? ` · ${new Date(key.lastErrorAt).toLocaleTimeString()}` : ""}</span>
            </div>}
          </div>}

          <footer className="limit-card-footer">
            <span><Cpu size={12} /> Models: {key.models.slice(0, 4).join(", ")}{key.models.length > 4 ? ` +${key.models.length - 4} more` : ""}</span>
            <span>{key.lastUsedAt ? `Last used ${new Date(key.lastUsedAt).toLocaleTimeString()}` : "Never used yet"}</span>
          </footer>
        </article>;
      })}
      {!keys.length && !loading && <div className="empty-state"><KeyRound size={26} /><h3>No API keys or local models configured</h3><p>Add provider keys in Provider Vault or configure environment variables to track quotas and rotation.</p></div>}
    </div>

    <section className="policy-card">
      <div>
        <span className="eyebrow">ZERO SECRET EXPOSURE</span>
        <h3>Masked telemetry only</h3>
        <p>Raw API keys are encrypted at rest with AES-256-GCM or read server-side from environment variables and are never included in API responses.</p>
      </div>
    </section>
  </div>;
}

function CompareModels({ providers, initialPrompt, escalateToGemini, onUse }: { providers: RuntimeProvider[]; initialPrompt: string; escalateToGemini: boolean; onUse: (text: string) => void }) {
  const [prompt, setPrompt] = useState(initialPrompt || "Explain the strongest launch strategy for FATE AI.");
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [results, setResults] = useState<ComparisonResult[]>([]);
  const [loading, setLoading] = useState(false);
  const inFlight = useRef(false);
  useEffect(() => {
    setSelectedIds((current) => pruneCompareSelection(current, providers.map((provider) => provider.id)));
  }, [providers]);
  async function run(event?: FormEvent) {
    event?.preventDefault();
    if (!prompt.trim() || loading || inFlight.current || !providers.length) return;
    inFlight.current = true;
    setLoading(true);
    setResults([]);
    try {
      const response = await apiFetch("/api/compare", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          messages: [{ role: "user", content: prompt.trim() }],
          escalateToGemini,
          ...(selectedIds.length ? { accountIds: selectedIds } : {}),
        }),
      });
      const body = await parseApiJson<{ results?: ComparisonResult[] }>(response, "Comparison failed");
      if (!body.results) throw new Error(body.error || "Comparison failed");
      setResults(body.results);
    } catch (error) {
      setResults([{ ok: false, provider: "router", accountId: "router", model: "—", latencyMs: 0, reason: error instanceof Error ? error.message : "Comparison failed" }]);
    } finally {
      inFlight.current = false;
      setLoading(false);
    }
  }
  return <div className="page-scroll">
    <div className="page-title"><div><span className="eyebrow">SIDE-BY-SIDE</span><h2>Compare models</h2><p>One prompt, up to three configured accounts, real parallel responses.</p></div></div>
    <form className="comparison-prompt" onSubmit={run}><Command size={18} /><input value={prompt} onChange={(event) => setPrompt(event.target.value)} aria-label="Comparison prompt" /><button disabled={loading || !providers.length}>{loading ? <Activity className="spin" size={17} /> : <ArrowUp size={17} />}</button></form>
    {providers.length > 0 && <div className="compare-picker" role="group" aria-label="Select models to compare">
      <div className="compare-picker-header">
        <span>Models to compare · <b>{compareSelectionSummary(selectedIds.length, providers.length)}</b></span>
        {selectedIds.length > 0 && <button type="button" className="compare-picker-reset" disabled={loading} onClick={() => setSelectedIds([])}>Reset to auto</button>}
      </div>
      <div className="compare-picker-list">
        {providers.map((provider) => {
          const isSelected = selectedIds.includes(provider.id);
          const atLimit = !isSelected && selectedIds.length >= MAX_COMPARE_MODELS;
          return <button
            type="button"
            key={provider.id}
            className={`compare-model-chip${isSelected ? " active" : ""}`}
            aria-pressed={isSelected}
            disabled={loading || atLimit}
            title={atLimit ? `Up to ${MAX_COMPARE_MODELS} models can be compared at once` : `${provider.provider.toUpperCase()} · ${provider.model}`}
            onClick={() => setSelectedIds((current) => toggleCompareSelection(current, provider.id))}
          >
            <i className="compare-chip-dot" style={{ background: providerColor(provider.provider) }} />
            <span>{provider.provider.toUpperCase()}</span>
            <strong>{provider.model}</strong>
            {isSelected && <Check size={12} />}
          </button>;
        })}
      </div>
    </div>}
    {!results.length && <div className="compare-empty"><SplitSquareVertical size={28} /><h3>{providers.length > 1 ? "Ready to compare" : providers.length === 1 ? "One route is connected" : "No routes connected"}</h3><p>{providers.length > 1 ? "Send the prompt to compare tone, accuracy, and speed." : "Add more provider accounts for a useful side-by-side comparison."}</p></div>}
    <div className="comparison-grid">{results.map((result) => <article className={"comparison-card " + (!result.ok ? "failed" : "")} key={result.accountId}><header><ProviderMark provider={result.provider} /><div><strong>{result.model}</strong><span>{result.provider.toUpperCase()} · {result.accountId}</span></div><i className={result.ok ? "status-dot healthy" : "status-dot offline"} /></header><p>{result.ok ? result.text : result.reason}</p><footer><span>{result.latencyMs} ms</span>{result.ok && result.text && <button onClick={() => onUse(result.text!)}>Continue in chat</button>}</footer></article>)}</div>
  </div>;
}

function UsageView({ usage, onRefresh }: { usage: Usage | null; onRefresh: () => void }) {
  const successRate = usage?.requests ? Math.round((usage.successes / usage.requests) * 100) : 0;
  return <div className="page-scroll"><div className="page-title"><div><span className="eyebrow">OBSERVABILITY</span><h2>Usage & reliability</h2><p>Durable measured activity. Missing token and pricing data stays explicitly unavailable.</p></div><button className="secondary-button" onClick={onRefresh}><Activity size={16} /> Refresh</button></div>{(usage?.limits?.daily.warning||usage?.limits?.monthly.warning)&&<p className="persistence-banner error" role="status">A configured {usage.limits.daily.warning?"daily":"monthly"} request limit is approaching.</p>}<div className="metric-grid"><div className="metric-card"><strong>{usage?.requests ?? 0}</strong><span>Requests</span></div><div className="metric-card"><strong>{successRate}%</strong><span>Success rate</span></div><div className="metric-card"><strong>{usage?.averageLatencyMs ?? 0} ms</strong><span>Average latency</span></div><div className="metric-card"><strong>{usage?.totalTokens??"Unavailable"}</strong><span>Measured tokens</span></div><div className="metric-card"><strong>{usage?.estimatedCostUsd==null?"Unavailable":`$${usage.estimatedCostUsd.toFixed(6)}`}</strong><span>Estimated verified-price cost</span></div><div className="metric-card"><strong>{usage?.failovers ?? 0}</strong><span>Failed route attempts</span></div></div><div className="usage-card"><div className="section-heading"><div><h3>Provider activity</h3><p>{usage?.startedAt ? `Tracking since ${new Date(usage.startedAt).toLocaleString()}` : "No durable request records yet"}</p></div></div>{usage?.providers.length ? usage.providers.map((provider) => <div className="usage-row usage-live" key={provider.provider}><ProviderMark provider={provider.provider} compact /><strong>{provider.provider.toUpperCase()}</strong><div><span>{provider.successes} successful · {provider.failures} failed</span><div className="usage-bar"><i style={{ width: `${provider.requests ? (provider.successes / provider.requests) * 100 : 0}%`, background: providerColor(provider.provider) }} /></div></div><span>{provider.averageLatencyMs} ms</span></div>) : <div className="empty-state"><BarChart3 size={25} /><h3>No activity yet</h3><p>Send a chat, comparison, or coding task to start collecting measurements.</p></div>}</div></div>;
}

function CodingAgentCore({ providers }: { providers: RuntimeProvider[] }) {
  const [task, setTask] = useState("");
  const [preferredAccountId, setPreferredAccountId] = useState("");
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<AgentResult | null>(null);
  const [workspaceGit, setWorkspaceGit] = useState<GitStatus | null>(null);
  const [workspaceName, setWorkspaceName] = useState<string>("");
  const [error, setError] = useState("");
  const [action, setAction] = useState("");
  const [rollbackId, setRollbackId] = useState("");
  const [command, setCommand] = useState<AgentCommand | null>(null);
  const [activity, setActivity] = useState<string[]>(["Waiting for a coding task. No files or commands have been touched."]);
  const requestController = useRef<AbortController | null>(null);
  const proposal = result?.proposal;
  const git = result?.git ?? workspaceGit;
  function log(message: string) { setActivity((current) => [...current.slice(-9), `${new Date().toLocaleTimeString()} — ${message}`]); }
  function refreshWorkspace() {
    apiFetch("/api/agent/workspace")
      .then((response) => response.json())
      .then((body: { workspace?: string; git?: GitStatus }) => {
        if (body.workspace) setWorkspaceName(body.workspace);
        setWorkspaceGit(body.git ?? null);
      })
      .catch(() => setWorkspaceGit(null));
  }

  useEffect(() => {
    refreshWorkspace();
  }, []);
  useEffect(() => {
    if (!command || terminalCommandStates.has(command.state) || command.state === "pending_approval") return;
    const timer = window.setInterval(() => {
      apiFetch(`/api/agent/commands/${command.id}`).then((response) => response.json()).then((body: { command?: AgentCommand }) => {
        if (!body.command) return;
        setCommand(body.command);
        if (terminalCommandStates.has(body.command.state)) {
          log(commandActuallyPassed(body.command.state, body.command.exitCode) ? `${body.command.command} passed with exit code 0.` : `${body.command.command} ended as ${body.command.state}${body.command.exitCode == null ? "." : ` with exit code ${body.command.exitCode}.`}`);
          refreshWorkspace();
        }
      }).catch(() => undefined);
    }, 750);
    return () => window.clearInterval(timer);
  }, [command?.id, command?.state]);

  async function runAgent(event: FormEvent) {
    event.preventDefault();
    const submittedTask = task.trim();
    if (submittedTask.length < 3 || running || !providers.length) return;
    const controller = new AbortController();
    requestController.current = controller;
    setRunning(true); setError(""); setResult(null); setRollbackId(""); setCommand(null);
    log("Started safe workspace inspection; writes and commands remain blocked.");
    try {
      const response = await apiFetch("/api/agent/run", { method: "POST", signal: controller.signal, headers: { "content-type": "application/json" }, body: JSON.stringify({ task: submittedTask, preferredAccountId: preferredAccountId || undefined }) });
      const body = await parseApiJson<AgentResult>(response, "Coding agent returned no structured proposal");
      if (!response.ok || !body.proposal) throw new Error(body.error || "Coding agent returned no structured proposal");
      setResult(body);
      if (body.repository) setWorkspaceName(body.repository);
      if (body.git) setWorkspaceGit(body.git);
      else refreshWorkspace();
      setTask((current) => taskAfterSubmission(current, response.ok, Boolean(body.proposal)));
      log(`Proposal ${body.proposal.id} created by ${body.route.provider}/${body.route.model}${body.route.fallbackUsed ? " (after failover)" : ""}; awaiting approval.`);
    } catch (reason) {
      const message = reason instanceof DOMException && reason.name === "AbortError" ? "Proposal request cancelled in this browser." : reason instanceof Error ? reason.message : "Coding agent failed";
      setError(message); log(message);
    } finally { requestController.current = null; setRunning(false); }
  }

  async function decideProposal(kind: "apply" | "reject") {
    if (!proposal || proposal.status !== "pending" || action) return;
    setAction(kind); setError("");
    try {
      const response = await apiFetch(`/api/agent/proposals/${proposal.id}/${kind}`, { method: "POST" });
      const body = await parseApiJson<{ proposal?: AgentProposal; rollbackId?: string; backupDirectory?: string; git?: GitStatus }>(response, `Could not ${kind} proposal`);
      if (!response.ok || !body.proposal) throw new Error(body.error || `Could not ${kind} proposal`);
      setResult((current) => current ? { ...current, proposal: body.proposal!, ...(body.git ? { git: body.git } : {}) } : current);
      if (body.git) setWorkspaceGit(body.git);
      if (kind === "apply") { setRollbackId(body.rollbackId ?? ""); log(`Applied the exact reviewed proposal. Backup: ${body.backupDirectory}.`); }
      else log("Rejected proposal; no files were changed.");
    } catch (reason) { const message = reason instanceof Error ? reason.message : "Proposal action failed"; setError(message); log(message); }
    finally { setAction(""); }
  }

  async function rollback() {
    if (!rollbackId || action) return;
    setAction("rollback"); setError("");
    try {
      const response = await apiFetch(`/api/agent/rollbacks/${rollbackId}`, { method: "POST" });
      const body = await parseApiJson<{ rolledBack?: boolean; git?: GitStatus }>(response, "Rollback failed");
      if (!response.ok || !body.rolledBack) throw new Error(body.error || "Rollback failed");
      setRollbackId("");
      if (body.git) {
        setWorkspaceGit(body.git);
        setResult((current) => current ? { ...current, git: body.git! } : current);
      } else {
        refreshWorkspace();
      }
      log("Rollback restored every file to its pre-apply content.");
    } catch (reason) { const message = reason instanceof Error ? reason.message : "Rollback failed"; setError(message); log(message); }
    finally { setAction(""); }
  }

  async function requestCommand(value: string) {
    if (command?.state === "running") return;
    setError("");
    try {
      const response = await apiFetch("/api/agent/commands", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ command: value }) });
      const body = await parseApiJson<{ command?: AgentCommand }>(response, "Command request failed");
      if (!response.ok || !body.command) throw new Error(body.error || "Command request failed");
      setCommand(body.command); log(`${value} is awaiting separate execution approval.`);
    } catch (reason) { const message = reason instanceof Error ? reason.message : "Command request failed"; setError(message); log(message); }
  }
  async function executeApprovedCommand() {
    if (!command || command.state !== "pending_approval") return;
    try {
      const response = await apiFetch(`/api/agent/commands/${command.id}/execute`, { method: "POST" });
      const body = await parseApiJson<{ command?: AgentCommand }>(response, "Command could not start");
      if (!response.ok || !body.command) { setError(body.error || "Command could not start"); return; }
      setCommand(body.command); log(`Started approved command: ${body.command.command}.`);
    } catch (reason) { setError(reason instanceof Error ? reason.message : "Command could not start"); }
  }
  async function cancelApprovedCommand() {
    if (!command || !["pending_approval", "running"].includes(command.state)) return;
    try {
      const response = await apiFetch(`/api/agent/commands/${command.id}/cancel`, { method: "POST" });
      const body = await parseApiJson<{ command?: AgentCommand }>(response, "Command could not be cancelled");
      if (!response.ok || !body.command) { setError(body.error || "Command could not be cancelled"); return; }
      setCommand(body.command); log(`${body.command.command} cancelled.`);
    } catch (reason) { setError(reason instanceof Error ? reason.message : "Command could not be cancelled"); }
  }

  let editor: React.ReactNode;
  if (running) editor = <div className="agent-loading"><Activity className="spin" size={20} /><strong>Inspecting approved workspace files…</strong><span>Generating a proposal only. No writes or commands are permitted.</span><button className="secondary-button" type="button" onClick={() => requestController.current?.abort()}>Cancel request</button></div>;
  else if (proposal) editor = <div className="proposal-review"><header><div><span className="eyebrow">PROPOSED CHANGE</span><h3>{proposal.summary}</h3></div><span className={`proposal-status ${proposal.status}`}>{proposal.status}</span></header><div className="change-list">{proposal.changes.map((change) => <span key={change.path}><b>{change.operation}</b> {change.path}</span>)}</div><pre className="diff-view"><code>{proposal.diff}</code></pre></div>;
  else if (error) editor = <div className="agent-error"><X size={20} /><strong>{error}</strong><span>Your task was preserved so you can retry.</span></div>;
  else editor = <div className="agent-placeholder"><Code2 size={30} /><h3>Review before write</h3><p>Describe a change. FATE returns a server-held diff that the browser cannot alter.</p></div>;

  return <div className="agent-grid"><aside className="file-panel"><div className="panel-title"><span>WORKSPACE</span><GitBranch size={15} /></div><strong className="repo-name"><GitBranch size={15} /> {result?.repository || workspaceName || "Configured workspace"}</strong>{git && <div className="git-card"><span>{git.isRepository ? `Branch: ${git.branch}` : "Not a Git repository"}</span><strong className={git.dirty ? "warning" : "safe"}>{git.dirty ? `${git.changes.length} uncommitted path(s)` : "Working tree clean"}</strong>{git.isRepository && !git.dedicatedAgentBranch && <small>A dedicated codex/ or fate-agent/ branch is recommended before applying.</small>}</div>}<div className="file-tree">{result?.filesScanned.length ? result.filesScanned.map((file) => <span key={file}>{file}</span>) : <span>Files appear here after inspection.</span>}</div></aside><section className="editor-panel agent-output-panel"><div className="editor-tabs"><span className="active">review.diff</span>{result && <span>{result.route.provider.toUpperCase()} · {result.route.model}</span>}</div><div className="code-window agent-output">{editor}</div><div className="terminal-panel real-output"><div><ShieldCheck size={15} /><strong>{command ? command.command : "Activity log"}</strong><span>{command?.state ?? "real events"}</span></div><pre>{command?.output || activity.join("\n")}</pre></div></section><aside className="agent-panel"><div className="agent-heading"><span className="eyebrow">CODING AGENT</span><span className={running || action ? "running-badge" : "idle-badge"}>{running ? "PROPOSING" : action ? action.toUpperCase() : proposal?.status.toUpperCase() ?? "READY"}</span></div><h2>Safe coding workflow</h2><p>Proposal generation is read-only. Applying and each allowlisted command require distinct approvals.</p><form className="agent-form" onSubmit={runAgent}><label>Task<textarea rows={6} value={task} onChange={(event) => setTask(event.target.value)} disabled={running} placeholder="Example: Add validation and focused tests for the signup route." /></label><label>Coding model<select value={preferredAccountId} onChange={(event) => setPreferredAccountId(event.target.value)} disabled={running}><option value="">Auto failover</option>{providers.map((provider) => <option value={provider.id} key={provider.id}>{provider.provider.toUpperCase()} · {provider.model}</option>)}</select></label><button className="primary-button agent-run" disabled={running || task.trim().length < 3 || !providers.length}>{running ? <><Activity className="spin" size={17} /> Proposing</> : <><Code2 size={17} /> Generate proposal</>}</button></form>{proposal?.status === "pending" && <div className="approval-controls"><button className="primary-button" disabled={Boolean(action)} onClick={() => void decideProposal("apply")}><Check size={16} /> Apply reviewed diff</button><button className="secondary-button" disabled={Boolean(action)} onClick={() => void decideProposal("reject")}><X size={16} /> Reject</button></div>}{proposal?.status === "applied" && <div className="command-controls"><span className="eyebrow">ALLOWLISTED CHECKS</span>{["npm test", "npm run lint", "npm run build"].map((value) => <button className="secondary-button" key={value} disabled={command?.state === "running"} onClick={() => void requestCommand(value)}>{value}</button>)}{rollbackId && <button className="secondary-button rollback-button" disabled={Boolean(action) || command?.state === "running"} onClick={() => void rollback()}>Roll back applied files</button>}</div>}{command?.state === "pending_approval" && <div className="command-approval"><strong>Approve execution?</strong><span>{command.command}</span><button className="primary-button" onClick={() => void executeApprovedCommand()}>Approve & run</button><button className="secondary-button" onClick={() => void cancelApprovedCommand()}>Cancel</button></div>}{command?.state === "running" && <button className="secondary-button agent-run" onClick={() => void cancelApprovedCommand()}><X size={15} /> Cancel running command</button>}{error && proposal && <p className="inline-error">{error}</p>}<div className="approval-note"><ShieldCheck size={17} /><span>Secrets, Git internals, dependencies, generated output, lock files, binaries, symlinks, and outside paths are blocked.</span></div></aside></div>;
}

function CodingAgent({ providers: chatProviders }: { providers: RuntimeProvider[] }) {
  const [codingProviders, setCodingProviders] = useState<RuntimeProvider[]>([]);
  useEffect(() => {
    let active = true;
    apiFetch("/api/providers?capability=coding").then((response) => response.json()).then((body: { providers?: RuntimeProvider[] }) => {
      if (active && Array.isArray(body.providers)) setCodingProviders(body.providers);
    }).catch(() => undefined);
    return () => { active = false; };
  }, []);
  const fallback = chatProviders.filter((provider) => provider.provider !== "openrouter" || provider.capabilities?.includes("coding"));
  return <CodingAgentCore providers={codingProviders.length ? codingProviders : fallback} />;
}

function SettingsModal({onClose,conversations,onClear,onExportAll,session,onSession,onSignedOut}:{onClose:()=>void;conversations:Conversation[];onClear:()=>void;onExportAll:()=>void;session:SessionState;onSession:(state:SessionState)=>void;onSignedOut:()=>void}){
  const [workspaces,setWorkspaces]=useState<AuthWorkspace[]>([]),[sessions,setSessions]=useState<ActiveSession[]>([]),[members,setMembers]=useState<Array<{id:string;userId:string;email:string;displayName:string;role:string}>>([]),[invitations,setInvitations]=useState<Array<{id:string;email:string;role:string;expiresAt:string}>>([]),[error,setError]=useState(""),[busy,setBusy]=useState(""),[newWorkspace,setNewWorkspace]=useState(""),[inviteEmail,setInviteEmail]=useState(""),[inviteRole,setInviteRole]=useState("member"),[inviteToken,setInviteToken]=useState(""),[currentPassword,setCurrentPassword]=useState(""),[newPassword,setNewPassword]=useState("");
  const canAdmin=["owner","admin"].includes(session.workspace.role);
  async function load(){setError("");try{const [workspacePage,sessionPage,memberResponse,invitationResponse]=await Promise.all([listWorkspaces(),listSessions(),apiFetch(`/api/workspaces/${session.workspace.id}/members`),apiFetch("/api/invitations")]);setWorkspaces(workspacePage.workspaces);setSessions(sessionPage);setMembers(memberResponse.ok?(await memberResponse.json() as {members:typeof members}).members:[]);setInvitations(invitationResponse.ok?(await invitationResponse.json() as {invitations:typeof invitations}).invitations:[]);}catch(reason){setError(reason instanceof Error?reason.message:"Settings could not be loaded");}}
  useEffect(()=>{void load();},[session.workspace.id]);
  async function act(name:string,run:()=>Promise<void>){setBusy(name);setError("");try{await run();await load();}catch(reason){setError(reason instanceof Error?reason.message:"Request failed");}finally{setBusy("");}}
  async function invite(event:FormEvent){event.preventDefault();await act("invite",async()=>{const response=await apiFetch(`/api/workspaces/${session.workspace.id}/invitations`,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({email:inviteEmail,role:inviteRole})}),body=await response.json() as {error?:string;invitation?:{developmentAcceptToken?:string};delivery?:string};if(!response.ok)throw new Error(body.error||"Invitation failed");setInviteEmail("");if(body.invitation?.developmentAcceptToken)window.prompt("Development-only invitation token. Share it securely; no email was sent.",body.invitation.developmentAcceptToken);});}
  return <div className="modal-backdrop" onMouseDown={onClose}><section className="settings-modal account-settings" role="dialog" aria-modal="true" aria-labelledby="settings-title" onMouseDown={(event)=>event.stopPropagation()}><header><div><span className="eyebrow">SECURE WORKSPACE</span><h2 id="settings-title">Workspace & account</h2></div><button className="icon-button" aria-label="Close settings" onClick={onClose}><X size={18}/></button></header>{error&&<p className="inline-error" role="alert">{error}</p>}
    <div className="settings-section"><h3>Workspace</h3><label>Active workspace<select value={session.workspace.id} onChange={(event)=>void act("switch",async()=>{const workspace=await switchWorkspace(event.target.value);onSession({...session,workspace});})}>{workspaces.map((workspace)=><option key={workspace.id} value={workspace.id}>{workspace.name} · {workspace.role}</option>)}</select></label><form onSubmit={(event)=>{event.preventDefault();void act("create",async()=>{const workspace=await createWorkspace(newWorkspace);setNewWorkspace("");onSession({...session,workspace});});}}><label>Create workspace<input required maxLength={80} value={newWorkspace} onChange={(event)=>setNewWorkspace(event.target.value)}/></label><button className="secondary-button" disabled={busy==="create"}><Building2 size={14}/>Create</button></form><div className="workspace-actions">{canAdmin&&<button className="secondary-button" onClick={()=>{const name=window.prompt("Rename workspace",session.workspace.name);if(name)void act("rename",async()=>{const response=await apiFetch(`/api/workspaces/${session.workspace.id}`,{method:"PATCH",headers:{"content-type":"application/json"},body:JSON.stringify({name})}),body=await response.json() as {workspace?:AuthWorkspace;error?:string};if(!response.ok||!body.workspace)throw new Error(body.error||"Rename failed");onSession({...session,workspace:body.workspace});});}}>Rename</button>}<button className="secondary-button" onClick={()=>{if(window.confirm(`Leave ${session.workspace.name}?`))void act("leave",async()=>{const response=await apiFetch(`/api/workspaces/${session.workspace.id}/leave`,{method:"POST",headers:{"content-type":"application/json"},body:"{}"});if(!response.ok)throw new Error((await response.json() as {error?:string}).error||"Leave failed");window.location.reload();});}}>Leave</button>{session.workspace.role==="owner"&&<button className="secondary-button" onClick={()=>{const confirmation=window.prompt("Type the workspace name to delete it permanently");if(confirmation)void act("delete-workspace",async()=>{const response=await apiFetch(`/api/workspaces/${session.workspace.id}`,{method:"DELETE",headers:{"content-type":"application/json"},body:JSON.stringify({nameConfirmation:confirmation})});if(!response.ok)throw new Error((await response.json() as {error?:string}).error||"Delete failed");window.location.reload();});}}>Delete workspace</button>}</div></div>
    <div className="settings-section"><h3>Members</h3>{members.map((member)=><div className="settings-row" key={member.id}><div><strong>{member.displayName}</strong><span>{member.email}</span></div><select aria-label={`Role for ${member.displayName}`} disabled={!canAdmin||member.userId===session.user.id} value={member.role} onChange={(event)=>void act(member.id,async()=>{const response=await apiFetch(`/api/workspaces/${session.workspace.id}/members/${member.id}`,{method:"PATCH",headers:{"content-type":"application/json"},body:JSON.stringify({role:event.target.value})});if(!response.ok)throw new Error((await response.json() as {error?:string}).error||"Role change failed");})}>{["owner","admin","member","viewer"].map((role)=><option key={role}>{role}</option>)}</select></div>)}{canAdmin&&<form className="member-invite" onSubmit={invite}><label>Invite email<input required type="email" value={inviteEmail} onChange={(event)=>setInviteEmail(event.target.value)}/></label><label>Role<select value={inviteRole} onChange={(event)=>setInviteRole(event.target.value)}><option>admin</option><option>member</option><option>viewer</option></select></label><button className="secondary-button" disabled={busy==="invite"}>Create invitation</button></form>}<p className="settings-help">Invitation email delivery is not configured. Development mode shows a one-time token honestly instead.</p><form onSubmit={(event)=>{event.preventDefault();void act("accept-invite",async()=>{const response=await apiFetch("/api/invitations/accept",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({token:inviteToken})}),body=await response.json() as {workspace?:AuthWorkspace;error?:string};if(!response.ok||!body.workspace)throw new Error(body.error||"Invitation failed");setInviteToken("");});}}><label>Invitation token<input minLength={32} required value={inviteToken} onChange={(event)=>setInviteToken(event.target.value)} autoComplete="off"/></label><button className="secondary-button" disabled={busy==="accept-invite"}>Accept invitation</button></form>{invitations.length>0&&<div className="pending-invites"><strong>Pending invitations for {session.user.email}</strong>{invitations.map((item)=><span key={item.id}>{item.role} · expires {new Date(item.expiresAt).toLocaleString()} <button className="secondary-button" onClick={()=>void act(item.id,async()=>{const response=await apiFetch(`/api/invitations/${item.id}/reject`,{method:"POST",headers:{"content-type":"application/json"},body:"{}"});if(!response.ok)throw new Error("Invitation rejection failed");})}>Reject</button></span>)}</div>}</div>
    {canAdmin&&members.some((member)=>member.userId!==session.user.id)&&<div className="settings-section"><h3>Remove members</h3>{members.filter((member)=>member.userId!==session.user.id).map((member)=><div className="settings-row" key={`remove-${member.id}`}><div><strong>{member.displayName}</strong><span>{member.role}</span></div><button className="secondary-button" onClick={()=>{if(window.confirm(`Remove ${member.displayName} from this workspace?`))void act(`remove-${member.id}`,async()=>{const response=await apiFetch(`/api/workspaces/${session.workspace.id}/members/${member.id}`,{method:"DELETE"});if(!response.ok)throw new Error((await response.json() as {error?:string}).error||"Removal failed");});}}>Remove</button></div>)}</div>}
    <div className="settings-section"><h3>Active sessions</h3>{sessions.map((item)=><div className="settings-row" key={item.id}><div><strong>{item.device}{item.current?" · Current":""}</strong><span>Last active {new Date(item.lastSeenAt).toLocaleString()}</span></div>{!item.current&&<button className="secondary-button" onClick={()=>void act(item.id,()=>revokeSession(item.id))}>Revoke</button>}</div>)}<button className="secondary-button" onClick={()=>void act("others",()=>logoutAll(false))}>Revoke all other sessions</button></div>
    <div className="settings-section"><h3>Password</h3><form onSubmit={(event)=>{event.preventDefault();void act("password",async()=>{const next=await changePassword(currentPassword,newPassword);onSession(next);setCurrentPassword("");setNewPassword("");});}}><label>Current password<input type="password" autoComplete="current-password" minLength={12} required value={currentPassword} onChange={(event)=>setCurrentPassword(event.target.value)}/></label><label>New password<input type="password" autoComplete="new-password" minLength={12} required value={newPassword} onChange={(event)=>setNewPassword(event.target.value)}/></label><button className="secondary-button" disabled={busy==="password"}>Change password</button></form></div>
    <div className="settings-row"><div><strong>Server conversation database</strong><span>{conversations.length} summary(s) loaded</span></div><button className="secondary-button" onClick={onExportAll}><Download size={15}/>Export</button></div><div className="settings-row danger-row"><div><strong>Delete saved conversations</strong><span>Upstream provider logs are outside FATE's control.</span></div><button className="secondary-button" onClick={onClear}><Trash2 size={15}/>Delete all</button></div>
    <div className="settings-section danger-row"><h3>Account actions</h3><button className="secondary-button" onClick={()=>void logout().then(onSignedOut)}>Log out this session</button><button className="secondary-button" onClick={()=>void logoutAll(true).then(onSignedOut)}>Log out every session</button><button className="secondary-button" onClick={()=>{const password=window.prompt('Enter your password to delete the account. This also deletes solely-owned workspaces.');if(password&&window.confirm('Permanently delete this account?'))void act("delete-account",async()=>{await deleteAccount(password);onSignedOut();});}}>Delete account</button></div>
    <div className="vault-note"><ShieldCheck size={18}/><div><strong>Workspace-isolated credentials</strong><span>Provider keys remain encrypted server-side and never appear in sessions, audit metadata, conversation exports, or this UI.</span></div></div></section></div>;
}

function ConversationState({ state, message, onRetry, onNew }: { state: "loading" | "ready" | "offline" | "error"; message: string; onRetry: () => void; onNew: () => void }) {
  return <div className="conversation-state"><div>{state === "loading" ? <Activity className="spin" size={23} /> : state === "offline" ? <Zap size={23} /> : state === "error" ? <X size={23} /> : <MessageSquareText size={23} />}</div><h2>{state === "loading" ? "Loading conversations" : state === "offline" ? "Conversation server offline" : state === "error" ? "Database unavailable" : "No saved conversations"}</h2><p>{message}</p><div>{state !== "loading" && <button className="secondary-button" onClick={onRetry}>Retry</button>}{state === "ready" && <button className="primary-button" onClick={onNew}>Start a conversation</button>}</div></div>;
}

function WorkspaceApp({session,onSession,onSignedOut}:{session:SessionState;onSession:(state:SessionState)=>void;onSignedOut:()=>void}) {
  const [active, setActive] = useState<WorkspaceView>("Chat");
  const [mobileOpen, setMobileOpen] = useState(false);
  const [providers, setProviders] = useState<RuntimeProvider[]>([]);
  const [usage, setUsage] = useState<Usage | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [searchResults, setSearchResults] = useState<Conversation[]>([]);
  const [searchLoading, setSearchLoading] = useState(false);
  const [comparePrompt, setComparePrompt] = useState("");
  const [preferredAccountId, setPreferredAccountId] = useState("");
  const [escalateToGemini, setEscalateToGemini] = useState(false);
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [selectedId, setSelectedId] = useState(()=>localStorage.getItem(SELECTED_CONVERSATION_KEY)||"");
  const [persistenceState, setPersistenceState] = useState<"loading" | "ready" | "offline" | "error">("loading");
  const [persistenceMessage, setPersistenceMessage] = useState("Loading durable conversation history…");
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [conversationLoading, setConversationLoading] = useState(false);
  const [migrationPreview, setMigrationPreview] = useState(() => { try {if(localStorage.getItem(MIGRATION_SKIPPED_KEY)==="true")return{conversations:0,messages:0};const items=normalizeLegacyConversations(JSON.parse(localStorage.getItem(STORAGE_KEY) || "[]"));return{conversations:items.length,messages:items.reduce((total,item)=>total+item.messages.length,0)};} catch { return {conversations:0,messages:0}; } });
  const selected = conversations.find((item) => item.id === selectedId);
  const searchRef = useRef<HTMLInputElement>(null);
  const persistenceTimers = useRef(new Map<string, number>());
  const persistenceChains = useRef(new Map<string, Promise<void>>());

  function reportPersistenceError(error: unknown) { const failure = persistenceFailure(error); setPersistenceState(failure.state); setPersistenceMessage(failure.message); }
  function summary(item: Omit<Conversation, "messages"> & { messageCount?: number }): Conversation { return { ...item, messages: [], loaded: false }; }
  function refreshProviders(geminiFlag = escalateToGemini) {
    apiFetch(`/api/providers${geminiFlag ? "?escalateToGemini=true" : ""}`)
      .then((response) => response.json())
      .then((body: { providers?: RuntimeProvider[] }) =>
        setProviders((body.providers ?? []).filter((provider) => provider.free !== false && (geminiFlag || provider.provider !== "gemini"))),
      )
      .catch(() => setProviders([]));
  }
  useEffect(() => {
    refreshProviders(escalateToGemini);
    if (!escalateToGemini && preferredAccountId.startsWith("discover:gemini:")) {
      changePreferredRoute("");
    }
  }, [escalateToGemini]);
  function refreshUsage() { apiFetch("/api/usage").then((response) => response.json()).then((body: Usage) => setUsage(body)).catch(() => setUsage(null)); }
  function changePreferredRoute(value:string){setPreferredAccountId(value);void apiFetch("/api/settings",{method:"PUT",headers:{"content-type":"application/json"},body:JSON.stringify({preferredChatAccountId:value||null,preferredCodingAccountId:null})});}

  async function loadChat(id: string, seed?: Conversation[]) {
    setSelectedId(id); setActive("Chat");
    const known = (seed ?? conversations).find((item) => item.id === id);
    if (known?.loaded) return;
    setConversationLoading(true);
    try {
      const loaded = await loadConversation(id);
      const conversation = { ...loaded, loaded: true };
      setConversations((current) => current.some((item) => item.id === id) ? current.map((item) => item.id === id ? conversation : item) : [conversation, ...current]);
      setPersistenceState("ready"); setPersistenceMessage("");
    } catch (error) { reportPersistenceError(error); }
    finally { setConversationLoading(false); }
  }

  async function loadConversationPage(reset = false) {
    if (reset) { setPersistenceState("loading"); setPersistenceMessage("Loading durable conversation history…"); }
    else setLoadingMore(true);
    try {
      const page = await listConversations(reset ? undefined : nextCursor ?? undefined);
      const incoming = page.items.map(summary);
      setConversations((current) => reset ? incoming : [...current, ...incoming.filter((item) => !current.some((existing) => existing.id === item.id))]);
      setNextCursor(page.nextCursor); setPersistenceState("ready"); setPersistenceMessage("");
      if (reset) {const remembered=localStorage.getItem(SELECTED_CONVERSATION_KEY),target=incoming.find((item)=>item.id===remembered)??incoming[0];if(target)await loadChat(target.id,incoming);else setSelectedId(""); }
    } catch (error) { reportPersistenceError(error); }
    finally { setLoadingMore(false); }
  }

  useEffect(() => { void loadConversationPage(true); apiFetch("/api/settings").then((response)=>response.json()).then((body:{settings?:{preferredChatAccountId?:string|null}})=>setPreferredAccountId(body.settings?.preferredChatAccountId||"")).catch(()=>undefined); }, []);
  useEffect(()=>{if(selectedId)localStorage.setItem(SELECTED_CONVERSATION_KEY,selectedId);else localStorage.removeItem(SELECTED_CONVERSATION_KEY);},[selectedId]);
  useEffect(refreshUsage, [active]);
  useEffect(() => { const listener = (event: globalThis.KeyboardEvent) => { if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k") { event.preventDefault(); void createChat(); } if ((event.ctrlKey || event.metaKey) && event.key === "/") { event.preventDefault(); setSearchOpen(true); setTimeout(() => searchRef.current?.focus()); } if (event.key === "Escape") { setSettingsOpen(false); setSearchOpen(false); } }; window.addEventListener("keydown", listener); return () => window.removeEventListener("keydown", listener); });
  useEffect(() => {
    if (!searchOpen) return;
    if (!searchQuery.trim()) { setSearchResults([]); setSearchLoading(false); return; }
    setSearchLoading(true);
    const timer = window.setTimeout(() => { searchConversations(searchQuery.trim()).then((page) => setSearchResults(page.items.map(summary))).catch(reportPersistenceError).finally(() => setSearchLoading(false)); }, 250);
    return () => window.clearTimeout(timer);
  }, [searchOpen, searchQuery]);

  async function createChat() {
    try { const fresh = { ...await createStoredConversation(), loaded: true }; setConversations((current) => [fresh, ...current]); setSelectedId(fresh.id); setActive("Chat"); setMobileOpen(false); setPersistenceState("ready"); }
    catch (error) { reportPersistenceError(error); }
  }
  function queuePersistence(conversation: Conversation) {
    const currentTimer = persistenceTimers.current.get(conversation.id); if (currentTimer) window.clearTimeout(currentTimer);
    const terminal = conversation.messages.at(-1)?.role === "assistant" && conversation.messages.at(-1)?.streamState !== "streaming";
    const timer = window.setTimeout(() => {
      persistenceTimers.current.delete(conversation.id);
      const previous = persistenceChains.current.get(conversation.id) ?? Promise.resolve();
      const next = previous.catch(() => undefined).then(async () => { await saveConversation(conversation); setPersistenceState("ready"); setPersistenceMessage(""); }).catch(reportPersistenceError).finally(() => { if (persistenceChains.current.get(conversation.id) === next) persistenceChains.current.delete(conversation.id); });
      persistenceChains.current.set(conversation.id, next);
    }, terminal ? 0 : 600);
    persistenceTimers.current.set(conversation.id, timer);
  }
  function updateMessages(messages: ChatMessage[]) {
    if (!selected) return;
    const updated: Conversation = { ...selected, title: conversationTitle(selected.title, messages), updatedAt: new Date().toISOString(), messages, messageCount: messages.length, loaded: true };
    setConversations((current) => current.map((item) => item.id === updated.id ? updated : item).sort((left, right) => right.updatedAt.localeCompare(left.updatedAt)));
    queuePersistence(updated);
  }
  async function deleteChat(id: string) {
    if (conversations.find((item) => item.id === id)?.messages.at(-1)?.streamState === "streaming") { window.alert("Stop generation before deleting this conversation."); return; }
    try {
      const timer = persistenceTimers.current.get(id); if (timer) window.clearTimeout(timer); persistenceTimers.current.delete(id);
      await persistenceChains.current.get(id)?.catch(() => undefined); await deleteStoredConversation(id); persistenceChains.current.delete(id);
      const remaining = conversations.filter((item) => item.id !== id); setConversations(remaining);
      if (id === selectedId) { if (remaining[0]) await loadChat(remaining[0].id, remaining); else setSelectedId(""); }
    } catch (error) { reportPersistenceError(error); }
  }
  async function renameChat(id: string) {
    const current = conversations.find((item) => item.id === id);
    if (current?.messages.at(-1)?.streamState === "streaming") { window.alert("Stop or finish generation before renaming this conversation."); return; }
    const title = window.prompt("Rename conversation", current?.title ?? "");
    if (!title?.trim()) return;
    try { const timer = persistenceTimers.current.get(id); if (timer) window.clearTimeout(timer); persistenceTimers.current.delete(id); await persistenceChains.current.get(id)?.catch(() => undefined); if (current?.loaded) await saveConversation(current); const renamed = await renameStoredConversation(id, title.trim()); setConversations((items) => items.map((item) => item.id === id ? { ...item, title: renamed.title, updatedAt: renamed.updatedAt } : item)); }
    catch (error) { reportPersistenceError(error); }
  }
  function downloadJson(data:unknown,filename:string){const blob=new Blob([JSON.stringify(data,null,2)],{type:"application/json"}),url=URL.createObjectURL(blob),anchor=document.createElement("a");anchor.href=url;anchor.download=filename;anchor.click();URL.revokeObjectURL(url);}
  async function archiveChat(id:string,archived:boolean){const before=conversations;setConversations((items)=>items.map((item)=>item.id===id?{...item,archived}:item));try{const updated=await archiveConversation(id,archived);setConversations((items)=>items.map((item)=>item.id===id?{...item,...updated,loaded:item.loaded,messages:item.messages}:item));}catch(error){setConversations(before);reportPersistenceError(error);}}
  async function exportChat(id:string){try{downloadJson(await exportConversation(id),`fate-conversation-${id}.json`);}catch(error){reportPersistenceError(error);}}
  async function exportAll(){try{downloadJson(await exportWorkspace(),`fate-workspace-${new Date().toISOString().slice(0,10)}.json`);}catch(error){reportPersistenceError(error);}}
  async function clearChats() {
    if (conversations.some((item) => item.messages.at(-1)?.streamState === "streaming")) { window.alert("Stop active generation before deleting conversation history."); return; }
    if (!window.confirm("Delete every saved conversation from FATE's local database? This cannot be undone. Logs retained by upstream AI providers are outside FATE's control and are not deleted.")) return;
    try { for (const timer of persistenceTimers.current.values()) window.clearTimeout(timer); persistenceTimers.current.clear(); await Promise.allSettled(persistenceChains.current.values()); persistenceChains.current.clear(); await deleteAllConversations(); setConversations([]); setSelectedId(""); setSettingsOpen(false); }
    catch (error) { reportPersistenceError(error); }
  }
  async function migrateBrowserHistory() {
    let legacy: ReturnType<typeof normalizeLegacyConversations> = [];
    try { legacy = normalizeLegacyConversations(JSON.parse(localStorage.getItem(STORAGE_KEY) || "[]")); } catch { /* invalid legacy data remains untouched */ }
    const messageCount=legacy.reduce((total,item)=>total+item.messages.length,0);if (!legacy.length || !window.confirm(`Import ${legacy.length} browser conversation(s) containing ${messageCount} message(s) into the server database? Existing server conversations will be preserved.`)) return;
    let importId=localStorage.getItem(MIGRATION_ID_KEY);if(!importId){importId=uid();localStorage.setItem(MIGRATION_ID_KEY,importId);}try { await importLegacyConversations(importId,legacy); localStorage.removeItem(STORAGE_KEY);localStorage.removeItem(MIGRATION_ID_KEY);localStorage.setItem(MIGRATION_SKIPPED_KEY,"true"); setMigrationPreview({conversations:0,messages:0}); await loadConversationPage(true); }
    catch (error) { reportPersistenceError(error); }
  }
  function dismissMigration() {localStorage.setItem(MIGRATION_SKIPPED_KEY,"true");setMigrationPreview({conversations:0,messages:0}); }
  function selectChat(id: string) { void loadChat(id); setMobileOpen(false); }
  function startCompare(prompt: string) { setComparePrompt(prompt); setActive("Compare models"); }
  async function useComparison(text: string) {
    try {
      const fresh = { ...await createStoredConversation("Comparison result"), loaded: true };
      const now = new Date().toISOString(); const completed: Conversation = { ...fresh, messages: [{ id: uid(), role: "assistant", text, createdAt: now, streamState: "complete" }], messageCount: 1 };
      await saveConversation(completed); setConversations((current) => [completed, ...current]); setSelectedId(completed.id); setActive("Chat");
    } catch (error) { reportPersistenceError(error); }
  }
  const searchItems = searchQuery.trim() ? searchResults : conversations;

  return <div className="app-shell"><Sidebar active={active} onChange={setActive} mobileOpen={mobileOpen} onClose={() => setMobileOpen(false)} providers={providers} conversations={conversations} selectedId={selectedId} onSelect={selectChat} onNew={() => void createChat()} onDelete={(id) => void deleteChat(id)} onRename={(id) => void renameChat(id)} onArchive={(id,archived)=>void archiveChat(id,archived)} onExport={(id)=>void exportChat(id)} onLoadMore={() => void loadConversationPage(false)} hasMore={Boolean(nextCursor)} loadingMore={loadingMore} /><section className="workspace"><Topbar title={active} providers={providers} preferredAccountId={preferredAccountId} escalateToGemini={escalateToGemini} onRouteChange={changePreferredRoute} onMenu={() => setMobileOpen(true)} onSearch={() => setSearchOpen(true)} onSettings={() => setSettingsOpen(true)} />{(persistenceState !== "ready" || migrationPreview.conversations > 0) && <div className={`persistence-banner ${persistenceState}`}><div><ShieldCheck size={16} /><span>{migrationPreview.conversations > 0 ? `${migrationPreview.conversations} browser conversation(s), ${migrationPreview.messages} message(s), are available to import.` : persistenceMessage}</span></div><div>{migrationPreview.conversations > 0 && <><button onClick={() => void migrateBrowserHistory()}>Review & import</button><button onClick={dismissMigration}>Skip permanently</button></>}{persistenceState !== "ready" && persistenceState !== "loading" && <button onClick={() => void loadConversationPage(true)}>Retry</button>}</div></div>}<div className="workspace-content">{active === "Chat" && (conversationLoading ? <ConversationState state="loading" message="Loading messages and route metadata…" onRetry={() => selectedId && void loadChat(selectedId)} onNew={() => void createChat()} /> : selected ? <ChatView conversation={selected} providers={providers} preferredAccountId={preferredAccountId} escalateToGemini={escalateToGemini} onToggleGeminiEscalation={() => setEscalateToGemini((value) => !value)} onRouteChange={changePreferredRoute} onUpdate={updateMessages} onCompare={startCompare} /> : <ConversationState state={persistenceState} message={persistenceState === "ready" ? "Create a conversation to start durable server-side history." : persistenceMessage} onRetry={() => void loadConversationPage(true)} onNew={() => void createChat()} />)}{active === "Provider vault" && <ProviderVault providers={providers} onRefresh={refreshProviders} />}{active === "Limits & keys" && <LimitsAndKeysView />}{active === "Compare models" && <CompareModels providers={providers} initialPrompt={comparePrompt} escalateToGemini={escalateToGemini} onUse={useComparison} />}{active === "Usage & cost" && <UsageView usage={usage} onRefresh={refreshUsage} />}{active === "Coding agent" && <CodingAgent providers={providers} />}</div></section>
    {settingsOpen && <SettingsModal onClose={() => setSettingsOpen(false)} conversations={conversations} onClear={() => void clearChats()} onExportAll={()=>void exportAll()} session={session} onSession={onSession} onSignedOut={onSignedOut}/>}
    {searchOpen && <div className="modal-backdrop search-backdrop" onMouseDown={() => setSearchOpen(false)}><section className="search-modal" onMouseDown={(event) => event.stopPropagation()}><div><Search size={17} /><input ref={searchRef} value={searchQuery} placeholder="Search titles and message content…" onChange={(event) => setSearchQuery(event.target.value)} /><kbd>Esc</kbd></div>{searchLoading && <div className="search-status"><Activity className="spin" size={14} /> Searching server history…</div>}{!searchLoading && searchItems.map((item) => <button key={item.id} onClick={() => { if (!conversations.some((existing) => existing.id === item.id)) setConversations((current) => [item, ...current]); selectChat(item.id); setSearchOpen(false); }}><MessageSquareText size={15} /><span>{item.title}</span></button>)}{!searchLoading && !searchItems.length && <div className="search-status">No conversations found.</div>}</section></div>}
  </div>;
}

function AuthScreen({onAuthenticated,expired=false}:{onAuthenticated:(session:SessionState)=>void;expired?:boolean}){
  const [mode,setMode]=useState<"login"|"register">("login");
  const [email,setEmail]=useState("");const [password,setPassword]=useState("");const [displayName,setDisplayName]=useState("");const [busy,setBusy]=useState(false);const [error,setError]=useState("");
  async function submit(event:FormEvent){event.preventDefault();if(busy)return;setBusy(true);setError("");try{const session=await authenticate(mode,{email,password,...(mode==="register"?{displayName}:{})});onAuthenticated(session);setPassword("");}catch(reason){setError(reason instanceof Error?reason.message:"Authentication failed");}finally{setBusy(false);}}
  return <main className="auth-page"><section className="auth-card" aria-labelledby="auth-title">{expired&&<p className="inline-error" role="status">Your session expired or was revoked. Sign in again to continue.</p>}<div className="brand" style={{display:"flex",alignItems:"center",gap:"12px"}}><span className="brand-mark"><Sparkles size={18}/></span><div style={{display:"flex",flexDirection:"column",gap:"2px"}}><strong>FATE AI</strong><span>Secure workspace</span></div></div><h1 id="auth-title">{mode==="login"?"Sign in":"Create your account"}</h1><p>Your opaque session is stored only in a Secure, HTTP-only cookie and is never available to browser scripts.</p><form onSubmit={submit}>{mode==="register"&&<label>Display name<input autoComplete="name" required maxLength={80} value={displayName} onChange={(event)=>setDisplayName(event.target.value)}/></label>}<label>Email<input type="email" autoComplete="email" required maxLength={254} value={email} onChange={(event)=>setEmail(event.target.value)}/></label><label>Password<input type="password" autoComplete={mode==="login"?"current-password":"new-password"} required minLength={12} maxLength={128} value={password} onChange={(event)=>setPassword(event.target.value)}/></label>{error&&<p className="inline-error" role="alert">{error}</p>}<button className="primary-button" disabled={busy}>{busy?<Activity className="spin" size={16}/>:<ShieldCheck size={16}/>}{busy?"Connecting…":mode==="login"?"Sign in":"Register"}</button></form><button className="auth-switch" onClick={()=>{setMode(mode==="login"?"register":"login");setError("");}}>{mode==="login"?"Need an account? Register":"Already registered? Sign in"}</button></section></main>;
}

function LocalWorkspaceClaim({onClaimed}:{onClaimed:(workspace:AuthWorkspace)=>void}){const [claim,setClaim]=useState<{workspaceId:string;name:string;conversations:number;messages:number}|null>(null),[busy,setBusy]=useState(false),[dismissed,setDismissed]=useState(false);useEffect(()=>{apiFetch("/api/workspaces/local-claim").then((response)=>response.json()).then((body:{claim?:typeof claim})=>setClaim(body.claim??null)).catch(()=>undefined);},[]);if(!claim||dismissed)return null;async function accept(){if(!claim||!window.confirm(`Claim “${claim.name}” with ${claim.conversations} conversation(s) and ${claim.messages} message(s)? No data will be deleted.`))return;setBusy(true);try{const response=await apiFetch("/api/workspaces/local-claim",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({workspaceId:claim.workspaceId,confirmation:"CLAIM LOCAL WORKSPACE"})}),body=await response.json() as {workspace?:AuthWorkspace;error?:string};if(!response.ok||!body.workspace)throw new Error(body.error||"Claim failed");const workspace=await switchWorkspace(body.workspace.id);onClaimed(workspace);setClaim(null);}catch(reason){window.alert(reason instanceof Error?reason.message:"Claim failed; existing data was left unchanged.");}finally{setBusy(false);}}return <div className="claim-banner" role="status"><div><strong>Existing local workspace found</strong><span>{claim.conversations} conversation(s) · {claim.messages} message(s). It has not been attached to any account.</span></div><button className="primary-button" disabled={busy} onClick={()=>void accept()}>{busy?"Claiming…":"Review & claim"}</button><button className="secondary-button" onClick={()=>setDismissed(true)}>Not now</button></div>;}

export default function App(){const [session,setSession]=useState<SessionState|null>(null),[loading,setLoading]=useState(true),[expired,setExpired]=useState(false),[workspaces,setWorkspaces]=useState<AuthWorkspace[]>([]);useEffect(()=>{currentSession().then((value)=>{setSession(value);if(value)void listWorkspaces().then((page)=>setWorkspaces(page.workspaces));}).finally(()=>setLoading(false));const listener=()=>{setSession(null);setExpired(true);};window.addEventListener("fate-session-expired",listener);return()=>window.removeEventListener("fate-session-expired",listener);},[]);if(loading)return <main className="auth-page"><Activity className="spin" aria-label="Validating session"/><span className="sr-only">Validating secure session</span></main>;if(!session)return <AuthScreen expired={expired} onAuthenticated={(value)=>{setSession(value);setExpired(false);void listWorkspaces().then((page)=>setWorkspaces(page.workspaces));}}/>;return <div className="authenticated-shell"><header className="session-toolbar" aria-label="Account and workspace switcher"><div className="session-identity"><ShieldCheck size={14}/><span>{session.user.displayName}</span><small>{session.workspace.role}</small></div><div className="session-controls"><label><Building2 size={14}/><span className="sr-only">Active workspace</span><select value={session.workspace.id} onChange={(event)=>void switchWorkspace(event.target.value).then((workspace)=>setSession({...session,workspace}))}>{workspaces.map((workspace)=><option value={workspace.id} key={workspace.id}>{workspace.name} · {workspace.role}</option>)}</select></label><button className="session-button" onClick={()=>void logout().then(()=>setSession(null))} aria-label={`Sign out ${session.user.displayName}`}>Sign out</button></div></header><LocalWorkspaceClaim onClaimed={(workspace)=>{setSession({...session,workspace});void listWorkspaces().then((page)=>setWorkspaces(page.workspaces));}}/><WorkspaceApp key={session.workspace.id} session={session} onSession={(value)=>{setSession(value);void listWorkspaces().then((page)=>setWorkspaces(page.workspaces));}} onSignedOut={()=>setSession(null)}/></div>;}
