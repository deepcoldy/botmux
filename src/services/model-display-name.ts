import type { CardUsageSnapshot } from '../im/lark/md-card.js';

export type ModelDisplayNames = Readonly<Record<string, string>>;

/** Control characters that must never ride a configured label or exact model
 *  key into card Markdown: C0 (0x00–0x1F), DEL (0x7F), C1 (0x80–0x9F, e.g.
 *  U+0085 NEL) and the Unicode line separators U+2028/U+2029. */
export const MODEL_DISPLAY_UNSAFE_CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

function displayName(value: unknown): string | undefined {
  if (typeof value !== 'string' || MODEL_DISPLAY_UNSAFE_CONTROL.test(value)) return undefined;
  const name = value.trim();
  return name && name.length <= 128 ? name : undefined;
}

/** Presentation metadata only: keys remain exact executor-reported model IDs.
 *  The 200-entry bound applies to ACCEPTED entries: slicing the raw entries
 *  first would let 200 invalid rows starve a later valid mapping. */
export function normalizeModelDisplayNames(value: unknown): ModelDisplayNames | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const entries = Object.entries(value).flatMap(([model, label]) => {
    const name = displayName(label);
    return model && model === model.trim() && model.length <= 256
      && !MODEL_DISPLAY_UNSAFE_CONTROL.test(model) && name ? [[model, name] as const] : [];
  }).slice(0, 200);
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
