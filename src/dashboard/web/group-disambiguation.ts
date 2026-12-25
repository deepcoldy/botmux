/**
 * Disambiguate Feishu/Lark groups that share the same display name.
 *
 * Feishu allows multiple groups with identical names (or names differing only
 * by leading/trailing whitespace, which HTML collapses). Showing only the name
 * makes two groups indistinguishable in pickers, filtered searches, and
 * confirmed target displays. When two or more distinct `chatId`s share a
 * trimmed name across the full group roster, append a compact Chat ID hint
 * (`oc_…xxxxxx`, falling back to the full ID if short or still colliding).
 * Groups with unique names keep their plain name unchanged.
 */

export interface GroupDisambiguationInput {
  chatId: string;
  name?: string | null;
}

export interface GroupLabelParts {
  /** Trimmed group name, or empty string when unnamed. */
  name: string;
  /** Compact (or full) Chat ID hint only when another distinct group shares `name`. */
  disambiguator?: string;
  /** Plain-text label: `name (disambiguator)` when shared, otherwise `name || chatId`. */
  text: string;
  /** Full tooltip combining name and raw `chatId` when named (or `chatId` when unnamed). */
  tooltip: string;
}

/** Synthetic placeholder values injected by pickers (e.g. `__steward_default__`). */
const SYNTHETIC_SENTINEL_RE = /^__.+__$/;

const COMPACT_PREFIX_LEN = 3;
const COMPACT_SUFFIX_LEN = 6;
const COMPACT_MIN_LEN = COMPACT_PREFIX_LEN + COMPACT_SUFFIX_LEN + 4;

export function isSyntheticGroupSentinel(chatId: string): boolean {
  return SYNTHETIC_SENTINEL_RE.test(chatId.trim());
}

/**
 * Compact a long Chat ID (`oc_aaaaaaaaaaaaaaaaaaaaaaaaaa111111` → `oc_…111111`).
 * Short IDs are returned verbatim so prefix and suffix slices never overlap.
 */
export function compactChatId(chatId: string): string {
  const trimmed = chatId.trim();
  if (trimmed.length < COMPACT_MIN_LEN) return trimmed;
  return `${trimmed.slice(0, COMPACT_PREFIX_LEN)}…${trimmed.slice(-COMPACT_SUFFIX_LEN)}`;
}

/**
 * Build a `chatId → GroupLabelParts` lookup across the FULL candidate group
 * list (always call BEFORE applying search filters so a query matching only one
 * of two duplicate-name groups still disambiguates it).
 */
export function buildGroupLabelMap(
  groups: ReadonlyArray<GroupDisambiguationInput>,
): Map<string, GroupLabelParts> {
  const nameById = new Map<string, string>();
  const idsByName = new Map<string, Set<string>>();

  for (const group of groups) {
    const chatId = String(group.chatId ?? '').trim();
    if (!chatId) continue;
    const trimmedName = typeof group.name === 'string' ? group.name.trim() : '';
    const existingName = nameById.get(chatId);
    if (!existingName && trimmedName) {
      nameById.set(chatId, trimmedName);
    } else if (existingName === undefined) {
      nameById.set(chatId, trimmedName);
    }
  }

  for (const [chatId, name] of nameById) {
    if (!name || isSyntheticGroupSentinel(chatId)) continue;
    let ids = idsByName.get(name);
    if (!ids) {
      ids = new Set<string>();
      idsByName.set(name, ids);
    }
    ids.add(chatId);
  }

  const disambiguatorById = new Map<string, string>();
  for (const ids of idsByName.values()) {
    if (ids.size <= 1) continue;
    const list = [...ids];
    const compacts = list.map(compactChatId);
    const useFull = new Set(compacts).size !== list.length;
    for (let i = 0; i < list.length; i++) {
      disambiguatorById.set(list[i]!, useFull ? list[i]! : compacts[i]!);
    }
  }

  const out = new Map<string, GroupLabelParts>();
  for (const [chatId, name] of nameById) {
    if (!name) {
      out.set(chatId, { name: '', text: chatId, tooltip: chatId });
      continue;
    }
    const disambiguator = disambiguatorById.get(chatId);
    const tooltip = isSyntheticGroupSentinel(chatId) ? name : `${name} · ${chatId}`;
    if (disambiguator) {
      out.set(chatId, {
        name,
        disambiguator,
        text: `${name} (${disambiguator})`,
        tooltip,
      });
    } else {
      out.set(chatId, {
        name,
        text: name,
        tooltip,
      });
    }
  }
  return out;
}

export function resolveGroupLabelParts(
  labelMap: ReadonlyMap<string, GroupLabelParts>,
  chatId: string,
  fallbackName?: string | null,
): GroupLabelParts {
  const id = String(chatId ?? '').trim();
  const hit = id ? labelMap.get(id) : undefined;
  if (hit && (hit.name || !fallbackName?.trim())) return hit;
  const trimmed = typeof fallbackName === 'string' ? fallbackName.trim() : '';
  if (!trimmed) return { name: '', text: id, tooltip: id };
  const tooltip = isSyntheticGroupSentinel(id) || !id ? trimmed : `${trimmed} · ${id}`;
  return { name: trimmed, text: trimmed, tooltip };
}

export function formatDisambiguatedGroupLabel(
  labelMap: ReadonlyMap<string, GroupLabelParts>,
  chatId: string,
  fallbackName?: string | null,
): string {
  return resolveGroupLabelParts(labelMap, chatId, fallbackName).text;
}
