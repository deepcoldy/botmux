/** Shared with fallback parsing and the browser editor; never execute shell text. */
const controlWords = new Set(['auth', 'profile', 'profiles', 'self', 'plugin', 'plugins', 'upgrade', 'update-cli',
  'install', 'uninstall', 'completion', 'completions', 'mcp', 'skill', 'skills', 'credential', 'credentials', 'login', 'logout']);
export const isBytedcliControlWord = (word: string): boolean => controlWords.has(word);
export const bytedcliForbiddenFlags = /^(?:--(?:as|profile|auth-site|bytecloud-user-jwt-file|jwt-file|token|ak|sk|vdc|network-profile|ai-auth-.+|socks5-proxy|http-proxy|http-header|http-debug|http-print|http-trace-file|http-body-limit|http-timeout-ms|http-retry-.+|jq|nomask|no-redact|debug|tls1\.2|color|no-color|version|all-help|help)|-d|-V|-h)$/;
export const bytedcliCredentialFlag = /^--(?:.*-)?(?:access-token|refresh-token|id-token|user-token|token-file|jwt|jwt-file|authorization|cookie|password|secret|client-secret|credential|credentials|identity|profile)(?:-.*)?$/;
export const isBytedcliForbiddenParameterFlag = (flag: string): boolean => bytedcliForbiddenFlags.test(flag) || bytedcliCredentialFlag.test(flag);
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
  if (!words.length || words.some(word => typeof word !== 'string' || !/^[a-z][a-z0-9-]{0,63}$/.test(word)
    || isBytedcliControlWord(word) || word === 'bytedcli') || words[0] === 'config') throw new Error('invalid_custom_command');
  const path = words as readonly string[];
  return Object.freeze([...path]);
}

/** Consumes fallback's canonical argv, not a caller-supplied operation label.
 * Root flags have already been normalized by the closed fallback parser. The
 * path is matched against the POSITIONAL words only, in order: comparing fixed
 * argv indices would let an option interleaved between path words (e.g.
 * `svc --yes run`) shift the words and silently skip a deny/identity rule. */
export function bytedcliCustomCommandMatches(path: readonly string[], canonicalArgv: readonly string[]): boolean {
  const offset = canonicalArgv[0] === '--json' ? 1 : 0;
  if (canonicalArgv[offset] !== '--site' || canonicalArgv[offset + 1] !== 'cn') return false;
  const positionals: string[] = [];
  for (let index = offset + 2; index < canonicalArgv.length; index++) {
    const token = canonicalArgv[index]!;
    if (token.startsWith('-')) continue;
    positionals.push(token);
  }
  return path.every((word, index) => positionals[index] === word);
}
