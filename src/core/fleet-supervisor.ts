/**
 * Fleet supervisor — LIVE layer (owns spawn/kill/fs/timers). Replaces pm2's God
 * daemon for the multi-bot fleet. One `FleetSupervisor` process (the `__supervisor`
 * entry) spawns each bot's daemon as a `__daemon` child, monitors exits, and
 * applies the pure policy decisions (restart-with-backoff / stop). All
 * state goes through fleet-state-store (atomic + locked). Boot persistence stays
 * with systemd/launchd, which re-run `botmux start`.
 *
 * Safety decisions (graceful-exit, max_restarts, projection identity, idempotent
 * start, generation addressing) come from fleet-supervisor-policy — this layer
 * only does the I/O the policy tells it to.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { feedbackMaintenanceActive } from '../services/feedback-maintenance.js';
import { resolveBotmuxDataDir } from './data-dir.js';
import { closeSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { resolveBotStartSlot, type BotStartSlotResolution } from './bot-entry-disabled.js';
import { botProcessName } from '../setup/bot-config-editor.js';
import { openRotatedAppendLog } from '../utils/log-rotate.js';
import { isStandaloneBinary, resolveEntrySpawn, type BotmuxEntry } from './self-spawn.js';
import { scrubExternalMemberEnv } from '../utils/child-env.js';
import { externalParentEnv, type ExternalEnvInheritance } from './external-member-env.js';
import { scrubSessionTempEnv } from './session-temp.js';
import {
  canFleetIdentityProvePidReuse,
  isLinuxZombie,
  readFleetDurableProcessIdentity,
} from '../utils/process-identity.js';
import { pidNotProvablyGone } from '../utils/process-alive.js';
import {
  builtinFleetEntryMatches,
  inspectFleetProcess,
  inspectSupervisorState,
  fleetProcessIdentityRuntime,
  signalAttestedFleetProcess,
  type FleetProcessIdentityRuntime,
  type FleetProcessInspection,
} from './fleet-process-identity.js';
import {
  isLegacyDingtalkFleetMemberName,
  legacyDingtalkFleetCommandEvidenceMatches,
  legacyDingtalkFleetRetirementSpec,
} from './legacy-dingtalk-fleet.js';
import {
  decideCrashExit,
  decideExternalPolicyExit,
  freshProc,
  planStart,
  statusForDeadProcAtStart,
  DEFAULT_RESTART_POLICY,
  FLEET_GRACEFUL_EXIT_CODE,
  type ExternalRestartPolicy,
  type FleetProcState,
  type FleetState,
  type RestartPolicy,
  type ChildExit,
} from './fleet-supervisor-policy.js';
import { mutateFleetState, readFleetState } from './fleet-state-store.js';
import {
  acknowledgeFleetCommand,
  isFleetMemberCommandOp,
  readFleetCommands,
  type FleetCommand,
  type FleetCommandResult,
  type FleetMemberCommandOp,
} from './fleet-command-queue.js';
import { FLEET_DAEMON_KILL_TIMEOUT_MS } from './shutdown-budgets.js';

/**
 * A set of members resolved from a source that can change while the supervisor
 * runs (today: the WeCom connections and their desired state). Only group
 * members are addressable by `start-member` / `stop-member`, and only they are
 * added or removed by {@link FleetSupervisor.reconcileGroup}.
 */
export type FleetMemberGroup = 'wecom';

export const FLEET_MEMBER_GROUPS: readonly FleetMemberGroup[] = ['wecom'];

/** Delay between cold-start spawns when the fleet boots more than
 *  {@link START_STAGGER_MIN} bots at once. See `start()` for why. */
const START_STAGGER_MS = 25;
/** At or below this many bots to start, `start()` stays fully synchronous. */
const START_STAGGER_MIN = 8;

/**
 * The recorded intent behind one group member (today: a WeCom connection's
 * desired-state record), as of the resolution that carries it.
 */
export interface FleetMemberIntent {
  desired: 'running' | 'stopped';
  /** When it was recorded (epoch ms, the writer's wall clock). */
  recordedAt: number;
  /** Recorded by the member's own process (a stop it decided on itself), not by a person. */
  automatic: boolean;
}

/** One fresh resolution of a group. */
export interface FleetGroupResolution {
  /** Members that should exist now (every spec carries `group` and `external`). */
  members: readonly FleetBotSpec[];
  /** Names whose source could not be read this time: neither started nor
   *  removed by a reconcile, and still addressable by stop-member. */
  indeterminate: readonly string[];
  /** The recorded intent per member name, for a group that records one. A
   *  start-member / stop-member is checked against it: an opposite intent
   *  recorded after the command was enqueued wins (`superseded`). Absent → no
   *  such check. */
  intents?: ReadonlyMap<string, FleetMemberIntent>;
  /** Members whose own process reports that it is shutting down: name → that
   *  process's pid. start-member does not call such a member "already online". */
  shuttingDown?: ReadonlyMap<string, number>;
}

export type FleetGroupReconcileResult =
  | { status: 'skipped'; reason: string }
  | { status: 'reconciled'; started: string[]; removed: string[]; updated: string[]; failed: string[] };

export interface FleetBotSpec {
  /** botmux-<index> process name (or 'botmux-dashboard' for the dashboard). */
  name: string;
  appId: string;
  /** 0-based bot index passed to the daemon via BOTMUX_BOT_INDEX. Ignored for
   *  non-'daemon' members (the dashboard has no bot index). */
  botIndex: number;
  /** Which entry module to spawn. Defaults to 'daemon' — a normal bot. The
   *  dashboard is a fleet member too ('dashboard'), so the supervisor gives it
   *  the SAME crash-restart / graceful-exit / stop machinery as a bot daemon,
   *  which is why it isn't a bespoke spawn. */
  entry?: BotmuxEntry;
  /** Log file basename under logDir (default `daemon-<botIndex>`). The two
   *  streams become `<base>-out.log` / `<base>-err.log`. Lets the dashboard
   *  write `dashboard-out.log` / `dashboard-err.log` instead of a bot-indexed
   *  name. */
  logBaseName?: string;
  /**
   * A member that is NOT one of botmux's own entry modules — an arbitrary
   * long-lived command (today: a plugin service). Set this INSTEAD of `entry`.
   *
   * WHY THE SUPERVISOR AND NOT pm2: plugin services used to run under a pm2 God
   * at `PLUGIN_PM2_HOME`, which does not work in the shipped build at all —
   * MEASURED in a real compiled binary, `require.resolve('pm2/bin/pm2')` throws
   * (the module graph lives in the virtual `/$bunfs/`), so `pm2Bin()` fell back
   * to a bare `'pm2'` that is not on a user's PATH. The supervisor already gives
   * the dashboard — also not a bot — the same crash-restart / graceful-exit /
   * stop machinery a plugin service needs, and it re-execs `process.execPath`,
   * so it works in the compiled binary by construction.
   *
   * ENV IS SCRUBBED HARDER THAN FOR OUR OWN MEMBERS, deliberately. A bot daemon
   * and the dashboard scrub the full set of session-scoped keys in their OWN
   * boot (index-daemon.ts / index-dashboard.ts) — they are our code, so they can
   * be asked to. An external command will NOT do that for us, and the keys it
   * would inherit are exactly the ones that turn one session's private state
   * into fleet-wide state (a sibling bot's CLI home, the dashboard's H5 app
   * secret, one turn's session identity). So `spawnBot` runs the same scrub the
   * pm2 path used to run (`scrubExternalMemberEnv`) before handing env over.
   */
  external?: {
    /** Executable to run. Resolved by the OS (PATH) unless absolute. */
    command: string;
    args?: string[];
    /** Working directory for the child. Defaults to the supervisor's own cwd. */
    cwd?: string;
    /** Extra env merged UNDER the scrub: it is applied first and the scrub runs
     *  after it, so a manifest cannot revive a key we deliberately strip. Same
     *  order (and same reason) as the pm2 path it replaces — a service needing
     *  its own data root must resolve it internally, not via CLAUDE_CONFIG_DIR /
     *  CODEX_HOME. Anything outside the scrubbed families passes through. */
    env?: Record<string, string>;
    /** Default all preserves legacy inheritance; system uses only OS/toolchain
     * parent settings before merging the service's explicit env. */
    envInheritance?: ExternalEnvInheritance;
    /** A direct executable whose runtime must be re-read at EVERY spawn. The
     * command/args above are the current resolved launch; these inputs let the
     * supervisor refresh them after linked builds and before crash recovery. */
    runtime?: {
      resolveOnSpawn: 'shebang' | 'javascript';
      pluginId: string;
      script: string;
      args: string[];
      baseConfigHash: string;
    };
    /** Hash of the definition this member is being started from; persisted into
     *  fleet-state so a later reconcile can detect "running from a stale config"
     *  and restart it. See FleetProcState.configHash. */
    configHash?: string;
    autorestart?: boolean;
    killTimeoutMs?: number;
    /** Opt-in per-member restart policy (see ExternalRestartPolicy). Absent →
     *  the supervisor-wide policy, exactly as for every other member. */
    restartPolicy?: ExternalRestartPolicy;
  };
  /** Set on members of a re-resolvable group (see FleetMemberGroup). */
  group?: FleetMemberGroup;
}

export interface FleetSupervisorOptions {
  statePath: string;
  /** Path to the CLI→supervisor command queue. Defaults to `fleet-commands.json`
   *  next to `statePath` so both production and isolated-HOME tests share it. */
  commandPath?: string;
  distDir: string;
  /** Base env every daemon child inherits (already scrubbed by the caller). */
  daemonEnv: NodeJS.ProcessEnv;
  cwd: string;
  policy?: RestartPolicy;
  /** ms to wait after SIGTERM before SIGKILL on stop (pm2 kill_timeout). */
  killTimeoutMs?: number;
  /** Node interpreter args (heap/diag) — Node path only; ignored in standalone. */
  daemonNodeArgs?: string[];
  /** Directory for per-bot daemon logs (daemon-<index>-out/err.log). When set,
   *  each child's stdout/stderr is redirected there so `botmux logs --bot <i>`
   *  can tail a specific bot — mirrors pm2's out_file/error_file. When unset
   *  (tests), children inherit the supervisor's stdio. */
  logDir?: string;
  /** Injected for tests; defaults to console. */
  log?: (msg: string) => void;
  /** Injected for process-identity edge-case tests. */
  processIdentityRuntime?: FleetProcessIdentityRuntime;
  /** Re-resolves dynamic external runtimes before explicit reconciliation and
   * every actual spawn. Required whenever spec.external.runtime is present. */
  resolveExternalSpec?: (spec: FleetBotSpec) => FleetBotSpec;
  /** Fresh resolution of a member group, read on every start-member /
   *  stop-member and group reconcile. May throw when the group's source cannot
   *  be read; the operation is then refused and nothing is changed. Absent →
   *  every member op is refused as unknown_member. */
  resolveGroup?: (group: FleetMemberGroup) => FleetGroupResolution;
  /** Receives the outcome of every start-member / stop-member. */
  onMemberCommandResult?: (result: FleetCommandResult) => void;
  /** Clock for an ExternalRestartPolicy's stable-run measurement (tests). */
  now?: () => number;
}

/** True if a pid is alive (kill -0). pid<=1 is never a real supervised child. */
export function pidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 1) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

// 只有时区稳定的身份格式才能证明 PID 复用；legacy macOS lstart 继续 fail-closed。
function isRecycledPid(
  proc: Pick<FleetProcState, 'pid' | 'processStart'>,
  runtime: FleetProcessIdentityRuntime,
): boolean {
  if (!proc.processStart || !Number.isSafeInteger(proc.pid) || proc.pid <= 1
    || !canFleetIdentityProvePidReuse(proc.processStart)) return false;
  const current = runtime.readIdentity(proc.pid, proc.processStart);
  return Boolean(current && canFleetIdentityProvePidReuse(current) && current !== proc.processStart);
}

/** Durable-retention predicate used by start()'s synchronous reconciliation. */
export function shouldRetainFleetProcAtStart(
  proc: Pick<FleetProcState, 'pid' | 'processStart' | 'status'>,
  retention: { namedSpec: boolean; matchingSpec: boolean; ownedOrRetiring: boolean },
  runtime: FleetProcessIdentityRuntime,
): boolean {
  return retention.namedSpec || (proc.pid > 1 && runtime.pidExists(proc.pid)
    && !isRecycledPid(proc, runtime)
    && (retention.matchingSpec || proc.status === 'launching' || retention.ownedOrRetiring));
}

/** Whether start() must turn an unowned live row into a stopped, pid=0 row. */
export function shouldMarkFleetProcStoppedAtStart(
  proc: Pick<FleetProcState, 'pid' | 'processStart' | 'status'>,
  runtime: FleetProcessIdentityRuntime,
): boolean {
  return (proc.status === 'online' || (proc.status === 'launching' && proc.pid > 1))
    && (!runtime.pidExists(proc.pid) || isRecycledPid(proc, runtime));
}

/** Removed live members remain blocked unless a stable identity proves reuse. */
export function shouldBlockRemovedStaleProcess(
  proc: Pick<FleetProcState, 'pid' | 'processStart'>,
  inspection: FleetProcessInspection,
  retireOnly: boolean,
  runtime: FleetProcessIdentityRuntime,
): boolean {
  return retireOnly && inspection.status === 'stale' && runtime.pidExists(proc.pid)
    && !isRecycledPid(proc, runtime);
}

