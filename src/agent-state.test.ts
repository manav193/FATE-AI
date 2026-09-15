import assert from "node:assert/strict";
import test from "node:test";
import { commandActuallyPassed, taskAfterSubmission } from "./agent-state";

test("coding task input clears only after a successful proposal response", () => {
  assert.equal(taskAfterSubmission("keep this task", false, false), "keep this task");
  assert.equal(taskAfterSubmission("keep this task", true, false), "keep this task");
  assert.equal(taskAfterSubmission("clear this task", true, true), "");
});

test("frontend reports a command passed only for success with exit code zero", () => {
  assert.equal(commandActuallyPassed("succeeded", 0), true);
  assert.equal(commandActuallyPassed("succeeded", 1), false);
  assert.equal(commandActuallyPassed("failed", 0), false);
});
