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
 * When fixed prefix/suffix compactions collide, compute each ID's shortest
 * suffix that is unique within the group INDEPENDENTLY. Using one group-wide
 * length would over-lengthen IDs that already distinguish themselves at the
 * fixed suffix length, pushing their own difference (e.g. the final character
 * of two otherwise identical IDs) past a narrow trigger's clip edge. The first
 * character of the chosen suffix is the first character differing from the
 * nearest other ID, so it stays near the visible `oc_…` start even when the
 * rest of a long suffix is clipped.
 */
function distinguishingTokenById(ids: ReadonlyArray<string>): Map<string, string> {
  const tokens = new Map<string, string>();
  for (const id of ids) {
    if (id.length < COMPACT_MIN_LEN) {
      tokens.set(id, id);
      continue;
    }
    let suffixLen = COMPACT_SUFFIX_LEN;
    while (suffixLen < id.length) {
      const suffix = id.slice(-suffixLen);
      const collides = ids.some(other => {
        if (other === id) return false;
        const otherSuffix = other.length <= suffixLen ? other : other.slice(-suffixLen);
        return otherSuffix === suffix;
      });
      if (!collides) {
        tokens.set(id, `${id.slice(0, COMPACT_PREFIX_LEN)}…${suffix}`);
        break;
      }
      suffixLen += 1;
    }
    if (!tokens.has(id)) tokens.set(id, id);
  }
  return tokens;
}

function composeTooltip(name: string, chatId: string): string {
  if (!chatId) return name;
  if (!name || name === chatId || isSyntheticGroupSentinel(chatId)) return name || chatId;
  return `${name} · ${chatId}`;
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
    if (new Set(compacts).size === list.length) {
      list.forEach((id, index) => disambiguatorById.set(id, compacts[index]!));
    } else {
      for (const [id, token] of distinguishingTokenById(list)) {
        disambiguatorById.set(id, token);
      }
    }
  }

  const out = new Map<string, GroupLabelParts>();
  for (const [chatId, name] of nameById) {
    if (!name) {
      out.set(chatId, { name: '', text: chatId, tooltip: chatId });
      continue;
    }
    const disambiguator = disambiguatorById.get(chatId);
    const tooltip = composeTooltip(name, chatId);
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
  const trimmedFallback = typeof fallbackName === 'string' ? fallbackName.trim() : '';
  const hit = id ? labelMap.get(id) : undefined;
  // An explicit caller-supplied name (e.g. a schedule row's stored display
  // name) keeps its historical precedence over the roster cache; the
  // disambiguator still comes from the full-roster map. Callers that pass the
  // same name used to build the map get identical results.
  if (trimmedFallback) {
    const disambiguator = hit?.disambiguator;
    return {
      name: trimmedFallback,
      disambiguator,
      text: disambiguator ? `${trimmedFallback} (${disambiguator})` : trimmedFallback,
      tooltip: composeTooltip(trimmedFallback, id),
    };
  }
  if (hit) return hit;
  if (!id) return { name: '', text: '', tooltip: '' };
  return { name: '', text: id, tooltip: id };
}

export function formatDisambiguatedGroupLabel(
  labelMap: ReadonlyMap<string, GroupLabelParts>,
  chatId: string,
  fallbackName?: string | null,
): string {
  return resolveGroupLabelParts(labelMap, chatId, fallbackName).text;
}

/**
 * Resolves a label using the name the caller is actually displaying.
 *
 * Schedule rows can carry historical aliases for the same chatId (an old card
 * keeps the pre-rename name, a newer card the current name). A single
 * `chatId -> name` map can only retain one of them and makes collision results
 * depend on row order. The index groups every known occurrence by its effective
 * name, so each card is resolved against the collision set of its own name.
 */
export interface NameAwareLabelResolver {
  (chatId: string, fallbackName?: string | null): GroupLabelParts;
}

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function pickDeterministicAlias(id: string, candidates: ReadonlySet<string>): string {
  const list = [...candidates];
  const friendly = list.filter(alias => alias !== id);
  const pool = friendly.length > 0 ? friendly : list;
  pool.sort(compareCodeUnits);
  return pool[0] ?? '';
}

export function buildNameAwareLabelResolver(
  occurrences: ReadonlyArray<GroupDisambiguationInput>,
  preferredNames?: ReadonlyMap<string, string>,
): NameAwareLabelResolver {
  const idsByName = new Map<string, Set<string>>();
  const namesById = new Map<string, Set<string>>();

  const recordOccurrence = (chatIdRaw: string, nameRaw: string | null | undefined): void => {
    const id = String(chatIdRaw ?? '').trim();
    const name = typeof nameRaw === 'string' ? nameRaw.trim() : '';
    if (!id || !name || isSyntheticGroupSentinel(id)) return;
    let ids = idsByName.get(name);
    if (!ids) {
      ids = new Set<string>();
      idsByName.set(name, ids);
    }
    ids.add(id);
    let names = namesById.get(id);
    if (!names) {
      names = new Set<string>();
      namesById.set(id, names);
    }
    names.add(name);
  };

  for (const occurrence of occurrences) {
    recordOccurrence(occurrence.chatId, occurrence.name);
  }
  if (preferredNames) {
    for (const [chatId, preferred] of preferredNames) {
      recordOccurrence(chatId, preferred);
    }
  }

  const fallbackNameById = new Map<string, string>();
  for (const [id, names] of namesById) {
    const preferred = preferredNames?.get(id)?.trim() ?? '';
    if (preferred && preferred !== id) {
      fallbackNameById.set(id, preferred);
      continue;
    }
    const alias = pickDeterministicAlias(id, names);
    if (alias) fallbackNameById.set(id, alias);
  }

  const tokensByName = new Map<string, Map<string, string>>();
  for (const [name, ids] of idsByName) {
    if (ids.size <= 1) continue;
    tokensByName.set(name, distinguishingTokenById([...ids]));
  }

  return (chatId, fallbackName) => {
    const id = String(chatId ?? '').trim();
    const explicit = typeof fallbackName === 'string' ? fallbackName.trim() : '';
    // Secondary targets carry no row-specific name. Prefer a non-empty roster
    // name, otherwise pick one known alias deterministically (never by row order).
    const name = explicit || (id ? fallbackNameById.get(id) ?? '' : '');
    if (name) {
      const disambiguator = tokensByName.get(name)?.get(id);
      return {
        name,
        disambiguator,
        text: disambiguator ? `${name} (${disambiguator})` : name,
        tooltip: composeTooltip(name, id),
      };
    }
    return { name: '', text: id, tooltip: id };
  };
}
