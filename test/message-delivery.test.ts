import { describe, expect, it } from 'vitest';
import type { DaemonSession } from '../src/core/types.js';
import { beginDelivery, deliveryRows, observeDelivery } from '../src/core/message-delivery.js';
import { noteTypeAheadDelivery, noteTypeAheadPromptTurn, reconcileTypeAheadPromptTurns } from '../src/core/type-ahead-prompt-queue.js';

function session(cliId = 'codex-app'): DaemonSession {
  return {
    session: { cliId, sessionId: 's', workerGeneration: 1 }, chatId: 'oc_chat', chatType: 'p2p',
    lastScreenStatus: 'working', workerGeneration: 1, streamCardReplyTargetKey: 'plain:oc_chat',
    captureIdentity: { workerGeneration: 1, revision: 1, turnId: 'om_root' },
  } as DaemonSession;
}

function begin(ds: DaemonSession, turnId = 'om_a', serial = false, attempt?: number) {
  beginDelivery(ds, { type: 'message', turnId, content: 'private prompt',
    dispatchAttempt: attempt, codexAppDispatchId: 'dispatch-' + turnId,
    codexAppSteerable: serial ? undefined : true }, 'plain:oc_chat', 'hello');
}
function write(ds: DaemonSession, writeId: string, delivered = false) {
  const turnId = 'om_a';
  if (!delivered) {
    noteTypeAheadPromptTurn(ds, turnId, writeId);
    observeDelivery(ds, { type: 'type_ahead_queued', turnId, writeId });
  } else {
    const delivery = { channel: 'adapter-write' } as const;
    noteTypeAheadDelivery(ds, turnId, writeId, delivery);
    observeDelivery(ds, { type: 'type_ahead_delivered', turnId, writeId, delivery });
  }
}
const native = { turnId: 'om_a', dispatchId: 'dispatch-om_a', appTurnId: 'native-1' };
const state = (ds: DaemonSession) => deliveryRows(ds)?.[0]?.state;

