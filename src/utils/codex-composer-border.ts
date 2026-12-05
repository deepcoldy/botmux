/** Codex 0.174 draws two equal, aligned horizontal rules around the composer
 * when the terminal does not report its background color. Recognise the pair
 * only directly adjacent to the composer, not arbitrary transcript separators. */
export function hasCodexComposerBorders(rows: readonly string[], composer: number): boolean {
  const top = rows[composer - 1]?.trimEnd();
  const bottom = rows[composer + 1]?.trimEnd();
  return top !== undefined && top === bottom && /^ *─{8,}$/.test(top);
}
