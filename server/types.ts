export type ProviderName =
  | "openai"
  | "openrouter"
  | "groq"
  | "gemini"
  | "anthropic"
  | "cerebras"
  | "mistral"
  | "cloudflare"
  | "nvidia"
  | "sambanova"
  | "ollama"
  | "openai-compatible";
export type ChatStreamEventName="generation_started"|"route_selected"|"token_delta"|"reasoning_status"|"usage"|"route_failed"|"generation_completed"|"generation_cancelled"|"generation_error";

export interface RateLimitHeadersSnapshot {
  limitRequests?: number;
  remainingRequests?: number;
  resetRequestsAt?: string;
  limitTokens?: number;
  remainingTokens?: number;
  resetTokensAt?: string;
  retryAfterMs?: number;
  rawRetryAfter?: string;
  capturedAt: string;
}

export interface ProviderAccount {
  id: string;
  keyId?: string;
  label?: string;
  source?: "env" | "vault" | "local";
  provider: ProviderName;
  apiKey: string;
  model: string;
  priority: number;
  enabled: boolean;
  baseUrl?: string;
  rpmLimit?: number;
  rpdLimit?: number;
  tpmLimit?: number;
}

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface ChatRequest {
  messages: ChatMessage[];
  temperature?: number;
  maxTokens?: number;
  jsonMode?: boolean;
  preferredAccountId?: string;
  accountIds?: string[];
  escalateToGemini?: boolean;
}

export interface ProviderResult {
  text: string;
  provider: ProviderName;
  accountId: string;
  model: string;
  usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number };
  finishReason?: string;
  headers?: RateLimitHeadersSnapshot;
}

export interface FailedAttempt {
  accountId: string;
  keyId?: string;
  provider: ProviderName;
  retryable: boolean;
  status?: number;
  reason: string;
  errorDetail?: string;
  modelUnavailable?: boolean;
  billingRequired?: boolean;
  tokenLimitExceeded?: boolean;
  retryAfterMs?: number;
  headers?: RateLimitHeadersSnapshot;
}
