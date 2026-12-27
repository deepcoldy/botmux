import { executableDirectoryPath, executableLinks } from '../../utils/executable-links.js';
import { existingBytedcliAuditSandboxRoots } from '../../core/bytedcli-invocation-audit.js';
import { mountsAtOrUnder } from '../../utils/mounts.js';
export { mountsAtOrUnder } from '../../utils/mounts.js';
/**
 * Linux file sandbox: bwrap DIRECT mode (fs-policy three-tier whitelist).
 *
 * Model (2026-07-16 refactor, design doc "botmux 文件沙盒重构方案"): the
 * sandboxed CLI writes the PROJECT DIRECTLY (same behaviour as an unsandboxed
 * run inside the policy's readWrite zones) and sees NOTHING outside the
 * policy's rules — a fresh tmpfs root, only the rule paths bound in. This
 * replaced the overlayfs+landing model: no mounts to leak, no landing step,
 * no bridge redirect (the CLI's data dir is a REAL host path).
 *
 * The policy is built by the worker (adapters/cli/fs-policy.ts — the single
 * source of truth for BOTH platforms) and compiled to bwrap argv here. macOS
 * enforces the SAME policy via Seatbelt (compileToSeatbelt) at the worker's
 * spawn site — nothing in this module runs on darwin.
 *
 * `botmux send` relay: unchanged from the previous model. The sandboxed CLI's
 * `botmux send` writes a validated request into a per-session outbox; the
 * daemon-side watcher re-executes the send OUTSIDE the sandbox with real
 * credentials. No Feishu credential ever enters the sandbox.
 */
import { writeCliNameLink } from '../../core/sandbox-wrapper-launch.js';
import { sandboxNetworkLaunch } from '../../core/sandbox-network-launch.js';
import type { ProtectedHttpEgressLoopbackPlan, ProtectedLocalServiceLoopbackPlan } from '../../core/protected-http-egress-loopback.js';
import { networkProxyError, type SandboxNetworkPolicy } from '../../core/sandbox-network-policy.js';
import { isMojoFullyRemote } from './mojo-types.js';
import { envSandboxMode, resolveSandboxMode, type SandboxMode } from '../cli/sandbox-mode.js';
import { mkdirSync, existsSync, writeFileSync, chmodSync, readdirSync, readFileSync, rmSync, rmdirSync, unlinkSync, statSync, lstatSync, readlinkSync, realpathSync, openSync, fstatSync, readSync, writeSync, closeSync, constants as fsConstants } from 'node:fs';
import { atomicWriteFileSync } from '../../utils/atomic-write.js';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { accessForPath, canonicalizeUserAllowRules, compileToBwrap, isBunVirtualFsPath, mergeFsRules, relocateSymlinkedBaselineRules, type FsPolicy, type FsRule } from '../cli/fs-policy.js';
import { bwrapExecutable, bwrapSupportsDisableUserns, bwrapSupportsRoBindFd, bwrapNamespaceDocUrl, classifyBwrapNamespaceFailure, type BwrapNamespaceFailure } from '../../core/system-bwrap.js';
import { CA_BUNDLE_ENV_KEYS, PROXY_ENV_KEYS } from '../../utils/child-env.js';
import { isStandaloneBinary, resolveEntrySpawn } from '../../core/self-spawn.js';
import { isCoreOnlyProcess } from '../../core/runtime-mode.js';
import { linuxIsolationLaunch, linuxIsolationLaunchViaArgsFile } from '../../core/linux-isolation.js';
import {
  MCP_GATEWAY_REQUIRED_ENV,
  MCP_GATEWAY_SOCKET_ENV,
} from '../../core/plugins/mcp/environment.js';
import {
  PROTECTED_HTTP_EGRESS_SOCKET_ENV,
  PROTECTED_HTTP_EGRESS_PROTOCOL_ENV,
  PROTECTED_HTTP_SHARED_READ_PROTOCOL,
  protectedHttpEgressAuthTokenPath,
} from '../../core/protected-http-egress-host.js';
import { ensurePrivateGatewayDir } from '../../core/plugins/mcp/socket-dir.js';
import { isValidPluginId } from '../../core/plugins/ids.js';
import { cliSurvivesWorkerExit } from '../../core/cli-pid-marker-handoff.js';
import { SANDBOX_RELAY_ROUTE_GATE_ENV } from '../../core/sandbox-send-route.js';
import { safeRequirementUrl } from '../../core/dispatch-task-tree.js';
import { normalizeRemoteRunnerSessionToolRequest, type RemoteRunnerSessionToolRequest } from './remote-runner-protocol.js';

/** Verify (and best-effort auto-install) bubblewrap so the user needn't
 *  pre-install. Installs via the system package manager when the daemon can
 *  (root, or passwordless sudo); otherwise logs a one-line manual-install hint
 *  and returns false so the caller fails the spawn (never a silent
 *  unsandboxed run). */
function ensureSandboxDeps(): boolean {
  const has = (cmd: string) => spawnSync('sh', ['-c', `command -v ${cmd}`], { stdio: 'ignore' }).status === 0;
  if (bwrapExecutable()) return true;
  const pm =
    has('apt-get') ? ['apt-get', 'install', '-y', 'bubblewrap'] :
    has('dnf')     ? ['dnf', 'install', '-y', 'bubblewrap'] :
    has('yum')     ? ['yum', 'install', '-y', 'bubblewrap'] :
    has('apk')     ? ['apk', 'add', 'bubblewrap'] :
    has('pacman')  ? ['pacman', '-S', '--noconfirm', 'bubblewrap'] :
    null;
  const isRoot = process.getuid?.() === 0;
  if (pm) {
    // root installs directly; a non-root daemon tries passwordless sudo only
    // (never blocks on an interactive prompt).
    const argv = isRoot ? pm : ['sudo', '-n', ...pm];
    const r = spawnSync(argv[0], argv.slice(1), { stdio: 'ignore', timeout: 180_000 });
    if (r.status === 0 && bwrapExecutable()) return true;
  }
  const guide = pm ? `${isRoot ? '' : 'sudo '}${pm.join(' ')}` : 'install bubblewrap';
  console.error(`[sandbox] bwrap missing; auto-install unavailable — install manually then retry: ${guide}`);
  return false;
}

function assertCredentialIsolationPath(path: string, kind: string): string {
  const normalized = resolve(path);
  if (!isAbsolute(path) || normalized !== path || normalized === '/') {
    throw new Error(`invalid credential isolation ${kind}: ${path}`);
  }
  return normalized;
}

/** Lightweight bwrap used when only the one-way device credential boundary is
 * required and the full file sandbox is off. */
export function buildCredentialOnlySandboxArgs(input: {
  hideDirectories: string[];
  hideFiles: string[];
  readonlyPaths?: string[];
  privateReadonlyDirectories?: Array<{ parent: string; directory: string }>;
  /** Host-owned relay outbox, bound read-WRITE so the confined `botmux send`
   *  can drop its request for the host watcher. Everything else this flavour
   *  binds is read-only; see prepareCredentialOnlySandbox for why the relay
   *  (not an in-pane file proof) is the only sound channel here. */
  writableOutbox?: string;
  workingDir: string;
  cliBin: string;
  cliArgs: string[];
}): string[] {
  if (!isAbsolute(input.workingDir) || !isAbsolute(input.cliBin)) {
    throw new Error('credential isolation requires absolute cwd and CLI binary paths');
  }
  const hideDirectories = [...new Set(input.hideDirectories.map(path =>
    assertCredentialIsolationPath(path, 'directory')))];
  const hideFiles = [...new Set(input.hideFiles.map(path =>
    assertCredentialIsolationPath(path, 'file')))];
  if (hideDirectories.length === 0 && hideFiles.length === 0) {
    throw new Error('credential isolation requires at least one authority mask');
  }

  const args: string[] = [
    '--bind', '/', '/',
    '--proc', '/proc',
    // bwrap's own minimal /dev (null, zero, full, random, urandom, tty, a
    // private devpts and shm), never the host's. The `/` bind above carries
    // the host /dev in as a nodev mount, so without this every open of
    // /dev/null or /dev/urandom fails EACCES and a CLI like codex-app dies at
    // startup. Placed before the masks: hideFiles bind the HOST /dev/null
    // (sources resolve in the old root), unaffected by this mount.
    '--dev', '/dev',
  ];
  const privateReadonlyByParent = new Map<string, string[]>();
  for (const entry of input.privateReadonlyDirectories ?? []) {
    const parent = assertCredentialIsolationPath(entry.parent, 'private readonly parent');
    const directory = assertCredentialIsolationPath(
      entry.directory,
      'private readonly directory',
    );
    if (!directory.startsWith(`${parent}/`)) {
      throw new Error(`private readonly directory must be below its parent: ${directory}`);
    }
    const existing = privateReadonlyByParent.get(parent) ?? [];
    if (!existing.includes(directory)) existing.push(directory);
    privateReadonlyByParent.set(parent, existing);
  }
  for (const parent of [...privateReadonlyByParent.keys()].sort()) {
    // Hide every sibling channel first, then expose only the owning directories.
    // A directory bind (rather than a file bind) observes the worker's atomic
    // rename-based capability rotations without pinning the old inode.
    args.push('--tmpfs', parent);
    for (const directory of privateReadonlyByParent.get(parent)!.sort()) {
      args.push('--ro-bind', directory, directory);
    }
  }
  for (const path of [...new Set(input.readonlyPaths ?? [])].sort()) {
    const normalized = assertCredentialIsolationPath(path, 'readonly path');
    args.push('--ro-bind', normalized, normalized);
  }
  for (const directory of hideDirectories.sort()) args.push('--tmpfs', directory);
  for (const file of hideFiles.sort()) args.push('--ro-bind', '/dev/null', file);
  // AFTER the masks on purpose: `--tmpfs` over an ancestor of the outbox would
  // otherwise shadow this bind away and the confined `botmux send` would write
  // its request into a throwaway tmpfs no host watcher is reading.
  if (input.writableOutbox !== undefined) {
    const outbox = assertCredentialIsolationPath(input.writableOutbox, 'writable outbox');
    args.push('--bind', outbox, outbox);
    // Deliver the relay path INSIDE the wrapper, exactly like the full sandbox
    // (prepareDirectSandbox's --setenv). The worker's childEnv alone does not
    // reach a persistent-terminal pane: tmuxEnv() strips every BOTMUX* key from
    // the client env and buildBotmuxEnvAssignments() forwards only its
    // allowlist, which deliberately excludes BOTMUX_SEND_RELAY (a per-session
    // capability path must never seed a shared server's global env). Being in
    // this pane's own bwrap argv, it cannot leak to any other session.
    args.push('--setenv', 'BOTMUX_SEND_RELAY', outbox);
    // Marks this relay as the credential-only flavour's. `botmux send` always
    // uses it; `botmux dispatch` routes by shape (cmdDispatch): `--bot-app`
    // forms keep the relay (the host sets up chat grants with the secret this
    // pane cannot read), while the legacy/governed forms the relay refuses
    // (--bot, --repo, --standby, --model, --reasoning-effort) take the direct
    // path, which needs no masked secret here. The full sandbox never sets
    // this, so its relay-only dispatch is unchanged; forging it there reaches a
    // direct path that has no bot credentials to use.
    args.push('--setenv', 'BOTMUX_SEND_RELAY_SCOPE', 'send');
  }
  args.push(
    '--unshare-user',
    '--unshare-pid',
    '--unshare-ipc',
    '--unshare-uts',
    '--unshare-cgroup-try',
    '--die-with-parent',
    '--new-session',
    '--chdir', input.workingDir,
    '--', input.cliBin, ...input.cliArgs,
  );
  return args;
}

export interface CredentialOnlySandboxSpawn {
  bin: string;
  args: string[];
}

export type HostCredentialIsolationMechanismProbe =
  | { supported: true; mechanism: 'seatbelt' | 'bwrap'; executable: string }
  | { supported: false; mechanism: null; reason: string };

/** Same mount/namespace shape as buildCredentialOnlySandboxArgs, then really
 *  write /dev/null and read /dev/urandom: `/bin/true` alone passed on hosts
 *  where the real session could not open a single device node. */
export const CREDENTIAL_ONLY_PROBE_ARGS: readonly string[] = [
  '--bind', '/', '/',
  '--proc', '/proc',
  '--dev', '/dev',
  '--tmpfs', '/tmp',
  '--unshare-user',
  '--unshare-pid',
  '--unshare-ipc',
  '--unshare-uts',
  '--unshare-cgroup-try',
  '--die-with-parent',
  '--new-session',
  '--', '/bin/sh', '-c', 'printf x >/dev/null && head -c 1 /dev/urandom >/dev/null',
];

/** User-facing line appended when bwrap refused the namespaces themselves. */
export function bwrapNamespaceFailureHint(kind: BwrapNamespaceFailure): string {
  return `the current environment does not support ${kind === 'pid' ? 'PID' : 'user'} namespaces for bubblewrap `
    + `(common in containers and nested sandboxes); see ${bwrapNamespaceDocUrl('en')}`;
}

function probeBubblewrapCredentialMasks(): HostCredentialIsolationMechanismProbe {
  const executable = bwrapExecutable();
  if (!executable) {
    return { supported: false, mechanism: null, reason: 'bubblewrap is unavailable' };
  }
  const probe = spawnSync(executable, ['--help'], { encoding: 'utf8' });
  if (probe.status !== 0) {
    return { supported: false, mechanism: null, reason: 'bubblewrap is unavailable' };
  }
  const launch = linuxIsolationLaunch(executable, [...CREDENTIAL_ONLY_PROBE_ARGS]);
  const runtime = spawnSync(launch.bin, launch.args, {
    stdio: ['ignore', 'ignore', 'pipe'],
    encoding: 'utf8',
    timeout: 5_000,
  });
  if (runtime.status === 0) return { supported: true, mechanism: 'bwrap', executable };
  if (runtime.error?.message) {
    return { supported: false, mechanism: null, reason: `bubblewrap execution probe failed: ${runtime.error.message}` };
  }
  const stderr = (runtime.stderr ?? '').trim().split('\n').slice(-3).join(' | ');
  const namespace = classifyBwrapNamespaceFailure(stderr);
  return {
    supported: false,
    mechanism: null,
    reason: 'bubblewrap cannot establish the required user/mount/PID namespaces or devices'
      + (stderr ? ` (${stderr})` : '')
      + (namespace ? `: ${bwrapNamespaceFailureHint(namespace)}` : ''),
  };
}

export function probeHostCredentialIsolationMechanism(): HostCredentialIsolationMechanismProbe {
  if (process.platform === 'darwin') {
    const executable = '/usr/bin/sandbox-exec';
    try {
      if (existsSync(executable) && statSync(executable).isFile()) {
        const probe = spawnSync(executable, ['-h'], { stdio: 'ignore', timeout: 2_000 });
        if (!probe.error) return { supported: true, mechanism: 'seatbelt', executable };
      }
    } catch { /* fail closed below */ }
    return { supported: false, mechanism: null, reason: 'sandbox-exec is unavailable' };
  }
  if (process.platform === 'linux') return probeBubblewrapCredentialMasks();
  return {
    supported: false,
    mechanism: null,
    reason: `credential isolation unsupported on ${process.platform}`,
  };
}

export function credentialOnlySandboxAvailable(): boolean {
  if (process.platform !== 'linux' || !ensureSandboxDeps()) return false;
  const probe = probeBubblewrapCredentialMasks();
  if (probe.supported) return true;
  console.error(`[sandbox] ${probe.reason}`);
  return false;
}

export interface CredentialOnlyRelayOutbox {
  outbox: string;
  sessionsRoot: string;
  cleanup: () => void;
}

export interface SandboxRelayOutbox {
  outbox: string;
  cleanup: () => void;
}

function credentialOnlyRelayPaths(opts: { sessionId: string; dataDir: string }): {
  sessionsRoot: string;
  sessionRoot: string;
  outbox: string;
} {
  const sessionsRoot = join(canonical(opts.dataDir), 'sandboxes');
  const sessionRoot = join(sessionsRoot, opts.sessionId);
  return { sessionsRoot, sessionRoot, outbox: join(sessionRoot, 'outbox') };
}

function credentialOnlyRelayHandle(
  paths: ReturnType<typeof credentialOnlyRelayPaths>,
): CredentialOnlyRelayOutbox {
  return {
    outbox: paths.outbox,
    // The caller MUST mask this whole root inside the pane (the outbox bind is
    // emitted after every mask, so its own outbox stays reachable). Every
    // session's outbox carries its live relay capability leaf, and this flavour
    // binds `/` — without the mask a pane could read a SIBLING session's token
    // and drop a forged request into that session's outbox.
    sessionsRoot: paths.sessionsRoot,
    // No deny-mask mountpoints are created on this flavour (it masks in-place
    // with --tmpfs/--ro-bind rather than carving empties), so a plain remove of
    // the session tree is the whole teardown.
    cleanup: () => { removeSandboxTree(paths.sessionRoot); },
  };
}

/** Whether a session's per-session sandbox tree must OUTLIVE the worker that
 * owns it when that worker exits without ending the CLI (daemon restart / IPC
 * disconnect / parent watchdog / crash; a topic transfer always keeps it).
 *
 * Every flavour shares the tree layout `<data>/sandboxes/<sid>`: the relay
 * outbox for oncall / scratch / credential-only, the oncall deny-mask
 * mountpoints, the scratch COW overlay + upper (Linux) or clone (macOS). A
 * CLI that survives its worker (see {@link cliSurvivesWorkerExit}) keeps
 * running against that tree (Linux panes hold the outbox bind by inode; a
 * scratch CLI's whole root/cwd lives in it), and the successor worker
 * reattaches the same CLI and re-serves the relay. Deleting it there silently
 * breaks every later `botmux send` (or wipes a live scratch CLI's files). A PTY
 * CLI dies with the worker, so its tree is cleaned up as before; a real close
 * removes the tree for every backend. */
export function sandboxTreeSurvivesWorkerExit(input: {
  /** This CLI generation established a per-session tree (holds its cleanup). */
  ownsTree: boolean;
  backendType: string;
  /** Present only when the CLI runs in a named persistent session. */
  persistentSessionName: string | null | undefined;
}): boolean {
  return input.ownsTree && cliSurvivesWorkerExit(input);
}

/** The relay outbox a LIVE Linux pane bound into its bwrap namespace BY INODE
 * at spawn, if that directory still exists for a successor worker to re-serve.
 *
 * Shared by every Linux reattach (oncall, scratch, credential-only) and by the
 * pre-reattach isolation gate. This NEVER creates the directory: a freshly made
 * one would be a different inode the pane cannot see, so the watcher would
 * service an outbox nobody writes to while every send in the pane times out. A
 * missing / non-directory / symlinked / foreign entry returns null and the
 * caller must cold-spawn instead of reattaching. */
