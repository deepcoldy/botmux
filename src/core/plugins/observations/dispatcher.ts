import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import { loadBotConfigsCached, type BotConfig } from '../../../bot-registry.js';
import { config } from '../../../config.js';
import { readGlobalConfig, type GlobalConfig } from '../../../global-config.js';
import { readPluginRegistrySnapshot } from '../../../services/plugin-registry-store.js';
import { loopbackFetch, type LoopbackFetchInit } from '../../loopback-fetch.js';
import type { PluginObservationEvent, PluginObservationSource } from '../../cognition/types.js';
import { readPluginObservationsToken } from '../card-actions/auth.js';
import { resolveEffectivePluginIds } from '../effective.js';
import { parseValidTcpPort } from '../service-manager.js';
import type { PluginObservationsContribution, PluginRegistryFile } from '../types.js';
import {
  resolveRunningPluginServiceTarget,
  type PluginLoopbackTarget,
  type PluginLoopbackTargetResult,
} from '../webhooks/service-target.js';
import {
  buildObservationBatchPayload,
  parsePluginObservationsContribution,
  PLUGIN_OBSERVATIONS_CIRCUIT_BASE_BACKOFF_MS,
  PLUGIN_OBSERVATIONS_CIRCUIT_FAILURE_THRESHOLD,
  PLUGIN_OBSERVATIONS_CIRCUIT_MAX_BACKOFF_MS,
  PLUGIN_OBSERVATIONS_CIRCUIT_RESTART_PROBE_INTERVAL_MS,
  PLUGIN_OBSERVATIONS_DEFAULT_MAX_BATCH_SIZE,
  PLUGIN_OBSERVATIONS_MAX_BODY_BYTES,
  PLUGIN_OBSERVATIONS_MAX_CONCURRENT_PER_PLUGIN,
  PLUGIN_OBSERVATIONS_MAX_QUEUE,
  PLUGIN_OBSERVATIONS_MAX_RESPONSE_BYTES,
  PLUGIN_OBSERVATIONS_TIMEOUT_MS,
  projectObservationEventForPlugin,
} from './protocol.js';

interface QueuedObservation {
  larkAppId: string;
  event: PluginObservationEvent;
}

interface PluginLaneState {
  queue: QueuedObservation[];
  droppedByApp: Map<string, number>;
  inFlight: number;
  drainScheduled: boolean;
  consecutiveFailures: number;
  circuitEpoch: number;
  circuitOpenUntilMs: number;
  circuitBackoffMs: number;
  lastRestartProbeMs: number;
  lastFailedTargetIdentity?: string;
  retryTimer?: ReturnType<typeof setTimeout>;
}

export interface PluginObservationDispatcherDeps {
  readRegistry?: () => PluginRegistryFile;
  loadBots?: () => readonly Pick<BotConfig, 'larkAppId' | 'plugins'>[];
  readGlobalConfig?: () => Pick<GlobalConfig, 'plugins'>;
  resolveTarget?: (pluginId: string) => PluginLoopbackTargetResult;
  forbiddenPorts?: () => ReadonlySet<number>;
  request?: (url: string, init: LoopbackFetchInit) => Promise<Response>;
  now?: () => number;
  createDeliveryId?: () => string;
  setTimer?: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (handle: ReturnType<typeof setTimeout>) => void;
  maxQueue?: number;
  maxConcurrentPerPlugin?: number;
  timeoutMs?: number;
  maxBodyBytes?: number;
  maxResponseBytes?: number;
  circuitFailureThreshold?: number;
  circuitBaseBackoffMs?: number;
  circuitMaxBackoffMs?: number;
  circuitRestartProbeIntervalMs?: number;
}

export interface PluginObservationLaneStats {
  pluginId: string;
  queued: number;
  inFlight: number;
  consecutiveFailures: number;
  circuitOpenUntilMs: number;
  droppedByApp: Record<string, number>;
}

let defaultForbiddenPortsProvider: (() => ReadonlySet<number>) | undefined;

