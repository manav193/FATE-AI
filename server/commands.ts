import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomBytes } from "node:crypto";
import { realpath } from "node:fs/promises";
import path from "node:path";

export const allowedCommands = ["npm test", "npm run lint", "npm run build"] as const;
export type AllowedCommand = typeof allowedCommands[number];
const commandArguments: Record<AllowedCommand, string[]> = {
  "npm test": ["test"],
  "npm run lint": ["run", "lint"],
  "npm run build": ["run", "build"],
};
const OUTPUT_LIMIT = 100_000;
const COMMAND_TTL_MS = 60 * 60_000;
const COMMAND_TIMEOUT_MS = Math.min(5 * 60_000, Math.max(10_000, Number(process.env.FATE_COMMAND_TIMEOUT_MS) || 120_000));

type CommandState = "pending_approval" | "running" | "succeeded" | "failed" | "cancelled" | "timed_out";
interface CommandRecord {
  id: string; userId:string; command: AllowedCommand; cwd: string; state: CommandState; createdAt: number; startedAt?: number; finishedAt?: number;
  output: string; truncated: boolean; exitCode?: number | null; child?: ChildProcessWithoutNullStreams; closed?: Promise<void>; timer?: NodeJS.Timeout;
}
const commands = new Map<string, CommandRecord>();
function shortId() { return randomBytes(12).toString("base64url"); }
function cleanup() { const cutoff = Date.now() - COMMAND_TTL_MS; for (const item of commands.values()) if (item.createdAt < cutoff && item.state !== "running") commands.delete(item.id); }

function childEnvironment(): NodeJS.ProcessEnv {
  const safeNames = new Set(["PATH", "Path", "PATHEXT", "SystemRoot", "SYSTEMROOT", "WINDIR", "TEMP", "TMP", "APPDATA", "LOCALAPPDATA", "PROGRAMDATA", "PROGRAMFILES", "PROGRAMFILES(X86)", "USERPROFILE", "HOME", "CI", "NO_COLOR", "FORCE_COLOR"]);
  return Object.fromEntries(Object.entries(process.env).filter(([name]) => safeNames.has(name)));
}

function npmCliPath(): string {
  const configured = process.env.npm_execpath;
  if (configured && path.basename(configured).toLowerCase() === "npm-cli.js" && configured.replaceAll("\\", "/").toLowerCase().includes("/node_modules/npm/bin/npm-cli.js")) return configured;
  return process.platform === "win32"
    ? path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js")
    : path.resolve(path.dirname(process.execPath), "../lib/node_modules/npm/bin/npm-cli.js");
}

function redactOutput(value: string): string {
  return value
    .replace(/\b(?:sk|gsk|AIza|sk-ant)-[A-Za-z0-9._-]{12,}\b/g, "[REDACTED]")
    .replace(/(api[_-]?key|token|secret|password)\s*[=:]\s*[^\s]+/gi, "$1=[REDACTED]");
}

function appendOutput(record: CommandRecord, chunk: Buffer) {
  if (record.truncated) return;
  const next = record.output + redactOutput(chunk.toString("utf8"));
  if (next.length > OUTPUT_LIMIT) { record.output = next.slice(0, OUTPUT_LIMIT) + "\n[output truncated]"; record.truncated = true; }
  else record.output = next;
}

function terminateProcessTree(child: ChildProcessWithoutNullStreams) {
  if (!child.pid) return;
  if (process.platform === "win32") {
    const executable = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "taskkill.exe");
    spawnSync(executable, ["/pid", String(child.pid), "/t", "/f"], { env: childEnvironment(), shell: false, windowsHide: true, stdio: "ignore", timeout: 5_000 });
    child.kill();
    return;
  }
  try { process.kill(-child.pid, "SIGTERM"); } catch { child.kill("SIGTERM"); }
}

function publicCommand(record: CommandRecord) {
  return { id: record.id, command: record.command, state: record.state, createdAt: new Date(record.createdAt).toISOString(), startedAt: record.startedAt ? new Date(record.startedAt).toISOString() : undefined, finishedAt: record.finishedAt ? new Date(record.finishedAt).toISOString() : undefined, output: record.output, truncated: record.truncated, exitCode: record.exitCode };
}

export async function proposeCommand(root: string, command: string,userId="test-user") {
  cleanup();
  if (!allowedCommands.includes(command as AllowedCommand)) throw new Error("Command is not in the allowlist");
  const canonicalRoot = await realpath(root);
  const id = shortId();
  const record: CommandRecord = { id,userId, command: command as AllowedCommand, cwd: canonicalRoot, state: "pending_approval", createdAt: Date.now(), output: "", truncated: false };
  commands.set(id, record);
  return publicCommand(record);
}

function commandRecord(id: string,userId="test-user") { cleanup(); const record = commands.get(id); if (!record||record.userId!==userId) throw new Error("Command request was not found or has expired"); return record; }
export function commandStatus(id: string,userId="test-user") { return publicCommand(commandRecord(id,userId)); }

export async function executeCommand(id: string, expectedRoot: string,userId="test-user") {
  const record = commandRecord(id,userId);
  if (record.state !== "pending_approval") throw new Error(`Command is already ${record.state}`);
  if (await realpath(expectedRoot) !== record.cwd || path.resolve(record.cwd) !== record.cwd) throw new Error("Command working directory is invalid");
  record.state = "running"; record.startedAt = Date.now(); record.output = `$ ${record.command}\n`;
  const child = spawn(process.execPath, [npmCliPath(), ...commandArguments[record.command]], { cwd: record.cwd, env: childEnvironment(), shell: false, windowsHide: true, detached: process.platform !== "win32" });
  record.child = child;
  record.closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
  child.stdout.on("data", (chunk: Buffer) => appendOutput(record, chunk));
  child.stderr.on("data", (chunk: Buffer) => appendOutput(record, chunk));
  child.on("error", (error) => { appendOutput(record, Buffer.from(`\n${error.message}\n`)); if (record.state === "running") { record.state = "failed"; record.finishedAt = Date.now(); } });
  child.on("close", (code) => {
    if (record.timer) clearTimeout(record.timer);
    record.exitCode = code; record.finishedAt = Date.now(); record.child = undefined;
    if (record.state === "running") record.state = code === 0 ? "succeeded" : "failed";
  });
  record.timer = setTimeout(() => { if (record.state === "running") { record.state = "timed_out"; appendOutput(record, Buffer.from("\nCommand timed out and was terminated.\n")); terminateProcessTree(child); } }, COMMAND_TIMEOUT_MS);
  return publicCommand(record);
}

async function waitForProcessClose(closed: Promise<void>) {
  await new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, 10_000);
    void closed.then(() => { clearTimeout(timer); resolve(); });
  });
}

export async function cancelCommand(id: string,userId="test-user") {
  const record = commandRecord(id,userId);
  if (record.state === "pending_approval") { record.state = "cancelled"; record.finishedAt = Date.now(); }
  else if (record.state === "running") {
    record.state = "cancelled"; record.finishedAt = Date.now();
    if (record.timer) clearTimeout(record.timer);
    appendOutput(record, Buffer.from("\nCancelled by user.\n"));
    const child = record.child;
    const closed = record.closed;
    if (child && closed) { terminateProcessTree(child); await waitForProcessClose(closed); }
  }
  else throw new Error(`Command is already ${record.state}`);
  return publicCommand(record);
}