export function reattachableRelayOutbox(sessionRoot: string): string | null {
  const outbox = join(sessionRoot, 'outbox');
  try {
    const stat = lstatSync(outbox);
    const uid = process.getuid?.();
    if (!stat.isDirectory() || (uid !== undefined && stat.uid !== uid)) return null;
  } catch {
    return null;
  }
  return outbox;
}

/** Provision the host-owned relay used by the macOS Seatbelt file sandbox.
 *
 * Linux's full sandbox creates this same tree as part of prepareDirectSandbox,
 * while Seatbelt has no mount namespace setup phase. Keep provisioning here so
 * the worker can add the exact outbox to the shared FsPolicy before compiling
 * the profile, then inject BOTMUX_SEND_RELAY into the confined child.
 *
 * This helper is intentionally platform-neutral for deterministic tests; the
 * worker is the platform gate. */
export function prepareSandboxRelayOutbox(opts: {
  sessionId: string;
  dataDir: string;
}): SandboxRelayOutbox | null {
  const sessionsRoot = join(canonical(opts.dataDir), 'sandboxes');
  const sessionRoot = join(sessionsRoot, opts.sessionId);
  const outbox = join(sessionRoot, 'outbox');
  try {
    mkdirSync(sessionsRoot, { recursive: true, mode: 0o700 });
    const uid = process.getuid?.();
    const existingSession = (() => { try { return lstatSync(sessionRoot); } catch { return null; } })();
    if (existingSession && (!existingSession.isDirectory()
      || existingSession.isSymbolicLink()
      || (uid !== undefined && existingSession.uid !== uid))) return null;
    if (!existingSession) mkdirSync(sessionRoot, { mode: 0o700 });
    const existingOutbox = (() => { try { return lstatSync(outbox); } catch { return null; } })();
    if (existingOutbox && (!existingOutbox.isDirectory()
      || existingOutbox.isSymbolicLink()
      || (uid !== undefined && existingOutbox.uid !== uid))) return null;
    if (!existingOutbox) mkdirSync(outbox, { mode: 0o700 });
    chmodSync(outbox, 0o700);
  } catch {
    return null;
  }
  if (reattachableRelayOutbox(sessionRoot) !== outbox) return null;
  return {
    outbox,
    cleanup: () => {
      reclaimMaskMounts(sessionRoot);
      removeSandboxTree(sessionRoot);
    },
  };
}

/** Warm-reattach counterpart of {@link prepareCredentialOnlyRelayOutbox}.
 *
 * A live credential-only pane holds a bind of the ORIGINAL outbox directory
 * inode. Transfer/restart teardown keeps that directory (only the capability
 * leaf is revoked), so a successor worker can re-serve it. Never creates it —
 * see {@link reattachableRelayOutbox}; null means cold-spawn instead. */
export function attachCredentialOnlyRelayOutbox(opts: {
  sessionId: string;
  dataDir: string;
}): CredentialOnlyRelayOutbox | null {
  if (process.platform !== 'linux') return null;
  let paths: ReturnType<typeof credentialOnlyRelayPaths>;
  try { paths = credentialOnlyRelayPaths(opts); } catch { return null; }
  if (!reattachableRelayOutbox(paths.sessionRoot)) return null;
  return credentialOnlyRelayHandle(paths);
}

/** Host-owned relay outbox for a credential-only pane, provisioned in the SAME
 * per-session tree the full sandbox uses so close/exit cleanup and the orphan
 * sweep already cover it.
 *
 * WHY THIS FLAVOUR NEEDS A RELAY AT ALL (all four points MEASURED on bwrap
 * 0.8.0, and each one independently breaks the in-pane alternative):
 *
 *  1. `--unshare-pid` gives the child pid=2/ppid=1 with only 2 visible /proc
 *     entries, so `findAncestorSessionContext`'s process-tree marker walk can
 *     NEVER resolve — the marker directory is readable, the host pids simply
 *     are not in this namespace. `cmdSend` therefore classifies the pane via
 *     the isolation MARKER arm and demands a data-root locator.
 *  2. That locator is only written on the `sandboxRequested && darwin` path, so
 *     it does not exist here.
 *  3. Writing it does not help: its basename is `.dashboard-secret.origin-root-
 *     <hash>.json`, which this flavour's own mask enumeration matches, so it is
 *     ro-bound to /dev/null and reads back as a 0-byte char device (EACCES).
 *  4. Even past that, the follow-up gate wants the data-root probe to read
 *     EPERM, but the `--tmpfs` over `read-isolation/` makes it ENOENT.
 *
 * And an in-pane proof cannot substitute: with `--unshare-user` the child can
 * `mount --bind` a writable directory OVER a host ro-bind (measured: succeeds),
 * so neither "this path is read-only" nor "this file exists" is a trust root
 * inside the pane. Only a host-side channel is sound — which is exactly the
 * relay the full sandbox already uses, with the daemon-side watcher performing
 * the authoritative policy check. */
export function prepareCredentialOnlyRelayOutbox(opts: {
  sessionId: string;
  dataDir: string;
}): CredentialOnlyRelayOutbox | null {
  if (process.platform !== 'linux') return null;
  const paths = credentialOnlyRelayPaths(opts);
  try { mkdirSync(paths.outbox, { recursive: true, mode: 0o700 }); }
  catch { return null; }
  return credentialOnlyRelayHandle(paths);
}

export function prepareCredentialOnlySandbox(input: {
  hideDirectories: string[];
  hideFiles: string[];
  readonlyPaths?: string[];
  privateReadonlyDirectories?: Array<{ parent: string; directory: string }>;
  writableOutbox?: string;
  workingDir: string;
  cliBin: string;
  cliArgs: string[];
}): CredentialOnlySandboxSpawn | null {
  if (process.platform !== 'linux' || !ensureSandboxDeps()) return null;
  const probe = probeBubblewrapCredentialMasks();
  if (!probe.supported || probe.mechanism !== 'bwrap') return null;
  return linuxIsolationLaunch(probe.executable, buildCredentialOnlySandboxArgs(input));
}

/** Re-expose trusted executable directories hidden below the fresh /run tmpfs. */
export function reexposeRunBinArgs(binPaths: (string | undefined)[]): string[] {
  const dirs = new Set<string>();
  for (const path of binPaths) {
    if (!path || typeof path !== 'string') continue;
    const dir = dirname(path);
    if (dir.startsWith('/run/')) dirs.add(dir);
  }
  const out: string[] = [];
  for (const dir of dirs) out.push('--ro-bind-try', dir, dir);
  return out;
}

/** systemd-resolved, resolvconf and NetworkManager make /etc/resolv.conf a
 *  symlink into /run, which every sandbox replaces with a fresh tmpfs — the
 *  link then dangles inside and name resolution fails (EAI_AGAIN) while the
 *  host terminal works. Follows the chain hop by hop and returns the FIRST
 *  hop lexical-under a shadowed root: that is where the in-sandbox lookup
 *  stops, since the fresh tmpfs holds none of the host's entries — not even a
 *  symlinked directory that happens to live under /run on the host. A
 *  symlinked PARENT outside the shadowed roots (Debian's /var/run → /run) is
 *  still resolved on the host because the sandbox replicates that one.
 *  Undefined when the chain never enters a shadowed root, loops, or cannot be
 *  read. Note the link TEXT escaping the bound tree is not handled (an oncall
 *  root has no /var/run symlink, so /etc/resolv.conf → /var/run/… breaks one
 *  hop earlier than any bind can reach). */
export function shadowedResolverPath(link = '/etc/resolv.conf', shadowedRoots: readonly string[] = ['/run']): string | undefined {
  let current = link;
  for (let hop = 0; hop < 16; hop++) {
    let target: string;
    try {
      if (!lstatSync(current).isSymbolicLink()) return undefined;
      target = readlinkSync(current);
    } catch { return undefined; }
    current = resolve(dirname(current), target);
    // Canonicalise a symlinked parent only while the chain is still OUTSIDE
    // the shadowed roots (the sandbox follows those too, e.g. /var/run → /run);
    // a missing one (dangling link) stays lexical. Once lexical-inside a
    // shadowed root, resolving the parent would point at a host path the fresh
    // tmpfs does not contain — the in-sandbox lookup stops at the literal name.
    const insideShadowedRoot = shadowedRoots.some(
      root => current === root || current.startsWith(`${root}/`),
    );
    if (!insideShadowedRoot) {
      try { current = join(realpathSync(dirname(current)), basename(current)); } catch { /* */ }
    }
    if (shadowedRoots.some(root => current.startsWith(`${root}/`))) return current;
  }
  return undefined;
}

/** Read-only bind of the host's resolver file at its shadowed hop. Only the
 *  one file: its directory also holds resolved's Unix sockets. A bind pins
 *  the inode, so a resolver rewritten by rename mid-session is seen by the
 *  next session, not the running one. No args when /etc/resolv.conf is a
 *  plain file, the chain does not end in a regular file, or `denied` matches
 *  any name of it — policies hold CANONICAL paths, so an operator's deny of
 *  /etc/resolv.conf arrives as the /run target and must still win. */
export function hostResolverBindArgs(opts: {
  denied: (path: string) => boolean;
  link?: string;
  shadowedRoots?: readonly string[];
}): string[] {
  const link = opts.link ?? '/etc/resolv.conf';
  const hop = shadowedResolverPath(link, opts.shadowedRoots);
  if (!hop) return [];
  let source: string;
  try {
    source = realpathSync(link);
    if (!statSync(source).isFile()) return [];
  } catch { return []; }
  if ([link, hop, source].some(opts.denied)) return [];
  return ['--dir', dirname(hop), '--ro-bind', source, hop];
}

/** Predicate for {@link hostResolverBindArgs}: a resolver name is denied when
 *  EITHER the policy as handed to prepareDirectSandbox (pre-relocation) or the
 *  relocated rules compileToBwrap actually mounts says so. The bind is compiled
 *  from the relocated set, but a lexical (not-yet-canonicalized) deny in the
 *  input must stay authoritative — judging by the relocated set alone would
 *  silently re-bind a file the operator denied when a baseline directory is
 *  itself a symlink. Worker-supplied denies are realpath-canonicalized
 *  upstream, so in production the two agree; the union is defense in depth. */
export function resolverPathDenied(
  preRelocationRules: readonly FsRule[],
  compiledRules: readonly FsRule[],
): (path: string) => boolean {
  return path => accessForPath(preRelocationRules, path).access === 'deny'
    || accessForPath(compiledRules, path).access === 'deny';
}

/** Canonicalize if possible (Seatbelt/bwrap both resolve symlinks). */
function canonical(p: string): string {
  try { return realpathSync(p); } catch { return p; }
}

export interface SandboxPinnedReadonlyDirectory {
  /** Canonical source and in-sandbox destination. */
  path: string;
  /** Exact decimal dev/inode identity captured before canonicalization. */
  device: string;
  inode: string;
}

/** Injectable filesystem sequence for the canonicalization identity check, so
 * the lstat→realpath→stat replacement window is testable without a real race. */
export interface PinnedDirectoryFsDeps {
  lstat?: typeof lstatSync;
  realpath?: typeof realpathSync;
  stat?: typeof statSync;
}

/** Validate a real directory and prove realpath still names the same object.
 * Linux subsequently reopens this identity in the final launch helper with
 * O_DIRECTORY/O_NOFOLLOW/O_NONBLOCK and mounts the resulting fd, so a replacement at any later check→exec boundary fails.
 * Darwin uses the returned canonical path directly (avoiding another realpath),
 * but Seatbelt has no fd equivalent: replacement after this check remains a
 * documented same-user-writer boundary. */
