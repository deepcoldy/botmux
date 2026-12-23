/**
 * The messages the model of a native gateway session sends with `botmux send`
 * (cli/native-gateway-send.ts), held by the session's dedicated core until its
 * gateway settles them. One queue per live turn; the CLI that sent a message
 * waits here for how it was settled.
 *
 * In memory only: a core restart ends every turn it ran (its gateway re-runs
 * nothing), so nothing here could be delivered after one. The gateway keeps its
 * own durable record of what it delivered.
 *
 * The rules of `--response-kind` are Feishu's: `final` once per turn (a final
 * that was not sent — refused or failed — may be sent again), no `progress`
 * after a final, `auxiliary` any time.
 */
import { randomUUID } from 'node:crypto';
import type {
  NativeGatewaySendKind,
  NativeGatewaySendOutcome,
  NativeGatewaySendSnapshot,
} from './native-gateway-contract.js';

/** The longest message one send carries (characters); the gateway splits long ones for the platform. */
export const NATIVE_GATEWAY_SEND_TEXT_MAX = 20000;

/** A queue nobody touched for this long is dropped (its turn has long ended). */
const QUEUE_IDLE_MS = 30 * 60_000;

/**
 * Validate the settlement outcome a native gateway reports back over IPC.
 * `topic_post` delivered must carry the new post id; its rejection reasons also
 * include `topic_unavailable`. Kept as a pure predicate so the route allowlist
 * can be unit-tested without booting the IPC server.
 */
export function isValidNativeGatewaySendOutcome(outcome: unknown): outcome is NativeGatewaySendOutcome {
  if (!outcome || typeof outcome !== 'object') return false;
  const o = outcome as Record<string, unknown>;
  if (o.status === 'delivered') {
    if (o.via === 'card' || o.via === 'message') return true;
    return o.via === 'topic_post' && typeof o.postId === 'string' && o.postId.length > 0;
  }
  if (o.status === 'rejected') {
    return ['rate_limited', 'send_failed', 'not_allowed', 'topic_unavailable'].includes(o.reason as string);
  }
  return o.status === 'uncertain';
}

type Settled = NativeGatewaySendOutcome;
type Waited = Settled | { status: 'timeout' };

interface Entry extends NativeGatewaySendSnapshot {
  outcome?: Settled;
  waiters: Array<(outcome: Settled) => void>;
}

interface TurnQueue {
  entries: Entry[];
  touchedAt: number;
}

const queues = new Map<string, TurnQueue>();

const key = (sessionId: string, turnId: string) => JSON.stringify([sessionId, turnId]);

function touch(sessionId: string, turnId: string, now: number): TurnQueue {
  let queue = queues.get(key(sessionId, turnId));
  if (!queue) {
    queue = { entries: [], touchedAt: now };
    queues.set(key(sessionId, turnId), queue);
  }
  queue.touchedAt = now;
  return queue;
}

function prune(now: number): void {
  for (const [name, queue] of queues) {
    if (queue.touchedAt + QUEUE_IDLE_MS <= now) {
      queues.delete(name);
    }
  }
}

/** A final of the turn that was sent or may yet be: settled as delivered / uncertain, or not settled yet. */
function finalHeld(queue: TurnQueue): boolean {
  return queue.entries.some(entry => entry.kind === 'final'
    && (!entry.outcome || entry.outcome.status !== 'rejected'));
}

export type NativeGatewaySendRefusal = 'empty' | 'too_long' | 'final_already_sent' | 'progress_after_final';

/** Queue one message of the live turn `turnId`, or say why it is refused. */
export function enqueueNativeGatewaySend(input: {
  sessionId: string;
  turnId: string;
  kind: NativeGatewaySendKind;
  text: string;
  /** `topic_post` only. */
  title?: string;
  now?: number;
}): { ok: true; id: string } | { ok: false; error: NativeGatewaySendRefusal } {
  const now = input.now ?? Date.now();
  prune(now);
  const text = input.text.trim();
  if (!text) {
    return { ok: false, error: 'empty' };
  }
  if (text.length > NATIVE_GATEWAY_SEND_TEXT_MAX) {
    return { ok: false, error: 'too_long' };
  }
  const queue = touch(input.sessionId, input.turnId, now);
  // 发新帖不是「本轮消息」：既不占用 final，也不受 final 之后的进度限制。
  if (input.kind === 'topic_post') {
    const id = `send_${randomUUID()}`;
    queue.entries.push({
      id,
      kind: 'topic_post',
      text,
      ...(input.title ? { title: input.title } : {}),
      waiters: [],
    });
    return { ok: true, id };
  }
  if (input.kind === 'final' && finalHeld(queue)) {
    return { ok: false, error: 'final_already_sent' };
  }
  if (input.kind === 'progress' && finalHeld(queue)) {
    return { ok: false, error: 'progress_after_final' };
  }
  const id = `send_${randomUUID()}`;
  queue.entries.push({ id, kind: input.kind, text, waiters: [] });
  return { ok: true, id };
}

/** The messages of the turn the gateway has not settled, oldest first. */
export function pendingNativeGatewaySends(sessionId: string, turnId: string, now = Date.now()): NativeGatewaySendSnapshot[] {
  const queue = queues.get(key(sessionId, turnId));
  if (!queue) {
    return [];
  }
  queue.touchedAt = now;
  return queue.entries
    .filter(entry => !entry.outcome)
    .map(({ id, kind, text, title }) => ({ id, kind, text, ...(title ? { title } : {}) }));
}

/**
 * Record how the gateway settled one message and wake whoever waits for it.
 * False for a message this core does not hold. A message is settled once: a
 * repeat (the gateway's acknowledgement was lost and it settles again) keeps
 * the first outcome and is answered true.
 */
export function settleNativeGatewaySend(sessionId: string, turnId: string, id: string, outcome: Settled): boolean {
  const queue = queues.get(key(sessionId, turnId));
  const entry = queue?.entries.find(item => item.id === id);
  if (!entry) {
    return false;
  }
  if (entry.outcome) {
    return true;
  }
  entry.outcome = outcome;
  const waiters = entry.waiters.splice(0);
  for (const wake of waiters) {
    wake(outcome);
  }
  return true;
}

/** How one message was settled, waiting at most `timeoutMs` for it. */
export function awaitNativeGatewaySend(sessionId: string, turnId: string, id: string, timeoutMs: number): Promise<Waited> {
  const entry = queues.get(key(sessionId, turnId))?.entries.find(item => item.id === id);
  if (!entry) {
    return Promise.resolve({ status: 'timeout' });
  }
  if (entry.outcome) {
    return Promise.resolve(entry.outcome);
  }
  return new Promise(resolve => {
    const timer = setTimeout(() => {
      const index = entry.waiters.indexOf(wake);
      if (index >= 0) {
        entry.waiters.splice(index, 1);
      }
      resolve({ status: 'timeout' });
    }, timeoutMs);
    timer.unref?.();
    const wake = (outcome: Settled) => {
      clearTimeout(timer);
      resolve(outcome);
    };
    entry.waiters.push(wake);
  });
}

/** Test isolation only. */
export function __resetNativeGatewaySendsForTest(): void {
  queues.clear();
}