/**
 * Register the host's live forbidden loopback ports provider (daemon IPC,
 * sibling daemons, dashboard, active worker web terminals, and previews) so
 * observation deliveries can never SSRF host endpoints or leak bearer tokens.
 */
export function setDefaultPluginObservationForbiddenPorts(
  provider: (() => ReadonlySet<number>) | undefined,
): void {
  defaultForbiddenPortsProvider = provider;
}

function collectDefaultObservationForbiddenPorts(
  extra?: () => ReadonlySet<number>,
): Set<number> {
  const ports = new Set<number>();
  const dashboardPort = parseValidTcpPort(config?.dashboard?.port);
  if (dashboardPort !== undefined) ports.add(dashboardPort);
  const envIpcPort = parseValidTcpPort(process.env.BOTMUX_DAEMON_IPC_PORT);
  if (envIpcPort !== undefined) ports.add(envIpcPort);
  if (defaultForbiddenPortsProvider) {
    try {
      for (const port of defaultForbiddenPortsProvider()) {
        if (Number.isInteger(port) && port > 0) ports.add(port);
      }
    } catch { /* best-effort; caller ports still applied */ }
  }
  if (extra) {
    for (const port of extra()) {
      if (Number.isInteger(port) && port > 0) ports.add(port);
    }
  }
  return ports;
}

function targetIdentity(target: PluginLoopbackTarget): string {
  return `${target.pid}:${target.processStart}:${target.port}`;
}

/**
 * Drain and discard up to `maxBytes` of an HTTP response body, then cancel any
 * remainder so oversized or stalled upstream responses cannot leak sockets or
 * memory. Always unblocks immediately when `signal` aborts even if the stream
 * itself does not listen to the fetch AbortSignal.
 */
async function discardResponseBodyLimited(
  response: Response,
  maxBytes: number,
  signal: AbortSignal,
): Promise<void> {
  const body = response.body;
  if (!body) return;
  const reader = body.getReader();
  const onAbort = () => {
    void reader.cancel(signal.reason).catch(() => {});
  };
  if (signal.aborted) {
    onAbort();
    try { reader.releaseLock(); } catch { /* ignore */ }
    throw signal.reason ?? new Error('aborted');
  }
  signal.addEventListener('abort', onAbort, { once: true });
  let total = 0;
  try {
    while (true) {
      if (signal.aborted) {
        await reader.cancel(signal.reason).catch(() => {});
        throw signal.reason ?? new Error('aborted');
      }
      const { done, value } = await reader.read();
      if (signal.aborted) {
        throw signal.reason ?? new Error('aborted');
      }
      if (done) break;
      total += value?.byteLength ?? 0;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        break;
      }
    }
  } finally {
    signal.removeEventListener('abort', onAbort);
    try { reader.releaseLock(); } catch { /* ignore */ }
  }
}

/**
 * Non-blocking, per-plugin bounded observation dispatcher.
 *
 * Guarantees:
 * - O(1) synchronous `emit()` enqueue on the hot path; never throws, never awaits.
 * - Strict per-bot visibility via `resolveEffectivePluginIds(bot, global)` checked
 *   both at enqueue and right before loopback delivery (revocation takes effect
 *   immediately on queued and in-flight events).
 * - Host port SSRF protection via `forbiddenPorts` (blocks Dashboard, Daemon IPC,
 *   worker terminals, and previews from ever receiving observation bearer tokens).
 * - Independent per-plugin bounded queue (max 256; drops oldest and tracks
 *   `droppedSinceLastDelivery` per `(pluginId, larkAppId)` across failed deliveries
 *   until a 2xx delivery succeeds).
 * - Hard 2s timeout, <= 64 KiB body cap, <= 1 KiB ignored response body, 3xx
 *   redirects treated as failures, zero retries, max 2 concurrent requests per
 *   plugin, and 3-failure exponential backoff circuit breaker (5s -> 60s) with
 *   throttled restart probing so service recovery auto-releases without I/O storms.
 */
