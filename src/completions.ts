import { SETTING_FLAGS, type SettingFlag } from "./flags.ts";

/** The parts of an omp model the completer shows. */
export interface ModelInfo { provider: string; id: string; name?: string }
/** omp's model query (ctx.models): the authenticated models, and alias resolution such as `opus`. */
export interface ModelSource { list(): ModelInfo[]; resolve(spec: string): ModelInfo | undefined }
/** Structurally an omp AutocompleteItem. `value` replaces everything typed after `/spec `. */
export interface Completion { value: string; label: string; description?: string }

export const SPEC_USAGE = `<idea file or "text"> [--model <model>] [--<setting> <value>]...`;

const FLAGS = new Map(SETTING_FLAGS.map(flag => [flag.name, flag]));
const MAX_ITEMS = 30;

interface Token { text: string; start: number }

/** Splits like the /spec handler (quotes group words). Returns undefined while a quote is still open. */
function scan(input: string): { done: Token[]; current: Token } | undefined {
  const tokens: Token[] = [];
  let token: Token | undefined;
  let quote: string | undefined;
  for (let i = 0; i < input.length; i++) {
    const char = input[i]!;
    if (quote) { if (char === quote) quote = undefined; else token!.text += char; continue; }
    if (char === "\\") { token ??= { text: "", start: i }; token.text += input[++i] ?? ""; continue; }
    if (char === "'" || char === '"') { quote = char; token ??= { text: "", start: i }; continue; }
    if (/\s/.test(char)) { if (token) tokens.push(token); token = undefined; continue; }
    token ??= { text: "", start: i };
    token.text += char;
  }
  if (quote) return undefined;
  return { done: tokens, current: token ?? { text: "", start: input.length } };
}

const same = (a: ModelInfo, b: ModelInfo | undefined): boolean => b !== undefined && a.provider === b.provider && a.id === b.id;

/** The backend named earlier on the line decides how a model is written: omp takes `provider/id`, the others a bare id. */
function modelItems(query: string, models: ModelSource | undefined, backend: string | undefined, before: string, after: string): Completion[] | null {
  if (!models) return null;
  const provider = backend === "claude" ? /anthropic/ : backend === "codex" ? /openai/ : undefined;
  const selector = (model: ModelInfo) => !backend || backend === "omp" ? `${model.provider}/${model.id}` : model.id;
  const lower = query.toLowerCase();
  let resolved: ModelInfo | undefined;
  try { resolved = query ? models.resolve(query) : undefined; } catch { /* not an alias */ }
  if (resolved && provider && !provider.test(resolved.provider)) resolved = undefined;
  // Match the id or the name; a provider counts only from its start, so "op" doesn't match every "anthropic/…".
  const matches = models.list().filter(model => (!provider || provider.test(model.provider))
    && (model.id.toLowerCase().includes(lower) || Boolean(model.name?.toLowerCase().includes(lower)) || `${model.provider}/${model.id}`.toLowerCase().startsWith(lower)));
  // The model the alias resolves to comes first, then ids that start with the query.
  const rank = (model: ModelInfo) => (same(model, resolved) ? 0 : 2) + (model.id.toLowerCase().startsWith(lower) ? 0 : 1);
  const ordered = [...(resolved && !matches.some(model => same(model, resolved)) ? [resolved] : []), ...matches]
    .sort((a, b) => rank(a) - rank(b)).slice(0, MAX_ITEMS);
  if (!ordered.length) return null;
  return ordered.map(model => ({
    value: `${before}${selector(model)}${after}`,
    label: selector(model),
    description: `${model.name ?? model.id}${same(model, resolved) ? ` (what "${query}" means)` : ""}`,
  }));
}

/** Completions for a flag's value; `query` is what is typed of it so far. */
function valueItems(flag: SettingFlag, query: string, before: string, models: ModelSource | undefined, backend: string | undefined): Completion[] | null {
  // Comma lists complete their last entry and keep the earlier ones.
  const list = flag.value === "models" || flag.value === "choices";
  const cut = list ? query.lastIndexOf(",") + 1 : 0;
  const head = `${before}${query.slice(0, cut)}`;
  const part = query.slice(cut);
  const after = list ? "" : " ";
  switch (flag.value) {
    case "model": case "models":
      return modelItems(part, models, backend, head, after);
    case "choice": case "choices": {
      const items = (flag.choices ?? []).filter(choice => choice.startsWith(part)).map(choice => ({ value: `${head}${choice}${after}`, label: choice }));
      return items.length ? items : null;
    }
    case "number": case "duration":
      // "auto: ..." defaults describe a rule, not a value to type.
      return flag.default && /^\d/.test(flag.default) && flag.default.startsWith(part) ? [{ value: `${head}${flag.default} `, label: flag.default, description: `default: ${flag.help}` }] : null;
    default:
      // Paths fall through to omp's own file completion.
      return null;
  }
}

/**
 * Argument completion for `/spec`. After the idea, `--` lists every setting; after
 * `--model` (and the other model flags) an alias such as `opus` offers the full
 * model id it stands for, then every model whose id or name contains it.
 */
export function specCompletions(prefix: string, models?: ModelSource): Completion[] | null {
  const scanned = scan(prefix);
  if (!scanned) return null;
  const { done, current } = scanned;
  const before = prefix.slice(0, current.start);

  // Walk the finished tokens: which flags are set, which value is pending, and whether the idea is in.
  let pending: SettingFlag | undefined;
  let hasIdea = false;
  let backend: string | undefined;
  const used = new Set<string>();
  for (const token of done) {
    if (pending) { if (pending.name === "backend") backend = token.text; pending = undefined; continue; }
    const match = /^--([^=]+)(?:=(.*))?$/.exec(token.text);
    if (!match) { hasIdea = true; continue; }
    const flag = FLAGS.get(match[1]!);
    if (!flag) continue;
    used.add(flag.name);
    if (flag.value && match[2] === undefined) pending = flag;
    if (flag.name === "backend" && match[2] !== undefined) backend = match[2];
  }

  if (pending) return valueItems(pending, current.text, before, models, backend);
  const inline = /^--([^=]+)=(.*)$/.exec(current.text);
  if (inline) {
    const flag = FLAGS.get(inline[1]!);
    return flag?.value ? valueItems(flag, inline[2]!, `${before}--${flag.name}=`, models, backend) : null;
  }
  if (!current.text.startsWith("-") && !(current.text === "" && hasIdea)) return null;

  const query = current.text.replace(/^-{1,2}/, "");
  const items = SETTING_FLAGS
    .filter(flag => flag.name.startsWith(query) && (!used.has(flag.name) || flag.value === "paths"))
    .map(flag => ({
      value: `${before}--${flag.name} `,
      label: `--${flag.name}${flag.arg ? ` ${flag.arg}` : ""}`,
      description: `${flag.help}${flag.default ? ` [${flag.default}]` : ""}`,
    }));
  return items.length ? items : null;
}
