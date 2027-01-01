import type { ChatRequest, ProviderAccount, ProviderName, ProviderResult, RateLimitHeadersSnapshot } from "./types";
import { chatMaxTokens, defaultProviderBaseUrls } from "./config";
import { extractRateLimitHeaders } from "./limits-tracker";
import { parseSseStream } from "./sse";

type Generated = { text: string; usage?: ProviderResult["usage"]; finishReason?: string; headers?: RateLimitHeadersSnapshot };
function tokenCount(value: unknown) { return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined; }
function finishReason(value: unknown) { return typeof value === "string" && value.length <= 100 ? value : undefined; }

function isOpenAiCompatible(provider: ProviderName): boolean {
  return provider === "openai"
    || provider === "openrouter"
    || provider === "groq"
    || provider === "cerebras"
    || provider === "mistral"
    || provider === "cloudflare"
    || provider === "nvidia"
    || provider === "sambanova"
    || provider === "ollama"
    || provider === "openai-compatible";
}

function openAiChatUrl(account: ProviderAccount): string {
  const base = (account.baseUrl || defaultProviderBaseUrls[account.provider] || "https://api.openai.com").replace(/\/+$/, "");
  return base.endsWith("/v1") ? `${base}/chat/completions` : `${base}/v1/chat/completions`;
}

function openAiHeaders(account: ProviderAccount): Record<string, string> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (account.provider !== "ollama" || (account.apiKey && account.apiKey !== "ollama-local")) {
    headers.authorization = "Bearer " + account.apiKey;
  }
  if (account.provider === "openrouter") {
    headers["HTTP-Referer"] = "https://github.com/manav193/FATE-AI";
    headers["X-Title"] = "FATE AI";
  }
  return headers;
}

class ProviderHttpError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly retryable: boolean,
    readonly headers?: RateLimitHeadersSnapshot,
    readonly retryAfterMs?: number,
    readonly modelUnavailable = false,
    readonly errorDetail?: string,
    readonly billingRequired = false,
    readonly tokenLimitExceeded = false,
  ) {
    super(message);
  }
}

