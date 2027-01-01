import { parseApiJson } from "./auth-api";

export type ChatStreamEventName="generation_started"|"route_selected"|"token_delta"|"reasoning_status"|"usage"|"route_failed"|"generation_completed"|"generation_cancelled"|"generation_error";
export interface ChatStreamEvent<T = Record<string, unknown>> { event: ChatStreamEventName|string; data: T }

export function finalStreamText(partial: string, complete: string | undefined) {
  return typeof complete === "string" && complete.length ? complete : partial;
}

export async function consumeChatSse(response: Response, onEvent: (event: ChatStreamEvent) => void, signal?: AbortSignal) {
  if (!response.ok) {
    const body = await parseApiJson<{ error?: string }>(response, `Streaming request failed (${response.status})`);
    throw new Error(body.error || `Streaming request failed (${response.status})`);
  }
  if (!response.body || !response.headers.get("content-type")?.includes("text/event-stream")) throw new Error("Server returned a non-streaming response");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const seen=new Set<string>();
  const abort = () => { void reader.cancel().catch(() => undefined); };
  signal?.addEventListener("abort", abort, { once: true });
  try {
    while (true) {
      if (signal?.aborted) throw new DOMException("The operation was aborted", "AbortError");
      const { done, value } = await reader.read();
      if (done) break;
      buffer = (buffer + decoder.decode(value, { stream: true })).replaceAll("\r\n", "\n");
      if(buffer.length>1_000_000)throw new Error("Chat stream event exceeded the size limit");
      let boundary = buffer.indexOf("\n\n");
      while (boundary >= 0) {
        const block = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        emitBlock(block, onEvent,seen);
        boundary = buffer.indexOf("\n\n");
      }
    }
    buffer = (buffer + decoder.decode()).replaceAll("\r\n", "\n");
    if (buffer.trim()) emitBlock(buffer, onEvent,seen);
  } finally {
    signal?.removeEventListener("abort", abort);
    reader.releaseLock();
  }
}

function emitBlock(block: string, onEvent: (event: ChatStreamEvent) => void,seen:Set<string>) {
  let event = "message";
  const dataLines: string[] = [];
  for (const line of block.split("\n")) {
    if (!line || line.startsWith(":")) continue;
    if (line.startsWith("event:")) event = line.slice(6).trim() || "message";
    else if (line.startsWith("data:")) dataLines.push(line.slice(5).replace(/^ /, ""));
  }
  if (!dataLines.length) return;
  try {
    const data: unknown = JSON.parse(dataLines.join("\n"));
    if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("not an object");
    const record=data as Record<string,unknown>;const generationId=typeof record.generationId==="string"?record.generationId:"";const sequence=typeof record.sequence==="number"?record.sequence:null;const key=generationId&&sequence!==null?`${generationId}:${sequence}`:"";if(key&&seen.has(key))return;if(key)seen.add(key);onEvent({ event, data: record });
  } catch {
    throw new Error(`Malformed ${event} event from the chat stream`);
  }
}
