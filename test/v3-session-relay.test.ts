import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  authorizeV3SessionRunMutationRequest,
  V3_SESSION_RUN_MUTATIONS,
  type V3SessionRelaySessionView,
} from '../src/workflows/v3/session-relay.js';
import type { RunChatBinding } from '../src/workflows/v3/grill-state.js';
import {
  makeManualCliRunEnvelope,
  serializeRunEnvelope,
  type Sha256Digest,
} from '../src/workflows/v3/run-envelope.js';
import { ScheduleAuthorityStore } from '../src/services/schedule-authority-store.js';
import { readScheduledTaskFromAuthority } from '../src/core/scheduled-turn-provenance.js';
import type { ScheduledTask } from '../src/types.js';

const DIGEST = `sha256:${'a'.repeat(64)}` as Sha256Digest;
const CAPABILITY = 'c'.repeat(64);
const BINDING: RunChatBinding = {
  larkAppId: 'cli_owner',
  chatId: 'oc_owner',
  rootMessageId: 'om_root',
  sessionId: 'sess-1',
  ownerOpenId: 'ou_caller',
};

const SCHED_TASK_ID = 'abcdef12';
const SCHED_TURN_ID = `schedule:${SCHED_TASK_ID}:12345678-1234-1234-1234-123456789abc`;
const SCHED_OWNER = 'ou_task_owner';
const SCHED_BINDING: RunChatBinding = {
  larkAppId: 'cli_owner',
  chatId: 'oc_owner',
  rootMessageId: 'om_root',
  sessionId: 'sess-1',
  ownerOpenId: SCHED_OWNER,
};

