import { realpathSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { DshGatewayRpcError, DshGatewayUnavailable, DshWebGateway, type DshJournalEvent } from './dsh-web-gateway.js';
import { dshEventInputs, observeDshWebTurn } from './dsh-web-turn.js';

/** Consecutive reconnect attempts with no new journal progress before giving up. */
const MAX_CONSECUTIVE_RECONNECT_FAILURES = 7;

interface DshState { cursor: number; active?: boolean; queue?: Array<{ id: string; rpcId?: string }> | null }
interface DshSelection { model?: string }
interface DshProjections {
  values: { workingDirectory?: string; modelSelection?: { next?: DshSelection | null } };
}

function sameDirectory(expected: string, actual: string | undefined): boolean {
  if (actual === expected) return true;
  if (!actual) return false;
  try { return realpathSync(actual) === realpathSync(expected); }
  catch { return false; }
}

export class DshWebSession {
  private gateway?: DshWebGateway;
  private indexedThrough = -1;
  private readonly receipts = new Map<string, number>();
  private observedRequestId?: string;

  constructor(private readonly options: {
    base: URL; tokenFile: string; sessionId: string; cwd: string; model?: string; canCreate: boolean;
    followIdleMs?: number;
  }) {}

  private async connect(signal?: AbortSignal): Promise<DshWebGateway> {
    signal?.throwIfAborted();
    if (this.gateway?.connected) return this.gateway;
    this.close();
    this.gateway = await DshWebGateway.connect(this.options.base, this.options.tokenFile, signal);
    return this.gateway;
  }

  close(): void {
    this.gateway?.close();
    this.gateway = undefined;
  }

  private async verifySettings(gateway: DshWebGateway, signal?: AbortSignal): Promise<void> {
    const { sessionId, cwd, model } = this.options;
    const result = await gateway.call<DshProjections | null>('session/projections', { sessionId }, signal);
    if (!sameDirectory(cwd, result?.values.workingDirectory)) {
      throw new Error('DSH session working directory does not match BotMux; select the original directory or create a new session');
    }
    if (model) {
      const next = result?.values.modelSelection?.next;
      const selected = next ?? (await gateway.call<{ default?: DshSelection }>('models/catalog', undefined, signal)).default;
      // The Gateway's selectModel also saves the Host-wide default. Check the
      // operator's expectation without modifying the other sessions' defaults.
      if (selected?.model !== model) throw new Error('DSH Web model does not match BotMux; set the model in DSH Web or clear the BotMux model');
    }
  }

  async initialize(signal?: AbortSignal): Promise<boolean> {
    const gateway = await this.connect(signal);
    try {
      const state = await gateway.call<DshState>('session/state', { sessionId: this.options.sessionId }, signal);
      if (state.active === false) this.options.canCreate = false;
    } catch (error) {
      if (error instanceof DshGatewayRpcError && error.code === 'session/not-found' && this.options.canCreate) return false;
      throw error;
    }
    await this.verifySettings(gateway, signal);
    return true;
  }

  private async ensureSession(gateway: DshWebGateway, signal: AbortSignal): Promise<void> {
    if (!this.options.canCreate) return;
    const { sessionId, cwd } = this.options;
    try {
      const state = await gateway.call<DshState>('session/state', { sessionId }, signal);
      if (state.active === false) this.options.canCreate = false;
    } catch (error) {
      if (!(error instanceof DshGatewayRpcError) || error.code !== 'session/not-found') throw error;
      const created = await gateway.call<{ sessionId: string }>('session/create', { sessionId, cwd }, signal);
      if (created?.sessionId !== sessionId) throw new Error('DSH API Gateway created a different session');
    }
  }

  private index(event: DshJournalEvent): void {
    if (event.seq <= this.indexedThrough) return;
    this.indexedThrough = event.seq;
    for (const message of dshEventInputs(event)) {
      const id = message.source?.rpcId;
      if (typeof id === 'string' && id.startsWith('botmux:') && !this.receipts.has(id)) this.receipts.set(id, event.seq);
    }
  }

  async prompt(input: {
    requestId: string; content: string; signal: AbortSignal;
    event: (event: DshJournalEvent) => void;
    onAccept?: () => void;
  }): Promise<string> {
    const { sessionId } = this.options;
    const { signal } = input;
    const requestId = `botmux:${input.requestId}`;
    let outcome: string | undefined;
    let cursor = Math.min(this.indexedThrough + 1, this.receipts.get(requestId) ?? Infinity) - 1;
    // Monotonic high-water of journal sequences already seen as NEW progress in
    // this prompt. Unlike `cursor` it is never rewound by the receipt recheck or
    // a cold-tail reset, so replaying the same receipt cannot refresh the
    // reconnect streak.
    let progressHighWater = cursor;
    let publishedThrough = -1;
    const observer = () => observeDshWebTurn(requestId, event => {
      if (event.seq <= publishedThrough) return;
      input.event(event);
      publishedThrough = event.seq;
    }, reason => { outcome = reason; }, input.onAccept);
    let turn = observer();
    this.observedRequestId = input.requestId;
    const record = (event: DshJournalEvent) => {
      if (event.seq !== cursor + 1) throw new DshGatewayUnavailable('DSH session follow has a sequence gap');
      this.index(event);
      turn.apply(event);
      if (turn.firstStepSeq !== undefined) this.options.canCreate = false;
      cursor = event.seq;
      if (event.seq > progressHighWater) {
        progressHighWater = event.seq;
        attemptAdvanced = true;
      }
    };
    let removalCut: number | undefined;
    let activate = false;
    // Consecutive attempts that delivered no sequence newer than the monotonic
    // high-water. A productive recovery resets it, so a long turn with
    // intermittent recoverable stalls is not killed by a fixed whole-turn
    // attempt budget. Connect/open/ACK never reset it; the outer `signal` (the
    // runner's turn timeout when configured) is the whole-turn bound, and the
    // per-frame idle watchdog bounds a fully silent attempt.
    let consecutiveFailures = 0;
    let attemptAdvanced = false;
    for (;;) {
      attemptAdvanced = false;
      // 'activate' = deliberate interrupted-claim re-subscribe; 'stall' = a
      // gateway failure that needs the receipt recheck + backoff.
      let retry: 'activate' | 'stall' | undefined;
      try {
        const gateway = await this.connect(signal);
        await this.ensureSession(gateway, signal);
        if (activate) await this.verifySettings(gateway, signal);
        const attempt = new AbortController();
        const attemptSignal = AbortSignal.any([signal, attempt.signal]);
        const feed = gateway.follow(sessionId, attemptSignal, activate, this.options.followIdleMs);
        let observe: Promise<void> | undefined;
        try {
          const opening = (await feed.next()).value;
          if (opening?.type !== 'snapshot') throw new Error('Missing DSH session follow snapshot');
          if (opening.cursor < cursor || opening.cursor < this.indexedThrough) {
            // A cold Host can lose the volatile tail before step entry. A
            // journal that lost an entered step is ambiguous: don't resubmit.
            if (publishedThrough > opening.cursor || (turn.firstStepSeq ?? -1) > opening.cursor) {
              throw new Error('DSH lost journal entries from an executed step; check the original session before retrying');
            }
            cursor = this.indexedThrough = -1;
            this.receipts.clear();
            outcome = undefined;
            turn = observer();
          }
          for await (const event of gateway.history(sessionId, opening, cursor, attemptSignal)) record(event);
          turn.flushRemoval();
          removalCut = undefined;

          const follow = async () => {
            while (outcome === undefined && (!turn.interruptedClaim || activate)) {
              const frame = (await feed.next()).value;
              if (frame?.type !== 'event') throw new DshGatewayUnavailable('DSH API Gateway ended session follow');
              record(frame.event);
              if (!turn.pendingRemoval) removalCut = undefined;
              else {
                removalCut ??= (await gateway.call<DshState>('session/state', { sessionId }, attemptSignal)).cursor;
                if (cursor >= removalCut) turn.flushRemoval();
              }
            }
          };
          if (turn.messageId) {
            await follow();
          } else {
            await this.verifySettings(gateway, attemptSignal);
            // The durable journal may show acceptance, progress, or even the
            // final before the HTTP response arrives. Observe it while the
            // unary call is still in flight.
            const submission = gateway.call<{ accepted: boolean }>('session/prompt', {
              sessionId, requestId, mode: 'queue', content: [{ type: 'text', text: input.content }],
            }, attemptSignal).then(result => {
              if (result?.accepted !== true) throw new Error('Invalid DSH Gateway prompt receipt');
            });
            observe = follow();
            await Promise.race([observe, submission.then(() => observe)]);
          }
          if (outcome !== undefined) return outcome;
          if (turn.interruptedClaim && !activate) {
            activate = true;
            retry = 'activate';
          } else {
            throw new Error('DSH session follow has no outcome');
          }
        } finally {
          attempt.abort();
          await observe?.catch(() => undefined);
          await feed.return(undefined);
        }
      } catch (error) {
        signal.throwIfAborted();
        if (!(error instanceof DshGatewayUnavailable)) throw error;
        this.close();
        retry = 'stall';
      }
      // Single accounting point for BOTH the interrupted-claim re-subscribe and
      // a gateway stall. Only a sequence newer than the monotonic high-water
      // resets the streak; a replayed receipt after a cursor rewind does not.
      if (attemptAdvanced) consecutiveFailures = 0;
      else {
        consecutiveFailures += 1;
        if (consecutiveFailures >= MAX_CONSECUTIVE_RECONNECT_FAILURES) {
          throw new Error('DSH API Gateway reconnect timed out');
        }
      }
      if (retry === 'activate') continue;
      const receiptSeq = this.receipts.get(requestId);
      if (receiptSeq !== undefined && turn.firstStepSeq === undefined) {
        // A restart can replace an unflushed inbox entry with a repaired
        // turn closer at the same seq. Recheck the receipt before step entry.
        cursor = this.indexedThrough = receiptSeq - 1;
        for (const [id, seq] of this.receipts) if (seq > cursor) this.receipts.delete(id);
        outcome = undefined;
        turn = observer();
      }
      await delay(Math.min(250 * 2 ** consecutiveFailures, 2_000), undefined, { signal });
    }
  }

  async cancelQueued(requestId: string): Promise<boolean> {
    if (this.observedRequestId !== requestId) return false;
    const signal = AbortSignal.timeout(2_000);
    let recovery: DshWebGateway | undefined;
    try {
      const { sessionId } = this.options;
      const gateway = this.gateway?.connected ? this.gateway
        : (recovery = await DshWebGateway.connect(this.options.base, this.options.tokenFile, signal));
      const state = await gateway.call<DshState>('session/state', { sessionId }, signal);
      const itemId = state.queue?.find(item => item.rpcId === `botmux:${requestId}`)?.id;
      if (!itemId) return false;
      await gateway.call('session/updateQueue', { sessionId, itemId, action: { kind: 'remove' } }, signal);
      return true;
    } catch {
      return false;
    } finally {
      recovery?.close();
    }
  }
}
