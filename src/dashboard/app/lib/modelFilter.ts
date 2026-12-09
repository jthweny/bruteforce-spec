import type { BackendModelItemView } from "./schema.ts";

/**
 * Scores a model against a multi-word query so users can search by short alias ("opus", "plan", "smol"),
 * provider ("vertex", "anthropic"), partial model name ("sonnet 4", "carbon"), or context note ("200k")
 * without remembering exact model IDs.
 */
const scoreModel = (model: BackendModelItemView, tokens: readonly string[]): number => {
  const label = model.label.toLowerCase();
  const id = model.id.toLowerCase();
  const provider = (model.provider ?? "").toLowerCase();
  const aliases = (model.aliases ?? []).map(alias => alias.toLowerCase());
  const detail = (model.detail ?? "").toLowerCase();
  let total = 0;

  for (const token of tokens) {
    if (id === token || label === token || aliases.includes(token)) {
      total += 120;
    } else if (aliases.some(alias => alias.startsWith(token)) || label.startsWith(token) || id.startsWith(token)) {
      total += 80;
    } else if (label.includes(token) || id.includes(token)) {
      total += 50;
    } else if (provider.includes(token) || aliases.some(alias => alias.includes(token))) {
      total += 35;
    } else if (detail.includes(token)) {
      total += 15;
    } else {
      return -1;
    }
  }
  return total;
};

export const filterModels = (models: readonly BackendModelItemView[], rawQuery: string): BackendModelItemView[] => {
  const tokens = rawQuery.trim().toLowerCase().split(/[\s/]+/).filter(Boolean);
  if (!tokens.length) {
    return [...models];
  }
  const scored: { model: BackendModelItemView; score: number; index: number }[] = [];
  models.forEach((model, index) => {
    const score = scoreModel(model, tokens);
    if (score >= 0) {
      scored.push({ model, score, index });
    }
  });
  scored.sort((a, b) => b.score - a.score || a.index - b.index);
  return scored.map(entry => entry.model);
};

export type ModelDisplay = {
  primary: string;
  secondary?: string;
  inherited: boolean;
};

/** Formats a chosen or inherited model ID using the active harness catalog when known. */
export const describeModel = (
  value: string | undefined,
  models: readonly BackendModelItemView[],
  inheritedText: string,
): ModelDisplay => {
  const trimmed = value?.trim() ?? "";
  if (!trimmed) {
    return { primary: inheritedText, inherited: true };
  }
  const match = models.find(item => item.id === trimmed);
  if (!match) {
    return { primary: trimmed, inherited: false };
  }
  const secondary = match.provider && match.label !== match.id ? match.provider : match.id !== match.label ? match.id : undefined;
  return { primary: match.label, ...(secondary ? { secondary } : {}), inherited: false };
};
