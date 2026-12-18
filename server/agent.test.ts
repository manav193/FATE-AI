import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parseAgentProposal, repositorySnapshot, resolveWorkspacePath } from "./agent";

test("coding-agent snapshot excludes secrets and generated directories", async () => {
  const snapshot = await repositorySnapshot();
  assert.ok(snapshot.files.length > 0);
  assert.equal(snapshot.files.some((file) => file.startsWith(".env")), false);
  assert.equal(snapshot.files.some((file) => file.includes("node_modules")), false);
  assert.equal(snapshot.files.some((file) => file.startsWith("dist/")), false);
});

test("path validation blocks traversal, forbidden paths, lock files, binaries, and symlinks", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "fate-agent-paths-"));
  try {
    await mkdir(path.join(root, "src"));
    await writeFile(path.join(root, "src", "safe.ts"), "export {};\n");
    await assert.rejects(() => resolveWorkspacePath(root, "../outside.ts", true));
    await assert.rejects(() => resolveWorkspacePath(root, ".env", true));
    await assert.rejects(() => resolveWorkspacePath(root, ".git/config", true));
    await assert.rejects(() => resolveWorkspacePath(root, ".fate-ai/fate-ai.sqlite", true));
    await assert.rejects(() => resolveWorkspacePath(root, "node_modules/pkg/index.js", true));
    await assert.rejects(() => resolveWorkspacePath(root, "package-lock.json", true));
    await assert.rejects(() => resolveWorkspacePath(root, "src/image.png", true));
    const previousDatabasePath = process.env.FATE_DATABASE_PATH;
    try { process.env.FATE_DATABASE_PATH = path.join(root, "src", "safe.ts"); await assert.rejects(() => resolveWorkspacePath(root, "src/safe.ts"), /database/); }
    finally { if (previousDatabasePath === undefined) delete process.env.FATE_DATABASE_PATH; else process.env.FATE_DATABASE_PATH = previousDatabasePath; }
    assert.equal(await resolveWorkspacePath(root, "src/safe.ts"), path.join(root, "src", "safe.ts"));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("agent output must be structured and command suggestions are allowlisted", () => {
  const proposal = parseAgentProposal(JSON.stringify({ summary: "Update safe file", changes: [{ path: "src/safe.ts", operation: "update", content: "export const safe = true;\n" }], suggestedCommands: ["npm test", "rm -rf .", "npm run build"] }));
  assert.deepEqual(proposal.suggestedCommands, ["npm test", "npm run build"]);
  assert.throws(() => parseAgentProposal("Here is an unstructured answer"), /structured proposal/);
});

test("parseAgentProposal extracts JSON cleanly from <think> blocks, markdown fences, and logs redacted failure warnings", () => {
  const thinkAndFenced = [
    "<think>Let me analyze {some_braces: true} inside reasoning first.\nMaybe edit src/safe.ts.</think>",
    "Sure, here is the proposal:",
    "```json",
    JSON.stringify({
      summary: "Extract through think + fence",
      changes: [{ path: "src/safe.ts", operation: "create", content: "export const ok = 1;\n" }],
      suggestedCommands: ["npm test"],
    }),
    "```",
    "Hope that helps! {trailing_note}",
  ].join("\n");

  const parsedThink = parseAgentProposal(thinkAndFenced);
  assert.equal(parsedThink.summary, "Extract through think + fence");
  assert.equal(parsedThink.changes.length, 1);

  const proseAndBraces = `Intro note {not: valid} before.\n{"summary":"Direct object","changes":[{"path":"a.ts","operation":"delete"}]}\nTrailing {invalid}`;
  const parsedDirect = parseAgentProposal(proseAndBraces);
  assert.equal(parsedDirect.summary, "Direct object");
  assert.equal(parsedDirect.changes[0]?.operation, "delete");

  const originalWarn = console.warn;
  const warnings: string[] = [];
  console.warn = (...args: unknown[]) => warnings.push(args.map((a) => String(a)).join(" "));
  try {
    const secret = "sk-secret-token-value-123456";
    assert.throws(
      () => parseAgentProposal(`<think>thinking</think> Unable to output JSON with Bearer ${secret}`, { provider: "groq", model: "allam-2-7b", requestId: "req-parse-1" }),
      /structured proposal/,
    );
    assert.equal(warnings.length, 1);
    const parsedWarn = JSON.parse(warnings[0]) as Record<string, unknown>;
    assert.equal(parsedWarn.event, "agent_proposal_parse_error");
    assert.equal(parsedWarn.provider, "groq");
    assert.equal(parsedWarn.model, "allam-2-7b");
    assert.equal(String(parsedWarn.outputPreview).includes(secret), false);
    assert.match(String(parsedWarn.outputPreview), /\[redacted\]/);
  } finally {
    console.warn = originalWarn;
  }
});
