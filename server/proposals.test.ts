import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { applyProposal, createProposal, rejectProposal, rollbackApply } from "./proposals";

test("a reviewed proposal applies exact server-held content and can roll back", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "fate-proposal-"));
  const file = path.join(root, "app.ts");
  await writeFile(file, "export const value = 1;\n");
  try {
    const proposal = await createProposal(root, { summary: "Change value", changes: [{ path: "app.ts", operation: "update", content: "export const value = 2;\n" }], suggestedCommands: ["npm test"] });
    assert.match(proposal.diff, /export const value = 2/);
    const applied = await applyProposal(proposal.id);
    assert.equal(await readFile(file, "utf8"), "export const value = 2;\n");
    assert.equal(applied.proposal.status, "applied");
    await rollbackApply(applied.rollbackId);
    assert.equal(await readFile(file, "utf8"), "export const value = 1;\n");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("apply refuses workspace changes made after proposal review", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "fate-proposal-race-"));
  const file = path.join(root, "app.ts");
  await writeFile(file, "before\n");
  try {
    const proposal = await createProposal(root, { summary: "Change file", changes: [{ path: "app.ts", operation: "update", content: "after\n" }], suggestedCommands: [] });
    await writeFile(file, "user edit\n");
    await assert.rejects(() => applyProposal(proposal.id), /changed after review/);
    assert.equal(await readFile(file, "utf8"), "user edit\n");
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("rejected proposals cannot be applied", async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), "fate-proposal-reject-"));
  await writeFile(path.join(root, "app.ts"), "before\n");
  try {
    const proposal = await createProposal(root, { summary: "Change file", changes: [{ path: "app.ts", operation: "update", content: "after\n" }], suggestedCommands: [] });
    assert.equal(rejectProposal(proposal.id).status, "rejected");
    await assert.rejects(() => applyProposal(proposal.id), /already rejected/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("proposal and rollback approvals are bound to their owner",async()=>{const root=await mkdtemp(path.join(os.tmpdir(),"fate-proposal-owner-"));await writeFile(path.join(root,"app.ts"),"before\n");try{const proposal=await createProposal(root,{summary:"owner",changes:[{path:"app.ts",operation:"update",content:"after\n"}],suggestedCommands:[]},"user-a");await assert.rejects(()=>applyProposal(proposal.id,"user-b"),/not found/);const applied=await applyProposal(proposal.id,"user-a");await assert.rejects(()=>rollbackApply(applied.rollbackId,"user-b"),/not found/);await rollbackApply(applied.rollbackId,"user-a");}finally{await rm(root,{recursive:true,force:true});}});
