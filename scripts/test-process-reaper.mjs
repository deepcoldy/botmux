/**
 * Process cleanup shared by the tmux test fence and the Bun test runner.
 *
 * A tmux socket is not a durable process handle: a failed kill-server followed
 * by rmSync makes the server unreachable while leaving it alive. The fence shim
 * therefore records the server pid plus its start identity BEFORE the socket
 * can disappear. Reapers verify that identity before signalling, so a stale
 * record cannot kill an unrelated process after pid reuse.
 *
 * Sandbox labs additionally register their unique fake-CLI pathname. Linux's
 * /proc cmdline is then an ownership proof even after the lab directory has
 * been deleted; no broad process-name, tmux-socket or host-fleet scan is used.
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as nodeFs from 'node:fs';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';

// Capture the REAL fs functions at module evaluation (the tmux fence preload
// imports this module before any test file runs). Bun's vi.mock('node:fs') can
// replace the module afterwards with a recursive mock (e.g. a skipped-under-Bun
// test that still registers a mock factory), and live named bindings would then
// recurse into that mock during global teardown. Destructured references taken
// now stay immune. Same defense as test/helpers/tmux-fence.ts.
const {
  appendFileSync, chmodSync, existsSync, mkdirSync, readdirSync, readFileSync,
  readlinkSync, realpathSync, rmSync, statSync,
} = nodeFs;

export const TMUX_SERVER_LOG_BASENAME = 'tmux-servers.tsv';
export const SANDBOX_SCRIPT_LOG_BASENAME = 'sandbox-scripts.log';
// A Bun child records each short fence root here so its outer runner can reap
// and remove roots that live outside the child's scratch directory.
export const TMUX_FENCE_ROOTS_BASENAME = 'tmux-fence-roots.log';

const PS_ENV = () => ({ ...process.env, LC_ALL: 'C' });
const sleep = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

function psField(pid, field) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return { ok: false, value: null };
  const result = spawnSync('ps', ['-p', String(pid), '-o', `${field}=`], {
    encoding: 'utf8', env: PS_ENV(), timeout: 3_000,
  });
  if (result.error || result.signal) return { ok: false, value: null };
  if (result.status !== 0) {
    // POSIX ps uses an empty status-1 result for "no such process". Any other
    // failure is inspection-unknown, never proof that the process died.
    const empty = !String(result.stdout ?? '').trim() && !String(result.stderr ?? '').trim();
    return { ok: result.status === 1 && empty, value: null };
  }
  const value = String(result.stdout ?? '').trim().replace(/\s+/g, ' ');
  return { ok: true, value: value || null };
}

function processIdentityState(pid) {
  const state = psField(pid, 'stat');
  if (!state.ok) return { kind: 'unknown', identity: null };
  if (!state.value || state.value.startsWith('Z')) return { kind: 'dead', identity: null };
  const started = psField(pid, 'lstart');
  const command = psField(pid, 'comm');
  if (!started.ok || !command.ok) return { kind: 'unknown', identity: null };
  if (!started.value || !command.value) return { kind: 'unknown', identity: null };
  return { kind: 'alive', identity: `${started.value}|${command.value}` };
}

/** Start time + executable identity, or null for dead/zombie/unknown processes. */
export function testProcessIdentity(pid) {
  return processIdentityState(pid).identity;
}

/** false also covers a DIFFERENT live identity: the original process is gone. */
function sameLiveProcess(pid, identity) {
  const state = processIdentityState(pid);
  if (state.kind === 'unknown') return undefined;
  if (state.kind === 'dead') return false;
  return identity !== null && state.identity === identity;
}

function queryTmuxServer(tmux, socket, env) {
  const result = spawnSync(tmux, ['-S', socket, 'display-message', '-p', '#{pid}'], {
    encoding: 'utf8', env, timeout: 3_000,
  });
  const pid = Number(String(result.stdout ?? '').trim());
  if (result.error || result.status !== 0 || !Number.isSafeInteger(pid) || pid <= 1) return null;
  const identity = testProcessIdentity(pid);
  return identity ? { pid, identity, socket } : null;
}

/**
 * Three-state liveness probe for the target tmux socket via the tmux protocol.
 * Returns:
 *  - 'responding': `display-message` exited 0 with a positive pid (a server is
 *    serving the socket; identity is not gated on the flaky ps probe);
 *  - 'not-running': tmux exited non-zero with an explicit no-server / missing
 *    socket / connection-refused diagnostic (authoritative death evidence);
 *  - 'unknown': spawn error, ETIMEDOUT/signal, or an unrecognized non-zero exit
 *    / invalid output. A timeout only means "no answer in time" and must NOT be
 *    treated as death (Kimi R7 P2: a replacement server under load can time out
 *    the probe while alive).
 */
export function socketProbeState(tmux, socket, env, timeoutMs = 2_000) {
  const r = spawnSync(tmux, ['-S', socket, 'display-message', '-p', '#{pid}'], {
    encoding: 'utf8', env, timeout: timeoutMs,
  });
  if (r.error || r.signal) return 'unknown';
  if (r.status === 0) {
    const pid = Number(String(r.stdout ?? '').trim());
    return Number.isSafeInteger(pid) && pid > 1 ? 'responding' : 'unknown';
  }
  const text = `${r.stderr ?? ''}\n${r.stdout ?? ''}`;
  // Permission/access errors are NOT absence proof (Kimi R8 P2-2): the socket
  // can exist with a live server while the probe user is denied access.
  if (/permission denied|operation not permitted|access is denied/i.test(text)) {
    return 'unknown';
  }
  // Explicit, timely absence diagnostics from tmux/the OS. The bare
  // "error connecting to" prefix is intentionally not matched (it also prefixes
  // the permission-denied form); "no such file or directory" covers a missing
  // socket path and "connection refused" covers a socket with no listener.
  if (/no server running|can't find socket|cannot find socket|no such file or directory|connection refused/i.test(text)) {
    return 'not-running';
  }
  return 'unknown';
}

/**
 * The post-kill /proc scan plus ps identity probe can report
 * `inspection_unknown` transiently on a loaded Ubuntu CI runner (concurrent
 * test-file teardowns, ps spawn timeout). When `tmux kill-server` succeeded
 * (status 0) for the target socket, corroborate death through the tmux socket
 * protocol itself: two consecutive EXPLICIT not-running probes within the
 * deadline prove the target server is gone, so the false inspection_unknown
 * entry is dropped. Probe timeouts / unknown states do not count and the
 * failure is kept (fail-closed): callers retain the root and fail loudly.
 * (申晗 12-01 CI 红五分片；Kimi R7 指出 timeout 不得当死亡证明。)
 */
export function reconcileSocketInspection(result, tmux, socket, env, deadlineMs = RECONCILE_NOT_RUNNING_DEADLINE_MS, eligibleSockets = null) {
  const hasUnknown = result.tmuxFailed.some(
    f => f.identity === 'inspection_unknown' && f.socket === socket,
  );
  // Holder-backed uncertainty must not be cleared by a pathname probe: an
  // unlinked/foreign holder can keep the socket inode alive while connect()
  // still refuses at the pathname. Only sockets with a complete scan and no
  // holder evidence are authoritative absence candidates.
  if (eligibleSockets !== null && !eligibleSockets.has(socket)) return result;
  // The three-state probe is the authoritative settlement: only two consecutive
  // EXPLICIT not-running diagnostics clear the uncertainty. A timeout /
  // permission / unknown probe keeps the failure (fail-closed). The pass's own
  // killServerStatus is not required here because the server may have been
  // killed by an earlier pass (e.g. the gap-close pass on an already-dead
  // socket returns kill-server status 1).
  if (!hasUnknown) return result;
  let notRunningStreak = 0;
  const deadline = Date.now() + deadlineMs;
  while (Date.now() < deadline) {
    const state = socketProbeState(tmux, socket, env, RECONCILE_PROBE_TIMEOUT_MS);
    if (state === 'not-running') {
      notRunningStreak++;
      if (notRunningStreak >= 2) break;
    } else {
      notRunningStreak = 0;
    }
    sleep(150);
  }
  if (notRunningStreak < 2) return result;
  const tmuxFailed = result.tmuxFailed.filter(
    f => !(f.identity === 'inspection_unknown' && f.socket === socket),
  );
  return { ...result, tmuxFailed, ok: tmuxFailed.length === 0 };
}