export class PluginObservationDispatcher {
  private readonly readRegistry: () => PluginRegistryFile;
  private readonly loadBots: () => readonly Pick<BotConfig, 'larkAppId' | 'plugins'>[];
  private readonly readGlobal: () => Pick<GlobalConfig, 'plugins'>;
  private readonly resolveTarget: (pluginId: string) => PluginLoopbackTargetResult;
  private readonly request: (url: string, init: LoopbackFetchInit) => Promise<Response>;
  private readonly now: () => number;
  private readonly createDeliveryId: () => string;
  private readonly setTimer: (fn: () => void, ms: number) => ReturnType<typeof setTimeout>;
  private readonly clearTimer: (handle: ReturnType<typeof setTimeout>) => void;

  private readonly maxQueue: number;
  private readonly maxConcurrentPerPlugin: number;
  private readonly timeoutMs: number;
  private readonly maxBodyBytes: number;
  private readonly maxResponseBytes: number;
  private readonly circuitFailureThreshold: number;
  private readonly circuitBaseBackoffMs: number;
  private readonly circuitMaxBackoffMs: number;
  private readonly circuitRestartProbeIntervalMs: number;

  private readonly lanes = new Map<string, PluginLaneState>();
  private readonly activeControllers = new Set<AbortController>();
  private readonly inFlightPromises = new Set<Promise<void>>();
  private stopped = false;

  constructor(deps: PluginObservationDispatcherDeps = {}) {
    this.readRegistry = deps.readRegistry ?? readPluginRegistrySnapshot;
    this.loadBots = deps.loadBots ?? (() => loadBotConfigsCached({ strictRead: true }));
    this.readGlobal = deps.readGlobalConfig ?? (() => readGlobalConfig({ fresh: true }));
    this.resolveTarget = deps.resolveTarget
      ?? (pluginId => resolveRunningPluginServiceTarget(pluginId, {
        readToken: readPluginObservationsToken,
        forbiddenPorts: () => collectDefaultObservationForbiddenPorts(deps.forbiddenPorts),
      }));
    this.request = deps.request ?? loopbackFetch;
    this.now = deps.now ?? (() => Date.now());
    this.createDeliveryId = deps.createDeliveryId ?? randomUUID;
    this.setTimer = deps.setTimer ?? ((fn, ms) => {
      const handle = setTimeout(fn, ms);
      handle.unref?.();
      return handle;
    });
    this.clearTimer = deps.clearTimer ?? (handle => clearTimeout(handle));

    this.maxQueue = Math.max(1, Math.floor(deps.maxQueue ?? PLUGIN_OBSERVATIONS_MAX_QUEUE));
    this.maxConcurrentPerPlugin = Math.max(
      1,
      Math.floor(deps.maxConcurrentPerPlugin ?? PLUGIN_OBSERVATIONS_MAX_CONCURRENT_PER_PLUGIN),
    );
    this.timeoutMs = Math.max(1, Math.floor(deps.timeoutMs ?? PLUGIN_OBSERVATIONS_TIMEOUT_MS));
    this.maxBodyBytes = Math.max(512, Math.floor(deps.maxBodyBytes ?? PLUGIN_OBSERVATIONS_MAX_BODY_BYTES));
    this.maxResponseBytes = Math.max(64, Math.floor(deps.maxResponseBytes ?? PLUGIN_OBSERVATIONS_MAX_RESPONSE_BYTES));
    this.circuitFailureThreshold = Math.max(
      1,
      Math.floor(deps.circuitFailureThreshold ?? PLUGIN_OBSERVATIONS_CIRCUIT_FAILURE_THRESHOLD),
    );
    this.circuitBaseBackoffMs = Math.max(
      1,
      Math.floor(deps.circuitBaseBackoffMs ?? PLUGIN_OBSERVATIONS_CIRCUIT_BASE_BACKOFF_MS),
    );
    this.circuitMaxBackoffMs = Math.max(
      this.circuitBaseBackoffMs,
      Math.floor(deps.circuitMaxBackoffMs ?? PLUGIN_OBSERVATIONS_CIRCUIT_MAX_BACKOFF_MS),
    );
    this.circuitRestartProbeIntervalMs = Math.max(
      0,
      Math.floor(deps.circuitRestartProbeIntervalMs ?? PLUGIN_OBSERVATIONS_CIRCUIT_RESTART_PROBE_INTERVAL_MS),
    );
  }

