import { randomUUID } from 'node:crypto';
import { PlatformPendingCleanupError } from './binding.js';
import type { PendingPlatformRemoval } from './binding.js';
import type { PlatformBinding } from './binding.js';
import { isReciprocalSameMachineAlias } from './origin-pair.js';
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

interface DesiredTunnel {
  binding: PlatformBinding;
  /** Bindings represented by the one control connection, including a suppressed alias. */
  representedBindings: readonly PlatformBinding[];
  representedUrls: ReadonlySet<string>;
}

export interface PlatformPendingRemovalStore {
  /** Throw when an existing store cannot be trusted; missing means empty. */
  load(): PendingPlatformRemoval[];
  /** Atomically add/remove one exact identity without replacing sibling rows. */
  add(item: PendingPlatformRemoval): void;
  /** Single-transaction group write used before any alias row is deleted. */
  addAll?(items: readonly PendingPlatformRemoval[]): void;
  remove(item: PendingPlatformRemoval): void;
}

export interface PlatformTunnelSupervisorOptions {
  readBindings: () => PlatformBinding[];
  startTunnel: (
    binding: PlatformBinding,
    hooks: {
      onUnbound: (binding: PlatformBinding) => void;
      onRepresentedBindingsChanged: () => void;
      /** Exact authenticated aliases sharing this one physical control connection. */
      representedBindings: readonly PlatformBinding[];
    },
  ) => TunnelClientHandle;
  removeBinding: (
    platformUrl: string,
    expected: {
      machineId: string;
      machineToken: string;
      requestMachineId?: string;
      bindingGeneration?: number;
      groupSource?: {
        platformUrl: string;
        machineId: string;
        machineToken: string;
        bindingGeneration?: number;
      };
    },
  ) => { removed: PlatformBinding[]; remaining: PlatformBinding[]; sourceReplaced?: boolean };
  onBindingRemoved?: (binding: PlatformBinding) => void;
  /** Include primary/default ownership when it changes per-tunnel behaviour. */
  signature?: (binding: PlatformBinding) => string;
  /** Select the primary member of a verified alias pair so group ownership follows bind default. */
  isPrimary?: (binding: PlatformBinding) => boolean;
  /** Durable exact-operation pending store. Omitted only by isolated unit tests. */
  pendingStore?: PlatformPendingRemovalStore;
  /** Deterministic operation IDs for reconciliation probes; production uses UUID. */
  newRemovalId?: () => string;
  log?: (message: string, error?: unknown) => void;
}

function pendingKey(item: PendingPlatformRemoval): string {
  return item.removalId;
}

function bindingGenerationKey(binding: PlatformBinding): string {
  return JSON.stringify([
    binding.platformUrl, binding.machineId, binding.machineToken, binding.bindingGeneration ?? 0,
  ]);
}

function sameIdentity(item: PendingPlatformRemoval, source: PlatformBinding): boolean {
  return item.platformUrl === source.platformUrl
    && item.machineId === source.machineId
    && item.machineToken === source.machineToken
    && (item.bindingGeneration ?? 0) === (source.bindingGeneration ?? 0);
}

/**
 * Reconciles independent per-platform tunnels. No single tunnel's stop, rebuild,
 * failure, or remote unbound frame is allowed to tear down its siblings.
 */
export class PlatformTunnelSupervisor {
  private readonly tunnels = new Map<string, TunnelEntry>();
  private readonly pendingRemovals = new Map<string, PendingPlatformRemoval>();
  /** Last observed full binding set, including aliases without their own TunnelEntry. */
  private knownBindings = new Map<string, PlatformBinding>();
  private readonly revokedBindingGenerations = new Set<string>();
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
      ...(source.bindingGeneration !== undefined ? { bindingGeneration: source.bindingGeneration } : {}),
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

  private addPendingGroup(sources: readonly PlatformBinding[]): string | null {
    const source = sources[0]!;
    const groupId = this.options.newRemovalId?.() ?? randomUUID();
    const groupSource = {
      platformUrl: source.platformUrl,
      machineId: source.machineId,
      machineToken: source.machineToken,
      ...(source.bindingGeneration !== undefined ? { bindingGeneration: source.bindingGeneration } : {}),
    };
    const items = sources.map((binding, index): PendingPlatformRemoval => ({
      removalId: `${groupId}-${index}`,
      platformUrl: binding.platformUrl,
      machineId: binding.machineId,
      machineToken: binding.machineToken,
      ...(binding.bindingGeneration !== undefined ? { bindingGeneration: binding.bindingGeneration } : {}),
      ...(binding.requestMachineId !== undefined ? { requestMachineId: binding.requestMachineId } : {}),
      groupId,
      groupSource,
    }));
    try {
      if (this.options.pendingStore?.addAll) this.options.pendingStore.addAll(items);
      else if (this.options.pendingStore) {
        // Compatibility for isolated stores that predate addAll. Production uses
        // the single-transaction path above; any partial fallback write still
        // makes this process fail closed instead of deleting a binding row.
        for (const item of items) this.options.pendingStore.add(item);
      }
      for (const item of items) this.pendingRemovals.set(pendingKey(item), { ...item });
      return groupId;
    } catch (error) {
      this.pendingWriteFailed = true;
      this.pendingStateTrusted = false;
      this.options.log?.('新增别名组待删除解绑记录失败，平台隧道保持关闭', error);
      return null;
    }
  }