function appendUnique(path, line, previous = '') {
  mkdirSync(dirname(path), { recursive: true });
  const existing = previous || (existsSync(path) ? readFileSync(path, 'utf8') : '');
  if (existing.split('\n').includes(line)) return;
  appendFileSync(path, `${line}\n`);
}

/** Capture a private tmux server before its socket can be removed. */
export function registerTmuxServer(tmux, socket, options = {}) {
  const env = options.env ?? process.env;
  const ref = queryTmuxServer(tmux, socket, env);
  const serverLog = options.serverLog ?? env.BOTMUX_TMUX_SERVER_LOG;
  if (ref && serverLog) appendUnique(serverLog, `${ref.pid}\t${ref.identity}\t${ref.socket}`);
  return ref;
}

/** Register one lab-unique script path for last-chance sandbox process cleanup. */
export function registerSandboxScriptForCleanup(script, env = process.env) {
  const path = resolve(script);
  const log = env.BOTMUX_TEST_SANDBOX_SCRIPT_LOG;
  if (!log || !isAbsolute(path)) return;
  appendUnique(log, path);
}

function registryFiles(root, basename) {
  const files = [];
  const direct = join(root, basename);
  if (existsSync(direct)) files.push(direct);
  let entries = [];
  try { entries = readdirSync(root, { withFileTypes: true }); } catch { return files; }
  // Bun can surface undefined (rather than throwing) when the fence root is
  // removed concurrently during teardown. A vanished root holds no registry.
  if (!Array.isArray(entries)) return files;
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith('bmxt-')) continue;
    const nested = join(root, entry.name, basename);
    if (existsSync(nested)) files.push(nested);
  }
  return files;
}

function registeredServers(root) {
  const refs = new Map();
  for (const file of registryFiles(root, TMUX_SERVER_LOG_BASENAME)) {
    let lines = [];
    try { lines = readFileSync(file, 'utf8').split('\n').filter(Boolean); } catch { continue; }
    for (const line of lines) {
      const [rawPid, identity, socket] = line.split('\t');
      const pid = Number(rawPid);
      if (!Number.isSafeInteger(pid) || pid <= 1 || !identity || !socket?.startsWith('/')) continue;
      refs.set(`${pid}\t${identity}\t${socket}`, { pid, identity, socket });
    }
  }
  return [...refs.values()];
}

/**
 * AF_UNIX stream sockets stay in SS_UNCONNECTED while listening (the state
 * column is "01"); accepted/connected sockets are SS_CONNECTED ("03"). A
 * lingering connected row (server-side accepted fd or a client socket) keeps
 * the pathname in /proc/net/unix after the listener is gone and must not be
 * read as a live holder. `ss -xl` prints LISTEN for the "01" row.
 */
const UNIX_SOCKET_STATE_LISTEN = '01';

/**
 * Parse /proc/net/unix rows for the target socket paths. `inodeToSocket`
 * covers every matching row (used to map tmux server fds, including accepted
 * sockets); `listenerInodes` covers only listening sockets, which are the
 * evidence that a server still binds the pathname. Exported as a pure seam so
 * the state classification is unit-testable without a real socket table.
 */
export function parseUnixSocketTable(table, sockets) {
  const inodeToSocket = new Map();
  const listenerInodes = new Set();
  for (const line of String(table ?? '').split('\n')) {
    const fields = line.trim().split(/\s+/);
    if (fields.length < 8 || !/^\d+$/.test(fields[6] ?? '')) continue;
    const inode = fields[6];
    const path = fields.slice(7).join(' ').replace(/ \(deleted\)$/, '');
    if (!sockets.has(path)) continue;
    inodeToSocket.set(inode, path);
    if (fields[5] === UNIX_SOCKET_STATE_LISTEN) listenerInodes.add(inode);
  }
  return { inodeToSocket, listenerInodes };
}

/** Socket -> outstanding start intents. `done` is written by the shim monitor
 * only after the exec'd client has exited. The per-start intent token prevents
 * a stale monitor from closing a later pending record after PID reuse. */
function registeredServerIntents(root) {
  const intents = new Map();
  for (const file of registryFiles(root, TMUX_SERVER_LOG_BASENAME)) {
    let lines = [];
    try { lines = readFileSync(file, 'utf8').split('\n').filter(Boolean); } catch { continue; }
    for (const line of lines) {
      const isPending = line.startsWith('pending\t');
      const isDone = line.startsWith('done\t');
      if (!isPending && !isDone) continue;
      const [, socket, rawPid, token = ''] = line.split('\t');
      if (!socket?.startsWith('/')) continue;
      const entry = intents.get(socket) ?? { clients: [], legacy: false };
      const pid = Number(rawPid);
      if (isPending) {
        if (Number.isSafeInteger(pid) && pid > 1) entry.clients.push({ pid, token });
        else entry.legacy = true;
      } else if (Number.isSafeInteger(pid) && pid > 1) {
        const index = entry.clients.findIndex(client => client.pid === pid && client.token === token);
        if (index >= 0) entry.clients.splice(index, 1);
      }
      intents.set(socket, entry);
    }
  }
  return intents;
}

/**
 * Content fingerprint of every registry/intent log under `root`. The parsed
 * intent map erases a pending+done pair once the token is consumed, so a
 * generation counter over raw lines is needed to notice that a client
 * completed a whole start cycle after the wrapper's snapshot and may have
 * bound a replacement server.
 */
function registrySignature(root) {
  const parts = [];
  for (const file of registryFiles(root, TMUX_SERVER_LOG_BASENAME).sort()) {
    try {
      parts.push(`${file}:${readFileSync(file, 'utf8')}`);
    } catch {
      parts.push(`${file}:missing`);
    }
  }
  return parts.join('\n');
}

/**
 * Writer/cleanup closing protocol. Two scopes share one registry-wide mkdir
 * mutex (the fence shim serializes its marker check + pending append with it):
 *
 *  - registry closing marker `<root>/tmux-servers.tsv.closing` is set by the
 *    outer root sweep (`reapRegisteredTestProcesses`) and rejects EVERY writer
 *    sharing that registry;
 *  - a durable per-socket marker `<root>/closing/s-<sanitized-socket>` is set
 *    by targeted `killPrivateTmuxServerSettled` cleanup. It lives in the
 *    registry root, NOT in the socket root, so it survives the caller's root
 *    deletion and keeps rejecting late writers for that unique socket.
 *
 * Rejection evidence is appended to the matching `.closing-rejected` log and
 * the cleanup fails closed instead of deleting the root. The shim and this
 * module derive identical paths from the SERVER_LOG the shim was given.
 */
export const TMUX_WRITER_LOCK_BASENAME = `${TMUX_SERVER_LOG_BASENAME}.writer-lock`;
const WRITER_LOCK_TIMEOUT_MS = 10_000;

/**
 * External state shared by the outer runner and shim children on one host.
 * Fixed /tmp (not os.tmpdir() and not an env override) so a per-process
 * TMPDIR/env difference cannot split runner and shim into different stores.
 * 1777 + sticky: every uid on the host can create its own unique key file,
 * but cannot delete another uid's evidence.
 */
export function tmuxClosingStateDir() {
  const dir = join('/tmp', 'botmux-tmux-closing');
  try {
    mkdirSync(dir, { recursive: true, mode: 0o1777 });
    try { chmodSync(dir, 0o1777); } catch { /* owner-only chmod; mode already right for same uid */ }
  } catch { /* exists / foreign owner */ }
  return dir;
}

