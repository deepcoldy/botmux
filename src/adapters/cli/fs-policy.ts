/**
 * Unified file-sandbox policy (FsPolicy) — the single source of truth for BOTH
 * platform sandbox engines.
 *
 * Model (three-tier whitelist, per product decision 2026-07-16, design doc
 * "botmux 文件沙盒重构方案"): every path gets one of three access levels —
 * readWrite / readOnly / deny — and EVERYTHING NOT COVERED BY A RULE IS
 * INACCESSIBLE (deny-by-default). Nested black/white lists are supported: the
 * DEEPEST matching rule wins (longest-prefix), so `readOnly ~/Library` +
 * `deny ~/Library/Keychains` and `deny bots/` + `readWrite bots/<self>` both
 * work. This replaces the previous "read-everything + enumerated blocklist"
 * model whose failure mode was silent secret exposure; here a missing baseline
 * entry fails loud (CLI error), never silent.
 *
 * Architecture: this module is PURE (no fs / no spawn — fully unit-testable).
 *   buildFsPolicy(ctx)      merges baseline preset + botmux-internal + adapter
 *                           + user rules into one ordered rule list
 *   compileToSeatbelt(...)  → macOS sandbox-exec profile text
 *   compileToBwrap(...)     → Linux bwrap argv prefix
 * Both engines resolve conflicts by "last emitted wins" (Seatbelt last-match /
 * bwrap mount order), so emitting rules sorted shallow→deep yields
 * longest-prefix-wins on BOTH platforms by construction — cross-platform
 * parity needs no hand-synced rule lists.
 *
 * The worker resolves every impure input up front (realpath, existence
 * filtering, sibling-free by design) and passes canonical absolute paths.
 */

export type FsAccess = 'readWrite' | 'readOnly' | 'deny';
export type FsRuleSource = 'baseline' | 'adapter' | 'internal' | 'user' | 'mandatory';

export interface FsRule {
  /** Canonical absolute path (no trailing slash). */
  path: string;
  access: FsAccess;
  /** Where the rule came from — for the dashboard policy viewer / path tester. */
  source: FsRuleSource;
}

export interface FsPolicy {
  /** Strict protected roots retained for kernel launch validation. */
  protectedDenyPaths?: readonly string[];
  protectedReadOnlyPaths?: readonly string[];
  /** Deduped rules sorted shallow→deep (emission order = precedence order). */
  rules: FsRule[];
  /** Keep network egress (bwrap-only knob; Seatbelt does not confine net here). */
  net: boolean;
  /** Seatbelt only: refuse process-info on OTHER processes and the
   *  kern.procargs* sysctls. The host worker's environment carries the Lark app
   *  secret; measured on macOS: a same-uid sandboxed process reads it back via
   *  sysctl(KERN_PROCARGS2) unless BOTH denies are present (either alone still
   *  leaks; denying self pid-info crashes runtimes). Linux hides host processes
   *  with the PID namespace instead. */
  hideHostProcessInfo?: boolean;
  /** Seatbelt only: directories the pane may write INTO but must not rename or
   *  remove. A writable directory can otherwise be rename(2)d wholesale (its
   *  children are never opened, so a per-file deny does not fire) and read
   *  back from a writable location, or replaced by a symlink the host then
   *  writes through. Measured: `(deny file-write-unlink (literal <dir>))` blocks
   *  mv/rmdir of the directory while mkdir/touch/rename inside it keep working.
   *  Linux needs none of this: these directories are bind mounts there. */
  pinnedDirs?: string[];
  /** Extra Seatbelt write-allow regexes (e.g. ~/.claude.json.tmp.* atomic-save
   *  siblings when the CLI data dir is NOT redirected into BOT_HOME). */
  writeRegexes: string[];
  /** Final host-security denies that cannot be represented as path prefixes. */
  denyRegexes?: string[];
  /** Seatbelt only: withheld credential stores re-denied after every
   *  finalReadOnlyPaths/ancestor grant, so no allow can re-open the secret. */
  finalDenyPaths?: string[];
  /** Narrow read-only exceptions emitted after denyRegexes (macOS gateway socket). */
  finalReadOnlyPaths?: string[];
  /** Trusted native-capability files re-opened read-only AFTER finalDenyPaths.
   *  Used only for exact, daemon-computed paths; never populated from user grants. */
  finalReadOnlyCarvePaths?: string[];
  /** When the context requested conflict recording instead of throwing (a
   *  predicted reattach whose profile/argv are unused unless the backend
   *  downgrades to fresh), the bidirectional carve/deny overlaps are returned
   *  here so the authoritative fresh-spawn gate can fail closed. */
  verifiedCarveConflicts?: { carve: string; deny: string }[];
  /** No-transport turns: caller-supplied allow paths (extraWrite / readonlyRoots /
   *  user RW+RO) that fell inside a Feishu-authority root and were dropped before
   *  merge (fail-closed). Empty/absent otherwise. The worker LOGS these so a
   *  silently-suppressed grant is diagnosable (codex: "至少要记录被抑制项"). */
  suppressedAuthorityPaths?: string[];
  /** Caller allow paths suppressed because they fall inside a daemon-owned
   *  host-only root. Unlike ordinary mandatory denies, these roots permit no
   *  deeper carve-out: a sandbox must never read or mutate their contents. */
  suppressedHostOnlyPaths?: string[];
}

export interface FsPolicyUserPaths {
  readWrite?: readonly string[];
  readOnly?: readonly string[];
  deny?: readonly string[];
}

export interface HostBytedcliMaskOptions {
  /** Govern ByteCloud (`bytedcli`, `codebase`, `bitscli` / `bits-cli`). */
  bytecloud?: boolean;
  /** Govern Meego (`bytedcli meego`). */
  meego?: boolean;
  /** Extra canonical equivalents of `<home>/.local/share/bytedcli/data`
   *  (notably its symlink target). */
  extraPaths?: readonly string[];
  /** Extra canonical HOME roots (host `BYTEDCLI_HOME`) carrying the same
   *  `.local/share/bytedcli/data` + `.meegle` layout. */
  homePaths?: readonly string[];
  /** Extra canonical ByteCloud config roots (`BYTEDCLI_CONFIG_DIR`). */
  configPaths?: readonly string[];
}

export interface HostBytedcliCredentialMask {
  /** Mandatory credential denies. ByteCloud uses the data root as a ceiling so
   *  host/site-suffixed JWT files created later cannot escape the mask. */
  denyPaths: string[];
  /** Exact native-Meego files allowed below a ByteCloud data-root deny.
   *  Empty when Meego is governed (no native exception is then safe). */
  nativeReadOnlyPaths: string[];
  /** Data-root aliases used to validate native symlink targets. */
  nativeReadOnlyRoots: string[];
}

export interface FsPolicyContext {
  platform: 'darwin' | 'linux';
  /** All paths below must be CANONICAL (realpath'd by the worker). */
  homeDir: string;
  botmuxHome: string;
  sessionDataDir: string;
  workingDir: string;
  currentAppId: string;
  /** This session's id — scopes the turn-sends dedup marker to a single file
   *  (`turn-sends/<sessionId>.jsonl`) so a sandboxed CLI cannot rewrite ANOTHER
   *  session's markers. Optional: when absent, no turn-sends grant is emitted
   *  (a non-session policy has no marker to write). */
  sessionId?: string;
  /** This bot's BOT_HOME (`<botmuxHome>/bots/<appId>`) — always readWrite.
   *  个人助理模式下 worker 传的是 owner 的 USER_HOME（`<BOT_HOME>/users/<open_id>`）：
   *  真正的 BOT_HOME 留在 botmux 根的 deny 里，别的 owner 的目录与 bot 级 claude/
   *  数据目录对这个会话都不存在。 */
  botHome: string;
  /** 个人助理模式：owner 的附件桶 `attachments/<appId>/u/<open_id>`，替代整 bot 的
   *  `attachments/<appId>` readWrite。缺省（非助理模式）仍授整个 bot 桶。 */
  attachmentsBucket?: string;
  /** Host-written downloads, always read-only to the CLI. Assistant mode scopes
   *  this to the owner's bucket; the default is the current bot's host bucket. */
  hostAttachmentsBucket?: string;
  /** 个人助理模式开关。开了之后：① 不授整 bot 的 `session-stores/<appId>`（sessions.db
   *  里存着每个会话最近一条用户输入，不是纯元数据；CLI 走 daemon IPC 解析会话）；② 不给
   *  lark-cli 自己的 appsecret 密文 + 主密钥（拿到就能自己换 tenant token，绕过「bot 身份
   *  默认关」的 IPC 闸）；③ 真 BOT_HOME 的 `send-cred.json` 也**不**放行——它存着明文
   *  larkAppSecret，与 ② 同一个洞。助理模式隐含 sandboxWithholdBotSecret：`botmux send` /
   *  `history` / `quoted` 都经 outbox 由宿主代执行；`list` 要读会话库，仍不可用。 */
  assistantMode?: boolean;
  /** This bot's OWN role-library subtree (`<roleLibraryRoot>/<appId>`) — readWrite.
   *  Optional: absent when the subtree does not exist (bot never used roles) or
   *  when building a non-session policy. See the emission site for why the whole
   *  subtree — not just the active role dir — has to be writable. */
  roleLibrarySubtree?: string;
  /** True when the CLI's data root is redirected into BOT_HOME
   *  (CLAUDE_CONFIG_DIR / CODEX_HOME). False → cliDataPaths are exposed rw. */
  redirectedCliData: boolean;
  /** The CLI's REAL data paths (e.g. ~/.claude, ~/.claude.json, ~/.codex) to
   *  keep readWrite when NOT redirected. Ignored when redirectedCliData. */
  cliDataPaths?: readonly string[];
  /** Adapter auth/login paths kept readWrite (token refresh must persist). */
  authPaths?: readonly string[];
  /** Directories of every executable spawned inside the sandbox (cliBin dir,
   *  node dir, adapter second-stage bins) — exposed readOnly. */
  execPaths?: readonly string[];
  /** Trusted runtime read-only roots (skill/plugin dirs, botmux dist). */
  readonlyRoots?: readonly string[];
  /** Precise read-only roots the ADAPTER has itself resolved and trust-verified
   *  for this spawn (e.g. the materialized Pi turn-boundary extension directory).
   *  Unlike readonlyRoots these are NOT passed through dropAuthority (they are
   *  non-secret code roots already audited end-to-end by the adapter) and are also
   *  appended to finalReadOnlyCarvePaths so the Darwin scratch HOME seal re-opens
   *  them last. Keep this to exact verified directories, never broad parents. */
  verifiedReadonlyRoots?: readonly string[];
  /** When true, a verified-carve/deny conflict is recorded on the returned
   *  policy (`verifiedCarveConflicts`) instead of throwing FsPolicyConfigError.
   *  Used for a PREDICTED persistent reattach, where the rebuilt policy/argv are
   *  unused if the backend attaches to the live pane; the authoritative
   *  fresh-spawn hook re-checks the recorded conflicts and fails closed if the
   *  backend downgrades to a real fresh launch. Default false (throw). */
  deferVerifiedCarveConflict?: boolean;
  /** Read-only roots the daemon generated for THIS session under
   *  sessionDataDir (runtime skill delivery dirs, Pi initial-prompt dir).
   *  Unlike readonlyRoots they are NOT dropped for a no-transport turn, but only
   *  when they pass the containment check in buildFsPolicy (inside
   *  sessionDataDir, with a segment equal to this session's id). Never put
   *  user-configured paths here — those belong in userPaths. */
  sessionOwnedReadonlyRoots?: readonly string[];
  /** User-configured Compiled Wiki read-only roots. Gated against every covering
   *  or covered deny boundary (baseline, botmux home/data, authority roots,
   *  host-only roots, assistant-protected roots, lark-cli keystores, host
   *  bytedcli masks, mandatory/user denies, extra effective wiki deny roots, and
   *  deny regexes) and emitted as readOnly with source 'user' (never 'internal'
   *  / sessionOwnedReadonlyRoots). */
  wikiReadonlyRoots?: readonly string[];
  /** Additional host/session deny roots from the worker's single shared
   *  effective wiki deny snapshot (botmux home/data, loaded bots config,
   *  session denies, protected MCP files, and custom CLI/keystore env roots).
   *  Merged into `wikiDenyRoots` alongside all built-in defense-in-depth roots
   *  so host pointer loading and sandbox policy share identical deny gates. */
  wikiExtraDenyRoots?: readonly string[];
  /** The botmux runtime path: a source/npm checkout directory (dist/ +
   *  node_modules), or the EXACT real executable file of a standalone binary.
   *  Exposed readOnly so the agent's `botmux` CLI and hooks can load. A virtual
   *  /$bunfs path, `/` or the whole home directory is never accepted here. */
  botmuxInstallRoot?: string;
  /** Paths under botmuxInstallRoot that are not part of the code (untracked /
   *  ignored entries of a git checkout: `.env`, bots configs, login state,
   *  `.git`, …; see install-root-masks.ts). Denied as MANDATORY rules unless
   *  the caller itself grants that part of the checkout (a workingDir or user
   *  path at/inside the install root — a bot working ON the checkout). */
  botmuxInstallRootMaskPaths?: readonly string[];
  /** Daemon-mediated relay outbox — readWrite. Linux always; macOS when the
   *  bot withholds its app secret (see `withholdSendCredential`). */
  outbox?: string;
  /** Bot config `sandboxWithholdBotSecret`: deny this bot's own
   *  `<BOT_HOME>/send-cred.json` (plaintext app secret) even though BOT_HOME is
   *  otherwise readWrite. The sandboxed CLI then reaches Lark only through the
   *  host relay. Without it the secret is readable in-sandbox, and anyone who
   *  can steer the agent can mint this bot's tenant token directly. */
  withholdSendCredential?: boolean;
  /** Hosted transport independently denies its signing key even when the
   * optional direct-AppSecret withholding policy is off. */
  hostedTransport?: boolean;
  /** Expose the non-sensitive protected-result index read-only. Host relay is
   * the normal reader; this is the fail-closed fallback when a pane bypasses
   * the outbox marker and directly uses its readable bot credential. */
  protectedResults?: boolean;
  /** Extra writable roots (resolved TMPDIR, admin extras). */
  extraWritePaths?: readonly string[];
  /** Per-bot user config (bots.json sandboxPaths) — highest precedence. */
  userPaths?: FsPolicyUserPaths;
  /** Per-adapter exact service-credential files. They are mandatory read-only
   *  for normal turns, but no-transport turns suppress entries inside Feishu
   *  authority roots before merge. Kept separate from mandatoryReadOnlyPaths:
   *  capability/attestation/MCP grants in that channel may legitimately live
   *  under botmux authority roots and must not be filtered wholesale. */
  serviceCredentialReadOnlyPaths?: readonly string[];
  /** Host-owned boundaries that user policy may not override. */
  mandatoryDenyPaths?: readonly string[];
  /** Host-only authority roots. Every allow path at or below one of these is
   *  suppressed before longest-prefix merging, then the root is denied. */
  hostOnlyDenyPaths?: readonly string[];
  /** Strict credential ceilings: no descendant allow from ANY source survives. */
  protectedDenyPaths?: readonly string[];
  /** Trusted executable ceilings: descendants can never acquire write access. */
  protectedReadOnlyPaths?: readonly string[];
  mandatoryDenyRegexes?: readonly string[];
  mandatoryReadOnlyPaths?: readonly string[];
  net?: boolean;
  /** Seatbelt write-allow regex passthrough (see FsPolicy.writeRegexes). */
  writeRegexes?: readonly string[];
  /** FALSE = a no-Lark-transport session (core-only apiOnly bot or HTTP virtual
   *  chat). Generic read-isolation is NOT a credential boundary: it still grants
   *  the bot's own lark-cli identity readWrite AND, when workingDir defaults to
   *  `~`, re-opens $HOME (incl. bots.json + sibling BOT_HOMEs) readWrite. When
   *  false, buildFsPolicy freezes the botmux authority ROOTS (configured + default
   *  `~/.botmux`, `~/.lark-cli(-bots)`, macOS lark-cli store) as WHOLE-DIR denies,
   *  withholds this bot's own lark-cli identity / keystore carve-out, and
   *  FAIL-CLOSES any caller allow path (workingDir / userPaths / readonlyRoots)
   *  that would fall inside an authority root — dropped BEFORE merge so a deeper
   *  grant can't re-open the deny (deepest-prefix-wins). The model CLI's own
   *  authPaths (`~/.codex` etc.) are NOT Feishu creds and stay granted readWrite.
   *  Absent/true = normal behavior. */
  larkTransportEnabled?: boolean;
  /** Worker-verified managed tool binding. Grants only this session's read-only
   * wrapper/binding subtree; never the bot keystore or chat transport. */
  larkToolIdentityEnabled?: boolean;
  /** Host-proven cold ByteCLI broker: command code only, even without IM transport. */
  bytedcliBrokerEnabled?: boolean;
  /** The SECOND botmux root to deny (transport sessions: as the botmux-root
   *  ceiling; no-transport: as an authority root), when the
   *  daemon runs with a custom SESSION_DATA_DIR so `configuredBotmuxHome`
   *  (= dirname(dataDir), passed as `botmuxHome`) differs from the default
   *  `~/.botmux`. BOTH must be denied wholesale — the default root still holds
   *  the live `.dashboard-secret` HMAC + bots.json even when the data dir moved
   *  (codex P1: custom SESSION_DATA_DIR leaked the default `~/.botmux`). Ignored
   *  when equal to `botmuxHome`. MUST be canonical + host-frozen (never derived
   *  from agent-controllable env). */
  defaultBotmuxHome?: string;
  /** Whether `botmuxHome` (dirname of the data dir) is a real botmux home —
   *  false for a degenerate parent such as $HOME or / (SESSION_DATA_DIR=$HOME/data
   *  or /data), decided by the worker with plausibleConfiguredBotmuxHome. Transport
   *  sessions then deny only `<botmuxHome>/bots` + the data dir instead of the
   *  whole parent. Absent = true. */
  botmuxHomePlausible?: boolean;
  /** The ACTUAL loaded bots-config path, frozen by the daemon
   *  (`getLoadedConfigPath()`), NOT guessed from BOTS_CONFIG env by the worker.
   *  Transport sessions deny it by exact path. For no-transport turns:
   *  When it lives INSIDE a frozen authority root the parent mask already covers
   *  it (no extra rule needed). When it lives OUTSIDE every authority root,
   *  buildFsPolicy THROWS {@link FsPolicyConfigError} — a no-transport turn must
   *  not silently mask an arbitrary parent dir (`/tmp`, `/etc`, a project root),
   *  which would break the core CLI (codex P1). Absent = default `~/.botmux/bots.json`. */
  loadedBotsConfigPath?: string;
  /** LINUX ONLY: the CANONICAL lark-cli data store dir that holds EVERY bot's
   *  `appsecret_<appId>.enc` + the shared `master.key` (the Linux analogue of the
   *  macOS `~/Library/Application Support/lark-cli` keystore). lark-cli resolves it
   *  to `${LARKSUITE_CLI_DATA_DIR}/lark-cli` (when that env var is ABSOLUTE) else
   *  `$HOME/.local/share/lark-cli` — it does NOT consult XDG_DATA_HOME (verified by
   *  strace on v1.0.76). So it is NOT purely a function of homeDir. The worker
   *  resolves it from the FROZEN host env (`resolveLarkCliLinuxStoreDir`) and
   *  canonicalizes it (this fn stays pure — it must never read env). Under the
   *  baseline `ro(~/.local/share)` grant the whole store is otherwise exposed
   *  read-only → a sandboxed bot could read its SIBLINGS' ciphertext + the shared
   *  master key and impersonate them (the pre-refactor cross-bot leak macOS already
   *  closes). buildFsPolicy DENIES the store and, for a transport-enabled turn,
   *  re-opens ONLY this bot's own `master.key` + `appsecret_<currentAppId>.enc`
   *  read-only at a deeper path (longest-prefix-wins), mirroring the darwin carve-out.
   *  A no-transport turn freezes it as an authority root with NO carve-out. Absent on
   *  Linux → falls back to the default `${homeDir}/.local/share/lark-cli` (correct
   *  whenever LARKSUITE_CLI_DATA_DIR is unset/relative — the common case — and still
   *  protective otherwise). Ignored on darwin. */
  larkCliLinuxStore?: string;
  /** 默认 Linux 密钥库的物理路径，包含 ~/.local/share 等祖先的 symlink 偏移。 */
  larkCliLinuxDefaultStore?: string;
  /** Mask host owner's bytedcli / ByteCloud / Meego credential stores (notably
   *  `~/.local/share/bytedcli/data`, which is otherwise exposed read-only via
   *  `commonHomeBaseline`'s `ro(~/.local/share)` on both Linux and macOS) when
   *  `triggerUserAuth` governs `bytecloud` and/or `meego`. Wrapped trigger-user
   *  calls use their own per-session scratch `$HOME` or host broker and never
   *  read the host directory. Absent / false leaves host paths untouched. */
  maskHostBytedcliCredentials?: boolean | HostBytedcliMaskOptions;
  /** Worker-resolved existing native paths whose realpath stays on an approved
   *  data-root alias. Pure policy tests may omit this to use lexical candidates. */
  hostBytedcliNativeReadOnlyPaths?: readonly string[];
  /** Optional pure realpath resolver for canonicalizing userPaths grants in the policy layer. */
  resolveRealPath?: (path: string) => string | undefined;
}