  private enrichPendingRequestId(groupId: string, target: PlatformBinding, requestMachineId?: string): void {
    if (!requestMachineId) return;
    const item = [...this.pendingRemovals.values()].find(candidate => candidate.groupId === groupId
      && candidate.platformUrl === target.platformUrl);
    if (!item || item.requestMachineId !== undefined) return;
    const enriched = { ...item, requestMachineId };
    try {
      if (this.options.pendingStore?.addAll) this.options.pendingStore.addAll([enriched]);
      else this.options.pendingStore?.add(enriched);
      this.pendingRemovals.set(pendingKey(enriched), enriched);
    } catch (error) {
      this.pendingWriteFailed = true;
      this.pendingStateTrusted = false;
      this.options.log?.('补全别名组待删除请求 ID 失败，平台隧道保持关闭', error);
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

  private cancelPendingGroup(groupId: string): void {
    for (const item of [...this.pendingRemovals.values()]) {
      if (item.groupId === groupId && !this.clearPending(item)) return;
    }
  }

  private signature(binding: PlatformBinding): string {
    return this.options.signature?.(binding) ?? JSON.stringify({
      machineId: binding.machineId,
      machineToken: binding.machineToken,
      bindingGeneration: binding.bindingGeneration ?? 0,
      name: binding.name,
    });
  }

  private desiredSignature(candidate: DesiredTunnel): string {
    return JSON.stringify({
      owner: this.signature(candidate.binding),
      // Membership changes must tear down stale alias identity keys and data
      // bridges even when the owner URL/machine/token itself is unchanged.
      represented: candidate.representedBindings.map(binding => [
        binding.platformUrl, binding.machineId, binding.machineToken, binding.bindingGeneration ?? 0,
      ]),
    });
  }

  private revokeBinding(binding: PlatformBinding): void {
    const key = bindingGenerationKey(binding);
    if (this.revokedBindingGenerations.has(key)) return;
    this.revokedBindingGenerations.add(key);
    try { this.options.onBindingRemoved?.(binding); }
    catch (error) { this.options.log?.(`平台身份吊销失败 ${binding.platformUrl}`, error); }
  }

  private trackBindingGenerations(bindings: readonly PlatformBinding[]): void {
    const current = new Map<string, PlatformBinding>();
    for (const binding of bindings) {
      if (current.has(binding.platformUrl)) continue;
      current.set(binding.platformUrl, binding);
      // A genuinely observed re-add starts a new local generation even when the
      // user reused the same URL/machine/token tuple.
      if (!this.knownBindings.has(binding.platformUrl)) {
        this.revokedBindingGenerations.delete(bindingGenerationKey(binding));
      }
    }
    for (const [platformUrl, previous] of this.knownBindings) {
      const next = current.get(platformUrl);
      if (!next || next.machineId !== previous.machineId
        || (next.bindingGeneration ?? 0) !== (previous.bindingGeneration ?? 0)) this.revokeBinding(previous);
    }
    this.knownBindings = current;
  }

  private stopEntry(key: string, entry: TunnelEntry, revoke: boolean): void {
    this.tunnels.delete(key); // delete first: a synchronous close callback cannot see a stale live entry
    try { entry.handle.stop(); } catch (error) { this.options.log?.(`停止隧道失败 ${key}`, error); }
    if (revoke) this.revokeBinding(entry.binding);
  }

  private stopAllForUnknownPendingState(): void {
    for (const binding of this.knownBindings.values()) this.revokeBinding(binding);
    for (const [key, entry] of [...this.tunnels]) this.stopEntry(key, entry, true);
  }

  private desiredTunnels(
    source: readonly PlatformBinding[],
    pendingUrls: ReadonlySet<string>,
  ): Map<string, DesiredTunnel> {
    const available: PlatformBinding[] = [];
    const seen = new Set<string>();
    for (const binding of source) {
      if (pendingUrls.has(binding.platformUrl) || seen.has(binding.platformUrl)) continue;
      seen.add(binding.platformUrl);
      available.push(binding);
    }

    const desired = new Map<string, DesiredTunnel>();
    const grouped = new Set<string>();
    for (const binding of available) {
      if (grouped.has(binding.platformUrl)) continue;
      const alias = available.find(candidate => !grouped.has(candidate.platformUrl)
        && isReciprocalSameMachineAlias(binding, candidate));
      const members = alias ? [binding, alias] : [binding];
      for (const member of members) grouped.add(member.platformUrl);

      // The platform Registry permits only one current control per machineId.
      // Reciprocal authenticated companions name the same two-origin backend, so
      // starting one tunnel per URL would make the two controls replace each
      // other forever. Keep the primary (or already running) member as owner.
      const selected = members.find(member => this.options.isPrimary?.(member))
        ?? members.find(member => this.tunnels.has(member.platformUrl))
        ?? binding;
      desired.set(selected.platformUrl, {
        binding: selected,
        representedBindings: members,
        representedUrls: new Set(members.map(member => member.platformUrl)),
      });
    }
    return desired;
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
        const recoveringPendingState = !this.pendingStateTrusted;
        if (!this.refreshPendingRemovals()) {
          this.stopAllForUnknownPendingState();
          continue;
        }

        // Retry every exact durable intent before computing desired tunnels.
        const pendingSourceBindings = [...this.pendingRemovals.values()].some(item => item.groupSource)
          ? this.options.readBindings()
          : [];
        for (const source of [...this.pendingRemovals.values()]) {
          if (source.groupSource) {
            const currentSource = pendingSourceBindings.find(binding =>
              binding.platformUrl === source.groupSource!.platformUrl);
            if (currentSource && (currentSource.machineId !== source.groupSource.machineId
              || currentSource.machineToken !== source.groupSource.machineToken
              || (currentSource.bindingGeneration ?? 0) !== (source.groupSource.bindingGeneration ?? 0))) {
              // A human rebind replaced the source generation after this group
              // was durably queued. Cancel the old group instead of deleting
              // aliases through the replacement's current companion claims.
              if (!this.clearPending(source)) break;
              continue;
            }
          }
          try {
            const result = this.options.removeBinding(source.platformUrl, {
              machineId: source.machineId,
              machineToken: source.machineToken,
              requestMachineId: source.requestMachineId,
              bindingGeneration: source.bindingGeneration ?? 0,
              ...(source.groupSource ? { groupSource: source.groupSource } : {}),
            });
            if (result.sourceReplaced && source.groupId) {
              this.cancelPendingGroup(source.groupId);
              break;
            }
            if (result.removed.length > 0) this.revokeBinding(source);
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
        const bindings = this.options.readBindings();
        if (recoveringPendingState) {
          // The same durable generation may serve new sessions after recovery;
          // re-arm revocation for the next independent untrusted episode.
          for (const binding of bindings) this.revokedBindingGenerations.delete(bindingGenerationKey(binding));
        }
        this.trackBindingGenerations(bindings);
        const desired = this.desiredTunnels(bindings, pendingUrls);

        for (const [key, entry] of [...this.tunnels]) {
          const next = desired.get(key);
          if (!next) {
            // Moving alias ownership is not a binding removal: the old row is
            // still represented by its sibling and its sessions must stay live.
            const represented = [...desired.values()].some(candidate => candidate.representedUrls.has(key));
            this.stopEntry(key, entry, !represented);
            continue;
          }
          if (entry.signature !== this.desiredSignature(next)) {
            this.stopEntry(key, entry, entry.binding.machineId !== next.binding.machineId);
          }
        }

        for (const [key, candidate] of desired) {
          if (this.tunnels.has(key)) continue;
          const { binding } = candidate;
          const signature = this.desiredSignature(candidate);
          try {
            const handle = this.options.startTunnel(binding, {
              onUnbound: source => this.handleRemoteUnbound(source),
              onRepresentedBindingsChanged: () => this.reconcile(),
              representedBindings: candidate.representedBindings,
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
    const current = this.options.readBindings();
    const currentSource = current.find(binding => binding.platformUrl === source.platformUrl
      && binding.machineId === source.machineId && binding.machineToken === source.machineToken
      && (binding.bindingGeneration ?? 0) === (source.bindingGeneration ?? 0));
    // A stale frame may settle only its own exact (now absent) row; it must not
    // discover aliases through a replacement binding. A live machine-level
    // unbound, however, applies to every currently verified reciprocal alias.
    const targets = currentSource
      ? [currentSource, ...current.filter(binding => binding.platformUrl !== currentSource.platformUrl
        && isReciprocalSameMachineAlias(currentSource, binding))]
      : [source];
    const isGroup = targets.length > 1;
    const groupId = isGroup ? this.addPendingGroup(targets) : undefined;
    if (isGroup && !groupId) {
      // No row has been deleted yet. Keep every represented identity stopped;
      // the failed durable intent must never be followed by a partial group.
      for (const target of targets) this.revokeBinding(target);
      const entry = this.tunnels.get(source.platformUrl);
      if (entry) this.stopEntry(source.platformUrl, entry, true);
      this.reconcile();
      return;
    }
    const pendingAtStart = [...this.pendingRemovals.values()].filter(item =>
      targets.some(target => sameIdentity(item, target)));
    const results = new Map<string, { removed: PlatformBinding[]; remaining: PlatformBinding[]; sourceReplaced?: boolean }>();

    for (const target of targets) {
      try {
        const result = this.options.removeBinding(target.platformUrl, {
          machineId: target.machineId,
          machineToken: target.machineToken,
          requestMachineId: target.requestMachineId,
          bindingGeneration: target.bindingGeneration ?? 0,
          ...(isGroup ? {
            groupSource: {
              platformUrl: source.platformUrl,
              machineId: source.machineId,
              machineToken: source.machineToken,
              bindingGeneration: source.bindingGeneration ?? 0,
            },
          } : {}),
        });
        results.set(target.platformUrl, result);
        if (isGroup && groupId && result.sourceReplaced) {
          // A source replacement revokes the old group's authority immediately.
          // Do not continue into siblings; settle rows already deleted, then
          // cancel only this operation's intents.
          for (const settled of targets) {
            if (results.get(settled.platformUrl)?.removed.length) this.revokeBinding(settled);
          }
          this.cancelPendingGroup(groupId);
          this.reconcile();
          return;
        }
        if (!isGroup && target.platformUrl === source.platformUrl && result.removed.length === 0) {
          // The source lost a rebind race after the snapshot above. Do not let
          // its stale machine-unbound propagate into any sibling generation.
          for (const item of pendingAtStart.filter(item => sameIdentity(item, target))) {
            if (!this.clearPending(item)) {
              const entry = this.tunnels.get(source.platformUrl);
              if (entry) this.stopEntry(source.platformUrl, entry, true);
              this.reconcile();
              return;
            }
          }
          return;
        }
      } catch (error) {
        this.options.log?.(`远端解绑落盘失败 ${target.platformUrl}`, error);
        if (isGroup && groupId) {
          this.enrichPendingRequestId(
            groupId,
            target,
            error instanceof PlatformPendingCleanupError ? error.requestMachineId : undefined,
          );
        } else if (!isGroup) {
          this.addPending(
            target,
            error instanceof PlatformPendingCleanupError ? error.requestMachineId : target.requestMachineId,
          );
        }
      }
    }

    // Only operations observed at entry may be settled by these deletes. A
    // fresh same-identity revocation added while removeBinding ran has a new ID
    // and survives even when it belongs to another dashboard process.
    for (const item of pendingAtStart) {
      if (results.has(item.platformUrl)) this.clearPending(item);
    }
    for (const target of targets) {
      // removed=0 means a newer identity stayed untouched. Delete errors still
      // require immediate local revocation while the exact pending retry lives.
      if (!results.has(target.platformUrl) || results.get(target.platformUrl)!.removed.length > 0) {
        this.revokeBinding(target);
      }
    }
    if (!results.has(source.platformUrl)) {
      // Preserve the original failure cadence: stop now, then let the next
      // periodic/explicit reconcile retry instead of consuming that retry here.
      const entry = this.tunnels.get(source.platformUrl);
      if (entry) this.stopEntry(source.platformUrl, entry, true);
      if (!this.pendingStateTrusted) this.reconcile();
      return;
    }
    this.reconcile();
  }

  status(): PlatformTunnelStatus[] {
    const bindings = this.options.readBindings();
    const pendingUrls = new Set([...this.pendingRemovals.values()].map(item => item.platformUrl));
    const desired = this.desiredTunnels(bindings, pendingUrls);
    return bindings.map(binding => ({
      platformUrl: binding.platformUrl,
      machineId: binding.machineId,
      running: [...desired.values()].some(candidate => candidate.representedUrls.has(binding.platformUrl)
        && this.tunnels.has(candidate.binding.platformUrl)),
    }));
  }

  stopAll(): void {
    for (const [key, entry] of [...this.tunnels]) this.stopEntry(key, entry, false);
  }
}