export function sanitizeErrorDetail(raw: string): string {
  const cleaned = raw
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [redacted]")
    .replace(/(?:x-goog-api-key|x-api-key|api[_-]?key|token|secret|authorization)\s*[:=]\s*["']?[A-Za-z0-9._~+/=-]{6,}["']?/gi, "[redacted]")
    .replace(/\b(?:sk-[A-Za-z0-9_-]{6,}|AIza[A-Za-z0-9_-]{6,}|gsk_[A-Za-z0-9_-]{6,}|nvapi-[A-Za-z0-9_-]{6,})/g, "[redacted]")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.slice(0, 200);
}

function extractUpstreamErrorMessage(body: unknown): string {
  if (!body || typeof body !== "object") return "";
  const record = body as Record<string, unknown>;
  const err = record.error;
  if (typeof err === "string") return sanitizeErrorDetail(err);
  if (err && typeof err === "object" && typeof (err as Record<string, unknown>).message === "string") {
    return sanitizeErrorDetail((err as Record<string, unknown>).message as string);
  }
  if (Array.isArray(record.errors) && record.errors.length > 0) {
    const first = record.errors[0];
    if (first && typeof first === "object") {
      const cf = first as { message?: unknown; code?: unknown };
      if (typeof cf.message === "string" && cf.message.trim()) {
        return sanitizeErrorDetail(cf.code !== undefined ? `[${String(cf.code)}] ${cf.message}` : cf.message);
      }
    }
  }
  if (typeof record.message === "string") return sanitizeErrorDetail(record.message);
  if (typeof record.detail === "string") return sanitizeErrorDetail(record.detail);
  return "";
}

function isModelUnavailableError(status: number, body: unknown): boolean {
  if (status === 404 || status === 410) return true;
  if (status !== 400 && status !== 422) return false;
  const text = extractUpstreamErrorMessage(body).toLowerCase();
  return /(?:model(?:_not_found|\s+not\s+found|\s+is\s+not\s+found|\s+does\s+not\s+exist|\s+has\s+been\s+(?:deprecated|decommissioned|removed|retired))|does not exist or you do not have access|not_found_error|decommissioned|unknown model|invalid model)/.test(text);
}

function isBillingOrNonFreeError(status: number, body: unknown, headers?: RateLimitHeadersSnapshot): boolean {
  if (status === 402) return true;
  if (status === 429 && (headers?.limitRequests === 0 || headers?.limitTokens === 0)) return true;
  if (status !== 400 && status !== 403 && status !== 429) return false;
  const text = extractUpstreamErrorMessage(body).toLowerCase();
  return /(?:insufficient.*(?:credit|balance|quota|funds)|billing|payment required|paid (?:plan|tier|only|model)|requires? (?:upgrade|credits|billing|paid)|free tier (?:not available|exhausted|disabled|exceeded)|limit:\s*0|quota.*(?:limit.*0|billing))/.test(text);
}

function isTokenLimitError(status: number, body: unknown): boolean {
  if (status === 413) return true;
  if (status !== 400 && status !== 422) return false;
  const text = extractUpstreamErrorMessage(body).toLowerCase();
  return /(?:context_length_exceeded|maximum context length|too many tokens|request too large|token limit|tokens per minute|\btpm\b|prompt is too long|exceeds? (?:the )?(?:model(?:'s)?|maximum) context|input tokens? exceed|max_tokens.*(?:exceed|too large|must be))/.test(text);
}

async function jsonResponse(response: Response): Promise<unknown> {
  const text = await response.text();
  try {
    return JSON.parse(text);
  } catch {
    return { error: { message: text.slice(0, 300) || "Provider returned a non-JSON response" } };
  }
}

function assertOk(response: Response, body: unknown, capturedHeaders?: RateLimitHeadersSnapshot): void {
  if (response.ok) return;
  const errorDetail = extractUpstreamErrorMessage(body) || undefined;
  const billingRequired = isBillingOrNonFreeError(response.status, body, capturedHeaders);
  const tokenLimitExceeded = !billingRequired && isTokenLimitError(response.status, body);
  const modelUnavailable = !billingRequired && !tokenLimitExceeded && isModelUnavailableError(response.status, body);
  const message = billingRequired ? "Provider model requires paid billing or credits"
    : tokenLimitExceeded ? "Request exceeded provider token or context limit"
      : response.status === 401 || response.status === 403 ? "Provider credentials were rejected"
        : response.status === 429 ? "Provider rate limit reached"
          : modelUnavailable ? "Provider model is unavailable or deprecated"
            : response.status >= 500 ? "Provider service is unavailable"
              : `Provider request failed (HTTP ${response.status})`;
  throw new ProviderHttpError(
    message,
    response.status,
    billingRequired || tokenLimitExceeded || modelUnavailable || response.status === 408 || response.status === 409 || response.status === 429 || response.status >= 500,
    capturedHeaders,
    capturedHeaders?.retryAfterMs,
    modelUnavailable,
    errorDetail,
    billingRequired,
    tokenLimitExceeded,
  );
}

function resolvedMaxTokens(account: ProviderAccount, request: ChatRequest): number {
  const explicit = typeof request.maxTokens === "number" && Number.isFinite(request.maxTokens) && request.maxTokens > 0
    ? Math.min(16_384, Math.max(64, Math.round(request.maxTokens)))
    : undefined;
  if (account.provider === "cloudflare") {
    return Math.min(4_096, explicit ?? Math.min(chatMaxTokens(), 2_048));
  }
  return explicit ?? chatMaxTokens();
}

function extractOpenAiContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string") {
          return (part as { text: string }).text;
        }
        return "";
      })
      .join("");
  }
  return "";
}