/** Bun's compiled single-file module graph is process-private. These paths do
 *  not exist on the host and must never become sandbox mounts or Seatbelt rules. */
export function isBunVirtualFsPath(p: string): boolean {
  return p === '/$bunfs' || p.startsWith('/$bunfs/');
}

/** Normalize: require absolute, collapse `//` and `/./`, strip trailing slashes,
 *  reject `..` segments, and drop Bun's process-private virtual filesystem.
 *  Returns null for anything unusable (silently-dropped relative paths are a
 *  fail-open trap — callers log dropped entries). */
export function normalizeFsPath(p: string): string | null {
  return normalizeFsPathInternal(p, false);
}

/** Normalize a DENY/mask target. A virtual path is never a host bind SOURCE
 *  (an allow rule would crash bwrap on ENOENT), but a deny is compiled to a
 *  tmpfs/empty-dir mask whose DESTINATION may be virtual; dropping it would
 *  silently delete a security rule. */
export function normalizeFsDenyPath(p: string): string | null {
  return normalizeFsPathInternal(p, true);
}

function normalizeFsPathInternal(p: string, permitVirtual: boolean): string | null {
  if (!p || typeof p !== 'string' || !p.startsWith('/')) return null;
  if (p.includes('\0') || p.includes('\r') || p.includes('\n')) return null;
  const out: string[] = [];
  for (const seg of p.split('/')) {
    if (seg === '..') return null;
    if (seg === '' || seg === '.') continue;
    out.push(seg);
  }
  const normalized = '/' + out.join('/');
  if (!permitVirtual && isBunVirtualFsPath(normalized)) return null;
  return normalized;
}

/** Path depth for emission ordering ('/' = 0, '/a' = 1, '/a/b' = 2 …). */
function pathDepth(p: string): number {
  if (p === '/') return 0;
  return p.split('/').length - 1;
}

/** Is `p` equal to or an ancestor of `child`? (both normalized) */
export function coversPath(p: string, child: string): boolean {
  if (p === child) return true;
  const prefix = p === '/' ? '/' : `${p}/`;
  return child.startsWith(prefix);
}

/** Existing directories between a writable rule root and a protected leaf.
 * Linux turns these into same-access self-bind mountpoints (rename → EBUSY);
 * Seatbelt pins the same chain with file-write-unlink. No access level changes. */
function writableAncestorChain(root: string, leaf: string, includeRoot: boolean): string[] {
  const result: string[] = includeRoot ? [root] : [];
  let current = leaf;
  while (current !== root && coversPath(root, current) && current !== '/') {
    result.push(current);
    const slash = current.lastIndexOf('/');
    current = slash <= 0 ? '/' : current.slice(0, slash);
  }
  return current === root ? result : [];
}

/**
 * Which adapter `authPaths` survive a CLI-data redirect into BOT_HOME.
 *
 * When a bot redirects its CLI data (CLAUDE_CONFIG_DIR/CODEX_HOME → BOT_HOME),
 * the adapter's REAL host data dir is rehomed: the isolated copy under BOT_HOME
 * is what the CLI reads/writes, and the host dir is denied-by-default (its
 * exposure was the whole point of read isolation). Any authPath that lives
 * INSIDE such a rehomed host root is therefore either (a) redundant — its
 * BOT_HOME equivalent is provisioned + covered readWrite by the botHome rule
 * (claude `.credentials.json`), or (b) an active leak we must NOT expose (codex's
 * whole `~/.codex`: history.jsonl, sessions/, state_*.sqlite). Both are dropped.
 *
 * But authPaths that live OUTSIDE every rehomed root are external login sources
 * the redirect does NOT rehome — e.g. Seed/Relay's `~/.local/share/bytedcli` SSO
 * dir (bytedcli login reuse). Dropping those regresses login (a fresh BOT_HOME /
 * expired token cold-start would have no credential source). They MUST survive.
 *
 * NOTE this is a SUPPRESSION-vs-KEEP decision only. A path inside a rehomed root
 * whose BOT_HOME copy is NOT provisioned (e.g. `<dataDir>/byted-cloud-auth.json`
 * — never seeded, and never the redirected read location since the CLI resolves
 * it under $CLAUDE_CONFIG_DIR=BOT_HOME) is still dropped: keeping the host path
 * would not help the redirected read anyway. Provisioning such files into
 * BOT_HOME is a separate concern (see provisionIsolatedBotHome), orthogonal to
 * closing the host-dir leak this filter exists for.
 *
 * @param authPaths     adapter authPaths, already `~`-expanded + normalized absolute
 * @param rehomedRoots  host data roots being redirected to BOT_HOME, normalized
 *                      (claude family: the host claudeDataDir; codex: `~/.codex`)
 */
export function authPathsSurvivingCliDataRedirect(
  authPaths: readonly string[],
  rehomedRoots: readonly string[],
): string[] {
  const roots = rehomedRoots.map(normalizeFsPath).filter((r): r is string => !!r);
  return authPaths.filter((raw) => {
    const p = normalizeFsPath(raw);
    if (!p) return false;
    // Keep iff NOT inside any rehomed host root.
    return !roots.some((root) => coversPath(root, p));
  });
}

/**
 * The COMPLETE authPaths the fs-policy should expose for a (possibly redirecting)
 * adapter. This is the single source of truth the worker calls — extracted so the
 * worker's call site and the tests exercise the SAME code, not a re-implementation
 * (a test that recomputes the rule would stay green if the worker stopped calling
 * this, which is exactly the wiring blind spot this avoids).
 *
 * - not redirected → expose the adapter's declared authPaths verbatim.
 * - redirected     → drop the ones inside a rehomed host data root
 *                    (authPathsSurvivingCliDataRedirect), keeping data-root-external
 *                    login sources (Seed/Relay bytedcli SSO).
 *
 * rehomedHostRoots is assembled from the adapter's ORIGINAL host data dir
 * (claude family) + the codex host root when applicable — passed in by the worker
 * (it owns `~`-expansion / existence-filter / canonicalization); this fn is pure.
 */
export function resolveRedirectedAdapterAuthPaths(input: {
  declaredAuthPaths: readonly string[];
  willRedirectCliData: boolean;
  rehomedHostRoots: readonly string[];
}): string[] {
  if (!input.willRedirectCliData) return [...input.declaredAuthPaths];
  return authPathsSurvivingCliDataRedirect(input.declaredAuthPaths, input.rehomedHostRoots);
}

const SOURCE_RANK: Record<FsRuleSource, number> = {
  baseline: 0,
  adapter: 1,
  internal: 2,
  user: 3,
  mandatory: 4,
};
const RESTRICTIVENESS: Record<FsAccess, number> = { readWrite: 0, readOnly: 1, deny: 2 };

/**
 * Merge candidate rules into the final ordered list:
 *  - normalize paths, drop unusable entries
 *  - dedupe same-path conflicts: higher source rank wins (user > internal >
 *    adapter > baseline); tie → the MORE RESTRICTIVE access wins (deny >
 *    readOnly > readWrite) so a duplicated entry can never widen access
 *  - sort shallow→deep (stable within a depth) — the emission order both
 *    compilers rely on for longest-prefix-wins
 */
export function mergeFsRules(candidates: readonly FsRule[]): FsRule[] {
  const byPath = new Map<string, FsRule>();
  for (const c of candidates) {
    // Deny rules may target Bun's virtual FS (compiled to a mask destination);
    // allow rules on a virtual path are unusable bind sources and are dropped.
    const path = c.access === 'deny' ? normalizeFsDenyPath(c.path) : normalizeFsPath(c.path);
    if (!path) continue;
    const rule: FsRule = { path, access: c.access, source: c.source };
    const prev = byPath.get(path);
    if (!prev) { byPath.set(path, rule); continue; }
    const rankNew = SOURCE_RANK[rule.source], rankOld = SOURCE_RANK[prev.source];
    if (rankNew > rankOld) { byPath.set(path, rule); continue; }
    if (rankNew === rankOld && RESTRICTIVENESS[rule.access] > RESTRICTIVENESS[prev.access]) {
      byPath.set(path, rule);
    }
  }
  return [...byPath.values()].sort((a, b) => pathDepth(a.path) - pathDepth(b.path) || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

/**
 * The effective access for `path` under `rules`: the DEEPEST rule whose path
 * covers it; no match → 'none' (inaccessible). This one function IS the policy
 * semantics — the dashboard path tester and the unit tests both call it, and
 * both compilers are tested to agree with it.
 */
export function accessForPath(rules: readonly FsRule[], path: string): { access: FsAccess | 'none'; rule?: FsRule } {
  const p = normalizeFsPath(path);
  if (!p) return { access: 'none' };
  let best: FsRule | undefined;
  for (const r of rules) {
    if (!coversPath(r.path, p)) continue;
    if (!best || pathDepth(r.path) > pathDepth(best.path)) best = r;
  }
  return best ? { access: best.access, rule: best } : { access: 'none' };
}

/**
 * Find last-emitted read carves that OVERLAP an explicit deny ceiling
 * (operator `sandboxPaths.deny`, mandatory, or protected credential roots).
 * Overlap is BIDIRECTIONAL:
 *  - the deny is an ancestor of (or equal to) the carve: the carve allow would
 *    pierce the deny ceiling;
 *  - the deny is a DESCENDANT of the carve: the whole-subtree carve allow,
 *    emitted last, would re-open a path the operator explicitly denied inside
 *    the carve root (e.g. carve `…/extensions`, deny `…/extensions/private`).
 *
 * Seatbelt applies the LAST matching rule and the Darwin scratch profile emits
 * `finalReadOnlyCarvePaths` AFTER the stage-5 denies, so either shape would let
 * the carve override the deny. Callers must fail closed on the conflict or make
 * the deny win at emission.
 *
 * The broad INTERNAL authority/HOME seal is deliberately NOT passed as
 * `denyRoots` — these verified carves exist to be the narrow, trust-checked
 * exception through that seal (e.g. the hash-named Pi extension under
 * `~/.botmux`). Only deliberate operator/mandatory/protected denies count.
 */
export function findCarveDenyConflicts(
  carveRoots: readonly string[],
  denyRoots: readonly string[],
): { carve: string; deny: string }[] {
  const normalizedDenies = [...new Set(
    denyRoots.map(p => normalizeFsPath(p)).filter((p): p is string => p !== null),
  )];
  const conflicts: { carve: string; deny: string }[] = [];
  const seen = new Set<string>();
  for (const rawCarve of carveRoots) {
    const carve = normalizeFsPath(rawCarve);
    if (!carve) continue;
    const deny = normalizedDenies.find(root => coversPath(root, carve) || coversPath(carve, root));
    if (deny && !seen.has(`${carve}\u0000${deny}`)) {
      seen.add(`${carve}\u0000${deny}`);
      conflicts.push({ carve, deny });
    }
  }
  return conflicts;
}

// ───────────────────────────── baseline presets ──────────────────────────────

/** Home-relative entries shared by both platforms. Existence-filtered by the
 *  worker before compiling (a missing path has nothing to protect or expose). */
function commonHomeBaseline(h: string): FsRule[] {
  const ro = (p: string): FsRule => ({ path: p, access: 'readOnly', source: 'baseline' });
  const rw = (p: string): FsRule => ({ path: p, access: 'readWrite', source: 'baseline' });
  const deny = (p: string): FsRule => ({ path: p, access: 'deny', source: 'baseline' });
  return [
    // Shell/env init read by non-interactive subshells (the Bash tool sources
    // .zshenv — botmux's lark-cli identity mapping lives there) + git identity.
    ro(`${h}/.zshenv`), ro(`${h}/.zprofile`), ro(`${h}/.zshrc`),
    ro(`${h}/.profile`), ro(`${h}/.bashrc`), ro(`${h}/.bash_profile`),
    ro(`${h}/.gitconfig`), ro(`${h}/.config/git`), ro(`${h}/.gitignore_global`), ro(`${h}/.gitattributes`),
    // Language toolchains / version managers / package caches commonly under
    // $HOME (read+exec so python/perl/ruby/rust/go/node/java built or managed
    // there just work — the deny-by-default read posture would otherwise hide a
    // pyenv python or a cargo-built binary). READ-ONLY: the agent runs them, it
    // doesn't need to mutate the toolchain. Credential files that live INSIDE a
    // few of these (crates.io / rubygems / maven tokens) are re-denied DEEPER
    // below so longest-prefix keeps them secret.
    ro(`${h}/.fnm`), ro(`${h}/.nvm`), ro(`${h}/.volta`), ro(`${h}/.npm-global`),
    ro(`${h}/.nodenv`), ro(`${h}/.yarn`), ro(`${h}/.pnpm`), ro(`${h}/.bun`), ro(`${h}/.deno`),
    ro(`${h}/.pyenv`), ro(`${h}/Library/Python`), ro(`${h}/.local/lib`), ro(`${h}/.pipx`),
    ro(`${h}/.rbenv`), ro(`${h}/.rvm`), ro(`${h}/.gem`), ro(`${h}/perl5`), ro(`${h}/.cpanm`), ro(`${h}/.cpan`),
    ro(`${h}/.cargo`), ro(`${h}/.rustup`),
    ro(`${h}/go`), ro(`${h}/.gvm`), ro(`${h}/.goenv`),
    ro(`${h}/.sdkman`), ro(`${h}/.jenv`), ro(`${h}/.m2`), ro(`${h}/.gradle`),
    ro(`${h}/.asdf`), ro(`${h}/.mise`), ro(`${h}/.plenv`),
    ro(`${h}/.opam`), ro(`${h}/.ghcup`), ro(`${h}/.stack`), ro(`${h}/.nimble`), ro(`${h}/.pub-cache`),
    ro(`${h}/.local/share`), ro(`${h}/.local/bin`),
    // Toolchain credential files sitting inside the read-allowed dirs above —
    // re-denied deeper (registry/publish tokens, maven server passwords).
    deny(`${h}/.cargo/credentials`), deny(`${h}/.cargo/credentials.toml`),
    deny(`${h}/.gem/credentials`),
    deny(`${h}/.m2/settings.xml`), deny(`${h}/.m2/settings-security.xml`),
    deny(`${h}/.gradle/gradle.properties`),
    // Scratch/caches every CLI + spawned tool needs.
    rw(`${h}/.cache`), rw(`${h}/.npm`), rw(`${h}/.local/state`),
    // The daemon-written botmux wrapper (head of PATH) + skill plugin dir.
    ro(`${h}/.botmux/bin`), ro(`${h}/.botmux/claude-plugin`), ro(`${h}/.botmux/cursor-plugin`),
    // Dedicated lead-only guard plugin (skills/lead-only-guard.ts), claude-code only.
    // Must stay readable inside the sandbox: an invisible --plugin-dir makes Claude skip
    // the hook entirely (not even onFailure fires), silently leaving Bash unrestricted.
    ro(`${h}/.botmux/claude-plugin-lead-only`),
    // Their workflow-node-session copies (skills/workflow-node-plugin-dir.ts).
    ro(`${h}/.botmux/claude-plugin-workflow-node`), ro(`${h}/.botmux/cursor-plugin-workflow-node`),
    // Installed-plugin registry. Secret-free BY CONTRACT: `assertPublicPluginRegistry`
    // refuses to persist a record carrying `command`/`env`/`url`/`headers`, and a
    // plugin's real MCP descriptor lives in its own `private/mcp.json` — which stays
    // denied with the rest of `~/.botmux`. Without this hole a sandboxed bot cannot
    // answer "which plugins am I running": `botmux plugin list` EPERMs before it reads
    // anything, because the registry read serializes on a lock file next to the
    // registry (`plugins-registry.json.lock`) under a deny-by-default `~/.botmux`.
    // Read-only is the whole grant — install/enable stay host-side operations.
    ro(`${h}/.botmux/plugins-registry.json`),
    // Crown jewels — most are already unreachable via deny-by-default; these
    // explicit denies guard the ones that could fall under an allowed tree
    // (workingDir = $HOME, a broad user readOnly, …). Defence-in-depth.
    deny(`${h}/.ssh`), deny(`${h}/.aws`), deny(`${h}/.azure`), deny(`${h}/.gnupg`),
    deny(`${h}/.netrc`), deny(`${h}/.config/gh`), deny(`${h}/.config/glab-cli`),
    deny(`${h}/.config/gcloud`), deny(`${h}/.config/op`), deny(`${h}/.config/1Password`),
    deny(`${h}/.1password`), deny(`${h}/.password-store`), deny(`${h}/.git-credentials`),
    deny(`${h}/.npmrc`), deny(`${h}/.pypirc`), deny(`${h}/.docker/config.json`), deny(`${h}/.kube`),
    // Claude-fork credential roots are cross-CLI secrets: the owning adapter may
    // re-open its exact auth/data paths at a deeper rule, but a Compiled Wiki or
    // another CLI must never inherit the whole host root.
    deny(`${h}/.relay`), deny(`${h}/.seed`), deny(`${h}/.claude-runtime`),
    deny(`${h}/.lark-cli`),
  ];
}

function darwinBaseline(h: string): FsRule[] {
  const ro = (p: string): FsRule => ({ path: p, access: 'readOnly', source: 'baseline' });
  const rw = (p: string): FsRule => ({ path: p, access: 'readWrite', source: 'baseline' });
  const deny = (p: string): FsRule => ({ path: p, access: 'deny', source: 'baseline' });
  return [
    ...commonHomeBaseline(h),
    // System: dyld/frameworks/toolchain — broad readOnly + surgical deny holes.
    ro('/System'), ro('/usr'), ro('/bin'), ro('/sbin'), ro('/Library'), ro('/opt'),
    // Apple Xcode bundle: on Macs where xcode-select points at Xcode instead of
    // CommandLineTools, /usr/bin/{git,python3,clang,xcrun} shims load libraries
    // under Contents/Developer and Contents/SharedFrameworks (e.g. libxcrun.dylib).
    // Existence-filtered by the worker when Xcode is absent; /Applications itself
    // receives only literal traversal metadata so sibling apps stay hidden.
    ro('/Applications/Xcode.app'),
    ro('/private/etc'),
    ro('/private/var/select'),   // /var/select/sh
    ro('/private/var/db/timezone'),
    ro('/private/var/run'),      // resolv.conf
    deny('/Library/Keychains'),
    // Scratch: macOS per-user TMPDIR root + tmp family + devices.
    rw('/dev'), rw('/private/tmp'), rw('/private/var/tmp'), rw('/private/var/folders'),
    // ~/Library: CLIs need broad read (fonts/prefs/frameworks caches) and write
    // into Caches + Application Support — with the secret stores denied DEEPER
    // (longest-prefix beats the rw grant).
    ro(`${h}/Library`),
    rw(`${h}/Library/Caches`),
    rw(`${h}/Library/Application Support`),
    rw(`${h}/Library/Logs`),
    deny(`${h}/Library/Keychains`),
    // lark-cli's key store holds EVERY bot's app-secret ciphertext + master key
    // (the known pre-refactor leak — see design doc §2.4). Deny the dir; the
    // bot's OWN send path uses send-cred.json in BOT_HOME, not this store.
    deny(`${h}/Library/Application Support/lark-cli`),
  ];
}

function linuxBaseline(h: string): FsRule[] {
  const ro = (p: string): FsRule => ({ path: p, access: 'readOnly', source: 'baseline' });
  const rw = (p: string): FsRule => ({ path: p, access: 'readWrite', source: 'baseline' });
  return [
    ...commonHomeBaseline(h),
    // Toolchain + config. /bin,/lib*… on usrmerge distros are symlinks — the
    // bwrap compiler replicates them (see CompileBwrapOpts.symlinks); on
    // non-usrmerge hosts the worker passes them as existing dirs instead.
    ro('/usr'), ro('/etc'), ro('/opt'),
    // /run is a fresh tmpfs (compiler primitive); fnm/nvm farms under /run are
    // re-exposed via ctx.execPaths. /tmp,/dev/shm,/var/tmp fresh tmpfs; /dev,
    // /proc via bwrap primitives — all emitted by the compiler, not rules.
    rw(`${h}/.cache`), rw(`${h}/.npm`),
  ];
}

/** Host credential trees the baseline preset DENIES for `homeDir` (crown jewels:
 *  ~/.ssh, ~/.aws, ~/.netrc, toolchain tokens, ~/.lark-cli, macOS keychains …).
 *  Exported so daemon-side code that COPIES host content into a sandbox-readable
 *  place (session skill snapshots, core/skills/snapshot.ts) refuses the very same
 *  trees — one source of truth for "what is a host secret". Pure. */
export function baselineDeniedHostPaths(platform: 'darwin' | 'linux', homeDir: string): string[] {
  const base = platform === 'darwin' ? darwinBaseline(homeDir) : linuxBaseline(homeDir);
  return base.filter(rule => rule.access === 'deny').map(rule => rule.path);
}

// ───────────────────────────── policy assembly ───────────────────────────────

/**
 * A no-transport (apiOnly / HTTP-virtual) session whose layout cannot be safely
 * confined — e.g. an external `BOTS_CONFIG` sitting outside every botmux
 * authority root, or a `workingDir` that IS a Feishu-authority root. buildFsPolicy
 * throws this instead of silently masking an arbitrary parent dir (which would
 * hide `/tmp`/`/etc`/a project root and brick the core CLI) or silently dropping
 * the working dir. The worker turns it into a hard spawn-abort with a diagnostic —
 * fail-closed, never fail-open (codex P1). Carries `.kind` so callers/tests can
 * branch without string-matching the message. */
export class FsPolicyConfigError extends Error {
  readonly kind:
    | 'external-bots-config'
    | 'working-dir-is-authority'
    | 'working-dir-in-botmux-home'
    | 'working-dir-is-host-only'
    | 'bots-config-in-carveout'
    | 'invalid-sandbox-home'
    | 'sandbox-path-bun-virtual-fs'
    | 'verified-root-deny-conflict';
  constructor(kind: FsPolicyConfigError['kind'], message: string) {
    super(message);
    this.name = 'FsPolicyConfigError';
    this.kind = kind;
  }
}

/**
 * The Linux lark-cli keystore dir. lark-cli stores keys at
 * `${LARKSUITE_CLI_DATA_DIR}/lark-cli` (absolute) else `$HOME/.local/share/lark-cli`.
 * The worker resolves the real (env-aware, cleaned) path via
 * resolveLarkCliLinuxStoreDir + a nearest-existing-ancestor canonicalize, passing
 * it as `override`; when absent this falls back to the default under homeDir. PURE
 * — never reads env (that would break single-testability). Exported so the worker's
 * real assembly and the unit matrix share ONE resolver.
 *
 * `override` is expected to already be lexically clean (resolveLarkCliLinuxStoreDir
 * Cleans it); a defensive normalizeFsPath still rejects a `..`-bearing value — but
 * that must NEVER silently fall back to the default store (the pitfall this guards: the
 * default gets denied while the real `..`-cleaned store lark-cli reads stays exposed).
 * So a non-null-but-unnormalizable override returns null → the caller (buildFsPolicy)
 * emits NO Linux carve-out, and the store stays denied-by-default rather than
 * mis-anchored. In practice the worker always Cleans first, so this path is defensive.
 */
export function larkCliLinuxStorePath(homeDir: string, override?: string): string | null {
  if (override) return normalizeFsPath(override); // may be null → no carve-out (never silent default fallback)
  return normalizeFsPath(`${homeDir}/.local/share/lark-cli`);
}

/**
 * The CANONICAL lark-cli data root to pin into the sandbox child as
 * LARKSUITE_CLI_DATA_DIR, given the fully-canonical keystore dir the policy protects
 * (`canonStore` = worker's larkCliLinuxStore, leaf symlinks already followed). The
 * in-sandbox lark-cli opens `<pin>/lark-cli`, so the pin must be `dirname(canonStore)`
 * — but that is same-source with the policy-protected store ONLY when the canonical
 * store's basename is still `lark-cli` (the common case, incl. a symlink that resolves
 * to another dir also named `lark-cli`). If the `lark-cli` leaf was a symlink to a
 * DIFFERENTLY-named dir (basename !== 'lark-cli'), `<dirname>/lark-cli` would NOT equal
 * canonStore, so pinning it would point the child at an unbound/foreign path. There is
 * no leak either way (the policy denies the real store, and both candidate stores are
 * locked), so return null → the worker pins nothing and the child falls back to the
 * default store (also locked). Pure + total. (handles the symlinked keystore leaf case.)
 */
export function larkCliChildDataRoot(canonStore: string | null | undefined): string | null {
  const s = canonStore ? normalizeFsPath(canonStore) : null;
  if (!s || s === '/') return null;
  const lastSlash = s.lastIndexOf('/');
  const base = s.slice(lastSlash + 1);
  if (base !== 'lark-cli') return null; // symlinked-leaf to a different name → degrade safely
  return s.slice(0, lastSlash) || '/';
}

/** 普通飞书会话可读本 bot 的密钥，也允许 wrapper 在宿主未指定数据根时选用已授权的目录。 */
export function allowsLarkCliOwnKeys(ctx: Pick<FsPolicyContext, 'larkTransportEnabled' | 'withholdSendCredential' | 'assistantMode'>): boolean {
  return ctx.larkTransportEnabled !== false && ctx.withholdSendCredential !== true && ctx.assistantMode !== true;
}

/** 只决定子进程的环境变量。文件策略始终独立保护默认库和宿主选中的库。 */
export function resolveSandboxLarkCliDataDirPin({
  rawEnvDataDir, canonicalStore, sandboxHome, allowDefaultUnset,
}: {
  rawEnvDataDir: string | undefined;
  canonicalStore: string | null | undefined;
  sandboxHome: string;
  allowDefaultUnset: boolean;
}): { mode: 'set'; path: string } | { mode: 'unset'; reason: 'default-unset' | 'non-lark-cli-leaf' } {
  const normalizedHome = normalizeFsPath(sandboxHome);
  const defaultDataRoot = normalizedHome ? `${normalizedHome === '/' ? '' : normalizedHome}/.local/share` : null;
  const root = larkCliChildDataRoot(canonicalStore);
  if (root === null) {
    if (!allowDefaultUnset) {
      if (defaultDataRoot === null) {
        throw new FsPolicyConfigError(
          'invalid-sandbox-home',
          `restricted session cannot pin lark-cli data dir: invalid sandboxHome ${JSON.stringify(sandboxHome)}`,
        );
      }
      return { mode: 'set', path: defaultDataRoot };
    }
    return { mode: 'unset', reason: 'non-lark-cli-leaf' };
  }
  const rawUnset = rawEnvDataDir === undefined || rawEnvDataDir === '';
  if (allowDefaultUnset && rawUnset && defaultDataRoot !== null && root === defaultDataRoot) {
    return { mode: 'unset', reason: 'default-unset' };
  }
  return { mode: 'set', path: root };
}

/** 同时覆盖默认库的字面路径、物理目标和宿主选中的库。 */
function linuxLarkCliStores(ctx: Pick<FsPolicyContext, 'homeDir' | 'larkCliLinuxStore' | 'larkCliLinuxDefaultStore'>): Set<string> {
  return new Set([
    larkCliLinuxStorePath(ctx.homeDir),
    larkCliLinuxStorePath(ctx.homeDir, ctx.larkCliLinuxDefaultStore),
    larkCliLinuxStorePath(ctx.homeDir, ctx.larkCliLinuxStore),
  ].filter((path): path is string => path !== null));
}

/**
 * Lexically clean an ABSOLUTE POSIX path the way Go's `filepath.Clean` does
 * (resolve `.`/`..` segments, collapse `//`, drop trailing `/`, clamp `..` at root)
 * — WITHOUT touching the filesystem. Returns null for a non-absolute input or one
 * containing NUL / control chars (lark-cli's `SafeEnvDirPath` rejects those). This
 * mirrors lark-cli's own env-path handling so the policy anchors the SAME dir the
 * in-sandbox CLI will open (a `..`-bearing `LARKSUITE_CLI_DATA_DIR` is
 * Clean'd by lark-cli to a real store, but an un-cleaned policy path was rejected by
 * normalizeFsPath and silently fell back to the default — leaving the real store
 * exposed). Pure + total.
 */
export function cleanPosixAbsPath(p: string): string | null {
  if (!p || typeof p !== 'string' || !p.startsWith('/')) return null;
  // Reject control chars (0x00–0x1F, 0x7F) — lark-cli's validator treats them as
  // invalid → falls back to $HOME; matching keeps policy == CLI.
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f]/.test(p)) return null;
  const out: string[] = [];
  for (const seg of p.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') { out.pop(); continue; } // clamp at root (Go filepath.Clean semantics)
    out.push(seg);
  }
  return '/' + out.join('/');
}

