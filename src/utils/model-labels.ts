/**
 * Presentation-only model label disambiguation.
 *
 * Slugs are the authoritative value (persistence / `--model` / card action);
 * labels are human-readable and may collide (multiple custom models sharing a
 * display_name, or a raw name that already looks like a generated
 * `Name (slug)` suffix). The result must therefore give every distinct slug a
 * distinct visible string.
 *
 * The returned map has a null prototype so slug-like keys (`__proto__`,
 * `constructor`, `toString`) can never resolve to inherited members.
 */
export function disambiguateModelLabels(
  models: readonly string[],
  baseName: (slug: string) => string,
): Record<string, string> {
  const counts = new Map<string, number>();
  for (const slug of models) {
    const name = baseName(slug);
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }

  const labels: Record<string, string> = Object.create(null) as Record<string, string>;
  // First round: a base name shared by more than one slug gets the slug suffix
  // on every member (the established symmetric convention, e.g. two "GPT-5"
  // rows render "GPT-5 (a)" / "GPT-5 (b)").
  for (const slug of models) {
    const name = baseName(slug);
    labels[slug] = (counts.get(name) ?? 0) > 1 ? `${name} (${slug})` : name;
  }

  // Second round: guarantee global uniqueness. A first-round label can still
  // coincide with another slug's label when a raw display name already equals
  // a generated `Name (slug)` string (e.g. a custom model literally named
  // "Flux Pro (flux-a)"). Earlier slugs keep their label; later claimants get
  // their own slug appended, with a numeric guard for nested collisions.
  const used = new Set<string>();
  for (const slug of models) {
    let label = labels[slug]!;
    if (used.has(label)) {
      const qualified = label;
      let candidate = `${qualified} (${slug})`;
      let attempt = 2;
      while (used.has(candidate)) {
        candidate = `${qualified} (${slug} ${attempt})`;
        attempt += 1;
      }
      label = candidate;
      labels[slug] = label;
    }
    used.add(label);
  }
  return labels;
}

export interface UniqueOptionText {
  value: string;
  text: string;
}

/**
 * Guarantee the FINAL rendered option texts are unique. Decoration added after
 * label disambiguation (the "（当前）" marker, load suffix, or the CLI-default
 * sentinel) can otherwise make two distinct values render identically.
 *
 * Order is stable: the first option carrying a text keeps it (so the leading
 * default sentinel stays clean); every later duplicate gets its value appended
 * as a differentiator, iterating until free. Only `text` changes; `value`
 * (the action/persistence key) is untouched.
 */
export function uniquifyOptionTexts<T extends UniqueOptionText>(options: readonly T[]): T[] {
  const used = new Set<string>();
  return options.map((option) => {
    let text = option.text;
    if (used.has(text)) {
      const base = text;
      let candidate = `${base} (${option.value})`;
      let attempt = 2;
      while (used.has(candidate)) {
        candidate = `${base} (${option.value} ${attempt})`;
        attempt += 1;
      }
      text = candidate;
    }
    used.add(text);
    return { ...option, text };
  });
}
