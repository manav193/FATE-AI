import assert from "node:assert/strict";
import test from "node:test";
import { consumeChatSse, finalStreamText } from "./chat-stream.js";

function response(chunks: string[]) {
  const encoder = new TextEncoder();
  return new Response(new ReadableStream<Uint8Array>({ start(controller) { for (const chunk of chunks) controller.enqueue(encoder.encode(chunk)); controller.close(); } }), { status: 200, headers: { "content-type": "text/event-stream" } });
}

test("browser stream parser emits each token exactly once across transport chunks", async () => {
  const events: Array<{ event: string; data: Record<string, unknown> }> = [];
  await consumeChatSse(response(['event: token\ndata: {"text":"hel', 'lo"}\n\nevent: token\ndata: {"text":" world"}\n\n']), (event) => events.push(event));
  assert.deepEqual(events.map((event) => event.data.text), ["hello", " world"]);
  assert.equal(events.map((event) => String(event.data.text)).join(""), "hello world");
});

test("browser stream parser reports malformed events", async () => {
  await assert.rejects(() => consumeChatSse(response(['event: token\ndata: {broken}\n\n']), () => undefined), /Malformed token event/);
});

test("final messages replace partial state instead of duplicating it", () => {
  assert.equal(finalStreamText("hello", "hello world"), "hello world");
  assert.equal(finalStreamText("hello", undefined), "hello");
});

test("browser stream parser ignores duplicate generation sequences",async()=>{const events:Array<{event:string;data:Record<string,unknown>}>=[];const id="11111111-1111-4111-8111-111111111111";await consumeChatSse(response([`event: token_delta\ndata: {"generationId":"${id}","sequence":2,"text":"once"}\n\nevent: token_delta\ndata: {"generationId":"${id}","sequence":2,"text":"once"}\n\n`]),(event)=>events.push(event));assert.equal(events.length,1);assert.equal(events[0].data.text,"once");});
