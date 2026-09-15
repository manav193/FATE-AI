import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { cancelCommand, commandStatus, executeCommand, proposeCommand } from "./commands";

test("command requests accept only the exact allowlist and require approval", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "fate-command-"));
  try {
    await assert.rejects(() => proposeCommand(root, "npm install"), /allowlist/);
    await assert.rejects(() => proposeCommand(root, "npm test && whoami"), /allowlist/);
    const proposed = await proposeCommand(root, "npm test");
    assert.equal(proposed.state, "pending_approval");
    assert.equal(proposed.output, "");
    assert.equal((await cancelCommand(proposed.id)).state, "cancelled");
    assert.equal(commandStatus(proposed.id).state, "cancelled");
  } finally { await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
});

test("command approvals are bound to their owner",async()=>{const root=await mkdtemp(path.join(os.tmpdir(),"fate-command-owner-"));try{const proposed=await proposeCommand(root,"npm test","user-a");assert.throws(()=>commandStatus(proposed.id,"user-b"),/not found/);await assert.rejects(()=>executeCommand(proposed.id,root,"user-b"),/not found/);assert.equal((await cancelCommand(proposed.id,"user-a")).state,"cancelled");}finally{await rm(root,{recursive:true,force:true,maxRetries:10,retryDelay:100});}});

test("approved commands stream real output and record the actual exit code", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "fate-command-run-"));
  await writeFile(path.join(root, "package.json"), JSON.stringify({ private: true, scripts: { test: "node -e \"console.log('REAL_COMMAND_OUTPUT')\"" } }));
  try {
    const proposed = await proposeCommand(root, "npm test");
    assert.equal((await executeCommand(proposed.id, root)).state, "running");
    let status = commandStatus(proposed.id);
    for (let attempt = 0; attempt < 100 && status.state === "running"; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      status = commandStatus(proposed.id);
    }
    assert.equal(status.state, "succeeded");
    assert.equal(status.exitCode, 0);
    assert.match(status.output, /REAL_COMMAND_OUTPUT/);
  } finally { await rm(root, { recursive: true, force: true, maxRetries: 50, retryDelay: 200 }); }
});

test("a running allowlisted command can be cancelled", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "fate-command-cancel-"));
  await writeFile(path.join(root, "package.json"), JSON.stringify({ private: true, scripts: { test: "node -e \"setTimeout(() => {}, 30000)\"" } }));
  try {
    const proposed = await proposeCommand(root, "npm test");
    await executeCommand(proposed.id, root);
    await new Promise((resolve) => setTimeout(resolve, 150));
    const cancelled = await cancelCommand(proposed.id);
    assert.equal(cancelled.state, "cancelled");
    assert.match(cancelled.output, /Cancelled by user/);
  } finally { await rm(root, { recursive: true, force: true, maxRetries: 50, retryDelay: 200 }); }
});