async function openAi(account: ProviderAccount, request: ChatRequest, signal: AbortSignal): Promise<Generated> {
  const maxTokens = resolvedMaxTokens(account, request);
  const useJsonFormat = Boolean(request.jsonMode && account.provider === "ollama");
  const response = await fetch(openAiChatUrl(account), {
    method: "POST",
    signal,
    headers: openAiHeaders(account),
    body: JSON.stringify({
      model: account.model,
      messages: request.messages,
      temperature: request.temperature ?? 0.7,
      max_tokens: maxTokens,
      ...(useJsonFormat ? { response_format: { type: "json_object" } } : {}),
    }),
  });
  const capturedHeaders = extractRateLimitHeaders(response.headers);
  const body = await jsonResponse(response);
  assertOk(response, body, capturedHeaders);
  const text = extractOpenAiContent((body as { choices?: Array<{ message?: { content?: unknown } }> }).choices?.[0]?.message?.content);
  if (!text) throw new Error("OpenAI response contained no text");
  const usage = (body as { usage?: { prompt_tokens?: unknown; completion_tokens?: unknown; total_tokens?: unknown } }).usage;
  const finished=finishReason((body as {choices?:Array<{finish_reason?:unknown}>}).choices?.[0]?.finish_reason);
  return { text, ...(usage ? { usage: { inputTokens: tokenCount(usage.prompt_tokens), outputTokens: tokenCount(usage.completion_tokens), totalTokens: tokenCount(usage.total_tokens) } } : {}),...(finished?{finishReason:finished}:{}), ...(capturedHeaders ? { headers: capturedHeaders } : {}) };
}

function geminiPayload(modelId: string, request: ChatRequest) {
  const normalizedModel = modelId.replace(/^models\//, "").trim();
  const system = request.messages.filter((message) => message.role === "system").map((message) => message.content).join("\n");
  const rawContents = request.messages.filter((message) => message.role !== "system").map((message) => ({
    role: message.role === "assistant" ? "model" : "user",
    parts: [{ text: message.content }],
  }));
  const supportsSystemInstruction = !/^gemma/i.test(normalizedModel);
  const contents = !supportsSystemInstruction && system && rawContents.length
    ? [{ ...rawContents[0], parts: [{ text: `${system}\n\n${rawContents[0].parts[0].text}` }] }, ...rawContents.slice(1)]
    : rawContents;
  const maxTokens = typeof request.maxTokens === "number" && Number.isFinite(request.maxTokens) && request.maxTokens > 0
    ? Math.min(16_384, Math.max(64, Math.round(request.maxTokens)))
    : chatMaxTokens();
  return {
    normalizedModel,
    body: {
      contents,
      ...(supportsSystemInstruction && system ? { systemInstruction: { parts: [{ text: system }] } } : {}),
      generationConfig: {
        temperature: request.temperature ?? 0.7,
        maxOutputTokens: maxTokens,
        ...(request.jsonMode && supportsSystemInstruction ? { responseMimeType: "application/json" } : {}),
      },
    },
  };
}

async function gemini(account: ProviderAccount, request: ChatRequest, signal: AbortSignal): Promise<Generated> {
  const { normalizedModel, body: payload } = geminiPayload(account.model, request);
  const baseUrl = (account.baseUrl || "https://generativelanguage.googleapis.com").replace(/\/+$/, "");
  const url = `${baseUrl}/v1beta/models/${encodeURIComponent(normalizedModel)}:generateContent`;
  const response = await fetch(url, {
    method: "POST",
    signal,
    headers: { "content-type": "application/json", "x-goog-api-key": account.apiKey },
    body: JSON.stringify(payload),
  });
  const capturedHeaders = extractRateLimitHeaders(response.headers);
  const body = await jsonResponse(response);
  assertOk(response, body, capturedHeaders);
  const text = (body as { candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }> }).candidates?.[0]?.content?.parts?.map((part) => part.text || "").join("");
  if (!text) throw new Error("Gemini response contained no text");
  const usage = (body as { usageMetadata?: { promptTokenCount?: unknown; candidatesTokenCount?: unknown; totalTokenCount?: unknown } }).usageMetadata;
  const finished=finishReason((body as {candidates?:Array<{finishReason?:unknown}>}).candidates?.[0]?.finishReason);
  return { text, ...(usage ? { usage: { inputTokens: tokenCount(usage.promptTokenCount), outputTokens: tokenCount(usage.candidatesTokenCount), totalTokens: tokenCount(usage.totalTokenCount) } } : {}),...(finished?{finishReason:finished}:{}), ...(capturedHeaders ? { headers: capturedHeaders } : {}) };
}