/** Canonical absolute registry dir so relative paths cannot loop in the shim. */
function canonicalRegistryDir(dir) {
  try { return realpathSync(dir); } catch { return resolve(dir); }
}

/**
 * Collision-free bounded filename key. The shim computes the same SHA-256 via
 * sha256sum/shasum; hashing raw UTF-8 bytes handles non-ASCII paths and keeps
 * `a-b`/`a_b` (or any distinct paths) from colliding.
 */
function sha256Hex(value) {
  return createHash('sha256').update(String(value), 'utf8').digest('hex');
}
export function tmuxRegistryClosingKey(registryDir) {
  return sha256Hex(registryDir);
}

/** Every registry directory reachable under `root` (top + nested bmxt-*).
 * Always includes the sweep root itself: a root that contains only a nested
 * registry must still get a tombstone so a later sibling inherits closing. */
function registryDirsUnder(root) {
  const dirs = new Set([canonicalRegistryDir(root)]);
  for (const file of registryFiles(root, TMUX_SERVER_LOG_BASENAME)) {
    dirs.add(canonicalRegistryDir(dirname(file)));
  }
  return [...dirs];
}

/**
 * Create a closing marker as a real directory. `EEXIST` from mkdir is not
 * enough: a dangling symlink (or a stray file) makes `mkdir` fail while the
 * shim's `-d` test treats it as absent and starts a server. Validate the type,
 * reclaim an invalid marker, and fail closed if it cannot be replaced.
 */
function ensureClosingMarker(markerPath) {
  try {
    mkdirSync(markerPath);
    return { ok: true };
  } catch (error) {
    if (error?.code !== 'EEXIST') return { ok: false, reason: `closing-error:${error?.code ?? 'UNKNOWN'}:${error?.message ?? String(error)}` };
    let isDir = false;
    try { isDir = statSync(markerPath).isDirectory(); } catch { /* dangling/unreadable */ }
    if (isDir) return { ok: true };
    try {
      rmSync(markerPath, { recursive: true, force: true });
      mkdirSync(markerPath);
      return { ok: true };
    } catch (retryError) {
      return { ok: false, reason: `closing-error:${retryError?.code ?? 'UNKNOWN'}:${retryError?.message ?? String(retryError)}` };
    }
  }
}

/**
 * EACCES/EPERM means the registry is owned by another uid (the cross-uid
 * read-only sweep test, or a foreign fixture). The closing protocol cannot be
 * enforced there; the ordinary scan ownership filter already skips foreign
 * processes, so this degrades to the legacy best-effort sweep instead of
 * turning a permission boundary into a cleanup failure.
 */
function closingPermissionDenied(reason) {
  return /(?:lock|closing)-error:(?:EACCES|EPERM)\b/.test(String(reason ?? ''));
}

function registryWriterLockPath(registryDir) {
  return join(registryDir, TMUX_WRITER_LOCK_BASENAME);
}
function externalClosingMarkerPath(env, registryDir) {
  return join(tmuxClosingStateDir(env), `${tmuxRegistryClosingKey(registryDir)}.closing`);
}
function externalRejectLogPath(env, registryDir) {
  return join(tmuxClosingStateDir(env), `${tmuxRegistryClosingKey(registryDir)}.rejected`);
}
/** Per-socket key hash of registry dir + NUL + socket (exported for tests). */
export function tmuxSocketClosingKey(registryDir, socket) {
  return sha256Hex(`${registryDir}\0${socket}`);
}
/**
 * Per-socket final-close tombstone is also external: when the registry log
 * lives inside the tmux root that cleanup deletes (the common integration
 * layout), an in-root marker would disappear with the tree. The key includes
 * the registry dir so equal socket paths in different roots stay distinct.
 */
function socketClosingMarkerPath(env, registryDir, socket) {
  return join(
    tmuxClosingStateDir(env),
    `s-${tmuxSocketClosingKey(canonicalRegistryDir(registryDir), socket)}.closing`,
  );
}
function socketRejectLogPath(env, registryDir, socket) {
  return `${socketClosingMarkerPath(env, registryDir, socket)}.rejected`;
}

function acquireRegistryWriterLock(root, timeoutMs = WRITER_LOCK_TIMEOUT_MS) {
  try { mkdirSync(root, { recursive: true, mode: 0o700 }); } catch { /* root may vanish */ }
  const lock = registryWriterLockPath(root);
  const deadline = Date.now() + Math.max(0, timeoutMs);
  for (;;) {
    try {
      mkdirSync(lock);
      return { ok: true, lock };
    } catch (error) {
      if (error?.code !== 'EEXIST') return { ok: false, reason: `lock-error:${error?.code ?? 'UNKNOWN'}:${error?.message ?? String(error)}`, lock };
      if (Date.now() >= deadline) return { ok: false, reason: 'writer_lock_timeout', lock };
      sleep(25);
    }
  }
}

function releaseRegistryWriterLock(lock) {
  if (!lock) return;
  try { rmSync(lock, { recursive: true, force: true }); } catch { /* already gone */ }
}

/**
 * Final registry close for root and every nested bmxt-* registry: best-effort
 * writer mutex, then create the EXTERNAL tombstone outside `root`. The marker
 * is created even when the in-registry lock is EACCES (foreign uid): the
 * world-writable sticky state dir still holds the gate and shim writers check
 * the tombstone before/without that lock.
 */
export function beginRegistryClosing(root, timeoutMs = WRITER_LOCK_TIMEOUT_MS, env = process.env) {
  const failures = [];
  for (const dir of registryDirsUnder(root)) {
    const acquired = acquireRegistryWriterLock(dir, timeoutMs);
    try {
      const ensured = ensureClosingMarker(externalClosingMarkerPath(env, dir));
      if (!ensured.ok) failures.push(`${dir}:${ensured.reason}`);
    } finally {
      if (acquired.ok) releaseRegistryWriterLock(acquired.lock);
    }
  }
  return failures.length === 0 ? { ok: true } : { ok: false, reason: failures.join(';') };
}

/**
 * External durable per-socket closing marker. The in-registry mutex is
 * best-effort (foreign-uid registry still gets the external gate).
 */
export function beginSocketClosing(root, socket, timeoutMs = WRITER_LOCK_TIMEOUT_MS, env = process.env) {
  const acquired = acquireRegistryWriterLock(root, timeoutMs);
  try {
    const ensured = ensureClosingMarker(socketClosingMarkerPath(env, root, socket));
    if (!ensured.ok) return { ok: false, reason: ensured.reason, lock: acquired.lock };
    return { ok: true, lock: acquired.lock };
  } finally {
    if (acquired.ok) releaseRegistryWriterLock(acquired.lock);
  }
}

/** Read external registry-wide rejection evidence across root/nested dirs. */
export function readRegistryRejections(root, env = process.env) {
  const lines = [];
  for (const dir of registryDirsUnder(root)) {
    try {
      lines.push(...readFileSync(externalRejectLogPath(env, dir), 'utf8')
        .split('\n').map(line => line.trim()).filter(Boolean));
    } catch { /* no evidence */ }
  }
  return lines;
}

/** Read external per-socket rejection evidence. */
export function readSocketRejections(root, socket, env = process.env) {
  try {
    return readFileSync(socketRejectLogPath(env, root, socket), 'utf8')
      .split('\n').map(line => line.trim()).filter(Boolean);
  } catch { return []; }
}

/** Drain writer critical sections and read external registry rejections. */
export function drainRegistryWriters(root, timeoutMs = WRITER_LOCK_TIMEOUT_MS, env = process.env) {
  const rejections = [];
  for (const dir of registryDirsUnder(root)) {
    const acquired = acquireRegistryWriterLock(dir, timeoutMs);
    if (!acquired.ok) {
      if (!closingPermissionDenied(acquired.reason)) {
        return { ok: false, reason: `${dir}:${acquired.reason}`, rejections };
      }
      continue;
    }
    rejections.push(...readRegistryRejections(dir, env));
    releaseRegistryWriterLock(acquired.lock);
  }
  return { ok: true, rejections };
}