  /**
   * Synchronous O(1) hot-path entry point. Never throws and never awaits.
   * When no installed plugin declares `contributions.observations`, exits
   * immediately without reading bot or global configs.
   */
  emit(larkAppId: string, event: PluginObservationEvent): void {
    this.emitLazy(larkAppId, event.source, () => event);
  }

  /**
   * Lazy variant for hot paths: checks subscriber existence BEFORE constructing
   * or sanitizing the observation event, guaranteeing zero per-message work
   * when no observation plugin subscribes to `(larkAppId, source)`.
   */
  emitLazy(
    larkAppId: string,
    source: PluginObservationSource,
    buildEvent: () => PluginObservationEvent | undefined,
  ): void {
    if (this.stopped) return;
    if (!larkAppId || typeof larkAppId !== 'string') return;
    try {
      const subscribers = this.resolveSubscribersForEvent(larkAppId, source);
      if (subscribers.length === 0) return;

      const event = buildEvent();
      if (!event) return;
      for (const { pluginId, contribution } of subscribers) {
        const lane = this.getOrCreateLane(pluginId);
        // Project immediately at enqueue so `textPreview` is never retained in
        // memory for metadata-only subscribers (`includeTextPreview !== true`).
        const projected = projectObservationEventForPlugin(event, contribution.includeTextPreview === true);
        if (lane.queue.length >= this.maxQueue) {
          const evicted = lane.queue.shift();
          if (evicted) this.incrementDropped(lane, evicted.larkAppId, 1);
        }
        lane.queue.push({ larkAppId, event: projected });
        this.scheduleDrain(pluginId, lane);
      }
    } catch {
      // Fail-closed isolation: observation dispatch must never perturb hot paths.
    }
  }

  /** Cancel timers, abort in-flight deliveries, and clear buffered state. */
  stop(): void {
    this.stopped = true;
    for (const controller of this.activeControllers) {
      try { controller.abort(); } catch { /* ignore */ }
    }
    this.activeControllers.clear();
    for (const lane of this.lanes.values()) {
      if (lane.retryTimer !== undefined) {
        this.clearTimer(lane.retryTimer);
        lane.retryTimer = undefined;
      }
      lane.queue.length = 0;
      lane.droppedByApp.clear();
      lane.drainScheduled = false;
    }
    this.lanes.clear();
  }

  /** Whether this dispatcher has been permanently stopped. */
  isStopped(): boolean {
    return this.stopped;
  }

  /** Test/observability inspection snapshot (read-only copy). */
  snapshotStats(): PluginObservationLaneStats[] {
    const out: PluginObservationLaneStats[] = [];
    for (const [pluginId, lane] of this.lanes.entries()) {
      out.push({
        pluginId,
        queued: lane.queue.length,
        inFlight: lane.inFlight,
        consecutiveFailures: lane.consecutiveFailures,
        circuitOpenUntilMs: lane.circuitOpenUntilMs,
        droppedByApp: Object.fromEntries(lane.droppedByApp.entries()),
      });
    }
    return out;
  }

  /** Await all currently scheduled microtasks and in-flight HTTP deliveries (for tests). */
  async waitForIdle(): Promise<void> {
    await new Promise<void>(resolve => queueMicrotask(resolve));
    while (this.inFlightPromises.size > 0) {
      await Promise.allSettled([...this.inFlightPromises]);
      await new Promise<void>(resolve => queueMicrotask(resolve));
    }
  }

  private getOrCreateLane(pluginId: string): PluginLaneState {
    let lane = this.lanes.get(pluginId);
    if (!lane) {
      lane = {
        queue: [],
        droppedByApp: new Map(),
        inFlight: 0,
        drainScheduled: false,
        consecutiveFailures: 0,
        circuitEpoch: 0,
        circuitOpenUntilMs: 0,
        circuitBackoffMs: 0,
        lastRestartProbeMs: 0,
      };
      this.lanes.set(pluginId, lane);
    }
    return lane;
  }

