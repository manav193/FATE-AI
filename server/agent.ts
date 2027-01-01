import { createHash } from "node:crypto";
import { lstat, readFile, readdir, realpath, stat } from "node:fs/promises";
import path from "node:path";
import { sanitizeErrorDetail } from "./adapters";
import { agentMaxContextChars, agentMaxTokens } from "./config";

const forbiddenDirectories = new Set([".git", ".fate-agent", ".fate-ai", "node_modules", "dist", "build", "coverage", ".next", ".vite"]);
const allowedExtensions = new Set([".ts", ".tsx", ".js", ".jsx", ".json", ".md", ".css", ".html", ".yml", ".yaml"]);
const forbiddenFiles = new Set(["package-lock.json", "yarn.lock", "pnpm-lock.yaml", "bun.lock", "bun.lockb"]);
const MAX_FILES = 60;
const MAX_FILE_BYTES = 100_000;
const MAX_SINGLE_FILE_CONTEXT_CHARS = 12_000;

function isConversationDatabasePath(candidate: string) {
  if (!process.env.FATE_DATABASE_PATH) return false;
  const configured = path.resolve(process.env.FATE_DATABASE_PATH);
  return process.platform === "win32" ? configured.toLowerCase() === path.resolve(candidate).toLowerCase() : configured === path.resolve(candidate);
}

export interface ProposedChange {
  path: string;
  operation: "create" | "update" | "delete";
  content?: string;
}

export interface ParsedAgentProposal {
  summary: string;
  changes: ProposedChange[];
  suggestedCommands: string[];
}

function containsForbiddenPart(relativePath: string): boolean {
  const parts = relativePath.replaceAll("\\", "/").split("/").filter(Boolean);
  return parts.some((part) => forbiddenDirectories.has(part.toLowerCase()))
    || parts.some((part) => part.toLowerCase().startsWith(".env"))
    || (parts.length > 0 && forbiddenFiles.has(parts.at(-1)!.toLowerCase()));
}

export function workspaceRoot(userId?:string): string {
  if(userId){if(!/^[0-9a-f-]{36}$/i.test(userId))throw new Error("Invalid workspace owner");return path.resolve(process.env.FATE_AGENT_WORKSPACES_ROOT||path.join(process.cwd(),".fate-ai","workspaces"),userId);}
  return path.resolve(process.env.FATE_AGENT_WORKSPACE || process.cwd());
}

export async function resolveWorkspacePath(root: string, relativePath: string, allowMissing = false): Promise<string> {
  if (!relativePath || relativePath.includes("\0") || path.isAbsolute(relativePath) || containsForbiddenPart(relativePath)) {
    throw new Error("Path is not allowed: " + relativePath);
  }
  const normalized = relativePath.replaceAll("\\", "/");
  if (!allowedExtensions.has(path.extname(normalized).toLowerCase())) throw new Error("Only approved text file types are allowed: " + relativePath);
  if (normalized.split("/").some((part) => part === ".." || part === "." || !part)) throw new Error("Path is not allowed: " + relativePath);
  const canonicalRoot = await realpath(root);
  const candidate = path.resolve(canonicalRoot, ...normalized.split("/"));
  if (candidate === canonicalRoot || !candidate.startsWith(canonicalRoot + path.sep)) throw new Error("Path escapes the configured workspace");
  if (isConversationDatabasePath(candidate)) throw new Error("Conversation database paths are not allowed");

  let cursor = candidate;
  while (cursor !== canonicalRoot) {
    try {
      const info = await lstat(cursor);
      if (info.isSymbolicLink()) throw new Error("Symbolic links are not allowed in agent paths");
      if (cursor === candidate && info.isDirectory()) throw new Error("Agent file path points to a directory");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      if (!allowMissing && cursor === candidate) throw error;
    }
    cursor = path.dirname(cursor);
  }
  return candidate;
}

