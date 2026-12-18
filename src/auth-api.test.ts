import assert from "node:assert/strict";
import test from "node:test";
import { authenticate, BACKEND_UNCONNECTED_ERROR, currentSession } from "./auth-api";

test("authenticate and currentSession handle non-JSON HTML 404 deployment responses cleanly", async () => {
  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = (async () =>
      new Response("<!doctype html><html><body>404 Not Found</body></html>", {
        status: 404,
        headers: { "content-type": "text/html; charset=utf-8" },
      })) as typeof fetch;

    await assert.rejects(
      () => authenticate("register", { email: "user@example.com", password: "correct horse battery staple", displayName: "User" }),
      (error: unknown) => error instanceof Error && error.message === BACKEND_UNCONNECTED_ERROR,
    );

    // SPA HTML fallback returning 200 index.html on /api/auth/session must return null instead of crashing
    globalThis.fetch = (async () =>
      new Response("<!doctype html><html><body>SPA</body></html>", {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      })) as typeof fetch;
    assert.equal(await currentSession(), null);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
