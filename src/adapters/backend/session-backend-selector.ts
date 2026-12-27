import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { basename, isAbsolute, relative, resolve, sep } from 'node:path';
import type { NativeStatusRelayWitness } from '../../types.js';

import { HcBackend } from './hc-backend.js';
import { hcTerminalName, probeHcTerminal, type HcTarget } from './hc/cli-ops.js';
import { hcCoreAbsent, hcCoreAddress, hcCorePaths, type HcCoreAddress } from './hc/core.js';
import { HerdrBackend } from './herdr-backend.js';
import { MojoBackend } from './mojo-backend.js';
import { isMojoFullyRemote } from './sandbox.js';
import { mojoRemoteProofFailureReason } from './mojo-types.js';
import type { EffectiveMojoConfig } from './mojo-types.js';
import { RiffBackend, type RiffBackendConfig } from './riff-backend.js';
import { RemoteRunnerBackend } from './remote-runner-backend.js';
import type { RemoteRunnerConfig } from './remote-runner-config.js';
import type { RemoteRunnerBackendState } from './remote-runner-protocol.js';
import { TmuxBackend } from './tmux-backend.js';
import { TmuxPipeBackend } from './tmux-pipe-backend.js';
import { isValidTmuxSocketName, managedTmuxCandidateSockets } from './tmux-socket.js';
import { ZellijBackend } from './zellij-backend.js';
import { ZmxBackend } from './zmx-backend.js';
import { HC_MIN_VERSION } from '../../setup/ensure-hc.js';
import { classifyTmuxProbeFailure } from '../../setup/ensure-tmux.js';
import { isCodexAppCliId } from '../cli/types.js';
import { resolveZmxSocketDir, zmxEnv } from '../../setup/ensure-zmx.js';
import type { BackendType, HerdrBackendConfig, PersistentBackendTarget, SessionBackend, SessionProbe } from './types.js';

const MANAGED_HERDR_AGENT_PREFIX = 'botmux-';
const MANAGED_HERDR_AGENT_TOKEN_LENGTH = 25;
const UUID_SESSION_ID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STRONG_MANAGED_HERDR_AGENT_RE = /^botmux-[0-9a-z]{25}$/;

/**
 * Stable, collision-resistant Herdr agent identity for a Botmux session and
 * (in production) its canonical Botmux data root.
 *
 * Herdr 0.7.5 limits agent names to 32 lowercase ASCII characters. A UUID does
 * not fit beside the historical `botmux-` prefix verbatim, but its complete
 * 128-bit value fits in 25 base36 digits (36^25 > 2^128). Non-UUID imported
 * session ids and data-root-scoped identities use a deterministic 128-bit
 * SHA-256 prefix instead.
 */
export function managedHerdrAgentName(
  sessionId: string,
  ownershipScope?: string,
): string {
  let identityHex: string;
  if (ownershipScope) {
    let canonicalScope: string;
    try {
      canonicalScope = realpathSync(ownershipScope);
    } catch {
      canonicalScope = resolve(ownershipScope);
    }
    identityHex = createHash('sha256')
      .update(canonicalScope)
      .update('\0')
      .update(sessionId)
      .digest('hex')
      .slice(0, 32);
  } else if (UUID_SESSION_ID_RE.test(sessionId)) {
    identityHex = sessionId.replaceAll('-', '');
  } else {
    identityHex = createHash('sha256').update(sessionId).digest('hex').slice(0, 32);
  }
  const token = BigInt(`0x${identityHex}`).toString(36)
    .padStart(MANAGED_HERDR_AGENT_TOKEN_LENGTH, '0');
  return `${MANAGED_HERDR_AGENT_PREFIX}${token}`;
}

/** True only for the strong managed-agent format introduced after the legacy
 * `botmux-${sessionId.slice(0, 8)}` scheme. Persisted legacy names remain valid
 * exact targets for reattach/explicit close, but must not be inferred as safe
 * startup-orphan cleanup authority.
 */
export function isStrongManagedHerdrAgentName(agentName: string): boolean {
  return STRONG_MANAGED_HERDR_AGENT_RE.test(agentName);
}

/**
 * Retire an old shared-host Herdr agent before a sandbox/MCP incarnation moves
 * the logical session to its data-root-scoped managed target.
 *
 * The durable target stamp is also our cleanup authority. Only the current
 * strong identity proves that the exact pane belongs to this Botmux session;
 * persisted legacy short names are safe reattach coordinates, but not enough
 * authority for automatic destruction. Every close is followed by a probe so
 * Herdr command failures cannot silently turn into a duplicate CLI.
 */
function recordedHerdrTarget(
  target: PersistentBackendTarget | undefined,
): { backendType: 'herdr'; sessionName: string; agentName: string } | undefined {
  if (target?.backendType !== 'herdr') return undefined;
  const sessionName = typeof target.sessionName === 'string' ? target.sessionName.trim() : '';
  const agentName = typeof target.agentName === 'string' ? target.agentName.trim() : '';
  if (!sessionName || !agentName) return undefined;
  return { backendType: 'herdr', sessionName, agentName };
}