  private incrementDropped(lane: PluginLaneState, larkAppId: string, delta: number): void {
    if (delta <= 0) return;
    lane.droppedByApp.set(larkAppId, (lane.droppedByApp.get(larkAppId) ?? 0) + delta);
  }

  private pruneLaneIfIdle(pluginId: string, lane: PluginLaneState, registry?: PluginRegistryFile): void {
    if (
      lane.queue.length > 0
      || lane.inFlight > 0
      || lane.retryTimer !== undefined
    ) {
      return;
    }
    try {
      const record = (registry ?? this.readRegistry()).plugins[pluginId];
      if (!record?.contributions?.service || !record.contributions.observations) {
        lane.droppedByApp.clear();
        this.lanes.delete(pluginId);
      }
    } catch {
      // Leave lane untouched on transient read failure.
    }
  }

  private resolveSubscribersForEvent(
    larkAppId: string,
    source: PluginObservationSource,
  ): Array<{ pluginId: string; contribution: PluginObservationsContribution }> {
    const registry = this.readRegistry();
    // Reap idle lanes for plugins that were uninstalled or stopped declaring
    // observations even when they held unacknowledged drops or never drained again.
    if (this.lanes.size > 0) {
      for (const [pluginId, lane] of [...this.lanes.entries()]) {
        this.pruneLaneIfIdle(pluginId, lane, registry);
      }
    }
    const candidates: Array<{ pluginId: string; contribution: PluginObservationsContribution }> = [];
    for (const record of Object.values(registry.plugins)) {
      if (!record?.id || !record.contributions?.service || !record.contributions.observations) continue;
      try {
        const contribution = parsePluginObservationsContribution(record.contributions.observations);
        if (contribution.sources.includes(source)) {
          candidates.push({ pluginId: record.id, contribution });
        }
      } catch {
        // Ignore malformed/tampered contribution records fail-closed.
      }
    }
    // Fast path: zero observation plugins subscribed to this source.
    if (candidates.length === 0) return [];

    const bots = this.loadBots();
    const bot = bots.find(item => item.larkAppId === larkAppId);
    if (!bot) return [];
    const effective = new Set(resolveEffectivePluginIds(bot, this.readGlobal()));
    return candidates.filter(candidate => effective.has(candidate.pluginId));
  }

  private resolveLiveContributionForBot(
    pluginId: string,
    larkAppId: string,
  ): PluginObservationsContribution | undefined {
    try {
      const bots = this.loadBots();
      const bot = bots.find(item => item.larkAppId === larkAppId);
      if (!bot) return undefined;
      if (!resolveEffectivePluginIds(bot, this.readGlobal()).includes(pluginId)) return undefined;
      const record = this.readRegistry().plugins[pluginId];
      if (record?.id !== pluginId || !record.contributions?.service || !record.contributions.observations) {
        return undefined;
      }
      return parsePluginObservationsContribution(record.contributions.observations);
    } catch {
      return undefined;
    }
  }

  private scheduleDrain(pluginId: string, lane: PluginLaneState): void {
    if (this.stopped || lane.drainScheduled) return;
    lane.drainScheduled = true;
    queueMicrotask(() => {
      lane.drainScheduled = false;
      if (this.stopped) return;
      this.drainLane(pluginId, lane);
    });
  }

  private armRetryTimer(pluginId: string, lane: PluginLaneState, delayMs: number): void {
    if (this.stopped || lane.retryTimer !== undefined) return;
    const boundedDelay = Math.max(1, Math.floor(delayMs));
    lane.retryTimer = this.setTimer(() => {
      lane.retryTimer = undefined;
      if (this.stopped) return;
      this.drainLane(pluginId, lane);
    }, boundedDelay);
  }

