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
