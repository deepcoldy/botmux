import { execFileSync } from 'node:child_process';
import { isAbsolute, normalize } from 'node:path';
import { normaliseTmuxSocketName } from '../adapters/backend/tmux-socket.js';
import { tmuxSocketPathIn } from '../adapters/backend/tmux-socket-root.js';
import type { PersistentBackendTarget } from '../adapters/backend/types.js';
import { parseTmuxVersion, tmuxEnv, tmuxVersionAtLeast } from '../setup/ensure-tmux.js';
import type { NativeStatusRelayWitness } from '../types.js';
import { isLinuxZombie, readLinuxBootIdentity, readProcessStartIdentity } from '../utils/process-identity.js';
import {
  isCurrentNativeStatusRelayImage,
  readNativeStatusRelayImageIdentity,
  type NativeStatusRelayImageIdentity,
} from './native-program-status-relay.js';
import type { ProgramStatusRelayLaunchReceipt } from './program-status-relay-launch.js';

type Route = NativeStatusRelayWitness['route'];
type WitnessOwner = { larkAppId: string; sessionId: string; target?: PersistentBackendTarget };
export type CreatedNativeRelayPane = {
  serverPid: number;
  sessionId: string;
  paneId: string;
  panePid: number;
};

const bootIdPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const sha256Pattern = /^[0-9a-f]{64}$/;
const positiveDecimal = /^[1-9]\d{0,19}$/;
const unsignedDecimal = /^(?:0|[1-9]\d{0,19})$/;
const tmuxSessionIdPattern = /^\$\d{1,10}$/;
const tmuxPaneIdPattern = /^%\d{1,10}$/;
// tmux can replace control characters in display-message formats with `_`
// under a different locale. Use printable separators and keep the socket
// path as a single suffix so it can contain the separator itself.
const paneFormat = '#{pane_dead}|#{pane_pid}|#{pane_id}|#{pid}|#{session_id}|#{session_name}|#{version}|#{socket_path}';

function isStringMatching(value: unknown, pattern: RegExp): value is string {
  return typeof value === 'string' && pattern.test(value);
}

function isPid(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 1;
}

function hasExactFields(value: unknown, fields: readonly string[]): boolean {
  return !!value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).length === fields.length
    && fields.every(field => Object.hasOwn(value, field));
}

export function nativeStatusRelayWitnessSocket(target?: PersistentBackendTarget): string | undefined {
  if (target?.backendType !== 'tmux' || !/^[a-zA-Z0-9_-]{1,128}$/.test(target.sessionName)
    || !target.socketRoot || !isAbsolute(target.socketRoot) || normalize(target.socketRoot) !== target.socketRoot) return undefined;
  try {
    const uid = process.getuid?.();
    if (uid === undefined) return undefined;
    // The Worker recorded the resolved root at launch. Re-resolving it here
    // could silently consult /tmp (or a different symlink target) after a move.
    const socket = tmuxSocketPathIn(target.socketRoot, uid, normaliseTmuxSocketName(target.socketName));
    return socket === normalize(socket) && !/[\u0000-\u001f\u007f]/.test(socket) ? socket : undefined;
  } catch {
    return undefined;
  }
}

