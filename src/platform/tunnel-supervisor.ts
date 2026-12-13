import { randomUUID } from 'node:crypto';
import { PlatformPendingCleanupError } from './binding.js';
import type { PendingPlatformRemoval } from './binding.js';
import type { PlatformBinding } from './binding.js';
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

export interface PlatformPendingRemovalStore {
  /** Throw when an existing store cannot be trusted; missing means empty. */
  load(): PendingPlatformRemoval[];
  /** Atomically add/remove one exact identity without replacing sibling rows. */
  add(item: PendingPlatformRemoval): void;
  remove(item: PendingPlatformRemoval): void;
}

export interface PlatformTunnelSupervisorOptions {
  readBindings: () => PlatformBinding[];
  startTunnel: (
    binding: PlatformBinding,
    hooks: { onUnbound: (binding: PlatformBinding) => void },
  ) => TunnelClientHandle;
  removeBinding: (
    platformUrl: string,
    expected: { machineId: string; machineToken: string; requestMachineId?: string },
  ) => { removed: PlatformBinding[]; remaining: PlatformBinding[] };
  onBindingRemoved?: (binding: PlatformBinding) => void;
  /** Include primary/default ownership when it changes per-tunnel behaviour. */
  signature?: (binding: PlatformBinding) => string;
  /** Durable exact-operation pending store. Omitted only by isolated unit tests. */
  pendingStore?: PlatformPendingRemovalStore;
  /** Deterministic operation IDs for reconciliation probes; production uses UUID. */
  newRemovalId?: () => string;
  log?: (message: string, error?: unknown) => void;
}

function pendingKey(item: PendingPlatformRemoval): string {
  return item.removalId;
}

function sameIdentity(item: PendingPlatformRemoval, source: PlatformBinding): boolean {
  return item.platformUrl === source.platformUrl
    && item.machineId === source.machineId
    && item.machineToken === source.machineToken;
}

/**
 * Reconciles independent per-platform tunnels. No single tunnel's stop, rebuild,
 * failure, or remote unbound frame is allowed to tear down its siblings.
 */
export class PlatformTunnelSupervisor {
  private readonly tunnels = new Map<string, TunnelEntry>();
  private readonly pendingRemovals = new Map<string, PendingPlatformRemoval>();
  private pendingStateTrusted = true;
  private pendingWriteFailed = false;
  private reconciling = false;
  private reconcileAgain = false;

  constructor(private readonly options: PlatformTunnelSupervisorOptions) {
    this.refreshPendingRemovals();
  }

  private refreshPendingRemovals(): boolean {
    const store = this.options.pendingStore;
    if (!store) return true;
    // A failed write means memory may hold a revocation that disk does not.
    // Stay fail-closed until process restart rather than reloading it away.
    if (this.pendingWriteFailed) return false;
    try {
      const items = store.load();
      this.pendingRemovals.clear();
      for (const item of items) this.pendingRemovals.set(pendingKey(item), { ...item });
      this.pendingStateTrusted = true;
      return true;
    } catch (error) {
      this.pendingStateTrusted = false;
      this.options.log?.('读取待删除解绑记录失败，平台隧道保持关闭', error);
      return false;
    }
  }

  private addPending(source: PlatformBinding, requestMachineId?: string): boolean {
    const item: PendingPlatformRemoval = {
      removalId: this.options.newRemovalId?.() ?? randomUUID(),
      platformUrl: source.platformUrl,
      machineId: source.machineId,
      machineToken: source.machineToken,
      ...(requestMachineId !== undefined ? { requestMachineId } : {}),
    };
    try {
      this.options.pendingStore?.add(item);
      this.pendingRemovals.set(pendingKey(item), { ...item });
      return true;
    } catch (error) {
      this.pendingWriteFailed = true;
      this.pendingStateTrusted = false;
      this.options.log?.('新增待删除解绑记录失败，平台隧道保持关闭', error);
      return false;
    }
  }

  private clearPending(item: PendingPlatformRemoval): boolean {
    try {
      this.options.pendingStore?.remove(item);
      this.pendingRemovals.delete(pendingKey(item));
      return true;
    } catch (error) {
      this.pendingWriteFailed = true;
      this.pendingStateTrusted = false;
      this.options.log?.('清理待删除解绑记录失败，平台隧道保持关闭', error);
      return false;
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

  private stopAllForUnknownPendingState(): void {
    for (const [key, entry] of [...this.tunnels]) this.stopEntry(key, entry, true);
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
        if (!this.refreshPendingRemovals()) {
          this.stopAllForUnknownPendingState();
          continue;
        }

        // Retry every exact durable intent before computing desired tunnels.
        for (const source of [...this.pendingRemovals.values()]) {
          try {
            this.options.removeBinding(source.platformUrl, {
              machineId: source.machineId,
              machineToken: source.machineToken,
              requestMachineId: source.requestMachineId,
            });
          } catch (error) {
            this.options.log?.(`重试远端解绑落盘失败 ${source.platformUrl}`, error);
            continue;
          }
          if (!this.clearPending(source)) break;
        }
        if (!this.pendingStateTrusted) {
          this.stopAllForUnknownPendingState();
          continue;
        }

        const pendingUrls = new Set([...this.pendingRemovals.values()].map(item => item.platformUrl));
        const desired = new Map<string, PlatformBinding>();
        for (const binding of this.options.readBindings()) {
          if (!pendingUrls.has(binding.platformUrl) && !desired.has(binding.platformUrl)) {
            desired.set(binding.platformUrl, binding);
          }
        }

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
    // Only operations observed at entry may be settled by this delete. A fresh
    // same-identity revocation added while removeBinding runs has a new ID and
    // must survive even if it belongs to another dashboard process.
    const pendingAtStart = [...this.pendingRemovals.values()].filter(item => sameIdentity(item, source));
    let result: { removed: PlatformBinding[]; remaining: PlatformBinding[] };
    try {
      result = this.options.removeBinding(source.platformUrl, {
        machineId: source.machineId,
        machineToken: source.machineToken,
        requestMachineId: source.requestMachineId,
      });
    } catch (error) {
      this.options.log?.(`远端解绑落盘失败 ${source.platformUrl}`, error);
      this.addPending(
        source,
        error instanceof PlatformPendingCleanupError ? error.requestMachineId : source.requestMachineId,
      );
      const entry = this.tunnels.get(source.platformUrl);
      if (entry) this.stopEntry(source.platformUrl, entry, true);
      else {
        try { this.options.onBindingRemoved?.(source); }
        catch (revokeError) { this.options.log?.(`平台身份吊销失败 ${source.platformUrl}`, revokeError); }
      }
      if (!this.pendingStateTrusted) this.reconcile();
      return;
    }
    for (const item of pendingAtStart) {
      if (!this.clearPending(item)) {
        const entry = this.tunnels.get(source.platformUrl);
        if (entry) this.stopEntry(source.platformUrl, entry, true);
        this.reconcile();
        return;
      }
    }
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
