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
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, statSync } from 'node:fs';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';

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
export function reconcileSocketInspection(result, tmux, socket, env, deadlineMs = RECONCILE_NOT_RUNNING_DEADLINE_MS) {
  const hasUnknown = result.tmuxFailed.some(
    f => f.identity === 'inspection_unknown' && f.socket === socket,
  );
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

/** Socket -> pids of the clients that announced a server start on it. A
 *  record without a pid (older fence) has an empty set. */
function registeredServerIntents(root) {
  const intents = new Map();
  for (const file of registryFiles(root, TMUX_SERVER_LOG_BASENAME)) {
    let lines = [];
    try { lines = readFileSync(file, 'utf8').split('\n').filter(Boolean); } catch { continue; }
    for (const line of lines) {
      if (!line.startsWith('pending\t')) continue;
      const [, socket, rawPid] = line.split('\t');
      if (!socket?.startsWith('/')) continue;
      const clients = intents.get(socket) ?? new Set();
      const pid = Number(rawPid);
      if (Number.isSafeInteger(pid) && pid > 1) clients.add(pid);
      intents.set(socket, clients);
    }
  }
  return intents;
}

/** A live, non-zombie process. Unknown evidence counts as alive. */
function clientAlive(pid) {
  if (process.platform === 'linux') {
    let stat;
    try { stat = readFileSync(`/proc/${pid}/stat`, 'utf8'); } catch (error) {
      return error?.code !== 'ENOENT' && error?.code !== 'ESRCH';
    }
    return stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3) !== 'Z';
  }
  try { process.kill(pid, 0); return true; } catch (error) { return error?.code === 'EPERM'; }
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
    return { ok: false, refs: [], scanComplete: false, holderSockets: new Set(), unknownHolderSockets: new Set() };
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
  let table;
  try { table = readFileSync('/proc/net/unix', 'utf8'); } catch {
    return { ok: false, refs: [], scanComplete: false, holderSockets: new Set(), unknownHolderSockets: new Set() };
  }
  const inodeToSocket = new Map();
  for (const line of table.split('\n')) {
    const fields = line.trim().split(/\s+/);
    if (fields.length < 8 || !/^\d+$/.test(fields[6] ?? '')) continue;
    const path = fields.slice(7).join(' ').replace(/ \(deleted\)$/, '');
    if (sockets.has(path)) inodeToSocket.set(fields[6], path);
  }
  const refs = new Map();
  const holderSockets = new Set();
  const unknownHolderSockets = new Set();
  let ok = true;
  // Holder evidence has a separate completeness bit: failure to read a matching
  // holder's ps identity makes `ok` false, but must not make an unrelated
  // holder-less socket ineligible for death corroboration. Conversely, any
  // structural table/process/fd inspection failure vetoes absence for all
  // sockets in this scan because a holder could have been missed.
  let scanComplete = true;
  let entries = [];
  try { entries = readdirSync('/proc'); } catch {
    return { ok: false, refs: [], scanComplete: false, holderSockets: new Set(), unknownHolderSockets: new Set() };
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
      }
      continue;
    }
    if (comm !== 'tmux: server') continue;
    let fds = [];
    try { fds = readdirSync(`/proc/${pid}/fd`); } catch (error) {
      if (error?.code !== 'ENOENT' && error?.code !== 'ESRCH') {
        ok = false;
        scanComplete = false;
      }
      continue;
    }
    for (const fd of fds) {
      let target;
      try { target = readlinkSync(`/proc/${pid}/fd/${fd}`); } catch (error) {
        if (error?.code !== 'ENOENT' && error?.code !== 'ESRCH') {
          ok = false;
          scanComplete = false;
        }
        continue;
      }
      const match = /^socket:\[(\d+)\]$/.exec(target);
      const socket = match ? inodeToSocket.get(match[1]) : undefined;
      if (!socket) continue;
      // Record the holder before ps identity inspection. This includes sockets
      // whose pathname has already been unlinked: a later "no such file" probe
      // must not erase this contrary evidence and leave the live server behind.
      holderSockets.add(socket);
      const identity = testProcessIdentity(pid);
      if (!identity) { ok = false; unknownHolderSockets.add(socket); continue; }
      refs.set(`${pid}\t${socket}`, { pid, identity, socket });
    }
  }
  return { ok, refs: [...refs.values()], scanComplete, holderSockets, unknownHolderSockets };
}

