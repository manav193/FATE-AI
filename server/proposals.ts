import { randomBytes } from "node:crypto";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { hashContent, readSafeFile, resolveWorkspacePath, type ParsedAgentProposal, type ProposedChange } from "./agent";

const PROPOSAL_TTL_MS = 15 * 60_000;
const ROLLBACK_TTL_MS = 60 * 60_000;

interface StoredChange extends ProposedChange { before: string | null; beforeHash: string }
interface StoredProposal {
  id: string;
  userId: string;
  root: string;
  createdAt: number;
  expiresAt: number;
  status: "pending" | "applied" | "rejected" | "expired";
  summary: string;
  changes: StoredChange[];
  suggestedCommands: string[];
  diff: string;
}
interface RollbackRecord { id: string; userId: string; root: string; createdAt: number; expiresAt: number; changes: StoredChange[]; appliedHashes: Map<string, string> }

const proposals = new Map<string, StoredProposal>();
const rollbacks = new Map<string, RollbackRecord>();
function shortId() { return randomBytes(12).toString("base64url"); }

function cleanup() {
  const now = Date.now();
  for (const proposal of proposals.values()) {
    if (proposal.status === "pending" && proposal.expiresAt <= now) proposal.status = "expired";
    if (proposal.createdAt + ROLLBACK_TTL_MS <= now) proposals.delete(proposal.id);
  }
  for (const rollback of rollbacks.values()) if (rollback.expiresAt <= now) rollbacks.delete(rollback.id);
}

function lineDiff(change: StoredChange): string {
  const oldLines = change.before?.split("\n") ?? [];
  const newLines = change.operation === "delete" ? [] : (change.content ?? "").split("\n");
  const oldName = change.operation === "create" ? "/dev/null" : `a/${change.path}`;
  const newName = change.operation === "delete" ? "/dev/null" : `b/${change.path}`;
  return [`--- ${oldName}`, `+++ ${newName}`, `@@ -1,${oldLines.length} +1,${newLines.length} @@`, ...oldLines.map((line) => "-" + line), ...newLines.map((line) => "+" + line)].join("\n");
}

export async function createProposal(root: string, parsed: ParsedAgentProposal, userId="test-user") {
  cleanup();
  const changes: StoredChange[] = [];
  for (const change of parsed.changes) {
    await resolveWorkspacePath(root, change.path, true);
    const before = await readSafeFile(root, change.path);
    if (change.operation === "create" && before !== null) throw new Error(`Cannot create existing file: ${change.path}`);
    if ((change.operation === "update" || change.operation === "delete") && before === null) throw new Error(`Cannot ${change.operation} missing file: ${change.path}`);
    if (change.operation !== "delete" && change.content === before) throw new Error(`Proposal does not change ${change.path}`);
    changes.push({ ...change, before, beforeHash: hashContent(before) });
  }
  const id = shortId();
  const createdAt = Date.now();
  const proposal: StoredProposal = { id, userId, root, createdAt, expiresAt: createdAt + PROPOSAL_TTL_MS, status: "pending", summary: parsed.summary, changes, suggestedCommands: parsed.suggestedCommands, diff: changes.map(lineDiff).join("\n\n") };
  proposals.set(id, proposal);
  return publicProposal(proposal);
}

function publicProposal(proposal: StoredProposal) {
  return { id: proposal.id, summary: proposal.summary, status: proposal.status, createdAt: new Date(proposal.createdAt).toISOString(), expiresAt: new Date(proposal.expiresAt).toISOString(), changes: proposal.changes.map(({ path, operation }) => ({ path, operation })), suggestedCommands: proposal.suggestedCommands, diff: proposal.diff };
}

function pendingProposal(id: string,userId="test-user"): StoredProposal {
  cleanup();
  const proposal = proposals.get(id);
  if (!proposal) throw new Error("Proposal was not found or has expired");
  if (proposal.userId !== userId) throw new Error("Proposal was not found or has expired");
  if (proposal.status !== "pending") throw new Error(`Proposal is already ${proposal.status}`);
  if (proposal.expiresAt <= Date.now()) { proposal.status = "expired"; throw new Error("Proposal has expired"); }
  return proposal;
}

export function rejectProposal(id: string,userId="test-user") {
  const proposal = pendingProposal(id,userId);
  proposal.status = "rejected";
  return publicProposal(proposal);
}

export async function applyProposal(id: string,userId="test-user") {
  const proposal = pendingProposal(id,userId);
  for (const change of proposal.changes) {
    const current = await readSafeFile(proposal.root, change.path);
    if (hashContent(current) !== change.beforeHash) throw new Error(`Workspace changed after review: ${change.path}`);
  }

  const rollbackId = shortId();
  const backupDirectory = path.join(proposal.root, ".fate-agent", "backups", rollbackId);
  await mkdir(backupDirectory, { recursive: true });
  await writeFile(path.join(backupDirectory, "manifest.json"), JSON.stringify({ createdAt: new Date().toISOString(), proposalId: id, changes: proposal.changes.map(({ path: filePath, operation, before }) => ({ path: filePath, operation, before })) }, null, 2), { encoding: "utf8", mode: 0o600 });

  const appliedHashes = new Map<string, string>();
  try {
    for (const change of proposal.changes) {
      const absolute = await resolveWorkspacePath(proposal.root, change.path, true);
      if (change.operation === "delete") await rm(absolute);
      else {
        await mkdir(path.dirname(absolute), { recursive: true });
        const temporary = absolute + `.fate-${rollbackId}.tmp`;
        await writeFile(temporary, change.content!, "utf8");
        if (change.operation === "update") await rm(absolute);
        await rename(temporary, absolute);
      }
      appliedHashes.set(change.path, hashContent(change.operation === "delete" ? null : change.content!));
    }
  } catch (error) {
    for (const change of [...proposal.changes].reverse()) await restoreChange(proposal.root, change);
    throw error;
  }
  proposal.status = "applied";
  rollbacks.set(rollbackId, { id: rollbackId, userId, root: proposal.root, createdAt: Date.now(), expiresAt: Date.now() + ROLLBACK_TTL_MS, changes: proposal.changes, appliedHashes });
  return { proposal: publicProposal(proposal), rollbackId, backupDirectory: path.relative(proposal.root, backupDirectory).replaceAll(path.sep, "/") };
}

async function restoreChange(root: string, change: StoredChange) {
  const absolute = await resolveWorkspacePath(root, change.path, true);
  if (change.before === null) await rm(absolute, { force: true });
  else { await mkdir(path.dirname(absolute), { recursive: true }); await writeFile(absolute, change.before, "utf8"); }
}

export async function rollbackApply(id: string,userId="test-user") {
  cleanup();
  const rollback = rollbacks.get(id);
  if (!rollback) throw new Error("Rollback was not found or has expired");
  if (rollback.userId !== userId) throw new Error("Rollback was not found or has expired");
  for (const change of rollback.changes) {
    const current = await readSafeFile(rollback.root, change.path);
    if (hashContent(current) !== rollback.appliedHashes.get(change.path)) throw new Error(`Cannot roll back because the file changed after apply: ${change.path}`);
  }
  for (const change of [...rollback.changes].reverse()) await restoreChange(rollback.root, change);
  rollbacks.delete(id);
  return { rolledBack: true };
}