  private drainLane(pluginId: string, lane: PluginLaneState): void {
    if (this.stopped) return;
    if (lane.queue.length === 0) {
      this.pruneLaneIfIdle(pluginId, lane);
      return;
    }

    while (!this.stopped && lane.queue.length > 0) {
      const isHalfOpenOrTripped = lane.consecutiveFailures >= this.circuitFailureThreshold;
      const allowedConcurrency = isHalfOpenOrTripped ? 1 : this.maxConcurrentPerPlugin;
      if (lane.inFlight >= allowedConcurrency) return;

      const currentMs = this.now();
      let prefetchedTarget: PluginLoopbackTargetResult | undefined;

      if (lane.circuitOpenUntilMs > currentMs) {
        // Throttle open-circuit restart probes (default >= 1s) so high-rate
        // event bursts during an outage cannot cause synchronous disk/ps storms.
        const mayProbeRestart = currentMs - lane.lastRestartProbeMs >= this.circuitRestartProbeIntervalMs;
        if (!mayProbeRestart) {
          this.armRetryTimer(pluginId, lane, lane.circuitOpenUntilMs - currentMs);
          return;
        }
        lane.lastRestartProbeMs = currentMs;
        prefetchedTarget = this.resolveTarget(pluginId);
        const recovered = prefetchedTarget.ok
          && targetIdentity(prefetchedTarget) !== lane.lastFailedTargetIdentity;
        if (!recovered) {
          this.armRetryTimer(pluginId, lane, lane.circuitOpenUntilMs - currentMs);
          return;
        }
        // Service recovered with a new live process identity: reset breaker.
        lane.consecutiveFailures = 0;
        lane.circuitOpenUntilMs = 0;
        lane.circuitBackoffMs = 0;
        lane.lastRestartProbeMs = 0;
        lane.lastFailedTargetIdentity = undefined;
        if (lane.retryTimer !== undefined) {
          this.clearTimer(lane.retryTimer);
          lane.retryTimer = undefined;
        }
      }

      const headAppId = lane.queue[0]!.larkAppId;
      const contribution = this.resolveLiveContributionForBot(pluginId, headAppId);
      if (!contribution) {
        // Plugin was uninstalled, stopped declaring observations, or disabled
        // for this bot while events were queued: purge this bot's queued events
        // and drop counter immediately (zero leakage after revocation).
        this.purgeAppFromLane(lane, headAppId);
        continue;
      }

      const maxBatch = contribution.maxBatchSize ?? PLUGIN_OBSERVATIONS_DEFAULT_MAX_BATCH_SIZE;
      const batchEvents = this.dequeueAppBatch(lane, headAppId, maxBatch, contribution);
      if (batchEvents.length === 0) {
        // All queued events for this bot were filtered out by an updated source allow-list.
        continue;
      }

      const target = prefetchedTarget ?? this.resolveTarget(pluginId);
      const startedCircuitEpoch = lane.circuitEpoch;
      const isHalfOpenProbe = lane.consecutiveFailures >= this.circuitFailureThreshold;

      if (!target.ok) {
        // Offline / unverified target: no retry; account dropped events and
        // advance circuit breaker state.
        this.incrementDropped(lane, headAppId, batchEvents.length);
        this.recordFailure(pluginId, lane, startedCircuitEpoch, isHalfOpenProbe, 'offline');
        if (lane.circuitOpenUntilMs > this.now()) return;
        continue;
      }

      const claimedDropped = lane.droppedByApp.get(headAppId) ?? 0;
      lane.droppedByApp.delete(headAppId);

      const payload = buildObservationBatchPayload({
        deliveryId: this.createDeliveryId(),
        larkAppId: headAppId,
        sentAt: new Date(this.now()).toISOString(),
        droppedSinceLastDelivery: claimedDropped,
        events: batchEvents,
        maxBodyBytes: this.maxBodyBytes,
      });

      if (!payload) {
        this.incrementDropped(lane, headAppId, claimedDropped);
        continue;
      }

      // Return any overflow events popped for the 64 KiB cap back to the head
      // in FIFO order before yielding.
      if (payload.overflowEvents.length > 0) {
        const returned = payload.overflowEvents.map(event => ({ larkAppId: headAppId, event }));
        lane.queue.unshift(...returned);
      }

      if (payload.droppedOversizedCount > 0) {
        this.incrementDropped(lane, headAppId, claimedDropped + payload.droppedOversizedCount);
        continue;
      }

      this.dispatchBatch(
        pluginId,
        lane,
        headAppId,
        contribution.endpoint,
        target,
        payload.body,
        payload.envelope.events.length,
        claimedDropped,
        startedCircuitEpoch,
        isHalfOpenProbe,
      );
    }

    this.pruneLaneIfIdle(pluginId, lane);
  }

