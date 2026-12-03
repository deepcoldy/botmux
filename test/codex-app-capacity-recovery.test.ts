import { afterEach, describe, expect, it, vi } from 'vitest';
import { codexAppRecoveryCaller, codexAppTurnFailureCode } from '../src/services/codex-app-failure.js';
import { codexAppSettlementOutcome, runnerFinalOutcome } from '../src/services/runner-final-outcome.js';
import * as recovery from '../src/services/ordinary-turn-recovery.js';
import { CODEX_CAPACITY_ERROR_CODE, CODEX_CONNECTION_ERROR_CODE, CODEX_UPSTREAM_ERROR_CODE } from '../src/services/codex-transcript.js';
import { appRecoveryHarness } from './helpers/codex-app-capacity-harness.js';


afterEach(() => { vi.useRealTimers(); });

describe('Codex App structured capacity failure', () => {
  it('classifies only native failures and carries the same failure into durable settlement', () => {
    const error = { codexErrorInfo: 'ServerOverloaded', message: 'Selected model is at capacity. Please try a different model.' };
    const code = codexAppTurnFailureCode({ status: 'failed', error });
    expect(code).toBe(CODEX_CAPACITY_ERROR_CODE);
    expect(runnerFinalOutcome('codex-app', code)).toEqual({ status: 'failed', errorCode: code });
    expect(codexAppSettlementOutcome({ turnFailed: true, turnFailureCode: code })).toEqual({ status: 'failed', errorCode: code });
    expect(codexAppTurnFailureCode({ status: 'completed' })).toBeUndefined();
    expect(codexAppTurnFailureCode({ status: 'completed', error })).toBeUndefined();
    expect(runnerFinalOutcome('mira', code)).toEqual({ status: 'completed' });
    expect(codexAppTurnFailureCode({ status: 'failed', error: { code: 'rate_limit_exceeded', message: error.message } })).not.toBe(code);
  });

  it('classifies a failed terminal with a missing or null error object as a generic failure without throwing', () => {
    // JSON.stringify(undefined) returns undefined, so the classifier must guard
    // BEFORE descending into isCodexCapacityError (toLowerCase TypeError that
    // otherwise kills the runner). Missing key and explicit null both map to
    // the generic code; capacity text still wins when an error is present.
    expect(codexAppTurnFailureCode({ status: 'failed' })).toBe('codex_app_turn_failed');
    expect(codexAppTurnFailureCode({ status: 'failed', error: undefined })).toBe('codex_app_turn_failed');
    expect(codexAppTurnFailureCode({ status: 'failed', error: null })).toBe('codex_app_turn_failed');
    expect(codexAppTurnFailureCode({ status: 'failed', error: { codexErrorInfo: 'ServerOverloaded' } }))
      .toBe(CODEX_CAPACITY_ERROR_CODE);
  });

  it.each(['ou_other', undefined])('never borrows the current sender when exact human proof is missing: %s', sender => {
    const { ds } = appRecoveryHarness({ codexCapacityRecovery: false });
    ds.session.turnReplyContexts.om_original.replyTargetSenderIsBot = undefined;
    ds.session.replyTargets.om_original.participants = [];
    ds.session.quoteTargetSenderOpenId = sender;
    expect(codexAppRecoveryCaller(ds.session, ds.larkAppId, 'om_original')).toBeUndefined();
    expect(codexAppRecoveryCaller(ds.session, 'foreign_app', 'om_original')).toBeUndefined();
  });

  it('keeps the switch opt-in and excludes adopted/meeting sessions', () => {
    expect(appRecoveryHarness({ codexCapacityRecovery: undefined }).attached).toBe(false);
    expect(appRecoveryHarness({}, { adoptedFrom: 'foreign' }).attached).toBe(false);
    expect(appRecoveryHarness({}, { vcMeetingReceiver: {} }).attached).toBe(false);
    const h = appRecoveryHarness();
    recovery.disposeOrdinaryTurnRecovery(h.ds.session);
  });

  it('continues at most twice under the frozen original caller and prepares that turn identity first', async () => {
    vi.useFakeTimers();
    const h = appRecoveryHarness();
    recovery.beginOrdinaryTurnRecovery(h.ds.session, 'om_original'); h.fail();
    await vi.advanceTimersByTimeAsync(15_000);
    expect(h.prepare).toHaveBeenCalledTimes(1);
    expect(h.send).toHaveBeenCalledWith(h.ds, expect.stringContaining('checkpoint'), expect.any(String), {
      trustedCaller: { requestLarkAppId: 'app_original', requestUserOpenId: 'ou_original', senderType: 'user' },
    });
    const continued = h.ds.session.ordinaryTurnRecovery.currentTurnId;
    expect(h.ds.session.turnReplyContexts[continued].replyTargetSenderOpenId).toBe('ou_original');
    h.fail(); await vi.advanceTimersByTimeAsync(45_000); h.fail();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.send).toHaveBeenCalledTimes(2); expect(h.warn).toHaveBeenCalledTimes(1);
    recovery.disposeOrdinaryTurnRecovery(h.ds.session);
  });

  it.each(['new-input', 'ctrlc', 'esc'])('cancels a pending App continuation on %s', async action => {
    vi.useFakeTimers(); const h = appRecoveryHarness();
    recovery.beginOrdinaryTurnRecovery(h.ds.session, 'om_original'); h.fail();
    if (action === 'new-input') recovery.cancelOrdinaryTurnRecoveryForUserInput(h.ds.session, 'om_new');
    else h.stop(h.ds, { type: 'term_action', key: action });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.send).not.toHaveBeenCalled();
    recovery.disposeOrdinaryTurnRecovery(h.ds.session);
  });
});