/** Drain the writer critical section and read one socket's rejection evidence. */
export function drainSocketWriters(root, socket, timeoutMs = WRITER_LOCK_TIMEOUT_MS, env = process.env) {
  const acquired = acquireRegistryWriterLock(root, timeoutMs);
  if (!acquired.ok) return { ok: false, reason: acquired.reason, rejections: [] };
  const rejections = readSocketRejections(root, socket, env);
  releaseRegistryWriterLock(acquired.lock);
  return { ok: true, rejections };
}

function inspectLsofTmuxServers(output, sockets, identityForPid = testProcessIdentity) {
  const refs = new Map();
  const holderSockets = new Set();
  const unknownHolderSockets = new Set();
  let ok = true;
  let pid;
  let command;
  for (const line of output.split('\n')) {
    if (line.startsWith('p')) { pid = Number(line.slice(1)); command = undefined; continue; }
    if (line.startsWith('c')) { command = line.slice(1); continue; }
    if (!line.startsWith('n') || !Number.isSafeInteger(pid) || pid <= 1) continue;
    if (command !== 'tmux: server' && command !== 'tmux') continue;
    const socket = line.slice(1).replace(/ \(deleted\)$/, '');
    if (!sockets.has(socket)) continue;
    // Holder evidence does not depend on ps/start-identity inspection. Even an
    // unidentified holder vetoes socket-path absence as proof of process death.
    holderSockets.add(socket);
    const identity = identityForPid(pid);
    if (!identity) { ok = false; unknownHolderSockets.add(socket); continue; }
    refs.set(`${pid}\t${socket}`, { pid, identity, socket });
  }
  return { ok, refs: [...refs.values()], scanComplete: true, holderSockets, unknownHolderSockets };
}

/** Parse `lsof -n -U -F pcn` for non-Linux hosts (notably macOS). */
export function parseLsofTmuxServers(output, sockets, identityForPid = testProcessIdentity) {
  const { ok, refs } = inspectLsofTmuxServers(output, sockets, identityForPid);
  return { ok, refs };
}

function discoverLsofTmuxServers(sockets) {
  const result = spawnSync('lsof', ['-n', '-U', '-F', 'pcn'], {
    encoding: 'utf8', timeout: 3_000,
  });
  if (result.error || result.status !== 0) {
    return {
      ok: false, refs: [], scanComplete: false,
      holderSockets: new Set(), unknownHolderSockets: new Set(),
      scanErrors: [{
        op: 'lsof',
        code: result.error?.code ?? (result.status === 0 ? 'UNKNOWN' : `exit:${result.status}`),
        message: result.error?.message ?? `lsof exited ${result.status}`,
      }],
    };
  }
  return inspectLsofTmuxServers(String(result.stdout ?? ''), sockets);
}

/**
 * Resolve socket intents without depending on a concurrent registration hook.
 * Linux keeps the listening path in /proc/net/unix even after unlink, and the
 * server fd carries the matching inode. That pair proves ownership after the
 * directory is gone; a pid captured later is only used with its start identity.
 */
function discoverTmuxServers(sockets) {
  if (sockets.size === 0) {
    return { ok: true, refs: [], scanComplete: true, holderSockets: new Set(), unknownHolderSockets: new Set() };
  }
  if (process.platform !== 'linux') return discoverLsofTmuxServers(sockets);
  /** Structured evidence for why a scan was incomplete, so CI logs can tell
   * EACCES/EMFILE/EAGAIN/non-dumpable apart instead of only "scan failed". */
  const scanErrors = [];
  const scanError = (op, error, extra = {}) => {
    scanErrors.push({
      op,
      code: error?.code ?? 'UNKNOWN',
      message: error?.message ?? String(error),
      ...extra,
    });
  };
  const incompleteScan = (op, error, extra = {}) => {
    scanError(op, error, extra);
    return { ok: false, refs: [], scanComplete: false, holderSockets: new Set(), unknownHolderSockets: new Set(), scanErrors };
  };
  let table;
  try { table = readFileSync('/proc/net/unix', 'utf8'); } catch (error) {
    return incompleteScan('readProcNetUnix', error);
  }
  const { inodeToSocket, listenerInodes } = parseUnixSocketTable(table, sockets);
  const mappedInodes = new Set();
  const refs = new Map();
  const holderSockets = new Set();
  const unknownHolderSockets = new Set();
  // tmux:server pids whose fd directory denied access (cross-job same-uid
  // servers on a shared self-hosted host, or non-dumpable processes). They can
  // hold a foreign socket but must not veto absence for unrelated target paths;
  // /proc/net/unix presence is used below for per-socket fail-closed.
  const uninspectableHolderPids = new Set();
  let ok = true;
  // Holder evidence has a separate completeness bit: failure to read a matching
  // holder's ps identity makes `ok` false, but must not make an unrelated
  // holder-less socket ineligible for death corroboration. Conversely, any
  // structural table/process/comm inspection failure vetoes absence for all
  // sockets in this scan because a holder could have been missed. Per-pid fd
  // EACCES is scoped: the unix table still proves which target paths exist.
  let scanComplete = true;
  let entries = [];
  try { entries = readdirSync('/proc'); } catch (error) {
    return incompleteScan('readProc', error);
  }
  const reaperUid = typeof process.geteuid === 'function' ? process.geteuid() : null;
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    if (reaperUid !== null) {
      let ownerUid;
      try { ownerUid = statSync(join('/proc', entry)).uid; }
      catch (error) {
        if (error?.code !== 'ENOENT' && error?.code !== 'ESRCH') {
          ok = false;
          scanComplete = false;
          scanError('statProcUid', error, { pid: Number(entry) });
        }
        continue;
      }
      // The fence and its outer runner start every test server under their own
      // uid. Never inspect or signal another uid's tmux fleet: on a non-root CI
      // runner, scandir on an unrelated root server's fd fails with EACCES and
      // must not turn an otherwise-provable private absence into unknown.
      if (ownerUid !== reaperUid) continue;
    }
    let comm;
    try { comm = readFileSync(`/proc/${pid}/comm`, 'utf8').trim(); } catch (error) {
      if (error?.code !== 'ENOENT' && error?.code !== 'ESRCH') {
        ok = false;
        scanComplete = false;
        scanError('readComm', error, { pid });
      }
      continue;
    }
    if (comm !== 'tmux: server') continue;
    let fds = [];
    try { fds = readdirSync(`/proc/${pid}/fd`); } catch (error) {
      if (error?.code !== 'ENOENT' && error?.code !== 'ESRCH') {
        // A same-uid but uninspectable tmux server (cross-job/non-dumpable on
        // a shared host). Do not globally veto: the /proc/net/unix presence pass
        // below fail-closes only target sockets this pid could hold.
        uninspectableHolderPids.add(pid);
        scanError('readProcFd', error, { pid });
      }
      continue;
    }
    for (const fd of fds) {
      let target;
      try { target = readlinkSync(`/proc/${pid}/fd/${fd}`); } catch (error) {
        if (error?.code !== 'ENOENT' && error?.code !== 'ESRCH') {
          // Same scoping as readProcFd: the socket table presence pass decides
          // whether a target path is still alive without this fd mapping.
          uninspectableHolderPids.add(pid);
          scanError('readlinkProcFd', error, { pid, fd });
        }
        continue;
      }
      const match = /^socket:\[(\d+)\]$/.exec(target);
      const socket = match ? inodeToSocket.get(match[1]) : undefined;
      if (!socket) continue;
      mappedInodes.add(match[1]);
      // Record the holder before ps identity inspection. This includes sockets
      // whose pathname has already been unlinked: a later "no such file" probe
      // must not erase this contrary evidence and leave the live server behind.
      holderSockets.add(socket);
      const identity = testProcessIdentity(pid);
      if (!identity) { ok = false; unknownHolderSockets.add(socket); continue; }
      refs.set(`${pid}\t${socket}`, { pid, identity, socket });
    }
  }
  // Any table row for a target path whose inode no readable tmux:server fd
  // maps to is holder evidence: a LISTEN (St=01) row is the bound socket; a
  // connected (St=03) row is the server-side accepted socket and can remain
  // after the listener closes while the server is still alive (e.g. fd scan
  // EACCES for a foreign/non-dumpable pid). Teardown lag makes such rows
  // transient; the settled wrapper rescans within its budget. Per-inode mapping
  // keeps the uncertainty socket-local: an unrelated uninspectable tmux pid
  // with no row for this path does not veto it.
  classifyPresentInodes(inodeToSocket, mappedInodes, unknownHolderSockets);
  return {
    ok,
    refs: [...refs.values()],
    scanComplete,
    holderSockets,
    unknownHolderSockets,
    scanErrors,
    uninspectableHolderPids: [...uninspectableHolderPids],
    listenerSockets: [...new Set([...listenerInodes].map(inode => inodeToSocket.get(inode)).filter(Boolean))],
    presentSockets: [...new Set(inodeToSocket.values())],
  };
}