function reapingCandidates(registered, intents) {
  const discovered = discoverTmuxServers(new Set(intents.keys()));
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
  // A socket probe can prove that no server answers at the pathname, not that
  // no original process survives an unlink. Only a complete holder scan with no
  // contrary holder is eligible for the subsequent two-probe reconciliation.
  const noHolderSockets = new Set(discovered.scanComplete
    ? [...intents.keys()].filter(socket => !discovered.holderSockets.has(socket))
    : []);
  return {
    refs: [...refs.values()],
    discoveredRefs: discovered.refs,
    pending,
    unresolved,
    holderSockets: discovered.holderSockets,
    noHolderSockets,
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
  const candidates = reapingCandidates(registered, new Set([socket]));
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
  let pass = killSocketOnce(tmux, socket, options, registryRoot);
  let result = pass.result;
  if (!registryRoot) return result;
  const start = Date.now();
  let settled = pass.handled;
  result = reconcileSocketInspection(result, tmux, socket, env);
  for (;;) {
    const intents = registeredServerIntents(registryRoot);
    const clients = intents.get(socket);
    const pendingRecord = intents.has(socket);
    const now = Date.now();
    const stillStarting = !settled && pendingRecord && (
      clients && clients.size > 0
        ? [...clients].some(clientAlive)
        : now - start < LEGACY_INTENT_GRACE_MS
    );
    if (!stillStarting) {
      // Final postcondition pass after the pending window closes (Kimi R8
      // P2-1): an announcing client could bind the server in the gap after the
      // last discovery and then exit. When no current server was positively
      // handled this pass, run one more kill/discovery; reconcile the result so
      // a dead-socket second pass's transient unknown is cleared only by an
      // explicit not-running probe, while timeout/permission stay fail-closed.
      if (!settled) {
        result = reconcileSocketInspection(
          killSocketOnce(tmux, socket, options, registryRoot).result,
          tmux, socket, env,
        );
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
    result = reconcileSocketInspection(pass.result, tmux, socket, env);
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
 * @param {{ tmux?: string | null; env?: NodeJS.ProcessEnv; reconcileDeadlineMs?: number; startupCapMs?: number }} [options]
 *   Optional real tmux binary used by the socket-probe reconciliation in the
 *   kill wrappers. The Bun runner resolves it from its own PATH; the in-child
 *   fence helper passes the binary behind its refusing shim explicitly.
 *   `reconcileDeadlineMs` is the shared bounded wait for a just-killed holder to
 *   release its socket (default 30s); tests use a short bound for the
 *   fail-closed live-server case. `startupCapMs` bounds the pending-client wait
 *   (default 15s) and is injectable for deterministic overlap tests.
 */
export function reapRegisteredTestProcesses(root, options = {}) {
  const registered = registeredServers(root);
  const intents = registeredServerIntents(root);
  const parsedStartupCap = Number(options.startupCapMs);
  const startupCapMs = Number.isSafeInteger(parsedStartupCap) && parsedStartupCap > 0
    ? parsedStartupCap
    : INTENT_STARTUP_CAP_MS;
  // A client may have detached its server without binding the socket yet. A
  // fixed window lost that race on a loaded CI host: the server came up after
  // the wait and outlived the run. Wait as long as the announcing client is
  // alive (it exits once its server is up or has failed), bounded; a record
  // without a client pid keeps the old short grace. A socket whose server was
  // already found is settled, even though its reaped server no longer shows.
  // The runner invokes this BEFORE killTree too.
  const start = Date.now();
  const settled = new Set();
  let candidates;
  let tmuxFailed;
  // Terminal verdicts from the startup phase that later sweeps must not erase:
  // sweep() rebuilds tmuxFailed from discovery, so without this a cap-time
  // startup_unsettled row vanishes when the holder-settle loop runs another
  // sweep on an unrelated socket and the root is reported clean while a live
  // pending client can still bind late.
  const startupFailures = new Map();
  const sweep = () => {
    candidates = reapingCandidates(registered, intents);
    for (const ref of candidates.discoveredRefs) settled.add(ref.socket);
    tmuxFailed = [...candidates.unresolved, ...candidates.refs.filter(ref => !reapServer(ref))];
  };
  for (;;) {
    sweep();
    const now = Date.now();
    const starting = candidates.pending.filter((socket) => {
      if (settled.has(socket)) return false;
      const clients = intents.get(socket);
      return clients.size > 0
        ? [...clients].some(clientAlive)
        : now - start < LEGACY_INTENT_GRACE_MS;
    });
    if (starting.length === 0) {
      // The last client can exit after the discovery above but before the
      // liveness check, with its server becoming visible in that gap. A single
      // sweep caller has no later pass to catch it, so close that window now.
      if (candidates.pending.some(socket => !settled.has(socket))) sweep();
      break;
    }
    if (now - start >= startupCapMs) {
      // Never report success over a server that may still appear. Save the
      // verdict separately because later holder-settle sweeps rebuild
      // tmuxFailed and would otherwise erase it.
      const rows = starting.map(socket => ({ pid: 0, identity: 'startup_unsettled', socket }));
      for (const row of rows) startupFailures.set(row.socket, row);
      tmuxFailed.push(...rows);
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
  // and records inspection_unknown. Re-run the complete holder scan for holder
  // release within the shared budget. Every sweep rebuilds tmuxFailed from the
  // scan, so a released socket disappears and a socket that acquires a new
  // holder (late bind / replacement) is retained instead of being hidden by an
  // earlier proof. A holder that stays — a live server, including one whose
  // pathname was unlinked — keeps its record and the root is preserved
  // fail-closed once the budget expires. A structurally incomplete scan never
  // enters this wait: its rows are retained immediately (noHolderSockets is
  // empty), because a holder may have been missed.
  const settleBudgetMs = Number.isSafeInteger(options.reconcileDeadlineMs) && options.reconcileDeadlineMs > 0
    ? options.reconcileDeadlineMs
    : RECONCILE_NOT_RUNNING_DEADLINE_MS;
  const settleDeadline = Date.now() + settleBudgetMs;
  const heldUnknownSockets = () => new Set(
    tmuxFailed
      .filter(ref => ref.identity === 'inspection_unknown')
      .map(ref => ref.socket)
      .filter(socket => candidates.holderSockets.has(socket)),
  );
  while (heldUnknownSockets().size > 0 && Date.now() < settleDeadline) {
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
        reconciled = reconcileSocketInspection(reconciled, tmux, socket, env, remainingMs);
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
  return { tmuxFailed, sandboxPids: matched, sandboxFailed: remaining };
}
