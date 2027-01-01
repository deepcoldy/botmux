import type { TriggerRequest } from '../services/trigger-types.js';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { askKeyFor } from './ask-persist-store.js';
import {
  hasAskCardShell,
  nativeGatewayExecutionEndedResult,
  isAskResult,
  type AskResult,
  type CreateAskInput,
  type PendingAsk,
} from './ask-types.js';
import type { AskCardClick } from './ask-broker.js';

/** Receipt schema versions this build reads.
 * - 1: baseline receipt.
 * - 2: input carries `questions[].diff` (`ask buttons --diff`). The sweep and
 *   reconnect paths re-register `input`, so a receipt containing a patch must be
 *   stamped 2: an older build only accepts `version === 1` and skips/throws on a
 *   2 receipt instead of re-registering it as a patch-less approval card.
 * - 3: input carries any `AskCardShell` field (title / template / bodyMarkdown /
 *   layout / timeoutDefaultKey), with or without a diff. A build that reads only
 *   1 and 2 would re-register it without the caller's body and lose the timeout
 *   default, so it must skip the receipt instead.
 * - 4: input uses dropdown form controls and can settle on user cancellation.
 *   Older builds skip this receipt instead of re-registering it with unusable controls.
 * - 5: host-explicit input freezes `cardRootMessageId` (`ask --into`). Older
 *   sweeps derive a turn presentation root and can overwrite that explicit target,
 *   so they must skip the receipt instead of moving the card to another topic. */
export type ExplicitAskReceiptVersion = 1 | 2 | 3 | 4 | 5;
export const EXPLICIT_RECEIPT_VERSION = 1;
export const EXPLICIT_RECEIPT_VERSION_WITH_DIFF = 2;
export const EXPLICIT_RECEIPT_VERSION_WITH_SHELL = 3;
const EXPLICIT_RECEIPT_VERSION_WITH_DROPDOWN = 4;
const EXPLICIT_RECEIPT_VERSION_WITH_INTO = 5;
const READABLE_EXPLICIT_RECEIPT_VERSIONS: ReadonlySet<unknown> = new Set<ExplicitAskReceiptVersion>([1, 2, 3, 4, 5]);

export function isReadableExplicitReceiptVersion(version: unknown): version is ExplicitAskReceiptVersion {
  return READABLE_EXPLICIT_RECEIPT_VERSIONS.has(version);
}

export function explicitReceiptVersionForInput(input: CreateAskInput): ExplicitAskReceiptVersion {
  if (input.originKind === 'host_explicit' && input.cardRootMessageId) return EXPLICIT_RECEIPT_VERSION_WITH_INTO;
  if (input.layout === 'dropdown') return EXPLICIT_RECEIPT_VERSION_WITH_DROPDOWN;
  if (hasAskCardShell(input)) return EXPLICIT_RECEIPT_VERSION_WITH_SHELL;
  return input.questions?.some(q => q.diff !== undefined)
    ? EXPLICIT_RECEIPT_VERSION_WITH_DIFF
    : EXPLICIT_RECEIPT_VERSION;
}

export interface ExplicitAskReceipt {
  version: ExplicitAskReceiptVersion;
  input: CreateAskInput & { requestId: string };
  result?: AskResult;
  settledAt?: number;
  acknowledged?: boolean;
  delivered?: boolean;
  /** Daemon-observed origin, never supplied as authority by the caller. */
  origin?: { turnId: string; dispatchAttempt?: number; workerGeneration?: number };
  retirement?: { operationId: string; reason: string; requestedAt: number };
  card?: { askId: string; nonce?: string; cardMessageId?: string; cardDeliveredAt?: number };
}

export interface ExplicitAskPendingRegistration {
  status: 'pending';
  requestId: string;
  askId: string;
  cardMessageId: string;
}

export interface ExplicitAskSettledRegistration {
  status: 'settled';
  requestId: string;
  askId?: string;
  result: AskResult;
}

export type ExplicitAskRegistration = ExplicitAskPendingRegistration | ExplicitAskSettledRegistration;

export interface ExplicitAskControl {
  larkAppId: string;
  sessionId: string;
  requestId: string;
  chatId: string;
  rootMessageId: string | null;
  origin: NonNullable<ExplicitAskReceipt['origin']>;
}

export interface ExplicitAskRetirement extends ExplicitAskControl {
  operationId: string;
  reason: string;
}

/** Consumed receipts only answer late reconnects of the same invocation. */
const CONSUMED_RECEIPT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

