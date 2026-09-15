export const terminalCommandStates = new Set(["succeeded", "failed", "cancelled", "timed_out"]);

export function taskAfterSubmission(currentTask: string, responseOk: boolean, hasProposal: boolean): string {
  return responseOk && hasProposal ? "" : currentTask;
}

export function commandActuallyPassed(state: string, exitCode: number | null | undefined): boolean {
  return state === "succeeded" && exitCode === 0;
}
