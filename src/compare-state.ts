export const MAX_COMPARE_MODELS = 3;

export function toggleCompareSelection(
  selectedIds: string[],
  id: string,
  max = MAX_COMPARE_MODELS,
): string[] {
  if (selectedIds.includes(id)) {
    return selectedIds.filter((item) => item !== id);
  }
  if (selectedIds.length >= max) {
    return selectedIds;
  }
  return [...selectedIds, id];
}

export function pruneCompareSelection(
  selectedIds: string[],
  availableIds: Iterable<string>,
): string[] {
  const allowed = new Set(availableIds);
  const next = selectedIds.filter((id) => allowed.has(id));
  return next.length === selectedIds.length ? selectedIds : next;
}

export function compareSelectionSummary(selectedCount: number, availableCount: number, max = MAX_COMPARE_MODELS): string {
  if (availableCount === 0) return "No routes connected";
  if (selectedCount === 0) {
    const autoCount = Math.min(availableCount, max);
    return `Auto (top ${autoCount})`;
  }
  return `${selectedCount} of ${Math.min(availableCount, max)} selected`;
}