export function retireSupersededRecordedHerdrTarget(opts: {
  sessionId: string;
  ownershipScope?: string;
  reuseRecordedHerdrTarget: boolean;
  persistentBackendTarget?: PersistentBackendTarget;
  herdrConfig?: HerdrBackendConfig;
}): void {
  if (opts.reuseRecordedHerdrTarget) return;
  const recorded = recordedHerdrTarget(opts.persistentBackendTarget);
  if (!recorded) return;

  const configuredSession = opts.herdrConfig?.sessionName?.trim();
  const replacementSessionName = configuredSession || HerdrBackend.managedSessionName();
  const replacementAgentName = managedHerdrAgentName(opts.sessionId, opts.ownershipScope);
  if (
    recorded.sessionName === replacementSessionName
    && recorded.agentName === replacementAgentName
  ) {
    return;
  }

  const exactTarget = `${recorded.sessionName}/${recorded.agentName}`;
  const initialProbe = HerdrBackend.probeAgent(recorded.sessionName, recorded.agentName);
  if (initialProbe === 'missing') return;
  if (initialProbe === 'unknown') {
    throw new Error(
      `[herdr migration] probe inconclusive for recorded target ${exactTarget}; `
      + 'refusing to start a replacement until the old agent can be verified',
    );
  }

  if (!isStrongManagedHerdrAgentName(recorded.agentName)) {
    throw new Error(
      `[herdr migration] legacy Herdr target ${exactTarget} is still live; `
      + 'close that old Botmux session/agent explicitly, then retry',
    );
  }
  if (recorded.agentName !== replacementAgentName) {
    throw new Error(
      `[herdr migration] recorded Herdr target ${exactTarget} does not match this `
      + 'Botmux data root; close the old Botmux session/agent explicitly, then retry',
    );
  }

  // Close only the exact pane. The surrounding host may be user-owned or may
  // contain agents belonging to other Botmux sessions.
  HerdrBackend.killAgent(recorded.sessionName, recorded.agentName);
  const postKillProbe = HerdrBackend.probeAgent(recorded.sessionName, recorded.agentName);
  if (postKillProbe !== 'missing') {
    throw new Error(
      `[herdr migration] could not verify removal of recorded target ${exactTarget} `
      + `(probe: ${postKillProbe}); refusing to start a duplicate`,
    );
  }
}

export type BackendGateDecision =
  | { action: 'spawn' }
  | { action: 'gate'; reason: string };

/**
 * Hard gate for a requested backend that cannot run and has no live resource
 * to reattach. tmux is handled one level above: after an authoritative failed
 * tmux probe, the worker first tries the integrated hc fallback and freezes
 * that effective backend/target before selection. Unknown existence probes
 * still bias toward reattach so a flaky check can never create a duplicate CLI.
 */
export function decideBackendGate(opts: {
  requested: BackendType;
  available: boolean;
  hasExistingSession: boolean;
  existingSessionUnknown?: boolean;
}): BackendGateDecision {
  if (opts.hasExistingSession) return { action: 'spawn' };
  if (opts.existingSessionUnknown) return { action: 'spawn' };
  if (opts.available) return { action: 'spawn' };
  return { action: 'gate', reason: `${opts.requested} 后端在本机不可用` };
}

/** Inputs {@link decideBackendGate} needs for tmux, plus the frozen tri-state
 *  existence decision the worker threads into {@link selectSessionBackend}. */
export interface TmuxGateResolution {
  /** Frozen existence decision. 'unknown' also covers a missing client whose
   *  old server cannot be ruled out; that case sets hcFallbackAllowed=false. */
  probe: SessionProbe;
  available: boolean;
  reason: string;
  hasExistingSession: boolean;
  existingSessionUnknown: boolean;
  /** False when a missing client leaves a possible old server; never migrate then. */
  hcFallbackAllowed?: boolean;
}

/**
 * tmux side of the worker's backend gate, mirroring the zellij fix (#836).
 *
 * `TmuxBackend.hasSession()` is `probeSession() === 'exists'`, so it answers
 * `false` both for "no such session" and for "has-session got no answer". Under
 * host load the second case is real, and the functional probe (a disposable
 * `new-session`) times out under the same pressure — so a session whose pane
 * was alive the whole time got the "tmux 不可用 / brew install tmux" card.
 *
 *   exists  → reattach; capability probe skipped (PR#249 semantics).
 *   missing → authoritative: run the capability probe; failure gates.
 *   unknown → if the binary is NOT on PATH (`locate` is a fork-free stat, so it
 *             stays authoritative under load) the "unknown" is really ENOENT:
 *             treat as missing so the capability probe produces the actionable
 *             install card instead of a Bun.Terminal/tmux `execvp` crash. If the
 *             binary IS on PATH, spawn instead of gate (existingSessionUnknown).
 *
 * Deliberately no "create and swallow `duplicate session`" fallback: a create
 * that collides never ran its argv/wrapper, so the worker's pre-spawn fresh
 * state (boot marker, argv prompt, startup commands) would be wrong. The
 * unknown is resolved BEFORE spawn instead, biased toward reattach — see
 * {@link persistentReattachBias} and {@link reconcileBiasedReattachProbe}.
 */
export function resolveTmuxBackendGate(deps: {
  probeSession: () => SessionProbe;
  binaryOnPath: () => boolean;
  /** No client exists in this case. True only when a process census proves no
   *  old tmux server can survive; omission/failure keeps the decision closed. */
  coldWithoutClient?: () => boolean;
  probeFunctional: () => { ok: true } | { ok: false; reason: string };
}): TmuxGateResolution {
  let probe = deps.probeSession();
  if (probe === 'unknown' && !deps.binaryOnPath()) {
    let coldConfirmed = false;
    try {
      coldConfirmed = deps.coldWithoutClient?.() === true;
    } catch {
      coldConfirmed = false;
    }
    if (!coldConfirmed) {
      return {
        probe,
        available: false,
        reason: 'tmux 客户端不可用，且无法排除旧 tmux server/会话仍存活',
        hasExistingSession: false,
        existingSessionUnknown: false,
        hcFallbackAllowed: false,
      };
    }
    probe = 'missing';
  }
  if (probe === 'exists') {
    return { probe, available: true, reason: '', hasExistingSession: true, existingSessionUnknown: false };
  }
  if (probe === 'unknown') {
    return { probe, available: true, reason: '', hasExistingSession: false, existingSessionUnknown: true };
  }
  const functional = deps.probeFunctional();
  return {
    probe,
    available: functional.ok,
    reason: functional.ok ? '' : functional.reason,
    hasExistingSession: false,
    existingSessionUnknown: false,
  };
}

/** Where a managed tmux session should be looked for (see resolveManagedTmuxPlacement). */
export interface ManagedTmuxPlacement {
  /** Server holding the live pane — or, when `probe` is 'missing', where to create it. */
  socketName: string | undefined;
  probe: SessionProbe;
}