/** Thrown when an explicit Ask reconnects with the same requestId but different
 *  invocation arguments (including explicit `--into` topic target). */
export class ExplicitAskIdentityConflictError extends Error {
  readonly code = 'identity_conflict';
  constructor(message = 'explicit ask invocation identity conflict') {
    super(message);
    this.name = 'ExplicitAskIdentityConflictError';
  }
}

export function isExplicitAskIdentityConflictError(error: unknown): error is ExplicitAskIdentityConflictError {
  return error instanceof ExplicitAskIdentityConflictError
    || (error instanceof Error && error.message === 'explicit ask invocation identity conflict');
}

function orderedJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(orderedJson);
  if (value && typeof value === 'object') return Object.fromEntries(
    Object.entries(value).filter(([, field]) => field !== undefined)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, field]) => [key, orderedJson(field)]),
  );
  return value;
}

function sameExplicitInvocation(left: CreateAskInput, right: CreateAskInput): boolean {
  const { replyCardTarget: leftTarget, backendSurvivesRestart: leftBackend, nativeGatewayOrigin: leftOrigin, ...leftIdentity } = left;
  const { replyCardTarget: rightTarget, backendSurvivesRestart: rightBackend, nativeGatewayOrigin: rightOrigin, ...rightIdentity } = right;
  // Which execution a native gateway ask was asked in is not part of the CLI
  // invocation: the same call may reconnect while a later execution is live,
  // and must then get its own receipt's result, not an identity conflict.
  if ((leftOrigin === undefined) !== (rightOrigin === undefined)) return false;
  return JSON.stringify(orderedJson(leftIdentity)) === JSON.stringify(orderedJson(rightIdentity));
}

function explicitReceiptKey(input: Pick<CreateAskInput, 'larkAppId' | 'sessionId' | 'requestId'>): string {
  return createHash('sha256').update(askKeyFor(input.larkAppId, input.sessionId, 'host_explicit', input.requestId!)).digest('hex');
}

/** Exact host receipt lookup for policy consumers. Uses the same scoped key as
 * registration, never a caller-selected path or scan of unrelated approvals. */
export function readExplicitAskReceipt(dir: string, identity: Pick<CreateAskInput, 'larkAppId' | 'sessionId' | 'requestId'>): ExplicitAskReceipt | undefined {
  let value: ExplicitAskReceipt;
  try { value = JSON.parse(readFileSync(join(dir, `${explicitReceiptKey(identity)}.json`), 'utf8')) as ExplicitAskReceipt; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
  if (!isReadableExplicitReceiptVersion(value.version) || !value.input || value.input.larkAppId !== identity.larkAppId
    || value.input.sessionId !== identity.sessionId || value.input.requestId !== identity.requestId) throw new Error('Invalid explicit Ask receipt identity');
  return value;
}

/** Display recovery only: a receipt owns the outcome after the broker handoff
 * was released. It never grants answer authority or creates another Ask. */
export function readExplicitAskCardResult(dir: string, ask: PendingAsk, messageId?: string): AskResult | undefined {
  if (ask.originKind !== 'host_explicit' || ask.nativeGatewayOrigin || ask.deliveryTarget) return undefined;
  let files: string[];
  try {
    // New display history carries the invocation id, so unrelated receipts never
    // participate in this recovery. Legacy records retain the conservative scan.
    files = ask.requestId ? [`${explicitReceiptKey({
      larkAppId: ask.larkAppId, sessionId: ask.sessionId, requestId: ask.requestId,
    })}.json`] : readdirSync(dir);
  }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined; throw error; }
  let readError: unknown;
  let ambiguousReceipt = false;
  for (const file of files) {
    if (!/^[a-f0-9]{64}\.json$/.test(file)) continue;
    let receipt: ExplicitAskReceipt;
    try {
      const parsed: unknown = JSON.parse(readFileSync(join(dir, file), 'utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Invalid explicit Ask receipt');
      receipt = parsed as ExplicitAskReceipt;
    }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') readError ??= error;
      continue;
    }
    if (!isReadableExplicitReceiptVersion(receipt.version) || receipt.result === undefined || receipt.card?.askId !== ask.askId || !receipt.input
      || receipt.input.originKind !== 'host_explicit' || receipt.input.nativeGatewayOrigin || receipt.input.deliveryTarget
      || typeof receipt.input.requestId !== 'string' || file !== `${explicitReceiptKey(receipt.input)}.json`
      || receipt.input.larkAppId !== ask.larkAppId || receipt.input.sessionId !== ask.sessionId
      || receipt.input.chatId !== ask.chatId || receipt.input.rootMessageId !== ask.rootMessageId
      || JSON.stringify(orderedJson(receipt.input.questions)) !== JSON.stringify(orderedJson(ask.questions))) continue;
    // New receipts bind the nonce. Older receipts must prove the same delivered
    // message as well as the globally unique askId and frozen invocation route.
    if (receipt.card.nonce === undefined && (!messageId || !receipt.card.cardMessageId)) {
      // Identity matches, but delivered-card evidence is insufficient. Never let
      // the caller misread this as an absent receipt and orphan a valid answer.
      ambiguousReceipt = true;
      continue;
    }
    if (receipt.card.nonce !== undefined ? receipt.card.nonce !== ask.nonce
      : receipt.card.cardMessageId !== messageId) continue;
    if (messageId && receipt.card.cardMessageId && receipt.card.cardMessageId !== messageId) continue;
    if (!isAskResult(receipt.result, ask.questions.length)) throw new Error('Invalid explicit Ask result');
    return receipt.result;
  }
  // Unrelated corrupt files must not hide an intact exact match. If no match
  // was found, keep recovery retryable rather than inventing an orphan result.
  if (readError) throw readError;
  if (ambiguousReceipt) throw new Error('Explicit Ask receipt lacks delivered-card binding');
  return undefined;
}

