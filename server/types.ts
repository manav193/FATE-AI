export type ProviderName = "openai" | "openrouter" | "groq" | "gemini" | "anthropic";
export type ChatStreamEventName="generation_started"|"route_selected"|"token_delta"|"reasoning_status"|"usage"|"route_failed"|"generation_completed"|"generation_cancelled"|"generation_error";

export interface ProviderAccount {
  id: string;
  provider: ProviderName;
  apiKey: string;
  model: string;
  priority: number;
  enabled: boolean;
  baseUrl?: string;
}

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface ChatRequest {
  messages: ChatMessage[];
  temperature?: number;
  preferredAccountId?: string;
}

export interface ProviderResult {
  text: string;
  provider: ProviderName;
  accountId: string;
  model: string;
  usage?: { inputTokens?: number; outputTokens?: number; totalTokens?: number };
  finishReason?: string;
}

export interface FailedAttempt {
  accountId: string;
  provider: ProviderName;
  retryable: boolean;
  status?: number;
  reason: string;
}