/**
 * Whether a pending stop-bot command addresses a given identity (spec or proc
 * row). The App ID is the stable identity across renames and MUST be the only
 * key when the command carries one: a bot that renamed away can leave its old
 * name free for a DIFFERENT App ID to reuse, and matching on the name alone
 * would stop that unrelated peer (#5191 review P2, mirrors the live-drain
 * App-ID alias rule). Name is only the fallback for App-ID-less commands.
 */
function stopCommandTargetsIdentity(cmd: FleetCommand, identity: { appId: string; name: string }): boolean {
  if (cmd.appId !== '') return identity.appId === cmd.appId;
  return cmd.name === identity.name;
}

/** Match a pending stop-bot command to a configured spec. */
function stopCommandMatchesSpec(cmd: FleetCommand, spec: FleetBotSpec): boolean {
  return stopCommandTargetsIdentity(cmd, spec);
}

/** Match a pending stop-bot command to a persisted proc row. */
function stopCommandMatchesProc(cmd: FleetCommand, proc: FleetProcState): boolean {
  return stopCommandTargetsIdentity(cmd, proc);
}

type StartOneBotResult = 'started' | 'already-online' | 'definition-mismatch' | 'deferred';
type SpawnBotResult = 'started' | 'already-running' | 'definition-mismatch' | 'deferred';
interface OwnedStopFlight {
  child: ChildProcess;
  generation: number | undefined;
  promise: Promise<void>;
}
interface DeferredStart {
  intent: symbol;
  promise: Promise<StartOneBotResult>;
  resolve: (result: StartOneBotResult) => void;
}

export class FleetSupervisor {
  private readonly children = new Map<string, ChildProcess>();
  private readonly spawnReady = new WeakMap<ChildProcess, Promise<void>>();
  /** Failed admissions still own their child handle until the kernel confirms exit. */
  private readonly failedAdmissions = new Map<FleetBotSpec, ChildProcess>();
  /** Per-name generation the live child was spawned with — guards stale exits. */
  private readonly liveGeneration = new Map<string, number>();
  /** Exact definition admitted for each live generation; knownSpecs may be newer. */
  private readonly activeSpecSignatures = new Map<string, string>();
  /** Latest start intent per name; invalidates async stop-then-start convergence. */
  private readonly startIntents = new Map<string, symbol>();
  /** Owned stop currently awaiting kernel confirmation, keyed by resolved name. */
  private readonly ownedStopFlights = new Map<string, OwnedStopFlight>();
  /** Latest start queued behind an owned stop; older waiters settle as deferred. */
  private readonly deferredStarts = new Map<string, DeferredStart>();
  private readonly restartTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Pending staggered cold starts from start(); cleared on spawn or stopAll. */
  private readonly startStaggerTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Keep orphan rows addressable until their exact process generation exits. */
  private readonly orphanStops = new Map<string, Promise<void>>();
  /** Full identity behind each name-keyed orphanStops promise. A same-name
   *  request for another App/PID/generation must never join that retirement. */
  private readonly orphanStopIdentities = new Map<string, {
    appId: string;
    pid: number;
    generation: number;
    processStart: string | undefined;
    pidNamespace: string | undefined;
  }>();
  /**
   * Stop-bot command ids whose start()-side retirement is still in flight (the
   * orphan/child stop has not settled and the command is not acknowledged yet).
   * EVERY drain — the one-shot post-start replay and any later live-SIGHUP
   * drain — skips an id in this set so a concurrent replay cannot run the
   * name-keyed stopOneBot and cancel a DIFFERENT App ID's pending spawn that
   * reused the old name (#5191 review P2). The id is released when retirement
   * settles: success acks it; failure/ack-error leaves it queued and releases
   * the guard so a later drain or next boot retries safely.
   */
  private readonly inFlightStopIds = new Set<string>();
  /**
   * Latest stop intent for an in-flight orphan retirement. A stop-bot that joins
   * a start-reconcile retirement (deduped onto the same promise) flips this so
   * the completion write records 'stopped' even though the original closure was
   * start-intent (#4996 review R3). Cleared when the retirement settles.
   */
  private readonly orphanStopExplicit = new Map<string, boolean>();
  /** Names an operator explicitly stopped (stop-bot). Their SIGTERM would look
   *  like a crash to onChildExit, so we suppress the restart for exactly one exit
   *  and mark them stopped. Cleared when the bot is explicitly started again. */
  private readonly explicitStop = new Set<string>();
  /** Bot specs known to this supervisor (from the last start() reconcile), so a
   *  queued start-bot/stop-bot can resolve a name→spec without re-reading config. */
  private readonly knownSpecs = new Map<string, FleetBotSpec>();
  /** When the live generation of a member with an ExternalRestartPolicy was
   *  spawned (this.now()), to tell a stable run from a crash loop on exit. */
  private readonly policySpawnedAt = new Map<string, number>();
  /** When this supervisor first ran start() (this.now()), just before it claimed
   *  the fleet. A member op enqueued before then was meant for an earlier
   *  supervisor and is never carried out by this one. */
  private startedAtMs: number | undefined;
  private stopping = false;
  private readonly policy: RestartPolicy;
  private readonly killTimeoutMs: number;
  private readonly log: (msg: string) => void;
  private readonly now: () => number;

  constructor(private readonly opts: FleetSupervisorOptions) {
    this.policy = opts.policy ?? DEFAULT_RESTART_POLICY;
    this.killTimeoutMs = opts.killTimeoutMs ?? FLEET_DAEMON_KILL_TIMEOUT_MS;
    this.log = opts.log ?? ((m) => console.error(`[fleet-supervisor] ${m}`));
    this.now = opts.now ?? Date.now;
  }

  private get commandPath(): string {
    return this.opts.commandPath ?? join(dirname(this.opts.statePath), 'fleet-commands.json');
  }

  private renewStartIntent(name: string): symbol {
    const intent = Symbol(name);
    this.startIntents.set(name, intent);
    return intent;
  }

  private clearRestartTimer(name: string): void {
    const existing = this.restartTimers.get(name);
    if (existing !== undefined) {
      clearTimeout(existing);
      this.restartTimers.delete(name);
    }
  }

  private scheduleRestartTimer(name: string, delayMs: number, fn: () => void): void {
    this.clearRestartTimer(name);
    const timer = setTimeout(() => {
      if (this.restartTimers.get(name) === timer) {
        this.restartTimers.delete(name);
      }
      fn();
    }, delayMs);
    this.restartTimers.set(name, timer);
  }

