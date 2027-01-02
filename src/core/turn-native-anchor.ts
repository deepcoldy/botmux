import type { DaemonSession } from './types.js';

export interface TurnNativeAnchorMessage {
  type: 'turn_native_anchor';
  turnId: string;
  dispatchAttempt?: number;
  nativeTurnId: string;
  /** Native CLI session owning this exact turn; preserves retired turns across
   *  later native A→B rotation. Optional for older worker frames. */
  nativeSessionId?: string;
}

const MAX_REMEMBERED_TURN_NATIVE_IDS = 128;

export function normalizeNativeTurnId(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function turnNativeTurnIdKey(turnId: string, dispatchAttempt?: number): string {
  return dispatchAttempt !== undefined ? `${turnId}\0${dispatchAttempt}` : turnId;
}

export function rememberTurnNativeTurnId(
  ds: Pick<DaemonSession, 'turnNativeTurnIds'>,
  turnId: string,
  dispatchAttempt: number | undefined,
  nativeTurnId: string,
): void {
  const normalized = normalizeNativeTurnId(nativeTurnId);
  if (!normalized || !turnId) return;
  const map = ds.turnNativeTurnIds ??= new Map<string, string>();
  const key = turnNativeTurnIdKey(turnId, dispatchAttempt);
  map.delete(key);
  map.set(key, normalized);
  while (map.size > MAX_REMEMBERED_TURN_NATIVE_IDS) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

export function lookupTurnNativeTurnId(
  ds: Pick<DaemonSession, 'turnNativeTurnIds'>,
  turnId: string,
  dispatchAttempt?: number,
): string | undefined {
  const map = ds.turnNativeTurnIds;
  if (!map || !turnId) return undefined;
  if (dispatchAttempt === undefined) return map.get(turnId);
  return map.get(turnNativeTurnIdKey(turnId, dispatchAttempt))
    ?? (dispatchAttempt <= 1 ? map.get(turnId) : undefined);
}

export function rememberTurnNativeSessionId(
  ds: Pick<DaemonSession, 'turnNativeSessionIds'>,
  turnId: string,
  dispatchAttempt: number | undefined,
  nativeSessionId: string,
): void {
  const normalized = normalizeNativeTurnId(nativeSessionId);
  if (!normalized || !turnId) return;
  const map = ds.turnNativeSessionIds ??= new Map<string, string>();
  const key = turnNativeTurnIdKey(turnId, dispatchAttempt);
  map.delete(key);
  map.set(key, normalized);
  while (map.size > MAX_REMEMBERED_TURN_NATIVE_IDS) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

export function lookupTurnNativeSessionId(
  ds: Pick<DaemonSession, 'turnNativeSessionIds'>,
  turnId: string | undefined,
  dispatchAttempt?: number,
): string | undefined {
  const map = ds.turnNativeSessionIds;
  if (!map || !turnId) return undefined;
  if (dispatchAttempt === undefined) return map.get(turnId);
  return map.get(turnNativeTurnIdKey(turnId, dispatchAttempt))
    ?? (dispatchAttempt <= 1 ? map.get(turnId) : undefined);
}

/**
 * Persist and propagate an observed mid-turn native turn anchor without
 * altering native input-consumption, replay, or activation state machines.
 *
 * `turns.sqlite` keys anchors by `(session_id, turn_id)` without
 * `dispatchAttempt`, so only attempt <= 1 (or unattempted turns) write there —
 * matching `cmdSend`'s `originDispatchAttempt <= 1` guard. Every attempt still
 * propagates its exact `(turnId, dispatchAttempt)` binding to the daemon cache.
 */
export function publishObservedTurnNativeAnchor(input: {
  dataDir?: string;
  sessionId?: string;
  turnId: string;
  dispatchAttempt?: number;
  nativeSessionId?: string;
  nativeTurnId?: string;
  updateAnchor: (
    dataDir: string,
    sessionId: string,
    turnId: string,
    cliSessionId?: string,
    cliEntryId?: string,
  ) => void;
  sendAnchor: (msg: TurnNativeAnchorMessage) => void;
  onError?: (error: unknown) => void;
}): boolean {
  const nativeTurnId = normalizeNativeTurnId(input.nativeTurnId);
  if (!nativeTurnId || !input.turnId) return false;
  if (
    (input.dispatchAttempt === undefined || input.dispatchAttempt <= 1)
    && input.dataDir
    && input.sessionId
  ) {
    try {
      input.updateAnchor(
        input.dataDir,
        input.sessionId,
        input.turnId,
        input.nativeSessionId,
        nativeTurnId,
      );
    } catch (error) {
      input.onError?.(error);
    }
  }
  input.sendAnchor({
    type: 'turn_native_anchor',
    turnId: input.turnId,
    ...(input.dispatchAttempt !== undefined ? { dispatchAttempt: input.dispatchAttempt } : {}),
    nativeTurnId,
    ...(input.nativeSessionId ? { nativeSessionId: input.nativeSessionId } : {}),
  });
  return true;
}
