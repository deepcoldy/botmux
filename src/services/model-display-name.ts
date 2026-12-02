import type { CardUsageSnapshot } from '../im/lark/md-card.js';

export type ModelDisplayNames = Readonly<Record<string, string>>;

function displayName(value: unknown): string | undefined {
  if (typeof value !== 'string' || /[\u0000-\u001f\u007f]/.test(value)) return undefined;
  const name = value.trim();
  return name && name.length <= 128 ? name : undefined;
}

/** Presentation metadata only: keys remain exact executor-reported model IDs. */
export function normalizeModelDisplayNames(value: unknown): ModelDisplayNames | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const entries = Object.entries(value).slice(0, 200).flatMap(([model, label]) => {
    const name = displayName(label);
    return model && model === model.trim() && model.length <= 256
      && !/[\u0000-\u001f\u007f]/.test(model) && name ? [[model, name]] : [];
  });
  return entries.length ? Object.fromEntries(entries) : undefined;
}

/** Bind the label to its ID so a late reply/model switch cannot reuse an old name. */
export function withModelDisplayName(
  snapshot: CardUsageSnapshot,
  names?: ModelDisplayNames,
): CardUsageSnapshot {
  const model = snapshot.model?.trim();
  const configured = model && names && Object.hasOwn(names, model) ? displayName(names[model]) : undefined;
  const existing = model && snapshot.modelDisplayNameModel === model
    ? displayName(snapshot.modelDisplayName) : undefined;
  const name = configured || existing;
  if (model && name) return { ...snapshot, modelDisplayName: name, modelDisplayNameModel: model };
  if (snapshot.modelDisplayName === undefined && snapshot.modelDisplayNameModel === undefined) return snapshot;
  const { modelDisplayName: _name, modelDisplayNameModel: _model, ...rest } = snapshot;
  return rest;
}