/**
 * Pick the tmux server for a managed session before the backend gate runs.
 *
 *   - Target recorded WITH a socket: that server is authoritative. If the pane
 *     is gone there, a new one is created on `preferred` (which may differ —
 *     e.g. after `BOTMUX_TMUX_SOCKET` changed) unless one already lives there.
 *   - No socket recorded (rows written before the dedicated socket, rows with
 *     no target at all, the `BOTMUX_TMUX_SOCKET=default` opt-out) — the pane, if
 *     any, is most likely on the DEFAULT server, so that is probed first and a
 *     live legacy pane is reattached in place (no forced migration). `preferred`
 *     is probed second, which also covers a socket the worker chose but whose
 *     report to the daemon was lost.
 *   - Nothing live: create on `preferred`.
 *
 * 'unknown' keeps the existing reattach bias ({@link persistentReattachBias}),
 * pinned to the server that could not answer, so an indeterminate answer never
 * becomes a duplicate pane on another server.
 */
export function resolveManagedTmuxPlacement(opts: {
  /** `socketName` of the recorded tmux target; `undefined` when absent / default server. */
  recordedSocketName: string | undefined;
  /** Socket for a session created now (`preferredManagedTmuxSocket()`). */
  preferred: string | undefined;
  /** Launch-semantics existence probe on one server. */
  probe: (socketName: string | undefined) => SessionProbe;
}): ManagedTmuxPlacement {
  const candidates = managedTmuxCandidateSockets(opts.recordedSocketName, opts.preferred);
  let unknownOn: { socketName: string | undefined } | null = null;
  for (const socketName of candidates) {
    const probe = opts.probe(socketName);
    if (probe === 'exists') return { socketName, probe };
    if (probe === 'unknown' && !unknownOn) unknownOn = { socketName };
  }
  if (unknownOn) return { socketName: unknownOn.socketName, probe: 'unknown' };
  return { socketName: opts.preferred, probe: 'missing' };
}

/** {@link TmuxGateResolution} for hc, plus the terminal the session is frozen to. */
export interface HcGateResolution extends TmuxGateResolution {
  /** Set whenever the gate does not refuse. */
  target?: HcTarget;
}

function recordedHcTarget(target: PersistentBackendTarget | undefined): HcTarget | undefined {
  if (target?.backendType !== 'hc') return undefined;
  const sessionName = typeof target.sessionName === 'string' ? target.sessionName.trim() : '';
  const hcSession = typeof target.hcSession === 'string' ? target.hcSession.trim() : '';
  const socket = typeof target.socket === 'string' ? target.socket.trim() : '';
  if (!sessionName || !hcSession || !socket || !isAbsolute(socket) || socket.includes('\0')) {
    return undefined;
  }
  if (sessionName === target.sessionName && hcSession === target.hcSession && socket === target.socket) {
    return target;
  }
  return { backendType: 'hc', sessionName, hcSession, socket };
}

/**
 * hc side of the worker's backend gate. 'missing' is authoritative (a core with
 * neither a socket nor a holder runs nothing; hc starts any other core it
 * cannot reach) and 'unknown' means hc gave no answer.
 *
 *   - No usable binary: gate with its reason; a live terminal is unreachable
 *     without one too.
 *   - A recorded target stays authoritative while its terminal is live or its
 *     core cannot answer ('unknown' keeps the reattach bias, pinned to that
 *     core, as {@link resolveManagedTmuxPlacement} does).
 *   - Otherwise the default core of this env: a new terminal goes there, and a
 *     live one there (a target whose report to the daemon was lost) is
 *     reattached. If the recorded socket path is unusable, migration requires
 *     both the socket and its holders to be absent.
 */
export function resolveHcBackendGate(deps: {
  sessionId: string;
  recorded?: PersistentBackendTarget;
  availability: () => { ok: true } | { ok: false; reason: string };
  /** Throws a readable reason when this env names no usable core. */
  defaultCore: () => HcCoreAddress;
  /** Why the core cannot listen at its socket path, or null if the path is usable. */
  coreUnreachable: (core: HcCoreAddress) => string | null;
  probe: (target: HcTarget) => SessionProbe;
}): HcGateResolution {
  const refuse = (reason: string): HcGateResolution => ({
    probe: 'unknown', available: false, reason, hasExistingSession: false, existingSessionUnknown: false,
  });
  const frozen = (target: HcTarget, probe: SessionProbe): HcGateResolution => ({
    target,
    probe,
    available: true,
    reason: '',
    hasExistingSession: probe === 'exists',
    existingSessionUnknown: probe === 'unknown',
  });
  const availability = deps.availability();
  if (!availability.ok) return refuse(availability.reason);
  const recorded = recordedHcTarget(deps.recorded);
  if (recorded) {
    const unreachable = deps.coreUnreachable(recorded);
    if (unreachable && !hcCoreAbsent(recorded.socket)) return refuse(unreachable);
    const probe = unreachable ? 'missing' : deps.probe(recorded);
    if (probe !== 'missing') return frozen(recorded, probe);
  }
  let core: HcCoreAddress;
  try {
    core = deps.defaultCore();
  } catch (err) {
    return refuse(err instanceof Error ? err.message : String(err));
  }
  const unreachable = deps.coreUnreachable(core);
  if (unreachable) return refuse(unreachable);
  const target: HcTarget = { backendType: 'hc', sessionName: hcTerminalName(deps.sessionId), ...core };
  const sameAsRecorded = recorded !== undefined && recorded.sessionName === target.sessionName
    && recorded.socket === target.socket && recorded.hcSession === target.hcSession;
  return frozen(target, sameAsRecorded ? 'missing' : deps.probe(target));
}

export type TmuxHcGateResolution =
  | { action: 'tmux'; resolution: TmuxGateResolution }
  | { action: 'hc'; resolution: HcGateResolution }
  | { action: 'unavailable'; reason: string };

/**
 * Resolve tmux first, then prepare and resolve hc ONLY after an authoritative
 * tmux failure. A live or indeterminate tmux pane never triggers hc creation.
 * Both failures are retained so the final card diagnoses the real joint outage.
 */
function errorReason(err: unknown): string {
  if (err instanceof Error) return err.message || err.name || '未知错误';
  const text = String(err);
  return text || '未知错误';
}