/**
 * Meego-owned state below bytedcli's shared data directory. The default and
 * `dcar` spellings are the only tenants accepted by botmux's governed wrapper.
 * Login-challenge directories are Meego-owned as a whole. Shared non-secret
 * metadata is handled separately below.
 */
const HOST_MEEGO_DATA_RELATIVE_PATHS = [
  'meego_config.json',
  'meego_auth.json',
  'meego_auth.dcar.json',
  'meego_mcp_token.json',
  'meego_mcp_client.json',
  'meego_session.json',
  'meego_session.dcar.json',
  'meego_project_keys.json',
  'meego_project_keys.dcar.json',
  'meego_login_challenges',
  'feishu_login_challenges',
  'feishu_session.json',
] as const;

// Native Meego additionally needs this shared, non-credential username/uid
// cache. It is NOT a Meego-owned secret: Meego-only governance must leave it
// readable for native ByteCloud too. Both capabilities governed seals it with
// the data root because no native consumer remains.
const HOST_NATIVE_MEEGO_DATA_RELATIVE_PATHS = [
  ...HOST_MEEGO_DATA_RELATIVE_PATHS,
  'userinfo.json',
] as const;

/**
 * Compute the host credential boundary for bytedcli's SHARED data directory.
 *
 * ByteCloud SSO/JWT files include open-ended host/site suffixes (`jwt.<host>.json`,
 * `jwt_override.<host>.json`, …). A static filename list would silently expose a
 * credential created after spawn, so a governed ByteCloud keeps the whole data
 * root as a mandatory deny ceiling. When Meego is native, ONLY the exact
 * Meego-owned paths above are re-opened read-only; no ByteCloud path or unknown
 * future file is carved back out. When Meego alone is governed there is no data
 * root deny at all: its own subpaths are denied and every ByteCloud-native file
 * (including dynamic JWT names) keeps the previous readable behaviour.
 *
 * `userinfo.json` is the one intentional shared non-secret exception. In
 * contrast `sso_session*.json` stays behind the ByteCloud ceiling and
 * `feishu_session.json` is Meego's GoAPI cookie session, not a shared file.
 */
export function hostBytedcliCredentialMask(
  homeDir: string,
  mask: boolean | HostBytedcliMaskOptions | undefined,
): HostBytedcliCredentialMask {
  const empty = { denyPaths: [], nativeReadOnlyPaths: [], nativeReadOnlyRoots: [] };
  if (!mask) return empty;
  const bytecloud = mask === true || mask.bytecloud === true;
  const meego = mask === true || mask.meego === true;
  if (!bytecloud && !meego) return empty;
  const home = normalizeFsPath(homeDir);
  if (!home) return empty;
  const options = typeof mask === 'object' ? mask : {};
  const safeAliases = (values: readonly string[] | undefined): string[] => (values ?? [])
    .map(normalizeFsPath)
    .filter((p): p is string => !!p && p !== '/' && p !== home && !coversPath(p, home));
  const homes = [...new Set([home, ...safeAliases(options.homePaths)])];
  const dataRoots = [...new Set([
    ...homes.map(h => `${h}/.local/share/bytedcli/data`),
    ...safeAliases(options.extraPaths),
  ])];
  const configRoots = [...new Set([
    ...homes.map(h => `${h}/.config/bytedcli`),
    ...safeAliases(options.configPaths),
  ])];
  const deny = new Set<string>();
  if (bytecloud) {
    for (const root of dataRoots) deny.add(root);
    for (const root of configRoots) deny.add(root);
    for (const h of homes) {
      deny.add(`${h}/.config/codebase`);
      deny.add(`${h}/.codebase`);
      deny.add(`${h}/.bits`);
      deny.add(`${h}/.bits-cli`);
      deny.add(`${h}/.config/bitscli`);
    }
  } else if (meego) {
    for (const root of dataRoots) {
      for (const rel of HOST_MEEGO_DATA_RELATIVE_PATHS) deny.add(`${root}/${rel}`);
    }
  }
  if (meego) for (const h of homes) deny.add(`${h}/.meegle`);
  const nativeReadOnlyRoots = bytecloud && !meego ? dataRoots : [];
  const nativeReadOnlyPaths = nativeReadOnlyRoots.flatMap(root =>
    HOST_NATIVE_MEEGO_DATA_RELATIVE_PATHS.map(rel => `${root}/${rel}`));
  return { denyPaths: [...deny], nativeReadOnlyPaths, nativeReadOnlyRoots };
}

/** Back-compatible deny-only projection used by the scratch/macOS channels. */
export function hostBytedcliCredentialPaths(
  homeDir: string,
  mask: boolean | HostBytedcliMaskOptions | undefined,
): string[] {
  return hostBytedcliCredentialMask(homeDir, mask).denyPaths;
}

/**
 * Keep native carves below the feature's OWN deny roots, but never below any
 * other denied ancestor. Callers canonicalize all three inputs together first.
 */
export function hostBytedcliNativeCarvesForDenyPaths(
  nativePaths: readonly string[],
  ownDenyPaths: readonly string[],
  allDenyPaths: readonly string[],
): string[] {
  const own = new Set(ownDenyPaths.map(normalizeFsPath).filter((p): p is string => !!p));
  return [...new Set(nativePaths.map(normalizeFsPath).filter((p): p is string => !!p))]
    .filter(path => !allDenyPaths.some(deny => {
      const normalized = normalizeFsPath(deny);
      return normalized && !own.has(normalized) && coversPath(normalized, path);
    }));
}

/**
 * Resolve native exceptions without allowing a planted file symlink to turn a
 * Meego carve into a ByteCloud-secret bind. A candidate is accepted only when
 * its realpath equals the same relative file below a CANONICAL approved data
 * root. Both the lexical candidate and its validated realpath are returned so
 * symlinked data roots keep working in bwrap and the macOS clone-home mirror.
 */
export function existingHostBytedcliNativeReadOnlyPaths(
  homeDir: string,
  mask: boolean | HostBytedcliMaskOptions | undefined,
  io: {
    canonicalRoot: (path: string) => string;
    existingRealpath: (path: string) => string | undefined;
  },
): string[] {
  const plan = hostBytedcliCredentialMask(homeDir, mask);
  if (!plan.nativeReadOnlyPaths.length) return [];
  const expected = new Set<string>();
  for (const root of plan.nativeReadOnlyRoots) {
    try {
      const canonical = normalizeFsPath(io.canonicalRoot(root));
      if (!canonical) continue;
      for (const rel of HOST_NATIVE_MEEGO_DATA_RELATIVE_PATHS) expected.add(`${canonical}/${rel}`);
    } catch { /* an unresolvable root cannot safely authorize native files */ }
  }
  const out = new Set<string>();
  for (const candidate of plan.nativeReadOnlyPaths) {
    try {
      const real = normalizeFsPath(io.existingRealpath(candidate) ?? '');
      if (real && expected.has(real)) {
        out.add(candidate);
        out.add(real);
      }
    } catch { /* absent or unsafe: no carve */ }
  }
  return [...out];
}

/**
 * Resolve the lark-cli Linux store dir BEFORE canonicalization, replicating
 * lark-cli's OWN resolution (`internal/keychain/keychain_other.go::StorageDir` +
 * `SafeEnvDirPath`, verified by strace against v1.0.76): the keystore dir is
 * `<clean(LARKSUITE_CLI_DATA_DIR)>/lark-cli` when `LARKSUITE_CLI_DATA_DIR` is a VALID
 * ABSOLUTE path (lexically Cleaned — `..`/`.`/`//` resolved, control chars rejected),
 * else `$HOME/.local/share/lark-cli`. lark-cli does NOT consult `XDG_DATA_HOME` for
 * the keystore at all (strace: setting it has zero effect), and it IGNORES a relative
 * / tilde / empty / control-char `LARKSUITE_CLI_DATA_DIR` (spec-invalid → falls back
 * to $HOME). PURE (exported so the "absolute-cleaned / relative-ignored / unset /
 * `..`-cleaned / control-char-rejected" matrix is unit-locked against strace).
 *
 * CRITICAL: the `..` Clean must happen HERE, lexically, so the returned
 * path is already normalized (no `..`) — otherwise the worker's realpath throws on a
 * not-yet-existent store leaf, keeps the raw `..` path, normalizeFsPath rejects it,
 * and the policy silently anchors the DEFAULT store while lark-cli (which Cleans)
 * opens the real one → the real store stays exposed.
 *
 * worker 对默认库和宿主指定库分别解析最近的物理祖先，再交给文件策略。
 * 子进程是否需要固定数据根由 resolveSandboxLarkCliDataDirPin 决定。
 */
export function resolveLarkCliLinuxStoreDir(rawDataDir: string | undefined, homeDir: string): string {
  const cleaned = rawDataDir ? cleanPosixAbsPath(rawDataDir) : null;
  const base = cleaned ?? `${homeDir}/.local/share`;
  // Strip a trailing slash so a root base ('/') doesn't yield '//lark-cli' (the only
  // case that produces one — cleanPosixAbsPath returns '/' when all segments pop).
  return `${base === '/' ? '' : base}/lark-cli`;
}

/**
 * Compute the frozen Feishu-authority roots for a no-transport turn. PURE +
 * exported so the worker's real path assembly and the unit matrix lock the SAME
 * provenance logic (codex P2: prior tests hand-fed roots and never touched this).
 *
 *  - ALWAYS freezes BOTH the configured botmux root (`botmuxHome` = dirname of the
 *    data dir) AND the canonical default `~/.botmux` — a custom SESSION_DATA_DIR
 *    moves the data dir but the default root still holds the live `.dashboard-secret`
 *    HMAC + bots.json, so denying only one leaves the sibling-daemon escalation
 *    open (codex P1).
 *  - freezes the lark-cli identity/key stores: bare `~/.lark-cli` (repo marks it
 *    sensitive), `~/.lark-cli-bots`, macOS lark-cli store, AND the Linux lark-cli
 *    keystore (`$HOME/.local/share/lark-cli` or `<LARKSUITE_CLI_DATA_DIR>/lark-cli` — every bot's
 *    appsecret ciphertext + the shared master key; on Linux a no-transport turn
 *    must get NO carve-out into it, unlike the transport-enabled own-key carve-out).
 *  - the loaded bots-config path: OUTSIDE every root → THROW here (fail-closed);
 *    never mask its parent dir. Being INSIDE a root is necessary but NOT
 *    sufficient — a deeper trusted carve-out (own BOT_HOME / bin / attachments /
 *    outbox) can re-open it via deepest-prefix-wins, so buildFsPolicy ALSO runs a
 *    post-merge `accessForPath` self-check that the config + its dirname resolve
 *    to `deny`, else throws `bots-config-in-carveout` (codex P1).
 */