async function anthropic(account: ProviderAccount, request: ChatRequest, signal: AbortSignal): Promise<Generated> {
  const system = request.messages.filter((message) => message.role === "system").map((message) => message.content).join("\n");
  const messages = request.messages.filter((message) => message.role !== "system");
  const response = await fetch((account.baseUrl || "https://api.anthropic.com") + "/v1/messages", {
    method: "POST",
    signal,
    headers: {
      "content-type": "application/json",
      "x-api-key": account.apiKey,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({ model: account.model, max_tokens: resolvedMaxTokens(account, request), system: system || undefined, messages, temperature: request.temperature ?? 0.7 }),
  });
  const capturedHeaders = extractRateLimitHeaders(response.headers);
  const body = await jsonResponse(response);
  assertOk(response, body, capturedHeaders);
  const text = (body as { content?: Array<{ type?: string; text?: string }> }).content?.filter((part) => part.type === "text").map((part) => part.text || "").join("");
  if (!text) throw new Error("Anthropic response contained no text");
  const usage = (body as { usage?: { input_tokens?: unknown; output_tokens?: unknown } }).usage;
  const inputTokens = tokenCount(usage?.input_tokens), outputTokens = tokenCount(usage?.output_tokens);
  const finished=finishReason((body as {stop_reason?:unknown}).stop_reason);
  return { text, ...(usage ? { usage: { inputTokens, outputTokens, ...(inputTokens !== undefined && outputTokens !== undefined ? { totalTokens: inputTokens + outputTokens } : {}) } } : {}),...(finished?{finishReason:finished}:{}), ...(capturedHeaders ? { headers: capturedHeaders } : {}) };
}

export interface ProviderStreamCallbacks {
  onReady: () => void;
  onToken: (text: string) => void;
}

function parsedChunk(data: string, provider: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(data);
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("not an object");
    return value as Record<string, unknown>;
  } catch {
    throw new Error(`${provider} returned a malformed streaming chunk`);
  }
}

function chunkError(value: Record<string, unknown>): string | null {
  if (!("error" in value)) return null;
  return "Provider reported a streaming error";
}

function openAiText(value: Record<string, unknown>, complete = false): string {
  const choices = Array.isArray(value.choices) ? value.choices : [];
  const first = choices[0];
  if (!first || typeof first !== "object") return "";
  const container = complete ? (first as { message?: unknown }).message : (first as { delta?: unknown }).delta;
  if (!container || typeof container !== "object") return "";
  return extractOpenAiContent((container as { content?: unknown }).content);
}

