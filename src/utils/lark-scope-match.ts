/**
 * Whether a granted Lark user scope actually satisfies a required scope.
 *
 * Exact equality is the default. A small explicit alias table covers the
 * proven legacy broad→granular relationships: the old broad `im:chat` grant
 * was issued before the granular chat scopes existed and is accepted as
 * satisfying `im:chat:read` by the runtime credential path and the console
 * scope diagnostics alike.
 *
 * This is deliberately NOT a prefix rule. A broad name such as `im:chat` must
 * not be assumed to cover every newer granular scope (write-only or member
 * scopes), and a narrow grant must never satisfy a broad requirement — getting
 * that direction wrong turns a real missing permission into a false ready.
 * New aliases should be added here only when an actual API/runtime path proves
 * the broad grant is accepted for the narrower operation.
 *
 * The table is a Map rather than a plain object: granted names come from token
 * scope strings / upstream rows and may be inherited property names such as
 * `__proto__` or `constructor`. Indexing a plain object would read inherited
 * members (e.g. a function without `.includes`) and throw.
 */
const BROAD_GRANT_SATISFIES: ReadonlyMap<string, readonly string[]> = new Map([
  ['im:chat', ['im:chat:read']],
]);

export function larkScopeSatisfies(required: string, granted: string): boolean {
  if (required === granted) return true;
  return BROAD_GRANT_SATISFIES.get(granted)?.includes(required) ?? false;
}