describe('v3 session relay authorization', () => {
  let baseDir: string;
  let dataRoot: string;
  let sessionDataDir: string;
  let authority: ScheduleAuthorityStore | undefined;
  /** The daemon's loader: host authority store only. */
  const loadScheduledTask = (appId: string, taskId: string) =>
    readScheduledTaskFromAuthority(authority, appId, taskId);

  beforeEach(() => {
    baseDir = mkdtempSync(join(tmpdir(), 'v3-session-relay-'));
    dataRoot = mkdtempSync(join(tmpdir(), 'v3-session-relay-data-'));
    sessionDataDir = join(dataRoot, 'sessions');
    mkdirSync(sessionDataDir, { recursive: true });
    authority = ScheduleAuthorityStore.open(sessionDataDir);
  });

  afterEach(() => {
    authority?.close();
    authority = undefined;
    rmSync(baseDir, { recursive: true, force: true });
    rmSync(dataRoot, { recursive: true, force: true });
  });

  function scheduledTask(overrides: Record<string, unknown> = {}): ScheduledTask {
    const task: Record<string, unknown> = {
      id: SCHED_TASK_ID,
      name: 'nightly',
      chatId: 'oc_owner',
      larkAppId: 'cli_owner',
      ownerOpenId: SCHED_OWNER,
      enabled: true,
      ...overrides,
    };
    for (const key of Object.keys(task)) if (task[key] === undefined) delete task[key];
    return task as unknown as ScheduledTask;
  }

  /** What the CLI inside the sandbox can rewrite: the BOT_HOME projection. */
  function writeProjection(task: ScheduledTask): void {
    const dir = join(dataRoot, 'bots', 'cli_owner');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'schedules.json'), JSON.stringify({ [task.id]: task }));
  }

  /** The daemon's state: the authority row plus the projection it mirrors. */
  function writeScheduledTask(overrides: Record<string, unknown> = {}): void {
    const task = scheduledTask(overrides);
    authority!.initializeApp('cli_owner', [task]);
    writeProjection(task);
  }

  function writeEnvelope(runId: string, binding?: RunChatBinding): void {
    const runDir = join(baseDir, runId);
    mkdirSync(runDir, { recursive: true });
    const envelope = makeManualCliRunEnvelope({
      runId,
      createdAt: '2026-07-10T10:00:00.000Z',
      authorizedAt: '2026-07-10T10:00:00.000Z',
      ...(binding ? { chatBinding: binding } : {}),
      artifacts: {
        dag: { path: 'dag.json', sha256: DIGEST },
        botSnapshots: { path: 'bots.snapshot.json', sha256: DIGEST },
      },
    });
    writeFileSync(join(runDir, 'run.json'), serializeRunEnvelope(envelope));
  }

  function sessionView(
    overrides: Partial<V3SessionRelaySessionView> = {},
  ): V3SessionRelaySessionView {
    return {
      receiver: false,
      liveOrigin: { capability: CAPABILITY, turnId: 'turn-1', dispatchAttempt: 1 },
      callerOpenId: 'ou_caller',
      chatId: 'oc_owner',
      larkAppId: 'cli_owner',
      quoteTargetId: 'turn-1',
      ...overrides,
    };
  }

  function authorize(
    overrides: Partial<Parameters<typeof authorizeV3SessionRunMutationRequest>[0]> = {},
  ) {
    return authorizeV3SessionRunMutationRequest({
      runId: 'bound-ok',
      mutation: 'start',
      raw: { sessionId: 'sess-1', originCapability: CAPABILITY },
      trustedHost: false,
      session: sessionView(),
      selfLarkAppId: 'cli_owner',
      baseDir,
      ...overrides,
    });
  }

  it('authorizes a capability-proven session against its bound run', () => {
    writeEnvelope('bound-ok', BINDING);
    expect(authorize()).toEqual({
      ok: true,
      body: {},
      runDir: join(baseDir, 'bound-ok'),
      larkAppId: 'cli_owner',
    });
  });

  it('accepts a capability-only claim (sandbox relay files carry no turn tuple)', () => {
    writeEnvelope('bound-ok', BINDING);
    const decision = authorize({
      raw: { sessionId: 'sess-1', originCapability: CAPABILITY },
      session: sessionView({
        liveOrigin: { capability: CAPABILITY, turnId: 'turn-9', dispatchAttempt: 3 },
        quoteTargetId: 'turn-9',
      }),
    });
    expect(decision.ok).toBe(true);
  });

  it('rejects unknown mutations and malformed run ids before any run read', () => {
    expect(authorize({ mutation: 'approve' })).toEqual({
      ok: false, status: 404, error: 'unknown_mutation',
    });
    expect(authorize({ runId: '../escape' })).toEqual({
      ok: false, status: 400, error: 'bad_run_id',
    });
  });

  it('fails closed when the daemon identity is not yet available', () => {
    expect(authorize({ selfLarkAppId: undefined })).toEqual({
      ok: false, status: 503, error: 'workflow_ipc_identity_unavailable',
    });
  });

  it('rejects non-object bodies and a missing session id', () => {
    expect(authorize({ raw: 'nope' })).toEqual({ ok: false, status: 400, error: 'bad_json' });
    expect(authorize({ raw: ['x'] })).toEqual({ ok: false, status: 400, error: 'bad_json' });
    expect(authorize({ raw: { originCapability: CAPABILITY } })).toEqual({
      ok: false, status: 400, error: 'missing_session_id',
    });
  });

  it('rejects a wrong, missing, or unmatchable capability', () => {
    writeEnvelope('bound-ok', BINDING);
    expect(authorize({
      raw: { sessionId: 'sess-1', originCapability: 'd'.repeat(64) },
    })).toEqual({ ok: false, status: 403, error: 'origin_unproven' });
    expect(authorize({
      raw: { sessionId: 'sess-1' },
    })).toEqual({ ok: false, status: 403, error: 'origin_unproven' });
    // No live origin published for the session (e.g. between turns).
    expect(authorize({
      session: sessionView({ liveOrigin: undefined }),
    })).toEqual({ ok: false, status: 403, error: 'origin_unproven' });
    // Claimed session has no live record on this daemon at all.
    expect(authorize({ session: undefined })).toEqual({
      ok: false, status: 403, error: 'origin_unproven',
    });
  });

  it('rejects a capability whose turn is no longer the session current turn', () => {
    // Reviewer repro: turn A still running (capability/turn = A) while user
    // B's message is already queued — the daemon has advanced quoteTargetId /
    // lastCallerOpenId to B, and A must NOT be able to borrow B's identity to
    // mutate B's run.
    writeEnvelope('bound-b', {
      ...BINDING,
      ownerOpenId: 'ou_caller_b',
      sessionId: 'sess-1',
    });
    const decision = authorize({
      runId: 'bound-b',
      session: sessionView({
        liveOrigin: { capability: CAPABILITY, turnId: 'turn-a' },
        callerOpenId: 'ou_caller_b',
        quoteTargetId: 'turn-b',
      }),
    });
    expect(decision).toEqual({ ok: false, status: 403, error: 'turn_provenance_stale' });

    // The reverse direction is fail-closed too: A mutating A's own run is
    // denied while B is queued (same posture as the host marker join).
    writeEnvelope('bound-ok', BINDING);
    expect(authorize({
      session: sessionView({ quoteTargetId: 'turn-b' }),
    })).toEqual({ ok: false, status: 403, error: 'turn_provenance_stale' });
  });

  it('requires both current-turn pointers to be the capability generation', () => {
    writeEnvelope('bound-ok', BINDING);
    // Missing liveOrigin.turnId (e.g. pre-turn publish) proves no generation.
    expect(authorize({
      session: sessionView({ liveOrigin: { capability: CAPABILITY } }),
    })).toEqual({ ok: false, status: 403, error: 'turn_provenance_stale' });
    // Session without a current inbound turn pointer cannot be joined.
    expect(authorize({
      session: sessionView({ quoteTargetId: undefined }),
    })).toEqual({ ok: false, status: 403, error: 'turn_provenance_stale' });
    // Chat-scope fold-back pointer must agree as well when present…
    expect(authorize({
      session: sessionView({ currentReplyTargetTurnId: 'turn-b' }),
    })).toEqual({ ok: false, status: 403, error: 'turn_provenance_stale' });
    // …and passes when it names the same generation.
    expect(authorize({
      session: sessionView({ currentReplyTargetTurnId: 'turn-1' }),
    }).ok).toBe(true);
  });

  it('denies meeting receiver sessions even with a valid capability', () => {
    writeEnvelope('bound-ok', BINDING);
    expect(authorize({ session: sessionView({ receiver: true }) })).toEqual({
      ok: false, status: 403, error: 'managed_action_required',
    });
  });

  it('requires a complete live identity tuple owned by this daemon', () => {
    writeEnvelope('bound-ok', BINDING);
    for (const gap of [
      { callerOpenId: undefined },
      { chatId: undefined },
      { larkAppId: undefined },
      { larkAppId: 'cli_other' },
    ]) {
      expect(authorize({ session: sessionView(gap) })).toEqual({
        ok: false, status: 403, error: 'session_identity_incomplete',
      });
    }
  });

  it('trusted host requests still bind to a real live session, never body claims', () => {
    writeEnvelope('bound-ok', BINDING);
    expect(authorize({ trustedHost: true, raw: { sessionId: 'sess-1' } }).ok).toBe(true);
    expect(authorize({ trustedHost: true, session: undefined, raw: { sessionId: 'ghost' } }))
      .toEqual({ ok: false, status: 403, error: 'session_identity_incomplete' });
  });

  it('rejects a run bound to a different chat tuple, with the mismatch detail', () => {
    writeEnvelope('bound-ok', BINDING);
    const decision = authorize({ session: sessionView({ chatId: 'oc_other' }) });
    expect(decision).toMatchObject({ ok: false, status: 403, error: 'run_binding_mismatch' });
    expect((decision as { detail?: string }).detail).toContain('chatId');
  });

  it('rejects unbound and missing runs through the same fail-closed error', () => {
    writeEnvelope('unbound-run');
    expect(authorize({ runId: 'unbound-run' })).toMatchObject({
      ok: false, status: 403, error: 'run_binding_mismatch',
    });
    expect(authorize({ runId: 'no-such-run' })).toMatchObject({
      ok: false, status: 403, error: 'run_binding_mismatch',
    });
  });

  it('forwards only the allowlisted payload keys per mutation', () => {
    writeEnvelope('bound-ok', BINDING);
    const cancel = authorize({
      mutation: 'cancel',
      raw: {
        sessionId: 'sess-1',
        originCapability: CAPABILITY,
        reason: 'stop it',
        nodeId: 'smuggled',
        larkAppId: 'cli_attacker',
      },
    });
    expect(cancel).toMatchObject({ ok: true, body: { reason: 'stop it' } });

    // Who decided a retry is derived from the session record; a caller in
    // the body is never forwarded.
    const retry = authorize({
      mutation: 'retry',
      raw: { sessionId: 'sess-1', originCapability: CAPABILITY, nodeId: 'n1', reason: 'x', caller: { origin: 'runEvent' } },
    });
    expect(retry).toMatchObject({ ok: true, body: { nodeId: 'n1', reason: 'x', caller: { origin: 'human' } } });

    const grant = authorize({
      mutation: 'grant',
      raw: { sessionId: 'sess-1', originCapability: CAPABILITY, loopId: 'loop-1' },
    });
    expect(grant).toMatchObject({ ok: true, body: { loopId: 'loop-1' } });

    const start = authorize({
      mutation: 'start',
      raw: { sessionId: 'sess-1', originCapability: CAPABILITY, anything: 'else' },
    });
    expect(start).toMatchObject({ ok: true, body: {} });
  });

  it('re-validates the forwarded payload with the shared body parser', () => {
    writeEnvelope('bound-ok', BINDING);
    const decision = authorize({
      mutation: 'cancel',
      raw: { sessionId: 'sess-1', originCapability: CAPABILITY, reason: 42 },
    });
    expect(decision.ok).toBe(false);
    expect((decision as { status?: number }).status).toBe(400);
  });

  it('covers every relayable mutation with a green path', () => {
    writeEnvelope('bound-ok', BINDING);
    // ask-human cannot be sent without its node and reason.
    const required: Partial<Record<(typeof V3_SESSION_RUN_MUTATIONS)[number], Record<string, unknown>>> = {
      'ask-human': { nodeId: 'n1', reason: 'needs a person' },
    };
    for (const mutation of V3_SESSION_RUN_MUTATIONS) {
      expect(authorize({
        mutation,
        raw: { sessionId: 'sess-1', originCapability: CAPABILITY, ...(required[mutation] ?? {}) },
      }).ok, mutation).toBe(true);
    }
  });

  describe('scheduled turns (schedule: prefix)', () => {
    function authorizeScheduled(
      overrides: Partial<Parameters<typeof authorizeV3SessionRunMutationRequest>[0]> = {},
      gate: (appId: string, openId: string) => boolean = () => true,
    ) {
      return authorizeV3SessionRunMutationRequest({
        runId: 'sched-ok',
        mutation: 'start',
        raw: { sessionId: 'sess-1', originCapability: CAPABILITY },
        trustedHost: false,
        session: sessionView({
          liveOrigin: { capability: CAPABILITY, turnId: SCHED_TURN_ID, dispatchAttempt: 1 },
          // A scheduled session has no human inbound fields.
          callerOpenId: undefined,
          quoteTargetId: undefined,
        }),
        selfLarkAppId: 'cli_owner',
        baseDir,
        loadScheduledTask,
        isScheduleOwnerAllowed: gate,
        ...overrides,
      });
    }

    it('authorizes a scheduled turn as the task owner without human inbound fields', () => {
      writeEnvelope('sched-ok', SCHED_BINDING);
      writeScheduledTask();
      expect(authorizeScheduled()).toEqual({
        ok: true,
        body: {},
        runDir: join(baseDir, 'sched-ok'),
        larkAppId: 'cli_owner',
        workflowGateOrigin: {
          kind: 'scheduled', turnId: SCHED_TURN_ID, taskId: SCHED_TASK_ID, ownerOpenId: SCHED_BINDING.ownerOpenId,
          larkAppId: SCHED_BINDING.larkAppId, chatId: SCHED_BINDING.chatId, sessionId: 'sess-1',
        },
      });
    });

    it('ignores a forged origin in the IPC body and derives the owner from host authority', () => {
      writeEnvelope('sched-ok', SCHED_BINDING);
      writeScheduledTask();
      const result = authorizeScheduled({ raw: {
        sessionId: 'sess-1', originCapability: CAPABILITY,
        workflowGateOrigin: { ownerOpenId: 'ou_attacker', turnId: 'om_forged' },
      } });
      expect(result).toMatchObject({ ok: true, workflowGateOrigin: {
        ownerOpenId: SCHED_BINDING.ownerOpenId, turnId: SCHED_TURN_ID,
      } });
      expect(result.ok && result.body).toEqual({});
    });

    it('rejects a scheduled turn when the creator was removed from allowedUsers', () => {
      writeEnvelope('sched-ok', SCHED_BINDING);
      writeScheduledTask();
      const decision = authorizeScheduled({}, () => false);
      expect(decision).toMatchObject({
        ok: false, status: 403, error: 'schedule_turn_unauthorized',
      });
      expect((decision as { detail?: string }).detail).toContain('授权名单');
    });

    it('rejects a scheduled turn whose task has no ownerOpenId (legacy task)', () => {
      writeEnvelope('sched-ok', SCHED_BINDING);
      writeScheduledTask({ ownerOpenId: undefined });
      expect(authorizeScheduled()).toMatchObject({
        ok: false, status: 403, error: 'schedule_turn_unauthorized',
      });
    });

    it('rejects a scheduled turn whose task does not exist', () => {
      writeEnvelope('sched-ok', SCHED_BINDING);
      expect(authorizeScheduled()).toMatchObject({
        ok: false, status: 403, error: 'schedule_turn_unauthorized',
      });
    });

    it('allows an auto-completed one-shot only while that exact turn is live', () => {
      writeEnvelope('sched-ok', SCHED_BINDING);
      writeScheduledTask({
        enabled: false,
        disabledReason: 'once_completed',
        parsed: { kind: 'once', runAt: '2026-09-20T03:00:00.000Z', display: 'once' },
      });
      expect(authorizeScheduled({
        isScheduledTurnLive: turnId => turnId === SCHED_TURN_ID,
      }).ok).toBe(true);
      expect(authorizeScheduled({
        isScheduledTurnLive: () => false,
      })).toMatchObject({
        ok: false, status: 403, error: 'schedule_turn_unauthorized',
      });
    });

    it('does not let daemon liveness override a manual pause', () => {
      writeEnvelope('sched-ok', SCHED_BINDING);
      writeScheduledTask({
        enabled: false,
        disabledReason: 'manual',
        parsed: { kind: 'once', runAt: '2026-09-20T03:00:00.000Z', display: 'once' },
      });
      expect(authorizeScheduled({
        isScheduledTurnLive: () => true,
      })).toMatchObject({
        ok: false, status: 403, error: 'schedule_turn_unauthorized',
      });
    });

    it('fails closed when the daemon did not inject the owner gate', () => {
      writeEnvelope('sched-ok', SCHED_BINDING);
      writeScheduledTask();
      const decision = authorizeV3SessionRunMutationRequest({
        runId: 'sched-ok',
        mutation: 'start',
        raw: { sessionId: 'sess-1', originCapability: CAPABILITY },
        trustedHost: false,
        session: sessionView({
          liveOrigin: { capability: CAPABILITY, turnId: SCHED_TURN_ID, dispatchAttempt: 1 },
          callerOpenId: undefined,
          quoteTargetId: undefined,
        }),
        selfLarkAppId: 'cli_owner',
        baseDir,
        loadScheduledTask,
      });
      expect(decision).toMatchObject({
        ok: false, status: 403, error: 'schedule_turn_unauthorized',
      });
    });

    it('ignores a sandbox-rewritten schedules.json: owner and target come from the authority store', () => {
      writeEnvelope('sched-ok', SCHED_BINDING);
      writeScheduledTask();
      // Agent inside the sandbox swaps the creator for another person and
      // re-targets the task; the authority row is untouched.
      writeProjection(scheduledTask({ ownerOpenId: 'ou_someone_else', chatId: 'oc_other' }));
      const gateSeen: string[] = [];
      const decision = authorizeScheduled({}, (_app, openId) => { gateSeen.push(openId); return true; });
      expect(decision.ok).toBe(true);
      expect(gateSeen).toEqual([SCHED_OWNER]);
    });

    it('denies a scheduled turn whose authority row is gone even if schedules.json still lists it', () => {
      writeEnvelope('sched-ok', SCHED_BINDING);
      writeScheduledTask();
      authority!.revoke('cli_owner', SCHED_TASK_ID);
      expect(authorizeScheduled()).toMatchObject({
        ok: false, status: 403, error: 'schedule_turn_unauthorized',
      });
    });

    it('denies a task that exists only in schedules.json (forged projection row)', () => {
      writeEnvelope('sched-ok', SCHED_BINDING);
      authority!.initializeApp('cli_owner', []);
      writeProjection(scheduledTask());
      expect(authorizeScheduled()).toMatchObject({
        ok: false, status: 403, error: 'schedule_turn_unauthorized',
      });
    });

    it('fails closed when the daemon did not inject the authority loader', () => {
      writeEnvelope('sched-ok', SCHED_BINDING);
      writeScheduledTask();
      expect(authorizeScheduled({ loadScheduledTask: undefined })).toMatchObject({
        ok: false, status: 403, error: 'schedule_turn_unauthorized',
      });
    });

    it('rejects a scheduled turn bound to a different chat tuple', () => {
      writeEnvelope('sched-ok', { ...SCHED_BINDING, chatId: 'oc_other' });
      writeScheduledTask();
      expect(authorizeScheduled()).toMatchObject({
        ok: false, status: 403, error: 'run_binding_mismatch',
      });
    });

    it('still requires the generation join for non-scheduled turns', () => {
      // Regression guard: the exemption must not widen ordinary turns.
      writeEnvelope('bound-b', { ...BINDING, ownerOpenId: 'ou_caller_b' });
      const decision = authorize({
        runId: 'bound-b',
        session: sessionView({
          liveOrigin: { capability: CAPABILITY, turnId: 'turn-a' },
          callerOpenId: 'ou_caller_b',
          quoteTargetId: 'turn-b',
        }),
      });
      expect(decision).toEqual({ ok: false, status: 403, error: 'turn_provenance_stale' });
    });
  });
});