/**
 * Flag every present socket inode without a readable tmux:server fd mapping.
 * Exported for deterministic unit tests without a real EACCES / non-dumpable
 * process. `inodeToSocket` maps every observed row (any unix socket state);
 * `mappedInodes` are socket inodes reachable through a scanned tmux server fd.
 */
export function classifyPresentInodes(inodeToSocket, mappedInodes, unknownHolderSockets) {
  for (const [inode, socket] of inodeToSocket) {
    if (!mappedInodes.has(inode)) unknownHolderSockets.add(socket);
  }
}

/** Socket-probe reconciliation eligibility. A pathname probe is authoritative
 *  only when the scan is complete and the socket has NO holder-backed
 *  uncertainty: an entry in unknownHolderSockets (ps-unknown live holder,
 *  EACCES/uninspectable holder) must never be cleared by pathname not-running,
 *  since an unlinked holder can survive while connect refuses at the path. A
 *  known identified holder that was reaped is not in that set, and a lingering
 *  table entry may still be cleared by two explicit not-running probes.
 *  Exported for deterministic unit tests. */
export function absenceEligibleSockets(intentSockets, scanComplete, unknownHolderSockets) {
  if (!scanComplete) return new Set();
  return new Set([...intentSockets].filter(socket => !unknownHolderSockets.has(socket)));
}

function reapingCandidates(registered, intents, discover = discoverTmuxServers) {
  const discovered = discover(new Set(intents.keys()));
  const refs = new Map();
  for (const ref of [...registered, ...discovered.refs]) refs.set(`${ref.pid}\t${ref.identity}\t${ref.socket}`, ref);
  // Registered rows are append-only history: a dead server's row must not hide
  // a later start on the same socket. Only a current discovery settles an intent.
  const pending = [...intents.keys()].filter(socket => !discovered.refs.some(ref => ref.socket === socket));
  // Keep one unresolved record per socket, not merely per socket without a
  // usable ref. An identified replacement and an unidentified old holder can
  // coexist on the same pathname; the former must not hide the latter.
  //
  // Two distinct uncertainty sources must not be conflated:
  //  - an unidentified holder identity is socket-local and is reported via
  //    unknownHolderSockets below; it must not blanket-mark unrelated
  //    holder-less sockets (otherwise one socket's failing ps spawn creates
  //    inspection_unknown rows for every socket in the root);
  //  - a structurally incomplete scan (scanComplete=false) is globally
  //    inconclusive: a holder may have been missed on any socket, so every
  //    pending socket stays unresolved even if it already has a recognized ref.
  const unresolvedSockets = new Set(discovered.scanComplete ? [] : pending);
  if (!discovered.scanComplete) {
    for (const socket of intents.keys()) unresolvedSockets.add(socket);
  }
  for (const socket of discovered.unknownHolderSockets) unresolvedSockets.add(socket);
  const unresolved = [...unresolvedSockets]
    .map(socket => ({ pid: 0, identity: 'inspection_unknown', socket }));
  // Socket-probe reconciliation is authoritative only when the scan is
  // complete and there is no uninspectable holder that could keep THIS path's
  // unix-table entry alive (an old unlinked EACCES holder masked by a readable
  // replacement). A path absent from the table is safe; ps-identity unknown for
  // a readable/reaped holder still uses the two-probe absence proof.
  const noHolderSockets = absenceEligibleSockets(
    intents.keys(),
    discovered.scanComplete,
    discovered.unknownHolderSockets ?? new Set(),
  );
  return {
    refs: [...refs.values()],
    discoveredRefs: discovered.refs,
    pending,
    unresolved,
    holderSockets: discovered.holderSockets,
    noHolderSockets,
    scanComplete: discovered.scanComplete,
    scanErrors: discovered.scanErrors ?? [],
    uninspectableHolderPids: discovered.uninspectableHolderPids ?? [],
    listenerSockets: discovered.listenerSockets ?? [],
    unknownHolderSockets: discovered.unknownHolderSockets ?? new Set(),
  };
}

function reapServer(ref) {
  const initial = sameLiveProcess(ref.pid, ref.identity);
  if (initial === false) return true;
  if (initial === undefined) return false;
  try { process.kill(ref.pid, 'SIGKILL'); } catch (error) {
    if (error?.code === 'ESRCH') return true;
    return false;
  }
  const deadline = Date.now() + 3_000;
  while (Date.now() < deadline) {
    const current = sameLiveProcess(ref.pid, ref.identity);
    if (current === false) return true;
    if (current === undefined) return false;
    sleep(25);
  }
  return sameLiveProcess(ref.pid, ref.identity) === false;
}

function resolveRegistryRoot(options, env) {
  return options.registryRoot
    ?? (options.serverLog ? dirname(options.serverLog)
      : env.BOTMUX_TMUX_SERVER_LOG ? dirname(env.BOTMUX_TMUX_SERVER_LOG) : undefined);
}

/**
 * Resolve the REAL tmux binary for socket-protocol death corroboration. The
 * test fence puts a refusing shim first on PATH; that shim cannot answer for
 * the private sockets, so skip it by its marker (same contract as
 * `realTmuxBinary` in test/helpers/tmux-fence.ts). Returns null when no real
 * binary is available, in which case callers keep the fail-closed result.
 */
export function resolveTmuxBinary(env = process.env) {
  for (const dir of String(env.PATH ?? '').split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, 'tmux');
    try {
      if (!statSync(candidate).isFile()) continue;
      let content = '';
      try { content = readFileSync(candidate, 'utf8'); } catch { /* real binary, not a shim */ }
      if (content.includes('refusing host tmux socket')) continue;
      return candidate;
    } catch { /* keep scanning PATH */ }
  }
  return null;
}

/**
 * One kill pass for a single socket: the `tmux kill-server` attempt plus
 * registry/discovery fallback and the death postcondition. Returns the public
 * result shape and how many current servers discovery found on the socket.
 */
