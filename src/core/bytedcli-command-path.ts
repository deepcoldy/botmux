/** Shared with fallback parsing and the browser editor; never execute shell text. */
const controlWords = new Set(['auth', 'profile', 'profiles', 'self', 'plugin', 'plugins', 'upgrade', 'update-cli',
  'install', 'uninstall', 'completion', 'completions', 'mcp', 'skill', 'skills', 'credential', 'credentials', 'login', 'logout']);
export const isBytedcliControlWord = (word: string): boolean => controlWords.has(word);
export const bytedcliForbiddenFlags = /^(?:--(?:as|profile|auth-site|bytecloud-user-jwt-file|jwt-file|token|ak|sk|vdc|cloud-site|network-profile|ai-auth-.+|socks5-proxy|http-proxy|http-header|http-debug|http-print|http-trace-file|http-body-limit|http-timeout-ms|http-retry-.+|jq|nomask|no-redact|debug|tls1\.2|color|no-color|version|all-help|help)|-d|-V|-h)$/;
/** Region selector that built-in catalog commands expose behind a closed CN
 * whitelist, but which must never reach an unregistered fallback/custom command
 * (where it would be silently audited as cn while changing the real region). */
export const bytedcliFallbackForbiddenFlags = /^--vregion$/;
export const bytedcliCredentialFlag = /^--(?:.*-)?(?:access-token|refresh-token|id-token|user-token|token-file|jwt|jwt-file|authorization|cookie|password|secret|client-secret|credential|credentials|identity|profile)(?:-.*)?$/;
export const isBytedcliForbiddenParameterFlag = (flag: string): boolean =>
  bytedcliForbiddenFlags.test(flag) || bytedcliFallbackForbiddenFlags.test(flag) || bytedcliCredentialFlag.test(flag);
/** Reviewed business value option that collides with a root control flag.
 * Keep this scoped to the exact native command; never relax the root blacklist. */
export const isBytedcliCommandLocalValueFlag = (path: readonly string[], flag: string): boolean =>
  flag === '--version' && path.length === 3 && path[0] === 'byteconf' && path[1] === 'conf' && path[2] === 'get';
/** Reject accessors, sparse arrays and extra keys before reading values. */
export function bytedcliPolicyArray(raw: unknown, max: number): readonly unknown[] {
  if (!Array.isArray(raw) || Object.getPrototypeOf(raw) !== Array.prototype || raw.length > max
    || Reflect.ownKeys(raw).length !== raw.length + 1) throw new Error('invalid_custom_command');
  for (let index = 0; index < raw.length; index++) {
    const descriptor = Object.getOwnPropertyDescriptor(raw, String(index));
    if (!descriptor?.enumerable || !Object.hasOwn(descriptor, 'value')) throw new Error('invalid_custom_command');
  }
  return raw;
}

export function parseBytedcliCommandPath(raw: unknown): readonly string[] {
  const words = bytedcliPolicyArray(raw, 8);
  if (words.length === 2 && words[0] === 'skill-api' && typeof words[1] === 'string'
    && /^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*){1,7}$/.test(words[1]) && words[1].length <= 128) {
    return Object.freeze([...words]) as readonly string[];
  }
  if (!words.length || words.some(word => typeof word !== 'string' || !/^[a-z][a-z0-9-]{0,63}$/.test(word)
    || isBytedcliControlWord(word) || word === 'bytedcli') || words[0] === 'config') throw new Error('invalid_custom_command');
  const path = words as readonly string[];
  return Object.freeze([...path]);
}

export type BytedcliPathClassification = 'match' | 'none' | 'ambiguous';

/** Offset of the first command/option token after the normalized root
 * (`--site cn`, optionally prefixed by `--json`). */
export function bytedcliContentOffset(canonicalArgv: readonly string[]): number {
  return (canonicalArgv[0] === '--json' ? 1 : 0) + 2;
}

/** Arity sets describing flags already known from a closed parameter schema.
 * `value` flags consume the following bare token in spaced form; `switch`
 * flags are booleans that never consume a value. */
export interface BytedcliFlagArity {
  readonly valueFlags?: ReadonlySet<string>;
  readonly switchFlags?: ReadonlySet<string>;
}

