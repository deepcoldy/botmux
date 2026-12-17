/**
 * Preserve a Vitest partial mock while giving Bun a real-module path.
 *
 * Vitest supplies its original-module loader as the factory's first argument even
 * when the function declares no parameters. Bun supplies no argument, but its
 * `require` can synchronously load the same TypeScript source through the `.js`
 * specifier. The merge is identical in both runners; no loader is fabricated for
 * Bun and no second module instance is introduced under Vitest.
 */
export function partialOriginalModule<T extends object, TOverrides extends object>(
  originalLoader: unknown,
  requireOriginal: () => T,
  overrides: TOverrides | ((actual: T) => TOverrides),
): (T & TOverrides) | Promise<T & TOverrides> {
  const merge = (actual: T): T & TOverrides => ({
    ...actual,
    ...(typeof overrides === 'function' ? overrides(actual) : overrides),
  });
  if (typeof originalLoader === 'function') {
    return (originalLoader as <M>() => Promise<M>)<T>().then(merge);
  }
  return merge(requireOriginal());
}