export function resolveSandboxPinnedReadonlyDirectory(
  path: string,
  deps: PinnedDirectoryFsDeps = {},
): SandboxPinnedReadonlyDirectory | undefined {
  const lstat = deps.lstat ?? lstatSync;
  const realpath = deps.realpath ?? realpathSync;
  const stat = deps.stat ?? statSync;
  let expected: import('node:fs').BigIntStats;
  try {
    expected = lstat(path, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  if (!expected.isDirectory()) {
    throw new Error(`[file-sandbox] pinned read-only path is not a real directory: ${path}`);
  }
  const canonicalPath = realpath(path);
  const observed = stat(canonicalPath, { bigint: true });
  if (!observed.isDirectory() || observed.dev !== expected.dev || observed.ino !== expected.ino) {
    throw new Error(`[file-sandbox] pinned read-only directory changed during canonicalization: ${path}`);
  }
  return { path: canonicalPath, device: expected.dev.toString(), inode: expected.ino.toString() };
}

/** Absolute path to this build's compiled cli.js (dist/cli.js), derived from
 *  this module's own location (dist/adapters/backend/sandbox.js → ../../cli.js).
 *
 *  ⚠️ NOT VALID IN A COMPILED BINARY. There is no cli.js on disk there: the module
 *  graph lives in the virtual, process-private `/$bunfs/`, so both candidates
 *  below resolve against `/$bunfs/root` and collapse onto the real filesystem
 *  root — MEASURED inside a real compiled binary: `/cli.js` and `/dist/cli.js`,
 *  neither existing. Callers must therefore go through `botmuxCliInvocation()` (a
 *  child spawn) or `botmuxShimExecLine()` (a shim handed to another process)
 *  rather than calling this directly. */
function distCliJs(): string {
  const colocated = fileURLToPath(new URL('../../cli.js', import.meta.url));
  if (existsSync(colocated)) return colocated;
  // `bun run daemon` loads this module from src/ through tsx, while the trusted
  // sandbox shim must still execute the built CLI entrypoint.
  return fileURLToPath(new URL('../../../dist/cli.js', import.meta.url));
}

/**
 * `#!/bin/sh` body for the in-sandbox `botmux` shim.
 *
 * WHY THIS CANNOT BE ONE FORM FOR BOTH RUNTIMES: the shim is written to the host
 * disk, ro-bound into the sandbox at `/run/sbxbin`, and then executed by a
 * DIFFERENT process inside that sandbox. Two things follow, both MEASURED:
 *
 *   • `/$bunfs/` is process-private — a child sees nothing there, so a compiled
 *     binary emitting `exec node "/dist/cli.js"` produces a shim whose target does
 *     not exist for the only process that will ever run it; and
 *   • `sh` expands the unescaped `$bunfs` inside double quotes to the empty
 *     string, so even the literal path is lost (`"/$bunfs/cli.js"` → `//cli.js`).
 *
 * Verified against a real binary: running the compiled form of this line prints
 * the botmux HELP BANNER and exits 0, so an in-sandbox `botmux send` silently
 * does nothing.
 *
 * The two runtimes genuinely need DIFFERENT values — the source form must name
 * `dist/cli.js` (a compiled binary has no such file) and the compiled form must
 * name the executable itself (`process.execPath`, a real on-disk path even under
 * --compile). Collapsing them is not possible; the guard here is that each branch
 * is exercised by a test, since a wrong shim fails silently.
 *
 * Also note the compiled form drops `node` entirely: re-introducing an
 * interpreter dependency would defeat the point of the self-contained binary, and
 * the sandbox policy does not expose a node. The executable is canonicalized for
 * the same reason as the standalone installRoot: a symlinked launcher path is not
 * recreated in the fresh root, while its real file is bound.
 */
export function botmuxShimExecLine(): string {
  if (isStandaloneBinary()) {
    return `#!/bin/sh\nexec ${JSON.stringify(canonical(process.execPath))} "$@"\n`;
  }
  // Pin the interpreter to this daemon's own `process.execPath` rather than a bare
  // `node`. In-sandbox PATH is `/run/sbxbin:<canonicalExecDirs>:<host PATH>`, and
  // that host tail can resolve `node` to a DIFFERENT build than the daemon runs on.
  // MEASURED (2026-09-08): `node dist/cli.js send --help` under Node v18.20.4 exits
  // 1 from the session store's SQLite gate before printing anything, so an
  // in-sandbox `botmux send` fails outright. Pinning also makes Bun work here:
  // execPath is then the bun binary, which runs dist/*.js and has bun:sqlite.
  //
  // Safe inside bwrap: `dirname(realpath(process.execPath))` is always bound and
  // prepended to the sandbox PATH (see canonicalExecDirs / pushExecDir below), so
  // the pinned absolute path resolves for the child that actually runs this shim.
  return `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(distCliJs())} "$@"\n`;
}

/**
 * Command + leading args to run this build's CLI as a CHILD of the current
 * process (used by the relay watcher to re-exec `botmux send` on the host).
 *
 * Same split as `src/core/self-spawn.ts`: under Node the script path is required
 * (`node <dist/cli.js> send …`), while the compiled binary dispatches ordinary
 * subcommands itself (`<binary> send …`) and must NOT be handed a script path —
 * verified on a real binary that `<binary> "/dist/cli.js" send …` prints help and
 * exits 0 instead of sending anything.
 */
export function botmuxCliInvocation(cliPathOverride?: string): { command: string; args: string[] } {
  if (cliPathOverride) return { command: process.execPath, args: [cliPathOverride] };
  if (isStandaloneBinary()) return { command: process.execPath, args: [] };
  return { command: process.execPath, args: [distCliJs()] };
}

/** Is the file sandbox globally forced for this daemon (BOTMUX_SANDBOX=1/oncall/
 *  scratch)? The real per-bot BotConfig.sandbox flag is decided by the caller.
 *  An invalid value counts as forced: the worker refuses to spawn with it. */
export function sandboxEnabled(): boolean {
  try { return envSandboxMode(process.env.BOTMUX_SANDBOX) !== 'off'; } catch { return true; }
}

/**
 * Whether this host can run bwrap with a NEW PID namespace + a fresh `/proc`
 * mount — i.e. `bwrap --unshare-pid --proc /proc`. In a NESTED sandbox (e.g.
 * riff's AIO sandbox) mounting a fresh procfs inside a new pid namespace is
 * denied by the kernel: `Can't mount proc on /newroot/proc: Operation not
 * permitted`. When that happens the file sandbox must degrade (drop
 * --unshare-pid) rather than fail every spawn — but ONLY in a context where
 * dropping pid isolation cannot leak a sibling bot's secret via
 * `/proc/<pid>/environ` (see coreOnlyPidNamespaceDegrade below).
 *
 * Probed ONCE per process and cached: it shells out to bwrap and the answer is
 * a fixed property of the host/namespace we booted in. Returns true when the
 * probe cannot run at all (bwrap missing) — the caller only consults this to
 * DECIDE A DEGRADE, and a missing bwrap is handled fail-closed elsewhere; we
 * must not spuriously degrade the normal fleet on an inconclusive probe.
 */
let _canUnsharePid: boolean | undefined;

/** Three-state classification of a single bwrap probe run. The distinction is
 *  load-bearing: only a `clean-nonzero` (bwrap RAN and returned a real verdict)
 *  is evidence about namespace support; a `timeout`/spawn-error/signal is
 *  `inconclusive` and must NEVER be treated as such evidence. */
export type BwrapProbeOutcome = 'success' | 'clean-nonzero' | 'inconclusive';

/**
 * Pure decision for the DUAL pid-ns probe — extracted for unit testing.
 *
 * We must distinguish "this env forbids a fresh /proc mount inside a NEW pid
 * namespace" (the real nested-sandbox condition → safe to drop --unshare-pid)
 * from "bwrap is broken / the probe couldn't run" (must NOT degrade). Two
 * probes, each classified into THREE states (success / clean-nonzero /
 * inconclusive):
 *   - full = `--unshare-user --unshare-pid --proc /proc …` (real sandbox shape)
 *   - weak = same MINUS `--unshare-pid`
 *
 * Degrade IFF `full === 'clean-nonzero' && weak === 'success'` — i.e. bwrap
 * DEFINITIVELY rejected the run WITH a new pid namespace but ACCEPTED it
 * WITHOUT one → removing --unshare-pid is precisely the fix (nested signature).
 * EVERY other combination keeps full isolation (fail-closed):
 *   - full success → no need to degrade
 *   - full inconclusive (timeout / spawn error / signal) → NOT evidence of a
 *     pid-ns restriction, even if weak succeeds → do NOT degrade
 *   - weak not a clean success (nonzero / inconclusive) → bwrap broken for a
 *     reason dropping pid-ns won't fix → do NOT degrade
 *
 * Returns whether the host CAN keep --unshare-pid (true = no degrade).
 */
export function pidNsDualProbeCanUnshare(
  full: BwrapProbeOutcome,
  weak: BwrapProbeOutcome,
): boolean {
  const degrade = full === 'clean-nonzero' && weak === 'success';
  return !degrade;
}

/** Classify a spawnSync result into the three probe states. A spawn error
 *  (ENOENT), a timeout/kill (`signal` set, e.g. SIGTERM), or a null exit status
 *  is `inconclusive` — the probe did not yield a real bwrap verdict. A clean
 *  numeric exit is `success` (0) or `clean-nonzero` (>0). */
function classifyProbe(r: ReturnType<typeof spawnSync>): BwrapProbeOutcome {
  if (r.error || r.signal !== null || r.status === null) return 'inconclusive';
  return r.status === 0 ? 'success' : 'clean-nonzero';
}

export function bwrapCanUnsharePid(): boolean {
  if (_canUnsharePid !== undefined) return _canUnsharePid;
  const executable = bwrapExecutable();
  if (!executable) { _canUnsharePid = true; return true; } // inconclusive → don't degrade
  // Same SHAPE as the real fs-policy compile (compileToBwrap): --unshare-user
  // is always present there, and its userns interacts with the proc mount, so
  // the probe must carry it too or it isn't testing the real condition.
  const base = ['--dev-bind', '/', '/', '--proc', '/proc', '--unshare-user', '--', '/bin/true'];
  // FULL: real shape WITH --unshare-pid. Nested pid-ns-restricted sandbox →
  // clean-nonzero ("Can't mount proc … Operation not permitted"); normal host
  // → success. stderr is kept only for the startup-failure diagnosis.
  const fullRun = spawnSync(executable, ['--unshare-pid', ...base], {
    stdio: ['ignore', 'ignore', 'pipe'], encoding: 'utf8', timeout: 5_000,
  });
  const full = classifyProbe(fullRun);
  _namespaceFailure = full === 'clean-nonzero' ? classifyBwrapNamespaceFailure(fullRun.stderr) : undefined;
  if (full === 'success') { _canUnsharePid = true; return true; } // full works → never degrade
  // WEAK: same minus --unshare-pid. Only a clean-nonzero full + success weak is
  // the nested signature; a full timeout/spawn-error (inconclusive) never
  // degrades even if weak succeeds.
  const weak = classifyProbe(spawnSync(executable, base, { stdio: 'ignore', timeout: 5_000 }));
  _canUnsharePid = pidNsDualProbeCanUnshare(full, weak);
  return _canUnsharePid;
}

let _namespaceFailure: BwrapNamespaceFailure | undefined;

/**
 * Why this host's bwrap cannot create the namespaces the sandbox launches
 * with, if the (cached) probe above saw bwrap itself say so. For the
 * startup-failure notice ONLY: a Linux tmux pane that dies at once leaves no
 * terminal output to read the bwrap error from. It never changes whether or
 * how a sandbox runs — dropping --unshare-pid stays limited to
 * {@link coreOnlyPidNamespaceDegrade}.
 */
export function bwrapNamespaceFailure(): BwrapNamespaceFailure | undefined {
  if (process.platform !== 'linux') return undefined;
  bwrapCanUnsharePid();
  return _namespaceFailure;
}

/** Test-only: reset the cached pid-ns probe. */
export function __testOnly_resetPidNamespaceProbe(): void {
  _canUnsharePid = undefined;
  _namespaceFailure = undefined;
}

/**
 * Whether compileToBwrap should DROP `--unshare-pid` for this spawn. Gated on
 * BOTH conditions, deliberately conservative (security review):
 *   1. BOTMUX_CORE_ONLY=1 — core-only synthesizes EXACTLY ONE apiOnly bot
 *      (bot-registry.maybeSynthesizeCoreOnlyConfig), whose worker carries
 *      LARK_APP_SECRET='' (no-transport). There is NO sibling worker holding a
 *      secret in env, so exposing the host pid namespace (a fresh --proc in the
 *      host pid ns enumerates host processes) cannot leak any bot secret via
 *      /proc/<pid>/environ. On a normal/mixed fleet a sibling transport bot's
 *      worker DOES carry the plaintext secret in env (worker-pool.ts:2404), so
 *      --unshare-pid MUST stay — hence this gate never fires there.
 *   2. The host actually can't unshare-pid (nested sandbox) — otherwise keep
 *      full isolation; there's no reason to weaken it when it works.
 * A credential-bearing host channel (MCP socket or protected local-service
 * bridge) independently forbids the degrade: sharing the runner's PID namespace
 * would make its private broker descriptors reachable through `/proc/1/fd`.
 * The on-disk credential seal (fs-policy deny masks) is UNCHANGED regardless;
 * only the pid-namespace defense-in-depth is dropped, and only where it both
 * (a) can't work and (b) protects nothing.
 */
export function coreOnlyPidNamespaceDegradeDecision(input: {
  coreOnly: boolean;
  canUnsharePid: boolean;
  credentialBearingHostChannel: boolean;
}): boolean {
  return !input.credentialBearingHostChannel && input.coreOnly && !input.canUnsharePid;
}

export function coreOnlyPidNamespaceDegrade(
  opts: { credentialBearingHostChannel?: boolean } = {},
): boolean {
  if (opts.credentialBearingHostChannel) return false;
  const coreOnly = isCoreOnlyProcess();
  if (!coreOnly) return false;
  return coreOnlyPidNamespaceDegradeDecision({
    coreOnly,
    canUnsharePid: bwrapCanUnsharePid(),
    credentialBearingHostChannel: false,
  });
}

/**
 * Whether a LOCAL sandbox engine applies to this backend at all.
 *
 * riff has NO local CLI process to wrap — execution happens entirely in riff's
 * own remote sandbox. Without that bypass the worker's fail-safe "backend not
 * sandboxable" hard error would brick every sandbox-enabled bot the moment it
 * switches to riff. Platform is no longer a factor — fs-policy sandboxes darwin
 * AND linux.
 *
 * mojo is NOT unconditionally remote, and this is the important asymmetry:
 * MojoBackend spawns the `mojo` binary locally on every turn. Only with
 * `cloud: true` do the agent's TOOLS run off-box; `cloud` is optional, and
 * `localDaemon: true` explicitly opts INTO local execution. Treating mojo as
 * remote regardless would silently skip the local sandbox for a bot that asked
 * for `sandbox: true` — a fail-OPEN. So a mojo bypass requires proof of remote
 * execution, and anything else keeps the local sandbox engaged (fail closed).
 */
export function localSandboxApplies(
  backendType: string,
  // `jwtEnv` / `env` are part of the proof: the launcher env decides which binary
  // the next turn actually executes (see mojoUnprovableEnvKeys). A narrower type
  // here silently DROPPED a caller's env and re-opened the bypass.
  remoteExecution?: {
    cloud?: boolean;
    localDaemon?: boolean;
    wrapperCli?: string;
    jwtEnv?: string;
    env?: Record<string, string>;
  },
): boolean {
  if (backendType === 'riff' || backendType === 'remote-runner') return false;
  if (backendType === 'mojo') {
    return !isMojoFullyRemote(remoteExecution);
  }
  return true;
}

/**
 * The worker's EFFECTIVE local file-sandbox mode, as ONE shared pure resolver.
 *
 * worker.ts resolves `sandboxMode` with this exact call; the auto-worktree
 * fail-closed gate (services/default-worktree.ts) reuses it so the two can never
 * drift again — the riff exemption once only existed in the worker (a sandboxed
 * riff bot then fell back to the real default dir on a worktree failure), and
 * the mojo backend (#803) repeated the SAME drift for a provably-remote session.
 *
 * Shape:
 *   localSandboxApplies(backend, mojoConfig)
 *     ? resolveSandboxMode({ configSandbox, readIsolation, envValue })
 *     : 'off'
 *
 * - The REMOTE exemption (riff / remote-runner / provably-remote mojo) wraps the
 *   WHOLE resolution: a remote backend has no local CLI process, so even
 *   BOTMUX_SANDBOX=1|scratch must not engage a local sandbox there.
 * - mojo is NOT exempt by name alone: only a PROVABLY remote mojo session is
 *   (see localSandboxApplies / isMojoFullyRemote — cloud on, localDaemon off,
 *   no wrapperCli, no unprovable env). A local mojo session keeps its sandbox.
 * - There is no no-transport arm: forkWorker does not force-isolate a
 *   no-transport session (#899 dropped the forced readIsolation).
 * - Throws exactly where resolveSandboxMode throws (invalid config value or
 *   BOTMUX_SANDBOX): a typo'd mode must never silently run without isolation.
 */
export function resolveLocalSandboxMode(input: {
  backendType: string;
  mojoConfig?: {
    cloud?: boolean;
    localDaemon?: boolean;
    wrapperCli?: string;
    jwtEnv?: string;
    env?: Record<string, string>;
  };
  configSandbox?: unknown;
  readIsolation?: boolean;
  envValue?: string | undefined;
}): SandboxMode {
  if (!localSandboxApplies(input.backendType, input.mojoConfig)) return 'off';
  return resolveSandboxMode({
    configSandbox: input.configSandbox,
    readIsolation: input.readIsolation === true,
    envValue: input.envValue,
  });
}


/**
 * Fork-side half of the auto-worktree fail-closed gate. When the gate let a
 * session degrade to the real default dir (`fallbackDir`), the worker may only
 * STRENGTHEN that verdict: if the spawn now resolves to the LOCAL oncall
 * sandbox (which binds workingDir read-write to the host) in that same dir,
 * refuse instead of running it there. Closes the TOCTOU between the gate (T0,
 * before the worktree build) and the fork (T1, after it) for every input the
 * gate cannot freeze — e.g. a mojo remote proof voided mid-build.
 * scratch / off are fine: scratch leaves the host untouched.
 */
export function autoWorktreeFallbackSandboxError(input: {
  sandboxMode: SandboxMode;
  workingDir: string | undefined;
  fallbackDir: string | undefined;
}): string | undefined {
  if (input.sandboxMode !== 'oncall' || !input.fallbackDir || !input.workingDir) return undefined;
  const canon = (p: string): string => { try { return realpathSync(p); } catch { return resolve(p); } };
  if (canon(input.workingDir) !== canon(input.fallbackDir)) return undefined;
  return `auto-worktree fell back to the real default dir ${input.fallbackDir} because no local sandbox applied when it was decided, `
    + 'but this spawn now resolves to the local oncall file sandbox (workingDir bound read-write to the real project). '
    + 'Refusing to start; fix the default dir (git repo) or pick a working dir with /repo.';
}

/** Top-level dirs that are symlinks on usrmerge distros (/bin → usr/bin …) —
 *  replicated inside the tmpfs root so `#!/bin/sh` etc. resolve. */
const USRMERGE_CANDIDATES = ['/bin', '/sbin', '/lib', '/lib64', '/lib32', '/libx32'] as const;

/** Basename of the per-session manifest of deny-mask mountpoints the worker
 *  had to CREATE on the host (they didn't pre-exist) so bwrap could bind an
 *  empty mask over them. Persisted (not just held in an in-memory cleanup
 *  closure) because a Linux tmux sandbox can survive a daemon restart — after
 *  restart the close path only knows `sessionRoot`, and without this manifest
 *  the empty host mountpoints would leak forever. Read + acted on by EVERY
 *  teardown path (normal close, reattach-then-close, spawn-failure rollback,
 *  stale sweep) BEFORE the sessionRoot is removed.
 *
 *  TRUST MODEL: the manifest lives inside `sessionRoot`, which the policy makes
 *  a MANDATORY deny in-sandbox (only the outbox is a nested RW carve-out), so a
 *  sandboxed CLI cannot read or rewrite it. But it can be reached OUT of band
 *  (a custom data dir under the project, a future policy hole), so cleanup does
 *  NOT trust the self-reported path as a delete authorization: each entry also
 *  records the (dev, ino) captured at creation, and cleanup re-`lstat`s and
 *  removes ONLY when the on-disk inode still matches. That defeats both a
 *  swapped manifest pointing at a victim path AND the "empty mountpoint deleted,
 *  a new empty object created at the same path" reuse race. */
export const MASK_MANIFEST_NAME = 'mask-mounts.json';

interface MaskMountEntry {
  path: string;
  kind: 'dir' | 'file';
  /** Host device + inode captured right after WE created the mountpoint. The
   *  delete-time identity check: only remove if lstat still reports these. */
  dev: number;
  ino: number;
}

/** Atomically persist the created-mountpoint manifest (0600). Returns false on
 *  failure so the caller can FAIL CLOSED (roll back + abort spawn) rather than
 *  start a session whose pre-created host mountpoints could later leak. */
function writeMaskManifest(sessionRoot: string, created: MaskMountEntry[]): boolean {
  if (!created.length) return true;
  try {
    atomicWriteFileSync(join(sessionRoot, MASK_MANIFEST_NAME), JSON.stringify(created), { mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

/** Reclaim a list of created-mountpoint entries (the IN-MEMORY truth). Runs on
 *  ALL teardown paths — normal close reads the entries back from the manifest,
 *  spawn-failure rollback passes the in-memory accumulator directly (the
 *  manifest may never have been written). Fail-safe & NON-RECURSIVE:
 *  - rejects any entry whose path is non-absolute, contains `..`, or is a
 *    symlink on disk (a swapped entry can't trick us into deleting elsewhere);
 *  - IDENTITY-BINDS: removes only when the on-disk (dev, ino) still matches what
 *    WE recorded at creation — so a tampered manifest pointing at a pre-existing
 *    victim, or a path whose empty object was replaced after we created ours,
 *    is left untouched;
 *  - a dir is removed with `rmdir` only (throws ENOTEMPTY if the host/a
 *    concurrent process wrote into it → content preserved, never rm -rf);
 *  - a file is `unlink`ed only when it is a regular, zero-byte file.
 *  Entries are processed in order; the caller records them deepest-first so a
 *  child is removed before its now-empty parent. */
function reclaimMaskEntries(entries: unknown): void {
  if (!Array.isArray(entries)) return;
  for (const e of entries) {
    if (!e || typeof e !== 'object') continue;
    const { path, kind, dev, ino } = e as MaskMountEntry;
    if (typeof path !== 'string' || !isAbsolute(path)) continue;
    if (path.split('/').includes('..')) continue;
    if (kind !== 'dir' && kind !== 'file') continue;
    if (typeof dev !== 'number' || typeof ino !== 'number') continue; // pre-identity / forged → refuse
    let st;
    try { st = lstatSync(path); } catch { continue; } // already gone
    if (st.isSymbolicLink()) continue;                     // never follow a swapped symlink
    if (st.dev !== dev || st.ino !== ino) continue;        // not the object WE created → leave it
    try {
      if (kind === 'dir' && st.isDirectory()) {
        rmdirSync(path); // rmdir — throws ENOTEMPTY if host wrote into it → kept
      } else if (kind === 'file' && st.isFile() && st.size === 0) {
        unlinkSync(path); // unlink a still-empty placeholder only
      }
    } catch { /* non-empty / concurrent write / perms → leave it, never recurse */ }
  }
}

/** Reclaim the empty deny-mask mountpoints recorded in the persisted manifest,
 *  then (implicitly) the manifest goes with the sessionRoot. Used by the NORMAL
 *  teardown paths (close, reattach-close, stale sweep) — where the manifest was
 *  written successfully. Spawn-failure rollback does NOT use this (it can't
 *  trust a manifest that may never have been written); it passes the in-memory
 *  accumulator to reclaimMaskEntries directly. MUST run BEFORE removing
 *  sessionRoot (which holds the manifest). */
function reclaimMaskMounts(sessionRoot: string): void {
  const manifestPath = join(sessionRoot, MASK_MANIFEST_NAME);
  let raw: string;
  try { raw = readFileSync(manifestPath, 'utf8'); } catch { return; } // none created / already gone
  let entries: unknown;
  try { entries = JSON.parse(raw); } catch { return; }
  reclaimMaskEntries(entries);
}

/** Marker every scratch session tree carries (Linux overlay and macOS clone
 *  share the name). Those trees are owned by the scratch teardown/sweeps, which
 *  unmount (Linux) or unlock (macOS) before removing anything. */
export const SCRATCH_TREE_MARKER = 'scratch.json';

function isScratchSessionTree(sessionRoot: string): boolean {
  return entryExistsNoFollow(join(sessionRoot, SCRATCH_TREE_MARKER));
}

function entryExistsNoFollow(path: string): boolean {
  try { lstatSync(path); return true; } catch { return false; }
}

/** Remove the known-empty mode-000 mask before recursive traversal. rmdir
 * needs write permission on its parent, not read permission on the mask itself.
 * Keep the mask mode unchanged and never follow a replacement symlink.
 *
 * NEVER recurses into a mount: a recursive rm does not stop at filesystem
 * boundaries, and a still-mounted scratch tree holds the full-root COW view of
 * the whole host (deleting through it walks every file and fills the upper with
 * whiteouts). A tree with any mount at or below it is left alone; its owner
 * (the scratch teardown/sweep) unmounts first. */
function removeSandboxTree(sessionRoot: string): boolean {
  if (!treeUnmounted(sessionRoot)) return false;
  try {
    if (lstatSync(sessionRoot).isDirectory()) rmdirSync(join(sessionRoot, 'empty'));
  } catch { /* absent or replaced */ }
  return removeTreeUnlessMounted(sessionRoot);
}

function treeUnmounted(path: string): boolean {
  const mounts = mountsAtOrUnder(path);
  if (mounts === null || mounts.length > 0) {
    console.error(
      `[sandbox] refusing to remove ${path}: `
      + (mounts === null ? 'mount table unreadable' : `still mounted (${mounts.join(', ')})`),
    );
    return false;
  }
  return true;
}

/** THE recursive removal for anything that is, or lives in, a sandbox tree
 *  (every flavour's cleanup, teardown, rollback and sweep goes through it). A
 *  recursive rm does not stop at filesystem boundaries; a path with a mount at
 *  or below it is refused (reported, kept) and its owner must unmount first.
 *  Returns whether the removal ran. */
export function removeTreeUnlessMounted(path: string): boolean {
  if (!treeUnmounted(path)) return false;
  try { rmSync(path, { recursive: true, force: true }); } catch { /* */ }
  return true;
}

/** Close-time teardown of a direct (oncall) / credential-only session tree
 *  from DISK state alone, for a session whose worker is gone: reclaim the
 *  recorded deny-mask mountpoints, then remove the tree. Same mount guard as
 *  every other removal; scratch trees are refused (their teardown unmounts
 *  first). */
export function teardownDirectSandboxSession(sessionId: string, dataDir: string): void {
  if (!/^[A-Za-z0-9_-]+$/.test(sessionId)) return;
  const sessionRoot = join(canonical(dataDir), 'sandboxes', sessionId);
  if (isScratchSessionTree(sessionRoot)) return;
  const mounts = mountsAtOrUnder(sessionRoot);
  if (mounts === null || mounts.length > 0) return;
  reclaimMaskMounts(sessionRoot);
  removeSandboxTree(sessionRoot);
}

/** Spawn-setup rollback: reclaim the mountpoints we pre-created FROM THE
 *  IN-MEMORY accumulator (NOT the manifest — on the failure paths the manifest
 *  may never have been written, so reading it back would reclaim nothing and
 *  leak every created ancestor), then drop the per-session tree. Used when
 *  prepareDirectSandbox bails after masks were materialised (a mkdir/write
 *  threw mid-way, the MCP gateway socket check fails, or the manifest write
 *  itself fails). */
function rollbackSandboxSetup(sessionRoot: string, createdMasks: MaskMountEntry[]): void {
  reclaimMaskEntries(createdMasks);
  removeSandboxTree(sessionRoot);
}

/** Create a mask mountpoint on the host (all missing ancestors too), pushing
 *  EACH level we actually create — deepest first — into the caller-owned
 *  `sink` accumulator IMMEDIATELY (before attempting the next level), each with
 *  its (dev, ino). This is what lets rollback reclaim partially-created chains:
 *  if a deeper level throws (e.g. ENAMETOOLONG on the leaf), every ancestor we
 *  already made is already in `sink` for the caller's rollback. `kind` applies
 *  to the leaf; ancestors are always dirs. No-op when the leaf already exists
 *  (a pre-existing host path is never our cleanup target). Throws on failure so
 *  the caller can fail closed — with `sink` holding whatever succeeded. */
function createMaskMount(leaf: string, kind: 'dir' | 'file', sink: MaskMountEntry[]): void {
  if (existsSync(leaf)) return; // pre-existing host path — never our cleanup target
  // Walk up to the shallowest missing ancestor, creating each level so we can
  // record + later reclaim exactly what WE added (mkdir recursive would create
  // them but hide which levels were ours).
  const toCreate: string[] = [];
  let p = leaf;
  while (!existsSync(p)) {
    toCreate.push(p);
    const parent = dirname(p);
    if (parent === p) break; // reached '/'
    p = parent;
  }
  toCreate.reverse(); // shallowest → deepest so mkdir parents exist first
  for (let i = 0; i < toCreate.length; i++) {
    const path = toCreate[i]!;
    const isLeaf = i === toCreate.length - 1;
    if (isLeaf && kind === 'file') writeFileSync(path, '');
    else mkdirSync(path);
    const st = lstatSync(path);
    // record deepest-first (unshift) so teardown removes children before parents
    // — and record IMMEDIATELY so a throw on the next level still leaves this
    // one visible to the caller's rollback.
    sink.unshift({ path, kind: isLeaf ? kind : 'dir', dev: st.dev, ino: st.ino });
  }
}

/** A missing credential path must not require writes into a host system
 * directory. Project its nearest existing parent into a private tmpfs, with
 * existing children bound read-only. Missing children are then namespace-only
 * mountpoints; future host files cannot appear through this directory view. */
function strictMissingMaskProjections(policy: FsPolicy, maskMounts: readonly { path: string }[]): {
  policy: FsPolicy;
  directories: Map<string, { name: string; symlinkTarget?: string }[]>;
  namespaceMasks: Set<string>;
} {
  const directories = new Map<string, { name: string; symlinkTarget?: string }[]>();
  const namespaceMasks = new Set<string>();
  const rules = [...policy.rules];
  for (const mask of maskMounts) {
    if (!policy.protectedDenyPaths?.some(root => root === mask.path || root.startsWith(mask.path + '/') || mask.path.startsWith(root + '/'))) continue;
    try { lstatSync(mask.path); continue; }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    let parent = dirname(mask.path);
    while (!existsSync(parent) && dirname(parent) !== parent) parent = dirname(parent);
    if (!statSync(parent).isDirectory() || accessForPath(policy.rules, parent).access !== 'readOnly') {
      throw new Error('missing strict mask requires an exposed read-only parent');
    }
    if (!directories.has(parent)) {
      const children = readdirSync(parent, { withFileTypes: true }).map(entry => ({
        name: entry.name,
        ...(entry.isSymbolicLink() ? { symlinkTarget: readlinkSync(join(parent, entry.name)) } : {}),
      }));
      directories.set(parent, children);
      if (!rules.some(rule => rule.path === parent)) rules.push({ path: parent, access: 'readOnly', source: 'mandatory' });
    }
    namespaceMasks.add(mask.path);
  }
  rules.sort((a, b) => a.path.split('/').length - b.path.split('/').length || a.path.localeCompare(b.path));
  return { policy: { ...policy, rules }, directories, namespaceMasks };
}

// Test-only surface for the deny-mask lifecycle (trust-boundary regression
// coverage: manifest tamper defense, dev+ino identity, multi-level cleanup,
// partial-create rollback).
export const __testOnly_maskMounts = {
  MASK_MANIFEST_NAME,
  createMaskMount,
  writeMaskManifest,
  reclaimMaskMounts,
  reclaimMaskEntries,
};

export interface DirectSandboxSpawn {
  /** Replace the CLI binary with this (the bwrap isolation launcher). */
  bin: string;
  /** Isolation launcher + bwrap args + '--' + original (bin, ...args). */
  args: string[];
  /** Private NUL-separated bwrap options file used by compact tmux launches. */
  argsFile?: string;
  /** Env overrides to merge into childEnv (HOME, PATH, BOTMUX_SEND_RELAY, proxies). */
  env: Record<string, string>;
  /** Outbox dir the daemon watcher must service. */
  outbox: string;
  /** Remove the per-session sandbox tree (plain rm — no mounts exist). */
  cleanup: () => void;
}

/**
 * Build the bwrap DIRECT-mode spawn for a CLI session, or return null when the
 * runtime deps are unavailable / setup fails (fail-safe: the worker treats
 * null as a hard error and never silently runs unsandboxed).
 *
 * Layout under <dataDir>/sandboxes/<sessionId>/: outbox, shimbin, empties.
 * No overlays, no upper/work dirs — writes inside readWrite zones hit the
 * real filesystem directly.
 */
/**
 * TAR_OPTIONS for the bwrap child. `--unshare-user` maps only the worker's own
 * uid, so for a daemon running as root GNU tar (root → --same-owner by
 * default) fails every extraction of an archive owned by anyone else
 * ("Cannot change ownership to uid 1001: Invalid argument"). CLIs that fetch
 * their helpers as tarballs hit it on every start: Pi re-downloads fd/rg each
 * launch and swallows the first input while doing so. `--no-same-owner` is
 * already tar's default for non-root, so only root gets it; the child's own
 * TAR_OPTIONS (bot env or worker env) is kept and extended, and one that
 * already picks an owner mode is left alone. undefined = set nothing.
 */
export function sandboxTarOptions(inherited: string | undefined, uid: number | undefined): string | undefined {
  if (uid !== 0) return undefined;
  const current = inherited?.trim() ?? '';
  if (/(^|\s)--(no-)?same-owner(\s|$)/.test(current)) return undefined;
  return current ? `${current} --no-same-owner` : '--no-same-owner';
}

/** bwrap 没有 --clearenv，子进程会继承 worker/tmux 环境；显式 --setenv 固定物理数据根或 --unsetenv 清除继承值。 */
export function bwrapLarkCliDataDirArgs(dataDir: string | null | undefined): string[] {
  return dataDir?.startsWith('/')
    ? ['--setenv', 'LARKSUITE_CLI_DATA_DIR', dataDir]
    : ['--unsetenv', 'LARKSUITE_CLI_DATA_DIR'];
}

const warnedUsernsFallbackPaths = new Set<string>();
const warnedRoBindFdFallbackPaths = new Set<string>();

export function prepareDirectSandbox(opts: {
  /** Broker credentials live on the host: PID namespace degradation is forbidden. */
  bytedcliBroker?: boolean;
  networkPolicy?: SandboxNetworkPolicy;
  sessionId: string;
  dataDir: string;
  /** Compile-ready policy (canonical + existence-filtered by the worker). */
  policy: FsPolicy;
  /** Exact read-only directory identity to reopen in the final shell and mount
   * with `--ro-bind-fd` instead of resolving its source path again. */
  pinnedReadOnlyDirectory?: SandboxPinnedReadonlyDirectory;
  /** Child chdir (the canonical project working dir). */
  chdir: string;
  /** Canonical $HOME to set for the child. */
  home: string;
  cliBin: string;
  cliArgs: string[];
  /** Named second-stage entries; link topology only, no additional grants. */
  extraExecEntries?: readonly string[];
  /** Host-backed, per-session scratch directory already admitted by policy. */
  tempDir?: string;
  /** Final per-bot PATH; the session identity wrapper must precede real tools. */
  effectivePath?: string;
  identityBin?: string;
  /** Absolute Botmux command paths already persisted in CLI MCP configs.
   * Bind the worker-generated relay shim at those exact paths so a stale or
   * tampered host wrapper cannot replace the trusted gateway entry. */
  trustedBotmuxCommandPaths?: readonly string[];
  /** Worker-owned Unix socket for the credential-bearing MCP Gateway. */
  mcpGatewaySocketPath?: string;
  /** Worker-owned protected HTTP egress guard socket beside the MCP socket. */
  protectedEgressSocketPath?: string;
  /** Optional loopback bridge for a process control-plane origin that overlaps
   *  a protected target. It is started by the network-namespace runner. */
  protectedHttpBridge?: ProtectedHttpEgressLoopbackPlan;
  /** Exact localhost services re-exposed inside an isolated network namespace.
   *  Each declaration is route- and header-scoped at the trusted Unix guard. */
  localServiceBridges?: ProtectedLocalServiceLoopbackPlan[];
  /** 需要固定时传入密钥库的规范物理父目录（bwrap --setenv）；普通缺省环境或异名叶子降级时传 null（--unsetenv 清除继承值）。 */
  larkCliDataDir?: string | null;
  /** Keep the large bwrap option list out of tmux's command parser. */
  useBwrapArgsFile?: boolean;
  /** mcode OAuth keys include the lexical data-directory path. Preserve that
   * exact alias to its already-granted canonical directory on symlinked homes.
   * Only the minimax worker supplies this; absent leaves the mount plan intact. */
  minimaxDataDir?: string;
  /** wrapperCli inside the sandbox: `<cli name>` alias placed in the private
   *  shim dir (first on PATH) pointing at the real, already-allowed CLI. */
  cliNameLink?: { name: string; target: string };
  /** The child's own TAR_OPTIONS (bot env merged over the worker env), the
   *  base sandboxTarOptions extends. Absent → the worker process env. */
  childTarOptions?: string;
}): DirectSandboxSpawn | null {
  if (process.platform !== 'linux') return null;
  if (opts.bytedcliBroker) {
    for (const path of opts.policy.protectedDenyPaths ?? []) {
      try {
        if (lstatSync(path).isSymbolicLink()) throw new Error('ByteCloud broker refuses a symlink at a protected credential root');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
  }
  // The outer network runner owns model/local-service bridges and connects to
  // the host guard before entering bwrap. With host MCP disabled, task processes
  // need no guard socket mount. If one is mounted, it must still match.
  if (opts.protectedHttpBridge && (!opts.networkPolicy
    || (opts.protectedEgressSocketPath
      && resolve(opts.protectedHttpBridge.socketPath) !== resolve(opts.protectedEgressSocketPath)))) {
    throw new Error('protected HTTP loopback bridge requires the matching guarded network sandbox');
  }
  if (opts.localServiceBridges?.length && !opts.networkPolicy) {
    throw new Error('protected local service bridge requires a guarded network sandbox');
  }
  const proxyError = networkProxyError(opts.networkPolicy, process.env);
  if (proxyError) throw new Error(proxyError);
  if (!ensureSandboxDeps()) return null;
  const bwrap = bwrapExecutable();
  if (!bwrap) return null;
  // Validate all dependencies before creating files.
  if (opts.networkPolicy) sandboxNetworkLaunch(opts.networkPolicy, '/bin/true', []);

  // Validate marker support before creating any session files or deny masks.
  const usernsSealMode = opts.networkPolicy || bwrapSupportsDisableUserns(bwrap) ? 'native' : 'seccomp';
  const blockUserns = usernsSealMode === 'seccomp';
  if (blockUserns && !warnedUsernsFallbackPaths.has(bwrap)) {
    warnedUsernsFallbackPaths.add(bwrap);
    console.error(`[sandbox] ${JSON.stringify(bwrap)} lacks --disable-userns; seccomp blocks CLONE_NEWUSER`);
  }
  // --ro-bind-fd needs bwrap >= 0.10 (or the Debian 12 security backport). On
  // older distro builds the fd-pinned launcher would make every traex/coco
  // sandbox launch fail with "Unknown option". Degrade to the ordinary path
  // bind for that one rule; the worker-side lstat/realpath/stat identity check
  // still rejects symlink/non-directory replacements.
  const pinRequested = !!opts.pinnedReadOnlyDirectory;
  const roBindFdSupported = bwrapSupportsRoBindFd(bwrap);
  const useFdPinned = pinRequested && roBindFdSupported;
  if (pinRequested && !roBindFdSupported && !warnedRoBindFdFallbackPaths.has(bwrap)) {
    warnedRoBindFdFallbackPaths.add(bwrap);
    console.error(`[sandbox] ${JSON.stringify(bwrap)} lacks --ro-bind-fd (bwrap < 0.10 or un-backported); TRAE plugin cache falls back to an ordinary read-only bind without the fd-pinned TOCTOU closure`);
  }
  const pinnedLauncher = useFdPinned
    ? resolveEntrySpawn('sandbox-mount-launcher', dirname(distCliJs()))
    : undefined;
  const launch = linuxIsolationLaunch(bwrap, [], {
    blockUserns,
    ...(pinnedLauncher ? { pinnedLauncher } : {}),
    ...(useFdPinned ? {
      pinnedDirectory: {
        source: opts.pinnedReadOnlyDirectory!.path,
        device: opts.pinnedReadOnlyDirectory!.device,
        inode: opts.pinnedReadOnlyDirectory!.inode,
        fd: 6 as const,
      },
    } : {}),
  });
  // --seccomp and --add-seccomp-fd are mutually exclusive. Stack both trusted
  // filters using the repeatable form for this opt-in path.
  if (opts.networkPolicy) launch.args = launch.args.map(arg => arg === '--seccomp' ? '--add-seccomp-fd' : arg);

  let minimaxAlias: { path: string; target: string } | undefined;
  if (opts.minimaxDataDir) {
    const path = resolve(opts.minimaxDataDir);
    const target = realpathSync(path);
    if (path !== target) {
      const applicable = opts.policy.rules.filter(r => target === r.path || target.startsWith(`${r.path}/`))
        .sort((a, b) => a.path.length - b.path.length);
      if (!statSync(target).isDirectory() || applicable.at(-1)?.access !== 'readWrite'
        || !opts.policy.rules.some(r => r.path === target && r.access === 'readWrite')
        || opts.policy.rules.some(r => r.path === path || r.path.startsWith(`${path}/`))) {
        throw new Error('mcode sandbox data alias requires its exact canonical writable grant');
      }
      minimaxAlias = { path, target };
    }
  }
  const dataDir = canonical(opts.dataDir);
  const sessionRoot = join(dataDir, 'sandboxes', opts.sessionId);
  const outbox = join(sessionRoot, 'outbox');
  const shimBin = join(sessionRoot, 'shimbin');
  const empties = join(sessionRoot, 'empties');
  // A single, always-empty directory ro-bound over DIRECTORY-shaped deny rules
  // (real content hidden + read-only mount). Kept empty for the session's life.
  const emptyDir = join(sessionRoot, 'empty');
  for (const d of [outbox, shimBin, empties, emptyDir]) mkdirSync(d, { recursive: true });

  // `botmux` shim → THIS build's cli.js so in-sandbox `botmux send` hits relay
  // mode (and never needs bots.json, which the policy doesn't expose).
  const shim = join(shimBin, 'botmux');
  writeFileSync(shim, botmuxShimExecLine());
  chmodSync(shim, 0o755);
  // A wrapperCli running inside the sandbox may exec the CLI by name: alias
  // that name to the (already allowed) real CLI binary in this private dir.
  writeCliNameLink(shimBin, opts.cliNameLink);

  // usrmerge symlinks to replicate; deny rules that are FILES on the host need
  // a file-shaped mask, everything else (existing dir OR a not-yet-existing
  // path) is masked as a directory. We do NOT skip absent denies: leaving a
  // denied path unmasked inside a read-write parent let the sandbox mkdir+write
  // it onto the host and read anything created there mid-session (a TOCTOU).
  const symlinks: { path: string; target: string }[] = [];
  for (const p of USRMERGE_CANDIDATES) {
    try {
      if (lstatSync(p).isSymbolicLink()) symlinks.push({ path: p, target: readlinkSync(p) });
    } catch { /* absent on this distro */ }
  }
  // Baseline dirs (/opt, …) that are symlinks on this host: bwrap cannot bind a
  // symlink as such into the fresh root, so rebuild the link the usrmerge way
  // and bind its real target — except a system dir whose target is not a
  // same-named copy of it (`/opt -> /data00`, a whole disk), which keeps only
  // the link (see relocateSymlinkedBaselineRules).
  const relocated = relocateSymlinkedBaselineRules(opts.policy.rules, {
    isSymlink: (path) => { try { return lstatSync(path).isSymbolicLink(); } catch { return false; } },
    realpath: (path) => { try { return realpathSync(path); } catch { return undefined; } },
  });
  for (const link of relocated.withheld ?? []) {
    console.error(`[sandbox] ${link.path} is a symlink to ${link.target}, which is not a ${link.path} directory: `
      + `recreated the link only, ${link.target} is not granted by default — add the subpaths the session needs to sandboxPaths`);
  }
  const usrmergePaths = new Set(symlinks.map(link => link.path));
  for (const link of relocated.symlinks) if (!usrmergePaths.has(link.path)) symlinks.push(link);
  for (const link of executableLinks([...(opts.extraExecEntries ?? []), ...(opts.trustedBotmuxCommandPaths ?? [])])) {
    if (!symlinks.some(existing => existing.path === link.path)) symlinks.push(link);
  }
  const directoryAliases = symlinks.filter(link => {
    try { return statSync(link.path).isDirectory(); } catch { return false; }
  });
  // Lexical host-tool roots can be shallower than their canonical aliases.
  // Bind only canonical destinations, then merge/sort again so a later parent
  // bind cannot re-expose an earlier deny through the alternate spelling.
  const resolvedRules = canonicalizeUserAllowRules(
    relocated.rules,
    (path) => { try { return realpathSync(path); } catch { return undefined; } },
  );
  const policy: FsPolicy = { ...opts.policy, rules: mergeFsRules(resolvedRules.map(rule => ({
    ...rule, path: executableDirectoryPath(rule.path, directoryAliases),
  }))) };
  if (opts.pinnedReadOnlyDirectory && !policy.rules.some(rule =>
    rule.path === opts.pinnedReadOnlyDirectory!.path && rule.access === 'readOnly')) {
    rollbackSandboxSetup(sessionRoot, []);
    throw new Error('[file-sandbox] pinned read-only directory lost its exact canonical policy rule');
  }
  if (opts.bytedcliBroker) {
    policy.rules = policy.rules.filter(rule => {
      if (rule.access !== 'readOnly' || !opts.policy.protectedReadOnlyPaths?.includes(rule.path)) return true;
      try {
        if (!lstatSync(rule.path).isSymbolicLink()) return true;
        const parent = policy.rules.filter(other => other.path !== rule.path
          && (rule.path.startsWith(other.path + '/') || other.path === '/'))
          .sort((a, b) => b.path.length - a.path.length)[0];
        if (parent?.access !== 'readOnly') throw new Error('ByteCloud executable alias has no read-only parent');
        return false;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        return true;
      }
    });
  }
  const filePaths = new Set<string>();
  for (const r of policy.rules) {
    if (r.access !== 'deny') continue;
    try {
      const entry = lstatSync(r.path);
      // Never follow a denied leaf symlink to classify/mask its target. A
      // symlink or other special leaf is file-shaped for the lexical mask.
      if (!entry.isDirectory()) filePaths.add(r.path);
    } catch { /* absent → dir-shaped mask */ }
  }

  const compileOptions = {
    disableUserns: usernsSealMode === 'native',
    symlinks,
    emptyDir,
    emptiesDir: empties,
    filePaths,
    chdir: opts.chdir,
    ...(useFdPinned ? {
      pinnedReadOnlyDirectory: { path: opts.pinnedReadOnlyDirectory!.path, fd: 6 },
    } : {}),
    skipPidNamespace: coreOnlyPidNamespaceDegrade({
      credentialBearingHostChannel: opts.bytedcliBroker === true || !!opts.mcpGatewaySocketPath || !!opts.localServiceBridges?.length,
    }),
  };
  let compiled = compileToBwrap(policy, compileOptions);
  let namespaceMasks = new Set<string>();
  if (opts.bytedcliBroker) {
    try {
      const projection = strictMissingMaskProjections(policy, compiled.maskMounts);
      namespaceMasks = projection.namespaceMasks;
      if (projection.directories.size) compiled = compileToBwrap(projection.policy, {
        ...compileOptions, directoryProjections: projection.directories,
      });
    } catch (error) {
      rollbackSandboxSetup(sessionRoot, []);
      throw error;
    }
  }
  if (minimaxAlias) {
    // After tmpfs setup and before any host binds. Parent directories are
    // empty namespace scaffolding; the alias grants no additional host path.
    const index = compiled.args.indexOf('/dev/shm') + 1;
    if (!index) throw new Error('mcode sandbox data alias requires the initial tmpfs mount plan');
    compiled.args.splice(index, 0,
      '--dir', dirname(minimaxAlias.path), '--symlink', minimaxAlias.target, minimaxAlias.path);
  }
  // The shared empty dir + every empty placeholder file are the ro-bind SOURCES
  // for deny masks: real content hidden + read-only. mode 000 additionally makes
  // the mask unlistable for a NON-root uid (a real deny, not a listable "empty");
  // a root uid bypasses DAC (CAP_DAC_OVERRIDE) and can traverse it, but the source
  // is an EMPTY dir/file so no real content is exposed either way — emptiness, not
  // the permission bits, is the load-bearing guarantee.
  try { chmodSync(emptyDir, 0o000); } catch { /* */ }
  for (const f of compiled.emptyFiles) {
    try { writeFileSync(f.path, '', { mode: 0o000 }); } catch { /* */ }
  }
  // bwrap cannot bind onto a MISSING target, and a missing target under a
  // read-write parent would make bwrap materialise it on the host anyway (true
  // for BOTH the ro-bind and the tmpfs mask branches). So pre-create every mask
  // mountpoint that doesn't already exist — recording EACH host level we create
  // (leaf + any missing ancestors, with dev+ino identity) in a persisted
  // manifest so any teardown path (incl. after a daemon restart, when only
  // sessionRoot is known) can rmdir/unlink-if-empty exactly those, never a user
  // path. Pre-creating a DIRECTORY for a not-yet-existing deny also blocks the
  // host from later creating a same-named FILE there — fail-closed, an accepted
  // compat cost of never leaking a denied path.
  // Strict missing credential masks instead live under a private directory
  // projection: bwrap creates those targets only in the namespace, so they are
  // excluded from host creation and the host cleanup manifest.
  //
  // FAIL CLOSED: if creating a mountpoint OR persisting the manifest fails, roll
  // back everything and abort the spawn — starting the session anyway would
  // either break the mask (bwrap bind fails) or leak host mountpoints with no
  // record to reclaim them.
  const createdMasks: MaskMountEntry[] = [];
  // Bun's /$bunfs is a process-private virtual FS with no host target. A deny
  // mask there cannot be pre-created on the host: createMaskMount would mkdir
  // /$bunfs at the host root (EACCES for an unprivileged daemon, a stray
  // host-root mountpoint for root), and under a read-write '/' ancestor bwrap
  // would materialise the missing target on the host too. Refuse the spawn
  // fail-closed before touching the host; buildFsPolicy already rejects such
  // paths from user config, this guards hand-built/persisted policies.
  if (compiled.maskMounts.some(m => isBunVirtualFsPath(m.path))) {
    rollbackSandboxSetup(sessionRoot, []);
    console.error('[sandbox] refusing to materialise a Bun virtual-FS deny mask on the host (/$bunfs) — aborting spawn (fail closed)');
    return null;
  }
  try {
    for (const m of compiled.maskMounts) {
      if (namespaceMasks.has(m.path)) continue;
      // createMaskMount pushes each level into createdMasks IMMEDIATELY, so a
      // mid-chain throw still leaves the partial ancestors visible for rollback.
      createMaskMount(m.path, m.kind, createdMasks);
    }
  } catch (err) {
    rollbackSandboxSetup(sessionRoot, createdMasks);
    console.error(`[sandbox] failed to pre-create deny mask mountpoint (${(err as Error)?.message ?? err}) — aborting spawn (fail closed)`);
    return null;
  }
  if (!writeMaskManifest(sessionRoot, createdMasks)) {
    rollbackSandboxSetup(sessionRoot, createdMasks);
    console.error('[sandbox] failed to persist deny-mask cleanup manifest — aborting spawn (fail closed)');
    return null;
  }

  const args = [...compiled.args];
  // Recreate only this session's short link in the private namespace. Link to
  // the already-mounted policy view so descendant deny masks still apply.
  if (opts.tempDir && resolve(opts.tempDir) !== canonical(opts.tempDir)) {
    const target = resolve(opts.tempDir);
    const source = canonical(opts.tempDir);
    if (!opts.policy.rules.some(rule => rule.access === 'readWrite' && rule.path === source)) {
      rollbackSandboxSetup(sessionRoot, createdMasks);
      throw new Error('session temp alias requires an exact writable scratch grant');
    }
    args.push('--dir', dirname(target), '--symlink', source, target);
  }
  if (opts.networkPolicy) {
    args.push('--add-seccomp-fd', '5');
    const resolver = join(sessionRoot, 'resolv.conf');
    writeFileSync(resolver, (opts.networkPolicy.dnsServers ?? []).map(ip => `nameserver ${ip}`).join('\n') + '\n', { mode: 0o600 });
    // systemd-resolved links /etc/resolv.conf into /run, which the sandbox
    // masks with a fresh tmpfs. Recreate only the resolved parent and bind our
    // explicit DNS file there, without exposing the host resolver directory.
    const resolverTarget = shadowedResolverPath() ?? canonical('/etc/resolv.conf');
    args.push('--dir', dirname(resolverTarget), '--ro-bind', resolver, resolverTarget);
  } else {
    // Same /run masking without a policy: re-expose the host's own resolver
    // file (read-only) unless the operator denied it, under EITHER the input
    // policy or the relocated rules actually compiled into mounts.
    args.push(...hostResolverBindArgs({ denied: resolverPathDenied(opts.policy.rules, policy.rules) }));
  }
  // Shim bin at a fixed path under the fresh /run tmpfs — appended after the
  // rule mounts (later mount wins over the tmpfs). PATH points here first.
  args.push('--ro-bind', shimBin, '/run/sbxbin');
  // Overlay the shim onto every configured absolute `botmux` command path so an
  // in-sandbox call by absolute path also reaches relay mode.
  //
  // ⚠️ EXCEPT when that path IS this executable. install.sh moves the compiled
  // binary to `~/.botmux/bin/botmux` (install.sh:106) and the daemon runs from
  // there, while `trustedBotmuxCommandPaths` defaults to exactly that path
  // (gateway-installer.ts — `BOTMUX_BIN_PATH` has no writer anywhere, so the
  // default is what production uses). Binding the shim over it makes the shim's
  // own `exec "<process.execPath>"` resolve back to the shim: MEASURED with bwrap,
  // the real binary never runs and the process ends in SILENT exit 0 (the kernel
  // caps shebang recursion and gives up), i.e. an in-sandbox `botmux send` looks
  // like it worked and sent nothing — the exact failure class this whole change
  // exists to remove.
  //
  // Skipping the overlay is safe: in source/npm mode `execPaths` contains
  // `dirname(canonical(process.execPath))`; in standalone mode the policy's
  // installRoot is the exact canonical executable file. Either way the real
  // binary is already reachable inside the sandbox, and an absolute-path call
  // lands on it directly. The PATH-shaped `botmux` still goes through
  // `/run/sbxbin`, and relay mode is driven by env (BOTMUX_SANDBOX_OUTBOX etc.), not by which file answers
  // the call. The npm layout — where the launcher and the platform binary are
  // different files — still gets the overlay.
  let selfExec: string | undefined;
  try { selfExec = realpathSync(process.execPath); } catch { selfExec = undefined; }
  const boundTargets = new Set<string>();
  for (const rawTarget of [...new Set(opts.trustedBotmuxCommandPaths ?? [])]) {
    if (typeof rawTarget !== 'string' || !isAbsolute(rawTarget)) continue;
    const target = resolve(rawTarget);
    let resolvedTarget: string;
    try {
      resolvedTarget = realpathSync(target);
      if (!statSync(resolvedTarget).isFile()) continue;
    } catch { continue; /* missing/stale config target — PATH shim remains available */ }
    // Compare resolved paths: either side may be reached through a symlink.
    if (selfExec !== undefined && resolvedTarget === selfExec) continue;
    // A bind onto a symlink follows its target, so the canonical overlay above
    // does NOT pin the lexical entry. If any link in that entry has a writable
    // parent, the confined process can replace it and the next launch executes
    // an untrusted file instead of this shim. `none` is writable here too:
    // executableLinks materializes such links in the fresh tmpfs namespace.
    // Keep this OUTSIDE the realpath catch: a failed guard/rollback must never
    // be mistaken for a stale target and fall through to an untrusted launch.
    const replaceableLink = executableLinks([target]).find(link => {
      const access = accessForPath(opts.policy.rules, dirname(link.path)).access;
      return access !== 'readOnly' && access !== 'deny';
    });
    if (replaceableLink) {
      rollbackSandboxSetup(sessionRoot, createdMasks);
      console.error(`[sandbox] trusted Botmux command ${target} contains replaceable symlink ${replaceableLink.path}; `
        + 'use a non-symlink absolute path or keep every link parent read-only — aborting spawn');
      return null;
    }
    if (boundTargets.has(resolvedTarget)) continue;
    boundTargets.add(resolvedTarget);
    args.push('--ro-bind', shim, resolvedTarget);
  }

  let sandboxMcpGatewaySocketPath: string | undefined;
  let sandboxProtectedEgressSocketPath: string | undefined;
  if (opts.mcpGatewaySocketPath || opts.protectedEgressSocketPath) {
    try {
      if (!opts.mcpGatewaySocketPath) {
        rollbackSandboxSetup(sessionRoot, createdMasks);
        return null;
      }
      const mcpSocketPath = resolve(opts.mcpGatewaySocketPath);
      if (!lstatSync(mcpSocketPath).isSocket()) {
        rollbackSandboxSetup(sessionRoot, createdMasks);
        return null;
      }
      const hostDir = realpathSync(dirname(mcpSocketPath));
      const sandboxDir = '/run/botmux-mcp';
      args.push('--dir', sandboxDir, '--ro-bind', hostDir, sandboxDir);
      // Keep the rotating MCP socket directory live, but never expose the
      // egress bridge's authentication to task processes. Mask BOTH aliases:
      // another file-policy ancestor grant may also admit the canonical path.
      // The outer network runner reads the real directory outside bwrap.
      const egressAuthDir = dirname(protectedHttpEgressAuthTokenPath(join(hostDir, 'e.sock')));
      ensurePrivateGatewayDir(egressAuthDir);
      args.push('--tmpfs', join(sandboxDir, basename(egressAuthDir)),
        '--dir', hostDir, '--tmpfs', egressAuthDir);
      sandboxMcpGatewaySocketPath = join(sandboxDir, basename(mcpSocketPath));
      if (opts.protectedEgressSocketPath) {
        const egressSocketPath = resolve(opts.protectedEgressSocketPath);
        if (!lstatSync(egressSocketPath).isSocket()
          || realpathSync(dirname(egressSocketPath)) !== hostDir) {
          rollbackSandboxSetup(sessionRoot, createdMasks);
          return null;
        }
        sandboxProtectedEgressSocketPath = join(sandboxDir, basename(egressSocketPath));
      }
    } catch {
      // Spawn-setup failure AFTER mask mountpoints were pre-created: reclaim the
      // empty ones (from the in-memory list) and drop the tree so nothing leaks.
      rollbackSandboxSetup(sessionRoot, createdMasks);
      return null;
    }
  }

  for (const root of existingBytedcliAuditSandboxRoots(opts.dataDir, opts.sessionId)) args.push('--bind', root, root);

  // Authoritative child env via bwrap --setenv (works on pty AND tmux — the
  // tmux backend only forwards a fixed whitelist).
  //
  // PATH: the fresh tmpfs root binds executable dirs at their CANONICAL host
  // paths (the policy's readOnly exec rules are realpath'd by the worker). The
  // host's own $PATH is LEXICAL and can point at symlink-form dirs (e.g.
  // ~/.local/bin → a shared-drive/fnm/nvm path) that don't exist in the fresh
  // root — so the trusted `botmux` shim's bare `node` would fail `not found`
  // and the MCP gateway would exit (Connection closed). Prepend the canonical
  // dirs of node + the CLI bin (deduped) so bare-name resolution always hits a
  // bound path. Keep the session identity entry ahead of those dirs and resolve
  // the effective per-bot PATH in the same namespace as the mounted paths.
  const canonicalExecDirs: string[] = [];
  const pushExecDir = (p: string | undefined) => {
    if (!p) return;
    try {
      const dir = dirname(realpathSync(p));
      if (isAbsolute(dir) && !canonicalExecDirs.includes(dir)) canonicalExecDirs.push(dir);
    } catch { /* unresolvable — skip */ }
  };
  pushExecDir(process.execPath); // node
  pushExecDir(opts.cliBin);      // the CLI binary
  const env: Record<string, string> = {
    HOME: opts.home,
    // The worker mounts canonical paths. A symlinked host HOME/data root is
    // not recreated in bwrap's fresh root, so inherited lexical paths cannot
    // locate the owning session store or its per-bot schedule directory.
    SESSION_DATA_DIR: dataDir,
    BOTMUX_SEND_RELAY: outbox,
    PATH: [...new Set([
      '/run/sbxbin', opts.identityBin ? canonical(opts.identityBin) : '',
      ...canonicalExecDirs,
      ...(opts.effectivePath ?? process.env.PATH ?? '').split(':').filter(Boolean).map(canonical),
    ].filter(Boolean))].join(':'),
    ...(opts.tempDir ? {
      TMPDIR: opts.tempDir,
      TMP: opts.tempDir,
      TEMP: opts.tempDir,
    } : {}),
  };
  if (process.env.BOTMUX_DAEMON_IPC_PORT) {
    env.BOTMUX_DAEMON_IPC_PORT = process.env.BOTMUX_DAEMON_IPC_PORT;
  }
  const tarOptions = sandboxTarOptions('childTarOptions' in opts ? opts.childTarOptions : process.env.TAR_OPTIONS, process.getuid?.());
  if (tarOptions !== undefined) env.TAR_OPTIONS = tarOptions;
  if (sandboxMcpGatewaySocketPath) {
    env[MCP_GATEWAY_SOCKET_ENV] = sandboxMcpGatewaySocketPath;
    env[MCP_GATEWAY_REQUIRED_ENV] = '1';
  }
  if (sandboxProtectedEgressSocketPath) {
    env[PROTECTED_HTTP_EGRESS_SOCKET_ENV] = sandboxProtectedEgressSocketPath;
    env[PROTECTED_HTTP_EGRESS_PROTOCOL_ENV] = PROTECTED_HTTP_SHARED_READ_PROTOCOL;
  }
  for (const k of PROXY_ENV_KEYS) {
    const v = process.env[k];
    if (typeof v === 'string' && v) env[k] = v;
  }
  // Authority-symmetric with the proxy keys: a CA bundle the operator set (or
  // the worker resolved) must survive into the bwrap child, or TLS breaks for
  // the same reason this feature exists on darwin.
  for (const k of CA_BUNDLE_ENV_KEYS) {
    const v = process.env[k];
    if (typeof v === 'string' && v) env[k] = v;
  }
  args.push('--unsetenv', 'BOTS_CONFIG');
  args.push('--unsetenv', 'BOTMUX_HOST_RELAY_AUTHORIZED');
  args.push(...bwrapLarkCliDataDirArgs(opts.larkCliDataDir));
  for (const [k, v] of Object.entries(env)) args.push('--setenv', k, v);
  // Canonicalize the CLI binary before execvp: on a symlinked-$HOME host
  // (e.g. /home/u → /data00/home/u shared-drive mount) the worker hands us the
  // lexical path (~/.local/bin/claude → /home/u/.local/bin/claude), but the
  // sandbox only binds CANONICAL exec dirs (/data00/...). The lexical /home/u
  // prefix does not exist in the fresh bwrap root, so bwrap's execvp fails with
  // "No such file or directory" and the CLI never starts (pane dies instantly).
  // realpath makes the exec target land on a bound path. Best-effort: an
  // unresolvable path falls back to the lexical form (bwrap will fail-closed).
  let execBin = opts.cliBin;
  try { execBin = realpathSync(opts.cliBin); } catch { /* keep lexical; spawn fails closed */ }
  const command = [execBin, ...opts.cliArgs];
  let compactLaunch: ReturnType<typeof linuxIsolationLaunchViaArgsFile> | null = null;
  try {
    compactLaunch = opts.useBwrapArgsFile && !opts.networkPolicy
      ? linuxIsolationLaunchViaArgsFile(bwrap, args, command, sessionRoot, {
          blockUserns,
          ...(pinnedLauncher ? { pinnedLauncher } : {}),
          ...(useFdPinned ? {
            pinnedDirectory: {
              source: opts.pinnedReadOnlyDirectory!.path,
              device: opts.pinnedReadOnlyDirectory!.device,
              inode: opts.pinnedReadOnlyDirectory!.inode,
              fd: 6 as const,
            },
          } : {}),
        })
      : null;
  } catch (error) {
    rollbackSandboxSetup(sessionRoot, createdMasks);
    throw error;
  }
  // Carry the CLI boundary explicitly: the network runner receives shell +
  // bwrap arguments, whose -c and -- have different meanings from Codex's.
  const protectedHttpBridgeArgsOffset = launch.args.length + args.length + 2;
  if (!compactLaunch) args.push('--', ...command);

  let networkLaunch: ReturnType<typeof sandboxNetworkLaunch> | undefined;
  try {
    networkLaunch = opts.networkPolicy
      ? sandboxNetworkLaunch(
        opts.networkPolicy,
        launch.bin,
        [...launch.args, ...args],
        opts.protectedHttpBridge,
        opts.localServiceBridges,
        opts.protectedHttpBridge ? protectedHttpBridgeArgsOffset : undefined,
      )
      : undefined;
  } catch (error) {
    rollbackSandboxSetup(sessionRoot, createdMasks);
    throw error;
  }
  return {
    bin: networkLaunch?.bin ?? compactLaunch?.bin ?? launch.bin,
    args: networkLaunch?.args ?? compactLaunch?.args ?? [...launch.args, ...args],
    ...(compactLaunch ? { argsFile: compactLaunch.argsFile } : {}),
    env,
    outbox,
    cleanup: () => {
      compactLaunch?.cleanup();
      // Reclaim empty deny-mask mountpoints we created on the host BEFORE
      // dropping the manifest with the rest of the tree.
      reclaimMaskMounts(sessionRoot);
      removeSandboxTree(sessionRoot);
    },
  };
}

/**
 * Re-attach the daemon/worker side to an ALREADY-spawned sandbox session (a
 * live sandboxed CLI surviving in a tmux pane across a daemon restart or a topic
 * transfer). Only the outbox path is needed back so the watcher keeps servicing
 * the live CLI's `botmux send`, plus a cleanup that removes the tree at
 * close/exit. Returns null when the pane's outbox is no longer on disk (legacy
 * Seatbelt pane, never sandboxed, or the tree was lost): it is never recreated
 * because a live legacy pane has no BOTMUX_SEND_RELAY in its environment, while
 * a live bwrap pane holds the old directory by inode. Mirrors the shared
 * `<data>/sandboxes/<sid>/outbox` layout on Linux and macOS.
 */
export function attachSandboxOutbox(opts: { sessionId: string; dataDir: string }): { outbox: string; cleanup: () => void } | null {
  const sessionRoot = join(canonical(opts.dataDir), 'sandboxes', opts.sessionId);
  const outbox = reattachableRelayOutbox(sessionRoot);
  if (!outbox) return null;
  return {
    outbox,
    cleanup: () => {
      // Reclaim empty deny-mask mountpoints we created on the host BEFORE
      // dropping the manifest with the rest of the tree.
      reclaimMaskMounts(sessionRoot);
      removeSandboxTree(sessionRoot);
    },
  };
}

/** Scan the process table for sandbox session-ids referenced by any running
 *  process's argv (a live bwrap's bind paths contain `sandboxes/<sid>`). Hard
 *  guard so the sweep never deletes an outbox out from under a live CLI whose
 *  session record was lost — the outbox is bind-mounted INTO the live sandbox,
 *  so removing the host-side source would break its relay. */
function liveSandboxSids(): Set<string> {
  const live = new Set<string>();
  let pids: string[];
  try { pids = readdirSync('/proc'); } catch { return live; }
  const re = /sandboxes\/([^/\0]+)/g;
  for (const pid of pids) {
    if (!/^\d+$/.test(pid)) continue;
    let cmd: string;
    try { cmd = readFileSync(`/proc/${pid}/cmdline`, 'utf8'); } catch { continue; } // gone/perms
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(cmd))) live.add(m[1]);
  }
  return live;
}

/**
 * Reclaim leaked per-session sandbox trees (outbox/shim/empties of sessions
 * that no longer exist) — plain directory residue in the direct model, no
 * mounts. Guards: never touch an ACTIVE session's tree (it may be suspended,
 * intending to resume — its outbox must survive) and never touch a tree
 * referenced by a live process (a reattached pane whose session record was
 * lost). Safe to call repeatedly: wired at daemon bootstrap AND on a periodic
 * timer.
 */
export function sweepOrphanSandboxes(dataDir: string, activeSessionIds: Set<string>): void {
  const root = join(canonical(dataDir), 'sandboxes');
  let sids: string[] = [];
  try { sids = readdirSync(root); } catch { return; } // no sandboxes dir yet
  // Grace so a worker mid-spawn (dirs created a few syscalls before the CLI
  // process appears in /proc) can't have its outbox swept.
  const GRACE_MS = 60_000;
  const now = Date.now();
  const live = liveSandboxSids();
  for (const sid of sids) {
    if (live.has(sid)) continue;              // a running process holds this tree
    if (activeSessionIds.has(sid)) continue;  // active (possibly suspended) session
    const sessionRoot = join(root, sid);
    // Scratch trees belong to sweepOrphanScratchSandboxes (Linux, unmounts
    // first) / sweepOrphanMacScratchSandboxes. Removing one here would recurse
    // through a still-mounted full-root COW view. Independently of the marker,
    // never touch a tree with a mount at or below it.
    if (isScratchSessionTree(sessionRoot)) continue;
    const mounts = mountsAtOrUnder(sessionRoot);
    if (mounts === null || mounts.length > 0) continue;
    let ageOk = false;
    try { ageOk = now - statSync(sessionRoot).mtimeMs > GRACE_MS; } catch { ageOk = false; }
    if (!ageOk) continue;
    // Reclaim empty deny-mask mountpoints recorded in this tree's manifest
    // BEFORE removing the tree (which holds the manifest). Only runs once we've
    // confirmed no live bwrap references the sid (liveSandboxSids above).
    reclaimMaskMounts(sessionRoot);
    removeSandboxTree(sessionRoot);
  }
}

// ─────────────────────── botmux send / dispatch relay ───────────────────────

// Relay request schema (written by cli.ts relaySend, validated here). The
// watcher NEVER executes sandbox-supplied argv — it rebuilds the command from
// these validated fields. This is the security boundary: a malicious agent can
// write any outbox file, so everything here is treated as untrusted.
//   { contentFile: <basename>, preparedContentFile?: <basename>, cardFile?: <basename>, ... }
export interface RelayRequest {
  command?: unknown;
  /** `command: 'session-tool'` only: the structured tool request. */
  tool?: unknown;
  contentFile?: unknown;
  preparedContentFile?: unknown;
  cardFile?: unknown;
  completionProposalFile?: unknown;
  images?: unknown;
  attachments?: unknown;
  videos?: unknown;
  videoCovers?: unknown;
  flags?: unknown;
  originTurnId?: unknown;
  originDispatchAttempt?: unknown;
  originCapability?: unknown;
}
// Presentation flags plus the plugin id required to authorize a callback card.
// Path-bearing flags
// (--content-file/--file(s)/--image(s)/--video(s)) and --session-id are NOT
// allowlisted: content/attachments come from validated outbox files, and
// session-id is forced by the worker. SEND routing flags
// (--chat-id/--into/--top-level) pass only for watchers started with
// `allowRouting` (file / scratch sandbox), only in bounded shapes, and the host
// re-exec still asks the daemon to decide the real destination before any
// provider effect (core/sandbox-send-route.ts). (`dispatch` has its own
// bounded allowlist below.)
const RELAY_FLAGS_NOVAL = new Set([
  '--mention-back',
  '--no-mention',
  '--no-auto-mention',
  '--no-quote',
  '--voice',
  '--slash',
  '--urgent',
  '--schedule-remove-self',
  '--follow-thread-at',
  '--no-follow-thread',
  '--to-session',
]);
const RELAY_FLAGS_VAL = new Set([
  '--mention',
  '--quote',
  '--reply-to',
  '--response-kind',
  '--expected-link',
  '--as',
  '--layout',
  '--plugin-card-action',
  '--footer-extra',
]);

/** Read-only session tools a sandbox may ask the host to run for it. The
 *  request reuses the remote-runner session-tool contract (one structured
 *  object, never argv); the host forces this session's id and, for `quoted`,
 *  refuses a message outside this session's chat. */
const RELAY_SESSION_TOOLS = new Set(['history', 'quoted']);

export interface ValidatedRelaySessionTool {
  request: Extract<RemoteRunnerSessionToolRequest, { tool: 'history' | 'quoted' }>;
  originCapability?: string;
}

/** PURE validation of a `command: 'session-tool'` outbox request. */
export function validateRelaySessionToolRequest(
  req: RelayRequest,
): { ok: true; value: ValidatedRelaySessionTool } | { ok: false; error: string } {
  if (req.command !== 'session-tool') return { ok: false, error: 'command must be session-tool' };
  const request = normalizeRemoteRunnerSessionToolRequest(req.tool);
  if (!request || !RELAY_SESSION_TOOLS.has(request.tool)) {
    return { ok: false, error: 'tool must be a well-formed history or quoted request' };
  }
  const originCapability = req.originCapability === undefined
    ? undefined
    : typeof req.originCapability === 'string' && /^[a-f0-9]{32,128}$/i.test(req.originCapability)
      ? req.originCapability
      : null;
  if (originCapability === null) return { ok: false, error: 'originCapability must be a bounded hex token' };
  return {
    ok: true,
    value: {
      request: request as ValidatedRelaySessionTool['request'],
      ...(originCapability !== undefined ? { originCapability } : {}),
    },
  };
}

/** Written into the outbox by a watcher that serves session tools. The
 *  sandbox CLI relays history / quoted only when it is present, so panes whose
 *  watcher does not serve them (credential-only relay, flag off) keep their
 *  existing direct path. Forging it only misroutes the forger's own call. */
export const RELAY_SESSION_TOOLS_MARKER = '.botmux-session-tools';

/** Quoted attachments travel back base64-encoded inside `<id>.res.json`. */
export const RELAY_SESSION_TOOL_ATTACHMENT_BYTES = 32 * 1024 * 1024;

export interface ValidatedRelay {
  command: 'send' | 'dispatch';
  contentName: string;
  preparedContentName?: string;
  cardName?: string;
  completionProposalName?: string;
  imageNames: string[];
  attachmentNames: string[];
  videoNames: string[];
  videoCoverNames: string[];
  flags: string[];
  originTurnId?: string;
  originDispatchAttempt?: number;
  originCapability?: string;
}

/**
 * PURE validation of an outbox relay request (schema + flag allowlist only — no
 * filesystem access, so it's deterministically testable):
 *  - contentFile/preparedContentFile/cardFile/images/attachments/videos/videoCovers
 *    must be plain basenames (no `/`, `\`, `..`).
 *  - only allowlisted presentation flags pass; any other flag → reject (this
 *    rejects raw `--content-file`/`--session-id`/path flags etc.).
 * The TOCTOU-safe filesystem read is handled separately by materializeOutboxFile,
 * NOT here — this function deliberately resolves no paths.
 */
export function validateRelayRequest(
  req: RelayRequest,
  opts: { allowRouting?: boolean } = {},
): { ok: true; value: ValidatedRelay } | { ok: false; error: string } {
  const safeName = (n: unknown): n is string =>
    typeof n === 'string' && !!n && !n.includes('/') && !n.includes('\\') && !n.includes('..');

  if (!safeName(req.contentFile)) return { ok: false, error: 'contentFile must be a plain outbox basename' };
  const preparedContentName = req.preparedContentFile === undefined
    ? undefined
    : safeName(req.preparedContentFile)
      ? req.preparedContentFile
      : null;
  if (preparedContentName === null) {
    return { ok: false, error: 'preparedContentFile must be a plain outbox basename' };
  }
  const cardName = req.cardFile === undefined
    ? undefined
    : safeName(req.cardFile)
      ? req.cardFile
      : null;
  if (cardName === null) return { ok: false, error: 'cardFile must be a plain outbox basename' };
  const completionProposalName = req.completionProposalFile === undefined
    ? undefined
    : safeName(req.completionProposalFile)
      ? req.completionProposalFile
      : null;
  if (completionProposalName === null) {
    return { ok: false, error: 'completionProposalFile must be a plain outbox basename' };
  }
  const imageNames: string[] = [];
  for (const image of Array.isArray(req.images) ? req.images : []) {
    if (!safeName(image)) return { ok: false, error: 'image must be a plain outbox basename' };
    imageNames.push(image);
  }
  const attachmentNames: string[] = [];
  for (const a of Array.isArray(req.attachments) ? req.attachments : []) {
    if (!safeName(a)) return { ok: false, error: 'attachment must be a plain outbox basename' };
    attachmentNames.push(a);
  }
  const videoNames: string[] = [];
  for (const a of Array.isArray(req.videos) ? req.videos : []) {
    if (!safeName(a)) return { ok: false, error: 'video must be a plain outbox basename' };
    videoNames.push(a);
  }
  const videoCoverNames: string[] = [];
  for (const a of Array.isArray(req.videoCovers) ? req.videoCovers : []) {
    if (!safeName(a)) return { ok: false, error: 'video cover must be a plain outbox basename' };
    videoCoverNames.push(a);
  }
  const command = req.command === undefined || req.command === 'send'
    ? 'send'
    : req.command === 'dispatch'
      ? 'dispatch'
      : null;
  if (command === null) return { ok: false, error: 'command must be send or dispatch' };
  if (command === 'dispatch' && (
    preparedContentName !== undefined
    || cardName !== undefined
    || completionProposalName !== undefined
    || imageNames.length > 0
    || attachmentNames.length > 0
    || videoNames.length > 0
    || videoCoverNames.length > 0
  )) {
    return { ok: false, error: 'dispatch relay does not accept cards or attachments' };
  }
  const flags: string[] = [];
  const rawFlags = Array.isArray(req.flags) ? req.flags : [];
  // `--into` appends to an existing topic. It is safe to relay because the
  // host re-exec's daemon delivery route re-resolves the root message's real
  // chat and refuses it unless it equals the validated target chat
  // (dispatch_chat_mismatch), then applies that chat's dispatch policy. At most
  // one root, so the request cannot mean different things on either side.
  const dispatchValueFlags = new Set(['--shared-thread', '--repo', '--title', '--bot-app', '--chat-id', '--into', '--delegate', '--no-delegate', '--kind', '--task-id', '--task-url', '--session-mode', '--result-delivery', '--start-in']);
  let dispatchIntoSeen = false;
  let dispatchDirectorySeen = false;
  const sendRoutingSeen = new Set<string>();
  for (let i = 0; i < rawFlags.length; i++) {
    const f = rawFlags[i];
    if (typeof f !== 'string') return { ok: false, error: 'flag must be a string' };
    if (command === 'dispatch') {
      if (f === '--steer') { flags.push(f); continue; }
      if (!dispatchValueFlags.has(f)) return { ok: false, error: `dispatch flag not allowed: ${f}` };
      const v = rawFlags[i + 1];
      if (typeof v !== 'string' || !v || v.startsWith('--') || v.length > 512) {
        return { ok: false, error: `dispatch flag ${f} needs a bounded string value` };
      }
      if (f === '--start-in' || f === '--repo') {
        if (dispatchDirectorySeen || !isAbsolute(v) || /[\x00-\x1f]/.test(v)) {
          return { ok: false, error: 'dispatch topic directory must be a single absolute path' };
        }
        dispatchDirectorySeen = true;
      }
      if (f === '--bot-app' && !/^cli_[A-Za-z0-9_-]{1,128}(?::[^\0]{1,200})?$/.test(v)) {
        return { ok: false, error: 'dispatch --bot-app must be a stable app id' };
      }
      if (f === '--chat-id' && !/^oc_[A-Za-z0-9_-]{1,128}$/.test(v)) {
        return { ok: false, error: 'dispatch --chat-id is invalid' };
      }
      if (f === '--into') {
        if (dispatchIntoSeen) return { ok: false, error: 'dispatch --into may only be specified once' };
        if (!/^om_[A-Za-z0-9_-]{1,128}$/.test(v)) return { ok: false, error: 'dispatch --into is invalid' };
        dispatchIntoSeen = true;
      }
      // Behaviour validation with a second copy of the checks cmdDispatch runs
      // on the host re-exec: reject bad values before they trigger a real Feishu
      // write. Same https normalisation as the card (safeRequirementUrl).
      if (f === '--kind' && v !== 'task' && v !== 'review') {
        return { ok: false, error: 'dispatch --kind must be task or review' };
      }
      if (f === '--session-mode' && v !== 'resume' && v !== 'fresh') {
        return { ok: false, error: 'dispatch --session-mode must be resume or fresh' };
      }
      if (f === '--result-delivery'
        && !['relay', 'publish', 'publish-and-relay', 'reply'].includes(v)) {
        return { ok: false, error: 'dispatch --result-delivery must be relay|publish|publish-and-relay|reply' };
      }
      if (f === '--task-url' && !safeRequirementUrl(v)) {
        return { ok: false, error: 'dispatch --task-url must be an https URL' };
      }
      if ((f === '--delegate' || f === '--no-delegate') && v !== 'schedule:create') {
        return { ok: false, error: `dispatch ${f} only supports schedule:create` };
      }
      flags.push(f, v); i++; continue;
    }
    if (opts.allowRouting && (f === '--top-level' || f === '--chat-id' || f === '--into' || f === '--reply-origin')) {
      if (sendRoutingSeen.has(f)) return { ok: false, error: `flag ${f} may only be specified once` };
      sendRoutingSeen.add(f);
      if (f === '--top-level' || f === '--reply-origin') { flags.push(f); continue; }
      const v = rawFlags[i + 1];
      if (f === '--chat-id' && (typeof v !== 'string' || !/^oc_[A-Za-z0-9_-]{1,128}$/.test(v))) {
        return { ok: false, error: 'flag --chat-id must be an oc_ chat id' };
      }
      if (f === '--into' && (typeof v !== 'string' || !/^om_[A-Za-z0-9_-]{1,128}$/.test(v))) {
        return { ok: false, error: 'flag --into must be an om_ topic root message id' };
      }
      flags.push(f, v as string); i++; continue;
    }
    if (RELAY_FLAGS_NOVAL.has(f)) { flags.push(f); continue; }
    if (/^--urgent=(app|sms|phone)$/.test(f)) { flags.push(f); continue; }
    if (RELAY_FLAGS_VAL.has(f)) {
      const v = rawFlags[i + 1];
      if (typeof v !== 'string') return { ok: false, error: `flag ${f} needs a string value` };
      // The value must NOT itself be a flag — else a sandbox could pass
      // ['--mention','--session-id'] and have --session-id swallowed as the
      // value, corrupting the worker-forced session-id (self-DoS).
      if (v.startsWith('--')) return { ok: false, error: `flag ${f} value must not be a flag` };
      if (f === '--response-kind' && !['progress', 'final', 'auxiliary'].includes(v)) {
        return { ok: false, error: 'flag --response-kind must be progress, final, or auxiliary' };
      }
      if (f === '--expected-link') {
        if (v.length > 8192) return { ok: false, error: 'flag --expected-link must be an http(s) URL' };
        let url: URL;
        try { url = new URL(v); } catch { return { ok: false, error: 'flag --expected-link must be an http(s) URL' }; }
        if (!['http:', 'https:'].includes(url.protocol)) {
          return { ok: false, error: 'flag --expected-link must be an http(s) URL' };
        }
      }
      if (f === '--as' && !['independent', 'suggestion'].includes(v)) {
        return { ok: false, error: 'flag --as must be independent or suggestion' };
      }
      if (f === '--layout' && !['result', 'progress', 'risk', 'blocked', 'handoff'].includes(v)) {
        return { ok: false, error: 'flag --layout must be result, progress, risk, blocked, or handoff' };
      }
      if (f === '--plugin-card-action' && !isValidPluginId(v)) {
        return { ok: false, error: 'flag --plugin-card-action must be a valid plugin id' };
      }
      flags.push(f, v); i++; continue;
    }
    return { ok: false, error: `flag not allowed: ${f}` };
  }
  if (flags.includes('--repo') && !flags.includes('--shared-thread')) return { ok: false, error: 'dispatch --repo requires --shared-thread' };
  if (dispatchDirectorySeen && ((!dispatchIntoSeen && !flags.includes('--shared-thread')) || !flags.includes('--bot-app'))) {
    return { ok: false, error: 'dispatch topic directory requires --into and --bot-app' };
  }
  if (flags.includes('--plugin-card-action') && cardName === undefined) {
    return { ok: false, error: 'flag --plugin-card-action requires a card file' };
  }
  const originTurnId = req.originTurnId === undefined
    ? undefined
    : typeof req.originTurnId === 'string' && req.originTurnId.trim() && req.originTurnId.length <= 256
      ? req.originTurnId
      : null;
  if (originTurnId === null) return { ok: false, error: 'originTurnId must be a non-empty bounded string' };
  const originDispatchAttempt = req.originDispatchAttempt === undefined
    ? undefined
    : typeof req.originDispatchAttempt === 'number'
      && Number.isSafeInteger(req.originDispatchAttempt)
      && req.originDispatchAttempt > 0
      ? req.originDispatchAttempt
      : null;
  if (originDispatchAttempt === null) return { ok: false, error: 'originDispatchAttempt must be a positive safe integer' };
  if (originDispatchAttempt !== undefined && originTurnId === undefined) {
    return { ok: false, error: 'originDispatchAttempt requires originTurnId' };
  }
  const originCapability = req.originCapability === undefined
    ? undefined
    : typeof req.originCapability === 'string'
      && /^[a-f0-9]{32,128}$/i.test(req.originCapability)
      ? req.originCapability
      : null;
  if (originCapability === null) return { ok: false, error: 'originCapability must be a bounded hex token' };
  return {
    ok: true,
    value: {
      command,
      contentName: req.contentFile,
      preparedContentName,
      cardName,
      completionProposalName,
      imageNames,
      attachmentNames,
      videoNames,
      videoCoverNames,
      flags,
      ...(originTurnId !== undefined ? { originTurnId } : {}),
      ...(originDispatchAttempt !== undefined ? { originDispatchAttempt } : {}),
      ...(originCapability !== undefined ? { originCapability } : {}),
    },
  };
}

/**
 * TOCTOU-safe copy of an outbox file (`outbox/<name>`, name already validated as
 * a plain basename) into a host-private `dest`. Opens with O_NOFOLLOW so a
 * symlink swapped in by the sandbox AFTER validation is rejected at open time,
 * and O_NONBLOCK so opening a FIFO/special the sandbox dropped into the (rw-bound)
 * outbox returns IMMEDIATELY instead of blocking the synchronous watcher tick
 * forever (a FIFO with no writer would otherwise hang the whole worker event
 * loop — an agent-triggerable DoS). After open we fstat-reject anything that
 * isn't a regular file (a FIFO opened O_NONBLOCK|O_RDONLY succeeds but isFile()
 * is false → rejected here). Reads from the fd (not the path), so the inode can't
 * be swapped under us. Returns false (reject) on symlink / non-regular / any error.
 */
/**
 * The sandbox-side CLI copies each attachment into the outbox as
 * `<request id>-<8 hex>-<original basename>` so concurrent sends can't collide.
 * Recover the original basename so the uploaded file keeps the name the agent
 * gave it; anything not carrying that exact prefix is returned unchanged.
 */
export function relayOriginalAttachmentName(requestId: string, outboxName: string): string {
  const prefix = `${requestId}-`;
  if (!outboxName.startsWith(prefix)) return outboxName;
  const rest = outboxName.slice(prefix.length);
  const m = /^[0-9a-f]{8}-(.+)$/.exec(rest);
  return m ? m[1] : outboxName;
}

/**
 * Stage one outbox file into its own private subdirectory of `staging`, under
 * its original basename: the per-file directory keeps concurrent requests apart
 * while the upload (which names the file after its path) shows the real name.
 * Returns the staged path, or null when the outbox entry is not a regular file.
 */
export function stageRelayMedia(staging: string, outbox: string, requestId: string, slot: string, outboxName: string): string | null {
  const dir = join(staging, `${requestId}-${slot}`);
  try { mkdirSync(dir, { mode: 0o700 }); } catch { return null; }
  const dest = join(dir, relayOriginalAttachmentName(requestId, outboxName));
  if (!materializeOutboxFile(outbox, outboxName, dest)) {
    // Same mount guard as every sandbox-tree removal: relay-staging is
    // host-private and never bound into the sandbox, but a recursive delete
    // must still refuse to traverse a mount point rather than rm through it.
    removeTreeUnlessMounted(dir);
    return null;
  }
  return dest;
}

export const MAX_OUTBOX_REQUEST_BYTES = 1024 * 1024;
const OUTBOX_REQUEST_SUFFIX = '.req.json';
const OUTBOX_REQUEST_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export type ReadOutboxRequestFileResult =
  | { ok: true; id: string; raw: string }
  | {
      ok: false;
      id?: string;
      reason: 'invalid_name' | 'open_failed' | 'not_regular_file' | 'too_large' | 'read_failed';
      error: string;
    };

/**
 * Safely read an outbox `<id>.req.json` file without blocking on FIFOs,
 * following symlinks, or buffering unbounded data into memory.
 *
 * Mirrors {@link materializeOutboxFile}:
 *  1. Strictly validates the request id (bounded safe chars, no `..`, no path separators).
 *  2. Opens with `O_RDONLY | O_NOFOLLOW | O_NONBLOCK` and `fstatSync(fd).isFile()`
 *     so symlinks, FIFOs (no writer), directories and devices fail immediately.
 *  3. Reads in bounded chunks up to `maxBytes` (default 1 MiB) and aborts as soon
 *     as the limit is exceeded, always closing the descriptor in `finally`.
 */
export function readOutboxRequestFileSafe(
  outbox: string,
  name: string,
  maxBytes: number = MAX_OUTBOX_REQUEST_BYTES,
): ReadOutboxRequestFileResult {
  if (typeof name !== 'string' || !name.endsWith(OUTBOX_REQUEST_SUFFIX)) {
    return { ok: false, reason: 'invalid_name', error: 'request filename must end with .req.json' };
  }
  const id = name.slice(0, -OUTBOX_REQUEST_SUFFIX.length);
  if (!OUTBOX_REQUEST_ID_RE.test(id) || id.includes('..')) {
    return { ok: false, reason: 'invalid_name', error: 'request id contains invalid characters or path traversal' };
  }
  const limit = Number.isFinite(maxBytes) && maxBytes >= 0 ? Math.floor(maxBytes) : 0;
  let fd: number;
  try {
    fd = openSync(join(outbox, name), fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
  } catch {
    return { ok: false, id, reason: 'open_failed', error: 'request file could not be opened safely' };
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) {
      return { ok: false, id, reason: 'not_regular_file', error: 'request is not a regular file' };
    }
    if (stat.size > limit) {
      return { ok: false, id, reason: 'too_large', error: `request exceeds ${limit} byte limit` };
    }
    const chunkSize = Math.min(64 * 1024, Math.max(1, limit + 1));
    const buf = Buffer.allocUnsafe(chunkSize);
    const chunks: Buffer[] = [];
    let total = 0;
    for (;;) {
      const maxRead = Math.min(buf.length, (limit - total) + 1);
      const n = readSync(fd, buf, 0, maxRead, null);
      if (n <= 0) break;
      total += n;
      if (total > limit) {
        return { ok: false, id, reason: 'too_large', error: `request exceeds ${limit} byte limit` };
      }
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    return { ok: true, id, raw: Buffer.concat(chunks, total).toString('utf8') };
  } catch {
    return { ok: false, id, reason: 'read_failed', error: 'failed to read request file' };
  } finally {
    closeSync(fd);
  }
}

export function materializeOutboxFile(outbox: string, name: string, dest: string): boolean {
  let fd: number;
  try { fd = openSync(join(outbox, name), fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK); }
  catch { return false; }  // symlink (ELOOP), FIFO w/o writer is non-blocking now, or missing
  let outFd: number | null = null;
  try {
    if (!fstatSync(fd).isFile()) return false;  // reject dir/fifo/device/etc.
    outFd = openSync(dest, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL, 0o600);
    const buf = Buffer.alloc(64 * 1024);
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      writeSync(outFd, buf, 0, n);
    }
    return true;
  } catch { return false; }
  finally { closeSync(fd); if (outFd !== null) closeSync(outFd); }
}

/**
 * Daemon/worker-side outbox watcher. The sandboxed `botmux send` (relay mode)
 * drops `<id>.req.json`; we validate (validateRelayRequest) and then MATERIALIZE
 * the content/attachments into a host-private staging dir that is NOT bound into
 * the sandbox — closing the TOCTOU window where the sandbox could swap an outbox
 * file for a symlink between check and the host-side read. We then re-exec THIS
 * build's `send` OUTSIDE the sandbox (full creds) against the private copies,
 * with the session-id FORCED. This keeps every Lark credential out of the sandbox.
 */
export function buildRelayHostEnv(
  baseEnv: NodeJS.ProcessEnv,
  preparedContentFile?: string,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  delete env.BOTMUX_SEND_RELAY;
  // The watcher re-exec runs on the trusted host, outside Seatbelt/bwrap. Do
  // not let the confined child's classification markers make cmdSend enter the
  // read-isolated direct-send path after the relay itself was stripped; that
  // path then correctly demands a pane channel we intentionally remove below.
  delete env.BOTMUX_READ_ISOLATED;
  delete env.BOTMUX_READ_ISOLATION;
  // Host-read credentials are minted only after session-tool authorization.
  // Never inherit a pane-controlled or stale value into an unrelated relay.
  for (const key of [
    'BOTMUX_PROTECTED_SESSION_TOOL_READ', 'BOTMUX_PROTECTED_READ_OPEN_ID',
    'BOTMUX_PROTECTED_READ_UNION_ID', 'BOTMUX_PROTECTED_READ_USER_TOKEN',
    'BOTMUX_PROTECTED_READ_CHANNEL_ID', 'BOTMUX_PROTECTED_READ_CAPABILITY',
  ]) delete env[key];
  delete env.BOTMUX_LINK_REFS_MODE;
  delete env.BOTMUX_LINK_REF_TURN_MODE;
  // This channel locates the pane's read-isolation proof, not the host
  // watcher's origin. Carrying it across re-exec misclassifies the host child
  // as isolated. Durable origin still comes from authorize below; do not add
  // a cmdSend exemption based on child-mutable env or namespace-local PIDs.
  delete env.BOTMUX_ORIGIN_CHANNEL_ID;
  delete env.BOTMUX_CARD_PREPARED_CONTENT_FILE;
  delete env.BOTMUX_HOST_RELAY_REQUIRES_CODEX_APP_LEDGER;
  delete env.BOTMUX_REPLY_MESSAGE_ID;
  // Every host re-exec of a sandbox relay carries the route gate: routing
  // flags it forwards must be decided by the daemon, never trusted as given.
  env[SANDBOX_RELAY_ROUTE_GATE_ENV] = '1';
  if (preparedContentFile) {
    env.BOTMUX_CARD_LOCAL_LINK_MODE = 'disabled';
    env.BOTMUX_CARD_PREPARED_CONTENT_FILE = preparedContentFile;
  } else {
    // A hand-written/incomplete relay request must never fall back to host
    // filesystem probes. It may lose relative-path disambiguation, but cannot
    // turn the worker into a host existence oracle.
    env.BOTMUX_CARD_LOCAL_LINK_MODE = 'lexical';
  }
  return env;
}

export function buildRelayHostArgs(opts: {
  command: 'send' | 'dispatch';
  flags: string[];
  contentPath: string;
  cardPath?: string;
  completionProposalPath?: string;
  imagePaths: string[];
  attachmentPaths: string[];
  videoPaths: string[];
  videoCoverPaths: string[];
  sessionId: string;
}): string[] {
  return [
    ...opts.flags,
    ...(opts.command === 'dispatch'
      ? ['--brief-file', opts.contentPath]
      : opts.cardPath ? ['--card-file', opts.cardPath] : ['--content-file', opts.contentPath]),
    ...(opts.command === 'send' && opts.completionProposalPath
      ? ['--completion-proposal-file', opts.completionProposalPath]
      : []),
    ...(opts.command === 'send' ? opts.imagePaths.flatMap(image => ['--images', image]) : []),
    ...(opts.command === 'send' ? opts.attachmentPaths.flatMap(attachment => ['--files', attachment]) : []),
    ...(opts.command === 'send' ? opts.videoPaths.flatMap(video => ['--videos', video]) : []),
    ...(opts.command === 'send' ? opts.videoCoverPaths.flatMap(cover => ['--video-covers', cover]) : []),
    '--session-id', opts.sessionId,
  ];
}

export function startOutboxWatcher(
  outbox: string,
  baseEnv: NodeJS.ProcessEnv,
  sessionId: string,
  opts: {
    /** Optional per-session host-tool HTTP handler on an outbox Unix socket.
     * The watcher owns its lifetime across restore/transfer; authentication,
     * argv validation and durable receipts remain in the supplied handler. */
    hostToolServer?: {
      socketPath: string;
      handle: (req: IncomingMessage, res: ServerResponse) => void;
      onClose?: () => void;
    };
    /** Host-side authorization for a relay's claimed origin capability. When
     *  absent the relay still runs, but carries NO durable origin — a missing
     *  hook must never let the sandbox promote its own origin fields. */
    authorize?: (claim: { capability?: string; command?: string }) =>
      | {
          ok: true;
          origin: {
            turnId?: string;
            replyMessageId?: string;
            dispatchAttempt?: number;
            /** The worker matched an unsettled Codex App ledger entry. The
             * host child must still find that exact entry before any provider
             * side effect; terminal settlement/revocation between authorize
             * and re-exec therefore fails closed instead of degrading to an
             * ordinary mutable-session send. */
            requiresCodexAppLedger?: boolean;
            /** Admission-frozen LinkRef mode. Absence is the disabled path. */
            linkRefMode?: 'observe' | 'enabled';
          };
        }
      | { ok: false; error: string };
    cliPath?: string;
    /** Optional executable override for the host re-exec child (tests). */
    cliCommand?: string;
    /** Optional byte ceiling for `<id>.req.json` reads (default MAX_OUTBOX_REQUEST_BYTES). */
    maxRequestBytes?: number;
    /** Accept send routing flags (--top-level/--chat-id/--into). Only the
     *  file / scratch sandbox watchers set this; the credential-only relay
     *  keeps rejecting them. */
    allowRouting?: boolean;
    /** Serve `session-tool` requests (history / quoted) for this session's
     *  chat. Absent → such requests are rejected. Requires `authorize`. */
    sessionToolChatId?: string;
    /** Marker selects host-only exact read grants. Content is not an authority:
     * a pane can rewrite it, but protected direct fallback remains redacted. */
    sessionToolProtectedResults?: boolean;
    /** Rebuild exact human read authority only after the outbox origin passed
     * the worker's live-turn check. Undefined keeps every protected read masked. */
    sessionToolReadAuthority?: (origin: { capability: string; turnId: string; dispatchAttempt?: number }) =>
      Promise<import('../../services/protected-session-tool-read.js').ProtectedSessionToolReadAuthority | undefined>;
  } = {},
): () => void {
  const cliInvocation = botmuxCliInvocation(opts.cliPath);
  if (opts.cliCommand) {
    cliInvocation.command = opts.cliCommand;
    cliInvocation.args = opts.cliPath ? [opts.cliPath] : [];
  }
  const authorize = opts.authorize;
  const inFlight = new Set<string>();
  const activeChildren = new Set<ChildProcess>();
  let stopped = false;
  // Host-private staging — a sibling of the outbox, NOT bound into the sandbox.
  const staging = join(dirname(outbox), 'relay-staging');
  // The pane can write inside the outbox; on macOS it could also try to replace
  // the directory itself while a request is in flight. Remember what we were
  // started on and refuse to write a response anywhere else.
  let outboxIdentity: { dev: number; ino: number } | null = null;
  try { const st = lstatSync(outbox); if (st.isDirectory() && !st.isSymbolicLink()) outboxIdentity = { dev: st.dev, ino: st.ino }; } catch { /* */ }
  const outboxIntact = (): boolean => {
    if (!outboxIdentity) return false;
    try { const st = lstatSync(outbox); return st.isDirectory() && !st.isSymbolicLink() && st.dev === outboxIdentity.dev && st.ino === outboxIdentity.ino; }
    catch { return false; }
  };

  const hostToolServer = opts.hostToolServer ? createHttpServer((req, res) => {
    try { opts.hostToolServer!.handle(req, res); }
    catch {
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' });
      res.end('{"error":"riff_host_unavailable"}');
    }
  }) : undefined;
  let hostToolSocketIdentity: { dev: number; ino: number } | undefined;
  if (hostToolServer && opts.hostToolServer) {
    const { socketPath } = opts.hostToolServer;
    try { if (outboxIntact()) rmSync(socketPath, { force: true }); } catch { /* listen fails closed below */ }
    hostToolServer.on('error', () => { /* the client keeps its explicit transport-unknown failure */ });
    hostToolServer.on('listening', () => {
      try { const stat = lstatSync(socketPath); hostToolSocketIdentity = { dev: stat.dev, ino: stat.ino }; }
      catch { /* no owned endpoint to clean up */ }
    });
    hostToolServer.listen(socketPath);
    hostToolServer.unref();
  }

  const finish = (id: string, reqPath: string, name: string, staged: string[], code: number, stdout: string, stderr: string, extra?: Record<string, unknown>) => {
    // 先消费请求、再发布响应：任何人看到 res.json 时，req.json 都已不在。
    // 反过来的话，两步之间这条已执行完的请求看上去仍在排队，接手同一 outbox
    // 的 watcher（restore / transfer 之后）会把它再执行一遍。
    try { rmSync(reqPath, { force: true }); }
    catch { try { rmdirSync(reqPath); } catch { /* non-empty dir or already absent */ } }
    // 原子写：沙盒侧 CLI 在 existsSync 轮询这个 res.json，rename 保证它读到完整 JSON。
    // outbox 对沙盒可写：res.json 可能被预先放成指向宿主文件的软链，必须替换而不是写穿；
    // outbox 目录本身被换掉（rename + 软链）时干脆不写。
    if (outboxIntact()) {
      try {
        atomicWriteFileSync(join(outbox, `${id}.res.json`), JSON.stringify({ code, stdout, stderr, ...extra }), { followTargetSymlink: false });
      } catch { /* */ }
    }
    // else: the outbox was replaced while serving this request — the response
    // is dropped and the sandbox-side CLI reports its relay timeout.
    // Entries are either flat content/card files or per-file media dirs;
    // all removals go through the mount-guarded helper (no bare recursive rm).
    for (const p of staged) { removeTreeUnlessMounted(p); }
    inFlight.delete(name);
  };

  if (opts.sessionToolChatId) {
    try {
      atomicWriteFileSync(join(outbox, RELAY_SESSION_TOOLS_MARKER),
        opts.sessionToolProtectedResults ? 'protected-results\n' : '1\n', { mode: 0o600, followTargetSymlink: false });
    } catch { /* the sandbox then keeps its direct path and fails visibly */ }
  }

  const serveSessionTool = async (id: string, reqPath: string, name: string, req: RelayRequest): Promise<void> => {
    const v = validateRelaySessionToolRequest(req);
    if (!v.ok) { finish(id, reqPath, name, [], 1, '', `relay rejected: ${v.error}`); return; }
    const chatId = opts.sessionToolChatId;
    if (!chatId || !authorize) {
      finish(id, reqPath, name, [], 2, '', 'relay rejected: session tools are not served for this sandbox');
      return;
    }
    const claimedCapability = v.value.originCapability;
    if (!claimedCapability) { finish(id, reqPath, name, [], 2, '', 'relay rejected: session tools need an origin capability'); return; }
    const authorization = authorize({ capability: claimedCapability });
    if (!authorization.ok) { finish(id, reqPath, name, [], 2, '', `relay rejected: ${authorization.error}`); return; }
    const turnId = authorization.origin.turnId;
    if (!turnId) { finish(id, reqPath, name, [], 2, '', 'relay rejected: session tools need a live turn'); return; }
    try {
      const protectedRead = await opts.sessionToolReadAuthority?.({
        capability: claimedCapability, turnId,
        ...(authorization.origin.dispatchAttempt !== undefined
          ? { dispatchAttempt: authorization.origin.dispatchAttempt } : {}),
      });
      const { runRemoteRunnerSessionTool } = await import('../../services/remote-runner-session-tool.js');
      if (stopped) { inFlight.delete(name); return; }
      // Relayed `quoted` downloads land in a host-private sibling of the outbox,
      // never in the shared attachments bucket the sandbox can write to (where a
      // pre-planted symlink could redirect the host's write). Only bytes go back.
      const attachmentsRoot = join(dirname(outbox), 'relay-attachments');
      mkdirSync(attachmentsRoot, { recursive: true, mode: 0o700 });
      const result = await runRemoteRunnerSessionTool(v.value.request, {
        sessionId,
        turnId,
        chatId,
        ...(authorization.origin.dispatchAttempt !== undefined
          ? { dispatchAttempt: authorization.origin.dispatchAttempt }
          : {}),
        env: { ...baseEnv, BOTMUX_ATTACHMENTS_ROOT: attachmentsRoot },
        ...(opts.cliPath ? { cliPath: opts.cliPath } : {}),
        maxAttachmentBytes: RELAY_SESSION_TOOL_ATTACHMENT_BYTES,
        ...(protectedRead ? { protectedRead } : {}),
      });
      if (result.outcome === 'completed') {
        finish(id, reqPath, name, [], result.exitCode, result.stdout, result.stderr,
          result.attachments?.length ? { attachments: result.attachments } : undefined);
      } else {
        finish(id, reqPath, name, [], 1, '', `relay ${result.outcome}: ${result.code}: ${result.message}`);
      }
    } catch (e) {
      finish(id, reqPath, name, [], 1, '', `relay failed: ${(e as Error).message}`);
    }
  };

  const tick = () => {
    if (stopped) return;
    let entries: string[] = [];
    try { entries = readdirSync(outbox); } catch { return; }
    for (const name of entries) {
      if (stopped) return;
      if (!name.endsWith(OUTBOX_REQUEST_SUFFIX) || inFlight.has(name)) continue;
      inFlight.add(name);
      const reqPath = join(outbox, name);
      const staged: string[] = [];
      const read = readOutboxRequestFileSafe(outbox, name, opts.maxRequestBytes);
      if (!read.ok) {
        if (read.reason === 'invalid_name' || !read.id) {
          if (outboxIntact() && !name.includes('/') && !name.includes('\\') && name !== '.' && name !== '..') {
            try { unlinkSync(reqPath); }
            catch { try { rmdirSync(reqPath); } catch { /* non-empty dir or already absent */ } }
          }
          inFlight.delete(name);
          continue;
        }
        finish(read.id, reqPath, name, staged, 1, '', `relay rejected: ${read.error}`);
        continue;
      }
      const id = read.id;
      let req: RelayRequest;
      try { req = JSON.parse(read.raw); }
      catch { finish(id, reqPath, name, staged, 1, '', 'relay: bad json'); continue; }

      if (req && typeof req === 'object' && req.command === 'session-tool') {
        void serveSessionTool(id, reqPath, name, req);
        continue;
      }
      const v = validateRelayRequest(req, { allowRouting: opts.allowRouting === true });
      if (!v.ok) { finish(id, reqPath, name, staged, 1, '', `relay rejected: ${v.error}`); continue; }
      const authorization = authorize?.({ capability: v.value.originCapability, command: v.value.command });
      if (authorization && !authorization.ok) {
        finish(id, reqPath, name, staged, 2, '', `relay rejected: ${authorization.error}`);
        continue;
      }

      try { mkdirSync(staging, { recursive: true }); } catch { /* */ }
      // Materialize content (TOCTOU-safe) into the private staging dir.
      const contentDest = join(staging, `${id}.content`);
      if (!materializeOutboxFile(outbox, v.value.contentName, contentDest)) {
        finish(id, reqPath, name, staged, 1, '', 'relay rejected: content not a regular file in outbox');
        continue;
      }
      staged.push(contentDest);
      let preparedContentPath: string | undefined;
      if (v.value.preparedContentName) {
        preparedContentPath = join(staging, `${id}.card-content`);
        if (!materializeOutboxFile(outbox, v.value.preparedContentName, preparedContentPath)) {
          finish(id, reqPath, name, staged, 1, '', 'relay rejected: prepared content not a regular file in outbox');
          continue;
        }
        staged.push(preparedContentPath);
      }
      let cardPath: string | undefined;
      if (v.value.cardName) {
        cardPath = join(staging, `${id}.card.json`);
        if (!materializeOutboxFile(outbox, v.value.cardName, cardPath)) {
          finish(id, reqPath, name, staged, 1, '', 'relay rejected: card not a regular file in outbox');
          continue;
        }
        staged.push(cardPath);
      }
      let completionProposalPath: string | undefined;
      if (v.value.completionProposalName) {
        completionProposalPath = join(staging, `${id}.completion-proposal.json`);
        if (!materializeOutboxFile(outbox, v.value.completionProposalName, completionProposalPath)) {
          finish(id, reqPath, name, staged, 1, '', 'relay rejected: completion proposal not a regular file in outbox');
          continue;
        }
        staged.push(completionProposalPath);
      }
      let imageBad = false;
      const imagePaths: string[] = [];
      v.value.imageNames.forEach((imageName, i) => {
        if (imageBad) return;
        const dest = stageRelayMedia(staging, outbox, id, `image${i}`, imageName);
        if (!dest) { imageBad = true; return; }
        staged.push(dirname(dest)); imagePaths.push(dest);
      });
      if (imageBad) { finish(id, reqPath, name, staged, 1, '', 'relay rejected: image not a regular file in outbox'); continue; }
      let attBad = false;
      const attPaths: string[] = [];
      v.value.attachmentNames.forEach((an, i) => {
        if (attBad) return;
        const dest = stageRelayMedia(staging, outbox, id, `att${i}`, an);
        if (!dest) { attBad = true; return; }
        staged.push(dirname(dest)); attPaths.push(dest);
      });
      if (attBad) { finish(id, reqPath, name, staged, 1, '', 'relay rejected: attachment not a regular file in outbox'); continue; }
      let videoBad = false;
      const videoPaths: string[] = [];
      v.value.videoNames.forEach((vn, i) => {
        if (videoBad) return;
        const dest = stageRelayMedia(staging, outbox, id, `video${i}`, vn);
        if (!dest) { videoBad = true; return; }
        staged.push(dirname(dest)); videoPaths.push(dest);
      });
      if (videoBad) { finish(id, reqPath, name, staged, 1, '', 'relay rejected: video not a regular file in outbox'); continue; }
      let coverBad = false;
      const videoCoverPaths: string[] = [];
      v.value.videoCoverNames.forEach((cn, i) => {
        if (coverBad) return;
        const dest = stageRelayMedia(staging, outbox, id, `video-cover${i}`, cn);
        if (!dest) { coverBad = true; return; }
        staged.push(dirname(dest)); videoCoverPaths.push(dest);
      });
      if (coverBad) { finish(id, reqPath, name, staged, 1, '', 'relay rejected: video cover not a regular file in outbox'); continue; }

      const hostArgs = buildRelayHostArgs({
        command: v.value.command,
        flags: v.value.flags,
        contentPath: contentDest,
        cardPath,
        completionProposalPath,
        imagePaths,
        attachmentPaths: attPaths,
        videoPaths,
        videoCoverPaths,
        sessionId,
      });
      // Fail closed: a durable origin (turnId/dispatchAttempt) may come ONLY
      // from a host-side authorize decision. The sandbox controls every byte of
      // the relay request, so its originTurnId/dispatchAttempt are never trusted
      // — without an authorize hook the relay runs with no durable origin.
      const trustedOrigin = authorization?.ok ? authorization.origin : undefined;
      // Master's relay host env (BOTMUX_SEND_RELAY stripped + prepared-content
      // local-link mode) is the base for the watcher-spawned host re-exec.
      const requestEnv: NodeJS.ProcessEnv = {
        ...buildRelayHostEnv(baseEnv, preparedContentPath),
        BOTMUX_SESSION_ID: sessionId,
      };
      // The host re-exec itself is trusted (the sandbox child has this marker
      // explicitly unset). Scrub any inherited durable-origin markers first,
      // then re-apply only what the host authorized; cmdSend still re-validates
      // the exact receipt/IM origin carried below.
      requestEnv.BOTMUX_HOST_RELAY_AUTHORIZED = '1';
      delete requestEnv.BOTMUX_TURN_ID;
      delete requestEnv.BOTMUX_REPLY_MESSAGE_ID;
      if (trustedOrigin?.replyMessageId) requestEnv.BOTMUX_REPLY_MESSAGE_ID = trustedOrigin.replyMessageId;
      delete requestEnv.BOTMUX_DISPATCH_ATTEMPT;
      if (trustedOrigin?.turnId !== undefined) requestEnv.BOTMUX_TURN_ID = trustedOrigin.turnId;
      if (trustedOrigin?.dispatchAttempt !== undefined) {
        requestEnv.BOTMUX_DISPATCH_ATTEMPT = String(trustedOrigin.dispatchAttempt);
      }
      if (trustedOrigin?.requiresCodexAppLedger) {
        requestEnv.BOTMUX_HOST_RELAY_REQUIRES_CODEX_APP_LEDGER = '1';
      } else {
        delete requestEnv.BOTMUX_HOST_RELAY_REQUIRES_CODEX_APP_LEDGER;
      }
      if (trustedOrigin?.linkRefMode) {
        requestEnv.BOTMUX_LINK_REF_TURN_MODE = trustedOrigin.linkRefMode;
      } else {
        delete requestEnv.BOTMUX_LINK_REF_TURN_MODE;
      }
      if (stopped) {
        for (const p of staged) { removeTreeUnlessMounted(p); }
        inFlight.delete(name);
        return;
      }
      let child: ChildProcess;
      try {
        child = spawn(cliInvocation.command, [...cliInvocation.args, v.value.command, ...hostArgs], { env: requestEnv });
      } catch (spawnErr) {
        const message = spawnErr instanceof Error ? spawnErr.message : String(spawnErr);
        finish(id, reqPath, name, staged, 1, '', `relay spawn failed: ${message}`);
        continue;
      }
      activeChildren.add(child);
      let out = '', err = '';
      let settled = false;
      const settle = (code: number, stdout: string, stderr: string) => {
        if (settled) return;
        settled = true;
        activeChildren.delete(child);
        finish(id, reqPath, name, staged, code, stdout, stderr);
      };
      child.stdout?.on('data', d => { out += d; });
      child.stderr?.on('data', d => { err += d; });
      child.on('error', (spawnErr) => {
        const message = spawnErr instanceof Error ? spawnErr.message : String(spawnErr);
        settle(1, out, err ? `${err}\nrelay spawn failed: ${message}` : `relay spawn failed: ${message}`);
      });
      child.on('close', (code) => {
        settle(code ?? 1, out, err);
      });
      if (stopped) {
        try { child.kill('SIGTERM'); } catch { /* already exited */ }
      }
    }
  };

  const timer = setInterval(tick, 200);
  timer.unref?.();
  return () => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    for (const child of [...activeChildren]) {
      try { child.kill('SIGTERM'); } catch { /* already exited */ }
      const forceKillTimer = setTimeout(() => {
        if (activeChildren.has(child) && child.exitCode === null && child.signalCode === null) {
          try { child.kill('SIGKILL'); } catch { /* already exited */ }
        }
      }, 2_000);
      forceKillTimer.unref?.();
      const cancelForceKill = () => clearTimeout(forceKillTimer);
      child.once('exit', cancelForceKill);
      child.once('close', cancelForceKill);
      child.once('error', cancelForceKill);
    }
    if (hostToolServer && opts.hostToolServer) {
      hostToolServer.close();
      try {
        const current = lstatSync(opts.hostToolServer.socketPath);
        if (hostToolSocketIdentity && current.dev === hostToolSocketIdentity.dev && current.ino === hostToolSocketIdentity.ino) {
          rmSync(opts.hostToolServer.socketPath, { force: true });
        }
      } catch { /* already absent */ }
      opts.hostToolServer.onClose?.();
    }
  };
}

// Single definition, re-exported for the callers that historically imported it
// from here. See mojo-types.ts for why a wrapperCli voids the proof.
export { isMojoFullyRemote };