export async function resolveTmuxWithHcFallback(deps: {
  tmux: () => TmuxGateResolution;
  prepareHc: () => Promise<{ ok: true } | { ok: false; reason: string }>;
  /** hc may be present but still unable to carry this CLI's hidden OSC finals. */
  hcCompatibility?: () => string | undefined;
  hc: () => HcGateResolution;
}): Promise<TmuxHcGateResolution> {
  const tmux = deps.tmux();
  if (tmux.available || tmux.hasExistingSession || tmux.existingSessionUnknown) {
    return { action: 'tmux', resolution: tmux };
  }
  const tmuxReason = tmux.reason || '不可用';
  if (tmux.hcFallbackAllowed === false || tmux.probe !== 'missing') {
    return {
      action: 'unavailable',
      reason: `tmux：${tmuxReason}；hc：为避免在旧会话仍可能存活时创建重复 CLI，本次未执行回退`,
    };
  }
  let incompatible: string | undefined;
  try {
    incompatible = deps.hcCompatibility?.();
  } catch (err) {
    return {
      action: 'unavailable',
      reason: `tmux：${tmuxReason}；hc：${errorReason(err)}`,
    };
  }
  if (incompatible) {
    return {
      action: 'unavailable',
      reason: `tmux：${tmuxReason}；hc：${incompatible}`,
    };
  }
  let prepared: { ok: true } | { ok: false; reason: string };
  try {
    prepared = await deps.prepareHc();
  } catch (err) {
    return {
      action: 'unavailable',
      reason: `tmux：${tmuxReason}；hc 自动准备：${errorReason(err)}`,
    };
  }
  if (!prepared.ok) {
    return {
      action: 'unavailable',
      reason: `tmux：${tmuxReason}；hc 自动准备：${prepared.reason}`,
    };
  }
  let hc: HcGateResolution;
  try {
    hc = deps.hc();
  } catch (err) {
    return {
      action: 'unavailable',
      reason: `tmux：${tmuxReason}；hc：${errorReason(err)}`,
    };
  }
  if (hc.target && (hc.available || hc.hasExistingSession || hc.existingSessionUnknown)) {
    return { action: 'hc', resolution: hc };
  }
  return {
    action: 'unavailable',
    reason: `tmux：${tmuxReason}；hc：${hc.reason || '不可用'}`,
  };
}

/**
 * Reattach-vs-fresh from a frozen tri-state existence probe (tmux / zellij).
 * Only an authoritative 'missing' cold-spawns. 'unknown' is biased toward
 * reattach: under load a live pane is likelier than a gone one, and the two
 * wrong guesses are not symmetric —
 *   · wrong "reattach" (pane actually gone): `pipe-pane` / `attach` fails
 *     loudly before any input is accepted; nothing is written as if a new
 *     generation started, and the next launch re-probes.
 *   · wrong "fresh" (pane actually alive): `new-session` collides, or worse, a
 *     duplicate CLI is started and every fresh-path side effect (boot marker,
 *     argv prompt, startupCommands replay) lands against the wrong process.
 */
export function persistentReattachBias(probe: SessionProbe | undefined): boolean | undefined {
  if (probe === undefined) return undefined;
  return probe !== 'missing';
}

/**
 * Second look at a reattach that rests on an indeterminate probe, taken right
 * before the worker freezes its predicted outcome (fresh marker / wrapper /
 * startup commands / initial-prompt routing). An authoritative answer replaces
 * the bias — notably 'missing' turns a doomed reattach into a proper cold
 * spawn WITH the fresh-path setup. A still-'unknown' answer keeps the bias.
 * Authoritative frozen decisions are returned untouched (no extra probe).
 */
export function reconcileBiasedReattachProbe(
  frozen: SessionProbe | undefined,
  reprobe: () => SessionProbe,
): SessionProbe | undefined {
  if (frozen !== 'unknown') return frozen;
  return reprobe();
}

/** User-facing card shown when {@link decideBackendGate} gates a session. */
export function backendGateUserMessage(backend: BackendType, reason: string): string {
  if (backend === 'tmux' && reason.includes('；hc')) {
    return [
      '⚠️ 本机 tmux 与内置 hc（herdr-core）均不可用，无法启动会话。',
      `原因：${reason}`,
      classifyTmuxProbeFailure(reason) === 'env-denied'
        ? 'tmux 已安装，但容器的 seccomp/沙箱策略禁止 clone3/clone；请放行该系统调用，或修复 hc 后重试。'
        : '请修复 tmux，或允许 botmux 自动准备固定版本的 herdr-core 后重试。',
      `hc 要求 herdr-core >= ${HC_MIN_VERSION.join('.')}；也可用 BOTMUX_HC_BIN 指定一个绝对路径。`,
    ].join('\n');
  }
  if (backend === 'tmux' && classifyTmuxProbeFailure(reason) === 'env-denied') {
    return [
      '⚠️ 本机 tmux 不可用，且无法自动兜底到 hc。',
      `原因：${reason}`,
      '容器的 seccomp/沙箱策略禁止 clone3/clone 进程克隆。请放行该系统调用，或修复内置 hc（herdr-core）后重试。',
    ].join('\n');
  }
  const installHint =
    backend === 'tmux'
      ? '请修复 tmux；botmux 会在 tmux 不可用时自动准备内置 hc（herdr-core）兜底'
      : backend === 'zmx'
        ? '需要 zmx >= 0.7.0（send 不再抢占 client leadership）｜macOS: brew install neurosnap/tap/zmx ｜ Linux: 装官方 release binary ｜ mise: mise use -g github:neurosnap/zmx@latest'
      : backend === 'hc'
        ? `需要 herdr-core >= ${HC_MIN_VERSION.join('.')}，支持 Linux 和 macOS ｜ botmux 会自动释放内嵌版本或下载固定版本到数据目录的 bin/herdr-core ｜ 也可用 BOTMUX_HC_BIN 指定绝对路径`
      : `请确认 ${backend} 已正确安装并可用`;
  return [
    `⚠️ 本机 ${backend} 不可用，无法启动会话。`,
    `原因：${reason}`,
    `请安装/修复后重试 —— ${installHint}`,
  ].join('\n');
}