function killSocketOnce(tmux, socket, options, registryRoot) {
  const env = options.env ?? process.env;
  const ref = registerTmuxServer(tmux, socket, options);
  const result = spawnSync(tmux, ['-S', socket, 'kill-server'], {
    env, stdio: 'ignore', timeout: 3_000,
  });
  const registered = ref ? [ref] : registryRoot
    ? registeredServers(registryRoot).filter(candidate => candidate.socket === socket)
    : [];
  const candidates = reapingCandidates(
    registered,
    new Set([socket]),
    options.discoverTmuxServers ?? discoverTmuxServers,
  );
  const socketRefs = candidates.refs.filter(candidate => candidate.socket === socket);
  const tmuxFailed = [...candidates.unresolved, ...socketRefs.filter(candidate => !reapServer(candidate))];
  // `handled` must mean a server was positively observed THIS pass: either the
  // pre-kill query found a live server (`ref`) or current discovery found one.
  // `socketRefs` also contains append-only registeredServers() history rows for
  // dead old servers; counting those as handled made the settle loop ignore a
  // fresh live pending intent and delete the root while a late new server came
  // up (Kimi R5 P2). Stale history refs are still reaped above as fallback.
  const currentDiscovered = candidates.discoveredRefs.filter(candidate => candidate.socket === socket);
  const handled = ref !== null || currentDiscovered.length > 0;
  return {
    result: {
      ok: tmuxFailed.length === 0
        && (ref !== null || result.status === 0 || candidates.refs.length > 0),
      killServerStatus: result.status,
      killServerError: result.error,
      tmuxFailed,
    },
    handled,
    eligibleSockets: candidates.noHolderSockets,
    detail: {
      scanComplete: candidates.scanComplete,
      scanErrors: candidates.scanErrors,
      uninspectableHolderPids: candidates.uninspectableHolderPids,
      listenerSockets: candidates.listenerSockets,
      holderSockets: [...candidates.holderSockets],
      unknownHolderSockets: [...candidates.unknownHolderSockets],
    },
  };
}

/**
 * Kill a private server and prove its original process is gone before the
 * caller removes the socket directory. A failed kill-server is only the first
 * attempt; the registered pid is the fallback and the postcondition.
 */
export function killPrivateTmuxServer(tmux, socket, options = {}) {
  const env = options.env ?? process.env;
  return killSocketOnce(tmux, socket, options, resolveRegistryRoot(options, env)).result;
}

/**
 * `killPrivateTmuxServer` plus settlement of a pending start intent for the
 * socket. The tmux fence appends `pending\t<socket>\t<clientPid>` when a
 * client announces a server start; on a loaded host the server may not bind the
 * socket until after the first kill pass, which previously let callers delete
 * the socket root while the late server stayed alive (R3 P2-2). Repeat kill
 * passes while the announcing client is alive (pid-less records get the short
 * legacy grace) and stop once a current server on the socket was reaped or the
 * intent is gone; at the startup cap report `startup_unsettled` instead of
 * success so callers keep the root and fail loudly.
 */
export function killPrivateTmuxServerSettled(tmux, socket, options = {}) {
  const env = options.env ?? process.env;
  const registryRoot = resolveRegistryRoot(options, env);
  // The pending-intent startup cap is a safety bound for a late-binding server.
  // Integration callers keep the 15s default; timing-sensitive regression
  // tests with a real detached late binder may pass a larger cap so a
  // scheduler-starved CI shard does not report startup_unsettled before the
  // late server is observed and reaped (bun-test 2/2 run 46817824763,
  // tmux-process-reaper stale-ref test took 16.8s under 4-file load).
  const parsedCap = Number(options.startupCapMs);
  const startupCapMs = Number.isSafeInteger(parsedCap) && parsedCap > 0 ? parsedCap : INTENT_STARTUP_CAP_MS;
  const parsedSettle = Number(options.reconcileDeadlineMs);
  const settleBudgetMs = Number.isSafeInteger(parsedSettle) && parsedSettle > 0
    ? parsedSettle
    : RECONCILE_NOT_RUNNING_DEADLINE_MS;
  if (!registryRoot) return killSocketOnce(tmux, socket, options, registryRoot).result;
  // Explicit final close only. A stop/reap (cold-resume generation restart on
  // the same socket) must not leave a marker that blocks the next generation.
  // The durable marker lives in the registry root, so it survives the caller's
  // later deletion of the socket root.
  let closingHandle = null;
  if (options.close === true) {
    closingHandle = beginSocketClosing(registryRoot, socket, options.writerLockTimeoutMs, env);
    if (!closingHandle.ok) {
      return {
        ok: false,
        killServerStatus: null,
        killServerError: undefined,
        tmuxFailed: [{ pid: 0, identity: `closing_${closingHandle.reason}`, socket }],
      };
    }
  }
  let pass = killSocketOnce(tmux, socket, options, registryRoot);
  let result = pass.result;
  let lastDetail = pass.detail;
  const start = Date.now();
  let settled = pass.handled;
  let waitedForOutstanding = false;
  let generationDeadline = 0;
  result = reconcileSocketInspection(result, tmux, socket, env, undefined, pass.eligibleSockets);
  for (;;) {
    const intents = registeredServerIntents(registryRoot);
    const intent = intents.get(socket);
    const pendingRecord = intent !== undefined;
    const now = Date.now();
    const elapsed = now - start;
    // Outstanding pids remain unproven until the monitor writes done, even if
    // kill(pid,0) already reports dead: without done, a late bind can still be
    // ordered after the next snapshot. Legacy pid-less records retain only the
    // old short grace and then become an explicit terminal failure.
    const stillStarting = pendingRecord && (
      intent.clients.length > 0 || (intent.legacy && elapsed < LEGACY_INTENT_GRACE_MS)
    );
    if (stillStarting) waitedForOutstanding = true;
    if (!stillStarting) {
      // Establish the generation baseline immediately before a mandatory
      // final kill/discovery pass. This pass is unconditional even when the
      // original server was already settled: a replacement can complete its
      // pending+done cycle in the gap between the intent snapshot above and
      // this baseline (the parsed map then shows nothing), and only a pass
      // executed after the baseline can reap that late server.
      const genBefore = registrySignature(registryRoot);
      const finalPass = killSocketOnce(tmux, socket, options, registryRoot);
      lastDetail = finalPass.detail;
      settled = settled || finalPass.handled;
      result = reconcileSocketInspection(
        finalPass.result,
        tmux, socket, env, undefined, finalPass.eligibleSockets,
      );
      // A `tmux kill-server` return can precede process/fd teardown, and a
      // loaded pool can make the ps identity probe or the unix table lag. The
      // first scan can therefore leave inspection_unknown even when the server
      // is already dying; keep rescanning within the shared budget instead of
      // failing the afterEach immediately. Listener/connected socket evidence
      // that persists (foreign/uninspectable/orphan holder) stays ineligible for
      // pathname probes and is retained at the deadline.
      const settleDeadline = Date.now() + settleBudgetMs;
      const isUnknown = row => row.identity === 'inspection_unknown';
      // The registry is append-only and a delayed client can write a new
      // pending intent after the snapshot above. Every rescan must re-read it:
      // an outstanding late client means the outer wait loop owns the cap.
      const intentOutstanding = fresh => !!fresh && (
        fresh.clients.length > 0
        || (fresh.legacy && Date.now() - start < LEGACY_INTENT_GRACE_MS)
      );
      let lateIntent = false;
      while (result.tmuxFailed.some(isUnknown) && Date.now() < settleDeadline) {
        sleep(HOLDER_SETTLE_POLL_MS);
        const settlePass = killSocketOnce(tmux, socket, options, registryRoot);
        lastDetail = settlePass.detail;
        result = reconcileSocketInspection(
          settlePass.result,
          tmux, socket, env, settleDeadline - Date.now(), settlePass.eligibleSockets,
        );
        if (settlePass.handled) settled = true;
        if (intentOutstanding(registeredServerIntents(registryRoot).get(socket))) {
          lateIntent = true;
          break;
        }
      }
      // Final fresh parse: covers an intent written after the last rescan and
      // a completed pending+done generation that no longer parses as outstanding.
      const freshIntent = registeredServerIntents(registryRoot).get(socket);
      if (lateIntent || intentOutstanding(freshIntent)) {
        waitedForOutstanding = true;
        continue;
      }
      const generationChanged = registrySignature(registryRoot) !== genBefore;
      if (generationChanged) {
        // A new registry generation (late start cycle or expired legacy
        // record) arrived during the passes. Re-enter the outer phase so the
        // final kill/discovery runs against the new server and the terminal
        // legacy verdict uses the fresh intent, not the stale snapshot.
        waitedForOutstanding = true;
        if (generationDeadline === 0) generationDeadline = Date.now() + settleBudgetMs;
        if (Date.now() < generationDeadline) continue;
        result.tmuxFailed.push({ pid: 0, identity: 'startup_unsettled', socket });
        break;
      }
      if (freshIntent?.legacy && Date.now() - start >= LEGACY_INTENT_GRACE_MS) {
        result.tmuxFailed.push({ pid: 0, identity: 'startup_unsettled', socket });
      }
      break;
    }
    if (now - start >= startupCapMs) {
      result = {
        ...result,
        ok: false,
        tmuxFailed: [...result.tmuxFailed, { pid: 0, identity: 'startup_unsettled', socket }],
      };
      break;
    }
    sleep(25);
    pass = killSocketOnce(tmux, socket, options, registryRoot);
    lastDetail = pass.detail;
    result = reconcileSocketInspection(pass.result, tmux, socket, env, undefined, pass.eligibleSockets);
    if (pass.handled) settled = true;
  }
  // For the settled wrapper the authoritative outcome is the residual failure
  // list: every unprovable state is recorded in tmuxFailed (and the three-state
  // probe only clears explicit absence). The single-pass `ok` heuristic also
  // keys off kill-server status/ref presence, which is muddled across multiple
  // passes on an already-dead socket; normalize so callers (and the helper's
  // existedBefore && !ok check) see a consistent contract. A spawn-level error
  // (e.g. the tmux executable is missing / ENOENT, or the kill spawn timed
  // out) is NOT part of tmuxFailed from killSocketOnce, so promote it to an
  // explicit failure record here: otherwise `tmuxFailed.length === 0` would
  // report success and the caller would delete the root (Kimi R9 P2).
  const tmuxFailed = [...result.tmuxFailed];
  if (result.killServerError) {
    const code = result.killServerError?.code || 'spawn_failed';
    tmuxFailed.push({ pid: 0, identity: `spawn_error:${code}`, socket });
  }
  // On explicit final close, drain writer evidence so a rejected late start
  // fails closed and the caller preserves the root. Stop/reap calls reuse the
  // socket and therefore leave no close marker to drain.
  if (options.close === true) {
    const drained = drainSocketWriters(registryRoot, socket, options.writerLockTimeoutMs, env);
    if (!drained.ok) {
      tmuxFailed.push({ pid: 0, identity: `closing_${drained.reason}`, socket });
    } else {
      for (const line of drained.rejections) {
        tmuxFailed.push({ pid: 0, identity: 'closing_rejected', socket });
        try {
          process.stderr.write(`[test-process-reaper] late tmux writer rejected for ${socket}: ${line}\n`);
        } catch { /* stderr closed */ }
      }
    }
  }
  if (tmuxFailed.some(row => row.identity === 'inspection_unknown')) {
    // One structured snapshot per failed settlement so CI logs can tell
    // listener evidence / scan incompleteness / uninspectable holders apart.
    try {
      process.stderr.write(
        `[test-process-reaper] settlement unresolved for ${socket} ${JSON.stringify(lastDetail)}\n`,
      );
    } catch { /* stderr closed */ }
  }
  return { ...result, tmuxFailed, ok: tmuxFailed.length === 0 };
}