export function computeNoTransportAuthorityRoots(input: {
  platform: 'darwin' | 'linux';
  homeDir: string;
  botmuxHome: string;
  defaultBotmuxHome?: string;
  loadedBotsConfigPath?: string;
  larkCliLinuxStore?: string;
  larkCliLinuxDefaultStore?: string;
}): string[] {
  const roots = [...new Set([
    input.botmuxHome,
    ...(input.defaultBotmuxHome ? [input.defaultBotmuxHome] : []),
    `${input.homeDir}/.lark-cli`,
    `${input.homeDir}/.lark-cli-bots`,
    `${input.homeDir}/Library/Application Support/lark-cli`,
    // Linux keystore — BOTH candidate stores frozen (no own-key carve-out; transport-only).
    // lark-cli opens either `<resolved>/lark-cli` (custom LARKSUITE_CLI_DATA_DIR accepted) or
    // the default `$HOME/.local/share/lark-cli` (rejected/unset); a no-transport turn must
    // deny WHICHEVER, without depending on matching lark-cli's env-value validator.
    // LINUX-ONLY: macOS lark-cli uses the `Library/Application Support/lark-cli` store above,
    // NOT `~/.local/share/lark-cli`. Freezing the Linux paths on darwin is NOT a no-op — it
    // adds an authority root that would change darwin behavior (e.g. a no-transport
    // workingDir=~/.local/share/lark-cli would newly fail `working-dir-is-authority`). So
    // gate strictly on platform to keep darwin byte-identical to pre-refactor.
    ...(input.platform === 'linux' ? linuxLarkCliStores(input) : []),
  ])].map(normalizeFsPath).filter((r): r is string => !!r);
  const cfg = input.loadedBotsConfigPath ? normalizeFsPath(input.loadedBotsConfigPath) : null;
  if (cfg && !roots.some(root => coversPath(root, cfg))) {
    throw new FsPolicyConfigError(
      'external-bots-config',
      `no-transport session refuses an external bots-config at ${cfg}: it lives outside every `
      + `botmux authority root (${roots.join(', ')}). A no-transport turn cannot safely mask its `
      + `parent directory (would hide arbitrary host paths like /tmp or /etc); move the config `
      + `under ~/.botmux or a dedicated data-dir root.`,
    );
  }
  return roots;
}

/**
 * Build the unified FsPolicy: baseline preset (platform) + adapter-declared
 * paths + botmux-internal injections + user sandboxPaths (highest precedence).
 * Pure — the worker canonicalizes and existence-filters all ctx paths first.
 */