  private purgeAppFromLane(lane: PluginLaneState, larkAppId: string): void {
    lane.queue = lane.queue.filter(item => item.larkAppId !== larkAppId);
    lane.droppedByApp.delete(larkAppId);
  }

  private dequeueAppBatch(
    lane: PluginLaneState,
    larkAppId: string,
    maxBatch: number,
    contribution: PluginObservationsContribution,
  ): PluginObservationEvent[] {
    const allowedSources = new Set(contribution.sources);
    const includePreview = contribution.includeTextPreview === true;
    const selected: PluginObservationEvent[] = [];
    const remaining: QueuedObservation[] = [];

    for (const item of lane.queue) {
      if (item.larkAppId === larkAppId && selected.length < maxBatch) {
        if (allowedSources.has(item.event.source)) {
          selected.push(projectObservationEventForPlugin(item.event, includePreview));
        }
      } else {
        remaining.push(item);
      }
    }
    lane.queue = remaining;
    return selected;
  }

  private dispatchBatch(
    pluginId: string,
    lane: PluginLaneState,
    larkAppId: string,
    endpoint: string,
    target: PluginLoopbackTarget,
    body: string,
    eventCount: number,
    claimedDropped: number,
    startedCircuitEpoch: number,
    isHalfOpenProbe: boolean,
  ): void {
    const controller = new AbortController();
    this.activeControllers.add(controller);
    const timer = this.setTimer(() => controller.abort(), this.timeoutMs);
    lane.inFlight += 1;

    const url = `http://${target.host}:${target.port}${endpoint}`;
    const deliveryPromise = (async () => {
      let delivered = false;
      try {
        const response = await this.request(url, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${target.token}`,
            'content-type': 'application/json',
            'content-length': String(Buffer.byteLength(body, 'utf8')),
          },
          body,
          signal: controller.signal,
        });
        // Reject all non-2xx responses (including 3xx redirects; loopbackFetch
        // never auto-follows redirects).
        if (response.status >= 200 && response.status < 300) {
          await discardResponseBodyLimited(response, this.maxResponseBytes, controller.signal);
          if (!controller.signal.aborted) {
            delivered = true;
          }
        } else {
          await response.body?.cancel().catch(() => {});
        }
      } catch {
        delivered = false;
      } finally {
        this.clearTimer(timer);
        this.activeControllers.delete(controller);
        lane.inFlight = Math.max(0, lane.inFlight - 1);

        if (!this.stopped) {
          if (delivered) {
            lane.consecutiveFailures = 0;
            lane.circuitOpenUntilMs = 0;
            lane.circuitBackoffMs = 0;
            lane.lastRestartProbeMs = 0;
            lane.lastFailedTargetIdentity = undefined;
            if (lane.retryTimer !== undefined) {
              this.clearTimer(lane.retryTimer);
              lane.retryTimer = undefined;
            }
          } else {
            // Only preserve drops if this bot still authorizes the plugin;
            // revoking while a batch is in flight purges its drop state so
            // re-enabling later never reports stale drops from before revocation.
            if (this.resolveLiveContributionForBot(pluginId, larkAppId)) {
              this.incrementDropped(lane, larkAppId, claimedDropped + eventCount);
            } else {
              this.purgeAppFromLane(lane, larkAppId);
            }
            this.recordFailure(
              pluginId,
              lane,
              startedCircuitEpoch,
              isHalfOpenProbe,
              targetIdentity(target),
            );
          }
          if (lane.queue.length > 0) {
            const nowMs = this.now();
            if (lane.circuitOpenUntilMs <= nowMs) {
              this.scheduleDrain(pluginId, lane);
            } else {
              // Ensure queued events arriving while a concurrent pre-trip wave
              // was unwinding always have an armed wake-up timer (never stranded).
              this.armRetryTimer(pluginId, lane, lane.circuitOpenUntilMs - nowMs);
            }
          } else {
            this.pruneLaneIfIdle(pluginId, lane);
          }
        }
      }
    })();

    this.inFlightPromises.add(deliveryPromise);
    void deliveryPromise.finally(() => {
      this.inFlightPromises.delete(deliveryPromise);
    });
  }

  private recordFailure(
    pluginId: string,
    lane: PluginLaneState,
    startedCircuitEpoch: number,
    isHalfOpenProbe: boolean,
    failedIdentity: string,
  ): void {
    lane.consecutiveFailures += 1;
    lane.lastFailedTargetIdentity = failedIdentity;
    if (lane.consecutiveFailures < this.circuitFailureThreshold) return;

    const currentMs = this.now();
    // Any trailing failure from an earlier pre-trip wave (not a half-open probe)
    // must not double-bump the backoff that another request in the same wave
    // already opened — even if its timeout elapsed after `circuitOpenUntilMs`.
    if (!isHalfOpenProbe && startedCircuitEpoch < lane.circuitEpoch) {
      if (lane.queue.length > 0 && lane.circuitOpenUntilMs > currentMs) {
        this.armRetryTimer(pluginId, lane, lane.circuitOpenUntilMs - currentMs);
      }
      return;
    }

    lane.circuitBackoffMs = lane.circuitBackoffMs === 0
      ? this.circuitBaseBackoffMs
      : Math.min(this.circuitMaxBackoffMs, lane.circuitBackoffMs * 2);
    lane.circuitEpoch += 1;
    lane.circuitOpenUntilMs = currentMs + lane.circuitBackoffMs;
    lane.lastRestartProbeMs = currentMs;
    if (lane.retryTimer !== undefined) {
      this.clearTimer(lane.retryTimer);
      lane.retryTimer = undefined;
    }
    if (lane.queue.length > 0) {
      this.armRetryTimer(pluginId, lane, lane.circuitBackoffMs);
    }
  }
}

let defaultDispatcher: PluginObservationDispatcher | undefined;

export function getDefaultPluginObservationDispatcher(): PluginObservationDispatcher {
  if (!defaultDispatcher) {
    defaultDispatcher = new PluginObservationDispatcher();
  }
  return defaultDispatcher;
}

/**
 * Convenience O(1) hot-path emit helper for daemon/runtime boundaries.
 * Never throws and never blocks the caller.
 */
export function emitPluginObservation(larkAppId: string, event: PluginObservationEvent): void {
  try {
    getDefaultPluginObservationDispatcher().emit(larkAppId, event);
  } catch {
    // Isolate observation errors completely from host hot paths.
  }
}

/**
 * Zero-allocation hot-path emit helper: skips `buildEvent()` completely when
 * no installed plugin subscribes to `(larkAppId, source)`.
 */
export function emitPluginObservationLazy(
  larkAppId: string,
  source: PluginObservationSource,
  buildEvent: () => PluginObservationEvent | undefined,
): void {
  try {
    getDefaultPluginObservationDispatcher().emitLazy(larkAppId, source, buildEvent);
  } catch {
    // Isolate observation errors completely from host hot paths.
  }
}

/**
 * Permanently stop the default singleton dispatcher on daemon shutdown.
 * Retains the stopped instance so late shutdown producers cannot lazily
 * resurrect a brand-new live dispatcher.
 */
export function stopPluginObservationDispatcher(): void {
  if (!defaultDispatcher) {
    defaultDispatcher = new PluginObservationDispatcher();
  }
  defaultDispatcher.stop();
}

/**
 * Test-only override for swapping or clearing the singleton dispatcher without
 * `vi.resetModules()` (keeps suites compatible with both Vitest and Bun test).
 */
export function __testOnly_setPluginObservationDispatcher(
  next: PluginObservationDispatcher | undefined,
): PluginObservationDispatcher | undefined {
  const previous = defaultDispatcher;
  defaultDispatcher = next;
  return previous;
}
