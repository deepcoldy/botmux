import { join } from 'node:path';
import { TakeoverAdmission } from './takeover-admission.js';
import { TakeoverAttachments } from './takeover-attachments.js';
import { TakeoverConfig } from './takeover-config.js';
import { TakeoverQueueStore } from './takeover-queue-store.js';
import { TakeoverRuntime, type TakeoverRuntimeOptions } from './takeover-runtime.js';
import { takeoverLarkInput, type TakeoverRouting } from './takeover-lark-input.js';
import { durableAdmissionReceivedAt, tryDurableTakeover } from './durable-primary-turn-admission.js';

export interface TakeoverIngressRouting extends TakeoverRouting {
  completionProposalContinuation?: boolean;
  reactionEventTrigger?: unknown;
  cascadeBodyReentry?: boolean;
  effortTaskReentry?: boolean;
}
export interface TakeoverIngressOptions extends Pick<TakeoverRuntimeOptions, 'send' | 'download' | 'observe' | 'onError' | 'now'> {
  appId: string;
  /** Dedicated private per-app directory, never ordinary Session storage. */
  root: string;
  configPath: string;
  authorize(data: any, context: TakeoverIngressRouting): boolean;
  committed(context: TakeoverIngressRouting): boolean;
}

/** Composition at durable turn admission. No model/session writer, replay or
 * fault detector exists here. Switching off only withdraws NEW admission; it
 * cannot turn a persisted held event into an ordinary executable turn. */
export class TakeoverIngress {
  readonly store: TakeoverQueueStore;
  private readonly config: TakeoverConfig;
  private readonly runtime: TakeoverRuntime;
  private readonly now: () => number;
  constructor(private readonly options: TakeoverIngressOptions) {
    this.now = options.now ?? Date.now;
    this.config = new TakeoverConfig(options.configPath, this.now);
    this.store = new TakeoverQueueStore(join(options.root, 'queue.sqlite'), this.now);
    this.runtime = new TakeoverRuntime({ ...options, store: this.store,
      attachments: new TakeoverAttachments(join(options.root, 'attachments'), this.now) });
  }

  tryHandle(data: any, ctx: TakeoverIngressRouting): Promise<void> | undefined {
    if (ctx.larkAppId !== this.options.appId) throw Error('takeover_receiver_mismatch');
    // Previously admitted synthetic/command-body continuations are not new IM.
    if (ctx.completionProposalContinuation || ctx.reactionEventTrigger || ctx.cascadeBodyReentry || ctx.effortTaskReentry) return undefined;
    const enabled = this.config.enabled(ctx.larkAppId);
    const identity = { appId: ctx.larkAppId, sessionKey: JSON.stringify([ctx.scope, ctx.runtimeRoutingAnchor ?? ctx.anchor]), messageId: ctx.messageId };
    const known = this.store.has(identity);
    if (!enabled && !known) return undefined; // No event parse or ordinary await while off.
    if (!this.options.authorize(data, ctx)) return Promise.resolve();
    return tryDurableTakeover({ enabled, known, committed: !known && this.options.committed(ctx) },
      () => this.runtime.startAdmissionReceipt(identity, false),
      () => {
        const admission = new TakeoverAdmission({ enabled: () => true, authorize: () => true,
          queue: this.runtime.queue, receipt: this.runtime.startAdmissionReceipt, retain: this.runtime.retain,
          acknowledge: (input, text, uuid) => {
            // An ephemeral status query must not hold the ingress serializer
            // ahead of later durable receipts while its transport is waiting.
            void this.runtime.acknowledge(input, text, uuid);
            return Promise.resolve();
          }, now: this.now });
        return admission.tryHandle(ctx.larkAppId,
          () => takeoverLarkInput(data, ctx, durableAdmissionReceivedAt(ctx) ?? this.now()))!;
      });
  }

  maintain(): Promise<void> { return this.runtime.maintain(this.options.appId); }
  close(): void { this.runtime.close(); this.store.close(); }
}