/** Scope untrusted durable/IPC data before it can select a tmux route. */
export function nativeStatusRelayWitnessMatchesTarget(
  witness: unknown,
  owner: WitnessOwner,
): witness is NativeStatusRelayWitness {
  if (owner.target?.backendType !== 'tmux'
    || !hasExactFields(witness, ['version', 'larkAppId', 'sessionId', 'bootId', 'route', 'relay'])) return false;
  const candidate = witness as Partial<NativeStatusRelayWitness>;
  const route = candidate.route;
  const relay = candidate.relay;
  const socketPath = nativeStatusRelayWitnessSocket(owner.target);
  return candidate.version === 1 && candidate.larkAppId === owner.larkAppId && candidate.sessionId === owner.sessionId
    && isStringMatching(candidate.bootId, bootIdPattern)
    && !!route && hasExactFields(route, ['socketPath', 'sessionName', 'sessionId', 'paneId', 'serverPid', 'serverStartTicks'])
    && route.socketPath === socketPath && !!socketPath && route.sessionName === owner.target.sessionName
    && isStringMatching(route.sessionId, tmuxSessionIdPattern) && isStringMatching(route.paneId, tmuxPaneIdPattern)
    && isPid(route.serverPid) && isStringMatching(route.serverStartTicks, positiveDecimal)
    && !!relay && hasExactFields(relay, ['pid', 'startTicks', 'device', 'inode', 'sha256', 'launchPlanDigest', 'launchNonceDigest'])
    && isPid(relay.pid) && isStringMatching(relay.startTicks, positiveDecimal)
    && isStringMatching(relay.device, unsignedDecimal) && isStringMatching(relay.inode, positiveDecimal)
    && isStringMatching(relay.sha256, sha256Pattern) && isStringMatching(relay.launchPlanDigest, sha256Pattern)
    && isStringMatching(relay.launchNonceDigest, sha256Pattern);
}

function sameRelay(left: NativeStatusRelayImageIdentity | undefined, right: NativeStatusRelayImageIdentity): boolean {
  return left !== undefined && left.pid === right.pid && left.startTicks === right.startTicks
    && left.device === right.device && left.inode === right.inode && left.sha256 === right.sha256
    && left.launchPlanDigest === right.launchPlanDigest && left.launchNonceDigest === right.launchNonceDigest;
}

function readPane(
  socketPath: string,
  paneId: string,
  expectedDead: 0 | 1 = 0,
): { route: Omit<Route, 'serverStartTicks'>; pid: number } | undefined {
  if (!tmuxPaneIdPattern.test(paneId)) return undefined;
  try {
    // Force UTF-8 for the reported path even when the worker inherits LC_ALL=C.
    const out = execFileSync('tmux', ['-u', '-S', socketPath, 'display-message', '-p', '-t', paneId, paneFormat], {
      encoding: 'utf8', env: tmuxEnv(), stdio: ['ignore', 'pipe', 'ignore'], timeout: 800, maxBuffer: 4096,
    }).replace(/\r?\n$/, '');
    const socketSuffix = `|${socketPath}`;
    if (!out.endsWith(socketSuffix)) return undefined;
    const fields = out.slice(0, -socketSuffix.length).split('|');
    if (fields.length !== 7) return undefined;
    const [dead, reportedPid, reportedPane, serverPidText, sessionId, sessionName, version] = fields;
    // A retained corpse can have pane_pid=0. Keep that distinction out of the
    // live proof, and let the retired verifier decide whether zero is safe.
    const pidText = expectedDead === 1 && reportedPid === '' ? '0' : reportedPid;
    if (dead !== String(expectedDead) || reportedPane !== paneId || !tmuxSessionIdPattern.test(sessionId)
      || !unsignedDecimal.test(pidText) || !positiveDecimal.test(serverPidText)
      || !tmuxVersionAtLeast(parseTmuxVersion(version), 3, 2)) return undefined;
    const pid = Number(pidText);
    const serverPid = Number(serverPidText);
    if (!Number.isSafeInteger(pid) || pid < 0 || (expectedDead === 0 && !isPid(pid)) || !isPid(serverPid)) return undefined;
    return { route: { socketPath, sessionName, sessionId, paneId, serverPid }, pid };
  } catch {
    return undefined;
  }
}

