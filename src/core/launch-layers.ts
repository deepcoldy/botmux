import { isCurrentNativeRelayArgv, isNativeRelayWitnessArgv, isProgramStatusRelayArgv } from './program-status-relay-launch.js';
import { isNativeStatusRelayProcess } from './native-program-status-relay.js';
import { getChildPids, readCmdline, readComm } from './session-discovery.js';
import { isZombieProcess, sessionScopePayloadPid } from './session-scope.js';

/** A launch layer botmux itself puts between a pane process and the CLI. */
export type BotmuxLaunchLayer = 'program-status-relay' | 'session-scope';

export interface LaunchLayerProbes {
  readCmdline: (pid: number) => string[];
  childrenOf: (pid: number) => number[];
  commOf: (pid: number) => string | undefined;
  /** An exited, unreaped child (see {@link isZombieProcess}). */
  isZombie: (pid: number) => boolean;
  /** Native relays need exact mapped-image evidence beyond their cmdline. */
  isNativeStatusRelay: (pid: number) => boolean;
  /** The session-scope supervisor's payload pid, or `pid` itself when `pid` is
   *  not that supervisor (see {@link sessionScopePayloadPid}). */
  scopePayloadOf: (pid: number) => number;
}

const DEFAULT_PROBES: LaunchLayerProbes = {
  readCmdline,
  childrenOf: getChildPids,
  commOf: readComm,
  isZombie: pid => isZombieProcess(pid),
  isNativeStatusRelay: isNativeStatusRelayProcess,
  scopePayloadOf: pid => sessionScopePayloadPid(pid),
};

/** macOS ps prints this for an exited, unreaped process; there is no /proc for
 *  {@link isZombieProcess} to read. */
const DARWIN_ZOMBIE_COMM = '<defunct>';

export interface UnwrappedLaunchLayers {
  /** Deepest pid reached: the CLI, or a wrapperCli launcher in front of it. */
  pid: number;
  /** Layers unwrapped so far, outermost first. */
  layers: BotmuxLaunchLayer[];
  /** Every pid from the pane down to `pid`, inclusive. */
  chain: number[];
  /** The reserved native argv was observed. Unverified panes may not supply a CLI PID. */
  nativeRelay?: 'verified' | 'unverified';
}

export function canBindDeferredRelayPayload(resolved: UnwrappedLaunchLayers, sawNative: boolean, expectedLayers: number): boolean {
  return resolved.nativeRelay !== 'unverified' && (!sawNative || resolved.nativeRelay === 'verified')
    && resolved.layers.includes('program-status-relay') && resolved.layers.length >= expectedLayers;
}

/**
 * Unwrap the launch layers botmux put in front of the CLI. Their order is
 * fixed by how the worker builds the pane command:
 *
 *   pane = [program-status relay] → [session-scope supervisor sh] → payload
 *
 * The relay stays outermost: its launch shim is a shell script with `$VAR`
 * references, which systemd-run would expand. Each layer is recognised only by
 * its exact argv and must have exactly one child (the relay's transient `stty`
 * and children that have exited, reaped or not, do not count); anything else ends the walk
 * where it is. So a layer that has
 * not forked or exec'd yet stops the walk short — callers that launched it poll
 * until `layers` holds everything they launched.
 *
 * `relay`: whether the pane may be a relay at all (a tmux pane, or one this
 * spawn launched behind it). Any other backend never runs one, whatever its
 * argv looks like.
 */
export function unwrapBotmuxLaunchLayers(
  panePid: number,
  opts: { relay: boolean; probes?: Partial<LaunchLayerProbes> },
): UnwrappedLaunchLayers {
  const probes = { ...DEFAULT_PROBES, ...opts.probes };
  const layers: BotmuxLaunchLayer[] = [];
  const chain = [panePid];
  let pid = panePid;
  const argv = opts.relay ? probes.readCmdline(pid) : [];
  const native = isNativeRelayWitnessArgv(argv);
  if (native && (!isCurrentNativeRelayArgv(argv) || !probes.isNativeStatusRelay(pid))) {
    return { pid, layers, chain, nativeRelay: 'unverified' };
  }
  const nativeEvidence = native ? { nativeRelay: 'verified' as const } : {};
  if (native || (opts.relay && isProgramStatusRelayArgv(argv))) {
    // An unreaped zombie is no payload: the pane's login shell may have left
    // one (a backgrounded rc hook) before it exec'd into the relay. Neither is
    // a child that was gone by the time its name was read: the relay's `stty`
    // lives a few milliseconds, less than the process listing that found it.
    const children = probes.childrenOf(pid).filter(child => {
      const comm = probes.commOf(child);
      return comm !== undefined && comm !== 'stty' && comm !== DARWIN_ZOMBIE_COMM && !probes.isZombie(child);
    });
    if (children.length !== 1) return { pid, layers, chain, ...nativeEvidence };
    pid = children[0];
    layers.push('program-status-relay');
    chain.push(pid);
  }
  const payload = probes.scopePayloadOf(pid);
  if (payload !== pid) {
    pid = payload;
    layers.push('session-scope');
    chain.push(pid);
  }
  return { pid, layers, chain, ...nativeEvidence };
}
