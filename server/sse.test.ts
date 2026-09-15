import assert from "node:assert/strict";
import test from "node:test";
import { parseSseBlock, parseSseStream } from "./sse";

function byteStream(chunks: string[]) {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) { for (const chunk of chunks) controller.enqueue(encoder.encode(chunk)); controller.close(); },
  });
}

test("SSE parsing handles split chunks, CRLF, comments, and multiline data", async () => {
  const frames = [];
  for await (const frame of parseSseStream(byteStream([": ping\r\nevent: token\r\ndata: {\"te", "xt\":\"hi\"}\r", "\n\r\nevent: note\ndata: one\ndata: two\n\n"]))) frames.push(frame);
  assert.deepEqual(frames, [{ event: "token", data: '{"text":"hi"}' }, { event: "note", data: "one\ntwo" }]);
  assert.equal(parseSseBlock("event: ignored\n: comment"), null);
});

test("SSE parsing aborts and releases a pending reader", async () => {
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({ cancel() { cancelled = true; } });
  const controller = new AbortController();
  const reading = (async () => { for await (const _frame of parseSseStream(stream, controller.signal)) { /* no-op */ } })();
  controller.abort();
  await assert.rejects(reading, (error: unknown) => error instanceof DOMException && error.name === "AbortError");
  assert.equal(cancelled, true);
});
