import { normalizeModelId, normalizePricingOverrides, type ModelPrice } from './model-pricing.js';

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export interface ModelPriceEdit {
  model: string;
  price: ModelPrice | null;
}

/** Unlike the tolerant file reader, reject invalid optional fields on a live edit. */
export function parseModelPriceEdit(raw: unknown): ModelPriceEdit | undefined {
  if (!isPlainObject(raw) || typeof raw.model !== 'string') return;
  const model = raw.model.trim();
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(model) || model in Object.prototype
    || normalizeModelId(model) !== model) return;
  if (raw.price === null) return { model, price: null };
  const price = normalizePricingOverrides({ models: { [model]: raw.price } })?.models?.[model];
  if (!price || !isPlainObject(raw.price)) return;
  for (const key of ['cacheRead', 'cacheWrite'] as const) {
    if (raw.price[key] !== undefined && price[key] === undefined) return;
  }
  return { model, price };
}

/** Run under the bot config lock. Preserve the exchange rate, other models and future fields. */
export function applyModelPriceEdit(entry: Record<string, unknown>, edit: ModelPriceEdit): boolean {
  if (entry.pricing !== undefined && !isPlainObject(entry.pricing)) return false;
  const pricing = entry.pricing ?? {};
  if (pricing.models !== undefined && !isPlainObject(pricing.models)) return false;
  const models = pricing.models ?? {};
  if (edit.price) models[edit.model] = edit.price;
  else delete models[edit.model];
  if (Object.keys(models).length) pricing.models = models;
  else delete pricing.models;
  if (Object.keys(pricing).length) entry.pricing = pricing;
  else delete entry.pricing;
  return true;
}
