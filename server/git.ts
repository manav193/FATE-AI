import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
async function git(root: string, args: string[]) {
  return execFileAsync("git", args, { cwd: root, timeout: 5_000, windowsHide: true, maxBuffer: 100_000, env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot } });
}

export async function gitWorkspaceStatus(root: string) {
  try {
    const inside = (await git(root, ["rev-parse", "--is-inside-work-tree"])).stdout.trim() === "true";
    if (!inside) return { isRepository: false, branch: null, dirty: false, changes: [] as string[], dedicatedAgentBranch: false };
    const branch = (await git(root, ["branch", "--show-current"])).stdout.trim() || "detached HEAD";
    const changes = (await git(root, ["status", "--short", "--untracked-files=normal"])).stdout.split(/\r?\n/).filter(Boolean).slice(0, 100);
    return { isRepository: true, branch, dirty: changes.length > 0, changes, dedicatedAgentBranch: /^codex\/|^fate-agent\//.test(branch) };
  } catch {
    return { isRepository: false, branch: null, dirty: false, changes: [] as string[], dedicatedAgentBranch: false };
  }
}