/**
 * File/read isolation is currently enforced only when Botmux owns the local
 * launch wrapper (PTY, tmux, or hc, whose pane runs tmux's launch file). Herdr,
 * Zellij, and ZMX own/spawn the child
 * outside that bwrap/Seatbelt boundary, so they must fail before backend
 * selection or migration mutates any live resource. Riff is remote and applies
 * its own sandbox; local isolation is intentionally bypassed for it.
 */
export function backendSandboxCompatibilityError(opts: {
  backendType: BackendType;
  cliId?: string;
  platform?: NodeJS.Platform;
  fileSandboxRequested: boolean;
  /** Compatibility input for callers that still model standalone read
   * isolation. The worker passes false because its unified sandbox request
   * already folds in the legacy readIsolation flag on every host. */
  effectiveReadIsolationRequested: boolean;
  /**
   * mojo only: proof-of-remote inputs. `env` / `jwtEnv` are part of the proof, not
   * decoration — the launcher env decides which binary actually runs (see
   * mojoUnprovableEnvKeys), so leaving them out let a redirected launcher pass.
   */
  mojoConfig?: {
    cloud?: boolean;
    localDaemon?: boolean;
    wrapperCli?: string;
    jwtEnv?: string;
    env?: Record<string, string>;
  };
}): string | undefined {
  const isolationRequested =
    opts.fileSandboxRequested || opts.effectiveReadIsolationRequested;
  if (!isolationRequested) return undefined;
  // The Linux file sandboxes hide /tmp and the bootstrap directory, so this
  // runner cannot reach its authenticated control endpoint. Credential-only
  // bwrap keeps them visible and is not a file/read sandbox request here.
  if ((opts.platform ?? process.platform) === 'linux' && isCodexAppCliId(opts.cliId)
    && (opts.backendType === 'tmux' || opts.backendType === 'hc')) {
    return 'codex_app_file_sandbox_unsupported';
  }
  if (
    opts.backendType === 'tmux'
    || opts.backendType === 'hc'
    || opts.backendType === 'riff'
    || opts.backendType === 'remote-runner'
  ) return undefined;
  if (opts.backendType === 'mojo') {
    // A fully-remote mojo session (cloud on, localDaemon off) executes nothing
    // locally, so there is nothing for botmux's local sandbox to confine —
    // same rationale as riff, and blocking it would brick sandbox-enabled bots.
    //
    // But mojo spawns its binary locally every turn, so with cloud off (or
    // localDaemon on) the tools DO touch this host. MojoBackend does not launch
    // that child under the sandbox wrapper, so honouring `sandbox: true` here is
    // impossible — fail CLOSED with an actionable message rather than running
    // unisolated while the user believes they are sandboxed.
    if (isMojoFullyRemote(opts.mojoConfig)) return undefined;
    // Explanation comes from the shared helper, NOT from a copy local to this gate:
    // the mandatory device-isolation path refuses the same sessions and used to
    // give different (and, for an env blocker, unusable) advice. See
    // mojoRemoteProofFailureReason.
    return 'backend "mojo" cannot prove it runs nothing locally, so the local '
      + `sandbox must stay engaged: ${mojoRemoteProofFailureReason(opts.mojoConfig)} `
      + 'Otherwise disable sandbox for this bot';
  }
  return `backend "${opts.backendType}" does not support file/read isolation; `
    + 'use tmux/hc or disable sandbox for this bot';
}

/** Actionable card shown before an incompatible backend/isolation launch fails. */
export function backendSandboxCompatibilityUserMessage(reason: string): string {
  if (reason === 'codex_app_file_sandbox_unsupported') {
    return 'Codex App 暂不支持 Linux 文件沙盒（oncall / scratch）。请关闭 sandbox（包括全局 BOTMUX_SANDBOX 和 legacy readIsolation），或选择支持文件沙盒的 CLI 后重试。';
  }
  return [
    '⚠️ 当前后端无法执行 botmux 的文件沙盒或读隔离，已拒绝启动以避免未隔离运行。',
    `原因：${reason}`,
    '请将该 bot 的 backendType 改为 tmux / hc，或关闭 sandbox（含全局 BOTMUX_SANDBOX）及 legacy readIsolation 后重试。',
  ].join('\n');
}

export interface SelectedSessionBackend {
  backend: SessionBackend;
  isTmuxMode: boolean;
  isPipeMode: boolean;
  /** True for the pty-under-zellij backend. From the worker's POV it behaves
   *  like the non-tmux (pty) path — screenshots via the headless renderer, web
   *  terminal via relay — but it owns a persistent zellij session internally. */
  isZellijMode: boolean;
  persistentSessionName?: string;
  /** Exact resource owned by this Botmux session; persisted by the daemon. */
  persistentBackendTarget?: PersistentBackendTarget;
  isReattach?: boolean;
  /** Set when this spawn creates its deterministic Botmux-owned Herdr session. */
  createdHerdrSessionName?: string;
}

function isSafeTmuxSocketSegment(socketName: string): boolean {
  return socketName.trim() === socketName
    && isValidTmuxSocketName(socketName)
    && !socketName.includes('..');
}

