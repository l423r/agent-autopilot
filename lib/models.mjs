// Task marks are executor-neutral levels. Historical marks remain readable.
export const MODELS = ['light', 'standard', 'advanced'];
const LEGACY_MODELS = ['haiku', 'sonnet', 'opus'];
const ALIASES = Object.fromEntries(LEGACY_MODELS.map((mark, i) => [mark, MODELS[i]]));

export function normalizeModel(mark) {
  return Object.hasOwn(ALIASES, mark) ? ALIASES[mark] : mark;
}

export function modelLabel(level, actualModel, effort) {
  const details = [actualModel, effort].filter(Boolean).join(' / ');
  const tier = normalizeModel(level);
  return tier && details ? `${tier} (${details})` : tier || details;
}

// attempt — number of the run about to start, from 1. Limits and auth failures
// do not count as attempts; a run interrupted by a daemon restart already does.
export function modelFor(task, attempt, cfg) {
  if (task.manual || task.kind === 'user') return null;
  const base = normalizeModel(task.model ?? cfg.defaultModel ?? 'standard');
  const step = MODELS.indexOf(base) + Math.max(attempt - 1, 0);
  return MODELS[Math.min(step, MODELS.length - 1)];
}

// Translate a level only at the Claude process boundary, for mixed installations.
export function claudeModelFor(model) {
  return LEGACY_MODELS[MODELS.indexOf(normalizeModel(model))] ?? model;
}

export const CODEX_EFFORTS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];

// Prefer the new key even when the caller uses a historical mark. Missing entry
// means Codex uses its own default; reading config does not rewrite it.
export function codexModelFor(model, cfg) {
  if (!model) return null;
  const tier = normalizeModel(model);
  const models = cfg.codexModels ?? {};
  return models[tier] ?? models[LEGACY_MODELS[MODELS.indexOf(tier)]] ?? null;
}

export function validateModelConfig(cfg) {
  if (cfg.defaultModel !== undefined && !MODELS.includes(normalizeModel(cfg.defaultModel))) {
    throw new Error(`defaultModel: допустимо ${MODELS.join(', ')} (также haiku, sonnet, opus)`);
  }
  for (const [mark, m] of Object.entries(cfg.codexModels ?? {})) {
    if (!MODELS.includes(normalizeModel(mark))) throw new Error(`codexModels: ключи — ${MODELS.join(', ')} (также haiku, sonnet, opus)`);
    if (typeof m?.model !== 'string' || !m.model.trim()) throw new Error(`codexModels.${mark}: нет model`);
    if (m.effort !== undefined && !CODEX_EFFORTS.includes(m.effort)) throw new Error(`codexModels.${mark}: effort — ${CODEX_EFFORTS.join(', ')}`);
  }
}
