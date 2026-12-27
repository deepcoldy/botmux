/** Normalize whitespace consistently in search requests and Dashboard input. */
export function normalizeTopicQuery(query: string): string {
  return query.trim().replace(/\s+/gu, ' ');
}

/** Shared literal query parsing for search and Dashboard snippets. */
export function parseQueryTerms(query: string): string[] {
  query = normalizeTopicQuery(query);
  const terms: string[] = [];
  let i = 0;
  while (i < query.length) {
    while (i < query.length && /\s/u.test(query[i])) i++;
    if (i >= query.length) break;
    if (query[i] === '"') {
      const end = query.indexOf('"', i + 1);
      if (end >= 0 && (end + 1 === query.length || /\s/u.test(query[end + 1]))) {
        const phrase = query.slice(i + 1, end);
        if (phrase.trim()) terms.push(phrase.trim());
        i = end + 1;
        continue;
      }
    }
    let end = i;
    while (end < query.length && !/\s/u.test(query[end])) end++;
    terms.push(query.slice(i, end));
    i = end;
  }
  return [...new Set(terms)];
}

export function isAsciiShortTerm(term: string): boolean {
  return /^[a-z0-9]{1,2}$/i.test(term);
}

/** Collapse whitespace the same way snippets and phrase verification do. */
export function normalizeWhitespace(text: string): string {
  return text.replace(/\s+/gu, ' ').trim();
}

/** Fold one code point; whole-string toLowerCase applies context-sensitive
 * final sigma, so fold per point and normalize ς to σ on both sides. */
function foldPoint(point: string): string {
  return point.toLowerCase().replace('ς', 'σ');
}

/** Whitespace-insensitive, case-folded text for phrase containment checks. */
export function foldForMatch(text: string): string {
  return Array.from(normalizeWhitespace(text), foldPoint).join('');
}

interface Occurrence { start: number; end: number; term: number; independent: boolean }

/** Best visible cluster, in Unicode code points. */
export function bestQuerySpan(text: string, terms: readonly string[], maxLength = 158): { start: number; end: number } | undefined {
  const points = Array.from(text);
  const offsets: number[] = [];
  const lower = points.map((point, index) => {
    const folded = foldPoint(point);
    for (let i = 0; i < folded.length; i++) offsets.push(index);
    return folded;
  }).join('');
  const occurrences: Occurrence[] = [];
  terms.forEach((term, termIndex) => {
    const needle = Array.from(term, foldPoint).join('');
    if (!needle) return;
    for (let i = lower.indexOf(needle); i >= 0; i = lower.indexOf(needle, i + 1)) {
      const start = offsets[i], end = offsets[i + needle.length - 1] + 1;
      const independent = !isAsciiShortTerm(term) ||
        (!/[a-z0-9_]/i.test(points[start - 1] ?? '') && !/[a-z0-9_]/i.test(points[end] ?? ''));
      occurrences.push({ start, end, term: termIndex, independent });
    }
  });
  occurrences.sort((a, b) => a.start - b.start || a.end - b.end);
  let best: { start: number; end: number; count: number; independent: number } | undefined;
  const counts = new Map<number, number>();
  const wholeCounts = new Map<number, number>();
  const ends: number[] = [];
  let left = 0, endHead = 0;
  const whole = (item: Occurrence) => item.independent && isAsciiShortTerm(terms[item.term]);
  const dropLeft = () => {
    const item = occurrences[left];
    const count = counts.get(item.term)! - 1;
    if (count) counts.set(item.term, count); else counts.delete(item.term);
    if (whole(item)) {
      const remaining = wholeCounts.get(item.term)! - 1;
      if (remaining) wholeCounts.set(item.term, remaining); else wholeCounts.delete(item.term);
    }
    if (ends[endHead] === left) endHead++;
    left++;
  };
  for (let right = 0; right < occurrences.length; right++) {
    const item = occurrences[right];
    counts.set(item.term, (counts.get(item.term) ?? 0) + 1);
    if (whole(item)) wholeCounts.set(item.term, (wholeCounts.get(item.term) ?? 0) + 1);
    while (ends.length > endHead && occurrences[ends[ends.length - 1]].end <= item.end) ends.pop();
    ends.push(right);
    while (left < right && occurrences[ends[endHead]].end - occurrences[left].start > maxLength) dropLeft();
    while (left < right && counts.get(occurrences[left].term)! > 1 &&
      (!whole(occurrences[left]) || wholeCounts.get(occurrences[left].term)! > 1)) dropLeft();
    const candidate = { start: occurrences[left].start, end: occurrences[ends[endHead]].end,
      count: counts.size, independent: wholeCounts.size };
    if (!best || candidate.count > best.count || (candidate.count === best.count &&
      (candidate.independent > best.independent || (candidate.independent === best.independent &&
        candidate.end - candidate.start < best.end - best.start)))) best = candidate;
  }
  return best && { start: best.start, end: best.end };
}