/** Publish only a freshly-created pane bound to this worker's launch plan. */
export function captureNativeStatusRelayWitness(
  owner: WitnessOwner,
  created: CreatedNativeRelayPane,
  launch: ProgramStatusRelayLaunchReceipt,
): NativeStatusRelayWitness | undefined {
  const socketPath = nativeStatusRelayWitnessSocket(owner.target);
  if (!socketPath || owner.target?.backendType !== 'tmux') return undefined;
  const bootId = readLinuxBootIdentity();
  const serverStartTicks = readProcessStartIdentity(created.serverPid);
  if (!bootId || !serverStartTicks) return undefined;
  const pane = readPane(socketPath, created.paneId);
  if (!pane || pane.pid !== created.panePid || pane.route.serverPid !== created.serverPid
    || pane.route.sessionId !== created.sessionId || pane.route.sessionName !== owner.target.sessionName) return undefined;
  const relay = readNativeStatusRelayImageIdentity(pane.pid);
  if (!relay || !isCurrentNativeStatusRelayImage(relay) || relay.launchPlanDigest !== launch.launchPlanDigest
    || relay.launchNonceDigest !== launch.launchNonceDigest
    || readProcessStartIdentity(created.serverPid) !== serverStartTicks) return undefined;
  return {
    version: 1, larkAppId: owner.larkAppId, sessionId: owner.sessionId, bootId,
    route: { ...pane.route, serverStartTicks }, relay,
  };
}

/** The tmux server incarnation is still the one that created the witness. */
export function nativeStatusRelayWitnessServerStillLive(witness: NativeStatusRelayWitness): boolean {
  return readLinuxBootIdentity() === witness.bootId
    && readProcessStartIdentity(witness.route.serverPid) === witness.route.serverStartTicks
    && !isLinuxZombie(witness.route.serverPid);
}

/** Cheap birth guard for an already-validated exact pane. No tmux subprocess. */
export function nativeStatusRelayWitnessStillLive(witness: NativeStatusRelayWitness): boolean {
  return nativeStatusRelayWitnessServerStillLive(witness)
    && readProcessStartIdentity(witness.relay.pid) === witness.relay.startTicks
    && !isLinuxZombie(witness.relay.pid);
}

/** A negative read alone cannot retire an observation. Prove that the relay's
 * incarnation has ended before allowing another launch to supersede it. */
export function nativeStatusRelayProcessRetired(witness: NativeStatusRelayWitness): boolean {
  const bootId = readLinuxBootIdentity();
  if (!bootId) return false;
  if (bootId !== witness.bootId) return true;
  const birth = readProcessStartIdentity(witness.relay.pid);
  if (birth) return birth !== witness.relay.startTicks || isLinuxZombie(witness.relay.pid);
  try {
    process.kill(witness.relay.pid, 0);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
  return false;
}

/** Prove the retained tmux corpse left by THIS witness. A dead pane cannot
 * supply a mapped image, so retirement replaces that half of the live proof.
 * The queue built from this result must separately require pane_dead=1. */
export function verifyRetiredNativeStatusRelayWitness(
  witness: unknown,
  owner: WitnessOwner,
): witness is NativeStatusRelayWitness {
  if (!nativeStatusRelayWitnessMatchesTarget(witness, owner)
    || !nativeStatusRelayWitnessServerStillLive(witness)
    || !nativeStatusRelayProcessRetired(witness)) return false;
  const { route, relay } = witness;
  const corpse = readPane(route.socketPath, route.paneId, 1);
  if (!corpse || (corpse.pid !== 0 && corpse.pid !== relay.pid)
    || corpse.route.serverPid !== route.serverPid || corpse.route.sessionId !== route.sessionId
    || corpse.route.sessionName !== route.sessionName) return false;
  return nativeStatusRelayWitnessServerStillLive(witness) && nativeStatusRelayProcessRetired(witness);
}

/** Re-prove a persisted route and mapped image before adopting it. */
export function verifyNativeStatusRelayWitness(
  witness: unknown,
  owner: WitnessOwner,
): witness is NativeStatusRelayWitness {
  if (!nativeStatusRelayWitnessMatchesTarget(witness, owner) || !nativeStatusRelayWitnessStillLive(witness)) return false;
  const { route, relay } = witness;
  const live = readPane(route.socketPath, route.paneId);
  return !!live && live.pid === relay.pid && live.route.serverPid === route.serverPid
    && live.route.sessionId === route.sessionId && live.route.sessionName === route.sessionName
    && sameRelay(readNativeStatusRelayImageIdentity(relay.pid), relay) && nativeStatusRelayWitnessStillLive(witness);
}