/** A receipt of a native gateway ask (native gateway core). That ask lived only as
 * long as the exact HTTP turn execution that asked; a native gateway core runs
 * no turn the gateway did not start. So such a receipt is never re-sent and
 * never turned into a recovery turn: once no wait for it runs in this process,
 * it records the broker's held result or, failing that, is closed as ended
 * (see settleUnheldNativeGatewayReceipt). */
function isNativeGatewayReceipt(receipt: ExplicitAskReceipt): boolean {
  return receipt.input.nativeGatewayOrigin !== undefined;
}

export async function waitForExplicitAskResult(
  body: Record<string, unknown> & { timeoutMs: number },
  post: (body: Record<string, unknown>) => Promise<AskResult>,
  deps: { now?: () => number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<AskResult> {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
  const reconnectDeadline = body.timeoutMs === 0 ? null : now() + body.timeoutMs + 60_000;
  while (true) {
    try { return await post(body); }
    catch (error) {
      if (!(error as { retryable?: boolean }).retryable
        || (reconnectDeadline !== null && now() >= reconnectDeadline)) throw error;
      await sleep(1000);
    }
  }
}

/** Explicit asks have a daemon-owned claimant, independent of the waiting CLI.
 * Keep terminal receipts until acknowledged or durably dispatched to the SAME
 * session. A stable turn key makes a lost dispatch response safe to retry.
 * Native gateway receipts are the exception: never re-sent, never dispatched (see
 * isNativeGatewayReceipt). */
export function createExplicitAskContinuation(deps: {
  dir: string;
  appId: string;
  register: (input: CreateAskInput) => Promise<AskResult>;
  canResume: (receipt: ExplicitAskReceipt) => boolean;
  /** `click`: who clicked the card and where it sits, when this process saw the click settle it. */
  dispatch: (receipt: ExplicitAskReceipt, key: string, click?: AskCardClick) => Promise<boolean>;
  /** The verified card click this exact result object came from, if any. */
  cardClickFor?: (result: AskResult) => AskCardClick | undefined;
  onError: (error: unknown) => void;
  releaseHandoff?: (input: CreateAskInput) => void;
  hasHandoff?: (input: CreateAskInput) => boolean;
  shouldInvalidate?: (receipt: ExplicitAskReceipt) => boolean;
  invalidate?: (input: CreateAskInput, reason: string) => void;
  retire?: (input: CreateAskInput, reason: string) => AskResult | undefined;
  canRetire?: (receipt: ExplicitAskReceipt) => boolean;
  resolveCardRoot?: (receipt: ExplicitAskReceipt) => string | undefined;
  hydrateCardRoot?: (input: CreateAskInput, cardRootMessageId: string) => void;
  snapshot?: (input: CreateAskInput) => {
    askId: string;
    nonce?: string;
    cardMessageId?: string;
    cardDeliveredAt?: number;
    result?: AskResult;
  } | undefined;
  now?: () => number;
  /** Card-ack polling for registerPending. Defaults to real timers. */
  sleep?: (ms: number) => Promise<void>;
  cardAckPollMs?: number;
  cardAckDeadlineMs?: number;
}) {
  const now = deps.now ?? Date.now;
  const running = new Map<string, Promise<AskResult>>();
  /** Receipts whose recovery turn is being dispatched right now. */
  const dispatching = new Set<string>();
  /** Receipt key → the click. In memory only: a restart in between drops it. */
  const cardClicks = new Map<string, AskCardClick>();
  let sweeping = false;
  const handoffMissing = (): AskResult => ({ kind: 'invalidated', reason: 'durable Ask handoff missing; do not reuse an old confirmation',
    selected: null, by: null, comment: null, timedOut: false });
  /** The broker handoff is the only other copy of the delivered card's
   * identity; freeze it into the receipt before that handoff is released. */
  const withCard = (receipt: ExplicitAskReceipt): ExplicitAskReceipt => {
    const snapshot = deps.snapshot?.(receipt.input);
    return snapshot ? { ...receipt, card: { askId: snapshot.askId, nonce: snapshot.nonce, cardMessageId: snapshot.cardMessageId,
      cardDeliveredAt: snapshot.cardDeliveredAt } } : receipt;
  };
  const keyFor = explicitReceiptKey;
  const pathFor = (key: string) => join(deps.dir, `${key}.json`);
  const read = (key: string): ExplicitAskReceipt | undefined => {
    let receipt: ExplicitAskReceipt | undefined;
    try { receipt = JSON.parse(readFileSync(pathFor(key), 'utf8')); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      return undefined;
    }
    return receipt;
  };
  const write = (key: string, receipt: ExplicitAskReceipt) => {
    mkdirSync(deps.dir, { recursive: true, mode: 0o700 });
    atomicWriteFileSync(pathFor(key), JSON.stringify(receipt), { mode: 0o600, durable: true });
  };
  /** Settle a native gateway receipt that has no result and no running wait in this
   * process. A terminal result the broker still holds for the same call (its
   * receipt write failed earlier) is the real outcome and is recorded as is.
   * Otherwise the ask is gone with its execution (the daemon restarted), and
   * the receipt is closed with the result the daemon gives a waiter that
   * reconnects after its turn ended. Never re-sent, never recovered. */
  const settleUnheldNativeGatewayReceipt = (key: string, receipt: ExplicitAskReceipt): AskResult => {
    const held = deps.snapshot?.(receipt.input)?.result;
    if (held) {
      write(key, withCard({ ...receipt, result: held, settledAt: now() }));
      deps.releaseHandoff?.(receipt.input);
      return held;
    }
    const result = nativeGatewayExecutionEndedResult();
    write(key, { ...receipt, result, settledAt: now() });
    return result;
  };
  function describe(control: Omit<ExplicitAskControl, 'origin'>): ExplicitAskReceipt {
    const key = keyFor(control);
    const receipt = read(key);
    if (!receipt || receipt.input.larkAppId !== deps.appId) throw new Error('explicit Ask not found');
    if (receipt.input.timeoutMs !== 0 || receipt.input.originKind !== 'host_explicit') {
      throw new Error('explicit Ask control requires a no-deadline receipt');
    }
    if (receipt.input.chatId !== control.chatId || receipt.input.rootMessageId !== control.rootMessageId) {
      throw new Error('explicit Ask control binding conflict');
    }
    const snapshot = deps.snapshot?.(receipt.input);
    const card = snapshot ? { askId: snapshot.askId, cardMessageId: snapshot.cardMessageId,
      cardDeliveredAt: snapshot.cardDeliveredAt } : receipt.card;
    return { ...receipt, ...(card ? { card } : {}),
      ...(snapshot?.result && !receipt.result ? { result: snapshot.result } : {}) };
  }
  function inspect(control: ExplicitAskControl): ExplicitAskReceipt {
    const receipt = describe(control);
    if (!receipt.origin || receipt.origin.turnId !== control.origin.turnId
      || receipt.origin.workerGeneration !== control.origin.workerGeneration
      || receipt.origin.dispatchAttempt !== control.origin.dispatchAttempt) {
      throw new Error('explicit Ask control binding conflict');
    }
    return receipt;
  }
  function retire(control: ExplicitAskRetirement): ExplicitAskReceipt {
    const current = inspect(control);
    if (current.retirement && (current.retirement.operationId !== control.operationId
      || current.retirement.reason !== control.reason)) throw new Error('explicit Ask retirement conflict');
    if (current.result?.kind === 'answered') return current;
    if (!deps.retire) throw new Error('explicit Ask retirement unsupported');
    if (!deps.canRetire?.(current)) throw new Error('explicit Ask retirement authority conflict');
    const key = keyFor(current.input);
    const stored = read(key)!;
    // The sweep already read this settled receipt and is creating its
    // recovery turn: recording a retirement now would promise "no recovery
    // turn" after the fact. Let the caller inspect and retry once it lands.
    if (stored.result && !stored.retirement && dispatching.has(key)) {
      throw new Error('explicit Ask recovery dispatch in flight');
    }
    // A decision another path already invalidated (session rebound, handoff
    // missing) is void either way: record this operation so the same
    // retirement can release, without a second broker settlement.
    if (!stored.retirement) {
      write(key, { ...stored, retirement: { operationId: control.operationId, reason: control.reason, requestedAt: now() } });
    }
    if (!stored.result) {
      const result = deps.retire(stored.input, control.reason);
      if (!result) throw new Error('explicit Ask handoff unavailable');
      const latest = read(key)!;
      if (!latest.result) write(key, withCard({ ...latest, result, settledAt: now() }));
      // The receipt now durably owns the terminal result; drop the broker's
      // host_explicit handoff exactly like a settled wait() does.
      deps.releaseHandoff?.(stored.input);
    }
    return inspect(control);
  }
  /** presentation 只影响首次发卡位置和点名；重连保持原始回执与冻结卡片授权。 */
  function wait(input: CreateAskInput & { requestId: string }, origin?: ExplicitAskReceipt['origin'],
    presentation?: Pick<CreateAskInput, 'cardRootMessageId' | 'mentionedOpenId'>): Promise<AskResult> {
    const key = keyFor(input);
    const original = read(key);
    if (original && !sameExplicitInvocation(original.input, input)) {
      return Promise.reject(new ExplicitAskIdentityConflictError());
    }
    if (original?.result) return Promise.resolve(original.result);
    const joined = running.get(key);
    if (joined) {
      if (original && !original.input.cardRootMessageId && presentation?.cardRootMessageId) {
        deps.hydrateCardRoot?.(original.input, presentation.cardRootMessageId);
      }
      return joined;
    }
    if (original && isNativeGatewayReceipt(original)) {
      return Promise.resolve(settleUnheldNativeGatewayReceipt(key, original));
    }
    if (original && deps.hasHandoff && !deps.hasHandoff(input)) {
      const result = handoffMissing();
      write(key, { ...original, result, settledAt: now() });
      return Promise.resolve(result);
    }
    if (!original) write(key, { version: explicitReceiptVersionForInput(input), input, ...(origin ? { origin } : {}) });
    const frozenInput = original?.input ?? input;
    const effectiveCardRoot = frozenInput.cardRootMessageId ?? presentation?.cardRootMessageId;
    const registerInput = original
      ? (effectiveCardRoot ? { ...frozenInput, cardRootMessageId: effectiveCardRoot } : frozenInput)
      : { ...frozenInput, ...presentation, ...(effectiveCardRoot ? { cardRootMessageId: effectiveCardRoot } : {}) };
    const promise = deps.register(registerInput).then(result => {
      const receipt = read(key)!;
      write(key, withCard({ ...receipt, result: receipt.result ?? result, settledAt: receipt.settledAt ?? now() }));
      const click = receipt.result ? undefined : deps.cardClickFor?.(result);
      if (click) cardClicks.set(key, click);
      deps.releaseHandoff?.(frozenInput);
      return result;
    }).finally(() => running.delete(key));
    running.set(key, promise);
    return promise;
  }
  /** Register without waiting for the answer. Starts the same durable
   *  registration as wait(), then returns only once the broker snapshot
   *  confirms the card was delivered. The detached wait keeps running:
   *  when the human answers, times out, or the card is invalidated, the
   *  receipt is written and the 5s sweep dispatches the recovery turn.
   *  A snapshot that already carries a terminal result reports settled
   *  instead of pending. Throws when registration fails or no delivery
   *  acknowledgement arrives within the deadline: the caller must not
   *  treat the ask as live. */
  async function registerPending(
    input: CreateAskInput & { requestId: string },
    origin?: ExplicitAskReceipt['origin'],
    presentation?: Pick<CreateAskInput, 'cardRootMessageId' | 'mentionedOpenId'>,
  ): Promise<ExplicitAskRegistration> {
    if (!deps.snapshot) {
      throw new Error('explicit Ask card delivery acknowledgement unavailable: no snapshot reader');
    }
    const existing = read(keyFor(input));
    if (existing && !sameExplicitInvocation(existing.input, input)) {
      throw new ExplicitAskIdentityConflictError();
    }
    const snapshot = deps.snapshot;
    const sleep = deps.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
    const pollMs = deps.cardAckPollMs ?? 100;
    const deadline = now() + (deps.cardAckDeadlineMs ?? 30_000);
    let settledResult: AskResult | undefined;
    let settledError: unknown;
    let settled = false;
    const waiting = wait(input, origin, presentation);
    void waiting.then(
      result => { settledResult = result; settled = true; },
      error => { settledError = error; settled = true; },
    );
    for (;;) {
      const snap = snapshot(input);
      if (snap?.result) {
        return { status: 'settled', requestId: input.requestId, askId: snap.askId, result: snap.result };
      }
      if (snap?.cardMessageId) {
        return { status: 'pending', requestId: input.requestId, askId: snap.askId, cardMessageId: snap.cardMessageId };
      }
      if (settled) {
        if (settledError !== undefined) throw settledError;
        if (settledResult !== undefined) {
          return { status: 'settled', requestId: input.requestId,
            ...(snap ? { askId: snap.askId } : {}), result: settledResult };
        }
      }
      if (now() >= deadline) {
        // The caller has already been told the registration failed (the
        // daemon returns 502 and the CLI exits 3). The card dispatch may
        // still be in flight, so tear the registration down. Only mark the
        // receipt consumed once invalidation is confirmed: if the broker
        // settlement/persist throws, the ask may still be live and a late
        // answer must remain recoverable by the sweep (fail open toward
        // delivery) rather than being silently swallowed by an acknowledged
        // marker. The detached wait re-reads this receipt when it settles
        // and preserves the marker.
        let invalidated = false;
        try {
          deps.invalidate?.(input, 'explicit Ask card acknowledgement timed out');
          invalidated = true;
        } catch (error) {
          deps.onError(error);
        }
        if (invalidated) {
          const deadlineKey = keyFor(input);
          const deadlineReceipt = read(deadlineKey);
          if (deadlineReceipt && !deadlineReceipt.acknowledged) {
            write(deadlineKey, { ...deadlineReceipt, acknowledged: true });
          }
        }
        throw new Error('explicit Ask card delivery acknowledgement timed out');
      }
      await sleep(pollMs);
    }
  }
  function acknowledge(input: CreateAskInput & { requestId: string }, canAcknowledge?: (receipt: ExplicitAskReceipt) => boolean): AskResult | undefined {
    const key = keyFor(input);
    const receipt = read(key);
    if (!receipt?.result || !sameExplicitInvocation(receipt.input, input)) return undefined;
    // A stdout flush can succeed even after its tool caller ended. A stale
    // origin is not consumption; leave the receipt for same-session recovery.
    if (!canAcknowledge || canAcknowledge(receipt)) write(key, { ...receipt, acknowledged: true });
    return receipt.result;
  }
  async function sweep() {
    if (sweeping) return;
    sweeping = true;
    try {
      let files: string[];
      try { files = readdirSync(deps.dir); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return; throw error; }
      for (const file of files) {
        if (!/^[a-f0-9]{64}\.json$/.test(file)) continue;
        try {
          const key = file.slice(0, -5);
          const receipt = read(key)!;
          if (!isReadableExplicitReceiptVersion(receipt.version) || receipt.input.larkAppId !== deps.appId
            || keyFor(receipt.input) !== key) continue;
          // A durable result makes the broker handoff redundant; this also
          // finishes a release interrupted after the receipt write.
          if (receipt.result) deps.releaseHandoff?.(receipt.input);
          // A settled native gateway receipt is final: kept only to answer a late
          // reconnect of the same call, never recovered into a new turn.
          const nativeGatewaySettled = isNativeGatewayReceipt(receipt) && receipt.result !== undefined;
          if (receipt.acknowledged || receipt.delivered || receipt.retirement && receipt.result?.kind === 'invalidated'
            || nativeGatewaySettled) {
            cardClicks.delete(key);
            // A retirement recorded on an old settled decision restarts retention.
            const retainedSince = Math.max(receipt.settledAt ?? 0, receipt.retirement?.requestedAt ?? 0);
            if (now() - retainedSince >= CONSUMED_RECEIPT_RETENTION_MS) rmSync(pathFor(key), { force: true });
            continue;
          }
          if (!receipt.result && isNativeGatewayReceipt(receipt) && !running.has(key)) {
            settleUnheldNativeGatewayReceipt(key, receipt);
            continue;
          }
          if (!receipt.result) {
            if (receipt.retirement && deps.retire) {
              const winner = deps.snapshot?.(receipt.input)?.result;
              if (winner?.kind === 'answered') {
                write(key, withCard({ ...receipt, result: winner, settledAt: now() }));
                deps.releaseHandoff?.(receipt.input);
                continue;
              }
              if (deps.canRetire?.(receipt)) {
                const result = deps.retire(receipt.input, receipt.retirement.reason);
                if (result) {
                  write(key, withCard({ ...receipt, result, settledAt: now() }));
                  deps.releaseHandoff?.(receipt.input);
                } else if (deps.hasHandoff && !deps.hasHandoff(receipt.input)) {
                  // Nothing can answer a card the broker no longer knows: the
                  // decision is void, same as wait()'s missing-handoff verdict.
                  write(key, { ...receipt, result: handoffMissing(), settledAt: now() });
                } else {
                  deps.onError(new Error(`explicit Ask retirement pending: broker handoff unavailable (${key.slice(0, 12)})`));
                }
                continue;
              }
              // No longer bound (session closed or rebound): an unfinished
              // retirement must not keep the card live forever. Fall through
              // to the ordinary no-deadline invalidation below.
            }
            if (receipt.input.timeoutMs === 0 && deps.shouldInvalidate?.(receipt) && deps.invalidate) {
              deps.invalidate(receipt.input, 'explicit Ask session closed or binding changed');
              void wait(receipt.input).catch(deps.onError);
              continue;
            }
            // Restore only existing, still-bound sessions. Never create a session
            // or revive a closed business task to recover an interaction.
            if (deps.canResume(receipt) && !running.has(key)) {
              const cardRoot = receipt.input.cardRootMessageId ?? deps.resolveCardRoot?.(receipt);
              void wait(receipt.input, undefined, cardRoot ? { cardRootMessageId: cardRoot } : undefined).catch(deps.onError);
            }
            continue;
          }
          // Allow the normal HTTP caller to emit stdout and acknowledge first.
          if (now() - receipt.settledAt! < 5000 || !deps.canResume(receipt)) continue;
          // Generic recovery creates a fresh turn without a document-comment
          // binding. Keep the receipt for the original caller to reconnect;
          // never continue a document task in an unbound turn.
          if (receipt.input.deliveryTarget || receipt.input.chatId.startsWith('doc:')) continue;
          dispatching.add(key);
          try {
            const click = cardClicks.get(key);
            const sent = click
              ? await deps.dispatch(receipt, `ask-${key}`, click) : await deps.dispatch(receipt, `ask-${key}`);
            if (sent) {
              // Re-read: a normal claimant may have acknowledged during dispatch.
              write(key, { ...read(key)!, delivered: true });
            }
          } finally { dispatching.delete(key); }
        } catch (error) { deps.onError(error); }
      }
    } catch (error) { deps.onError(error); }
    finally { sweeping = false; }
  }
  /** The terminal result already recorded for this exact invocation, if any,
   * whichever execution is live now (the execution a native gateway ask was asked in
   * is not part of the invocation). Never registers or re-sends anything. */
  function recordedResult(input: CreateAskInput & { requestId: string }): AskResult | undefined {
    const receipt = read(keyFor(input));
    if (!receipt?.result) return undefined;
    const { nativeGatewayOrigin: _recordedOrigin, ...recorded } = receipt.input;
    const { nativeGatewayOrigin: _claimedOrigin, ...claimed } = input;
    return sameExplicitInvocation(recorded, claimed) ? receipt.result : undefined;
  }
  /** Whether a durable receipt already exists for this exact invocation identity
   *  (including explicit `--into` cardRootMessageId). Reconnects matching an
   *  already-admitted receipt can bypass re-querying Lark message metadata. */
  function hasMatchingReceipt(input: CreateAskInput & { requestId: string }): boolean {
    const receipt = read(keyFor(input));
    if (!receipt) return false;
    return sameExplicitInvocation(receipt.input, input);
  }
  /** Whether an existing receipt for this requestId belongs to another invocation. */
  function hasIdentityConflict(input: CreateAskInput & { requestId: string }): boolean {
    const receipt = read(keyFor(input));
    return !!receipt && !sameExplicitInvocation(receipt.input, input);
  }
  return { wait, registerPending, acknowledge, sweep, describe, inspect, retire, recordedResult, hasMatchingReceipt, hasIdentityConflict };
}

/** Whether the live session still owns an explicit Ask's routing binding. The
 * Ask is bound with root=null in a chat-scope session, whose record stores its
 * chat id as rootMessageId; comparing that raw field would treat every
 * chat-scope Ask as rebound. Recovery and no-deadline invalidation share this. */
export function explicitAskSessionBound(
  ask: Pick<CreateAskInput, 'larkAppId' | 'chatId' | 'rootMessageId'>,
  session: { larkAppId: string; chatId: string; session: { scope?: 'thread' | 'chat'; rootMessageId: string } } | undefined,
): boolean {
  return !!session && session.larkAppId === ask.larkAppId && session.chatId === ask.chatId
    && (session.session.scope === 'chat' ? null : session.session.rootMessageId) === ask.rootMessageId;
}

/** Retirement authority (live control and the durable sweep alike): the
 * receipt carries a daemon-observed origin and its exact routing binding is
 * still the live session's. Worker generation and execution ownership are
 * deliberately not required — retiring only invalidates the decision, and a
 * daemon restart or refork always replaces both. */
export function explicitAskRetirementBound(
  receipt: ExplicitAskReceipt,
  session: Parameters<typeof explicitAskSessionBound>[1],
): boolean {
  return !!receipt.origin && explicitAskSessionBound(receipt.input, session);
}

/** The daemon must compare against its live worker authority, not CLI stdout. */
export function explicitAskOriginIsLive(receipt: ExplicitAskReceipt, session: {
  workerAlive: boolean;
  workerGeneration?: number;
  turnId?: string;
  dispatchAttempt?: number;
  terminal?: boolean;
} | undefined): boolean {
  // Preserve the behaviour of receipts written before origin tracking existed.
  if (!receipt.origin) return true;
  return !!session && session.workerAlive
    && session.workerGeneration === receipt.origin.workerGeneration
    && session.turnId === receipt.origin.turnId
    && session.dispatchAttempt === receipt.origin.dispatchAttempt
    && !session.terminal;
}

/** Appended to the recovery instruction when the Ask timed out and the broker applied the
 *  caller's `--timeout-default` key. Without it the model would read the timeout as "no". */
export const EXPLICIT_ASK_DEFAULT_APPLIED_NOTE = ' result.defaultApplied is true: nobody answered before the deadline, so the default option the caller preset with --timeout-default (result.answers[0][0]) was applied. It was applied on timeout, not chosen by the person; you may continue with that option as the caller planned, and say so when you report the decision.';

/** Shared production builder: group-only chat permission must never leak into
 * private sessions. Recovery is a quiet append, never a new task or a steer. */
export function explicitAskRecoveryRequest(receipt: ExplicitAskReceipt, key: string, chatType?: 'group' | 'p2p'): TriggerRequest {
  if (receipt.input.deliveryTarget || receipt.input.chatId.startsWith('doc:')) {
    throw new Error('Document ask automatic recovery requires a bound document turn; reconnect to the original ask');
  }
  // Retain revision identity without copying a potentially large patch into
  // the next model turn. The original receipt remains intact for replay.
  const questions = receipt.input.questions.map(({ diff, ...question }) => diff === undefined
    ? question : { ...question, diffSha256: createHash('sha256').update(diff).digest('hex') });
  return {
    source: { type: 'ui', connectorId: 'ask-continuation', requestId: key },
    target: { kind: 'turn', sessionId: receipt.input.sessionId },
    envelope: { format: 'json', sourceName: 'Ask result recovery', trusted: false,
      payload: { requestId: receipt.input.requestId, questions, result: receipt.result } },
    instruction: 'Recover the result of this existing Ask in the original task and session. Read current task state and verify the question, scope and solution revision before consuming this decision. Do not ask it again, create a new task, or replay completed development, tests or deployment. A timeout or invalidation is not human approval. Record the existing decision and continue only already-authorized pending work; if scope no longer matches, retain the evidence and report the conflict.'
      + (receipt.result?.kind === 'timedOut' && receipt.result.defaultApplied === true ? EXPLICIT_ASK_DEFAULT_APPLIED_NOTE : ''),
    options: { asyncReturnSessionId: true, turnIdempotencyKey: key,
      allowChatMessages: chatType === 'group', suppressFinalOutput: true },
  };
}