function isScopedTmuxRelayReattach(opts: {
  sessionId: string;
  sessionName: string;
  hasExistingSession?: boolean;
  tmuxSocketName?: string;
  tmuxSocketRoot?: string;
  target?: PersistentBackendTarget;
  witness: NativeStatusRelayWitness;
}): boolean {
  const { target, witness } = opts;
  if (opts.hasExistingSession !== true || target?.backendType !== 'tmux') return false;
  if (target.sessionName !== opts.sessionName) return false;
  if (witness.sessionId !== opts.sessionId) return false;
  if (!witness.route || witness.route.sessionName !== opts.sessionName) return false;

  const rawSocketRoot = target.socketRoot;
  if (typeof rawSocketRoot !== 'string' || rawSocketRoot.length === 0
    || rawSocketRoot.trim() !== rawSocketRoot || !isAbsolute(rawSocketRoot)
    || rawSocketRoot.includes('\0')) {
    return false;
  }
  const resolvedRoot = resolve(rawSocketRoot);
  if (opts.tmuxSocketRoot !== undefined) {
    if (typeof opts.tmuxSocketRoot !== 'string' || opts.tmuxSocketRoot.length === 0
      || opts.tmuxSocketRoot.trim() !== opts.tmuxSocketRoot || !isAbsolute(opts.tmuxSocketRoot)
      || opts.tmuxSocketRoot.includes('\0')) {
      return false;
    }
    if (resolve(opts.tmuxSocketRoot) !== resolvedRoot) return false;
  }

  const targetSocketName = target.socketName ?? undefined;
  const callerSocketName = opts.tmuxSocketName ?? undefined;
  if (targetSocketName !== callerSocketName) return false;
  if (targetSocketName !== undefined && !isSafeTmuxSocketSegment(targetSocketName)) return false;

  const rawSocketPath = witness.route.socketPath;
  if (typeof rawSocketPath !== 'string' || rawSocketPath.length === 0
    || rawSocketPath.trim() !== rawSocketPath || !isAbsolute(rawSocketPath)
    || rawSocketPath.includes('\0')) {
    return false;
  }
  const resolvedSocketPath = resolve(rawSocketPath);
  const rel = relative(resolvedRoot, resolvedSocketPath);
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || rel.startsWith('../') || isAbsolute(rel)) {
    return false;
  }

  const expectedSocketBasename = targetSocketName ?? 'default';
  return basename(resolvedSocketPath) === expectedSocketBasename;
}