function registeredSandboxScripts(root) {
  const scripts = new Set();
  for (const file of registryFiles(root, SANDBOX_SCRIPT_LOG_BASENAME)) {
    let lines = [];
    try { lines = readFileSync(file, 'utf8').split('\n').filter(Boolean); } catch { continue; }
    for (const line of lines) if (isAbsolute(line)) scripts.add(line);
  }
  return [...scripts];
}

function sandboxPids(scripts) {
  if (process.platform !== 'linux' || scripts.size === 0) return [];
  const matches = [];
  let entries = [];
  try { entries = readdirSync('/proc'); } catch { return matches; }
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    const pid = Number(entry);
    if (pid === process.pid || pid <= 1) continue;
    let argv;
    try { argv = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean); } catch { continue; }
    if (argv.some(argument => scripts.has(argument))) matches.push(pid);
  }
  return matches;
}

/**
 * Last-chance cleanup for a fence root or a Bun child's scratch root. Nested
 * bmxt-* directories cover a child killed before its own afterAll could run.
 */
/** Bounds for a server start announced by a client that may still be running. */
const LEGACY_INTENT_GRACE_MS = 2_000;
const INTENT_STARTUP_CAP_MS = 15_000;
/**
 * Socket-death corroboration window after a successful `kill-server`. On an
 * oversubscribed CI runner (the Bun shard runs one process per file, four at a
 * time on a 4-core host) spawning the tmux probe can take seconds; the old 3s
 * window / 2s probe timeout could not fit two consecutive explicit
 * not-running answers, so a dead server's transient inspection_unknown survived
 * and failed afterEach (run 46784109087 bun-test 1/2,
 * worker-traex-startup-readiness). Widening the patience does NOT weaken
 * fail-closed: fewer than two explicit absence proofs still keeps the failure.
 */
const RECONCILE_NOT_RUNNING_DEADLINE_MS = 30_000;
const RECONCILE_PROBE_TIMEOUT_MS = 8_000;
/**
 * Poll interval while waiting for a just-killed server's socket holder to
 * release its fd. `tmux kill-server` returns when the server accepts the
 * command; on a loaded host the process/fd teardown lags behind that return.
 */
const HOLDER_SETTLE_POLL_MS = 25;

/**
 * Sweep a registry/fence root: reap discovered tmux servers and sandbox
 * processes, then corroborate unproven socket inspection states.
 * @param {string} root registry/fence root to sweep
 * @param {{ tmux?: string | null; env?: NodeJS.ProcessEnv; reconcileDeadlineMs?: number; startupCapMs?: number; discoverTmuxServers?: typeof discoverTmuxServers }} [options]
 *   Optional real tmux binary used by the socket-probe reconciliation in the
 *   kill wrappers. The Bun runner resolves it from its own PATH; the in-child
 *   fence helper passes the binary behind its refusing shim explicitly.
 *   `reconcileDeadlineMs` is the shared bounded wait for a just-killed holder to
 *   release its socket (default 30s); tests use a short bound for the
 *   fail-closed live-server case. `startupCapMs` bounds the pending-client wait
 *   (default 15s) and is injectable for deterministic overlap tests.
 *   `discoverTmuxServers` injects deterministic scan failures in root-sweep tests.
 */