function geminiText(value: Record<string, unknown>): string {
  const candidates = Array.isArray(value.candidates) ? value.candidates : [];
  const content = candidates[0] && typeof candidates[0] === "object" ? (candidates[0] as { content?: unknown }).content : undefined;
  const parts = content && typeof content === "object" && Array.isArray((content as { parts?: unknown }).parts) ? (content as { parts: unknown[] }).parts : [];
  return parts.map((part) => part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string" ? (part as { text: string }).text : "").join("");
}

async function assertStreamingOk(response: Response, capturedHeaders?: RateLimitHeadersSnapshot) {
  if (response.ok) return;
  const body = await jsonResponse(response);
  assertOk(response, body, capturedHeaders);
}

const TERMINAL_OPENAI_FINISH_REASONS = new Set(["stop", "length", "end_turn", "tool_calls", "content_filter"]);

async function streamOpenAi(account: ProviderAccount, request: ChatRequest, signal: AbortSignal, callbacks: ProviderStreamCallbacks): Promise<Generated> {
  const omitStreamOptions = account.provider === "groq" || account.provider === "mistral" || account.provider === "cloudflare";
  const maxTokens = resolvedMaxTokens(account, request);
  const useJsonFormat = Boolean(request.jsonMode && account.provider === "ollama");
  const response = await fetch(openAiChatUrl(account), {
    method: "POST", signal,
    headers: openAiHeaders(account),
    body: JSON.stringify({
      model: account.model,
      messages: request.messages,
      temperature: request.temperature ?? 0.7,
      stream: true,
      max_tokens: maxTokens,
      ...(useJsonFormat ? { response_format: { type: "json_object" } } : {}),
      ...(omitStreamOptions ? {} : { stream_options: { include_usage: true } }),
    }),
  });
  const capturedHeaders = extractRateLimitHeaders(response.headers);
  await assertStreamingOk(response, capturedHeaders);
  callbacks.onReady();
  if (!response.body || !response.headers.get("content-type")?.includes("text/event-stream")) {
    const body = await jsonResponse(response) as Record<string, unknown>;
    const error = chunkError(body); if (error) throw new Error(error);
    const text = openAiText(body, true); if (!text) throw new Error(`${account.provider} response contained no text`);
    const rawUsage=body.usage as {prompt_tokens?:unknown;completion_tokens?:unknown;total_tokens?:unknown}|undefined;
    const finished=finishReason((body as {choices?:Array<{finish_reason?:unknown}>}).choices?.[0]?.finish_reason);callbacks.onToken(text); return {text,...(rawUsage?{usage:{inputTokens:tokenCount(rawUsage.prompt_tokens),outputTokens:tokenCount(rawUsage.completion_tokens),totalTokens:tokenCount(rawUsage.total_tokens)}}:{}),...(finished?{finishReason:finished}:{}),...(capturedHeaders?{headers:capturedHeaders}:{})};
  }
  let text = "";
  let completed = false;
  let usage:ProviderResult["usage"];
  let finished:string|undefined;
  for await (const frame of parseSseStream(response.body, signal)) {
    if (frame.data.trim() === "[DONE]") { completed = true; break; }
    const value = parsedChunk(frame.data, account.provider);
    const error = chunkError(value); if (error) throw new Error(error);
    const rawUsage=value.usage as {prompt_tokens?:unknown;completion_tokens?:unknown;total_tokens?:unknown}|undefined;if(rawUsage)usage={inputTokens:tokenCount(rawUsage.prompt_tokens),outputTokens:tokenCount(rawUsage.completion_tokens),totalTokens:tokenCount(rawUsage.total_tokens)};const choices=Array.isArray(value.choices)?value.choices:[];const choice=choices[0]&&typeof choices[0]==="object"?choices[0] as {finish_reason?:unknown}:undefined;finished=finishReason(choice?.finish_reason)??finished;
    const token = openAiText(value); if (token) { text += token; callbacks.onToken(token); }
  }
  if (!text) throw new Error(`${account.provider} stream ended before returning text`);
  if (!completed && !(finished && TERMINAL_OPENAI_FINISH_REASONS.has(finished.toLowerCase()))) {
    throw new Error(`${account.provider} stream disconnected before completion`);
  }
  return {text,...(usage?{usage}:{}),...(finished?{finishReason:finished}:{}),...(capturedHeaders?{headers:capturedHeaders}:{})};
}

async function streamGemini(account: ProviderAccount, request: ChatRequest, signal: AbortSignal, callbacks: ProviderStreamCallbacks): Promise<Generated> {
  const { normalizedModel, body: payload } = geminiPayload(account.model, request);
  const baseUrl = (account.baseUrl || "https://generativelanguage.googleapis.com").replace(/\/+$/, "");
  const url = `${baseUrl}/v1beta/models/${encodeURIComponent(normalizedModel)}:streamGenerateContent?alt=sse`;
  const response = await fetch(url, { method: "POST", signal, headers: { "content-type": "application/json", "x-goog-api-key": account.apiKey }, body: JSON.stringify(payload) });
  const capturedHeaders = extractRateLimitHeaders(response.headers);
  await assertStreamingOk(response, capturedHeaders);
  callbacks.onReady();
  if (!response.body || !response.headers.get("content-type")?.includes("text/event-stream")) {
    const body = await jsonResponse(response) as Record<string, unknown>;
    const error = chunkError(body); if (error) throw new Error(error);
    const text = geminiText(body); if (!text) throw new Error("Gemini response contained no text");
    const rawUsage=body.usageMetadata as {promptTokenCount?:unknown;candidatesTokenCount?:unknown;totalTokenCount?:unknown}|undefined;const candidates=Array.isArray(body.candidates)?body.candidates:[];const finished=finishReason(candidates[0]&&typeof candidates[0]==="object"?(candidates[0] as {finishReason?:unknown}).finishReason:undefined);callbacks.onToken(text); return {text,...(rawUsage?{usage:{inputTokens:tokenCount(rawUsage.promptTokenCount),outputTokens:tokenCount(rawUsage.candidatesTokenCount),totalTokens:tokenCount(rawUsage.totalTokenCount)}}:{}),...(finished?{finishReason:finished}:{}),...(capturedHeaders?{headers:capturedHeaders}:{})};
  }
  let text = "";
  let usage:ProviderResult["usage"];
  let finished:string|undefined;
  for await (const frame of parseSseStream(response.body, signal)) {
    const value = parsedChunk(frame.data, "Gemini");
    const error = chunkError(value); if (error) throw new Error(error);
    const rawUsage=value.usageMetadata as {promptTokenCount?:unknown;candidatesTokenCount?:unknown;totalTokenCount?:unknown}|undefined;if(rawUsage)usage={inputTokens:tokenCount(rawUsage.promptTokenCount),outputTokens:tokenCount(rawUsage.candidatesTokenCount),totalTokens:tokenCount(rawUsage.totalTokenCount)};const candidates=Array.isArray(value.candidates)?value.candidates:[];finished=finishReason(candidates[0]&&typeof candidates[0]==="object"?(candidates[0] as {finishReason?:unknown}).finishReason:undefined)??finished;
    const token = geminiText(value); if (token) { text += token; callbacks.onToken(token); }
  }
  if (!text) throw new Error("Gemini stream ended before returning text");
  return {text,...(usage?{usage}:{}),...(finished?{finishReason:finished}:{}),...(capturedHeaders?{headers:capturedHeaders}:{})};
}

async function streamAnthropic(account: ProviderAccount, request: ChatRequest, signal: AbortSignal, callbacks: ProviderStreamCallbacks): Promise<Generated> {
  const system = request.messages.filter((message) => message.role === "system").map((message) => message.content).join("\n");
  const messages = request.messages.filter((message) => message.role !== "system");
  const response = await fetch((account.baseUrl || "https://api.anthropic.com") + "/v1/messages", {
    method: "POST", signal,
    headers: { "content-type": "application/json", "x-api-key": account.apiKey, "anthropic-version": "2023-06-01" },
    body: JSON.stringify({ model: account.model, max_tokens: resolvedMaxTokens(account, request), system: system || undefined, messages, temperature: request.temperature ?? 0.7, stream: true }),
  });
  const capturedHeaders = extractRateLimitHeaders(response.headers);
  await assertStreamingOk(response, capturedHeaders);
  callbacks.onReady();
  if (!response.body || !response.headers.get("content-type")?.includes("text/event-stream")) {
    const body = await jsonResponse(response) as Record<string, unknown>;
    const error = chunkError(body); if (error) throw new Error(error);
    const content = Array.isArray(body.content) ? body.content : [];
    const text = content.map((part) => part && typeof part === "object" && (part as { type?: unknown }).type === "text" && typeof (part as { text?: unknown }).text === "string" ? (part as { text: string }).text : "").join("");
    if (!text) throw new Error("Anthropic response contained no text");const rawUsage=body.usage as {input_tokens?:unknown;output_tokens?:unknown}|undefined;const inputTokens=tokenCount(rawUsage?.input_tokens),outputTokens=tokenCount(rawUsage?.output_tokens),finished=finishReason(body.stop_reason);callbacks.onToken(text); return {text,...(rawUsage?{usage:{inputTokens,outputTokens,...(inputTokens!==undefined&&outputTokens!==undefined?{totalTokens:inputTokens+outputTokens}:{})}}:{}),...(finished?{finishReason:finished}:{}),...(capturedHeaders?{headers:capturedHeaders}:{})};
  }
  let text = "";
  let completed = false;
  let inputTokens:number|undefined,outputTokens:number|undefined;
  let finished:string|undefined;
  for await (const frame of parseSseStream(response.body, signal)) {
    const value = parsedChunk(frame.data, "Anthropic");
    const error = chunkError(value); if (error) throw new Error(error);
    if (value.type === "error") throw new Error(error || "Anthropic reported a streaming error");
    if (value.type === "message_stop") completed = true;
    if(value.type==="message_start"){const message=value.message as {usage?:{input_tokens?:unknown}}|undefined;inputTokens=tokenCount(message?.usage?.input_tokens);}if(value.type==="message_delta"){const rawUsage=value.usage as {output_tokens?:unknown}|undefined;outputTokens=tokenCount(rawUsage?.output_tokens);const delta=value.delta as {stop_reason?:unknown}|undefined;finished=finishReason(delta?.stop_reason)??finished;}
    const delta = value.delta;
    const token = delta && typeof delta === "object" && (delta as { type?: unknown }).type === "text_delta" && typeof (delta as { text?: unknown }).text === "string" ? (delta as { text: string }).text : "";
    if (token) { text += token; callbacks.onToken(token); }
  }
  if (!text) throw new Error("Anthropic stream ended before returning text");
  if (!completed) throw new Error("Anthropic stream disconnected before completion");
  const usage=inputTokens!==undefined||outputTokens!==undefined?{inputTokens,outputTokens,...(inputTokens!==undefined&&outputTokens!==undefined?{totalTokens:inputTokens+outputTokens}:{})}:undefined;
  return {text,...(usage?{usage}:{}),...(finished?{finishReason:finished}:{}),...(capturedHeaders?{headers:capturedHeaders}:{})};
}

export async function executeProviderStream(account: ProviderAccount, request: ChatRequest, signal: AbortSignal, callbacks: ProviderStreamCallbacks): Promise<ProviderResult> {
  const generated = isOpenAiCompatible(account.provider)
    ? await streamOpenAi(account, request, signal, callbacks)
    : account.provider === "gemini"
      ? await streamGemini(account, request, signal, callbacks)
      : await streamAnthropic(account, request, signal, callbacks);
  return { ...generated, provider: account.provider, accountId: account.id, model: account.model };
}

export async function executeProvider(account: ProviderAccount, request: ChatRequest, signal: AbortSignal): Promise<ProviderResult> {
  const generated =
    isOpenAiCompatible(account.provider)
      ? await openAi(account, request, signal)
      : account.provider === "gemini"
        ? await gemini(account, request, signal)
        : await anthropic(account, request, signal);

  return { ...generated, provider: account.provider, accountId: account.id, model: account.model };
}

export function classifyProviderError(error: unknown): { retryable: boolean; status?: number; reason: string; errorDetail?: string; modelUnavailable?: boolean; billingRequired?: boolean; tokenLimitExceeded?: boolean; retryAfterMs?: number; headers?: RateLimitHeadersSnapshot } {
  if (error instanceof ProviderHttpError) {
    return {
      retryable: error.retryable,
      status: error.status,
      reason: error.message,
      ...(error.errorDetail ? { errorDetail: error.errorDetail } : {}),
      ...(error.modelUnavailable ? { modelUnavailable: true } : {}),
      ...(error.billingRequired ? { billingRequired: true } : {}),
      ...(error.tokenLimitExceeded ? { tokenLimitExceeded: true } : {}),
      ...(error.retryAfterMs !== undefined ? { retryAfterMs: error.retryAfterMs } : {}),
      ...(error.headers ? { headers: error.headers } : {}),
    };
  }
  if (error instanceof DOMException && error.name === "AbortError") return { retryable: true, reason: "Provider request timed out" };
  const message = error instanceof Error ? error.message : "";
  if (error instanceof TypeError || /fetch failed|ECONNREFUSED|ENOTFOUND|ECONNRESET|ETIMEDOUT|EAI_AGAIN/i.test(message)) {
    return { retryable: true, reason: "Provider connection failed (offline or unreachable)", ...(message ? { errorDetail: sanitizeErrorDetail(message) } : {}) };
  }
  const safe = /^(?:OpenAI|openai|openrouter|groq|cerebras|mistral|cloudflare|nvidia|sambanova|ollama|openai-compatible|Gemini|Anthropic|Provider) (?:response|stream|request|reported)/.test(message) ? message.slice(0, 200) : "Provider request failed";
  return { retryable: true, reason: safe, ...(message ? { errorDetail: sanitizeErrorDetail(message) } : {}) };
}