describe('follow-up delivery evidence', () => {
  it.each([['codex', 'written'], ['codex-app', 'written'], ['traex', 'queued'], ['claude-code', 'written']])(
    'shows only the current physical write on %s', (cli, expected) => {
      const ds = session(cli);
      begin(ds);
      expect(state(ds)).toBe('pending');
      write(ds, 'w1');
      write(ds, 'w1', true);
      expect(state(ds)).toBe(expected);
      write(ds, 'w2');
      write(ds, 'w1', true);
      expect(state(ds)).toBe('pending');
      write(ds, 'w2', true);
      expect(state(ds)).toBe(expected);
    });

  it('keeps serial intent distinct from a steer-capable adapter and follows promotion', () => {
    const ds = session();
    begin(ds, 'om_a', true);
    write(ds, 'w');
    write(ds, 'w', true);
    expect(state(ds)).toBe('queued');
    observeDelivery(ds, { type: 'promoted', turnId: 'om_a' });
    expect(state(ds)).toBe('startedSeparately');
  });

  it('uses the actual RPC receipt for TraeX', () => {
    const ds = session('traex');
    begin(ds);
    write(ds, 'rpc');
    const delivery = { channel: 'rpc', steer: true } as const;
    noteTypeAheadDelivery(ds, 'om_a', 'rpc', delivery);
    observeDelivery(ds, { type: 'type_ahead_delivered', turnId: 'om_a', writeId: 'rpc', delivery });
    expect(state(ds)).toBe('written');
  });

  it('does not report a new turn from the pre-write capture marker', () => {
    const ds = session();
    begin(ds, 'om_a', true);
    observeDelivery(ds, { type: 'promoted', turnId: 'om_a' });
    expect(state(ds)).toBe('pending');
    observeDelivery(ds, { type: 'failed', turnId: 'om_a' });
    expect(state(ds)).toBe('failed');
  });

  it('waits for real progress on legacy runner promotion without a routed outcome', () => {
    const ds = session();
    begin(ds);
    observeDelivery(ds, { ...native, type: 'steer_progress', phase: 'attempt' });
    observeDelivery(ds, { type: 'promoted', turnId: 'om_a' });
    expect(state(ds)).toBe('unknown');
    observeDelivery(ds, { type: 'turn_progress', turnId: 'om_a', stage: 'tool_started' });
    expect(state(ds)).toBe('startedSeparately');
  });

  it.each(['codex_rpc_turn_start', 'codex_rpc_turn_steer'] as const)(
    'uses exact native %s evidence, including when it beats the completed write', proofKind => {
      const ds = session('codex');
      begin(ds);
      write(ds, 'w');
      observeDelivery(ds, { type: 'native_input_consumed', turnId: 'om_a', proofKind, dispatchAttempt: 2 });
      expect(state(ds)).toBe('pending');
      observeDelivery(ds, { type: 'native_input_consumed', turnId: 'om_a', proofKind });
      write(ds, 'w', true);
      expect(state(ds)).toBe(proofKind === 'codex_rpc_turn_start' ? 'startedSeparately' : 'acceptedInTurn');
    });

  it.each(['claude-code', 'seed', 'relay', 'genius'])(
    'marks an absorbed Claude-family follow-up accepted even before its write receipt (%s)', cli => {
      const ds = session(cli);
      begin(ds);
      write(ds, 'w');
      expect(state(ds)).toBe('pending');
      expect(observeDelivery(ds, { type: 'native_input_consumed', turnId: 'om_a',
        proofKind: 'claude_transcript_user_record', absorbedIntoTurnId: 'om_root' })).toBe(true);
      expect(state(ds)).toBe('acceptedInTurn');
      write(ds, 'w', true);
      expect(state(ds)).toBe('acceptedInTurn');
    });

  it('marks a written Claude follow-up accepted when the transcript folds it mid-turn', () => {
    const ds = session('claude-code');
    begin(ds);
    write(ds, 'w');
    write(ds, 'w', true);
    expect(state(ds)).toBe('written');
    expect(observeDelivery(ds, { type: 'native_input_consumed', turnId: 'om_a',
      proofKind: 'claude_transcript_user_record', absorbedIntoTurnId: 'om_root' })).toBe(true);
    expect(state(ds)).toBe('acceptedInTurn');
    expect(observeDelivery(ds, { type: 'native_input_consumed', turnId: 'om_a',
      proofKind: 'claude_transcript_user_record', absorbedIntoTurnId: 'om_root' })).toBe(false);
    expect(state(ds)).toBe('acceptedInTurn');
  });

  it('marks a Claude follow-up that starts its own turn separately', () => {
    const ds = session('claude-code');
    begin(ds);
    write(ds, 'w');
    write(ds, 'w', true);
    expect(state(ds)).toBe('written');
    expect(observeDelivery(ds, { type: 'native_input_consumed', turnId: 'om_a',
      proofKind: 'claude_transcript_user_record' })).toBe(true);
    expect(state(ds)).toBe('startedSeparately');

    const selfMarked = session('claude-code');
    begin(selfMarked);
    observeDelivery(selfMarked, { type: 'native_input_consumed', turnId: 'om_a',
      proofKind: 'claude_transcript_user_record', absorbedIntoTurnId: 'om_a' });
    expect(state(selfMarked)).toBe('startedSeparately');
  });

  it('lets a Claude follow-up start its own turn after a queued serial admission', () => {
    const ds = session('claude-code');
    beginDelivery(ds, { type: 'message', turnId: 'om_a', content: 'private prompt',
      queueAfterActiveTurn: true }, 'plain:oc_chat', 'hello');
    expect(state(ds)).toBe('pending');
    observeDelivery(ds, { type: 'promoted', turnId: 'om_a' });
    observeDelivery(ds, { type: 'native_input_consumed', turnId: 'om_a',
      proofKind: 'claude_transcript_user_record' });
    expect(state(ds)).toBe('startedSeparately');
  });

  it('rejects a stale Claude transcript receipt from an older attempt', () => {
    const ds = session('claude-code');
    begin(ds, 'om_a', false, 1);
    begin(ds, 'om_a', false, 2);
    expect(observeDelivery(ds, { type: 'native_input_consumed', turnId: 'om_a',
      proofKind: 'claude_transcript_user_record', absorbedIntoTurnId: 'om_root', dispatchAttempt: 1 })).toBe(false);
    expect(state(ds)).toBe('pending');
    expect(observeDelivery(ds, { type: 'native_input_consumed', turnId: 'om_a',
      proofKind: 'claude_transcript_user_record', absorbedIntoTurnId: 'om_root', dispatchAttempt: 2 })).toBe(true);
    expect(state(ds)).toBe('acceptedInTurn');
  });

  it('keeps visible successors when promotion advances a head outside the history limit', () => {
    const ds = session();
    for (let i = 1; i <= 6; i++) begin(ds, 'om_' + i, true);
    observeDelivery(ds, { type: 'promoted', turnId: 'om_1' });
    expect(deliveryRows(ds)?.map(row => row.ordinal)).toEqual([2, 3, 4, 5, 6]);
  });

  it('keeps the visible history scoped to each card across a topic switch', () => {
    const ds = session();
    begin(ds);
    beginDelivery(ds, { type: 'message', turnId: 'om_other', content: 'other' }, 'thread:om_t', 'other');
    expect(deliveryRows(ds)?.map(row => row.preview)).toEqual(['hello']);
    ds.streamCardReplyTargetKey = 'thread:om_t';
    expect(deliveryRows(ds)?.map(row => row.preview)).toEqual(['other']);
  });

  it.each(['drop', 'snapshot'])('does not keep a stale queued label after %s', kind => {
    const ds = session('traex');
    begin(ds);
    write(ds, 'w');
    write(ds, 'w', true);
    expect(state(ds)).toBe('queued');
    observeDelivery(ds, kind === 'drop' ? { type: 'type_ahead_turn_dropped', turnId: 'om_a' }
      : { type: 'type_ahead_queue_snapshot', turnIds: [] });
    write(ds, 'w', true);
    expect(state(ds)).toBe('unknown');
  });

  it.each(['acceptedInTurn', 'fallback', 'unknown'] as const)('never downgrades %s on late writes', phase => {
    const ds = session();
    begin(ds);
    write(ds, 'w');
    observeDelivery(ds, { ...native, type: 'steer_accepted' });
    expect(state(ds)).toBe('pending');
    observeDelivery(ds, { ...native, type: 'steer_progress', phase: 'attempt' });
    expect(state(ds)).toBe('steering');
    observeDelivery(ds, { ...native, type: 'steer_accepted', appTurnId: 'other' });
    observeDelivery(ds, { ...native, type: 'steer_accepted', dispatchId: 'other' });
    expect(state(ds)).toBe('steering');
    if (phase === 'acceptedInTurn') observeDelivery(ds, { ...native, type: 'steer_accepted' });
    else observeDelivery(ds, { ...native, type: 'steer_progress', phase });
    write(ds, 'w', true);
    expect(state(ds)).toBe(phase);
    observeDelivery(ds, { ...native, type: 'steer_progress', phase: 'attempt' });
    expect(state(ds)).toBe(phase);
  });

  it('rejects retired attempts, foreign targets, and old generations', () => {
    const ds = session();
    begin(ds, 'om_a', false, 1);
    observeDelivery(ds, { ...native, type: 'steer_progress', phase: 'attempt', dispatchAttempt: 1 });
    begin(ds, 'om_a', false, 2);
    observeDelivery(ds, { ...native, type: 'steer_accepted', dispatchAttempt: 1 });
    expect(state(ds)).toBe('pending');
    ds.streamCardReplyTargetKey = 'thread:om_other';
    expect(deliveryRows(ds)).toBeUndefined();
    ds.streamCardReplyTargetKey = 'plain:oc_chat';
    ds.workerGeneration = ds.session.workerGeneration = 2;
    expect(deliveryRows(ds)).toBeUndefined();
    write(ds, 'stale', true);
    expect(deliveryRows(ds)).toBeUndefined();
  });

  it('keeps the last five visible items, never exposes the prompt or group preview', () => {
    const ds = session();
    for (let n = 1; n <= 6; n++) begin(ds, 'om_' + n);
    expect(deliveryRows(ds)?.map(row => row.ordinal)).toEqual([2, 3, 4, 5, 6]);
    expect(deliveryRows(ds)?.[0].preview).toBe('hello');
    expect(JSON.stringify(deliveryRows(ds))).not.toContain('private prompt');
    ds.chatType = 'group';
    expect(JSON.stringify(deliveryRows(ds))).not.toContain('hello');
    ds.lastScreenStatus = 'idle';
    expect(deliveryRows(ds)).toBeUndefined();
  });

  it('leaves unrelated CLIs unchanged', () => {
    const ds = session('pi');
    begin(ds);
    write(ds, 'w');
    write(ds, 'w', true);
    expect(deliveryRows(ds)).toBeUndefined();
  });

  it('a definite rejection cannot be revived by a late write or promotion', () => {
    const ds = session();
    begin(ds);
    observeDelivery(ds, { type: 'failed', turnId: 'om_a' });
    write(ds, 'late');
    write(ds, 'late', true);
    observeDelivery(ds, { type: 'promoted', turnId: 'om_a' });
    expect(state(ds)).toBe('failed');
  });

  it('retires the previous turn history without discarding pending successors', () => {
    const ds = session();
    begin(ds);
    begin(ds, 'om_b', true);
    observeDelivery(ds, { ...native, type: 'steer_progress', phase: 'attempt' });
    observeDelivery(ds, { ...native, type: 'steer_accepted' });
    observeDelivery(ds, { type: 'promoted', turnId: 'om_b' });
    observeDelivery(ds, { type: 'turn_progress', turnId: 'om_b', stage: 'model_output' });
    expect(deliveryRows(ds)?.map(row => row.state)).toEqual(['startedSeparately']);
    // A promote for a turn this view never tracked must not clear the live lane:
    // promotion is scoped to the owning target, not the currently viewed one.
    expect(observeDelivery(ds, { type: 'promoted', turnId: 'om_unrelated' })).toBe(false);
    expect(deliveryRows(ds)?.map(row => row.state)).toEqual(['startedSeparately']);
  });

  it.each([['written', 'unknown'], ['queued', 'failed'], ['steering', 'failed']] as const)(
    'lets a terminal outcome correct %s without changing terminal guards', (phase, outcome) => {
      const ds = session();
      if (phase === 'steering') {
        begin(ds);
        observeDelivery(ds, { ...native, type: 'steer_progress', phase: 'attempt' });
      } else {
        begin(ds, 'om_a', phase === 'queued');
        write(ds, 'w');
        write(ds, 'w', true);
      }
      expect(state(ds)).toBe(phase);
      expect(observeDelivery(ds, { type: outcome, turnId: 'om_a' })).toBe(true);
      expect(state(ds)).toBe(outcome);
    });

  it.each(['acceptedInTurn', 'startedSeparately', 'cancelled', 'failed'] as const)(
    'does not downgrade %s on a late failure or unknown outcome', terminal => {
      const ds = session();
      begin(ds);
      if (terminal === 'acceptedInTurn') {
        observeDelivery(ds, { ...native, type: 'steer_progress', phase: 'attempt' });
        observeDelivery(ds, { ...native, type: 'steer_accepted' });
      } else if (terminal === 'startedSeparately') {
        observeDelivery(ds, { type: 'native_input_consumed', turnId: 'om_a', proofKind: 'codex_rpc_turn_start' });
      } else {
        observeDelivery(ds, { type: terminal, turnId: 'om_a' });
      }
      expect(state(ds)).toBe(terminal);
      expect(observeDelivery(ds, { type: 'unknown', turnId: 'om_a' })).toBe(false);
      expect(observeDelivery(ds, { type: 'failed', turnId: 'om_a' })).toBe(false);
      expect(state(ds)).toBe(terminal);
    });

  it('bounds and promotes history independently for every card target', () => {
    const ds = session();
    begin(ds);
    for (let i = 1; i <= 5; i++) beginDelivery(ds, { type: 'message', turnId: `om_b${i}`,
      content: 'private prompt' }, 'thread:om_b', 'other');
    expect(deliveryRows(ds)?.map(row => row.ordinal)).toEqual([1]);
    for (let i = 2; i <= 6; i++) begin(ds, `om_a${i}`);
    expect(deliveryRows(ds)?.map(row => row.ordinal)).toEqual([2, 3, 4, 5, 6]);
    const accepted = { ...native, turnId: 'om_a2', dispatchId: 'dispatch-om_a2' };
    observeDelivery(ds, { ...accepted, type: 'steer_progress', phase: 'attempt' });
    observeDelivery(ds, { ...accepted, type: 'steer_accepted' });
    observeDelivery(ds, { type: 'promoted', turnId: 'om_b1' });
    expect(deliveryRows(ds)?.find(row => row.ordinal === 2)?.state).toBe('acceptedInTurn');
    ds.streamCardReplyTargetKey = 'thread:om_b';
    expect(deliveryRows(ds)?.map(row => row.ordinal)).toEqual([1, 2, 3, 4, 5]);
    expect(deliveryRows(ds)?.[0]?.state).toBe('pending');
  });

  it('lets a fresh attempt replace a failed attempt without inheriting its terminal state', () => {
    const ds = session();
    begin(ds, 'om_a', false, 1);
    observeDelivery(ds, { type: 'failed', turnId: 'om_a', dispatchAttempt: 1 });
    expect(state(ds)).toBe('failed');
    begin(ds, 'om_a', false, 2);
    expect(state(ds)).toBe('pending');
    observeDelivery(ds, { ...native, type: 'steer_progress', phase: 'attempt', dispatchAttempt: 2 });
    observeDelivery(ds, { ...native, type: 'steer_accepted', dispatchAttempt: 2 });
    expect(state(ds)).toBe('acceptedInTurn');
  });

  it.each(['failed', 'unknown'] as const)(
    'does not project a stale %s outcome from an older attempt onto the current row', outcome => {
      const ds = session();
      begin(ds, 'om_a', false, 1);
      observeDelivery(ds, { type: outcome, turnId: 'om_a', dispatchAttempt: 1 });
      // A newer attempt for the same turn replaces the row.
      begin(ds, 'om_a', false, 2);
      expect(state(ds)).toBe('pending');
      // The old attempt's late terminal event must not retire the new attempt.
      expect(observeDelivery(ds, { type: outcome, turnId: 'om_a', dispatchAttempt: 1 })).toBe(false);
      expect(state(ds)).toBe('pending');
      // The current attempt's own outcome still projects.
      expect(observeDelivery(ds, { type: 'failed', turnId: 'om_a', dispatchAttempt: 2 })).toBe(true);
      expect(state(ds)).toBe('failed');
    },
  );

  it('rejects a stale steer receipt from an older attempt even when native identity matches', () => {
    const ds = session();
    begin(ds, 'om_a', false, 1);
    observeDelivery(ds, { ...native, type: 'steer_progress', phase: 'attempt', dispatchAttempt: 1 });
    expect(state(ds)).toBe('steering');
    begin(ds, 'om_a', false, 2);
    observeDelivery(ds, { ...native, type: 'steer_progress', phase: 'attempt', dispatchAttempt: 2 });
    expect(state(ds)).toBe('steering');
    // Same appTurnId/dispatchId, only dispatchAttempt differs: the old receipt is stale.
    expect(observeDelivery(ds, { ...native, type: 'steer_accepted', dispatchAttempt: 1 })).toBe(false);
    expect(state(ds)).toBe('steering');
    expect(observeDelivery(ds, { ...native, type: 'steer_accepted', dispatchAttempt: 2 })).toBe(true);
    expect(state(ds)).toBe('acceptedInTurn');
  });

  it('does not let a stale physical-write receipt from attempt 1 confirm attempt 2', () => {
    const ds = session();
    begin(ds, 'om_a', false, 1);
    noteTypeAheadPromptTurn(ds, 'om_a', 'w1');
    observeDelivery(ds, { type: 'type_ahead_queued', turnId: 'om_a', writeId: 'w1', dispatchAttempt: 1 });
    expect(state(ds)).toBe('pending');
    // A newer durable attempt for the same turn replaces the row.
    begin(ds, 'om_a', false, 2);
    expect(state(ds)).toBe('pending');
    // Attempt 1's delayed queued/delivered observations arrive after attempt 2 admit.
    noteTypeAheadPromptTurn(ds, 'om_a', 'w1');
    expect(observeDelivery(ds, { type: 'type_ahead_queued', turnId: 'om_a', writeId: 'w1', dispatchAttempt: 1 })).toBe(false);
    const staleReceipt = { channel: 'adapter-write' } as const;
    noteTypeAheadDelivery(ds, 'om_a', 'w1', staleReceipt);
    expect(observeDelivery(ds, {
      type: 'type_ahead_delivered', turnId: 'om_a', writeId: 'w1', delivery: staleReceipt, dispatchAttempt: 1,
    })).toBe(false);
    expect(state(ds)).toBe('pending');
    // The current attempt's own physical write still projects.
    noteTypeAheadPromptTurn(ds, 'om_a', 'w2');
    observeDelivery(ds, { type: 'type_ahead_queued', turnId: 'om_a', writeId: 'w2', dispatchAttempt: 2 });
    const receipt2 = { channel: 'adapter-write' } as const;
    noteTypeAheadDelivery(ds, 'om_a', 'w2', receipt2);
    observeDelivery(ds, {
      type: 'type_ahead_delivered', turnId: 'om_a', writeId: 'w2', delivery: receipt2, dispatchAttempt: 2,
    });
    expect(state(ds)).toBe('written');
  });

  it('scopes an aged-out promote to its owning target instead of the viewed target', () => {
    const ds = session();
    ds.streamCardReplyTargetKey = 'thread:A';
    for (let i = 1; i <= 6; i++) {
      beginDelivery(ds, { type: 'message', turnId: `om_A${i}`, content: `a${i}` }, 'thread:A');
    }
    expect(deliveryRows(ds)?.map(row => row.ordinal)).toEqual([2, 3, 4, 5, 6]);
    // Switch the card to target B and accept its follow-up.
    ds.streamCardReplyTargetKey = 'thread:B';
    beginDelivery(ds, { type: 'message', turnId: 'om_B1', content: 'b1',
      codexAppDispatchId: 'dB1', codexAppSteerable: true }, 'thread:B');
    observeDelivery(ds, { type: 'steer_progress', turnId: 'om_B1', dispatchId: 'dB1',
      appTurnId: 'natB', phase: 'attempt' });
    observeDelivery(ds, { type: 'steer_accepted', turnId: 'om_B1', dispatchId: 'dB1', appTurnId: 'natB' });
    expect(state(ds)).toBe('acceptedInTurn');
    // The stale promote belongs to aged-out A1 and must not touch B.
    expect(observeDelivery(ds, { type: 'promoted', turnId: 'om_A1' })).toBe(true);
    expect(deliveryRows(ds)?.map(row => row.state)).toEqual(['acceptedInTurn']);
    expect(ds.streamCardReplyTargetKey).toBe('thread:B');
    ds.streamCardReplyTargetKey = 'thread:A';
    expect(deliveryRows(ds)?.map(row => row.ordinal)).toEqual([2, 3, 4, 5, 6]);
    // A promote for a turn never tracked by this view is also a no-op.
    ds.streamCardReplyTargetKey = 'thread:B';
    expect(observeDelivery(ds, { type: 'promoted', turnId: 'om_unknown' })).toBe(false);
    expect(deliveryRows(ds)?.map(row => row.state)).toEqual(['acceptedInTurn']);
  });

  it('applies drop and snapshot only to the matching physical attempt', () => {
    const ds = session();
    begin(ds, 'om_a', false, 1);
    begin(ds, 'om_a', false, 2);
    noteTypeAheadPromptTurn(ds, 'om_a', 'w2');
    observeDelivery(ds, { type: 'type_ahead_queued', turnId: 'om_a', writeId: 'w2', dispatchAttempt: 2 });
    noteTypeAheadDelivery(ds, 'om_a', 'w2', { channel: 'adapter-write' });
    observeDelivery(ds, { type: 'type_ahead_delivered', turnId: 'om_a', writeId: 'w2',
      delivery: { channel: 'adapter-write' }, dispatchAttempt: 2 });
    expect(state(ds)).toBe('written');

    expect(observeDelivery(ds, { type: 'type_ahead_turn_dropped', turnId: 'om_a', dispatchAttempt: 1 })).toBe(false);
    expect(state(ds)).toBe('written');
    reconcileTypeAheadPromptTurns(ds, [], { om_a: 1 });
    expect(observeDelivery(ds, { type: 'type_ahead_queue_snapshot', turnIds: [], dispatchAttempts: { om_a: 1 } })).toBe(false);
    expect(state(ds)).toBe('written');
    expect(ds.typeAheadPromptTurnIds).toContain('om_a');

    expect(observeDelivery(ds, { type: 'type_ahead_turn_dropped', turnId: 'om_a', dispatchAttempt: 2 })).toBe(true);
    expect(state(ds)).toBe('unknown');
  });

  it('accepts a display-only batch result once and ignores its replay', () => {
    const ds = session();
    begin(ds);
    expect(observeDelivery(ds, { ...native, type: 'steer_progress', phase: 'attempt' })).toBe(true);
    expect(observeDelivery(ds, { ...native, type: 'steer_progress', phase: 'accepted' })).toBe(true);
    expect(state(ds)).toBe('acceptedInTurn');
    expect(observeDelivery(ds, { ...native, type: 'steer_progress', phase: 'accepted' })).toBe(false);
    expect(state(ds)).toBe('acceptedInTurn');
  });
});