export function reapRegisteredTestProcesses(root, options = {}) {
  let registered = registeredServers(root);
  let intents = registeredServerIntents(root);
  const parsedStartupCap = Number(options.startupCapMs);
  const startupCapMs = Number.isSafeInteger(parsedStartupCap) && parsedStartupCap > 0
    ? parsedStartupCap
    : INTENT_STARTUP_CAP_MS;
  // A pidful intent stays outstanding until its monitor writes done; a dead PID
  // without done is inconclusive, not permission to trust one last snapshot.
  // A socket whose server was found and reaped is settled even before its client
  // exits. Pid-less legacy records retain the short grace, then fail closed.
  // The runner invokes this BEFORE killTree too.
  // Close the whole registry to new fence writers BEFORE the first sweep. The
  // marker is durable in this root and survives the caller's later root
  // deletion; shim starts after it are rejected and leave evidence. Writers
  // already inside the mutex are drained by the existing pending wait below.
  const registryClosing = beginRegistryClosing(root, options.writerLockTimeoutMs, options.env);
  // Any inability to establish the external tombstone is fail-closed: never
  // silently degrade to ok while writers could start after the marker failed.
  const closingFailures = registryClosing.ok
    ? []
    : [{ pid: 0, identity: `closing_${registryClosing.reason}`, socket: root }];
  const start = Date.now();
  const settled = new Set();
  let candidates;
  let tmuxFailed;
  let waitedForOutstanding = false;
  // Terminal verdicts from the startup phase that later sweeps must not erase:
  // sweep() rebuilds tmuxFailed from discovery, so without this a cap-time
  // startup_unsettled row vanishes when the holder-settle loop runs another
  // sweep on an unrelated socket and the root is reported clean while a live
  // pending client can still bind late.
  const startupFailures = new Map();
  const scanErrorKeys = new Set();
  const scanErrors = [];
  const sweep = () => {
    // Refresh both logs and the process snapshot together. In particular, done
    // is ordered after real client exit: if a late bind races the log refresh,
    // this scan still sees an outstanding token and cannot finish as clean.
    registered = registeredServers(root);
    intents = registeredServerIntents(root);
    candidates = reapingCandidates(registered, intents, options.discoverTmuxServers);
    for (const ref of candidates.discoveredRefs) settled.add(ref.socket);
    tmuxFailed = [...candidates.unresolved, ...candidates.refs.filter(ref => !reapServer(ref))];
    // Surface the concrete errno/op once per signature so CI logs can diagnose
    // why a scan was incomplete instead of only seeing inspection_unknown.
    for (const error of candidates.scanErrors ?? []) {
      const key = `${error.op}:${error.code}:${error.pid ?? ''}:${error.socket ?? ''}:${error.fd ?? ''}`;
      if (scanErrorKeys.has(key)) continue;
      scanErrorKeys.add(key);
      scanErrors.push(error);
      try {
        process.stderr.write(`[test-process-reaper] incomplete scan ${JSON.stringify(error)}\n`);
      } catch { /* stderr closed; the returned array still carries the evidence */ }
    }
  };
  const recordStartupFailures = (sockets) => {
    const rows = sockets.map(socket => ({ pid: 0, identity: 'startup_unsettled', socket }));
    for (const row of rows) startupFailures.set(row.socket, row);
    tmuxFailed.push(...rows);
  };
  for (;;) {
    sweep();
    const now = Date.now();
    const pending = [...intents.keys()].filter(socket => {
      const intent = intents.get(socket);
      // A discovered/reaped ref settles only that server, not other clients
      // that can still start a replacement on the same socket.
      return !settled.has(socket) || intent.clients.length > 0 || intent.legacy;
    });
    const legacyExpired = pending.filter(socket => {
      const intent = intents.get(socket);
      return intent.legacy && now - start >= LEGACY_INTENT_GRACE_MS && !startupFailures.has(socket);
    });
    if (legacyExpired.length > 0) recordStartupFailures(legacyExpired);
    const starting = pending.filter(socket => {
      const intent = intents.get(socket);
      if (intent.clients.length > 0) return true;
      return intent.legacy && !startupFailures.has(socket) && now - start < LEGACY_INTENT_GRACE_MS;
    });
    if (starting.length > 0) waitedForOutstanding = true;
    if (starting.length === 0) {
      // Refresh once more after any outstanding clients have completed, even if
      // an earlier server on that socket was already reaped. The done ordering
      // makes a late replacement visible to this final discovery.
      if (waitedForOutstanding
        || candidates.pending.some(socket => !settled.has(socket) && !startupFailures.has(socket))) sweep();
      break;
    }
    if (now - start >= startupCapMs) {
      // Never report success over an intent whose client has not completed.
      recordStartupFailures(starting);
      break;
    }
    sleep(25);
  }
  const scripts = new Set(registeredSandboxScripts(root));
  const matched = sandboxPids(scripts);
  for (const pid of matched) {
    try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
  }
  const deadline = Date.now() + 3_000;
  let remaining = matched;
  while (remaining.length > 0 && Date.now() < deadline) {
    sleep(25);
    const alive = new Set(sandboxPids(scripts));
    remaining = matched.filter(pid => alive.has(pid));
  }
  // `tmux kill-server` returns when the server accepts the command; on a loaded
  // host the process exits and its socket fd closes a little later. A first scan
  // in that window sees the unidentified holder (ps spawn failed/timed out)
  // and records inspection_unknown. A structurally incomplete scan also records
  // inspection_unknown, even when no holder was positively observed. Re-run the
  // complete scan for either uncertainty within the shared budget. Every sweep
  // rebuilds tmuxFailed from the scan, so a released socket disappears and a
  // socket that acquires a new holder (late bind / replacement) is retained
  // instead of being hidden by an earlier proof. A holder or an incomplete scan
  // that stays — including a live server whose pathname was unlinked — keeps its
  // record and the root is preserved fail-closed once the budget expires.
  const settleBudgetMs = Number.isSafeInteger(options.reconcileDeadlineMs) && options.reconcileDeadlineMs > 0
    ? options.reconcileDeadlineMs
    : RECONCILE_NOT_RUNNING_DEADLINE_MS;
  const settleDeadline = Date.now() + settleBudgetMs;
  const hasInspectionUnknown = () => tmuxFailed.some(ref => ref.identity === 'inspection_unknown');
  while (hasInspectionUnknown() && Date.now() < settleDeadline) {
    sleep(HOLDER_SETTLE_POLL_MS);
    sweep();
  }
  // Final defense: corroborate any holder-less uncertainty left by a complete
  // scan with two explicit not-running probes. Such rows are not produced by
  // the precise discovery above today (a complete scan only flags unknown
  // holders), but keep the proof for future discovery shapes. Eligibility is
  // computed from the final scan, so a late/new holder or an incomplete scan
  // always excludes the socket and keeps the failure.
  const eligibleSockets = [...new Set(
    tmuxFailed.filter(ref => ref.identity === 'inspection_unknown').map(ref => ref.socket),
  )].filter(socket => candidates.noHolderSockets.has(socket));
  if (eligibleSockets.length > 0) {
    const env = options.env ?? process.env;
    const tmux = options.tmux ?? resolveTmuxBinary(env);
    if (tmux) {
      let reconciled = { tmuxFailed };
      for (const socket of eligibleSockets) {
        const remainingMs = settleDeadline - Date.now();
        if (remainingMs <= 0) break;
        reconciled = reconcileSocketInspection(reconciled, tmux, socket, env, remainingMs, eligibleSockets);
      }
      tmuxFailed = reconciled.tmuxFailed;
    }
  }
  // Restore the startup-cap verdicts after every sweep/probe has rebuilt the
  // list. A socket that already carries a final failure row is covered; for
  // every other capped socket (e.g. the late binder whose holder released
  // during the settle wait) re-attach startup_unsettled so callers keep the
  // root instead of deleting evidence while its announcing client is alive.
  if (startupFailures.size > 0) {
    const failedSockets = new Set(tmuxFailed.map(ref => ref.socket));
    for (const [socket, row] of startupFailures) {
      if (!failedSockets.has(socket)) tmuxFailed.push(row);
    }
  }
  // Drain registry writer evidence one last time. A writer that raced the
  // final holder snapshot saw the closing marker and never exec'd tmux: the
  // protocol worked and no server remains. Record it in a separate channel so
  // global fence teardown does not turn a successful rejection into a failed
  // file; only an inability to enforce the marker (closingFailures) or a drain
  // error is a hard unresolved failure.
  const rejectedWriters = [];
  const registryDrained = drainRegistryWriters(root, options.writerLockTimeoutMs, options.env);
  if (!registryDrained.ok && !closingPermissionDenied(registryDrained.reason)) {
    tmuxFailed.push({ pid: 0, identity: `closing_${registryDrained.reason}`, socket: root });
  } else if (registryDrained.ok && registryDrained.rejections.length > 0) {
    for (const evidence of registryDrained.rejections) {
      rejectedWriters.push({ socket: root, evidence });
    }
    try {
      process.stderr.write(
        `[test-process-reaper] late tmux writer rejected during root sweep ${root}: ${registryDrained.rejections.join(' | ')}\n`,
      );
    } catch { /* stderr closed */ }
  }
  for (const row of closingFailures) tmuxFailed.push(row);
  return { tmuxFailed, rejectedWriters, sandboxPids: matched, sandboxFailed: remaining, scanErrors };
}