export function hashContent(value: string | null): string {
  return createHash("sha256").update(value ?? "<missing>").digest("hex");
}

async function collectFiles(root: string, directory: string, output: string[]): Promise<void> {
  if (output.length >= MAX_FILES) return;
  const entries = await readdir(directory, { withFileTypes: true });
  for (const entry of entries) {
    if (output.length >= MAX_FILES) break;
    if (entry.name.toLowerCase().startsWith(".env") || forbiddenFiles.has(entry.name.toLowerCase())) continue;
    const absolute = path.join(directory, entry.name);
    if (isConversationDatabasePath(absolute)) continue;
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      if (!forbiddenDirectories.has(entry.name.toLowerCase())) await collectFiles(root, absolute, output);
      continue;
    }
    if (entry.isFile() && allowedExtensions.has(path.extname(entry.name).toLowerCase())) {
      const info = await stat(absolute);
      if (info.size <= MAX_FILE_BYTES) output.push(path.relative(root, absolute).replaceAll(path.sep, "/"));
    }
  }
}

export async function readSafeFile(root: string, relative: string): Promise<string | null> {
  const absolute = await resolveWorkspacePath(root, relative, true);
  try {
    const info = await stat(absolute);
    if (!info.isFile() || info.size > MAX_FILE_BYTES) throw new Error("File is not a safe text file");
    const value = await readFile(absolute);
    if (value.includes(0)) throw new Error("Binary files are not allowed");
    return value.toString("utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function scoreFileForTask(relativePath: string, taskHint?: string): number {
  if (!taskHint) return 0;
  const lowerTask = taskHint.toLowerCase();
  const lowerPath = relativePath.toLowerCase();
  const baseName = path.basename(lowerPath);
  let score = 0;
  if (lowerTask.includes(lowerPath)) score += 100;
  if (lowerTask.includes(baseName)) score += 60;
  const stem = baseName.replace(/\.[^.]+$/, "");
  if (stem.length >= 3 && lowerTask.includes(stem)) score += 30;
  if (lowerPath === "package.json" || lowerPath === "readme.md") score += 5;
  return score;
}

export async function repositorySnapshot(rootOverride?: string, taskHint?: string): Promise<{ root: string; rootName: string; files: string[]; context: string }> {
  const root = rootOverride ?? workspaceRoot();
  const info = await stat(root);
  if (!info.isDirectory()) throw new Error("FATE_AGENT_WORKSPACE is not a directory");
  const canonicalRoot = await realpath(root);
  const files: string[] = [];
  await collectFiles(canonicalRoot, canonicalRoot, files);
  const orderedFiles = taskHint
    ? [...files].sort((left, right) => scoreFileForTask(right, taskHint) - scoreFileForTask(left, taskHint) || left.localeCompare(right))
    : files;
  let remaining = agentMaxContextChars();
  const sections: string[] = [];
  const included: string[] = [];
  for (const relative of orderedFiles) {
    if (remaining <= 0) break;
    const value = await readSafeFile(canonicalRoot, relative);
    if (value === null) continue;
    const safe = value.slice(0, Math.min(MAX_SINGLE_FILE_CONTEXT_CHARS, remaining));
    sections.push(`\n--- FILE: ${relative} ---\n${safe}`);
    included.push(relative);
    remaining -= safe.length;
  }
  return { root: canonicalRoot, rootName: path.basename(canonicalRoot), files: included, context: sections.join("\n") };
}

export function codingAgentPrompt(task: string, snapshot: Awaited<ReturnType<typeof repositorySnapshot>>) {
  return {
    messages: [
      {
        role: "system" as const,
        content: `You are FATE Coding Agent. Return ONLY valid JSON with this exact shape: {"summary":"...","changes":[{"path":"relative/file.ts","operation":"create|update|delete","content":"complete final file content; omit only for delete"}],"suggestedCommands":["npm test|npm run lint|npm run build"]}. Propose the smallest correct change. Paths must be relative and selected only from the supplied repository or a necessary new source/test file. Never target secrets, .env files, .git, dependencies, generated output, lock files, or binary files. Use complete replacement content, not patches. Do not claim files were written or commands ran.`,
      },
      {
        role: "user" as const,
        content: `Repository: ${snapshot.rootName}\nTask: ${task}\n\nRepository snapshot (${snapshot.files.length} files):${snapshot.context}`,
      },
    ],
    temperature: 0.1,
    maxTokens: agentMaxTokens(),
    jsonMode: true,
  };
}

export class AgentProposalError extends Error {}

function stripReasoningBlocks(raw: string): string {
  return raw
    .replace(/<(?:think|thought|reasoning)\b[^>]*>[\s\S]*?<\/(?:think|thought|reasoning)>/gi, " ")
    .replace(/<(?:think|thought|reasoning)\b[^>]*>[\s\S]*?(?=```|\{\s*"summary")/gi, " ")
    .trim();
}

function escapeControlCharsInJsonStrings(input: string): string {
  let out = "";
  let inString = false;
  let escaped = false;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    if (escaped) {
      out += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && inString) {
      out += ch;
      escaped = true;
      continue;
    }
    if (ch === "\"") {
      out += ch;
      inString = !inString;
      continue;
    }
    if (inString) {
      if (ch === "\n") { out += "\\n"; continue; }
      if (ch === "\r") { out += "\\r"; continue; }
      if (ch === "\t") { out += "\\t"; continue; }
      const code = ch.charCodeAt(0);
      if (code < 0x20) { out += `\\u${code.toString(16).padStart(4, "0")}`; continue; }
    }
    out += ch;
  }
  return out;
}

function scanBalancedJsonObjects(text: string): string[] {
  const objects: string[] = [];
  let inString = false;
  let escaped = false;
  let depth = 0;
  let start = -1;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\" && inString) {
      escaped = true;
      continue;
    }
    if (ch === "\"") {
      inString = !inString;
      continue;
    }
    if (inString) continue;
    if (ch === "{") {
      if (depth === 0) start = i;
      depth += 1;
    } else if (ch === "}" && depth > 0) {
      depth -= 1;
      if (depth === 0 && start >= 0) {
        objects.push(text.slice(start, i + 1));
        start = -1;
      }
    }
  }
  return objects;
}

function extractJsonCandidates(text: string): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  const push = (value: string) => {
    const trimmed = value.trim();
    if (!trimmed || seen.has(trimmed)) return;
    seen.add(trimmed);
    out.push(trimmed);
  };

  for (const match of text.matchAll(/```(?:json)?\s*([\s\S]*?)```/gi)) {
    const inner = match[1]?.trim();
    if (!inner) continue;
    push(inner);
    for (const obj of scanBalancedJsonObjects(inner)) push(obj);
  }
  for (const obj of scanBalancedJsonObjects(text)) {
    push(obj);
  }
  return out;
}

function normalizeProposalOperation(rawOp: unknown): ProposedChange["operation"] | null {
  const lower = typeof rawOp === "string" ? rawOp.trim().toLowerCase() : "";
  if (lower === "create" || lower === "add" || lower === "new" || lower === "write") return "create";
  if (lower === "update" || lower === "modify" || lower === "edit" || lower === "replace" || lower === "patch") return "update";
  if (lower === "delete" || lower === "remove" || lower === "rm") return "delete";
  return null;
}

function validateProposalObject(value: unknown): ParsedAgentProposal {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new AgentProposalError("The selected model returned an invalid proposal");
  }
  const record = value as Record<string, unknown>;
  if (typeof record.summary !== "string" || !record.summary.trim()) {
    throw new AgentProposalError("Proposal summary is missing");
  }
  if (!Array.isArray(record.changes) || record.changes.length < 1 || record.changes.length > 20) {
    throw new AgentProposalError("Proposal must contain between 1 and 20 changes");
  }
  const changes = record.changes.map((item): ProposedChange => {
    if (!item || typeof item !== "object") throw new AgentProposalError("Proposal contains an invalid change");
    const change = item as Record<string, unknown>;
    const operation = normalizeProposalOperation(change.operation);
    if (typeof change.path !== "string" || !change.path.trim() || !operation) {
      throw new AgentProposalError("Proposal contains an invalid file operation");
    }
    if (operation !== "delete" && typeof change.content !== "string") {
      throw new AgentProposalError("Proposed writes require complete file content");
    }
    if (typeof change.content === "string" && (change.content.length > MAX_FILE_BYTES || change.content.includes("\0"))) {
      throw new AgentProposalError("Proposed file content is unsafe or too large");
    }
    const cleanPath = change.path.trim().replaceAll("\\", "/").replace(/^\.\//, "");
    return { path: cleanPath, operation, ...(operation === "delete" ? {} : { content: change.content as string }) };
  });
  if (changes.reduce((total, change) => total + (change.content?.length ?? 0), 0) > 500_000) {
    throw new AgentProposalError("Proposal content is too large");
  }
  if (new Set(changes.map((change) => change.path.toLowerCase())).size !== changes.length) {
    throw new AgentProposalError("Proposal contains duplicate paths");
  }
  const allowedCommands = new Set(["npm test", "npm run lint", "npm run build"]);
  const rawCommands = Array.isArray(record.suggestedCommands)
    ? record.suggestedCommands
    : Array.isArray(record.commands)
      ? record.commands
      : [];
  const suggestedCommands = rawCommands.filter((command): command is string => typeof command === "string" && allowedCommands.has(command));
  return { summary: record.summary.trim().slice(0, 2_000), changes, suggestedCommands };
}

export function parseAgentProposal(
  raw: string,
  context?: { provider?: string; model?: string; requestId?: string; finishReason?: string },
): ParsedAgentProposal {
  const cleaned = stripReasoningBlocks(raw);
  const candidates = extractJsonCandidates(cleaned);
  let lastValidationError: AgentProposalError | null = null;
  let lastJsonError: string | null = null;
  let parsedAnyObject = false;

  for (const candidate of candidates) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(candidate);
    } catch (directError) {
      try {
        parsed = JSON.parse(escapeControlCharsInJsonStrings(candidate));
      } catch {
        lastJsonError = directError instanceof Error ? directError.message : "JSON syntax error";
        continue;
      }
    }
    parsedAnyObject = true;
    try {
      return validateProposalObject(parsed);
    } catch (error) {
      if (error instanceof AgentProposalError) {
        lastValidationError = error;
      }
    }
  }

  const parseStage = !candidates.length
    ? "json_extract"
    : !parsedAnyObject
      ? "json_parse"
      : "schema_validation";
  const finalError = lastValidationError ?? new AgentProposalError("The selected model did not return a valid structured proposal");
  const validationError = lastValidationError?.message ?? lastJsonError ?? "No balanced JSON object found in model output (possibly truncated)";
  const rawTail = raw.length > 150 ? raw.slice(-200) : raw;
  console.warn(JSON.stringify({
    level: "warn",
    event: "agent_proposal_parse_error",
    timestamp: new Date().toISOString(),
    ...(context?.requestId ? { requestId: context.requestId } : {}),
    ...(context?.provider ? { provider: context.provider } : {}),
    ...(context?.model ? { model: context.model } : {}),
    parseStage,
    reason: finalError.message,
    validationError,
    outputLength: raw.length,
    ...(context?.finishReason ? { finishReason: context.finishReason } : {}),
    outputPreview: sanitizeErrorDetail(raw.slice(0, 220)).slice(0, 200),
    outputTail: sanitizeErrorDetail(rawTail).slice(-150),
  }));
  throw finalError;
}