export function selectSessionBackend(opts: {
  sessionId: string;
  backendType: BackendType;
  backendConfig?: RiffBackendConfig | EffectiveMojoConfig | RemoteRunnerConfig | HerdrBackendConfig;
  herdrConfig?: HerdrBackendConfig;
  /** Bot `herdrIdlePollMaxMs`; independent of placement and `chatTypes`. */
  herdrIdlePollMaxMs?: number;
  hcHerdrTabTitle?: string;
  remoteBackendState?: RemoteRunnerBackendState;
  /** Canonical local ownership boundary used to keep machine-wide Herdr agent
   * names distinct across independent Botmux data roots/checkouts. */
  herdrOwnershipScope?: string;
  /** Migration compatibility for sessions previously placed in a shared user host. */
  reuseRecordedHerdrTarget?: boolean;
  persistentBackendTarget?: PersistentBackendTarget;
  hasExistingSession?: boolean;
  /** tmux server for the managed session (undefined = default server). */
  tmuxSocketName?: string;
  /** Absolute root selected by a strict worker; persisted for daemon -S control. */
  tmuxSocketRoot?: string;
  /** Already verified by the worker for this exact managed reattachment. */
  nativeStatusRelayWitness?: NativeStatusRelayWitness;
  /** Host-persistent journal for fail-closed ZMX composer recovery. */
  zmxRecoveryStateDir?: string;
}): SelectedSessionBackend {
  if (opts.backendType === 'remote-runner') {
    return {
      backend: new RemoteRunnerBackend(
        (opts.backendConfig ?? {}) as RemoteRunnerConfig,
        opts.sessionId,
        opts.remoteBackendState,
      ),
      isTmuxMode: false,
      isPipeMode: false,
      isZellijMode: false,
    };
  }

  if (opts.backendType === 'mojo') {
    // Unlike riff, an absent config is FINE: every mojo field is optional and
    // the bare `mojo` binary on PATH with an ambient login is a valid setup.
    return {
      backend: new MojoBackend(
        (opts.backendConfig ?? {}) as EffectiveMojoConfig,
        opts.sessionId,
      ),
      isTmuxMode: false,
      isPipeMode: false,
      isZellijMode: false,
    };
  }

  if (opts.backendType === 'riff') {
    const riffConfig = opts.backendConfig as RiffBackendConfig | undefined;
    if (!riffConfig || typeof riffConfig.baseUrl !== 'string' || riffConfig.baseUrl.trim().length === 0) {
      throw new Error('riff backend requires backendConfig (non-empty baseUrl)');
    }
    return {
      backend: new RiffBackend(riffConfig, opts.sessionId),
      isTmuxMode: false,
      isPipeMode: false,
      isZellijMode: false,
    };
  }

  if (opts.backendType === 'zmx') {
    const recorded = opts.persistentBackendTarget?.backendType === 'zmx'
      ? opts.persistentBackendTarget : undefined;
    const recordedSessionName = typeof recorded?.sessionName === 'string' ? recorded.sessionName.trim() : '';
    const recordedSocketDir = typeof recorded?.socketDir === 'string' ? recorded.socketDir.trim() : '';
    const sessionName = recordedSessionName || ZmxBackend.sessionName(opts.sessionId);
    const socketDir = recordedSocketDir || resolveZmxSocketDir();
    const reattach = opts.hasExistingSession ?? ZmxBackend.hasSession(sessionName, zmxEnv(process.env, socketDir));
    return {
      backend: new ZmxBackend(sessionName, {
        ownsSession: true,
        isReattach: reattach,
        sessionId: opts.sessionId,
        recoveryStateDir: opts.zmxRecoveryStateDir,
        socketDir,
      }),
      isTmuxMode: false,
      // ZMX is observed out-of-band (`zmx tail`) and driven independently
      // (`zmx send`), matching the worker's pipe-backend data path rather than
      // a bidirectional PTY attach client.
      isPipeMode: true,
      isZellijMode: false,
      persistentSessionName: sessionName,
      persistentBackendTarget: { backendType: 'zmx', sessionName, socketDir },
      isReattach: reattach,
    };
  }

  if (opts.backendType === 'zellij') {
    const sessionName = ZellijBackend.sessionName(opts.sessionId);
    // Prefer the caller's frozen existence decision when supplied: the worker
    // resolves a tri-state probe once (biasing an indeterminate answer toward
    // "reattach", since a live pane is more authoritative than a load-timed-out
    // probe — the same asymmetry decideBackendGate uses) and refreshes it to
    // "gone" after any teardown, so a post-kill re-selection cold-spawns rather
    // than reattaching to what it just removed. A bare live `hasSession()`
    // cannot tell those two call sites apart, so only fall back to it when no
    // decision was threaded in (default callers / unit tests).
    const reattach = opts.hasExistingSession ?? ZellijBackend.hasSession(sessionName);
    // A threaded-in decision is authoritative — tell the backend to honour it
    // verbatim and skip spawn()'s `|| hasSession()` self-heal, which would
    // otherwise re-probe and could reattach to a pane a teardown gate just
    // removed. Default callers (no decision) keep the self-heal via 'auto'.
    const reattachDecision = opts.hasExistingSession === undefined ? 'auto' : 'frozen';
    return {
      backend: new ZellijBackend(sessionName, { ownsSession: true, isReattach: reattach, reattachDecision }),
      isTmuxMode: false,
      isPipeMode: false,
      isZellijMode: true,
      persistentSessionName: sessionName,
      persistentBackendTarget: { backendType: 'zellij', sessionName },
      isReattach: reattach,
    };
  }

  if (opts.backendType === 'herdr') {
    const ownedSessionName = HerdrBackend.sessionName(opts.sessionId);
    // The caller has already applied chatTypes (herdrConfigForSession); never
    // re-derive placement from backendConfig, or an excluded session would get
    // it back.
    const herdrCfg = opts.herdrConfig;
    const configuredSession = herdrCfg?.sessionName?.trim();
    const isCustomSession = Boolean(configuredSession && configuredSession !== HerdrBackend.managedSessionName());
    const hostSessionName = configuredSession || HerdrBackend.managedSessionName();
    const placement = herdrCfg ? { herdrConfig: herdrCfg, isCustomHost: isCustomSession } : {};
    const pollCap = opts.herdrIdlePollMaxMs !== undefined ? { idlePollMaxMs: opts.herdrIdlePollMaxMs } : {};
    // A restarted worker must reattach to the SAME shared host selected by the
    // prior generation. Re-selecting from UI current/default state could pick a
    // different workspace, start a duplicate CLI there, and orphan
    // the still-live managed agent in the recorded host. Isolation/MCP callers
    // explicitly disable shared reuse, so they intentionally ignore this stamp
    // and converge back to the machine-wide Botmux-managed session.
    const recorded = opts.reuseRecordedHerdrTarget === false
      ? undefined
      : recordedHerdrTarget(opts.persistentBackendTarget);
    if (recorded) {
      const hostProbe = HerdrBackend.probeSession(recorded.sessionName);
      if (hostProbe === 'unknown') {
        throw new Error(`recorded herdr session ${recorded.sessionName} probe inconclusive`);
      }
      if (hostProbe === 'exists') {
        const agentProbe = HerdrBackend.probeAgent(recorded.sessionName, recorded.agentName);
        if (agentProbe === 'unknown') {
          throw new Error(`recorded herdr agent ${recorded.sessionName}/${recorded.agentName} probe inconclusive`);
        }
        const reattach = agentProbe === 'exists';
        return {
          backend: new HerdrBackend(recorded.sessionName, {
            agentName: recorded.agentName,
            isReattach: reattach,
            ownsSession: false,
            ownsAgent: true,
            // A replacement started in the configured host keeps its Tab/split
            // placement instead of falling back to a new workspace.
            ...(recorded.sessionName === hostSessionName ? placement : {}),
            ...pollCap,
          }),
          isTmuxMode: false,
          isPipeMode: true,
          isZellijMode: false,
          persistentSessionName: recorded.sessionName,
          persistentBackendTarget: recorded,
          isReattach: reattach,
        };
      }
    }

    if (opts.reuseRecordedHerdrTarget === false) {
      // A legacy exclusive `bmx-<sid8>` host was created before sandbox/MCP
      // incarnation identity became part of Herdr placement. Reattaching it
      // would silently keep the old, differently-configured CLI alive. The
      // 8-character address is also too weak to authorize automatic teardown
      // across data roots, so require an explicit close when it still exists.
      const legacyProbe = HerdrBackend.probeSession(ownedSessionName);
      if (legacyProbe === 'unknown') {
        throw new Error(
          `legacy herdr session ${ownedSessionName} probe inconclusive; `
          + 'refusing isolation/MCP migration',
        );
      }
      if (legacyProbe === 'exists') {
        throw new Error(
          `legacy herdr session ${ownedSessionName} is still live; `
          + 'close it explicitly before enabling isolation or MCP',
        );
      }
    } else {
      // Owned isolation/MCP host. The reattach decision must be AGENT-precise, not
      // session-level: herdr can keep a live host session whose `botmux` agent row
      // has disappeared (killSession's own comment records that session dir, agent
      // metadata and process state diverge). Predicting reattach from the SESSION
      // alone would, when the agent is gone, make HerdrBackend.spawn's frozen
      // reattach guard throw every launch (kill-loop) — and the worker would have
      // skipped the cold-path setup (PENDING proof + credential-only wrapper, gated
      // on !willReattachPersistent), so a silent fresh-start would run UNWRAPPED.
      //
      // Use TRI-STATE probes (never `hasSession && hasAgent` — those collapse
      // `unknown` to false and re-introduce fail-open). Table:
      //   host unknown                     → refuse (no kill, no spawn)
      //   host missing                     → fall through to the shared-host cold path
      //   host exists, agent unknown       → refuse
      //   host exists, agent exists        → reattach the same owned host
      //   host exists, agent missing       → COLD start IN the same owned host
      //                                      (isReattach:false → worker writes
      //                                      PENDING + assembles the wrapper, then
      //                                      Herdr `agent start`s a new generation);
      //                                      no teardown of the still-live host.
      const ownedAgentName = HerdrBackend.defaultAgentName();
      const hostProbe = HerdrBackend.probeSession(ownedSessionName);
      if (hostProbe === 'unknown') {
        throw new Error(
          `owned herdr session ${ownedSessionName} probe inconclusive; `
          + 'refusing isolation/MCP reattach-vs-fresh decision',
        );
      }
      if (hostProbe === 'exists') {
        const agentProbe = HerdrBackend.probeAgent(ownedSessionName, ownedAgentName);
        if (agentProbe === 'unknown') {
          throw new Error(
            `owned herdr agent ${ownedAgentName} in ${ownedSessionName} probe inconclusive; `
            + 'refusing isolation/MCP reattach-vs-fresh decision',
          );
        }
        const agentLive = agentProbe === 'exists';
        return {
          backend: new HerdrBackend(ownedSessionName, {
            // agent missing on a live host → in-place cold start (create the agent,
            // NOT the session, which already exists).
            isReattach: agentLive,
            ...pollCap,
          }),
          isTmuxMode: false,
          isPipeMode: true,
          isZellijMode: false,
          persistentSessionName: ownedSessionName,
          persistentBackendTarget: { backendType: 'herdr', sessionName: ownedSessionName },
          isReattach: agentLive,
        };
      }
      // host missing → fall through to the shared-host cold path below.
    }

    // Every fresh agent actively launched by this machine's Botmux shares the
    // configured Herdr host (defaults to the reserved `botmux` session),
    // regardless of which Lark bot, dashboard, or other Botmux entry point
    // requested it. Topics remain isolated as distinct managed agents/panes.
    // /adopt stays bound to its explicit user session.
    const agentName = managedHerdrAgentName(opts.sessionId, opts.herdrOwnershipScope);
    const hostExists = HerdrBackend.hasSession(hostSessionName);
    const reattach = hostExists && HerdrBackend.hasAgent(hostSessionName, agentName);

    if (isCustomSession && !hostExists && !reattach) {
      throw new Error(`herdr session "${hostSessionName}" is not running; please start it or check your herdr.sessionName configuration`);
    }

    return {
      backend: new HerdrBackend(hostSessionName, {
        createSession: !hostExists && !isCustomSession,
        agentName,
        isReattach: reattach,
        ownsSession: false,
        ownsAgent: true,
        ...placement,
        ...pollCap,
      }),
      isTmuxMode: false,
      isPipeMode: true,
      isZellijMode: false,
      persistentSessionName: hostSessionName,
      persistentBackendTarget: { backendType: 'herdr', sessionName: hostSessionName, agentName },
      isReattach: reattach,
      createdHerdrSessionName: hostExists || isCustomSession ? undefined : hostSessionName,
    };
  }

  if (opts.backendType === 'hc') {
    // The worker freezes the target at its gate (resolveHcBackendGate); default
    // callers get this env's core.
    const target: HcTarget = recordedHcTarget(opts.persistentBackendTarget) ?? {
      backendType: 'hc',
      sessionName: hcTerminalName(opts.sessionId),
      ...hcCoreAddress(hcCorePaths(process.env)),
    };
    let reattach: boolean;
    if (opts.hasExistingSession !== undefined) {
      reattach = opts.hasExistingSession;
    } else {
      const probe = probeHcTerminal(target);
      if (probe === 'unknown') {
        throw new Error(
          `hc terminal ${target.sessionName} probe inconclusive; `
          + 'refusing to cold-start over a possibly live terminal',
        );
      }
      reattach = probe === 'exists';
    }
    return {
      backend: new HcBackend(target, {
        sessionId: opts.sessionId,
        isReattach: reattach,
        herdrTabTitle: opts.hcHerdrTabTitle,
      }),
      isTmuxMode: false,
      // Observed through its own attach stream and driven by AUTOMATIC_INPUT
      // frames: the shared relay, never per-client `tmux attach`.
      isPipeMode: true,
      isZellijMode: false,
      persistentSessionName: target.sessionName,
      persistentBackendTarget: target,
      isReattach: reattach,
    };
  }

  if (opts.backendType !== 'tmux') {
    throw new Error(`不支持的会话后端：${JSON.stringify(opts.backendType)}`);
  }

  const sessionName = TmuxBackend.sessionName(opts.sessionId);
  const socketName = opts.tmuxSocketName;
  const witness = opts.nativeStatusRelayWitness;
  if (witness) {
    const target = opts.persistentBackendTarget;
    if (!target || !isScopedTmuxRelayReattach({
      sessionId: opts.sessionId,
      sessionName,
      hasExistingSession: opts.hasExistingSession,
      tmuxSocketName: socketName,
      tmuxSocketRoot: opts.tmuxSocketRoot,
      target,
      witness,
    })) {
      throw new Error('Refusing unscoped native tmux relay reattachment');
    }
    return {
      backend: new TmuxPipeBackend(sessionName, { ownsSession: true, isReattach: true, socketName, nativeStatusRelayWitness: witness }),
      isTmuxMode: true,
      isPipeMode: true,
      isZellijMode: false,
      persistentSessionName: sessionName,
      persistentBackendTarget: target,
      isReattach: true,
    };
  }
  // Default-server targets keep the historical shape (no socketName key).
  const persistentBackendTarget: PersistentBackendTarget = socketName === undefined
    ? { backendType: 'tmux', sessionName, ...(opts.tmuxSocketRoot !== undefined ? { socketRoot: opts.tmuxSocketRoot } : {}) }
    : { backendType: 'tmux', sessionName, socketName, ...(opts.tmuxSocketRoot !== undefined ? { socketRoot: opts.tmuxSocketRoot } : {}) };
  // Prefer the worker's frozen decision (tri-state probe resolved once at the
  // gate, biased toward reattach on 'unknown', refreshed to 'missing' after any
  // teardown) so the gate, the pre-spawn fresh/reattach setup and the backend
  // all agree. Default callers without a decision keep the live boolean probe.
  if (opts.hasExistingSession ?? TmuxBackend.hasSession(sessionName, socketName)) {
    return {
      backend: new TmuxPipeBackend(sessionName, { ownsSession: true, isReattach: true, socketName }),
      isTmuxMode: true,
      isPipeMode: true,
      isZellijMode: false,
      persistentSessionName: sessionName,
      persistentBackendTarget,
      isReattach: true,
    };
  }

  return {
    backend: new TmuxPipeBackend(sessionName, { createSession: true, ownsSession: true, socketName }),
    isTmuxMode: true,
    isPipeMode: true,
    isZellijMode: false,
    persistentSessionName: sessionName,
    persistentBackendTarget,
    isReattach: false,
  };
}
