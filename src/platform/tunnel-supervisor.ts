import type { PlatformBinding, PendingPlatformRemoval } from './binding.js';
import type { TunnelClientHandle } from './tunnel-client.js';

export interface PlatformTunnelStatus {
  platformUrl: string;
  machineId: string;
  running: boolean;
}

interface TunnelEntry {
  binding: PlatformBinding;
  signature: string;
  handle: TunnelClientHandle;
}

export interface PlatformTunnelSupervisorOptions {
  readBindings: () => PlatformBinding[];
  startTunnel: (
    binding: PlatformBinding,
    hooks: { onUnbound: (binding: PlatformBinding) => void },
  ) => TunnelClientHandle;
  removeBinding: (
    platformUrl: string,
    expected: { machineId: string; machineToken: string },
  ) => { removed: PlatformBinding[]; remaining: PlatformBinding[] };
  onBindingRemoved?: (binding: PlatformBinding) => void;
  /** Include primary/default ownership when it changes per-tunnel behaviour. */
  signature?: (binding: PlatformBinding) => string;
  /**
   * Durable pending-removal store. Seeded once at construction so a deletion
   * that failed in a previous process is retried and the revoked identity is not
   * restarted after a restart. When omitted, pending state stays in-memory
   * (unit tests).
   */
  loadPendingRemovals?: () => PendingPlatformRemoval[];
  /** Persist the current exact-identity pending set after every change. */
  persistPendingRemovals?: (items: PendingPlatformRemoval[]) => void;
  log?: (message: string, error?: unknown) => void;
}

/**
 * Reconciles independent per-platform tunnels. No single tunnel's stop, rebuild,
 * failure, or remote unbound frame is allowed to tear down its siblings.
 */
export class PlatformTunnelSupervisor {
  private readonly tunnels = new Map<string, TunnelEntry>();
  private readonly pendingRemovals = new Map<string, PlatformBinding>();
  private reconciling = false;
  private reconcileAgain = false;

  constructor(private readonly options: PlatformTunnelSupervisorOptions) {
    for (const item of options.loadPendingRemovals?.() ?? []) {
      this.pendingRemovals.set(item.platformUrl, { ...item });
    }
  }

  private persistPending(): void {
    if (!this.options.persistPendingRemovals) return;
    try {
      this.options.persistPendingRemovals([...this.pendingRemovals.values()].map(
        ({ platformUrl, machineId, machineToken }) => ({ platformUrl, machineId, machineToken }),
      ));
    } catch (error) {
      this.options.log?.('持久化待删除解绑记录失败', error);
    }
  }

  private signature(binding: PlatformBinding): string {
    return this.options.signature?.(binding) ?? JSON.stringify({
      machineId: binding.machineId,
      machineToken: binding.machineToken,
      name: binding.name,
    });
  }

  private stopEntry(key: string, entry: TunnelEntry, revoke: boolean): void {
    this.tunnels.delete(key); // delete first: a synchronous close callback cannot see a stale live entry
    try { entry.handle.stop(); } catch (error) { this.options.log?.(`停止隧道失败 ${key}`, error); }
    if (revoke) {
      try { this.options.onBindingRemoved?.(entry.binding); }
      catch (error) { this.options.log?.(`平台身份吊销失败 ${key}`, error); }
    }
  }

  reconcile(): void {
    if (this.reconciling) {
      this.reconcileAgain = true;
      return;
    }
    this.reconciling = true;
    try {
      do {
        this.reconcileAgain = false;
        // Remote unbound is durable intent. Retry the exact identity on every
        // reconciliation (dashboard also reconciles periodically), and do not
        // restart a still-persisted revoked identity while removal is failing.
        for (const [key, source] of [...this.pendingRemovals]) {
          try {
            this.options.removeBinding(key, {
              machineId: source.machineId,
              machineToken: source.machineToken,
            });
            this.pendingRemovals.delete(key);
            this.persistPending();
          } catch (error) {
            this.options.log?.(`重试远端解绑落盘失败 ${key}`, error);
          }
        }
        const desired = new Map<string, PlatformBinding>();
        for (const binding of this.options.readBindings()) {
          if (!desired.has(binding.platformUrl)) desired.set(binding.platformUrl, binding);
        }
        for (const key of this.pendingRemovals.keys()) desired.delete(key);

        for (const [key, entry] of [...this.tunnels]) {
          const next = desired.get(key);
          if (!next) {
            this.stopEntry(key, entry, true);
            continue;
          }
          if (entry.signature !== this.signature(next)) {
            this.stopEntry(key, entry, entry.binding.machineId !== next.machineId);
          }
        }

        for (const [key, binding] of desired) {
          if (this.tunnels.has(key)) continue;
          const signature = this.signature(binding);
          try {
            const handle = this.options.startTunnel(binding, {
              onUnbound: source => this.handleRemoteUnbound(source),
            });
            this.tunnels.set(key, { binding, signature, handle });
          } catch (error) {
            // One bad platform must not prevent the remaining platforms starting.
            this.options.log?.(`启动隧道失败 ${key}`, error);
          }
        }
      } while (this.reconcileAgain);
    } finally {
      this.reconciling = false;
    }
  }

  private handleRemoteUnbound(source: PlatformBinding): void {
    let result: { removed: PlatformBinding[]; remaining: PlatformBinding[] };
    try {
      result = this.options.removeBinding(source.platformUrl, {
        machineId: source.machineId,
        machineToken: source.machineToken,
      });
    } catch (error) {
      this.options.log?.(`远端解绑落盘失败 ${source.platformUrl}`, error);
      this.pendingRemovals.set(source.platformUrl, source);
      this.persistPending();
      const entry = this.tunnels.get(source.platformUrl);
      if (entry) this.stopEntry(source.platformUrl, entry, true);
      else this.options.onBindingRemoved?.(source);
      return;
    }
    this.pendingRemovals.delete(source.platformUrl);
    this.persistPending();
    if (result.removed.length === 0) return; // stale tunnel: a newer identity stays untouched
    const tracked = this.tunnels.has(source.platformUrl);
    this.reconcile();
    if (!tracked) {
      for (const binding of result.removed) this.options.onBindingRemoved?.(binding);
    }
  }

  status(): PlatformTunnelStatus[] {
    return this.options.readBindings().map(binding => ({
      platformUrl: binding.platformUrl,
      machineId: binding.machineId,
      running: this.tunnels.has(binding.platformUrl),
    }));
  }

  stopAll(): void {
    for (const [key, entry] of [...this.tunnels]) this.stopEntry(key, entry, false);
  }
}