describe('Codex App transient failure wiring (native error -> settlement -> continuation)', () => {
  afterEach(() => { vi.useRealTimers(); });

  it.each([
    ['structured 503', { message: 'unexpected status 503 Service Unavailable: Service temporarily unavailable' }, CODEX_UPSTREAM_ERROR_CODE],
    ['raw 503 text', 'unexpected status 503 Service Unavailable', CODEX_UPSTREAM_ERROR_CODE],
    ['structured ECONNRESET', { message: 'read ECONNRESET: connection reset by peer' }, CODEX_CONNECTION_ERROR_CODE],
    ['raw ECONNRESET text', 'ECONNRESET: connection reset by peer', CODEX_CONNECTION_ERROR_CODE],
  ])('preserves the classified transient code %s through both collapse layers', (_label, nativeError, expectedCode) => {
    // Layer 1: codex-app-runner's native-turn classification.
    const nativeCode = codexAppTurnFailureCode({ status: 'failed', error: nativeError });
    expect(nativeCode).toBe(expectedCode);
    // Layer 2a: worker.ts runnerFinalOutcome on the final marker.
    expect(runnerFinalOutcome('codex-app', nativeCode)).toEqual({ status: 'failed', errorCode: expectedCode });
    // Layer 2b: daemon settlement/staging used by persistCodexAppRecoverySettlement.
    expect(codexAppSettlementOutcome({ turnFailed: true, turnFailureCode: nativeCode }))
      .toEqual({ status: 'failed', errorCode: expectedCode });
  });

  it.each([
    ['auth', { message: '401 Unauthorized: invalid api key' }],
    ['rate limit', { message: '429 Too Many Requests: rate limit exceeded' }],
    ['invalid request', { message: '400 Bad Request: invalid_request error' }],
    ['payload too large', { message: '413 Payload Too Large: request entity too large' }],
  ])('still collapses non-recoverable native %s failures to the generic App code', (_label, nativeError) => {
    const nativeCode = codexAppTurnFailureCode({ status: 'failed', error: nativeError });
    expect(nativeCode).toBe('codex_app_turn_failed');
    expect(runnerFinalOutcome('codex-app', nativeCode).errorCode).toBe('codex_app_turn_failed');
    expect(codexAppSettlementOutcome({ turnFailed: true, turnFailureCode: nativeCode }).errorCode)
      .toBe('codex_app_turn_failed');
  });

  it.each([
    ['503', { message: 'unexpected status 503 Service Unavailable: Service temporarily unavailable' }, CODEX_UPSTREAM_ERROR_CODE],
    ['ECONNRESET', 'ECONNRESET: connection reset by peer', CODEX_CONNECTION_ERROR_CODE],
  ])('continues a real Codex App turn after native %s via the production code chain', async (_label, nativeError, expectedCode) => {
    vi.useFakeTimers();
    // Only the transient switch is on: the App path must classify and carry the
    // code itself, not rely on a directly injected recovery code.
    const h = appRecoveryHarness({ codexCapacityRecovery: false, codexTransientRecovery: true });
    recovery.beginOrdinaryTurnRecovery(h.ds.session, 'om_original');
    // Exact production chain: codexAppTurnFailureCode (codex-app-runner) ->
    // runnerFinalOutcome (worker final marker) -> codexAppSettlementOutcome
    // (worker-pool durable terminal + stageOrdinaryTurnRecoveryTerminal).
    const nativeCode = codexAppTurnFailureCode({ status: 'failed', error: nativeError });
    const settled = codexAppSettlementOutcome({ turnFailed: true, turnFailureCode: nativeCode });
    expect(settled.errorCode).toBe(expectedCode);
    recovery.handleOrdinaryTurnRecoveryTerminal(h.ds.session, {
      turnId: 'om_original', status: 'failed', errorCode: settled.errorCode,
    });
    await vi.advanceTimersByTimeAsync(15_000);
    expect(h.prepare).toHaveBeenCalledTimes(1);
    expect(h.send).toHaveBeenCalledTimes(1);
    expect(h.send.mock.calls[0][1]).toContain('checkpoint');
    expect(h.send).toHaveBeenCalledWith(h.ds, expect.stringContaining('checkpoint'), expect.any(String), {
      trustedCaller: { requestLarkAppId: 'app_original', requestUserOpenId: 'ou_original', senderType: 'user' },
    });
    expect(h.ds.session.ordinaryTurnRecovery.continuationsStarted).toBe(1);
    recovery.disposeOrdinaryTurnRecovery(h.ds.session);
  });
});