export function buildFsPolicy(ctx: FsPolicyContext): FsPolicy {
  // A Bun virtual-FS deny cannot be materialised by the host sandbox: the path
  // has no host target and, under a read-write host ancestor, bwrap would
  // create it on the host (EACCES for an unprivileged daemon, a host-root
  // mountpoint for root). Reject it explicitly at the config boundary instead
  // of silently dropping the security rule or half-preserving it into the
  // host mask lifecycle. Virtual ALLOW entries are still dropped below (they
  // can never be a bind source).
  for (const denied of ctx.userPaths?.deny ?? []) {
    const normalizedDenied = normalizeFsDenyPath(denied);
    if (normalizedDenied && isBunVirtualFsPath(normalizedDenied)) {
      throw new FsPolicyConfigError(
        'sandbox-path-bun-virtual-fs',
        `sandbox deny path ${denied} is inside Bun's private virtual filesystem (/$bunfs), which does not exist on the host and cannot be masked by the file sandbox; remove it from sandboxPaths.deny`,
      );
    }
  }
  const canonicalizeUserPaths = (paths: readonly string[] | undefined, keepOriginal = false): string[] | undefined => {
    if (!paths) return undefined;
    if (!ctx.resolveRealPath) return [...paths];
    const out: string[] = [];
    for (const p of paths) {
      const normalized = normalizeFsPath(p);
      if (!normalized) { out.push(p); continue; }
      const resolved = ctx.resolveRealPath(normalized);
      const canonical = resolved ? normalizeFsPath(resolved) : null;
      if (keepOriginal) out.push(p);
      if (canonical && (!keepOriginal || canonical !== normalized)) out.push(canonical);
      else if (!keepOriginal) out.push(p);
    }
    return out;
  };
  const resolvedUserPaths = ctx.userPaths ? {
    readWrite: canonicalizeUserPaths(ctx.userPaths.readWrite),
    readOnly: canonicalizeUserPaths(ctx.userPaths.readOnly),
    deny: canonicalizeUserPaths(ctx.userPaths.deny, true),
  } : undefined;
  const candidates: FsRule[] = [];
  // The install grant is a narrow runtime surface, never a fallback host root.
  // A compiled binary contributes its exact executable file; a source/npm install
  // contributes its checkout directory. `/`, $HOME and Bun's virtual filesystem
  // are never valid install grants (normalizeFsPath already rejects the latter).
  const normalizedPolicyHome = normalizeFsPath(ctx.homeDir);
  const normalizedInstallRoot = ctx.botmuxInstallRoot ? normalizeFsPath(ctx.botmuxInstallRoot) : null;
  const installRootPath = normalizedInstallRoot && normalizedInstallRoot !== '/'
    && normalizedInstallRoot !== normalizedPolicyHome ? normalizedInstallRoot : null;
  // A strict trusted installation cannot be developed in-place. Its non-code
  // secrets stay host-only even when cwd lies inside it; deeper grants cannot
  // inherit the legacy checkout-development exception below.
  const strictInstallRoot = installRootPath;
  const strictInstallMasks = strictInstallRoot && (ctx.protectedReadOnlyPaths ?? []).some(root => {
    const normalized = normalizeFsPath(root);
    return normalized !== null && coversPath(normalized, strictInstallRoot);
  }) ? (ctx.botmuxInstallRootMaskPaths ?? []).filter(path => {
    const normalized = normalizeFsPath(path);
    return normalized !== null && normalized !== strictInstallRoot && coversPath(strictInstallRoot, normalized);
  }) : [];
  const defaultHomeNorm = ctx.defaultBotmuxHome ? normalizeFsPath(ctx.defaultBotmuxHome) : null;
  const hostOnlyDataDirs = [...new Set([
    normalizeFsPath(ctx.sessionDataDir),
    ...(defaultHomeNorm ? [defaultHomeNorm === '/' ? '/data' : `${defaultHomeNorm}/data`] : []),
  ].filter((p): p is string => p !== null))];
  const hostOnlyRoots = [...new Set([
    ...hostOnlyDataDirs.flatMap(dir => [
      `${dir}/link-refs`, `${dir}/session-turns`, `${dir}/bytedcli-strict`, `${dir}/lark-document-delivery-v1`,
    ]),
    ...(ctx.hostOnlyDenyPaths ?? []),
    ...(ctx.protectedDenyPaths ?? []),
    ...strictInstallMasks,
  ]
    .map(normalizeFsPath)
    .filter((p): p is string => p !== null))];
  const suppressedHostOnlyPaths: string[] = [];
  const insideHostOnlyRoot = (p: string): boolean => hostOnlyRoots.some(root => coversPath(root, p));
  const push = (paths: readonly string[] | undefined, access: FsAccess, source: FsRuleSource) => {
    for (const p of paths ?? []) {
      const normalized = normalizeFsPath(p);
      if (access !== 'deny' && normalized && insideHostOnlyRoot(normalized)) {
        suppressedHostOnlyPaths.push(normalized);
        continue;
      }
      candidates.push({ path: p, access, source });
    }
  };

  const hostOnlyWorkingDir = normalizeFsPath(ctx.workingDir);
  if (hostOnlyWorkingDir && insideHostOnlyRoot(hostOnlyWorkingDir)) {
    throw new FsPolicyConfigError(
      'working-dir-is-host-only',
      `sandbox refuses workingDir ${hostOnlyWorkingDir}: it is inside daemon-owned host-only root `
      + `${hostOnlyRoots.join(', ')}`,
    );
  }

  // No-Lark-transport credential profile: a core-only (apiOnly) bot or HTTP
  // virtual session must never be handed any Feishu credential, even under a
  // wide workingDir=~ grant. When false we (a) suppress every Feishu-cred grant
  // below and (b) append MANDATORY denies for those paths so longest-prefix deny
  // beats any broad readWrite that would otherwise re-expose them.
  const larkTransport = ctx.larkTransportEnabled !== false;

  // No-Lark-transport authority roots (whole dirs, not exact files). A grant that
  // falls INSIDE one of these (workingDir=~, hostile user sandboxPaths, external
  // readonlyRoots) must be FAIL-CLOSED — dropped before it enters the rule set —
  // so a deeper allow can't re-open the authority deny (deepest-prefix wins).
  // The bot's OWN BOT_HOME is the sole exception (re-allowed deeper, minus
  // send-cred). Model-CLI authPaths live outside these roots and are unaffected.
  // computeNoTransportAuthorityRoots freezes BOTH the configured + default botmux
  // roots and THROWS on an external bots-config (fail-closed, never silent-mask).
  const authorityRoots = larkTransport ? [] : computeNoTransportAuthorityRoots({
    platform: ctx.platform,
    homeDir: ctx.homeDir,
    botmuxHome: ctx.botmuxHome,
    defaultBotmuxHome: ctx.defaultBotmuxHome,
    loadedBotsConfigPath: ctx.loadedBotsConfigPath,
    larkCliLinuxStore: ctx.larkCliLinuxStore,
    larkCliLinuxDefaultStore: ctx.larkCliLinuxDefaultStore,
  });
  // A path is authority-restricted when SOME authority root covers it — EXCEPT the
  // bot's own BOT_HOME carve-out (legitimately re-allowed deeper, minus send-cred).
  // That exception is scoped PER-ROOT: it fires only for a root that is an ANCESTOR
  // of BOT_HOME (the botmux root, of which BOT_HOME is a re-allowed subtree). An
  // authority root NESTED INSIDE BOT_HOME — e.g. the lark-cli keystore when a
  // deployment sets LARKSUITE_CLI_DATA_DIR into BOT_HOME so the store resolves to
  // `<BOT_HOME>/lark-cli` — is MORE SPECIFIC than the BOT_HOME carve-out and must
  // STILL restrict, or a deeper hostile user RW under the nested store escapes
  // dropAuthority and re-opens `master.key`/sibling appsecrets. So for
  // each root the BOT_HOME exception applies only when that root is an ancestor of
  // BOT_HOME AND p is inside BOT_HOME; a root at/under BOT_HOME keeps restricting.
  const normalizedBotHome = normalizeFsPath(ctx.botHome);
  const insideAuthority = (p: string): boolean =>
    authorityRoots.some(root =>
      coversPath(root, p) && !(normalizedBotHome !== null && root !== normalizedBotHome && coversPath(root, normalizedBotHome) && coversPath(normalizedBotHome, p)));
  // Dropped caller allow paths are RECORDED so the worker can log the suppression
  // (codex: a silently-dropped grant is a diagnosability hole).
  const suppressedAuthorityPaths: string[] = [];
  const dropAuthority = (paths: readonly string[] | undefined): string[] =>
    (paths ?? []).filter(p => {
      const n = normalizeFsPath(p);
      if (n === null) return false;
      if (insideAuthority(n)) { suppressedAuthorityPaths.push(n); return false; }
      return true;
    });
  const serviceCredentialReadOnlyPaths = dropAuthority(ctx.serviceCredentialReadOnlyPaths);

  // workingDir is the CLI's cwd — it MUST be granted, so we cannot silently drop
  // it. A workingDir that IS (or is inside) a Feishu-authority root — own BOT_HOME
  // excepted — is an unresolvable no-transport layout: fail-closed with a clear
  // config error rather than dropAuthority-then-spawn into an ungranted cwd
  // (codex P1). A workingDir that is merely an ANCESTOR of an authority root
  // (the common `workingDir=~` HTTP-trigger default) is fine — the deeper parent
  // deny masks the nested authority, so it stays granted below.
  if (!larkTransport) {
    const wd = normalizeFsPath(ctx.workingDir);
    if (wd !== null && insideAuthority(wd)) {
      throw new FsPolicyConfigError(
        'working-dir-is-authority',
        `no-transport session refuses workingDir ${wd}: it lives inside a Feishu-authority root `
        + `(${authorityRoots.join(', ')}) that a core-only turn must deny; choose a workingDir `
        + `outside these roots (or the bot's own BOT_HOME).`,
      );
    }
  }

  // Transport-enabled sessions: the botmux roots are a CEILING, not merely
  // "uncovered". With a project workingDir they are unreachable anyway
  // (deny-by-default), but a workingDir (or another broad grant) that is an
  // ANCESTOR of a root — workingDir=~, the default when none is configured —
  // used to re-open the whole tree readWrite: bots.json, .dashboard-secret,
  // sibling BOT_HOMEs and their send-cred.json. The roots are denied as
  // MANDATORY rules below and every legitimate surface (own BOT_HOME, bin,
  // plugin dirs, own session files, …) is re-allowed at a deeper path exactly
  // as in the uncovered case, so the agent sees the same ~/.botmux either way.
  // A workingDir AT or INSIDE a denied region (other than inside its own
  // BOT_HOME) would sit beside or below the deny with nothing left to protect
  // it — refuse that layout instead of half-confining it.
  //
  // `botmuxHome` is dirname(SESSION_DATA_DIR), which is a real botmux home only
  // in the standard / custom-instance layouts. With SESSION_DATA_DIR=$HOME/data
  // or /data it is $HOME or /, and with <checkout>/data it is the install root
  // itself (whose read-only grant a same-path deny would override). For such a
  // degenerate parent the ceiling narrows to the two botmux-owned entries in
  // it: `<parent>/bots` (BOT_HOMEs) and the session data dir. The default
  // `~/.botmux` is a botmux home by definition and always gets the full ceiling.
  const configuredHome = normalizeFsPath(ctx.botmuxHome);
  const defaultHome = ctx.defaultBotmuxHome ? normalizeFsPath(ctx.defaultBotmuxHome) : null;
  const configuredIsHome = configuredHome !== null
    && (configuredHome === defaultHome
      || (ctx.botmuxHomePlausible !== false && configuredHome !== installRootPath));
  const botmuxRoots = larkTransport
    ? [...new Set([configuredIsHome ? configuredHome : null, defaultHome].filter((p): p is string => p !== null))]
    : [];
  // A narrowed entry that contains the default botmux home (a data dir AT
  // $HOME, as some test harnesses set) is not botmux-owned either: denying it
  // would hide the whole home, CLI binaries and auth dirs included. The
  // default home under it keeps its own full ceiling.
  const narrowedBotmuxDenies = larkTransport && configuredHome !== null && !configuredIsHome
    ? [`${configuredHome === '/' ? '' : configuredHome}/bots`, normalizeFsPath(ctx.sessionDataDir)]
      .filter((p): p is string => p !== null
        && !botmuxRoots.some(root => coversPath(root, p))
        && !(defaultHome !== null && coversPath(p, defaultHome)))
    : [];
  if (larkTransport) {
    const wd = normalizeFsPath(ctx.workingDir);
    const ownHome = normalizeFsPath(ctx.botHome);
    const denied = [...botmuxRoots, ...narrowedBotmuxDenies];
    if (wd !== null && denied.some(root => coversPath(root, wd)) && !(ownHome && coversPath(ownHome, wd))) {
      throw new FsPolicyConfigError(
        'working-dir-in-botmux-home',
        `sandbox refuses workingDir ${wd}: it lives inside the botmux data directory `
        + `(${denied.join(', ')}), which holds every bot's credentials; choose a project `
        + `directory outside it (or the bot's own BOT_HOME).`,
      );
    }
  }

  // Hoisted into a named const (vs the upstream inline `candidates.push(...)`)
  // because roleLibAccess() below inspects baseline's DENY entries.
  const baseline = ctx.platform === 'darwin' ? darwinBaseline(ctx.homeDir) : linuxBaseline(ctx.homeDir);
  for (const rule of baseline) push([rule.path], rule.access, rule.source);

  // Adapter-declared surfaces.
  push(ctx.execPaths, 'readOnly', 'adapter');
  // authPaths = the model CLI's OWN login/state surface (~/.codex, ~/.claude
  // credentials, Seed/bytedcli SSO, Antigravity OAuth, OpenCode DB, …) — NOT Feishu.
  // These MUST stay granted even for a no-transport turn, else the CLI can't
  // authenticate and the core functionality breaks. The no-Lark-transport gate
  // only denies Feishu-authority paths (below), never the CLI's own auth.
  push(ctx.authPaths, 'readWrite', 'adapter');
  if (!ctx.redirectedCliData) push(ctx.cliDataPaths, 'readWrite', 'adapter');

  // botmux internals. workingDir/extraWrite/readonlyRoots are FAIL-CLOSED against
  // the authority roots for a no-transport turn (dropAuthority is identity when
  // larkTransport). botHome is always kept — it's the sanctioned carve-out.
  push([...dropAuthority([ctx.workingDir]), ctx.botHome], 'readWrite', 'internal');
  // Own role-library subtree (`~/botmux-roles/<self>`). workingDir alone covers
  // only the ACTIVE role dir, which silently disables the whole role system
  // under sandbox: 「切换角色/有哪些角色」enumerates the sibling role dirs and
  // reads each `.botmux-dir.json`, 「新建角色」writes `users/<openId>/<slug>/`
  // and copies the library-root `_role-protocol.md` into it, and after a switch
  // 「沉淀知识」writes `knowledge/` + `.botmux-dir.json` in the NEW role dir —
  // all of them outside the pre-switch workingDir. readWrite (not readOnly) for
  // that last reason: a read-only grant looks fine through switch+enumerate and
  // only EPERMs later, at the knowledge write.
  // Scoped to `<appId>` on purpose — NOT the shared library root: a sibling
  // bot's roles (and its users' private role dirs) stay denied by construction,
  // so cross-bot read isolation is preserved. (`validateRoleLibraryPath` narrows
  // `botmux role switch` to the same `<root>/<appId>` boundary, so the daemon-side
  // check and this fs-side grant agree — but the fs rule stands on its own: it
  // still holds for a session pointed elsewhere by other means.)
  // …and it never OVERRIDES a covering deny/readOnly. Source rank only settles
  // conflicts on the SAME path — different paths are always decided by depth — so
  // a shallower `deny: ["~/botmux-roles"]` (or `readOnly:`) would otherwise be
  // silently re-opened/upgraded at `<appId>` by this deeper internal rule. An
  // owner who locks the library must get a locked library, not a hole in it:
  //   covering deny (baseline / user / mandatory, path OR mandatory regex) → no rule
  //   covering readOnly (user / mandatoryReadOnly)                         → readOnly
  // A readOnly grant still lets the role system enumerate + switch; only the
  // knowledge write fails — strictly closer to what the owner asked for than
  // either silently upgrading to rw or dropping the rule entirely.
  // Asymmetry on purpose: baseline DENY counts (a ceiling), baseline readOnly does
  // NOT (a floor internal grants are meant to lift — e.g. toolchain dirs).
  // NO-TRANSPORT GATE: a core-only (apiOnly) / HTTP-virtual session has no Feishu
  // sender identity and no business with the role system, so it gets NO grant at
  // all. This is an EXPLICIT gate, not a consequence of dropAuthority /
  // authorityRoots — the role library (`~/botmux-roles`) is deliberately NOT one
  // of the authority roots (those are Feishu-credential dirs), and roleLibAccess
  // reads ctx.mandatoryDenyPaths, not the local authorityRoots list, so the
  // suppression above would never reach it. (This gate only withholds the SPECIAL
  // whole-subtree grant; it does not by itself make the role library unreadable —
  // a no-transport workingDir=~ still covers it via the parent grant. The claim is
  // narrow: "no extra role-library rw is injected for a no-transport turn".)
  const roleLibAccess = (raw: string): FsAccess | null => {
    const p = normalizeFsPath(raw);
    if (!p) return null; // unusable path → no rule (mergeFsRules would drop it anyway)
    const covered = (paths: readonly string[] | undefined) =>
      (paths ?? []).map(normalizeFsPath).some((d) => !!d && coversPath(d, p));
    if (covered([
      ...baseline.filter(r => r.access === 'deny').map(r => r.path),
      ...(resolvedUserPaths?.deny ?? []),
      ...(ctx.mandatoryDenyPaths ?? []),
    ])) return null;
    // Regex denies: Seatbelt emits them after every path allow (deny wins there),
    // but compileToBwrap does not consume denyRegexes at all — Linux has no such
    // backstop, so an rw grant inside a regex-denied tree would simply win. Today
    // mandatoryDenyRegexes only ever point at BOT_HOME credential sidecars, never
    // at the role library; this keeps that from silently becoming a hole.
    // KNOWN BOUNDARY (codex review): this tests the subtree ROOT, which catches
    // ancestor-shaped regexes (the only shape botmux generates) but NOT one that
    // matches only a DESCENDANT (`<subtree>/secret$`) — regex-vs-subtree
    // intersection is not decidable from a prefix. Closing it properly means
    // either emitting a concrete deny path alongside every internal regex, or
    // making compileToBwrap consume denyRegexes (a pre-existing gap that applies
    // to EVERY rw grant — workingDir, botHome, … — not just this one).
    for (const rx of ctx.mandatoryDenyRegexes ?? []) {
      try { if (new RegExp(rx).test(p)) return null; } catch { /* unusable regex: not a grant decision */ }
    }
    if (covered([...(resolvedUserPaths?.readOnly ?? []), ...(ctx.mandatoryReadOnlyPaths ?? [])])) return 'readOnly';
    return 'readWrite';
  };
  const roleLibGrant = larkTransport && ctx.roleLibrarySubtree ? roleLibAccess(ctx.roleLibrarySubtree) : null;
  if (roleLibGrant) push([ctx.roleLibrarySubtree!], roleLibGrant, 'internal');
  push(ctx.outbox ? [ctx.outbox] : [], 'readWrite', 'internal');
  if (ctx.withholdSendCredential) {
    push([`${ctx.botHome}/send-cred.json`], 'deny', 'mandatory');
  }
  if (ctx.withholdSendCredential || ctx.hostedTransport) {
    // Derive from the REAL botmux root, not ctx.botHome: assistant mode grants
    // only a relocated per-owner home while the key stays at the original path.
    // Keeping the path stable also preserves existing hosted chat signatures.
    push([
      `${ctx.botmuxHome}/bots/${ctx.currentAppId}/signed-chat-defaults-key.json`,
    ], 'deny', 'mandatory');
  }
  push(dropAuthority(ctx.extraWritePaths), 'readWrite', 'internal');
  push(dropAuthority(ctx.readonlyRoots), 'readOnly', 'internal');
  // Adapter-resolved + end-to-end trust-verified code roots (the Pi extension
  // dir). Emit directly so a no-transport turn does not drop them; they are exact
  // per-spawn directories, not broad static grants.
  push(ctx.verifiedReadonlyRoots ?? [], 'readOnly', 'internal');
  // Session-owned read-only roots: directories the daemon generated for THIS
  // session under the botmux data dir (runtime skill delivery, Pi's long
  // initial prompt). They carry no Feishu credential, so they skip
  // dropAuthority — a no-transport turn would otherwise drop them and the CLI
  // could not read its own skills / prompt. Defense in depth: a path is exempt
  // only if it sits strictly inside sessionDataDir AND one of its segments is
  // this session's id; anything else falls back to the ordinary readonlyRoots
  // treatment (fail-closed for no-transport).
  const sessionRoot = normalizeFsPath(ctx.sessionDataDir);
  const isSessionOwned = (raw: string): boolean => {
    const p = normalizeFsPath(raw);
    if (!ctx.sessionId || !p || !sessionRoot || p === sessionRoot || !coversPath(sessionRoot, p)) return false;
    return p.slice(sessionRoot.length + 1).split('/').includes(ctx.sessionId);
  };
  const sessionOwned = ctx.sessionOwnedReadonlyRoots ?? [];
  push(sessionOwned.filter(isSessionOwned), 'readOnly', 'internal');
  push(dropAuthority(sessionOwned.filter(p => !isSessionOwned(p))), 'readOnly', 'internal');
  // Own routing metadata (`botmux send` reply routing) — read-only. The store
  // is SQLite in its own per-bot DIRECTORY: the dir grant is deliberate — a
  // single-file bwrap bind pins the inode, and SQLite deletes/recreates
  // -wal/-shm across daemon restarts, so a persistent pane with file binds
  // would keep reading the dead WAL forever. A directory bind resolves names
  // live. Sibling bots' store dirs stay uncovered (deny-by-default).
  //
  if (!ctx.assistantMode) {
    push([
      `${ctx.sessionDataDir}/session-stores/${ctx.currentAppId}`,
    ], 'readOnly', 'internal');
  }
  // 助理模式：sessions.db 与真 BOT_HOME（含 send-cred.json）都不授，见 ctx.assistantMode。
  // Own upload bucket — readWRITE: `botmux quoted` / downloadResources writes the
  // downloaded attachment under attachments/<self>/<messageId>/… (not just reads
  // pre-uploaded files). The worker mkdirs it pre-spawn so it survives the
  // existence-filter and gets bound rw. Siblings' buckets stay uncovered.
  // With sandboxWithholdBotSecret the only writer of this bucket is the host
  // (incoming messages; relayed `quoted` lands in the host-private
  // relay-attachments instead), so the pane gets it read-only. A writable
  // bucket lets the pane swap a message directory for a symlink between the
  // host's validation and its open/rename — a cross-process race no path-based
  // check can close — and a read-only bucket removes that class outright.
  push([ctx.attachmentsBucket ?? `${ctx.sessionDataDir}/attachments/${ctx.currentAppId}`], ctx.withholdSendCredential ? 'readOnly' : 'readWrite', 'internal');
  // Host downloads live outside that writable tree and are always read-only.
  // A separate bind/rule also works on macOS: the CLI cannot rename or replace
  // this host-only source through the shared attachments mount.
  const hostAttachmentsBucket = normalizeFsPath(ctx.hostAttachmentsBucket ?? `${ctx.sessionDataDir}/host-attachments/${ctx.currentAppId}`);
  if (!hostAttachmentsBucket) throw new Error('invalid host attachments bucket');
  push([hostAttachmentsBucket], 'readOnly', 'mandatory');
  if (ctx.protectedResults === true) {
    // bwrap needs a real directory bind; Seatbelt additionally receives the
    // finalReadOnlyPaths rule below. The directory contains metadata only and
    // remains read-only even when the parent data root is denied.
    push([`${ctx.sessionDataDir}/protected-results-v1`], 'readOnly', 'mandatory');
  }
  // Own per-turn hook context（UserPromptSubmit sidecar，#794）——read-only。
  // daemon 在每次提交 user turn 前把 reminder/whiteboard 写到这里；hook 子进程
  // （在沙盒内）按内容指纹读回。worker 预创建目录以通过 existence-filter。
  if (ctx.sessionId) push([`${ctx.sessionDataDir}/prompt-ctx/${ctx.sessionId}`], 'readOnly', 'internal');
  // Trigger-user CLI identity surface (this session ONLY).
  //
  // In the proven model the daemon keeps token material in its own memory and
  // hands it to the wrapper over the loopback process-proof channel, so this
  // directory holds no tokens at all — only the wrapper binaries, shell shims
  // and the active-turn marker. In the single-snapshot model it additionally
  // holds the one per-tool `<tool>.env` file the daemon overwrites each turn.
  //
  // Granted per session directory, never the `cli-identity/` parent: that
  // directory holds every concurrent session's identity surface. A parent
  // grant would let one session read another's — the exact cross-person leak
  // this feature exists to prevent — and it would fail OPEN for sessions
  // created after spawn.
  //
  // Read-only by construction: the daemon writes here, the CLI must never be
  // able to. Writable would let an agent publish its own identity.
  if (ctx.sessionId && larkTransport) {
    push([`${ctx.sessionDataDir}/cli-identity/${ctx.sessionId}.bin`], 'readOnly', 'internal');
    // Numeric revocation metadata only; directory access observes atomic
    // replacement across daemons. Broker sessions already check on the host.
    if (ctx.bytedcliBrokerEnabled !== true) push([`${ctx.homeDir}/.botmux/data/cli-auth-epoch`], 'readOnly', 'internal');
  } else if (ctx.sessionId && ctx.larkToolIdentityEnabled === true) {
    const identity = `${ctx.sessionDataDir}/cli-identity/${ctx.sessionId}.bin`;
    // The no-transport exception carries only the managed bot tool. Do not
    // expose legacy user env/delegation files that may share this identity dir.
    push([`${identity}/lark-cli`, `${identity}/shell`,
      `${identity}/.data/lark-tool-binding.json`, `${identity}/.data/lark-config`], 'readOnly', 'internal');
  }
  if (ctx.sessionId && !larkTransport && ctx.bytedcliBrokerEnabled === true) {
    const identity = `${ctx.sessionDataDir}/cli-identity/${ctx.sessionId}.bin`;
    // These frozen wrappers carry routing hints only. Grant individual files:
    // a legacy identity directory may still contain private user env files.
    push(['bytedcli','codebase','bitscli','bits-cli'].map(command => `${identity}/${command}`), 'readOnly', 'internal');
    // Host-materialized macOS Meego file-store stand-in. Never expose the whole
    // identity directory; this exact non-secret executable is the only addition.
    push([`${identity}/.botmux-no-keychain/security`], 'readOnly', 'internal');
  }
  // Own per-bot lark-cli config (agent-facing lark-cli identity). Withheld from
  // a no-transport turn — it IS this bot's Feishu credential surface.
  if (larkTransport) push([`${ctx.homeDir}/.lark-cli-bots/${ctx.currentAppId}`], 'readWrite', 'internal');

  // ── botmux CLI runtime surface (deny-by-default ALLOW-LIST) ──
  // The agent runs `botmux …` and claude fires SessionStart / AskUserQuestion
  // hooks that exec `node <install>/dist/cli.js …`. They need the install dir +
  // a SMALL set of ~/.botmux files. We do NOT expose ~/.botmux wholesale: it
  // holds live credentials (config.json's voice accessKey/secretKey/apiKey, .env,
  // data/webhook-master.key + webhook-secrets.json) and other bots' private
  // content (data/schedules.json prompts+routing, sibling sessions/identities/
  // send-creds, connectors/federations/…). A readOnly umbrella + deny-list is
  // the fragile "expose-then-blocklist" pattern this refactor exists to kill —
  // and it fails OPEN for files created after spawn. So allow-list ONLY what the
  // CLI/hooks genuinely read; everything else (incl. future files + all creds)
  // stays denied by construction. (Verified against codex review 2026-07-16.)
  const bh = ctx.botmuxHome, sd = ctx.sessionDataDir, app = ctx.currentAppId;
  push(installRootPath ? [installRootPath] : [], 'readOnly', 'internal');
  push([
    `${bh}/.data-dir`,          // resolves DATA_DIR location
    `${bh}/.dashboard-port`,    // dashboard port (owner term-link; harmless port int)
    `${bh}/bin`,                // the daemon-written `botmux` wrapper (head of PATH)
    `${bh}/claude-plugin`,      // skill/plugin dir (claude --plugin-dir); no secrets
    `${bh}/claude-plugin-lead-only`, // lead-only PreToolUse guard (lead-only-guard.ts); invisible dir = guard silently not loaded
    `${bh}/cursor-plugin`,      // skill/plugin dir (cursor --plugin-dir); no secrets
    `${bh}/omp-plugin`,         // skill/plugin dir (omp --plugin-dir); no secrets
    `${bh}/pi-skills`,          // skill dir (pi --skill); no secrets
    // NOTE: the degenerate SESSION_DATA_DIR=/data fallback root
    // (<sd>/pi-skills/extensions) is NOT granted as a broad static directory:
    // an unconditional grant would bind a pre-planted symlink at <sd>/pi-skills
    // (and expose its target) for every CLI even when the fallback is unused.
    // The pi/omp adapter instead declares only the concretely selected + verified
    // extension directory via CliAdapter.sandboxReadonlyPaths (per-spawn, file/dir
    // pinned to the path the trust chain accepted).
    // Workflow-node-session copies of the four dirs above (same skills minus
    // the withheld ones; skills/workflow-node-plugin-dir.ts); no secrets.
    `${bh}/claude-plugin-workflow-node`,
    `${bh}/cursor-plugin-workflow-node`,
    `${bh}/omp-plugin-workflow-node`,
    `${bh}/pi-skills-workflow-node`,
    `${bh}/lark-scopes.json`,   // static scope catalog (Feishu full manifest; historical path)
    `${bh}/lark-scopes.lark.json`, // Lark international filtered import manifest (brand-split file)
    // dashboard-daemons (sibling IPC port table) is the discovery half of the
    // trusted-host escalation — a no-transport turn must NOT get it (paired with
    // .dashboard-secret it lets an agent reach sibling daemons). Granted only for
    // transport-enabled bots; for no-transport it stays denied by the authority root.
    ...(larkTransport ? [`${sd}/dashboard-daemons`] : []),
    `${sd}/bots-info.json`,     // bot display names / avatars for <available_bots> + recipient rendering
    `${sd}/bot-openids-${app}.json`,  // OWN routing cross-ref (sibling ones stay denied)
    // own session-stores/<self> + attachments/<self> already pushed above (readOnly)
  ], 'readOnly', 'internal');
  // turn-sends: the CLI APPENDS its OWN dedup marker to
  // `turn-sends/<sessionId>.jsonl` (write, not read). Grant the SINGLE file, not
  // the whole directory: a directory-wide readWrite let session A rewrite
  // session B's `<B>.jsonl` marker (corrupting B's send-dedup → dropped/duplicate
  // replies). The exact-file grant confines each session to its own marker. The
  // worker PRE-CREATES this file before spawn so it survives the existence
  // filter and bwrap can bind it (bwrap cannot bind a nonexistent source).
  if (ctx.sessionId) push([`${sd}/turn-sends/${ctx.sessionId}.jsonl`], 'readWrite', 'internal');
  // ready-signal 诊断轨迹（dsh-tui wrapper 插件在沙盒内 append）：同 turn-sends 形态，
  // 只授本会话的**单个文件**（路径常量见 services/ready-signal-log.ts，此处按本模块的
  // "no imports / pure" 约定内联）。append-only + 写满时 in-place 截断（保 inode），所以
  // 单文件 bind 有效；worker 预创建文件与父目录（bwrap 不能 bind 不存在的源）。共享根与
  // 兄弟会话保持 deny-by-default —— 这份轨迹含会话标识与派发结果，不该跨会话可读可写。
  if (ctx.sessionId) push([`${sd}/ready-signal/${ctx.sessionId}.log`], 'readWrite', 'internal');
  // Cursor stop hook appends only its own usage journal (no sibling writes).
  if (ctx.sessionId) push([`${sd}/cursor-usage/${ctx.sessionId}.jsonl`], 'readWrite', 'internal');
  // statusline: `botmux statusline` (Claude's statusLine.command, run INSIDE the
  // sandbox) atomically writes `statusline/<sessionId>/latest.json`. Atomic
  // write = tmp + rename in the parent dir, so a single-file grant (as for
  // turn-sends) cannot work — grant the per-session DIRECTORY instead. Still
  // session-scoped: sibling sessions' dirs are not exposed. The worker
  // pre-creates the dir so bwrap has a bind source.
  if (ctx.sessionId) push([`${sd}/statusline/${ctx.sessionId}`], 'readWrite', 'internal');
  // turn-send-ledger: `botmux send` keeps its per-turn final-answer fence in
  // `turn-send-ledger/<sessionId>/<hash>.json` (atomic tmp+rename plus a
  // sibling `.lock`), so — like statusline — grant the per-session DIRECTORY.
  // Never the shared root: it holds every session's fence, and write access
  // there would let one session forge "final already sent" for another (its
  // answer is then refused) or delete a record (its retry then duplicates).
  // The worker pre-creates the dir so bwrap has a bind source.
  if (ctx.sessionId) push([`${sd}/turn-send-ledger/${ctx.sessionId}`], 'readWrite', 'internal');
  // Host-frozen scheduled output recipients, readable only by this session.
  if (ctx.sessionId) push([`${sd}/schedule-result-routes/${ctx.sessionId}`], 'readOnly', 'internal');
  // (schedules: stored PER BOT inside each BOT_HOME — the owner's dir is
  // already readWrite above and siblings' stores are denied by construction,
  // so the old shared data/schedules.json grant (and the cross-bot task-prompt
  // exposure it had to accept) is gone. The RMW sibling lock lives in the same
  // rw dir, so sandboxed `botmux schedule` mutations work on both platforms.)
  const withheldLarkStores = new Set<string>();
  // macOS lark-cli key store carve-out. The baseline DENIES the whole
  // `~/Library/Application Support/lark-cli` dir (it holds EVERY bot's appsecret
  // ciphertext + the master key — the pre-refactor cross-bot leak). But this bot
  // needs its OWN appsecret + the master key to decrypt it and authenticate
  // (verified: without these `lark-cli auth scopes` fails "keychain Get failed …
  // operation not permitted"). Re-allow ONLY those two, read-only, at a DEEPER
  // path than the deny so longest-prefix-wins. Siblings' `appsecret_*.enc` and
  // user tokens stay denied → the master key alone can't decrypt what it can't
  // read (verified: sibling ciphertext still DENIED).
  // withholdSendCredential: the own appsecret + master key ARE the app secret
  // (decryptable), so the carve-out stays closed and the store stays denied.
  // 密钥库密封条件：显式 withhold（#3649）或助理模式。生产链路上助理模式隐含
  // withhold（worker 传 withholdSendCredential=true），但 buildFsPolicy 是纯函数、
  // 两个入参独立，assistantMode 单独为 true 时也必须 deny（不依赖调用方传对 withhold）。
  const sealLarkKeyStore = !allowsLarkCliOwnKeys(ctx);
  if (ctx.platform === 'darwin' && (larkTransport || ctx.withholdSendCredential || ctx.assistantMode)) {
    const larkStore = `${ctx.homeDir}/Library/Application Support/lark-cli`;
    if (sealLarkKeyStore) {
      withheldLarkStores.add(larkStore);
      // Both levels are mandatory: the baseline store deny alone loses to a
      // same-path internal workingDir/user grant, while a deeper exact-key
      // grant would re-open the parent store deny.
      push([
        larkStore,
        `${larkStore}/master.key.file`,
        `${larkStore}/appsecret_${ctx.currentAppId}.enc`,
      ], 'deny', 'mandatory');
    } else {
      push([`${larkStore}/master.key.file`, `${larkStore}/appsecret_${ctx.currentAppId}.enc`], 'readOnly', 'internal');
    }
  }
  // LINUX lark-cli key store — SAME cross-bot leak, SAME carve-out (was missing).
  // lark-cli on Linux writes keys to `<LARKSUITE_CLI_DATA_DIR>/lark-cli` (when that env
  // var is a valid absolute path) else `$HOME/.local/share/lark-cli` — NOT the per-bot
  // `.lark-cli-bots/<self>` dir (that only holds config.json; secrets land in the shared
  // data store — verified on lark-cli 1.0.56/1.0.76). The linuxBaseline `ro(~/.local/share)`
  // grant exposed EVERY bot's `appsecret_*.enc` + the shared `master.key` read-only to any
  // sandboxed bot — a cross-bot impersonation hole macOS already closed. Mirror the darwin
  // fix: DENY the whole store (deeper than `~/.local/share` so longest-prefix wins), then
  // re-open ONLY this bot's own `master.key` (Linux name — NOT darwin's `master.key.file`)
  // + `appsecret_<self>.enc` read-only at a deeper path.
  //
  // TWO candidate stores, BOTH locked (lark-cli's env-value validator —
  // control chars / bidi / BOM rejection — is not perfectly replicable, so we do NOT try
  // to predict WHICH store it picks). lark-cli opens EITHER `<clean(env)>/lark-cli` (value
  // accepted) OR the default `$HOME/.local/share/lark-cli` (value rejected/unset/relative).
  // Denying both + carving own keys in both means: whichever lark-cli opens, siblings +
  // master stay denied (no leak) and this bot's own keys are readable (auth works) — with
  // ZERO dependence on matching lark-cli's char validator. Deduped when equal (common case:
  // no custom LARKSUITE_CLI_DATA_DIR → resolved == default → one store). `deny` tagged
  // `mandatory` (not `baseline` like darwin's): see the rank-collision note in the loop.
  // No-transport denies both stores wholesale via authorityRoots and gets NO carve-out.
  if (ctx.platform === 'linux' && (larkTransport || ctx.withholdSendCredential || ctx.assistantMode)) {
    for (const larkStore of linuxLarkCliStores(ctx)) {
      // `mandatory` (not `baseline`): if a deployment wires the store onto BOT_HOME
      // itself (store === botHome — e.g. appId 'lark-cli' + LARKSUITE_CLI_DATA_DIR=<botmuxHome>/bots),
      // the internal BOT_HOME readWrite grant lands on the SAME path and would otherwise
      // outrank this deny by source rank (internal 2 > baseline 0), re-opening the whole
      // keystore rw. mandatory (4) keeps the ceiling; the deeper own-key carve-outs still win by depth.
      if (!sealLarkKeyStore) {
        push([larkStore], 'deny', 'mandatory');
        push([`${larkStore}/master.key`, `${larkStore}/appsecret_${ctx.currentAppId}.enc`], 'readOnly', 'internal');
      } else {
        withheldLarkStores.add(larkStore);
        // The mandatory parent is not enough: a user grant that names one of
        // these exact files is deeper and would otherwise re-open the secret.
        push([
          larkStore,
          `${larkStore}/master.key`,
          `${larkStore}/appsecret_${ctx.currentAppId}.enc`,
        ], 'deny', 'mandatory');
      }
    }
  }

  // Host bytedcli / ByteCloud / Meego credential stores. A governed ByteCloud
  // seals the shared data root to cover dynamic SSO/JWT filenames. Exact native
  // Meego files are the ONLY deeper read-only exceptions; a governed Meego has
  // no exception. Meego-only governance denies its own files without touching
  // native ByteCloud's data/config trees.
  const hostBytedcliMask = hostBytedcliCredentialMask(ctx.homeDir, ctx.maskHostBytedcliCredentials);
  const maskedHostBytedcliRoots = hostBytedcliMask.denyPaths;
  const nativeHostBytedcliCandidates = new Set(hostBytedcliMask.nativeReadOnlyPaths);
  const nativeHostBytedcliPaths = ctx.bytedcliBrokerEnabled ? [] : [...new Set(
    (ctx.hostBytedcliNativeReadOnlyPaths ?? hostBytedcliMask.nativeReadOnlyPaths)
      .map(normalizeFsPath)
      .filter((p): p is string => !!p && nativeHostBytedcliCandidates.has(p)),
  )];
  if (maskedHostBytedcliRoots.length) {
    push(maskedHostBytedcliRoots, 'deny', 'mandatory');
  }
  if (nativeHostBytedcliPaths.length) {
    push(nativeHostBytedcliPaths, 'readOnly', 'mandatory');
  }

  // User config — highest precedence.
  // User config — highest precedence, but readWrite/readOnly grants are
  // FAIL-CLOSED against the authority roots for a no-transport turn (a hostile
  // `sandboxPaths.readWrite ~/.lark-cli-bots/<self>` must not re-open the deny).
  // User DENY entries are always kept (they only tighten).
  push(dropAuthority(resolvedUserPaths?.readWrite), 'readWrite', 'user');
  push(dropAuthority(resolvedUserPaths?.readOnly), 'readOnly', 'user');
  push(resolvedUserPaths?.deny, 'deny', 'user');
  push(ctx.mandatoryDenyPaths, 'deny', 'mandatory');
  // Botmux-root ceiling for transport sessions (see botmuxRoots above). The
  // loaded bots config is denied by exact path too: BOTS_CONFIG may point
  // outside the roots (e.g. into the botmux checkout or a project dir).
  push(botmuxRoots, 'deny', 'mandatory');
  push(narrowedBotmuxDenies, 'deny', 'mandatory');
  if (larkTransport && ctx.loadedBotsConfigPath) push([ctx.loadedBotsConfigPath], 'deny', 'mandatory');
  // Non-code entries of the install root. The read-only install-root grant
  // exists only so the CLI can load dist/ + node_modules/; it must not expose
  // what a developer keeps beside the code. Only a workingDir AT or INSIDE the
  // install root lifts the masks under it (that bot is working on the checkout
  // itself); a sandboxPaths grant of the checkout, or any ancestor grant, does
  // not — it means "let the agent read this tree", not "develop botmux".
  const installRoot = installRootPath;
  if (installRoot && ctx.botmuxInstallRootMaskPaths?.length) {
    const wd = normalizeFsPath(ctx.workingDir);
    const checkoutWorkingDir = wd !== null && coversPath(installRoot, wd) ? wd : null;
    push(ctx.botmuxInstallRootMaskPaths.filter(p => {
      const n = normalizeFsPath(p);
      return n !== null && n !== installRoot && coversPath(installRoot, n)
        && !(checkoutWorkingDir && coversPath(checkoutWorkingDir, n));
    }), 'deny', 'mandatory');
  }
  push(serviceCredentialReadOnlyPaths, 'readOnly', 'mandatory');
  push(hostOnlyRoots, 'deny', 'mandatory');
  push(ctx.mandatoryReadOnlyPaths, 'readOnly', 'mandatory');

  // Seatbelt re-emits these paths after every ordinary rule so they can carve
  // a narrow read-only exception out of a broader deny. Never carry a path
  // inside a host-only root into that final pass, or it would undo the
  // daemon-owned boundary that `push()` enforced above. Assistant mode has one
  // additional boundary: the final pass must not grant bot homes, session stores,
  // other owners' attachments, bot config secrets, or any of their ancestors.
  // Only the owner's USER_HOME and their own attachment bucket remain eligible.
  const assistantOwnerHome = ctx.assistantMode ? normalizeFsPath(ctx.botHome) : null;
  const assistantUsersRoot = assistantOwnerHome?.slice(0, assistantOwnerHome.lastIndexOf('/')) ?? null;
  const assistantBotHome = assistantUsersRoot?.endsWith('/users')
    ? normalizeFsPath(assistantUsersRoot.slice(0, -'/users'.length) || '/')
    : null;
  const assistantAllowedRoots = [
    assistantOwnerHome,
    ctx.assistantMode && ctx.attachmentsBucket ? normalizeFsPath(ctx.attachmentsBucket) : null,
  ].filter((p): p is string => !!p);
  const assistantProtectedRoots = [
    assistantBotHome,
    ctx.assistantMode ? normalizeFsPath(`${ctx.botmuxHome}/bots`) : null,
    ctx.assistantMode ? normalizeFsPath(`${ctx.sessionDataDir}/session-stores`) : null,
    ctx.assistantMode ? normalizeFsPath(`${ctx.sessionDataDir}/attachments`) : null,
  ].filter((p): p is string => !!p);
  const assistantProtectedFiles = [
    ctx.assistantMode && ctx.loadedBotsConfigPath ? normalizeFsPath(ctx.loadedBotsConfigPath) : null,
    ctx.assistantMode ? normalizeFsPath(`${ctx.botmuxHome}/bots.json`) : null,
    ctx.assistantMode ? normalizeFsPath(`${ctx.botmuxHome}/.dashboard-secret`) : null,
    ctx.assistantMode ? normalizeFsPath(`${ctx.botmuxHome}/.dashboard-token`) : null,
    ctx.assistantMode ? normalizeFsPath(`${ctx.botmuxHome}/.api-tokens.json`) : null,
  ].filter((p): p is string => !!p);
  const outsideAssistantAllowedRoots = (p: string): boolean => {
    if (assistantAllowedRoots.some(root => coversPath(root, p))) return false;
    return assistantProtectedRoots.some(root => coversPath(root, p) || coversPath(p, root))
      || assistantProtectedFiles.some(file => coversPath(file, p) || coversPath(p, file));
  };
  // User-configured Compiled Wiki read-only roots. Never route these through
  // sessionOwnedReadonlyRoots (rank 'internal'): reject any candidate covered
  // by OR ancestor of ANY deny boundary, then emit remaining safe roots strictly
  // as readOnly at source 'user' so a wiki root can never re-open or outrank
  // any deny rule.
  const normalizedHomeForWiki = normalizeFsPath(ctx.homeDir);
  const normalizedWorkdirForWiki = normalizeFsPath(ctx.workingDir);
  const resolveNearestWikiRealPath = (absPath: string): string | null => {
    if (!ctx.resolveRealPath) return null;
    const direct = ctx.resolveRealPath(absPath);
    if (direct) return normalizeFsPath(direct);
    // Non-existent leaf: walk up parent directories until the deepest existing
    // ancestor resolves via resolveRealPath, then re-attach trailing segments.
    const trailing: string[] = [];
    let cursor = absPath;
    while (cursor !== '/') {
      const slash = cursor.lastIndexOf('/');
      const parent = slash <= 0 ? '/' : cursor.slice(0, slash);
      const seg = cursor.slice(slash + 1);
      if (seg) trailing.unshift(seg);
      if (parent === cursor) break;
      cursor = parent;
      const resolvedAncestor = ctx.resolveRealPath(cursor);
      if (resolvedAncestor) {
        const normAncestor = normalizeFsPath(resolvedAncestor);
        if (!normAncestor) return null;
        const base = normAncestor === '/' ? '' : normAncestor;
        return normalizeFsPath(`${base}/${trailing.join('/')}`);
      }
    }
    return null;
  };
  const expandWikiExtraDeny = (raw: string): string[] => {
    const trimmed = raw.trim();
    if (!trimmed) return [];
    let expanded: string | null;
    if (trimmed === '~') {
      expanded = normalizedHomeForWiki;
    } else if (trimmed.startsWith('~/')) {
      expanded = normalizedHomeForWiki
        ? cleanPosixAbsPath(`${normalizedHomeForWiki}/${trimmed.slice(2)}`)
        : null;
    } else if (trimmed.startsWith('/')) {
      expanded = cleanPosixAbsPath(trimmed);
    } else {
      // Relative path: resolve lexically against ctx.workingDir instead of dropping.
      expanded = normalizedWorkdirForWiki
        ? cleanPosixAbsPath(`${normalizedWorkdirForWiki}/${trimmed}`)
        : null;
    }
    if (!expanded) return [];
    const normalizedReal = resolveNearestWikiRealPath(expanded);
    return normalizedReal && normalizedReal !== expanded ? [expanded, normalizedReal] : [expanded];
  };
  const wikiDenyRoots = [
    ...baseline.filter(r => r.access === 'deny').map(r => r.path),
    ...botmuxRoots,
    ...narrowedBotmuxDenies,
    ...(configuredIsHome && configuredHome ? [configuredHome] : []),
    ...(defaultHome ? [defaultHome] : []),
    normalizeFsPath(ctx.sessionDataDir),
    `${ctx.sessionDataDir}/schedule-result-routes`,
    ...authorityRoots,
    ...hostOnlyRoots,
    ...assistantProtectedRoots,
    ...assistantProtectedFiles,
    ...withheldLarkStores,
    ...(ctx.platform === 'linux'
      ? [...linuxLarkCliStores(ctx)]
      : [`${ctx.homeDir}/Library/Application Support/lark-cli`]),
    `${ctx.homeDir}/.lark-cli-bots`,
    ...maskedHostBytedcliRoots,
    ...(ctx.mandatoryDenyPaths ?? []),
    ...(resolvedUserPaths?.deny ?? []),
    ...(ctx.protectedDenyPaths ?? []),
    ...(ctx.loadedBotsConfigPath ? [ctx.loadedBotsConfigPath] : []),
    ...(ctx.botmuxInstallRootMaskPaths ?? []),
    ...(ctx.wikiExtraDenyRoots ?? []).flatMap(expandWikiExtraDeny),
  ]
    .map(d => (d ? normalizeFsPath(d) : null))
    .filter((d): d is string => d !== null);
  const safeWikiReadonlyRoots = (ctx.wikiReadonlyRoots ?? []).filter(raw => {
    const p = normalizeFsPath(raw);
    if (!p || p === '/' || (normalizedHomeForWiki && p === normalizedHomeForWiki)) return false;
    if (wikiDenyRoots.some(d => coversPath(d, p) || coversPath(p, d))) return false;
    for (const rx of ctx.mandatoryDenyRegexes ?? []) {
      try { if (new RegExp(rx).test(p)) return false; } catch { /* unusable regex */ }
    }
    return true;
  });
  push(safeWikiReadonlyRoots, 'readOnly', 'user');
  const finalReadOnlyPaths = [...new Set([
    ...serviceCredentialReadOnlyPaths,
    ...(ctx.protectedResults === true ? [`${ctx.sessionDataDir}/protected-results-v1`] : []),
    ...(ctx.mandatoryReadOnlyPaths ?? []),
  ]
    .map(normalizeFsPath)
    .filter((normalized): normalized is string => {
      if (!normalized || insideHostOnlyRoot(normalized) || outsideAssistantAllowedRoots(normalized)) return false;
      // This final pass runs after ordinary rules. A service-credential exception
      // under a withheld lark-cli store or masked host bytedcli store would
      // otherwise re-open the exact credential the mandatory ceiling just denied.
      return ![...withheldLarkStores, ...maskedHostBytedcliRoots].some(root => coversPath(root, normalized));
    }))];

  // No-Lark-transport HOST-AUTHORITY denies + minimal carve-out (codex escalation
  // fix). We DENY THE WHOLE authority ROOT(s) — not exact credential files, which
  // miss .bak/.tmp sidecars, future files, and `.dashboard-secret` (the
  // trusted-host HMAC that would let a no-transport agent sign sibling-daemon
  // routes). Conflicting deeper grants were already dropped above (dropAuthority),
  // so these denies aren't re-opened. The model CLI's own authPaths (~/.codex …)
  // live OUTSIDE these roots and stay granted.
  if (!larkTransport) {
    push(authorityRoots, 'deny', 'mandatory');
    // Minimal carve-out — re-allowed at a DEEPER prefix so it wins the
    // deepest-prefix resolution, WITHOUT re-exposing any authority file:
    //  • own BOT_HOME readWrite (working dir / scratch) — but its send-cred.json
    //    (the Feishu secret) stays denied at a deeper path still.
    push([ctx.botHome], 'readWrite', 'internal');
    push([`${ctx.botHome}/send-cred.json`], 'deny', 'mandatory');
    //  • own routing cross-ref + session file the CLI legitimately reads (read-only,
    //    own-app-scoped — NOT the shared secret/port table).
    push([
      `${ctx.sessionDataDir}/bots-info.json`,               // display names for <available_bots> (public-ish)
      // 助理模式仍不得经 no-transport carve-out 读回 bot 级 sessions.db；其余
      // routing/bin 等合法最小授权保持不变。
      ...(!ctx.assistantMode ? [`${ctx.sessionDataDir}/session-stores/${ctx.currentAppId}`] : []),
      `${ctx.sessionDataDir}/bot-openids-${ctx.currentAppId}.json`,
      // Core-only writes its `botmux` wrapper into <dataDir>/bin (dedicated, NOT
      // the shared ~/.botmux/bin) and prepends it to the worker PATH — read-only
      // so the sandboxed `botmux send` hook can exec it. Under the state root, so
      // no separate authority-root concern.
      `${ctx.sessionDataDir}/bin`,
    ], 'readOnly', 'internal');
    if (ctx.sessionId) push([`${ctx.sessionDataDir}/turn-sends/${ctx.sessionId}.jsonl`], 'readWrite', 'internal');
    if (ctx.sessionId) push([`${ctx.sessionDataDir}/cursor-usage/${ctx.sessionId}.jsonl`], 'readWrite', 'internal');
    // statusline snapshot dir (see the larkTransport branch for why a dir, not a file).
    if (ctx.sessionId) push([`${ctx.sessionDataDir}/statusline/${ctx.sessionId}`], 'readWrite', 'internal');
    // Own turn-send-ledger session dir (see the larkTransport branch).
    if (ctx.sessionId) push([`${ctx.sessionDataDir}/turn-send-ledger/${ctx.sessionId}`], 'readWrite', 'internal');
    if (ctx.sessionId) push([`${ctx.sessionDataDir}/schedule-result-routes/${ctx.sessionId}`], 'readOnly', 'internal');
    // NOTE: dashboard-daemons (sibling IPC port table) and .dashboard-secret/-token
    // are deliberately NOT re-allowed — a no-transport turn has no business
    // reaching sibling daemons, and the secret is the escalation vector.
  }

  // Deepest-prefix grants inside a withheld keystore must not survive at all:
  // otherwise a sibling/token/future-file grant would beat the mandatory parent.
  const explicitReadonlyCeilings = (ctx.protectedReadOnlyPaths ?? []).map(path => {
    const normalized = normalizeFsPath(path);
    if (!normalized) throw new Error('invalid protected read-only root');
    return normalized;
  });
  // The route parent remains host-owned without capping a whole HOME/project
  // grant; unrelated sibling projects retain their existing write permission.
  const scheduleResultRouteRoot = `${ctx.sessionDataDir}/schedule-result-routes`;
  const scheduleResultSessionRoot = ctx.sessionId
    ? `${scheduleResultRouteRoot}/${ctx.sessionId}` : undefined;
  push([scheduleResultRouteRoot], 'deny', 'mandatory');
  const readonlyCeilings = [...explicitReadonlyCeilings,
    ...(scheduleResultSessionRoot ? [scheduleResultSessionRoot] : []),
  ].map(path => {
    const normalized = normalizeFsPath(path);
    if (!normalized) throw new Error('invalid protected read-only root');
    return normalized;
  });
  if ((ctx.protectedDenyPaths ?? []).some(path => !normalizeFsPath(path))) throw new Error('invalid protected credential root');
  // A RW ancestor can rename a directory containing a protected mount and
  // replace the host pathname used by a future worker/credential lookup.
  // Cap that ancestor too; explicit unrelated sibling grants remain writable.
  const protectedAncestors = [...explicitReadonlyCeilings, ...(ctx.protectedDenyPaths ?? []).map(path => normalizeFsPath(path)!)];
  push(readonlyCeilings, 'readOnly', 'mandatory');
  // A native exception may pierce ONLY this feature's own bytedcli data mask.
  // It must never re-open another daemon/user authority boundary reached via a
  // custom BYTEDCLI_HOME or data-root alias.
  const nativeForbiddenRoots = [
    ...withheldLarkStores,
    ...hostOnlyRoots,
    ...botmuxRoots,
    ...authorityRoots,
    ...narrowedBotmuxDenies,
    ...(ctx.mandatoryDenyPaths ?? []),
    ...(resolvedUserPaths?.deny ?? []),
    ...(ctx.protectedDenyPaths ?? []),
    ...(ctx.botmuxInstallRootMaskPaths ?? []),
  ].map(normalizeFsPath).filter((p): p is string => !!p);
  const effectiveNativeHostBytedcliPaths = nativeHostBytedcliPaths.filter(path =>
    !nativeForbiddenRoots.some(root => coversPath(root, path)));
  const nativeHostBytedcliPathSet = new Set(effectiveNativeHostBytedcliPaths);
  // Do NOT downgrade a broad writable ancestor: that would break legitimate
  // working-dir/home grants and their deeper per-session writable carve-outs.
  // Instead, make every existing directory on the route's writable ancestor
  // chain a mountpoint of the SAME access. Renaming any one then fails EBUSY;
  // Seatbelt uses its equivalent unlink pin below. The top-level grant itself
  // is already a bind mount on Linux, so only missing intermediate rules are added.
  const routeRenamePinPaths = scheduleResultSessionRoot ? [...new Set(candidates
    .filter(rule => rule.access === 'readWrite' && coversPath(rule.path, scheduleResultSessionRoot))
    .flatMap(rule => writableAncestorChain(rule.path, ctx.sessionDataDir, ctx.platform === 'darwin')))] : [];
  const transformedCandidates = candidates.map(rule => rule.access === 'readWrite'
    && (coversPath(hostAttachmentsBucket, rule.path)
      || readonlyCeilings.some(root => coversPath(root, rule.path))
      || protectedAncestors.some(root => coversPath(rule.path, root)))
    ? { ...rule, access: 'readOnly' as const } : rule);
  const transformedCandidateRules = mergeFsRules(transformedCandidates);
  // A deeper read-only ceiling must stay read-only. Only paths whose effective
  // access is still readWrite need (and may receive) a same-access mount pin.
  const effectiveRouteRenamePinPaths = routeRenamePinPaths.filter(path =>
    accessForPath(transformedCandidateRules, path).access === 'readWrite');
  const candidatePaths = new Set(transformedCandidates.map(rule => rule.path));
  const routeMountPins = ctx.platform === 'linux'
    ? effectiveRouteRenamePinPaths.filter(path => !candidatePaths.has(path))
      .map(path => ({ path, access: 'readWrite' as const, source: 'internal' as const }))
    : [];
  const mergedRules = mergeFsRules([...transformedCandidateRules, ...routeMountPins]).filter(rule =>
    rule.access === 'deny'
    || ![...withheldLarkStores, ...hostOnlyRoots, ...maskedHostBytedcliRoots].some(root =>
      coversPath(root, rule.path) && !nativeHostBytedcliPathSet.has(rule.path)));
  // Compiled Wiki roots are a read-only CEILING for managed sessions: a deeper
  // readWrite grant (auto workingDir, explicit sandboxPaths.readWrite) that
  // happens to land inside a wiki root must not make curated formal pages
  // writable. Deepest-prefix precedence would otherwise let that child RW rule
  // beat the shallower wiki readOnly rule (and the bwrap shallow->deep emit would
  // bind the RW child last). Downgrade such grants to readOnly; the host
  // compiler/writer remains the sole writer. This only affects sessions that
  // configured compiledWiki, so default policies are unchanged.
  const rules = mergedRules.map((rule) => {
    if (
      rule.access === 'readWrite'
      && safeWikiReadonlyRoots.some((wikiRoot) => coversPath(wikiRoot, rule.path))
    ) {
      return { ...rule, access: 'readOnly' as FsAccess };
    }
    return rule;
  });

  // Post-merge self-check for the loaded bots-config (codex P1). Being inside a
  // frozen authority root is necessary but NOT sufficient: this is a white-in-black
  // policy where the DEEPEST rule wins, and the no-transport carve-outs re-open
  // subtrees of the authority roots (own BOT_HOME readWrite, `bin` readOnly,
  // `attachments`/outbox readWrite, session metadata, install-root). BOTS_CONFIG
  // may be ANY file, so a config that happens to sit under one of those carve-outs
  // — or a future one — would be readable again, re-exposing every bot's secret
  // (and its .bak/.tmp sidecars). Assert the resolved policy actually DENIES both
  // the config file AND its containing dir (covers sidecars created next to it);
  // any readOnly/readWrite means a carve-out re-opened it → fail the layout closed.
  // This auto-covers carve-outs added later without re-enumerating filenames.
  if (!larkTransport && ctx.loadedBotsConfigPath) {
    const cfg = normalizeFsPath(ctx.loadedBotsConfigPath);
    if (cfg) {
      const dir = cfg.slice(0, cfg.lastIndexOf('/')) || '/';
      for (const probe of [cfg, dir]) {
        const eff = accessForPath(rules, probe).access;
        if (eff !== 'deny') {
          throw new FsPolicyConfigError(
            'bots-config-in-carveout',
            `no-transport session refuses bots-config at ${cfg}: it (or its directory ${dir}) `
            + `resolves to '${eff}', not 'deny' — a trusted carve-out (own BOT_HOME / bin / `
            + `attachments / outbox / install-root) re-opens it under deepest-prefix-wins, which `
            + `would re-expose every bot's secret. Move the config out of the botmux data/BOT_HOME `
            + `carve-out surface (a plain ~/.botmux/bots.json is denied wholesale).`,
          );
        }
      }
    }
  }

  // On Seatbelt there are no bind-mount points, so a sandbox that can write a
  // wiki root's ANCESTOR can rename that ancestor/root and swap in a writable
  // directory (pinning only the root is insufficient). Pin the wiki root and
  // every lexical ancestor up to (not including) '/' against literal unlink/
  // rename; `literal` pins only the dir itself, not child-file writes.
  const wikiRenameAncestorPins: string[] = [];
  if (ctx.platform === 'darwin') {
    for (const wikiRoot of safeWikiReadonlyRoots) {
      let cur = normalizeFsPath(wikiRoot) ?? wikiRoot;
      while (cur && cur !== '/') {
        wikiRenameAncestorPins.push(cur);
        const parent = cur.slice(0, cur.lastIndexOf('/')) || '/';
        if (parent === cur) break;
        cur = parent;
      }
    }
  }
  const pinnedDirs = [...new Set([
    ...(ctx.platform === 'darwin' ? effectiveRouteRenamePinPaths : []),
    ...wikiRenameAncestorPins,
    ...(ctx.withholdSendCredential ? [ctx.botHome, ...(ctx.outbox ? [ctx.outbox] : [])] : []),
  ])].map(path => normalizeFsPath(path)).filter((path): path is string => !!path);

  // The final Seatbelt deny pass: host-only roots (shared multi-bot
  // `session-turns/turns.sqlite` and `link-refs`), masked bytedcli credential
  // roots, and withheld lark keystores / assistant session stores when sealed.
  // These are emitted AFTER the ordinary rules but BEFORE the last read carves,
  // so a verified carve overlapping one would otherwise re-open it. Compute the
  // normalized list once and feed it into BOTH the conflict check and the policy.
  const rawFinalDenyPaths: string[] = [
    ...hostOnlyRoots,
    ...maskedHostBytedcliRoots,
    ...(sealLarkKeyStore ? [
      ...withheldLarkStores,
      ...(ctx.assistantMode ? [
        `${ctx.sessionDataDir}/session-stores`,
        ...(ctx.loadedBotsConfigPath ? [ctx.loadedBotsConfigPath] : []),
        `${ctx.botmuxHome}/bots.json`,
        `${ctx.botmuxHome}/.dashboard-secret`,
        `${ctx.botmuxHome}/.dashboard-token`,
        `${ctx.botmuxHome}/.api-tokens.json`,
      ] : []),
    ] : []),
  ];
  const finalDenyPaths = [...new Set(
    rawFinalDenyPaths
      .map(normalizeFsPath)
      .filter((p): p is string => p !== null),
  )];

  // Baseline credential boundaries (~/.ssh, ~/.aws, ~/.netrc, macOS Keychains…).
  // These are preset denies, NOT the generic botmux-home seal: the default Pi
  // root sits under ~/.botmux/pi-skills and never overlaps them, but a custom
  // BOTMUX_HOME/SESSION_DATA_DIR pointed at e.g. ~/.ssh puts the carve inside a
  // baseline-denied credential tree. Include them explicitly because the
  // same path may be re-sourced to 'mandatory' after merging with botmuxRoots.
  const baselineDenyPaths = baselineDeniedHostPaths(ctx.platform, ctx.homeDir);

  // A trust-verified extension carve is allowed to pierce the broad internal
  // authority/HOME seal, but NEVER an explicit / mandatory / protected / final
  // credential / baseline deny: on Seatbelt the carve is emitted last and would
  // otherwise re-open the denied path (last-match-wins). Refuse the spawn with an
  // actionable config error instead of either violating the deny or letting Pi
  // fail on an unreadable extension. `finalDenyPaths` covers the masked
  // credential / host-only roots that the compiler emits as its last deny pass.
  const verifiedDenyConflicts = findCarveDenyConflicts(
    ctx.verifiedReadonlyRoots ?? [],
    [
      ...baselineDenyPaths,
      ...(resolvedUserPaths?.deny ?? []),
      ...(ctx.mandatoryDenyPaths ?? []),
      ...(ctx.protectedDenyPaths ?? []),
      ...finalDenyPaths,
      // The loaded bots config is a non-pierceable crown-jewel mandatory deny
      // (pushed as a rule below, but not part of ctx.mandatoryDenyPaths); if a
      // custom layout places it inside the extension carve root it must not be
      // re-opened by the last carve allow.
      ...(ctx.loadedBotsConfigPath ? [ctx.loadedBotsConfigPath] : []),
    ],
  );
  if (verifiedDenyConflicts.length > 0 && !ctx.deferVerifiedCarveConflict) {
    const first = verifiedDenyConflicts[0]!;
    throw new FsPolicyConfigError(
      'verified-root-deny-conflict',
      `trust-verified Pi extension root ${first.carve} overlaps an effective deny ${first.deny} `
      + '(an operator/mandatory/protected/final credential deny that is either an ancestor ceiling '
      + 'or a path nested inside the extension root); denies take precedence over the botmux-managed extension grant. '
      + 'Remove the overlapping deny entry or move the denied path away from the botmux pi-skills/extensions root.',
    );
  }

  return {
    rules,
    ...(ctx.deferVerifiedCarveConflict && verifiedDenyConflicts.length > 0
      ? { verifiedCarveConflicts: verifiedDenyConflicts }
      : {}),
    protectedDenyPaths: ctx.protectedDenyPaths,
    protectedReadOnlyPaths: ctx.protectedReadOnlyPaths,
    net: ctx.net !== false,
    ...(ctx.withholdSendCredential ? { hideHostProcessInfo: true } : {}),
    ...(pinnedDirs.length ? { pinnedDirs } : {}),
    writeRegexes: [...(ctx.writeRegexes ?? [])],
    denyRegexes: [...(ctx.mandatoryDenyRegexes ?? [])],
    // See finalDenyPaths above; the compiler emits these as its last deny pass.
    finalDenyPaths,
    finalReadOnlyPaths,
    // Adapter-verified extension roots must also survive the Darwin HOME seal as
    // last-emitted read carves (Seatbelt last-match-wins).
    finalReadOnlyCarvePaths: [
      ...effectiveNativeHostBytedcliPaths,
      ...(ctx.verifiedReadonlyRoots ?? []),
    ],
    suppressedAuthorityPaths: suppressedAuthorityPaths.length
      ? [...new Set(suppressedAuthorityPaths)].sort()
      : undefined,
    suppressedHostOnlyPaths: suppressedHostOnlyPaths.length
      ? [...new Set(suppressedHostOnlyPaths)].sort()
      : undefined,
  };
}