/** The single arity-aware tokenizer shared by path matching and argument
 * parsing, so the two can never disagree on which bare tokens are command
 * words versus flag values.
 *
 * Walks the content tokens (root flags already stripped). A `--flag=value` is
 * self-contained. A bare `--flag` consumes the following bare token as its
 * value when arity names it as a value flag, and never consumes one when arity
 * names it as a switch. An UNKNOWN flag followed by a bare token cannot be
 * resolved textually while the command path is still incomplete; that records
 * the positional-word count at the first such point in `ambiguousAtWordCount`
 * (the bare token is still kept in `words`). A flag appearing only AFTER every
 * path word has been seen is not ambiguous, because the path is already fixed. */
export function tokenizeBytedcliContent(
  canonicalArgv: readonly string[],
  arity: BytedcliFlagArity = {},
): { readonly words: readonly string[]; readonly wordIndices: readonly number[]; readonly ambiguousAtWordCount: number | null } {
  const rootOffset = canonicalArgv[0] === '--json' ? 1 : 0;
  if (canonicalArgv[rootOffset] !== '--site' || canonicalArgv[rootOffset + 1] !== 'cn') {
    return { words: Object.freeze([]), wordIndices: Object.freeze([]), ambiguousAtWordCount: null };
  }
  const words: string[] = []; const wordIndices: number[] = [];
  let ambiguousAtWordCount: number | null = null;
  for (let index = bytedcliContentOffset(canonicalArgv); index < canonicalArgv.length; index++) {
    const token = canonicalArgv[index]!;
    if (!token.startsWith('-')) { words.push(token); wordIndices.push(index); continue; }
    // Self-contained --flag=value never exposes a separate value token.
    if (token.includes('=')) continue;
    const next = canonicalArgv[index + 1];
    // A value flag owns the following token. Negative numeric values start with
    // '-' but are values, not options, so they must be consumed here too;
    // otherwise an interleaved `--count -1 inspect` is misread as ambiguous.
    if (next !== undefined && (arity.valueFlags?.has(token))) {
      index++; continue;
    }
    if (next !== undefined && !next.startsWith('-')) {
      // A known switch leaves the bare token as a positional word.
      if (arity.switchFlags?.has(token)) continue;
      // Unknown flag while the path prefix may still be forming: record the
      // earliest point at which a value/path-word distinction is impossible.
      if (ambiguousAtWordCount === null || words.length < ambiguousAtWordCount) ambiguousAtWordCount = words.length;
    }
  }
  return { words: Object.freeze(words), wordIndices: Object.freeze(wordIndices), ambiguousAtWordCount };
}

/** Consumes fallback's canonical argv, not a caller-supplied operation label.
 * The path is matched against the arity-aware positional word sequence, never
 * fixed argv indices: an option interleaved between path words (e.g.
 * `svc --yes run`) must not shift the words and skip a deny/identity rule. */
export function bytedcliCustomCommandMatches(
  path: readonly string[],
  canonicalArgv: readonly string[],
  arity?: BytedcliFlagArity,
): boolean {
  return bytedcliClassifyCommandPath(path, canonicalArgv, arity) === 'match';
}

/** Like bytedcliCustomCommandMatches but distinguishes a definite miss from a
 * shape that cannot be resolved without flag arity. Callers must fail closed on
 * 'ambiguous' — never treat it as 'none' and fall back to a default identity,
 * which would let a deny/machine rule be bypassed or a flag value be mistaken
 * for a path word. An option placed after the full path is already fixed and
 * never ambiguous. */
export function bytedcliClassifyCommandPath(
  path: readonly string[],
  canonicalArgv: readonly string[],
  arity?: BytedcliFlagArity,
): BytedcliPathClassification {
  const rootOffset = canonicalArgv[0] === '--json' ? 1 : 0;
  if (canonicalArgv[rootOffset] !== '--site' || canonicalArgv[rootOffset + 1] !== 'cn') return 'none';
  const { words, ambiguousAtWordCount } = tokenizeBytedcliContent(canonicalArgv, arity);
  if (words[0] !== path[0]) return 'none';
  // Words before the first unknown option are authoritative. An already
  // different command prefix cannot become this command through later options.
  const confirmedPrefix = words.slice(0, ambiguousAtWordCount ?? words.length);
  if (confirmedPrefix.some((word, index) => index < path.length && word !== path[index])) return 'none';
  const prefixMatches = path.every((word, index) => words[index] === word);
  // Ambiguity before the path's words were all seen makes the match unprovable.
  if (ambiguousAtWordCount !== null && ambiguousAtWordCount < path.length) return 'ambiguous';
  return prefixMatches ? 'match' : 'none';
}
