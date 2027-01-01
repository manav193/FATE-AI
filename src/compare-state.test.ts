import assert from "node:assert/strict";
import test from "node:test";
import { compareSelectionSummary, MAX_COMPARE_MODELS, pruneCompareSelection, toggleCompareSelection } from "./compare-state";

test("toggleCompareSelection adds up to MAX_COMPARE_MODELS and deselects existing entries", () => {
  let selected: string[] = [];
  selected = toggleCompareSelection(selected, "a");
  selected = toggleCompareSelection(selected, "b");
  selected = toggleCompareSelection(selected, "c");
  assert.deepEqual(selected, ["a", "b", "c"]);
  assert.equal(selected.length, MAX_COMPARE_MODELS);

  // Attempting to add a 4th route is ignored
  assert.deepEqual(toggleCompareSelection(selected, "d"), ["a", "b", "c"]);

  // Clicking an existing route removes it so another can be chosen
  selected = toggleCompareSelection(selected, "b");
  assert.deepEqual(selected, ["a", "c"]);
  selected = toggleCompareSelection(selected, "d");
  assert.deepEqual(selected, ["a", "c", "d"]);
});

test("pruneCompareSelection removes unavailable routes while preserving order", () => {
  const original = ["groq-1", "gemini-1", "ollama-1"];
  assert.deepEqual(pruneCompareSelection(original, ["ollama-1", "groq-1"]), ["groq-1", "ollama-1"]);
  assert.equal(pruneCompareSelection(original, ["groq-1", "gemini-1", "ollama-1", "extra"]), original);
});

test("compareSelectionSummary reports auto mode, selected count, and empty state", () => {
  assert.equal(compareSelectionSummary(0, 0), "No routes connected");
  assert.equal(compareSelectionSummary(0, 5), "Auto (top 3)");
  assert.equal(compareSelectionSummary(0, 2), "Auto (top 2)");
  assert.equal(compareSelectionSummary(2, 5), "2 of 3 selected");
  assert.equal(compareSelectionSummary(1, 2), "1 of 2 selected");
});