// ───────────────────────────── Seatbelt compiler ─────────────────────────────

function escSb(p: string): string {
  return p.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}
function escSbRegex(r: string): string {
  return r.replace(/"/g, '.'); // a `"` would terminate the #"…" literal
}

/** Every strict ancestor of every non-deny rule path. Under read-deny-default,
 *  realpath()/stat of an intermediate dir fails and crashes CLIs that
 *  canonicalize their config dir — so each ancestor needs file-read-metadata
 *  (literal, NOT subpath: no listing/enumeration is granted). */
export function ancestorsNeedingTraverse(rules: readonly FsRule[]): string[] {
  const out = new Set<string>();
  for (const r of rules) {
    if (r.access === 'deny') continue;
    let p = r.path;
    for (;;) {
      const parent = p === '/' ? null : p.slice(0, p.lastIndexOf('/')) || '/';
      if (!parent) break;
      out.add(parent);
      if (parent === '/') break;
      p = parent;
    }
  }
  return [...out].sort((a, b) => pathDepth(a) - pathDepth(b) || (a < b ? -1 : 1));
}

/** Apple's stock base profile — sets up the process-bootstrap file reads
 *  (dyld shared cache, sysctl-backed system paths, mach services) that a raw
 *  `(deny file-read* (subpath "/"))` would block, aborting the process before
 *  main(). Empirically required: with a blanket read-deny even `/usr/bin/true`
 *  SIGABRTs at dyld; importing this base fixes bootstrap WITHOUT opening the
 *  disk (verified: /etc/hosts and $HOME stay denied under it). */
const SEATBELT_BASE_PROFILE = '/System/Library/Sandbox/Profiles/bsd.sb';

/**
 * Compile the policy to a macOS Seatbelt profile. `(deny default)` + Apple's
 * bsd.sb base makes it deny-by-default for BOTH files and other operations,
 * then we re-allow the non-file operation classes the CLI needs (process/mach/
 * ipc/sysctl/signal/iokit-open, network gated on policy.net) and the three file tiers
 * emitted shallow→deep (Seatbelt applies the LAST matching rule → deepest rule
 * wins, matching accessForPath()).
 */
export function compileToSeatbelt(policy: FsPolicy): string {
  // Callers normally pass buildFsPolicy output, but keep the host-policy boundary
  // defensive: a hand-built/persisted policy must not reintroduce Bun's private
  // virtual filesystem as an ALLOW/bind (which has no host target). DENY rules
  // are retained: a Seatbelt deny is a profile constraint, not a host bind, so
  // dropping a virtual deny would silently delete a security rule.
  const rules = policy.rules.filter(rule => rule.access === 'deny' || !isBunVirtualFsPath(rule.path));
  const allowHostPaths = (paths: readonly string[] | undefined) => (paths ?? []).filter(path => !isBunVirtualFsPath(path));
  const lines = [
    '(version 1)',
    '(deny default)',
    `(import "${SEATBELT_BASE_PROFILE}")`,
    // Non-file operation classes. `(allow default)` used to grant these wholesale;
    // under `(deny default)` we re-grant exactly what a CLI + its subprocesses need.
    '(allow process*)',
    '(allow signal)',
    '(allow mach*)',
    '(allow ipc*)',
    '(allow sysctl*)',
    '(allow file-ioctl)',
    // IOKit user clients. bsd.sb carries NO iokit rule, so `(deny default)` denies
    // every IOServiceOpen — and the frameworks that need one (CoreGraphics /
    // IOSurface / IOPMrootDomain power monitoring) often do NOT check the failure:
    // the process dies with a bare SIGSEGV inside IOKit, no sandbox diagnostic at
    // all. Reproduced with `chrome-headless-shell` (the binary behind an agent's
    // puppeteer/playwright screenshots): SEGV_ACCERR before first paint, every run.
    // NOT a claim that IOKit is security-irrelevant — opening user clients is real
    // kernel attack surface. It is an explicit COMPATIBILITY TRADE-OFF, of a piece
    // with the wholesale mach*/ipc*/sysctl* grants above: this sandbox's threat
    // model is the file isolation enforced by the tiers below (cross-bot reads and
    // credentials), not kernel-surface reduction. A per-user-client-class allow-list
    // would be tighter, but the required set drifts with macOS/silicon/toolchain and
    // every miss fails as that same silent crash. Tighten it behind an opt-in tier
    // if a deployment ever needs the kernel surface closed too.
    '(allow iokit-open)',
    ...(policy.net ? ['(allow network*)', '(allow system-socket)'] : []),
    ...(policy.hideHostProcessInfo
      ? ['(deny process-info* (target others))', '(deny sysctl-read (sysctl-name-prefix "kern.procargs"))']
      : []),
  ];
  for (const r of rules) {
    const p = escSb(r.path);
    if (r.access === 'deny') {
      lines.push(`(deny file-read* (subpath "${p}"))`);
      lines.push(`(deny file-write* (subpath "${p}"))`);
    } else {
      lines.push(`(allow file-read* (subpath "${p}"))`);
      if (r.access === 'readWrite') lines.push(`(allow file-write* (subpath "${p}"))`);
      else lines.push(`(deny file-write* (subpath "${p}"))`); // re-assert: deeper ro inside a rw tree must drop write
    }
  }
  // Traversal metadata for ancestors of every allowed path — emitted AFTER the
  // rules so a broad deny cannot clobber the narrow literal grants a nested
  // allow needs (deny ~/x + readWrite ~/x/y: realpath must stat ~/x). Literal
  // (not subpath): grants stat/readlink of the dir itself, never listing.
  for (const p of ancestorsNeedingTraverse(rules)) {
    lines.push(`(allow file-read-metadata (literal "${escSb(p)}"))`);
  }
  for (const re of policy.writeRegexes.filter(re => !re.includes('/$bunfs'))) {
    lines.push(`(allow file-write* (regex #"${escSbRegex(re)}"))`);
  }
  for (const path of allowHostPaths(policy.finalReadOnlyPaths)) {
    lines.push(`(allow file-read* (subpath "${escSb(path)}"))`);
    lines.push(`(deny file-write* (subpath "${escSb(path)}"))`);
  }
  // Last-match backstop: an ancestor grant (HOME or /) would otherwise
  // re-open every secret in a withheld store, even exact mandatory denies.
  // These are denies, so virtual paths are retained as profile constraints.
  for (const path of (policy.finalDenyPaths ?? [])) {
    lines.push(`(deny file-read* (subpath "${escSb(path)}"))`);
    lines.push(`(deny file-write* (subpath "${escSb(path)}"))`);
  }
  // Exact native-capability exceptions come last so a data-root final deny
  // cannot hide them. This list is daemon-derived; user grants never reach it.
  for (const path of allowHostPaths(policy.finalReadOnlyCarvePaths)) {
    lines.push(`(allow file-read* (subpath "${escSb(path)}"))`);
    lines.push(`(deny file-write* (subpath "${escSb(path)}"))`);
  }
  // Mandatory deny REGEXES are non-pierceable credential/config constraints.
  // Emit them AFTER the last read carve so a whole-subtree carve allow cannot
  // override a regex-matched secret (Seatbelt last-match-wins). They are
  // security constraints, not host binds: virtual paths are retained.
  for (const re of (policy.denyRegexes ?? [])) {
    lines.push(`(deny file-read* (regex #"${escSbRegex(re)}"))`);
    lines.push(`(deny file-write* (regex #"${escSbRegex(re)}"))`);
  }
  // Unlink pins are denies; retain virtual entries.
  for (const p of (policy.pinnedDirs ?? [])) lines.push(`(deny file-write-unlink (literal "${escSb(p)}"))`);
  return lines.join('\n') + '\n';
}

// ───────────────────────────── bwrap compiler ────────────────────────────────

export interface SymlinkProbe {
  /** lstat(path).isSymbolicLink(); false when absent. */
  isSymlink(path: string): boolean;
  /** realpath(path); undefined when it cannot be resolved (dangling). */
  realpath(path: string): string | undefined;
}

/**
 * Baseline directories are candidates written lexically (`/opt`, `/usr`,
 * `/etc`, `~/.cache` …). On hosts where one of them is a symlink (`/opt ->
 * /data00/opt` on some devboxes) bwrap resolves the bind source to the real
 * directory but the mount target `/opt` is then a mountpoint for a different
 * path — MEASURED in a user report: `bwrap: Can't bind mount /oldroot/data00
 * on /newroot/opt`. Handle it the way usrmerge `/bin` is handled: recreate the
 * link inside the fresh root (`--symlink <real> <path>`, via
 * CompileBwrapOpts.symlinks) and bind the REAL path instead.
 *
 * Rules (any source) below the lexical link are moved under the real path too,
 * so longest-prefix still decides. A rule already naming the real path wins
 * over the relocated baseline (an explicit grant/deny is never widened or
 * narrowed by a baseline candidate). A dangling baseline link is dropped —
 * nothing to expose. Only a link whose PARENT is already canonical is
 * rebuilt; deeper aliasing is left untouched (as before). Pure given `io`.
 *
 * A SYSTEM directory (a top-level baseline entry: `/opt`, `/usr`, `/etc`)
 * carries its grant over to the real path only when that path is a relocated
 * copy of the same directory — same last path component (`/opt ->
 * /data00/opt`). Then the target holds exactly what `/opt` holds on any other
 * host and binding it grants nothing extra. Anything else — `/opt -> /data00`
 * (a whole data disk, the stock devbox layout), a differently named dir, `/` —
 * is NOT a system tree: the baseline knows nothing about what else lives
 * there (projects, logs, other users' checkouts), so granting it would turn
 * "the toolchain dir is readable" into "that whole disk is readable". Such a
 * link is recreated WITHOUT its grant (`withheld`): parts of the target that
 * another rule grants (workingDir, CLI/runtime dirs, user sandboxPaths — all
 * canonical, and rules lexically under the link are still moved) stay
 * reachable under both names, the rest is denied by default. Home-level
 * entries (`~/.cache`, …) keep the plain relocation: they are per-user
 * tool/cache dirs, commonly moved to a data disk as a dedicated dir under
 * another name, and withholding a readWrite cache would break the CLI.
 */
export function relocateSymlinkedBaselineRules(
  rules: readonly FsRule[],
  io: SymlinkProbe,
): {
  rules: FsRule[];
  symlinks: { path: string; target: string }[];
  /** System-dir links recreated WITHOUT carrying their grant to the target.
   *  Present only when there is at least one (for the caller's log line). */
  withheld?: { path: string; target: string }[];
} {
  const symlinks: { path: string; target: string }[] = [];
  const withheld: { path: string; target: string }[] = [];
  const moves: { from: string; to: string }[] = [];
  const dropped = new Set<string>();
  const lastSegment = (p: string) => p.slice(p.lastIndexOf('/') + 1);
  for (const r of rules) {
    if (r.source !== 'baseline' || r.access === 'deny' || r.path === '/') continue;
    if (!io.isSymlink(r.path)) continue;
    const parent = r.path.slice(0, r.path.lastIndexOf('/')) || '/';
    if (io.realpath(parent) !== parent) continue;
    const target = io.realpath(r.path);
    if (!target) { dropped.add(r.path); continue; }
    const systemDir = parent === '/';
    if (target === r.path || coversPath(r.path, target)) continue;
    // Only `/` covers a top-level path: a system link to `/` is withheld below.
    if (coversPath(target, r.path) && !systemDir) continue;
    if (symlinks.some(l => l.path === r.path)) continue;
    symlinks.push({ path: r.path, target });
    moves.push({ from: r.path, to: target });
    if (systemDir && lastSegment(target) !== lastSegment(r.path)) {
      withheld.push({ path: r.path, target });
      dropped.add(r.path);
    }
  }
  if (!moves.length && !dropped.size) return { rules: [...rules], symlinks };
  moves.sort((a, b) => pathDepth(b.from) - pathDepth(a.from));
  const relocated: FsRule[] = [];
  for (const r of rules) {
    if (r.source === 'baseline' && r.access !== 'deny' && dropped.has(r.path)) continue;
    const move = moves.find(m => coversPath(m.from, r.path));
    if (!move) { relocated.push(r); continue; }
    const rest = r.path.slice(move.from.length);
    const path = move.to === '/' ? rest || '/' : move.to + rest;
    relocated.push({ ...r, path });
  }
  // Reuse mergeFsRules so source rank (mandatory > user > internal > adapter >
  // baseline) and restrictiveness ties (deny > readOnly > readWrite) always
  // govern same-path collisions regardless of rule order or relocation direction.
  const out = mergeFsRules(relocated);
  return { rules: out, symlinks, ...(withheld.length ? { withheld } : {}) };
}

export function canonicalizeUserAllowRules(
  rules: readonly FsRule[],
  realpath: (path: string) => string | undefined,
): FsRule[] {
  let changed = false;
  const out: FsRule[] = [];
  for (const rule of rules) {
    if (rule.source !== 'user' || rule.access === 'deny') {
      out.push(rule);
      continue;
    }
    const target = realpath(rule.path);
    const canonical = target ? normalizeFsPath(target) : null;
    if (!canonical || canonical === rule.path) {
      out.push(rule);
      continue;
    }
    changed = true;
    const eff = accessForPath(rules, canonical);
    if (eff.access === 'deny' && eff.rule?.source === 'mandatory') continue;
    out.push({ ...rule, path: canonical });
  }
  return changed ? mergeFsRules(out) : [...rules];
}

export interface CompileBwrapOpts {
  /** 仅在启动器通过 seccomp 封堵嵌套 userns 时关闭原生选项。 */
  disableUserns?: boolean;
  /** Whether to emit `--unshare-user`. Defaults to true. Set false for
   * setuid-root bwrap, where forcing a user namespace can fail uid-map setup. */
  unshareUser?: boolean;
  /** Private directory views for missing strict masks. The worker enumerates
   * existing children, without reading file contents; no host mountpoint is
   * needed for a missing descendant. Only read-only rules may project. */
  directoryProjections?: ReadonlyMap<string, readonly { name: string; symlinkTarget?: string }[]>;
  /** Replace this exact readOnly rule's path source with an already-opened fd.
   * The final launcher validates the fd identity before exec'ing bwrap. */
  pinnedReadOnlyDirectory?: { path: string; fd: number };
  /** Top-level symlinks to replicate inside the tmpfs root (usrmerge /bin →
   *  usr/bin etc.). Resolved by the worker (impure readlink). */
  symlinks?: readonly { path: string; target: string }[];
  /** A single MODE-000 EMPTY directory (worker-created, kept empty) ro-bound
   *  over DIRECTORY-shaped deny rules. `--ro-bind emptyDir <deny>` masks the
   *  real contents, makes the mountpoint read-only (unlike `--tmpfs <deny>`,
   *  which left a WRITABLE tmpfs), AND — because the source is mode 000 — a
   *  non-root process can't even list it (`ls`/`cat` fail, not just "returns
   *  empty"). Root bypasses DAC and can traverse it, but the source is EMPTY, so
   *  no real content leaks regardless of uid — emptiness is the guarantee, the
   *  000 mode only hardens listing for non-root. A real deny is neither readable
   *  (content), listable (non-root), nor writable. */
  emptyDir: string;
  /** Directory that will hold MODE-000 empty placeholder files for FILE-shaped
   *  deny rules (dirs are masked with the empty ro-bind above; files need an
   *  empty ro-bind source). The worker creates the returned `emptyFiles`
   *  (mode 000) first. */
  emptiesDir: string;
  /** Rule paths that are FILES (not dirs) on the host — deny compiles to an
   *  empty-file bind, readOnly/readWrite file binds work as-is. Resolved by
   *  the worker (impure stat). A deny path NOT in this set is masked as a
   *  DIRECTORY (covers both existing dirs and not-yet-existing paths). */
  filePaths?: ReadonlySet<string>;
  /** chdir target (the project working dir). */
  chdir: string;
  /** Drop `--unshare-pid` (keep the fresh `--proc /proc` mount, which works
   *  without a new pid namespace). Set ONLY in a nested sandbox that can't
   *  mount proc inside a new pid ns AND where no sibling secret is exposed via
   *  /proc — see sandbox.coreOnlyPidNamespaceDegrade. The filesystem deny/allow
   *  masks (the on-disk credential seal) are unaffected; this drops only the
   *  process-isolation defense-in-depth. Default false = full isolation. */
  skipPidNamespace?: boolean;
}

export interface BwrapCompilation {
  /** bwrap argv prefix (caller appends --setenv pairs and `-- cli args`). */
  args: string[];
  /** Mode-000 empty placeholder files the worker must create before spawn
   *  (the ro-bind SOURCE for file-shaped deny masks). */
  emptyFiles: { path: string; maskedPath: string }[];
  /** Every deny mountpoint that was masked, with its shape. The worker must
   *  ensure each exists on the host BEFORE spawn (bwrap cannot bind onto a
   *  missing target, and a missing target under a read-write parent would make
   *  bwrap materialise it on the host anyway) — creating a mountpoint the host
   *  can write to even when the policy makes its PARENT read-only in-sandbox,
   *  which is exactly what closes the "host/other process creates the secret
   *  mid-session" TOCTOU. Mountpoints the worker itself had to create (didn't
   *  pre-exist) are removed at teardown IFF still empty (never a recursive rm —
   *  content written by the host/a concurrent process is preserved). Strict
   *  directory projections instead materialize missing targets only in the
   *  namespace; the worker excludes those from host creation/cleanup. */
  maskMounts: { path: string; kind: 'dir' | 'file' }[];
}

/**
 * Compile the policy to a bwrap argv prefix. Deny-by-default is bwrap's
 * natural shape: a fresh tmpfs root, then ONLY the rule paths are bound in
 * (later mounts win → emitting shallow→deep gives deepest-rule-wins, matching
 * accessForPath()). deny rules materialize as READ-ONLY empty masks with the
 * real content HIDDEN (mode-000 empty-dir ro-bind for dirs, mode-000 empty-file
 * ro-bind for files; mode 000 additionally blocks listing for a non-root uid,
 * while root may list the empty mask — no real content leaks either way) and are
 * emitted whenever they sit under an exposed tree — outside it
 * they're unreachable already (deny-by-default), and bwrap would fail mounting
 * onto a void path.
 *
 * Two properties this must preserve (both cost real blockers in review):
 *  1. The mask is `--ro-bind` of an EMPTY source, NOT `--tmpfs`: a `--tmpfs
 *     <deny>` mount is WRITABLE inside the sandbox, so it hid the real contents
 *     but still let the CLI write into the denied path — not a real deny.
 *  2. A deny path is masked EVEN WHEN IT DOES NOT EXIST YET. Skipping absent
 *     denies left the path inside the read-write parent bind, so the sandbox
 *     could `mkdir`+write it straight onto the host, and anything the host
 *     created there mid-session became readable (a stat→exec TOCTOU). The
 *     worker pre-creates the mountpoint on the host so the mask always binds.
 */
export function compileToBwrap(policy: FsPolicy, opts: CompileBwrapOpts): BwrapCompilation {
  // These options are host paths too. Fail closed if a future caller derives
  // one from a compiled module URL instead of passing a real session directory.
  for (const path of [opts.emptyDir, opts.emptiesDir, opts.chdir]) {
    if (isBunVirtualFsPath(path)) throw new Error('bwrap host paths cannot be inside Bun\'s virtual filesystem');
  }
  // buildFsPolicy already drops virtual ALLOW paths; repeat at the compiler
  // boundary so a persisted/hand-built policy can never mount the process-private
  // /$bunfs as a bind SOURCE. Virtual DENY rules are kept: they compile to a
  // mask destination backed by a real empty dir, and dropping them would delete
  // an explicit security narrowing.
  const rules = policy.rules.filter(rule => rule.access === 'deny' || !isBunVirtualFsPath(rule.path));
  const a: string[] = [];
  const emptyFiles: { path: string; maskedPath: string }[] = [];
  const maskMounts: { path: string; kind: 'dir' | 'file' }[] = [];
  a.push('--tmpfs', '/');
  a.push('--proc', '/proc', '--dev', '/dev');
  a.push('--tmpfs', '/tmp', '--tmpfs', '/run', '--tmpfs', '/var/tmp', '--tmpfs', '/dev/shm');
  for (const s of opts.symlinks ?? []) {
    if (isBunVirtualFsPath(s.path) || isBunVirtualFsPath(s.target)) continue;
    a.push('--dir', s.path.slice(0, s.path.lastIndexOf('/')) || '/', '--symlink', s.target, s.path);
  }

  const exposed: string[] = []; // non-deny paths emitted so far (for deny reachability)
  const remountRo: string[] = []; // deny tmpfs masks to re-seal read-only after nested binds
  let emptyIdx = 0;
  for (const r of rules) {
    if (r.access === 'deny') {
      if (!exposed.some(e => coversPath(e, r.path))) continue; // unreachable → already denied by default
      // Does a DEEPER allow (white-in-black carve-out) live under this deny?
      // e.g. readWrite /proj → deny /proj/x → readWrite /proj/x/self. If so the
      // mask must be able to HOST a child submount — a mode-000 read-only bind
      // can't (bwrap: "Can't mkdir …/self: Read-only file system"). Use a fresh
      // `--tmpfs` mask (hides the real contents, accepts the nested bind) and
      // re-seal it read-only with `--remount-ro` AFTER the nested binds are
      // emitted. tmpfs writes are in-memory and NEVER touch the host; the mask
      // is listable only for the carve-out's own path (inherent to white-in-black).
      const hasNestedAllow = rules.some(o =>
        o.access !== 'deny' && o.path !== r.path && coversPath(r.path, o.path));
      // A deny is REDUNDANT only when the NEAREST enclosing rule is ALSO a deny:
      // then this path is already masked by that ancestor and emitting a deeper
      // mask would (a) add nothing and (b) fail to mount onto the ancestor's
      // mode-000 read-only mask. Redundancy MUST be judged by the deepest strict
      // ancestor rule — NOT "any ancestor deny exists" — because an allow can
      // re-expose the tree between the two denies (deny /outer → allow
      // /outer/self → deny /outer/self/secret): there the nearest ancestor of
      // `secret` is the `self` ALLOW, so `secret` is a real leaf deny that MUST
      // be masked (skipping it leaks the secret). Find the deepest exposed strict
      // ancestor and skip only when it denies.
      let nearestAncestor: FsRule | undefined;
      for (const o of rules) {
        if (o.path === r.path || !coversPath(o.path, r.path)) continue; // strict ancestor only
        if (o.access !== 'deny' && !exposed.includes(o.path)) continue; // allow ancestor must be emitted to count
        if (o.access === 'deny' && !exposed.some(e => coversPath(e, o.path))) continue; // deny ancestor must be reachable
        if (!nearestAncestor || pathDepth(o.path) > pathDepth(nearestAncestor.path)) nearestAncestor = o;
      }
      const shadowedByDeny = !hasNestedAllow && nearestAncestor?.access === 'deny';
      if (shadowedByDeny) continue;
      if (hasNestedAllow) {
        a.push('--tmpfs', r.path);
        remountRo.push(r.path);
        maskMounts.push({ path: r.path, kind: 'dir' });
      } else if (opts.filePaths?.has(r.path)) {
        // FILE-shaped leaf deny: ro-bind a mode-000 empty placeholder file
        // (content hidden + read-only; mode 000 blocks read for non-root).
        const empty = `${opts.emptiesDir}/mask-${emptyIdx++}`;
        emptyFiles.push({ path: empty, maskedPath: r.path });
        a.push('--ro-bind', empty, r.path);
        maskMounts.push({ path: r.path, kind: 'file' });
      } else {
        // DIRECTORY-shaped leaf deny (existing dir OR not-yet-existing path):
        // ro-bind the shared mode-000 empty dir → real contents hidden, mount
        // read-only; mode 000 additionally blocks listing for a non-root uid
        // (root may list the empty mask, but there is no real content to see —
        // not a writable/listable tmpfs).
        a.push('--ro-bind', opts.emptyDir, r.path);
        maskMounts.push({ path: r.path, kind: 'dir' });
      }
      continue;
    }
    const projection = opts.directoryProjections?.get(r.path);
    const pinned = opts.pinnedReadOnlyDirectory?.path === r.path ? opts.pinnedReadOnlyDirectory : undefined;
    if (pinned && projection) throw new Error('pinned read-only directory cannot use a directory projection');
    if (pinned) {
      if (r.access !== 'readOnly') throw new Error('pinned bwrap source requires a readOnly rule');
      a.push('--ro-bind-fd', String(pinned.fd), r.path);
    } else if (projection) {
      if (r.access !== 'readOnly') throw new Error('private deny projection requires a read-only parent');
      a.push('--tmpfs', r.path);
      for (const child of projection) {
        const path = `${r.path === '/' ? '' : r.path}/${child.name}`;
        if (child.symlinkTarget !== undefined) {
          if (!isBunVirtualFsPath(child.symlinkTarget)) a.push('--symlink', child.symlinkTarget, path);
        } else a.push('--ro-bind', path, path);
      }
      remountRo.push(r.path);
    } else {
      a.push(r.access === 'readWrite' ? '--bind' : '--ro-bind', r.path, r.path);
    }
    exposed.push(r.path);
  }
  // Re-seal white-in-black deny masks read-only AFTER their nested carve-out
  // binds were emitted (a --remount-ro before the child bind would block the
  // mkdir; after it, the child submount keeps its own writability while the
  // tmpfs parent becomes unwritable).
  for (const p of remountRo) a.push('--remount-ro', p);

  // --unshare-pid is the process-isolation half of the sandbox (defense in
  // depth), NOT the credential seal — that is the FS deny masks above. A NESTED
  // sandbox can't mount a fresh /proc inside a new pid ns (bwrap: "Can't mount
  // proc on /newroot/proc: Operation not permitted"), so it is dropped there
  // via skipPidNamespace. The fresh `--proc /proc` (line above) still mounts
  // fine WITHOUT a new pid ns. skipPidNamespace is gated (sandbox.coreOnly
  // PidNamespaceDegrade) to core-only, where no sibling worker holds a secret
  // in env → dropping pid isolation exposes no /proc/<pid>/environ secret.
  const unshares: string[] = [];
  if (opts.unshareUser !== false) unshares.push('--unshare-user');
  if (!opts.skipPidNamespace) unshares.push('--unshare-pid');
  unshares.push('--unshare-ipc', '--unshare-uts', '--unshare-cgroup-try');
  a.push(...unshares);
  if (!policy.net) a.push('--unshare-net');
  // Namespace-root must not remount a read-only attachment bind writable.
  // Apply the same capability seal to every direct sandbox, not only network
  // policy sessions: without it CAP_SYS_ADMIN permits mount remounts.
  a.push('--cap-drop', 'ALL');
  if (opts.disableUserns !== false) a.push('--disable-userns');
  a.push('--die-with-parent', '--new-session', '--chdir', opts.chdir);
  return { args: a, emptyFiles, maskMounts };
}

// ───────────────────────────── legacy config migration ───────────────────────

/**
 * Legacy path arrays were historically tolerated in any shape: the parser ran
 * them through normalizeStringList, which silently dropped non-arrays and
 * non-string elements. Migration copies their content into the new sandboxPaths
 * field, whose strict loader rejects those shapes, so the same normalization
 * must run HERE — the migration output must always be loadable instead of
 * bricking the next daemon start.
 */
function sanitizeLegacyPathList(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((p: unknown): p is string => typeof p === 'string' && !!p.trim())
    .map(p => p.trim());
}

/**
 * Whether an on-disk `sandboxPaths` value has a shape the strict loader accepts
 * (mirrors parseBotConfigsFromText: null/absent means "not set"; a tier may be
 * absent/null or a string array). A malformed value must not make migration a
 * no-op — the legacy fields stay on disk by design, so re-running the migration
 * can repair it once.
 */
export function isLoadableSandboxPaths(raw: unknown): boolean {
  if (raw === undefined || raw === null) return true;
  if (typeof raw !== 'object' || Array.isArray(raw)) return false;
  return (['readWrite', 'readOnly', 'deny'] as const).every((tier) => {
    const value = (raw as Record<string, unknown>)[tier];
    return value === undefined
      || value === null
      || (Array.isArray(value) && value.every(p => typeof p === 'string'));
  });
}

export interface LegacySandboxFields {
  sandbox?: boolean | 'off' | 'oncall' | 'scratch';
  readIsolation?: boolean;
  sandboxReadonlyPaths?: readonly string[];
  sandboxHidePaths?: readonly string[];
  readDenyExtraPaths?: readonly string[];
}

export interface MigratedSandboxFields {
  // Tri-state preserved: a scratch bot carrying legacy path fields must NOT
  // be silently downgraded to oncall(boolean true) by the migration.
  sandbox: boolean | 'oncall' | 'scratch';
  sandboxPaths?: { readWrite?: string[]; readOnly?: string[]; deny?: string[] };
}

/**
 * old→new field mapping (lossless: the old fields' expressiveness is a subset
 * of the three-tier model). Used by the registry's load-time auto-migration,
 * which writes the NEW fields while KEEPING the old ones in bots.json — a
 * downgraded daemon reads the untouched old fields, so downgrade needs no
 * reverse script (design doc §6.2). Returns null when nothing to migrate.
 */
export function migrateLegacySandboxFields(entry: LegacySandboxFields & { sandboxPaths?: unknown }): MigratedSandboxFields | null {
  // Already on the new model in a loadable shape → nothing to do. A malformed
  // value falls through so this pass repairs it in place.
  if (entry.sandboxPaths !== undefined && isLoadableSandboxPaths(entry.sandboxPaths)) return null;
  const hasLegacy = entry.readIsolation === true
    || (entry.sandboxReadonlyPaths?.length ?? 0) > 0
    || (entry.sandboxHidePaths?.length ?? 0) > 0
    || (entry.readDenyExtraPaths?.length ?? 0) > 0;
  const onDisk = entry.sandboxPaths && typeof entry.sandboxPaths === 'object' && !Array.isArray(entry.sandboxPaths)
    ? (entry.sandboxPaths as Record<string, unknown>)
    : undefined;
  // No legacy fields to map and no malformed object worth repairing → no-op.
  // A non-object malformed value with no legacy source stays fail-closed: there
  // is nothing valid to preserve and nothing to rebuild it from.
  if (!hasLegacy && !onDisk) return null;
  // Preserve the tri-state: only oncall representations collapse to boolean
  // true; 'scratch' passes through unchanged (the old path lists are irrelevant
  // to scratch's full-root COW, but the mode itself must not be downgraded).
  const sandbox: boolean | 'oncall' | 'scratch' = entry.sandbox === 'scratch'
    ? 'scratch'
    : (entry.sandbox === true
      || entry.sandbox === 'oncall'
      || entry.readIsolation === true);
  // Legacy-derived tiers; the raw legacy fields stay on disk for downgrade.
  const legacyReadOnly = sanitizeLegacyPathList(entry.sandboxReadonlyPaths);
  const legacyDeny = [
    ...sanitizeLegacyPathList(entry.sandboxHidePaths),
    ...sanitizeLegacyPathList(entry.readDenyExtraPaths),
  ];
  // A non-array tier (the #2530 scalar typo: deny:"~/.ssh", or a number/object)
  // carries no extractable path. With no legacy tier to rebuild it from,
  // "repairing" would delete the field and silently widen the sandbox BEFORE the
  // parser runs, so its accurate field error would never surface — the exact
  // defect #2530 set out to remove. Bail out and let the strict loader reject.
  // An all-invalid ARRAY is different: it holds zero valid strings, so dropping
  // it loses nothing. readWrite has no legacy source at all.
  const scalarTierWithoutSource = (raw: unknown, legacyList: string[]): boolean =>
    raw !== undefined && raw !== null && !Array.isArray(raw) && legacyList.length === 0;
  if (
    scalarTierWithoutSource(onDisk?.readWrite, [])
    || scalarTierWithoutSource(onDisk?.readOnly, legacyReadOnly)
    || scalarTierWithoutSource(onDisk?.deny, legacyDeny)
  ) {
    return null;
  }
  // The on-disk tiers are the dashboard/CLI-written source of truth: sanitize
  // them in place (dropping only unloadable elements). Legacy fills a tier only
  // when the on-disk tier is absent or empties out — never overwrite a surviving
  // valid on-disk entry, which would silently widen the sandbox.
  const mergeTier = (onDiskRaw: unknown, legacyList: string[]): string[] | undefined => {
    const fromDisk = sanitizeLegacyPathList(onDiskRaw);
    if (fromDisk.length) return fromDisk;
    return legacyList.length ? legacyList : undefined;
  };
  // readWrite has no legacy source (the old field set never expressed it).
  const readWrite = sanitizeLegacyPathList(onDisk?.readWrite);
  const readOnly = mergeTier(onDisk?.readOnly, legacyReadOnly);
  const deny = mergeTier(onDisk?.deny, legacyDeny);
  const sandboxPaths: NonNullable<MigratedSandboxFields['sandboxPaths']> = {};
  if (readWrite.length) sandboxPaths.readWrite = readWrite;
  if (readOnly?.length) sandboxPaths.readOnly = readOnly;
  if (deny?.length) sandboxPaths.deny = [...new Set(deny)];
  const hasAnyTier = readWrite.length > 0 || (readOnly?.length ?? 0) > 0 || (deny?.length ?? 0) > 0;
  return {
    sandbox,
    ...(hasAnyTier ? { sandboxPaths } : {}),
  };
}