  /**
   * Remove one completed command by id without letting a lock/IO failure abort
   * the rest of a drained snapshot. A failed acknowledgement leaves the command
   * durable on disk, so the next drain retries it (the stop/start effects are
   * idempotent); logging keeps the failure visible instead of an unhandled
   * rejection from the fire-and-forget drain (#5004 review N1).
   */
  private acknowledgeCommandSafely(id: string): void {
    try {
      acknowledgeFleetCommand(this.commandPath, id);
    } catch (error) {
      this.log(`acknowledge fleet command ${id} failed; it stays queued for retry: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private resolveExternalSpec(spec: FleetBotSpec): FleetBotSpec {
    if (!spec.external) return spec;
    if (!this.opts.resolveExternalSpec) {
      if (spec.external.runtime) throw new Error(`fleet: external runtime resolver required:${spec.name}`);
      return spec;
    }
    // Historical JIT records have no runtime metadata. Always offer them to
    // the plugin resolver so crash/restart and recovery normalize once and
    // retain runtime for every subsequent JIT↔AOT transition.
    return this.opts.resolveExternalSpec(spec);
  }

  /** Process names can change after setup/clone. Keep an active daemon's name
   * as its handle until it stops; App ID owns identity, including crash backoff.
   * Dashboard/plugin members have separate identities and must not coalesce. */
  private resolveDaemonSpec(spec: FleetBotSpec, procs?: readonly FleetProcState[]): FleetBotSpec {
    if (spec.external || (spec.entry ?? 'daemon') !== 'daemon' || !spec.appId) return spec;
    // Maintenance admission can defer the very first spawn before any state
    // row exists. Its in-memory timer still owns this App ID.
    const pending = [...this.knownSpecs.values()].find(p => p.appId === spec.appId
      && !p.external && (p.entry ?? 'daemon') === 'daemon'
      && (this.children.has(p.name) || this.restartTimers.has(p.name)));
    if (pending) return { ...spec, name: pending.name };
    const active = (procs ?? readFleetState(this.opts.statePath)?.procs ?? []).find(p =>
      p.appId === spec.appId && (p.status === 'online' || p.status === 'launching'));
    return active ? { ...spec, name: active.name } : spec;
  }

  private buildSpecByName(
    bots: readonly FleetBotSpec[],
    procs?: readonly FleetProcState[],
  ): Map<string, FleetBotSpec> {
    const specByName = new Map<string, FleetBotSpec>();
    const daemonApps = new Set<string>();
    for (const input of bots) {
      const spec = this.resolveDaemonSpec(input, procs);
      if (!spec.external && (spec.entry ?? 'daemon') === 'daemon' && spec.appId) {
        if (daemonApps.has(spec.appId)) continue;
        daemonApps.add(spec.appId);
      }
      specByName.set(spec.name, spec);
    }
    return specByName;
  }

  /** Start (or reconcile) the fleet: spawn every configured bot not already
   *  alive. Idempotent — an already-live child (per state + kill -0) is left be.
   *  This is both the initial start and the resurrect path.
   *
   *  Returns false — having touched nothing — when fleet-state names ANOTHER
   *  live, identity-verified supervisor: that one owns the fleet. */
  start(bots: readonly FleetBotSpec[]): boolean {
    if (this.stopping) return false;
    const identityRuntime = this.opts.processIdentityRuntime ?? fleetProcessIdentityRuntime;
    // Taken before the claim below: a CLI can only address this supervisor
    // after reading that claim, so every member op meant for it is enqueued
    // later than this.
    this.startedAtMs ??= this.now();
    const claim = this.claimFleetOwnership(identityRuntime, bots);
    if (claim.owner !== undefined) {
      this.log(`fleet is owned by live supervisor pid ${claim.owner}; not starting a second one`);
      return false;
    }
    // A same-process full start supersedes every outstanding cold-start slot,
    // including names absent from the new spec set. Merely replacing a Map entry
    // below would orphan the old timer: stopOneBot would cancel only the newest
    // handle and the orphaned callback could still spawn after that stop.
    for (const timer of this.startStaggerTimers.values()) clearTimeout(timer);
    this.startStaggerTimers.clear();
    // Clear stale backoff/deferral timers for members without a currently live
    // child. Done AFTER claimFleetOwnership() so resolveDaemonSpec() still sees
    // maintenance/backoff aliases, and BEFORE planStart() so pending stop-bot
    // or removed members cannot be resurrected by an old timer.
    for (const name of [...this.restartTimers.keys()]) {
      const active = this.children.get(name);
      if (!active || active.exitCode !== null || active.signalCode !== null) {
        this.clearRestartTimer(name);
      }
    }
    const specByName = claim.specByName;
    // A full start supersedes every older async definition-convergence callback,
    // including members removed from this spec set.
    for (const name of this.startIntents.keys()) this.renewStartIntent(name);
    // Remember the spec set so queued start-bot/stop-bot can resolve name→spec.
    this.knownSpecs.clear();
    for (const b of specByName.values()) this.knownSpecs.set(b.name, b);
    // A full fleet start clears stale explicit-stop marks — `botmux start` means
    // "bring everything up" — but an owned stop still in flight belongs to its
    // exact generation and must survive any deferred start queued behind it.
    for (const name of this.explicitStop) {
      if (!this.ownedStopFlights.has(name)) this.explicitStop.delete(name);
    }
    // Dekker load-after-store barrier (#5004): read pending stop-bot commands
    // STRICTLY AFTER claimFleetOwnership() persisted supervisorPid to disk.
    // Any stop-bot issued during our pre-claim slow bootstrap window (when
    // liveSupervisorTarget() saw no owner) or left uncompleted by a SIGKILLed
    // predecessor is honored here instead of spawning the stopped bot.
    const queuedCommands = readFleetCommands(this.commandPath);
    // Keep only stop-bot commands not superseded by a later start-bot for the
    // same bot (covers bot renames where name changed while appId stayed identical).
    const pendingStopCommands = queuedCommands.filter((cmd, idx) => {
      if (cmd.op !== 'stop-bot') return false;
      return !queuedCommands.slice(idx + 1).some((later) =>
        later.op === 'start-bot'
        && (later.name === cmd.name || (cmd.appId !== '' && later.appId === cmd.appId)));
    });
    const isPendingStopSpec = (spec: FleetBotSpec): boolean =>
      pendingStopCommands.some((cmd) => stopCommandMatchesSpec(cmd, spec));
    const isPendingStopProc = (proc: FleetProcState): boolean =>
      pendingStopCommands.some((cmd) => stopCommandMatchesProc(cmd, proc));
    // Record our supervisor identity + reconcile the persisted proc set against
    // reality before deciding what to (re)spawn.
    //
    // OWNERSHIP SAFETY: a proc that is 'online' with a live pid but which THIS
    // supervisor process did not spawn (not in `this.children`) is an orphan from
    // a previous supervisor generation that died hard (SIGKILL/OOM/panic) while
    // its daemon children kept running. If we left it 'online', planStart would
    // skip it and — when every member is such an orphan — we would spawn NOTHING,
    // hold no child handles or timers, and the event loop would drain: the new
    // supervisor exits immediately, leaving the whole fleet (bot daemons AND the
    // dashboard) running unsupervised, with `botmux start/restart` unable to bring
    // it back. A supervisor must OWN every live member it can safely identify,
    // so we kill verified orphans here and let planStart respawn them. An
    // unverifiable member is isolated in place: no signal and no duplicate
    // spawn, while the rest of the fleet still reconciles.
    //
    // The `!this.children.has` ownership check is the whole criterion — no pid /
    // generation comparison. On the SAME supervisor re-reconciling (idempotent
    // re-start), every child it spawned IS in `this.children`, so this loop and
    // the reconcile branch below are both natural no-ops; only genuinely unowned
    // live procs are reclaimed. (Relying on pid-inequality would miss the corner
    // where the OS recycles the dead supervisor's pid onto the new one.)
    for (const p of readFleetState(this.opts.statePath)?.procs ?? []) {
      const configured = this.specForProc(p);
      // A bot removed while its supervisor was down may still be online or
      // partway through retirement. With no configured member, allow only a fresh
      // built-in command match (the daemon's, or the topic indexer's reserved row),
      // or the retired DingTalk launcher's narrowly re-hashed config path. Never
      // infer plugin/dashboard ownership.
      const retireOnly = !configured && (p.status === 'online' || p.status === 'launching') && p.pid > 1;
      const legacyRetirement = retireOnly ? legacyDingtalkFleetRetirementSpec(p) : undefined;
      const spec = configured ?? legacyRetirement ?? (retireOnly
        ? { name: p.name, appId: p.appId, botIndex: -1, ...(p.name === 'topic-index' ? { entry: 'topic-indexer' as const } : {}) }
        : undefined);
      if (spec && (p.status === 'online' || (p.status === 'launching' && p.pid > 1)) && !this.children.has(p.name)) {
        // Include every alias of a configured App ID, not only its chosen name.
        // stopUnowned records failures; preserve the row and continue with peers.
        const stopIntent = isPendingStopProc(p) || (configured !== undefined && isPendingStopSpec(configured));
        void this.stopUnowned(p, spec, retireOnly, stopIntent).catch(() => {});
      }
    }
    mutateFleetState(this.opts.statePath, (cur) => {
      // Live aliases remain durable while retirement is pending or unverifiable.
      // Sending SIGTERM alone does not prove that a daemon has stopped.
      cur.procs = cur.procs.filter(p => shouldRetainFleetProcAtStart(p, {
        namedSpec: specByName.has(p.name),
        matchingSpec: this.specForProc(p) !== undefined,
        ownedOrRetiring: this.children.has(p.name) || this.orphanStops.has(p.name),
      }, identityRuntime));
      for (const p of cur.procs) {
        const stopIntent = isPendingStopProc(p)
          || (specByName.has(p.name) && isPendingStopSpec(specByName.get(p.name)!));
        if (shouldMarkFleetProcStoppedAtStart(p, identityRuntime)) {
          p.pid = 0;
          // Configured members are about to be started by this same start() pass;
          // keep them 'launching' (pid 0) instead of briefly flashing 'stopped',
          // which would let stopBotViaSupervisor() short-circuit as already-stopped (#4865).
          // When a durable pending stop-bot applies, mark 'stopped' authoritatively (#5004).
          p.status = stopIntent ? 'stopped' : statusForDeadProcAtStart(specByName.has(p.name));
        } else if (stopIntent && p.pid <= 1 && !this.children.has(p.name)) {
          if (p.status !== 'errored') { p.status = 'stopped'; p.pid = 0; }
        } else if (p.pid > 1 && !this.children.has(p.name) && (this.specForProc(p) || this.orphanStops.has(p.name))) {
          // Retirement admission may have failed its first write. A successful
          // reconcile still cannot publish an unowned PID as healthy.
          p.status = 'launching';
        }
      }
      return cur;
    });

    const current = readFleetState(this.opts.statePath)?.procs ?? [];
    const stoppedSpecNames = new Set(
      [...specByName.values()].filter(isPendingStopSpec).map((s) => s.name),
    );
    const startCandidateNames = [...specByName.keys()].filter((name) => !stoppedSpecNames.has(name));
    const toStart = planStart(startCandidateNames, current,
      p => p.status === 'online' && pidAlive(p.pid) && this.children.has(p.name) && !this.ownedStopFlights.has(p.name));

    // Acknowledge each honored pending stop-bot ONLY once its target is durably
    // stopped (no live child or orphan retirement still running). If this
    // supervisor is SIGKILLed before retirement completes, the command remains
    // on disk for the next supervisor (#5004).
    for (const cmd of pendingStopCommands) {
      // Ordering guard (#5004 follow-up): when an earlier bot command is still
      // in the snapshot, acknowledging this (later) stop here would split the
      // queue. The post-start drain replays the queue IN ORDER; removing the
      // stop first leaves the earlier command — e.g. a start-bot carrying the
      // bot's pre-rename name after a crash residue — to run after the newest
      // stop was lost, resurrecting the bot under its old handle. Defer the ack
      // (only the ack; orphan reclamation above still runs) to that drain.
      const cmdIndex = queuedCommands.indexOf(cmd);
      const hasEarlierBotCommand = cmdIndex > 0
        && queuedCommands.slice(0, cmdIndex).some((c) => c.op === 'start-bot' || c.op === 'stop-bot');
      if (hasEarlierBotCommand) continue;
      const inFlightStops: Promise<void>[] = [];
      for (const [name, p] of [...this.orphanStops.entries()]) {
        const stateRow = current.find(x => x.name === name);
        const spec = specByName.get(name);
        if ((stateRow && stopCommandMatchesProc(cmd, stateRow))
          || (spec && stopCommandMatchesSpec(cmd, spec))
          || (cmd.appId === '' && name === cmd.name)) {
          inFlightStops.push(p);
        }
      }
      for (const name of [...this.children.keys()]) {
        const stateRow = current.find(x => x.name === name);
        const spec = specByName.get(name);
        if ((stateRow && stopCommandMatchesProc(cmd, stateRow))
          || (spec && stopCommandMatchesSpec(cmd, spec))
          || (cmd.appId === '' && name === cmd.name)) {
          inFlightStops.push(this.stopOneBot(name));
        }
      }
      if (inFlightStops.length > 0) {
        // Hold the universal drain guard for the whole retirement so neither the
        // startup replay nor a later live SIGHUP re-runs this stop by name.
        this.inFlightStopIds.add(cmd.id);
        void Promise.all(inFlightStops).then(
          () => {
            this.acknowledgeCommandSafely(cmd.id);
            this.log(`start: honored pending stop-bot ${cmd.name} (id ${cmd.id}) after stop completed`);
          },
          () => {
            // Stop/retirement failed; keep stop-bot command durable on disk and
            // release the guard so a later drain/boot can retry it.
          },
        ).finally(() => {
          this.inFlightStopIds.delete(cmd.id);
        });
      } else {
        const hasLiveUnowned = current.some(p =>
          stopCommandMatchesProc(cmd, p)
          && p.pid > 1 && identityRuntime.pidExists(p.pid) && !isRecycledPid(p, identityRuntime));
        if (!hasLiveUnowned) {
          this.acknowledgeCommandSafely(cmd.id);
          this.log(`start: honored pending stop-bot ${cmd.name} (id ${cmd.id})`);
        }
      }
    }
    // Stagger the cold-start spawns. Bun 1.4.4 aborts on a fraction of cold starts
    // when every daemon is spawned in the same tick, and each abort costs a
    // supervisor restart attempt. Spreading them over a few hundred ms keeps the
    // fleet coming up in one pass.
    //
    // Only a real fleet boot is staggered. `start()` is also the synchronous
    // primitive callers and tests use to bring up a handful of bots and then read
    // fleet-state immediately, so anything at or below the threshold stays fully
    // synchronous. The timers are tracked so stopAll() cancels a pending spawn
    // instead of racing it, and startOneBot() cancels its own pending slot.
    if (toStart.length > START_STAGGER_MIN) {
      // Publish the deferred slots durably BEFORE any timer can fire. The CLI
      // stop/start helpers classify a member from fleet-state alone: with no row
      // (or a stale 'stopped' row) stopBotViaSupervisor() returns already-stopped
      // and never enqueues the command that reaches stopOneBot()'s slot cancel.
      // A 'launching' row with pid 0 is the same pending-work shape crash
      // backoff uses, so every reader sees the supervisor still owns the spawn.
      this.publishStaggerPending(toStart.slice(1), specByName);
      toStart.forEach((name, index) => {
        const spec = specByName.get(name);
        if (!spec) return;
        if (index === 0) { this.convergeStartOneBot(spec); return; }
        const timer = setTimeout(() => {
          this.startStaggerTimers.delete(name);
          // A SIGHUP reconcile may have refreshed this member's definition while
          // the slot waited; spawn the current known spec, not the boot snapshot.
          this.convergeStartOneBot(this.knownSpecs.get(name) ?? spec);
        }, index * START_STAGGER_MS);
        this.startStaggerTimers.set(name, timer);
      });
      return true;
    }
    for (const name of toStart) {
      const spec = specByName.get(name);
      if (spec) this.convergeStartOneBot(spec);
    }
    return true;
  }

  /**
   * Record durable 'launching' rows for cold-start slots whose spawn is still
   * waiting on its stagger timer. Existing rows keep their pid/generation until
   * spawnBot records the new generation (an orphan retirement may still own the
   * old pid); absent rows get a pid-0 pending entry.
   */
  private publishStaggerPending(
    names: readonly string[],
    specByName: ReadonlyMap<string, FleetBotSpec>,
  ): void {
    if (names.length === 0) return;
    const now = new Date().toISOString();
    mutateFleetState(this.opts.statePath, (cur) => {
      for (const name of names) {
        const spec = specByName.get(name);
        if (!spec) continue;
        const existing = cur.procs.find((p) => p.name === name);
        if (existing) {
          existing.appId = spec.appId;
          existing.status = 'launching';
        } else {
          cur.procs.push({ ...freshProc(name, spec.appId, 0, now), status: 'launching' });
        }
      }
      return cur;
    });
  }

  private specForProc(proc: FleetProcState): FleetBotSpec | undefined {
    return (proc.appId && [...this.knownSpecs.values()].find(spec =>
      !spec.external && (spec.entry ?? 'daemon') === 'daemon' && spec.appId === proc.appId))
      || this.knownSpecs.get(proc.name);
  }

  private stopUnowned(proc: FleetProcState, spec: FleetBotSpec, retireOnly = false, explicitStop = false): Promise<void> {
    const identity = {
      appId: proc.appId,
      pid: proc.pid,
      generation: proc.generation,
      processStart: proc.processStart,
      pidNamespace: proc.pidNamespace,
    };
    const pending = this.orphanStops.get(proc.name);
    if (pending) {
      const owner = this.orphanStopIdentities.get(proc.name);
      const sameIdentity = owner !== undefined
        && owner.appId === identity.appId
        && owner.pid === identity.pid
        && owner.generation === identity.generation
        && owner.processStart === identity.processStart
        && owner.pidNamespace === identity.pidNamespace;
      if (!sameIdentity) {
        // A name is only a handle. Joining a different App/PID/generation's
        // promise would let this command finish without ever inspecting its
        // own target. Refuse the join; the caller keeps its command durable and
        // can retry after the current retirement settles.
        return Promise.reject(new Error(
          `fleet: refusing to join ${proc.name} retirement owned by another process identity`,
        ));
      }
      // A later explicit stop joins the in-flight retirement; record the newer
      // intent so its completion write (which runs after this join) is 'stopped'.
      if (explicitStop) this.orphanStopExplicit.set(proc.name, true);
      return pending;
    }
    this.orphanStopIdentities.set(proc.name, identity);
    this.orphanStopExplicit.set(proc.name, explicitStop);
    const stop = this.retireUnowned(proc, spec, retireOnly, explicitStop).catch(error => {
      this.log(`${error.message}; leaving this member untouched`);
      throw error;
    }).finally(() => {
      this.orphanStops.delete(proc.name);
      this.orphanStopIdentities.delete(proc.name);
      this.orphanStopExplicit.delete(proc.name);
    });
    this.orphanStops.set(proc.name, stop);
    return stop;
  }

  private async retireUnowned(
    proc: FleetProcState,
    spec: FleetBotSpec,
    retireOnly: boolean,
    explicitStop = false,
  ): Promise<void> {
    const runtime = this.opts.processIdentityRuntime ?? fleetProcessIdentityRuntime;
    // This PID is still addressable, but it is not an owned, healthy daemon.
    // Keep that distinction durable across a second supervisor crash.
    mutateFleetState(this.opts.statePath, cur => {
      const row = cur.procs.find(p => p.name === proc.name && p.pid === proc.pid && p.generation === proc.generation);
      if (row) row.status = 'launching';
      return cur;
    });
    const expected = spec.external;
    const legacyDingtalkRetirement = retireOnly && !!expected && isLegacyDingtalkFleetMemberName(spec.name);
    let legacyCommandArgv: readonly string[] | undefined;
    const inspection = inspectFleetProcess(proc.pid, proc.processStart, proc.pidNamespace,
      command => {
        if (!legacyDingtalkRetirement) {
          return expected
            ? command.includes(expected.command) && (expected.args ?? []).every(arg => command.includes(arg))
            : builtinFleetEntryMatches(spec.entry ?? 'daemon', command);
        }
        legacyCommandArgv = runtime.readArgv?.(proc.pid);
        return legacyDingtalkFleetCommandEvidenceMatches(spec.name, command, legacyCommandArgv);
      },
      runtime, /* removed members must re-prove their built-in command */ retireOnly);
    if (inspection.status === 'unverifiable') throw new Error(`cannot verify unowned ${proc.name} (pid ${proc.pid})`);
    if (shouldBlockRemovedStaleProcess(proc, inspection, retireOnly, runtime)) {
      throw new Error(`cannot prove removed ${proc.name} (pid ${proc.pid}) is a botmux daemon`);
    }
    if (inspection.status === 'exact') {
      const target = inspection.attestation;
      if (legacyDingtalkRetirement && legacyCommandArgv !== undefined) {
        // Carry the exact evidence into the signal-side revalidation too; the
        // flattened command remains only a secondary compatibility check.
        target.commandArgv = legacyCommandArgv;
      }
      const signalled = signalAttestedFleetProcess(target, 'SIGTERM', runtime);
      if (!signalled) {
        // A transient identity/argv read failure must never skip TERM and later
        // turn into a direct KILL when evidence becomes readable again. Only a
        // fresh proof that the original process is already gone may finish.
        const current = inspectFleetProcess(proc.pid, target.processStart, target.pidNamespace,
          () => true, runtime, /* verifyPersistedCommand */ false);
        if (current.status !== 'stale' && !(current.status === 'exact' && isLinuxZombie(proc.pid))) {
          throw new Error(`fleet: SIGTERM attestation failed for unowned ${proc.name}`);
        }
      } else {
        const killAt = Date.now() + (spec.external?.killTimeoutMs ?? this.killTimeoutMs);
        let hardDeadline: number | undefined;
        for (;;) {
          const current = inspectFleetProcess(proc.pid, target.processStart, target.pidNamespace,
            () => true, runtime, /* verifyPersistedCommand */ false);
          if (current.status === 'stale' || (current.status === 'exact' && isLinuxZombie(proc.pid))) break;
          if (current.status === 'unverifiable') throw new Error(`lost verification for unowned ${proc.name}`);
          const nowMs = Date.now();
          if (hardDeadline === undefined && nowMs >= killAt) {
            signalAttestedFleetProcess(target, 'SIGKILL', runtime);
            hardDeadline = Date.now() + 5_000;
          } else if (hardDeadline !== undefined && nowMs >= hardDeadline) {
            throw new Error(`fleet: stop not confirmed for unowned ${proc.name}`);
          }
          await new Promise<void>(resolve => setTimeout(resolve, 50));
        }
      }
    }
    mutateFleetState(this.opts.statePath, cur => {
      const row = cur.procs.find(p => p.name === proc.name && p.pid === proc.pid && p.generation === proc.generation);
      if (row) {
        const namedSpec = this.knownSpecs.has(row.name);
        // Consult the live marker too: a stop-bot may have joined this same
        // retirement after the start-path closure was created.
        const wantStopped = explicitStop || this.orphanStopExplicit.get(row.name) === true;
        if (wantStopped) {
          // An operator stop is the authoritative terminal intent: persist
          // 'stopped' in this same completion write. Relying on a second write
          // from stopOneBot would leave a false 'launching' if that write fails
          // after the process is gone and its timer was cancelled (#4996 R2/R3).
          row.status = 'stopped';
        } else {
          // A start() reconciliation is about to respawn a configured member, so
          // keep it 'launching' rather than flashing 'stopped' before spawn; a
          // concurrent stop-bot must enqueue instead of short-circuiting (#4865).
          row.status = statusForDeadProcAtStart(namedSpec);
        }
        row.pid = 0;
        // Unconfigured rows are retired and dropped only on the start path; an
        // explicit stop keeps the row as a durable stopped record.
        if (!namedSpec && !wantStopped) cur.procs = cur.procs.filter(p => p !== row);
      }
      return cur;
    });
  }

  /**
   * Atomically (under the fleet-state lock) either record THIS process as the
   * fleet's supervisor, or report the pid of another live supervisor that
   * already owns it.
   *
   * The CLI's `botmux start` checks for a live supervisor under the fleet
   * mutation lock, but the supervisor it spawns is detached and only records
   * itself here, after its own boot. The lock is released as soon as the spawn
   * returns, so a second `start` landing in that window — the autostart
   * watchdog firing while a slow first `start` is still booting, measured at
   * ~30s on a fresh host — sees no supervisor and spawns another. Without this
   * claim the second one would then treat the first one's live daemons as
   * orphans of a dead generation, SIGTERM them, and both supervisors would keep
   * resurrecting their own copy: two daemons per bot consuming the same Lark
   * events and session store.
   *
   * Only an 'exact' identity match counts as an owner. A stale record (dead
   * pid, recycled pid) is taken over as before, and an 'unverifiable' legacy
   * record keeps the existing takeover path so upgrades are not blocked.
   */
  private claimFleetOwnership(
    identityRuntime: FleetProcessIdentityRuntime,
    bots: readonly FleetBotSpec[],
  ): { owner?: number; specByName: Map<string, FleetBotSpec> } {
    let owner: number | undefined;
    let specByName = new Map<string, FleetBotSpec>();
    const nowIso = new Date().toISOString();
    mutateFleetState(this.opts.statePath, (cur) => {
      const recordedPid = cur.supervisorPid;
      if (recordedPid > 1 && recordedPid !== process.pid
        && inspectSupervisorState(cur, identityRuntime).status === 'exact') {
        owner = recordedPid;
        return cur;
      }
      cur.supervisorEntry = isStandaloneBinary() ? process.execPath : process.argv[1];
      const supervisorProcessStart = identityRuntime.readIdentity(process.pid);
      if (!supervisorProcessStart) throw new Error('fleet: cannot determine supervisor process identity');
      cur.supervisorProcessStart = supervisorProcessStart;
      const supervisorPidNamespace = identityRuntime.readPidNamespace(process.pid);
      if (process.platform === 'linux' && !supervisorPidNamespace) {
        throw new Error('fleet: cannot determine supervisor PID namespace');
      }
      if (supervisorPidNamespace) cur.supervisorPidNamespace = supervisorPidNamespace;
      else delete cur.supervisorPidNamespace;
      const supervisorCommand = identityRuntime.readCommandLine(process.pid);
      if (!supervisorCommand) throw new Error('fleet: cannot determine supervisor command identity');
      cur.supervisorCommand = supervisorCommand;
      // Refresh the start time whenever a NEW supervisor takes over (pid differs
      // from the one on record); a plain `||` would pin it to the first-ever
      // start forever, so status/uptime would misreport across restarts. Keep it
      // only when the SAME supervisor re-reconciles (idempotent re-start).
      if (recordedPid !== process.pid || !cur.supervisorStartedAt) {
        cur.supervisorStartedAt = nowIso;
      }
      cur.supervisorPid = process.pid;
      // Publish pending 'launching' (pid 0) rows for every configured member in
      // the SAME atomic state write as the ownership claim (#4865). Without this,
      // another process calling stopBotViaSupervisor() after the claim lands but
      // before spawn/stagger publishing sees absent or legacy 'stopped'/'errored'
      // rows, short-circuits as already-stopped, and the subsequent spawn starts
      // the member anyway. Existing 'online'/'launching' rows keep their pid so
      // live children and unowned orphan retirement remain untouched.
      specByName = this.buildSpecByName(bots, cur.procs);
      for (const [name, spec] of specByName) {
        const existing = cur.procs.find((p) => p.name === name);
        if (!existing) {
          cur.procs.push({ ...freshProc(name, spec.appId, 0, nowIso), status: 'launching' });
        } else if (existing.status === 'stopped' || existing.status === 'errored') {
          existing.appId = spec.appId;
          existing.status = 'launching';
          // A legacy/partial stopped|errored row can still carry a LIVE pid.
          // Keep it until the identity/liveness pass proves death or completes
          // retirement: zeroing it here would hide the process from the orphan
          // scan and from spawnBot's unowned-live guard, so a replacement would
          // run alongside the original (#4996 review P2-1). Only normalize an
          // already-absent/non-positive pid to 0.
          if (!(Number.isSafeInteger(existing.pid) && existing.pid > 1)) existing.pid = 0;
        }
      }
      return cur;
    });
    return { owner, specByName };
  }

  /** Start (or reconcile) ONE bot without touching the rest — the live side of
   *  `botmux start-bot`. Idempotent: an already-live matching generation repairs
   *  its durable row and reports already-online instead of spawning a duplicate.
   *  Registers the spec so a later exit is handled with the right identity, and
   *  clears any explicit-stop mark (an explicit start overrides a prior stop). */
  startOneBot(spec: FleetBotSpec, startCommandId?: string): StartOneBotResult {
    if (this.stopping) return 'deferred';
    spec = this.resolveDaemonSpec(spec);
    const occupant = this.knownSpecs.get(spec.name);
    if (occupant && occupant.appId !== spec.appId
      && (this.children.has(spec.name) || this.restartTimers.has(spec.name))) {
      this.log(`start-bot ${spec.name}: name belongs to another active App ID`);
      return 'deferred';
    }
    this.renewStartIntent(spec.name);
    this.knownSpecs.set(spec.name, spec);
    // Cancel any pending crash-restart timer FIRST (mirrors stopOneBot). A bot
    // that just crashed is mid-backoff: status 'launching', pid 0, not in
    // `children`, with a restart timer scheduled to respawn it. Without this
    // cancel, the guard below (which needs online+alive+children) does not match,
    // so we spawn a fresh child here — and then the stale timer ALSO fires and
    // spawns a SECOND one. The first becomes an orphan the supervisor no longer
    // tracks (not in `children`/state, its exit ignored by the generation guard),
    // never reaped by stopAll/stop-bot: two daemons for one bot. Cancelling the
    // timer makes this the single, owned (re)spawn.
    this.clearRestartTimer(spec.name);
    // A boot stagger slot for this name is now owned by this spawn (an explicit
    // start-bot, a group reconcile first-seen start, or upsertExternal). Cancel
    // the queued slot so its timer cannot fire later and start a second
    // generation — e.g. after this child exits with a no-restart code and is
    // parked 'errored'.
    const pendingStagger = this.startStaggerTimers.get(spec.name);
    if (pendingStagger) { clearTimeout(pendingStagger); this.startStaggerTimers.delete(spec.name); }
    const stop = this.ownedStopFlights.get(spec.name);
    if (stop && stop.child === this.children.get(spec.name)
      && stop.generation !== undefined && stop.generation === this.liveGeneration.get(spec.name)) {
      this.deferStartUntilStop(spec, stop, startCommandId);
      return 'deferred';
    }
    // Only an immediate start may consume the old stop suppression. A deferred
    // start keeps it until that exact generation has finished exiting.
    this.explicitStop.delete(spec.name);
    const result = this.spawnBot(spec, /* isRestart */ false, error => { throw error; }, startCommandId);
    return result === 'already-running' ? 'already-online' : result;
  }

  private deferStartUntilStop(spec: FleetBotSpec, stop: OwnedStopFlight, startCommandId?: string): void {
    const intent = this.startIntents.get(spec.name);
    if (!intent) return;
    this.deferredStarts.get(spec.name)?.resolve('deferred');
    let resolve!: (result: StartOneBotResult) => void;
    const promise = new Promise<StartOneBotResult>(r => { resolve = r; });
    const deferred: DeferredStart = { intent, promise, resolve };
    this.deferredStarts.set(spec.name, deferred);
    const continueStart = () => {
      if (this.deferredStarts.get(spec.name) !== deferred) return;
      this.deferredStarts.delete(spec.name);
      if (this.stopping || this.startIntents.get(spec.name) !== intent) {
        resolve('deferred');
        return;
      }
      try {
        const started = this.startOneBot(spec, startCommandId);
        if (started === 'definition-mismatch') {
          void this.convergeStartOneBot(spec, startCommandId).then(resolve);
        } else {
          resolve(started);
        }
      } catch (error) {
        this.handleAutomaticSpawnFailure(spec, error, startCommandId);
        resolve('deferred');
      }
    };
    // stopOneBot's own cleanup/rollback is registered before this continuation,
    // so both success and failure observe a settled generation, never its old row.
    void stop.promise.then(continueStart, continueStart);
  }

  private async awaitDeferredStart(name: string, result: StartOneBotResult): Promise<StartOneBotResult> {
    if (result !== 'deferred') return result;
    return this.deferredStarts.get(name)?.promise ?? result;
  }

  /** Synchronous callers may ignore this promise. Awaiters observe the final
   * started/already-online result or a real supersession, never an intermediate
   * stop failure while the same convergence is still retrying in the background. */
  private convergeStartOneBot(spec: FleetBotSpec, startCommandId?: string): Promise<StartOneBotResult> {
    const known = this.knownSpecs.get(spec.name);
    const requested = known?.appId === spec.appId ? known : spec;
    const resolved = this.resolveDaemonSpec(requested);
    let started: StartOneBotResult;
    try {
      started = this.startOneBot(resolved, startCommandId);
    } catch (error) {
      this.handleAutomaticSpawnFailure(resolved, error, startCommandId);
      return Promise.resolve('deferred');
    }
    if (started !== 'definition-mismatch') return Promise.resolve(started);
    const intent = this.startIntents.get(resolved.name);
    return new Promise<StartOneBotResult>(resolve => {
      const continueStart = () => {
        if (this.stopping || this.startIntents.get(resolved.name) !== intent) {
          resolve('deferred');
          return;
        }
        void this.convergeStartOneBot(requested, startCommandId).then(resolve);
      };
      void this.stopOneBot(resolved.name, undefined, /* preserveStartIntent */ true).then(
        continueStart,
        error => {
          if (this.stopping || this.startIntents.get(resolved.name) !== intent) {
            resolve('deferred');
            return;
          }
          this.log(`start ${resolved.name}: old generation did not stop; retrying convergence: ${error instanceof Error ? error.message : String(error)}`);
          this.scheduleRestartTimer(resolved.name, 1_000, continueStart);
        },
      );
    });
  }

  /** Replace one external definition only after its previous child has exited.
   * Callers serialize this with remove/stop; a matching live definition is a no-op. */
  async upsertExternal(spec: FleetBotSpec): Promise<void> {
    if (!spec.external) throw new Error('fleet: external spec required');
    // Refresh before comparing with the running generation. A linked shebang
    // may have changed even when the persisted definition did not.
    spec = this.resolveExternalSpec(spec);
    const known = this.knownSpecs.get(spec.name);
    if (known && JSON.stringify(known.external) !== JSON.stringify(spec.external)) {
      await this.stopOneBot(spec.name);
    }
    let started = this.startOneBot(spec);
    if (started === 'definition-mismatch') {
      await this.stopOneBot(spec.name);
      started = this.startOneBot(spec);
    }
    started = await this.awaitDeferredStart(spec.name, started);
    if (started === 'deferred') throw new Error(`fleet: failed to start ${spec.name}: start was superseded`);
    const child = this.children.get(spec.name);
    if (!child) throw new Error(`fleet: failed to start ${spec.name}`);
    // spawn() returns before exec succeeds. A command acknowledgement must not
    // turn ENOENT/EACCES into a successful plugin install/start.
    await this.spawnReady.get(child);
  }

  async removeExternal(name: string): Promise<void> {
    const spec = this.knownSpecs.get(name);
    if (spec && !spec.external) throw new Error(`fleet: not an external member: ${name}`);
    await this.stopOneBot(name);
    this.knownSpecs.delete(name);
    this.liveGeneration.delete(name);
    this.activeSpecSignatures.delete(name);
    this.policySpawnedAt.delete(name);
    mutateFleetState(this.opts.statePath, (cur) => {
      cur.procs = cur.procs.filter(p => p.name !== name);
      return cur;
    });
  }

  /** Stop ONE bot without touching the rest — the live side of `botmux stop-bot`.
   *  Cancels a pending restart, marks it explicit-stop so the ensuing SIGTERM exit
   *  is not treated as a crash, then SIGTERM→(kill_timeout)→SIGKILL. Resolves when
   *  the child is gone. A no-op (marks stopped in state) if nothing is live. */
  async stopOneBot(name: string, expectedAppId?: string, preserveStartIntent = false): Promise<void> {
    if (expectedAppId) {
      const proc = readFleetState(this.opts.statePath)?.procs.find(p => p.name === name);
      const known = this.knownSpecs.get(name);
      const hasIdentityConflict = (proc !== undefined && proc.appId !== expectedAppId)
        || (known !== undefined && known.appId !== expectedAppId);
      if (hasIdentityConflict) {
        // The generic path below clears name-keyed timers BEFORE looking up a
        // process. Those timers may already belong to the different App ID that
        // reused this name. On conflict, touch only a strict App-ID proc match.
        const targetProc = proc?.appId === expectedAppId ? proc : undefined;
        if (!targetProc) {
          // An absent matching row is not proof that A has no live owned child,
          // pending start/stop, or failed admission under this name. Never ack
          // such a half-written state as already stopped: fail closed, leave
          // the command durable, and let a later consistent snapshot retry.
          const hasNameKeyedWork = this.children.has(name)
            || this.restartTimers.has(name)
            || this.startStaggerTimers.has(name)
            || this.orphanStops.has(name)
            || [...this.failedAdmissions.keys()].some(failed => failed.name === name);
          if (hasNameKeyedWork) {
            throw new Error(`fleet: cannot resolve App ID ${expectedAppId} ownership for ${name}`);
          }
          return;
        }
        // A conflicting name/known-spec pair cannot prove which App owns the
        // name-keyed child and timers. Fail closed and leave the command queued
        // rather than acknowledging a guess or cancelling the peer's retry.
        if (this.children.has(name)) {
          throw new Error(`fleet: cannot prove owned child ${name} belongs to App ID ${expectedAppId}`);
        }
        if (targetProc.pid > 1) {
          const resolved = this.specForProc(targetProc);
          const configuredTarget = resolved?.appId === expectedAppId ? resolved : undefined;
          const targetSpec: FleetBotSpec = configuredTarget
            ?? { name: targetProc.name, appId: expectedAppId, botIndex: -1 };
          // Unlike stopOneBot's generic entry, stopUnowned performs process
          // identity/generation verification and does not clear the peer timer.
          // A synthetic spec for a removed/unconfigured A must additionally
          // re-prove the built-in command: a stale live non-daemon is left
          // untouched and the command remains queued instead of being acked.
          await this.stopUnowned(targetProc, targetSpec, configuredTarget === undefined, true);
        } else {
          mutateFleetState(this.opts.statePath, (cur) => {
            const row = cur.procs.find(p => p.name === name && p.appId === expectedAppId
              && p.generation === targetProc.generation);
            if (row && row.status !== 'errored') { row.status = 'stopped'; row.pid = 0; }
            return cur;
          });
        }
        return;
      }
    }
    if (!preserveStartIntent) this.renewStartIntent(name);
    this.clearRestartTimer(name);
    // A cold start still waiting for its stagger slot is exactly the "nothing
    // live yet" case below: without this cancel it would spawn after the stop.
    const stagger = this.startStaggerTimers.get(name);
    if (stagger) { clearTimeout(stagger); this.startStaggerTimers.delete(name); }
    const child = this.children.get(name);
    if (!child) {
      const proc = readFleetState(this.opts.statePath)?.procs.find(p => p.name === name);
      if (proc && proc.pid > 1) {
        const spec = this.specForProc(proc);
        if (!spec) throw new Error(`fleet: unknown unowned member ${name}`);
        await this.stopUnowned(proc, spec, false, true);
      }
      // Nothing live to signal (already down, or mid-backoff we just cancelled).
      // Reflect stopped in state so status is truthful and no restart is pending.
      this.explicitStop.delete(name);
      this.activeSpecSignatures.delete(name);
      this.policySpawnedAt.delete(name);
      mutateFleetState(this.opts.statePath, (cur) => {
        const p = cur.procs.find((x) => x.name === name);
        if (p && p.status !== 'errored') { p.status = 'stopped'; p.pid = 0; }
        return cur;
      });
      this.log(`stop-bot ${name}: not running (marked stopped)`);
      return;
    }
    const existingStop = this.ownedStopFlights.get(name);
    if (existingStop?.child === child) return existingStop.promise;
    this.explicitStop.add(name); // onChildExit will suppress the restart + mark stopped
    const stopPromise = this.stopOne(name, child);
    const flight: OwnedStopFlight = {
      child,
      generation: this.liveGeneration.get(name),
      promise: stopPromise,
    };
    this.ownedStopFlights.set(name, flight);
    try {
      await stopPromise;
      if (this.children.get(name) === child) {
        this.children.delete(name);
        this.explicitStop.delete(name);
        this.liveGeneration.delete(name);
        this.markStopped(name, { code: child.exitCode, signal: child.signalCode }, 'stopped');
      }
    } catch (err) {
      if (this.children.get(name) === child) this.explicitStop.delete(name);
      throw err;
    } finally {
      if (this.ownedStopFlights.get(name) === flight) this.ownedStopFlights.delete(name);
    }
  }

  /**
   * Re-read the raw `bots.json` next to fleet-state.json and decide whether a
   * queued start-bot targets a slot that is currently `disabled: true`. A
   * durable command can outlive the disabling edit. An unreadable/absent config
   * fails open here so a transient read issue never blocks a healthy start; the
   * exact-index daemon loader remains fail-closed for a genuinely disabled slot.
   */
  private resolveStartCommandSlot(spec: FleetBotSpec, cmd: FleetCommand): BotStartSlotResolution | undefined {
    const botsPath = join(dirname(this.opts.statePath), 'bots.json');
    let entries: unknown;
    try {
      entries = JSON.parse(readFileSync(botsPath, 'utf-8'));
    } catch {
      return undefined;
    }
    if (!Array.isArray(entries)) return undefined;
    const botIndex = Number.isInteger(spec.botIndex) ? spec.botIndex : cmd.botIndex;
    return resolveBotStartSlot(entries, { appId: spec.appId || cmd.appId, botIndex });
  }

  /** Drain + execute queued single-bot commands (SIGHUP handler). Each command is
   *  resolved to a spec (queue carries name/appId/botIndex, so no config re-read
   *  is required) and applied via startOneBot/stopOneBot.
   *
   *  A member op (start-member / stop-member) takes a different route — see
   *  applyMemberCommand — and its outcome goes to onMemberCommandResult. One
   *  enqueued before this supervisor started (left behind by a supervisor that
   *  died before draining it) is dropped with a log line and no outcome: its
   *  caller has given up on it, and carrying it out now could undo an intent
   *  recorded since. The start-bot / stop-bot handling below is unchanged by it. */
  async drainCommands(commands: readonly FleetCommand[]): Promise<void> {
    for (const cmd of commands) {
      if (isFleetMemberCommandOp(cmd.op)) {
        if (!this.enqueuedSinceStart(cmd)) {
          this.log(`${cmd.op} ${cmd.name}: dropped, enqueued (${cmd.at || 'at an unknown time'}) before this supervisor started`);
          this.acknowledgeCommandSafely(cmd.id);
          continue;
        }
        const result = await this.applyMemberCommand({ ...cmd, op: cmd.op });
        this.opts.onMemberCommandResult?.(result);
        this.acknowledgeCommandSafely(cmd.id);
        continue;
      }
      if (this.stopping) continue;
      // A stop whose start()-side retirement is still in flight is owned by
      // that path; skip it in EVERY drain (startup replay or a later live
      // SIGHUP) so a concurrent name-keyed stopOneBot cannot cancel a peer's
      // pending spawn that reused the name. The guard is released on settle;
      // failure/ack-error leaves the command queued for a later retry.
      if (cmd.op === 'stop-bot' && this.inFlightStopIds.has(cmd.id)) {
        continue;
      }
      // PREFER THE KNOWN SPEC over the command payload. The queue carries only
      // (name, appId, botIndex) — enough to respawn a bot daemon, but it cannot
      // describe an EXTERNAL member, whose command/args/cwd/env live in the spec.
      // Rebuilding from the payload alone would spawn a plugin service as if it
      // were a bot daemon (resolveEntrySpawn + no scrub). start() records every
      // member in knownSpecs, so use that and fall back to the payload only for
      // a name we have never seen.
      const known = this.knownSpecs.get(cmd.name);
      let spec: FleetBotSpec = known?.appId === cmd.appId ? known : { name: cmd.name, appId: cmd.appId, botIndex: cmd.botIndex };
      if (cmd.op === 'start-bot') {
        const slot = this.resolveStartCommandSlot(spec, cmd);
        if (slot?.action === 'discard') {
          // The start intent was enqueued before the slot was disabled/removed.
          // Spawning it would make the exact-slot loader refuse the row (or a
          // different App) and could crash-restart forever.
          this.log(`start-bot ${spec.name}: target is ${slot.reason} in bots.json; discarding queued start`);
          this.acknowledgeCommandSafely(cmd.id);
          continue;
        }
        if (slot?.action === 'defer') {
          // Index drift plus duplicate App IDs cannot be resolved safely. Keep
          // the command durable instead of spawning under a stale index.
          this.log(`start-bot ${spec.name}: cannot resolve a unique current bots.json slot; keeping queued start`);
          continue;
        }
        if (slot?.action === 'start') {
          spec = {
            ...spec,
            botIndex: slot.botIndex,
            name: botProcessName(slot.entry, slot.botIndex),
          };
        }
        try {
          this.convergeStartOneBot(spec, cmd.startCommandId);
        } catch (error) {
          this.log(`start-bot ${spec.name} failed: ${error instanceof Error ? error.message : error}`);
        }
        this.acknowledgeCommandSafely(cmd.id);
      } else {
        // A renamed bot may still run under its previous handle. Include all
        // aliases so an operator can also retire duplicates from older builds.
        const appIdScopedStop = !spec.external && (spec.entry ?? 'daemon') === 'daemon' && spec.appId
          ? spec.appId
          : undefined;
        const aliases = appIdScopedStop
          ? [...(readFleetState(this.opts.statePath)?.procs ?? []), ...this.knownSpecs.values()]
            .filter(p => p.appId === appIdScopedStop).map(p => p.name)
          : [cmd.name];
        let allStopped = true;
        for (const name of new Set(aliases)) {
          try {
            await this.stopOneBot(name, appIdScopedStop);
          } catch (error) {
            allStopped = false;
            // The durable row remains launching/online, so the CLI keeps waiting
            // instead of seeing a false stop. Do not reject the SIGHUP drain or
            // skip unrelated commands queued behind this failed alias.
            this.log(`stop-bot ${name} failed: ${error instanceof Error ? error.message : error}`);
          }
        }
        // Crash-safe acknowledgement (#5004): remove stop-bot from disk ONLY
        // after every alias is confirmed stopped. A SIGKILL before this point
        // leaves the intent durable so the restarted supervisor honors it.
        if (allStopped) {
          this.acknowledgeCommandSafely(cmd.id);
        }
      }
    }
  }

  /**
   * Was this member op enqueued after this supervisor started? Strictly after:
   * a command stamped in the very millisecond the start was taken is treated as
   * older. Both times come from the host's wall clock (the CLI's `at`, this
   * process's `now`). An `at` that cannot be read is never "after".
   */
  private enqueuedSinceStart(cmd: FleetCommand): boolean {
    const enqueuedAt = Date.parse(cmd.at);
    return this.startedAtMs !== undefined && Number.isFinite(enqueuedAt) && enqueuedAt > this.startedAtMs;
  }

  /**
   * Carry out one start-member / stop-member.
   *
   * The group is resolved afresh for every command and the spec comes from that
   * resolution only. The queue payload is never used to build a spec: it holds
   * a name and nothing a command line could be derived from, and the fallback
   * drainCommands applies to an unknown start-bot name (a daemon spec built from
   * the payload) must not exist here — an unknown member name is refused.
   *
   * stop-member also accepts a group member this supervisor still holds but
   * the fresh resolution no longer lists (its connection was just set to
   * stopped or deleted), so stopping it cannot race the group reconcile.
   *
   * The newest intent wins: a stop-member is refused (`superseded`) when the
   * resolution's intent for the member is `running` and was recorded at or
   * after the command was enqueued, and a start-member likewise when it is a
   * person's `stopped`. A tie counts as "after": the writers that set an intent
   * and enqueue serialize on the fleet mutation lock, so a later command's
   * intent is never older than an earlier command. A start-member for a member
   * whose process is shutting itself down is refused as `member_stopping`
   * rather than answered "already online".
   */
  private async applyMemberCommand(
    cmd: FleetCommand & { op: FleetMemberCommandOp },
  ): Promise<FleetCommandResult> {
    const at = new Date(this.now()).toISOString();
    const refuse = (
      reason: Extract<FleetCommandResult, { ok: false }>['reason'],
      message: string,
    ): FleetCommandResult => {
      this.log(`${cmd.op} ${cmd.name}: refused (${reason}) ${message}`);
      return { id: cmd.id, op: cmd.op, name: cmd.name, ok: false, reason, message, at };
    };
    const done = (state: Extract<FleetCommandResult, { ok: true }>['state']): FleetCommandResult => {
      this.log(`${cmd.op} ${cmd.name}: ${state}`);
      return { id: cmd.id, op: cmd.op, name: cmd.name, ok: true, state, at };
    };
    if (this.stopping) return refuse('supervisor_stopping', 'the supervisor is shutting down');
    if (!this.opts.resolveGroup) return refuse('unknown_member', 'no member group is configured');

    const known = this.knownSpecs.get(cmd.name);
    const heldGroup = known?.group !== undefined && FLEET_MEMBER_GROUPS.includes(known.group)
      ? known.group
      : undefined;
    const groupsToResolve: readonly FleetMemberGroup[] = heldGroup ? [heldGroup] : FLEET_MEMBER_GROUPS;

    let resolved: FleetBotSpec | undefined;
    let indeterminate = false;
    let intent: FleetMemberIntent | undefined;
    let shuttingDownPid: number | undefined;
    let resolveError: string | undefined;
    for (const group of groupsToResolve) {
      let resolution: FleetGroupResolution;
      try {
        resolution = this.opts.resolveGroup(group);
      } catch (err) {
        resolveError ??= err instanceof Error ? err.message : String(err);
        continue;
      }
      const groupIntent = resolution.intents?.get(cmd.name);
      const groupShuttingDown = resolution.shuttingDown?.get(cmd.name);
      const spec = resolution.members.find(m => m.name === cmd.name && m.group === group && m.external);
      if (spec) {
        resolved = spec;
        intent = groupIntent;
        shuttingDownPid = groupShuttingDown;
        break;
      }
      if (resolution.indeterminate.includes(cmd.name)) {
        indeterminate = true;
        intent = groupIntent;
        shuttingDownPid = groupShuttingDown;
        break;
      }
      if (groupIntent !== undefined || groupShuttingDown !== undefined) {
        intent ??= groupIntent;
        shuttingDownPid ??= groupShuttingDown;
      }
    }
    if (heldGroup && resolveError !== undefined) {
      return refuse('resolve_failed', resolveError);
    }
    if (!heldGroup && !resolved && !indeterminate && intent === undefined && shuttingDownPid === undefined && resolveError !== undefined) {
      return refuse('resolve_failed', resolveError);
    }
    // The intent, when it was recorded at or after this command was enqueued.
    const enqueuedAt = Date.parse(cmd.at);
    const newerIntent = intent !== undefined && intent.recordedAt >= enqueuedAt ? intent : undefined;

    if (cmd.op === 'start-member') {
      if (newerIntent?.desired === 'stopped' && !newerIntent.automatic) {
        return refuse('superseded', 'a stop was recorded for this member after the command was enqueued');
      }
      if (!resolved) {
        return refuse('unknown_member', indeterminate
          ? 'the member\'s configuration cannot be read right now'
          : 'not a member that is configured to run');
      }
      const proc = readFleetState(this.opts.statePath)?.procs.find(p => p.name === resolved.name);
      const live = this.children.get(resolved.name);
      const alreadyOnline = !!proc && proc.status === 'online' && pidAlive(proc.pid) && live !== undefined;
      if (alreadyOnline && live.pid !== undefined && shuttingDownPid === live.pid) {
        return refuse('member_stopping', `its process (pid ${live.pid}) is shutting down; nothing was started`);
      }
      let started: StartOneBotResult;
      try {
        started = this.startOneBot(resolved);
        if (started === 'definition-mismatch') {
          // A start request for a newer definition must not borrow the old
          // generation's ready promise. Converge that generation first, then
          // admit the requested one and await its own exec boundary below.
          await this.stopOneBot(resolved.name);
          started = this.startOneBot(resolved);
        }
        started = await this.awaitDeferredStart(resolved.name, started);
      } catch (err) {
        return refuse('spawn_failed', err instanceof Error ? err.message : String(err));
      }
      if (started === 'already-online') return done('already-online');
      if (started !== 'started') return refuse('spawn_failed', 'no child was spawned');
      const child = this.children.get(resolved.name);
      const ready = child ? this.spawnReady.get(child) : undefined;
      if (!child || !ready) return refuse('spawn_failed', 'no child was spawned');
      try {
        await ready;
      } catch (err) {
        return refuse('spawn_failed', err instanceof Error ? err.message : String(err));
      }
      return done('started');
    }

    const heldMember = heldGroup !== undefined;
    if (!resolved && !indeterminate && !heldMember) {
      return refuse('unknown_member', 'not a member of any group');
    }
    if (newerIntent?.desired === 'running') {
      return refuse('superseded', 'running was recorded for this member after the command was enqueued');
    }
    // A member the resolution lists but this supervisor never started is
    // remembered first, so the group reconcile that follows this drain sees it
    // as known (and stopped) instead of starting it as new.
    if (resolved && !known) this.knownSpecs.set(resolved.name, resolved);
    const wasRunning = this.children.has(cmd.name) || this.restartTimers.has(cmd.name);
    try {
      await this.stopOneBot(cmd.name);
    } catch (err) {
      return refuse('stop_failed', err instanceof Error ? err.message : String(err));
    }
    return done(wasRunning ? 'stopped' : 'already-stopped');
  }

  /**
   * Bring one member group in line with a fresh resolution (SIGHUP, after the
   * command queue was drained):
   *  - a group member this supervisor holds that the resolution no longer lists
   *    (and does not mark indeterminate) is stopped and removed, row included;
   *  - a listed member this supervisor has never held is started;
   *  - a listed member it already holds is NOT started or restarted, whatever
   *    its state: one stopped through stop-member stays stopped, one parked
   *    'errored' stays parked. Its spec is refreshed so its next start (crash
   *    restart under an ExternalRestartPolicy, or start-member) uses it.
   * A resolution that throws changes nothing: an unreadable source must never be
   * read as "every member is gone".
   */
  async reconcileGroup(group: FleetMemberGroup): Promise<FleetGroupReconcileResult> {
    if (this.stopping) return { status: 'skipped', reason: 'supervisor is shutting down' };
    if (!this.opts.resolveGroup) return { status: 'skipped', reason: 'no resolver' };
    let resolution: FleetGroupResolution;
    try {
      resolution = this.opts.resolveGroup(group);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      this.log(`reconcile ${group}: source unreadable, leaving every member as it is (${reason})`);
      return { status: 'skipped', reason };
    }
    const wanted = new Map(resolution.members
      .filter(m => m.group === group && m.external)
      .map(m => [m.name, m] as const));
    const indeterminate = new Set(resolution.indeterminate);
    const started: string[] = [];
    const removed: string[] = [];
    const updated: string[] = [];
    const failed: string[] = [];

    const held = [...this.knownSpecs.values()].filter(spec => spec.group === group);
    for (const spec of held) {
      if (wanted.has(spec.name) || indeterminate.has(spec.name)) continue;
      if (this.stopping) break;
      try {
        await this.removeExternal(spec.name);
        removed.push(spec.name);
        this.log(`reconcile ${group}: removed ${spec.name}`);
      } catch (err) {
        failed.push(spec.name);
        this.log(`reconcile ${group}: could not remove ${spec.name}: ${err instanceof Error ? err.message : err}`);
      }
    }
    for (const [name, spec] of wanted) {
      if (this.stopping) break;
      const known = this.knownSpecs.get(name);
      if (!known) {
        this.startOneBot(spec);
        started.push(name);
        this.log(`reconcile ${group}: started ${name}`);
        continue;
      }
      if (JSON.stringify(known) !== JSON.stringify(spec)) {
        this.knownSpecs.set(name, spec);
        updated.push(name);
      }
    }
    return { status: 'reconciled', started, removed, updated, failed };
  }

  private repairOwnedOnlineRow(
    spec: FleetBotSpec,
    child: ChildProcess,
    runtime: FleetProcessIdentityRuntime,
    generation: number,
  ): void {
    const now = new Date().toISOString();
    mutateFleetState(this.opts.statePath, cur => {
      let row = cur.procs.find(p => p.name === spec.name);
      if (!row) {
        row = freshProc(spec.name, spec.appId, child.pid ?? 0, now, spec.external?.configHash);
        cur.procs.push(row);
      }
      row.appId = spec.appId;
      row.pid = child.pid ?? 0;
      row.generation = generation;
      row.status = 'online';
      row.lastExitCode = null;
      if (spec.external?.configHash !== undefined) row.configHash = spec.external.configHash;
      else delete row.configHash;
      if (child.pid) {
        row.processStart = readFleetDurableProcessIdentity(child.pid);
        row.pidNamespace = runtime.readPidNamespace(child.pid);
      }
      return cur;
    });
  }

  // Explicit starts report admission failure to the caller. Deferred and
  // crash-restart timers have no caller: route EVERY synchronous failure through
  // the same durable, bounded restart policy as an observable child crash.
  private spawnBot(
    spec: FleetBotSpec, isRestart: boolean,
    rejectAdmission?: (error: unknown) => void,
    startCommandId?: string,
  ): SpawnBotResult {
    const reject = rejectAdmission
      ?? ((error: unknown) => this.handleAutomaticSpawnFailure(spec, error, startCommandId));
    try {
      return this.spawnBotInternal(spec, isRestart, startCommandId);
    } catch (error) {
      reject(error);
      return 'deferred';
    }
  }

  private spawnBotInternal(
    spec: FleetBotSpec, isRestart: boolean,
    startCommandId?: string,
  ): SpawnBotResult {
    if (this.stopping) return 'deferred';
    // A full reconcile may remove/reassign this member while retirement waits.
    if (this.knownSpecs.get(spec.name)?.appId !== spec.appId) return 'deferred';
    if (spec.external) {
      // Crash/backoff and linked restarts must re-read the entry, not reuse
      // the runtime decision persisted for an older file generation.
      spec = this.resolveExternalSpec(spec);
      this.knownSpecs.set(spec.name, spec);
    }
    const runtime = this.opts.processIdentityRuntime ?? fleetProcessIdentityRuntime;
    const active = this.children.get(spec.name);
    if (active && active.exitCode === null && active.signalCode === null) {
      const generation = this.liveGeneration.get(spec.name);
      if (active.pid === undefined || generation === undefined) return 'deferred';
      const activeSignature = this.activeSpecSignatures.get(spec.name);
      if (activeSignature !== undefined && activeSignature !== JSON.stringify(spec)) {
        this.log(`spawn ${spec.name}: live child (pid ${active.pid}) uses an older definition`);
        return 'definition-mismatch';
      }
      this.repairOwnedOnlineRow(spec, active, runtime, generation);
      this.log(`spawn ${spec.name}: already online (pid ${active.pid}); repaired owned state`);
      return 'already-running';
    }
    const unowned = (readFleetState(this.opts.statePath)?.procs ?? []).filter(p =>
      (p.name === spec.name
        || (!spec.external && (spec.entry ?? 'daemon') === 'daemon' && spec.appId && p.appId === spec.appId))
      && p.pid > 1 && runtime.pidExists(p.pid) && !isRecycledPid(p, runtime) && !this.children.has(p.name));
    if (unowned.length > 0) {
      if (unowned.some(p => this.orphanStops.has(p.name))) {
        // The same cancellable start slot covers recovery and crash backoff.
        this.scheduleRestartTimer(spec.name, 100, () => {
          const currentSpec = this.knownSpecs.get(spec.name);
          if (currentSpec && currentSpec.appId !== spec.appId) return;
          this.spawnBot(currentSpec ?? spec, isRestart, undefined, startCommandId);
        });
      } else {
        this.log(`start-bot ${spec.name}: blocked by an unowned live process`);
      }
      return 'deferred';
    }
    const entry = spec.entry ?? 'daemon';
    for (const failed of this.failedAdmissions.keys()) {
      if (failed.name === spec.name || (!spec.external && !failed.external && entry === 'daemon'
        && (failed.entry ?? 'daemon') === 'daemon' && spec.appId && spec.appId === failed.appId)) {
        throw new Error(`fleet: waiting for unrecorded child of ${failed.name} to exit`);
      }
    }
    if (!spec.external && entry === 'daemon' && feedbackMaintenanceActive(resolveBotmuxDataDir({ env: this.opts.daemonEnv }))) {
      this.log(`feedback maintenance: deferred ${spec.name}`);
      // Publish admission before scheduling: stop-bot must see pending work
      // even when this daemon has never spawned. Preserve crash/generation
      // history when maintenance overlaps an existing restart.
      mutateFleetState(this.opts.statePath, cur => {
        let pending = cur.procs.find(p => p.name === spec.name);
        if (!pending) {
          pending = freshProc(spec.name, spec.appId, 0, new Date().toISOString());
          cur.procs.push(pending);
        }
        pending.appId = spec.appId;
        pending.status = 'launching';
        pending.pid = 0;
        return cur;
      });
      // Like crash backoff, this retry may be the supervisor's only pending
      // handle in a single-member fleet. Keep it ref'd so the event loop cannot
      // drain before admission is retried. stopAll/stopOneBot cancel it through
      // restartTimers, so a requested shutdown still drains normally.
      this.scheduleRestartTimer(spec.name, 1000, () => {
        const currentSpec = this.knownSpecs.get(spec.name);
        if (currentSpec && currentSpec.appId !== spec.appId) return;
        this.spawnBot(currentSpec ?? spec, isRestart, undefined, startCommandId);
      });
      return 'deferred';
    }
    // An external member (a plugin service) runs an arbitrary command instead of
    // one of our entry modules. Everything BELOW this point — logs, state,
    // restart budget, graceful stop — is shared verbatim; only the command and
    // the env differ, which is the whole reason this is a spec variant rather
    // than a second spawn path.
    const { command, args } = spec.external
      ? { command: spec.external.command, args: spec.external.args ?? [] }
      : resolveEntrySpawn(entry, this.opts.distDir);
    // node_args (heap/diag) apply only to the Node path; a compiled binary has
    // no separate interpreter args. resolveEntrySpawn already picks the shape;
    // we prepend node_args only when the command is a node/JS invocation.
    // An external command is neither: its argv is the plugin's own, so our
    // interpreter flags would be nonsense (or worse, consumed as its args).
    const isStandalone = args.length > 0 && args[0].startsWith('__');
    const nodeArgs = (spec.external || isStandalone) ? [] : (this.opts.daemonNodeArgs ?? []);
    // Per-member log files (mirrors pm2 out_file/error_file → `botmux logs`).
    // Bot daemons write daemon-<index>-{out,err}.log; the dashboard writes
    // dashboard-{out,err}.log (spec.logBaseName). Opened in append mode so a
    // restart keeps history; fds are closed when the child exits (see
    // onChildExit). When no logDir is configured (tests), the child inherits
    // our stdio.
    const logBase = spec.logBaseName ?? `daemon-${spec.botIndex}`;
    let stdio: Array<'ignore' | 'inherit' | number> = ['ignore', 'inherit', 'inherit'];
    let outFd: number | undefined;
    let errFd: number | undefined;
    if (this.opts.logDir) {
      try {
        mkdirSync(this.opts.logDir, { recursive: true });
        // 打开前按大小轮转（默认 20MiB，保留 1 份 .1），防止单一日志无限增长吃满磁盘。
        outFd = openRotatedAppendLog(join(this.opts.logDir, `${logBase}-out.log`));
        errFd = openRotatedAppendLog(join(this.opts.logDir, `${logBase}-err.log`));
        stdio = ['ignore', outFd, errFd];
      } catch (err) {
        this.log(`${spec.name} log file open failed, inheriting stdio: ${err instanceof Error ? err.message : err}`);
        if (outFd !== undefined) { try { closeSync(outFd); } catch { /* */ } outFd = undefined; }
        if (errFd !== undefined) { try { closeSync(errFd); } catch { /* */ } errFd = undefined; }
      }
    }
    // Bot daemons need their 0-based index (BOTMUX_BOT_INDEX); the dashboard is
    // app-agnostic and takes only the shared base env (it loads its own
    // ~/.botmux/.env H5 family in index-dashboard.ts). Injecting a bot index
    // into the dashboard would be meaningless and misleading, so gate it on the
    // 'daemon' entry.
    //
    // An EXTERNAL member takes neither: it is not a bot (no index) and it is not
    // our code, so it gets the base env with the session-scoped families removed.
    // See scrubExternalMemberEnv for why our own members do not need this (they
    // scrub in their own boot) and why an external command does.
    //
    // ORDER IS LOAD-BEARING: the spec's own `env` is merged BEFORE the scrub, so
    // the scrub has the last word and a plugin manifest cannot revive a key we
    // deliberately strip. This is the order the pm2 path used and stated outright
    // ("applies it AFTER the manifest env merge, so a plugin manifest cannot
    // revive a scrubbed key"), with a test pinning it. Merging
    // after the scrub would silently undo it for exactly the keys that matter
    // (a sibling's CLI home, the dashboard app secret, the graceful sentinel).
    // A service needing its own data root must resolve it internally.
    let child: ChildProcess;
    try {
      let childEnv: NodeJS.ProcessEnv;
      // The spawn cwd is decided here and reused below. The env scrub must resolve
      // RELATIVE manifest values against this same cwd: a manifest can pair a
      // relative session-shaped TMPDIR with its own absolute cwd, and resolving
      // against the supervisor's cwd would let the value evade the layout check
      // while the child resolves it back to the session scratch.
      const childCwd = spec.external?.cwd ?? this.opts.cwd;
      if (spec.external) {
        childEnv = { ...externalParentEnv(this.opts.daemonEnv, spec.external.envInheritance), ...(spec.external.env ?? {}) };
        scrubExternalMemberEnv(childEnv);
        scrubSessionTempEnv(childEnv, childCwd);
      } else if (entry === 'daemon') {
        childEnv = { ...this.opts.daemonEnv, BOTMUX_BOT_INDEX: String(spec.botIndex) };
      } else {
        childEnv = { ...this.opts.daemonEnv };
      }
      child = spawn(command, [...nodeArgs, ...args], {
        cwd: childCwd,
        stdio,
        env: childEnv,
        windowsHide: true,
      });
    } finally {
      // The child dup'd the fds (or spawn/env setup threw before exec); close
      // our parent copies unconditionally so we never leak one per respawn.
      if (outFd !== undefined) { try { closeSync(outFd); } catch { /* */ } }
      if (errFd !== undefined) { try { closeSync(errFd); } catch { /* */ } }
    }
    let spawned = false;
    const ready = new Promise<void>((resolve, reject) => {
      child.once('spawn', () => { spawned = true; resolve(); });
      child.once('error', reject);
    });
    // Automatic restarts have no awaiting caller; onChildExit still records
    // their failures. Explicit plugin starts await the same exec boundary.
    void ready.catch(() => {});
    this.spawnReady.set(child, ready);
    const now = new Date().toISOString();

    // Persist the new generation + pid atomically, bumping generation on restart.
    let generation = 0;
    let expectedOwner: number | undefined;
    const recordGeneration = (cur: FleetState): FleetState => {
      const existing = cur.procs.find((p) => p.name === spec.name);
      if (existing) {
        // Reusing an index/name for a different application must not leave the
        // previous identity attached to this newly spawned generation.
        existing.appId = spec.appId;
        existing.pid = child.pid ?? 0;
        existing.generation += 1;
        existing.status = 'online';
        existing.startedAt = now;
        existing.lastExitCode = null;
        // A crash-driven respawn (isRestart) must PRESERVE restarts — that's the
        // running tally the exit handler compares against maxRestarts. But a fresh
        // operator-initiated start (isRestart=false: `botmux start` reconcile or
        // start-bot) gives the bot a CLEAN restart budget; otherwise a proc that
        // crashlooped in a previous supervisor generation would carry its stale
        // count and enter the cooldown instead of getting a full fast budget.
        if (!isRestart) existing.restarts = 0;
        // Record which config this generation was actually started from, so the
        // caller can later tell "running, but from a stale definition" apart from
        // "running and current". Only external members have one.
        if (spec.external?.configHash !== undefined) existing.configHash = spec.external.configHash;
        else delete existing.configHash;
        if (startCommandId) existing.startCommandId = startCommandId;
        else delete existing.startCommandId;
        if (child.pid) {
          existing.processStart = readFleetDurableProcessIdentity(child.pid);
          existing.pidNamespace = runtime.readPidNamespace(child.pid);
        }
      } else {
        const fresh = freshProc(spec.name, spec.appId, child.pid ?? 0, now, spec.external?.configHash);
        if (startCommandId) fresh.startCommandId = startCommandId;
        if (child.pid) {
          fresh.processStart = readFleetDurableProcessIdentity(child.pid);
          fresh.pidNamespace = runtime.readPidNamespace(child.pid);
        }
        cur.procs.push(fresh);
      }
      generation = existing?.generation ?? cur.procs[cur.procs.length - 1].generation;
      expectedOwner = cur.supervisorPid;
      return cur;
    };
    try {
      mutateFleetState(this.opts.statePath, recordGeneration);
    } catch (error) {
      // An atomic rename may have succeeded before an error was reported. Only
      // the exact generation from this attempted write can establish ownership.
      const snapshot = readFleetState(this.opts.statePath);
      const recorded = snapshot?.procs.find(p => p.name === spec.name);
      if (!child.pid || !generation || snapshot?.supervisorPid !== expectedOwner
        || recorded?.pid !== child.pid || recorded.appId !== spec.appId
        || recorded.generation !== generation || recorded.status !== 'online' || recorded.startedAt !== now) {
        if (child.pid) {
          this.failedAdmissions.set(spec, child);
          child.once('exit', () => this.failedAdmissions.delete(spec));
          child.on('error', err => this.log(`unrecorded ${spec.name} child error: ${err.message}`));
          // Signal our own child handle, never a PID retrieved from a possibly
          // stale row. Its exit must not enter normal crash-restart accounting.
          try { child.kill('SIGKILL'); } catch (err) { this.log(`could not stop unrecorded ${spec.name}: ${err}`); }
        }
        throw error;
      }
      this.log(`verified ${spec.name} generation ${generation} after a fleet-state write error`);
    }

    this.children.set(spec.name, child);
    this.liveGeneration.set(spec.name, generation);
    this.activeSpecSignatures.set(spec.name, JSON.stringify(spec));
    if (spec.external?.restartPolicy) this.policySpawnedAt.set(spec.name, this.now());
    else this.policySpawnedAt.delete(spec.name);
    this.log(`${isRestart ? 'restarted' : 'started'} ${spec.name} (pid ${child.pid}, gen ${generation})`);

    child.on('exit', (code, signal) => this.onChildExit(spec, generation, { code, signal }));
    child.on('error', (err) => {
      this.log(`${spec.name} child error: ${err.message}`);
      // A failed kill/send is not evidence of exit. Keep tracking a spawned
      // child until its exit event, especially when removal must fail closed.
      if (!spawned) this.onChildExit(spec, generation, { code: 1, signal: null });
    });
    return 'started';
  }

  private handleAutomaticSpawnFailure(
    spec: FleetBotSpec,
    error: unknown,
    startCommandId?: string,
  ): void {
    this.log(`scheduled start of ${spec.name} failed: ${error instanceof Error ? error.message : String(error)}`);
    if (this.stopping || this.explicitStop.has(spec.name)) return;
    if (this.knownSpecs.get(spec.name)?.appId !== spec.appId) return;
    const current = readFleetState(this.opts.statePath)?.procs.find(p => p.name === spec.name);
    const exit: ChildExit = { code: 1, signal: null };
    if (spec.external?.autorestart === false) {
      this.markStopped(spec.name, exit, 'stopped');
      return;
    }
    if (spec.external?.restartPolicy) {
      this.onPolicyMemberExit(spec, spec.external.restartPolicy, exit, current?.restarts ?? 0, startCommandId, 0);
      return;
    }
    this.scheduleCrashRestart(spec, exit, startCommandId, current, 0);
  }

  private onChildExit(spec: FleetBotSpec, generation: number, exit: ChildExit): void {
    // Generation guard: ignore an exit from a child we already replaced. A stale
    // exit must never mutate the newer generation's row or trigger a double spawn.
    if (this.liveGeneration.get(spec.name) !== generation) return;
    // Consume this generation atomically so duplicate terminal events (e.g.
    // spawn error + exit) run exit handling at most once.
    this.liveGeneration.delete(spec.name);
    this.activeSpecSignatures.delete(spec.name);
    this.children.delete(spec.name);
    if (this.stopping) return;

    // Explicit stop-bot: this exit is operator-intended, not a crash. Suppress the
    // restart and mark it stopped, then clear the one-shot mark. (A SIGTERM exit
    // looks like a crash to decideOnExit, so this check must come first.)
    if (this.explicitStop.has(spec.name)) {
      this.explicitStop.delete(spec.name);
      this.log(`${spec.name} stopped by operator (stop-bot); not restarting`);
      this.markStopped(spec.name, exit, 'stopped'); // clears liveGeneration too
      return;
    }

    const current = readFleetState(this.opts.statePath)?.procs.find((p) => p.name === spec.name);
    if (spec.external?.autorestart === false) {
      this.markStopped(spec.name, exit, 'stopped');
      return;
    }
    // A member that brought its own restart policy is decided by it; every
    // other member continues below on the supervisor-wide policy, unchanged.
    if (spec.external?.restartPolicy) {
      this.onPolicyMemberExit(spec, spec.external.restartPolicy, exit, current?.restarts ?? 0);
      return;
    }
    this.scheduleCrashRestart(spec, exit, undefined, current);
  }

  private scheduleCrashRestart(
    spec: FleetBotSpec,
    exit: ChildExit,
    startCommandId?: string,
    current: FleetProcState | undefined = readFleetState(this.opts.statePath)?.procs.find(p => p.name === spec.name),
    uptimeMs = current?.startedAt ? Date.now() - Date.parse(current.startedAt) : 0,
  ): void {
    // The 90 sentinel is honoured ONLY for stops this supervisor itself
    // requested — the two guards above (stopping / explicitStop) are the sole
    // record of that intent. A 90 reaching here is therefore an UNSOLICITED
    // graceful exit: a signal from outside the supervision tree (recorded
    // twice on this box: an unrelated shell ran `pkill -f index-daemon.js` as
    // probe cleanup and retired the entire 55-daemon fleet for hours, because
    // every daemon exited 90 and was trusted at its word), a hand-typed
    // `kill -TERM <pid>`, and so on. Refuse the sentinel in that case and
    // self-heal exactly like a crash; an operator who genuinely wants a daemon
    // to stay down uses `botmux stop-bot` (explicitStop). External members
    // already refused it for the same reason — 90 is our private handshake, not
    // proof that a stop was requested through the sanctioned channel.
    const unsolicited = exit.code === FLEET_GRACEFUL_EXIT_CODE && exit.signal === null;
    // Graceful ('stop') was already consumed by the stopping / explicitStop
    // guards above this point. Unexpected exits always retain a retry timer.
    const decision = decideCrashExit({ restarts: current?.restarts ?? 0 }, this.policy, uptimeMs);
    // restart: record the bump, then respawn after the backoff.
    mutateFleetState(this.opts.statePath, (cur) => {
      const p = cur.procs.find((x) => x.name === spec.name);
      if (p) { p.restarts = decision.nextRestarts; p.status = 'launching'; p.pid = 0; p.lastExitCode = exit.code; }
      return cur;
    });
    this.log(
      unsolicited
        ? `${spec.name} exited graceful sentinel (${FLEET_GRACEFUL_EXIT_CODE}) WITHOUT a supervisor-initiated stop `
          + `(likely an external signal, e.g. pkill/kill -TERM); restarting instead of retiring`
        : `${spec.name} crashed (code=${exit.code} signal=${exit.signal}); restart ${decision.nextRestarts}/${this.policy.maxRestarts} in ${decision.delayMs}ms`,
    );
    // The restart timer MUST keep the event loop alive: when the crashed child
    // was the supervisor's only live handle, an unref'd timer would let the loop
    // drain and the supervisor would exit mid-backoff — never respawning the bot
    // (observed under bun: single-bot fleet, child crashloops, supervisor dies
    // after scheduling the first restart). A ref'd timer holds the process until
    // the respawn fires. (stopOne's kill timer stays unref'd — it's a shutdown
    // safety net that must NOT keep the loop alive.)
    this.scheduleRestartTimer(spec.name, decision.delayMs, () => {
      const currentSpec = this.knownSpecs.get(spec.name);
      if (currentSpec && currentSpec.appId !== spec.appId) return;
      this.spawnBot(currentSpec ?? spec, true, undefined, startCommandId);
    });
  }

  /**
   * Unsolicited exit of a member with an ExternalRestartPolicy (operator and
   * fleet stops were handled before this point, exactly as for every member).
   * A no-restart exit code parks the member 'errored'; anything else restarts
   * it after an exponential backoff (not the supervisor-wide cooldown). A generation
   * that stayed up for stableRunMs starts a new streak.
   *
   * The respawn uses the spec this supervisor holds at that moment — a group
   * reconcile may have refreshed it since this generation was spawned.
   */
  private onPolicyMemberExit(
    spec: FleetBotSpec,
    policy: ExternalRestartPolicy,
    exit: ChildExit,
    restarts: number,
    startCommandId?: string,
    ranMs?: number,
  ): void {
    const spawnedAt = this.policySpawnedAt.get(spec.name);
    const effectiveRanMs = ranMs ?? (spawnedAt === undefined ? 0 : this.now() - spawnedAt);
    // A new incarnation overwrites this on spawn. No later admission failure may
    // inherit the just-exited generation's stable run and reset its own streak.
    this.policySpawnedAt.delete(spec.name);
    const decision = decideExternalPolicyExit({ restarts, ranMs: effectiveRanMs }, exit, policy);
    if (decision.action === 'park') {
      this.log(`${spec.name} exited with no-restart code ${exit.code}; parking errored`);
      this.markStopped(spec.name, exit, 'errored');
      return;
    }
    mutateFleetState(this.opts.statePath, (cur) => {
      const p = cur.procs.find((x) => x.name === spec.name);
      if (p) {
        p.restarts = decision.nextRestarts;
        p.status = 'launching';
        p.pid = 0;
        p.lastExitCode = exit.code;
      }
      return cur;
    });
    this.log(
      `${spec.name} exited (code=${exit.code} signal=${exit.signal}); `
      + `restart ${decision.nextRestarts} in ${decision.delayMs}ms`,
    );
    // Ref'd for the same reason as the supervisor-wide restart timer: it may be
    // the only handle keeping the supervisor's event loop alive.
    this.scheduleRestartTimer(spec.name, decision.delayMs, () => {
      const currentSpec = this.knownSpecs.get(spec.name);
      if (currentSpec && currentSpec.appId !== spec.appId) return;
      this.spawnBot(currentSpec ?? spec, true, undefined, startCommandId);
    });
  }

  private markStopped(name: string, exit: ChildExit, status: 'stopped' | 'errored'): void {
    mutateFleetState(this.opts.statePath, (cur) => {
      const p = cur.procs.find((x) => x.name === name);
      if (p) { p.status = status; p.pid = 0; p.lastExitCode = exit.code; }
      return cur;
    });
    this.liveGeneration.delete(name);
    this.activeSpecSignatures.delete(name);
    this.policySpawnedAt.delete(name);
  }

  /** Graceful stop of the whole fleet: SIGTERM each child, then SIGKILL any that
   *  outlast kill_timeout. Cancels pending restart timers first so a mid-backoff
   *  crash can't respawn during shutdown. Resolves when all children are gone.
   *  Finalizes owned rows and clears supervisorPid, retaining unresolved orphan
   *  rows — onChildExit is short-circuited while stopping. */
  async stopAll(): Promise<void> {
    this.stopping = true;
    for (const deferred of this.deferredStarts.values()) deferred.resolve('deferred');
    this.deferredStarts.clear();
    for (const name of [...this.restartTimers.keys()]) this.clearRestartTimer(name);
    // A staggered cold start that has not fired yet must not spawn after the stop.
    for (const t of this.startStaggerTimers.values()) clearTimeout(t);
    this.startStaggerTimers.clear();
    const pending = [...this.children.entries()];
    const failedAdmissionEntries = [...this.failedAdmissions.entries()];
    // A failed admission owns the child handle but never the durable name.
    // Waiting for that child must not mark a live successor's row as stopped.
    const [childResults, failedAdmissionResults] = await Promise.all([
      Promise.allSettled(pending.map(([name, child]) => this.stopOne(name, child))),
      Promise.allSettled(failedAdmissionEntries.map(([spec, child]) => this.stopOne(spec.name, child))),
    ]);
    await Promise.allSettled(this.orphanStops.values());
    const stoppedOwned = new Set<string>();
    let firstError: unknown;
    let hasError = false;
    childResults.forEach((result, idx) => {
      const [name, child] = pending[idx];
      if (result.status === 'fulfilled') {
        stoppedOwned.add(name);
        if (this.children.get(name) === child) this.children.delete(name);
        this.liveGeneration.delete(name);
        this.activeSpecSignatures.delete(name);
        this.explicitStop.delete(name);
      } else if (!hasError) {
        hasError = true;
        firstError = result.reason;
      }
    });
    for (const result of failedAdmissionResults) {
      if (result.status === 'rejected' && !hasError) {
        hasError = true;
        firstError = result.reason;
      }
    }
    this.policySpawnedAt.clear();
    // Reflect the stop in the durable record. onChildExit ignored these exits
    // (stopping=true), so without this the state file would keep the now-dead
    // pids as 'online'. Clear supervisorPid too: this supervisor is exiting.
    const identityRuntime = this.opts.processIdentityRuntime ?? fleetProcessIdentityRuntime;
    mutateFleetState(this.opts.statePath, (cur) => {
      for (const p of cur.procs) {
        // Unverifiable/failed orphan retirement or an owned child whose stop
        // failed while still alive must survive shutdown for the next
        // supervisor/operator; do not turn a live PID into a stopped row.
        // pid=0 is a pending retry, not an orphan; kill(0, 0) probes our group.
        if (p.pid > 1 && !stoppedOwned.has(p.name)
          && identityRuntime.pidExists(p.pid) && !isRecycledPid(p, identityRuntime)) continue;
        if (p.status === 'online' || p.status === 'launching') { p.status = 'stopped'; p.pid = 0; }
      }
      cur.supervisorPid = 0;
      delete cur.supervisorProcessStart;
      delete cur.supervisorPidNamespace;
      delete cur.supervisorCommand;
      return cur;
    });
    if (hasError) throw firstError;
  }

  private stopOne(name: string, child: ChildProcess): Promise<void> {
    if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
    return new Promise((resolve, reject) => {
      let done = false;
      const timeout = this.knownSpecs.get(name)?.external?.killTimeoutMs ?? this.killTimeoutMs;
      const childExited = () => child.exitCode !== null || child.signalCode !== null
        || (child.pid !== undefined && (isLinuxZombie(child.pid) || !pidNotProvablyGone(child.pid)));
      let deadline: ReturnType<typeof setTimeout> | undefined;
      const cleanupListeners = () => {
        child.removeListener('exit', finish);
        child.removeListener('close', finish);
        child.removeListener('error', onError);
      };
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(killTimer);
        if (deadline) clearTimeout(deadline);
        cleanupListeners();
        resolve();
      };
      const onError = () => {
        if (done) return;
        // A child with pid === undefined never spawned (e.g. ENOENT/EACCES)
        // and will never emit 'exit'. Keep tracking a live child (pid !== undefined)
        // when signalling fails (e.g. kill EPERM) until exit or the deadline.
        if (child.pid === undefined || childExited()) finish();
      };
      const failIfNotExited = () => {
        if (done) return;
        // A paused supervisor can resume after the child has exited but before
        // its exit listener ran. Terminal child/kernel state wins over the timer;
        // rejecting here would skip stopAll's durable state reconciliation.
        if (childExited()) { finish(); return; }
        done = true;
        cleanupListeners();
        reject(new Error(`fleet: stop not confirmed for ${name}`));
      };
      const killTimer = setTimeout(() => {
        if (done) return;
        if (childExited()) { finish(); return; }
        try { child.kill('SIGKILL'); } catch { /* already gone */ }
        if (childExited()) { finish(); return; }
        // Start the confirmation window only after escalation. If the host was
        // paused, the graceful and hard-stop timers must not expire back-to-back
        // before the child's exit can be observed.
        deadline = setTimeout(failIfNotExited, 5_000);
      }, timeout);
      killTimer.unref?.();
      child.once('exit', finish);
      child.once('close', finish);
      child.on('error', onError);
      try { child.kill('SIGTERM'); } catch { /* wait for exit or the deadline */ }
    });
  }
}
