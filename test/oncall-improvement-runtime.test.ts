import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { parseBotConfigsFromText, type BotConfig } from '../src/bot-registry.js';
import { systemBwrapPath } from '../src/core/system-bwrap.js';
import { readTeamRoleStrict } from '../src/core/role-resolver.js';
import { analyzerFor } from '../src/services/oncall-improvement/analyzer.js';
import { collectImprovementEvidence, type ReadLark } from '../src/services/oncall-improvement/collector.js';
import { oncallAuthorizationDiagnostics } from '../src/services/oncall-improvement/authorization-diagnostics.js';
import { createOncallImprovementRuntime, improvementDashboardUrl } from '../src/services/oncall-improvement/runtime.js';
import { LarkApiError, LARK_CODE_USER_OUT_OF_AVAILABILITY } from '../src/im/lark/lark-errors.js';
import { ImprovementStore, type ImprovementProposal, type ImprovementResultNotice } from '../src/services/oncall-improvement/store.js';
import { projectLarkTurnInbound, recordSessionTurnInput, recordSessionTurnReplies, stageSessionTurnInbound } from '../src/services/session-turns.js';
import type { Session } from '../src/types.js';

const appId = 'cli_fixture';
const owner = 'ou_owner';
const day = Date.parse('2026-07-14T00:00:00Z');
function deferred() {
  let complete!: () => void;
  const waiting = new Promise<void>(resolve => { complete = resolve; });
  return { waiting, complete };
}

function heldOperation() {
  const gate = deferred();
  const started = deferred();
  return {
    entered: started.waiting,
    complete: gate.complete,
    wait() { started.complete(); return gate.waiting; },
  };
}

// A mismatched actor takes the ordinary admission path without claiming
// another run. Until the previous execution settles it still reports busy.
async function waitForRunToSettle(runtime: ReturnType<typeof createOncallImprovementRuntime>) {
  await vi.waitFor(async () => {
    expect((await runtime.run('probe-settled-run', 'ou_observer')).status).toBe('paused');
  }, { timeout: 15_000 });
}

function fixture(makeAnalyzer?: typeof analyzerFor, read?: ReadLark, runtimeRoot?: string, liveTraeHomes?: ReadonlyMap<string, string>, sessionList: Session[] = []) {
  const root = runtimeRoot ?? realpathSync(mkdtempSync(join(tmpdir(), 'oncall-runtime-')));
  const dataDir = runtimeRoot ? join(root, 'state', 'data') : root;
  if (runtimeRoot) mkdirSync(dataDir, { recursive: true });
  let now = day + 40 * 60_000;
  let currentOwner = owner;
  let ready = true;
  let deferredAnalysis: ReturnType<typeof heldOperation> | undefined;
  let deferredCollection: ReturnType<typeof heldOperation> | undefined;
  let deferredNotification: ReturnType<typeof heldOperation> | undefined;
  let beforeProposalNotice: ReturnType<typeof heldOperation> | undefined;
  let deferredStartReceipt: ReturnType<typeof heldOperation> | undefined;
  let beforeStartNotice: ReturnType<typeof heldOperation> | undefined;
  let beforeFailureNotice: ReturnType<typeof heldOperation> | undefined;
  let deferredPair: ReturnType<typeof heldOperation> | undefined;
  let notifications = 0;
  let analysisError: Error | undefined;
  let analysisOutput: string | undefined;
  let lastInstructions = '';
  const proposalNotices: ImprovementProposal[] = [];
  const resultNotices: ImprovementResultNotice[] = [];
  const resultAttempts: string[] = [];
  const failureWriteChecks: boolean[] = [];
  const collectionWindows: Array<{ from: number; to: number }> = [];
  const collectionHomes: Array<ReadonlyMap<string, string> | undefined> = [];
  let resultSendError: Error | undefined;
  let proposalSendError: Error | undefined;
  let loseResultReceipt = false;
  const startNotices: string[] = [];
  const startAttempts: string[] = [];
  const startWriteChecks: boolean[] = [];
  let pairingNonce = '';
  const refreshed: ImprovementProposal[] = [];
  const pairOwners: string[] = [];
  const config = {
    enabled: true, time: '01:00', timezone: 'UTC', analyzer: { kind: 'isolated-cli' as const }, teamRole: true, skillPaths: [],
  };
  const bot = { larkAppId: appId, defaultOncall: { enabled: true, workingDir: dataDir, since: now }, oncallSelfImprovement: config } as BotConfig;
  const create = () => createOncallImprovementRuntime(appId, dataDir, {
    bot: () => bot, owner: () => currentOwner, groups: () => ['oc_fixture'], sessions: () => sessionList, now: () => now,
    ...(liveTraeHomes ? { traeHomes: () => liveTraeHomes } : {}),
    diagnostics: (bot, draft, source, options) => oncallAuthorizationDiagnostics(bot, draft, source, {
      ...options, readConsole: async () => undefined,
    }),
    credential: async () => ready
      ? { readiness: { state: 'ready', source: 'local', checkedAt: now }, read: read ?? (async () => ({ code: 0 })) }
      : { readiness: { state: 'user_authorization_required', source: 'local', checkedAt: now, missingScopes: ['im:message:readonly'] } },
    collect: read ? collectImprovementEvidence : async ({ from, to, traeHomes }) => {
      collectionWindows.push({ from, to });
      collectionHomes.push(traeHomes);
      await deferredCollection?.wait();
      return { coverage: { chatsRead: 1, chatsSkipped: [], sessionsRead: 0, sessionsSkipped: 0, truncated: false },
        evidence: [{ id: 'observed', source: 'oncall', text: 'Please repeat the reproduction step.', at: to }] };
    },
    analyzer: makeAnalyzer ?? (() => ({ analyze: async (system: string) => {
      lastInstructions = system;
      await deferredAnalysis?.wait();
      if (analysisError) throw analysisError;
      if (analysisOutput !== undefined) return analysisOutput;
      return JSON.stringify({ edits: [{ targetId: 'team-role', evidenceIds: ['observed'], rationale: 'Avoid repeat questions.',
        content: 'Record the reproduction steps.' }] });
    } })),
    notify: async (proposal, current) => {
      const before = beforeProposalNotice;
      beforeProposalNotice = undefined;
      await before?.wait();
      if (!current()) throw new Error('stale');
      proposalNotices.push(proposal);
      if (proposalSendError) throw proposalSendError;
      const id = 'om_fixture_' + ++notifications;
      await deferredNotification?.wait();
      return id;
    },
    pair: async (recipient, nonce) => {
      pairOwners.push(recipient);
      pairingNonce = nonce;
      await deferredPair?.wait();
      return 'om_fixture_pair';
    },
    refreshCard: async (proposal, current) => {
      if (current()) refreshed.push(proposal);
    },
    notifyResult: async (notice, beforeWrite) => {
      const before = beforeFailureNotice;
      beforeFailureNotice = undefined;
      await before?.wait();
      try { beforeWrite(); }
      catch (error) { failureWriteChecks.push(false); throw error; }
      failureWriteChecks.push(true);
      const uuid = notice.legacyUuid ?? notice.runId;
      resultAttempts.push(uuid);
      if (resultSendError) throw resultSendError;
      if (!resultNotices.some(item => item.runId === notice.runId)) resultNotices.push(notice);
      if (loseResultReceipt) throw new Error('ECONNRESET');
      return `om_${uuid}`;
    },
    notifyStarted: async (recipient, runId, current, signal) => {
      if (beforeStartNotice) await beforeStartNotice.wait();
      const allowed = current();
      startWriteChecks.push(allowed);
      if (!allowed) throw new Error('stale');
      const recipientRun = `${recipient}:${runId}`;
      startAttempts.push(runId);
      if (!startNotices.includes(recipientRun)) startNotices.push(recipientRun);
      const receipt = deferredStartReceipt;
      await receipt?.wait();
      if (deferredStartReceipt === receipt) deferredStartReceipt = undefined;
      signal.throwIfAborted();
    },
  });
  const runtime = create();
  const store = new ImprovementStore(dataDir, appId, () => now);
  return { dataDir, runtime, store, create, bot, config, refreshed, pairOwners, proposalNotices, resultNotices, resultAttempts, startNotices, collectionWindows, collectionHomes,
    failureWriteChecks, startWriteChecks, startAttempts,
    failAnalysis: (error: Error | undefined) => { analysisError = error; },
    failResultNotice: (error: Error | undefined) => { resultSendError = error; },
    failProposalNotice: (error: Error | undefined) => { proposalSendError = error; },
    loseResultReceipt: (value: boolean) => { loseResultReceipt = value; },
    advanceTime: (ms: number) => { now += ms; },
    blockBeforeProposalNotice: () => beforeProposalNotice = heldOperation(),
    blockStartReceipt: () => deferredStartReceipt = heldOperation(),
    blockBeforeFailureNotice: () => beforeFailureNotice = heldOperation(),
    blockBeforeStartNotice: () => beforeStartNotice = heldOperation(),
    answerWith: (output: string | undefined) => { analysisOutput = output; },
    lastInstructions: () => lastInstructions,
    setTime: (value: number) => { now = value; }, setOwner: (value: string) => { currentOwner = value; },
    pairingNonce: () => pairingNonce, setReady: (value: boolean) => { ready = value; }, blockAnalyzer: () => deferredAnalysis = heldOperation(),
    blockCollection: () => deferredCollection = heldOperation(),
    blockNotification: () => deferredNotification = heldOperation(), blockPair: () => deferredPair = heldOperation(),
    dispose() {
      runtime.stop();
      deferredAnalysis?.complete();
      deferredCollection?.complete();
      deferredNotification?.complete();
      beforeProposalNotice?.complete();
      deferredStartReceipt?.complete();
      beforeFailureNotice?.complete();
      beforeStartNotice?.complete();
      deferredPair?.complete();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

it.each(['scheduled', 'manual'] as const)('records and sends the %s permission failure once', async mode => {
  const f = fixture();
  let resumed: ReturnType<typeof f.create> | undefined;
  try {
    f.setReady(false);
    expect((await f.runtime.check()).state).toBe('user_authorization_required');
    expect(f.store.read().run).toBeUndefined();
    if (mode === 'scheduled') await scheduledRun(f, 0);
    else await claimRun(f.runtime, 'permission-denied');
    await vi.waitFor(() => expect(f.resultNotices).toEqual([expect.objectContaining({
      runId: f.store.read().run!.id, owner, error: 'user_authorization_required',
    })]));
    await waitForRunToSettle(f.runtime);
    f.runtime.stop();
    f.setReady(true);
    resumed = f.create();
    await resumed.tick();
    if (mode === 'manual') expect((await resumed.run('permission-denied', owner)).status).toBe('duplicate');
    expect(f.store.read().run?.state).toBe('failed');
    expect(f.resultNotices).toHaveLength(1);
  } finally { resumed?.stop(); f.dispose(); }
});

it('fences a manual scan on disable/re-enable and protects a replayed manual key', async () => {
  const f = fixture();
  try {
    const gate = f.blockAnalyzer();
    const first = await f.runtime.run('fixture-manual-key');
    expect(first.status).toBe('claimed');
    await gate.entered;
    expect(await f.runtime.run('fixture-manual-key')).toEqual({ status: 'duplicate', id: first.id });
    expect((await f.runtime.run('another-manual-key')).status).toBe('busy');
    f.config.enabled = false;
    f.runtime.configChanged();
    f.config.enabled = true;
    f.runtime.configChanged();
    gate.complete();
    await waitForRunToSettle(f.runtime);
    expect(f.store.read().run?.state).toBe('superseded');
    expect(f.store.read().proposals).toHaveLength(0);
  } finally { f.dispose(); }
});

it('discards an analyzed result when the owner changes without a reconciliation event', async () => {
  const f = fixture();
  try {
    const gate = f.blockAnalyzer();
    expect((await f.runtime.run('fixture-manual-key', owner)).status).toBe('claimed');
    await gate.entered;
    f.setOwner('ou_new');
    gate.complete();
    await waitForRunToSettle(f.runtime);
    expect(f.store.read().run?.state).toBe('superseded');
    expect(f.store.read().proposals).toHaveLength(0);
  } finally { f.dispose(); }
});

it('discards analysis that returns after its deadline while the owner and claim remain valid', async () => {
  const f = fixture();
  const deadline = new AbortController();
  const mocked = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(deadline.signal);
  try {
    const gate = f.blockAnalyzer();
    expect((await f.runtime.run('fixture-manual-key', owner)).status).toBe('claimed');
    await gate.entered;
    deadline.abort(new DOMException('Analysis deadline elapsed', 'TimeoutError'));
    gate.complete();
    await waitForRunToSettle(f.runtime);
    expect(f.store.read().run?.state).toBe('failed');
    expect(f.store.read().proposals).toHaveLength(0);
  } finally { mocked.mockRestore(); f.dispose(); }
});

it.each(['feature', 'Oncall mode'])('uses the next future occurrence after re-enabling %s', async pausedBy => {
  const f = fixture();
  try {
    await f.runtime.check();
    const state = pausedBy === 'feature' ? f.config : f.bot.defaultOncall!;
    state.enabled = false;
    f.runtime.configChanged();
    f.setTime(day + 26 * 60 * 60_000);
    state.enabled = true;
    f.runtime.configChanged();
    await f.runtime.tick();
    await waitForRunToSettle(f.runtime);
    expect(f.store.read().run).toBeUndefined();
    expect(f.store.read().proposals).toHaveLength(0);

    f.setTime(day + 49 * 60 * 60_000);
    await vi.waitFor(async () => {
      await f.runtime.tick();
      expect(f.store.read().run?.state).toBe('done');
    });
    expect(f.store.read().run?.date).toBe('2026-07-16');
  } finally { f.dispose(); }
});

it.each(['approve', 'reject'] as const)('refreshes the DM after a Dashboard %s during in-flight delivery', async decision => {
  const f = fixture();
  try {
    const gate = f.blockNotification();
    expect((await f.runtime.run('fixture-manual-key', owner)).status).toBe('claimed');
    await gate.entered;
    const p = f.store.read().proposals[0]!;
    expect(p.notification).toMatchObject({ state: 'sending' });
    expect(p.notification.messageId).toBeUndefined();
    expect(f.runtime.decide({ id: p.id, version: p.version, owner, decision })).toBe(decision === 'approve' ? 'approved' : 'rejected');
    f.runtime.processApplies();
    await f.runtime.refreshCard(p.id);
    expect(f.refreshed).toHaveLength(0);

    gate.complete();
    await vi.waitFor(() => expect(f.refreshed).toHaveLength(1));
    expect(f.refreshed[0]).toMatchObject({
      id: p.id, state: decision === 'approve' ? 'applied' : 'rejected',
      notification: { state: 'sent', messageId: 'om_fixture_1' },
    });
  } finally { f.dispose(); }
});

it('releases a browser pairing as soon as delivery to a former owner settles', async () => {
  const f = fixture();
  try {
    const gate = f.blockPair();
    const previous = f.runtime.requestDashboardPair('old-tab');
    await gate.entered;
    const oldNonce = f.pairingNonce();
    f.setOwner('ou_new');
    gate.complete();
    expect(await previous).toBeUndefined();
    expect(await f.runtime.requestDashboardPair('new-tab')).toEqual(expect.any(String));
    expect(f.pairOwners).toEqual([owner, 'ou_new']);
    expect(f.runtime.confirmDashboardPair(owner, 'om_fixture_pair', oldNonce)).toBe(false);
    expect(f.runtime.confirmDashboardPair('ou_new', 'om_fixture_pair', f.pairingNonce())).toBe(true);
    expect(f.runtime.dashboardPaired('new-tab', 'ou_new')).toBe(true);
  } finally { f.dispose(); }
});

it('confirms card and Dashboard decisions against the same durable proposal exactly once', async () => {
  const f = fixture();
  try {
    expect((await f.runtime.run('fixture-manual-key', owner)).status).toBe('claimed');
    await vi.waitFor(() => expect(f.store.read().proposals[0]?.notification.state).toBe('sent'));
    const p = f.store.read().proposals[0]!;
    const input = { id: p.id, version: p.version, owner, decision: 'approve' as const };
    expect(f.runtime.decide({ ...input, owner: 'ou_other' })).toBe('invalid_proposal');
    expect(f.runtime.decide({ ...input, card: { nonce: p.nonce, messageId: 'om_wrong' } })).toBe('invalid_proposal');
    expect(f.runtime.decide({ ...input, card: { nonce: p.nonce, messageId: p.notification.messageId! } })).toBe('approved');
    expect(f.runtime.decide({ ...input, decision: 'reject' })).toBe('approved');
    f.runtime.processApplies();
    f.runtime.processApplies();
    expect(f.store.read().proposals[0]?.state).toBe('applied');
    expect(readTeamRoleStrict(appId, f.dataDir).role).toBe('Record the reproduction steps.');
    f.config.enabled = false;
    f.runtime.configChanged();
    expect(f.runtime.rollback(p.id, owner, p.version)).toBe(true);
    expect(readTeamRoleStrict(appId, f.dataDir).role).toBe('');
  } finally { f.dispose(); }
});

it('rejects old proposals and stale browser pairing after an owner change', async () => {
  const f = fixture();
  try {
    await f.runtime.run('fixture-manual-key', owner);
    await vi.waitFor(() => expect(f.store.read().proposals[0]?.notification.state).toBe('sent'));
    const p = f.store.read().proposals[0]!;
    expect(await f.runtime.requestDashboardPair('browser-fixture')).toEqual(expect.any(String));
    expect(f.runtime.confirmDashboardPair(owner, 'om_wrong', f.pairingNonce())).toBe(false);
    expect(f.runtime.confirmDashboardPair(owner, 'om_fixture_pair', f.pairingNonce())).toBe(true);
    expect(f.runtime.dashboardPaired('browser-fixture', owner)).toBe(true);
    expect(f.runtime.dashboardPaired('different-tab', owner)).toBe(false);
    f.setOwner('ou_new');
    expect(f.runtime.confirmDashboardPair(owner, 'om_fixture_pair', p.nonce)).toBe(false);
    expect(f.runtime.dashboardPaired('browser-fixture', owner)).toBe(false);
    expect(f.runtime.decide({ id: p.id, version: p.version, owner: 'ou_new', decision: 'approve' })).toBe('invalid_proposal');
    expect(f.store.read().proposals[0]?.state).toBe('superseded');
  } finally { f.dispose(); }
});

it('resumes the same claimed occurrence after shutdown and preserves the daily key', async () => {
  const f = fixture();
  try {
    const gate = f.blockAnalyzer();
    await f.runtime.check();
    f.setTime(day + 60 * 60_000);
    await f.runtime.tick();
    await vi.waitFor(() => expect(f.store.read().run?.state).toBe('running'));
    const original = f.store.read().run!;
    f.runtime.stop();
    gate.complete();
    const restored = f.create();
    try {
      await new Promise(resolve => setTimeout(resolve, 100));
      await restored.tick();
      await vi.waitFor(() => expect(f.store.read().run?.state).toBe('done'));
      expect(f.store.read().run?.id).toBe(original.id);
      expect(f.store.read().daily[original.date]).toBe(original.id);
      expect(f.store.read().proposals).toHaveLength(1);
    } finally { restored.stop(); }
  } finally { f.dispose(); }
});

it('does not suppress an unclaimed local date after a forward clock jump', () => {
  const f = fixture();
  try {
    const state = f.runtime.configChanged().state;
    const future = f.store.claim('next', '2026-07-15', state.configEpoch, day + 86400000, false);
    f.store.transaction(row => {
      if (row.run) row.run.state = 'done';
      return { value: undefined };
    });
    expect(future.status).toBe('claimed');
    expect(f.store.claim('today', '2026-07-14', state.configEpoch, day, false).status).toBe('claimed');
    f.store.transaction(row => {
      if (row.run) row.run.state = 'done';
      return { value: undefined };
    });
    expect(f.store.claim('next', '2026-07-15', state.configEpoch, day + 86400000, false)).toEqual({
      status: 'duplicate', id: future.id,
    });
  } finally { f.dispose(); }
});

it('checks an unsaved draft without enabling a schedule or changing stored authority', async () => {
  const f = fixture();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = vi.fn(async () => Response.json({ code: 99991672 })) as typeof fetch;
  try {
    f.bot.oncallSelfImprovement = undefined;
    f.bot.defaultOncall!.enabled = false;
    const before = f.store.read();
    const result = await f.runtime.checkDraft(f.config);
    expect(result.readiness.state).toBe('ready');
    expect(result.diagnostics.appPermissions.status).toBe('unknown');
    expect(f.bot.oncallSelfImprovement).toBeUndefined();
    expect(f.store.read()).toEqual(before);
  } finally {
    globalThis.fetch = originalFetch;
    f.dispose();
  }
});

it('does not start OAuth when the application lacks a required user scope', async () => {
  const f = fixture();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = vi.fn()
    .mockResolvedValueOnce(Response.json({ code: 0, tenant_access_token: 'token' }))
    .mockResolvedValueOnce(Response.json({ code: 0, data: { scopes: [
      { scope_name: 'im:message:readonly', scope_type: 'user', grant_status: 1 },
      { scope_name: 'offline_access', scope_type: 'user', grant_status: 1 },
    ] } }));
  try {
    f.setReady(false);
    const result = await f.runtime.authorizeDraft(f.config);
    expect(result.readiness.state).toBe('user_authorization_required');
    expect(result.diagnostics.appPermissions.status).toBe('missing');
    expect(result).not.toHaveProperty('authUrl');
  } finally {
    globalThis.fetch = originalFetch;
    f.dispose();
  }
});

// The settle probe briefly holds the run slot; retry until the run is claimed.
async function claimRun(runtime: ReturnType<typeof createOncallImprovementRuntime>, key: string) {
  await vi.waitFor(async () => expect((await runtime.run(key, owner)).status).toBe('claimed'));
}

async function scheduledRun(f: ReturnType<typeof fixture>, days: number, runtime = f.runtime) {
  const now = day + days * 24 * 60 * 60_000 + 65 * 60_000;
  await runtime.check();
  f.setTime(now);
  await vi.waitFor(async () => {
    await runtime.tick();
    expect(f.store.read().run).toMatchObject({ date: new Date(now).toISOString().slice(0, 10) });
  });
  await waitForRunToSettle(runtime);
}

it.each(['scheduled', 'manual'] as const)('sends coverage when a %s review has no suggestions', async mode => {
  const f = fixture();
  try {
    f.answerWith('{"edits":[]}');
    if (mode === 'scheduled') await scheduledRun(f, 0);
    else await claimRun(f.runtime, 'no-suggestions');
    await vi.waitFor(() => expect(f.store.read().run?.state).toBe('done'));
    const run = f.store.read().run!;
    await vi.waitFor(() => expect(f.resultNotices).toEqual([expect.objectContaining({
      runId: run.id, owner, coverage: run.coverage,
    })]));
    expect(f.store.read().proposals).toHaveLength(0);
    expect(f.resultAttempts).toEqual([run.id]);
  } finally { f.dispose(); }
});

it.each([
  ['manual', 'analyzer_timeout'],
  ['scheduled', 'model_request_failed'],
  ['scheduled', 'sensitive_target_content'],
] as const)('sends %s failure %s as a terminal card', async (mode, error) => {
  const f = fixture();
  try {
    f.bot.oncallSelfImprovement = { ...f.config,
      analyzer: { kind: 'openai-compatible', endpoint: 'https://model.example.test/v1/chat/completions', model: 'fixture' } };
    f.failAnalysis(new Error(error));
    if (mode === 'scheduled') await scheduledRun(f, 0);
    else await claimRun(f.runtime, 'generic-failure');
    await vi.waitFor(() => expect(f.resultNotices).toEqual([expect.objectContaining({
      runId: f.store.read().run!.id, owner, error,
    })]));
  } finally { f.dispose(); }
});

it.each(['scheduled', 'manual'] as const)('notifies once for each %s run with the same cause', async mode => {
  const f = fixture();
  try {
    f.failAnalysis(new Error('isolated_cli_unsupported'));
    const ids: string[] = [];
    for (const index of [0, 1]) {
      if (mode === 'scheduled') await scheduledRun(f, index);
      else await claimRun(f.runtime, `manual-${index}`);
      await vi.waitFor(() => expect(f.resultNotices).toHaveLength(index + 1));
      await waitForRunToSettle(f.runtime);
      const id = f.store.read().run!.id;
      await vi.waitFor(() => expect(f.store.read().resultNotices).toEqual([]));
      if (mode === 'manual') expect(await f.runtime.run(`manual-${index}`, owner)).toEqual({ status: 'duplicate', id });
      ids.push(id);
    }
    await f.runtime.tick();
    expect(f.resultAttempts).toEqual(ids);
    expect(f.resultNotices.map(notice => notice.runId)).toEqual(ids);
  } finally { f.dispose(); }
});

it('keeps the terminal card after a lost delivery receipt and replays the same ID after restart', async () => {
  const f = fixture();
  let resumed: ReturnType<typeof f.create> | undefined;
  try {
    f.loseResultReceipt(true);
    f.answerWith('{"edits":[]}');
    await claimRun(f.runtime, 'lost-result-receipt');
    await vi.waitFor(() => expect(f.resultNotices).toHaveLength(1));
    const id = f.store.read().run!.id;
    expect(f.store.read().resultNotices).toEqual([expect.objectContaining({ runId: id, attemptedAt: expect.any(Number) })]);
    f.runtime.stop();
    f.loseResultReceipt(false);
    f.advanceTime(30_000);
    resumed = f.create();
    await vi.waitFor(async () => {
      await resumed!.tick();
      expect(f.store.read().resultNotices).toEqual([]);
    });
    await resumed.tick();
    expect(f.resultAttempts).toEqual([id, id]);
    expect(f.resultNotices).toHaveLength(1);
  } finally { resumed?.stop(); f.dispose(); }
});

it('keeps an ambiguous receipt without sending a duplicate after the remote UUID window', async () => {
  const f = fixture();
  let resumed: ReturnType<typeof f.create> | undefined;
  try {
    // The jump below crosses 01:00; keep that day's scheduled review from sending a second, unrelated result.
    f.config.time = '23:00';
    f.loseResultReceipt(true);
    f.answerWith('{"edits":[]}');
    await claimRun(f.runtime, 'expired-uuid');
    await vi.waitFor(() => expect(f.resultNotices).toHaveLength(1));
    await waitForRunToSettle(f.runtime);
    f.runtime.stop();
    f.loseResultReceipt(false);
    f.advanceTime(61 * 60_000);
    resumed = f.create();
    await resumed.tick();
    // tick() does not wait for delivery: give a wrong resend time to show up.
    await new Promise<void>(resolve => setTimeout(resolve, 200));
    expect(f.resultAttempts).toHaveLength(1);
    expect(f.store.read().resultNotices).toHaveLength(1);
    expect(resumed.status(owner).resultDelivery).toEqual({ blocked: 0, retired: 0, unconfirmed: 1 });
  } finally { resumed?.stop(); f.dispose(); }
});

it('keeps a definitely unsent result across a later run and an outage longer than the UUID window', async () => {
  const f = fixture();
  let resumed: ReturnType<typeof f.create> | undefined;
  try {
    f.failResultNotice(new Error('ENOTFOUND'));
    f.failAnalysis(new Error('model_request_failed'));
    await scheduledRun(f, 0);
    await vi.waitFor(() => expect(f.resultAttempts).toHaveLength(1));
    const id = f.store.read().run!.id;
    expect(f.store.read().resultNotices?.[0]?.attemptedAt).toBeUndefined();
    f.runtime.stop();

    f.failResultNotice(undefined);
    f.answerWith('{"edits":[]}');
    f.failAnalysis(undefined);
    resumed = f.create();
    await scheduledRun(f, 1, resumed);
    await vi.waitFor(async () => {
      await resumed!.tick();
      expect(f.resultNotices.map(notice => notice.runId)).toEqual([id, f.store.read().run!.id]);
    });
    expect(f.resultAttempts).toEqual([id, id, f.store.read().run!.id]);
  } finally { resumed?.stop(); f.dispose(); }
});

it('persists backoff for a transient rate limit across runtime restart', async () => {
  const f = fixture();
  let resumed: ReturnType<typeof f.create> | undefined;
  try {
    f.failResultNotice(new LarkApiError('send user message', 99991400));
    f.answerWith('{"edits":[]}');
    await claimRun(f.runtime, 'backoff');
    await vi.waitFor(() => expect(f.store.read().resultNotices?.[0]?.retryCount).toBe(1));
    expect(f.runtime.status(owner).resultDelivery).toEqual({ blocked: 0, retired: 0, unconfirmed: 0 });
    f.runtime.stop();
    resumed = f.create();
    for (const [index, delay] of [30_000, 60_000].entries()) {
      f.advanceTime(delay - 1);
      await resumed.tick();
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(f.resultAttempts).toHaveLength(index + 1);
      f.advanceTime(1);
      await vi.waitFor(async () => {
        await resumed!.tick();
        expect(f.store.read().resultNotices?.[0]?.retryCount).toBe(index + 2);
      });
    }
    expect(new Set(f.resultAttempts).size).toBe(1);
  } finally { resumed?.stop(); f.dispose(); }
});

it('parks all cards after a recipient rejection and only the owner can retry them', async () => {
  const f = fixture();
  let resumed: ReturnType<typeof f.create> | undefined;
  try {
    f.config.time = '23:00';
    f.failResultNotice(new LarkApiError('send user message', LARK_CODE_USER_OUT_OF_AVAILABILITY));
    f.answerWith('{"edits":[]}');
    await claimRun(f.runtime, 'blocked-recipient');
    await vi.waitFor(() => expect(f.runtime.status(owner).resultDelivery).toEqual({ blocked: 0, retired: 1, unconfirmed: 0 }));
    const first = f.store.read().run!.id;
    expect(f.store.read().resultNotices?.[0]?.attemptedAt).toBeUndefined();
    f.runtime.stop();

    f.advanceTime(61 * 60_000);
    resumed = f.create();
    await claimRun(resumed, 'new-run-while-parked');
    await vi.waitFor(() => expect(resumed!.status(owner).resultDelivery).toEqual({ blocked: 0, retired: 1, unconfirmed: 0 }));
    await waitForRunToSettle(resumed);
    const second = f.store.read().run!.id;
    expect(f.store.read().resultNotices?.map(notice => notice.runId)).toEqual([second]);
    await resumed.tick();
    expect(f.resultAttempts).toEqual([first]);
    expect(f.startAttempts).toEqual([first]);
    expect(() => resumed!.retryResultDelivery('ou_other')).toThrow('owner_required');

    f.failResultNotice(undefined);
    resumed.retryResultDelivery(owner);
    await vi.waitFor(() => expect(f.resultNotices.map(notice => notice.runId)).toEqual([second]));
    expect(f.resultAttempts).toEqual([first, second]);
    expect(resumed.status(owner).resultDelivery).toEqual({ blocked: 0, retired: 0, unconfirmed: 0 });
  } finally { resumed?.stop(); f.dispose(); }
});

it('restores only the latest pending proposal for explicit retry after parked coalescing', async () => {
  const f = fixture();
  let resumed: ReturnType<typeof f.create> | undefined;
  try {
    f.failProposalNotice(new LarkApiError('send user message', LARK_CODE_USER_OUT_OF_AVAILABILITY));
    await claimRun(f.runtime, 'parked-proposal-old');
    await vi.waitFor(() => expect(f.store.read().resultNotices?.[0]?.retiredAt).toEqual(expect.any(Number)));
    await waitForRunToSettle(f.runtime);
    const first = f.store.read().run!.id;
    expect(f.store.readProposal(first)).toMatchObject({ state: 'pending', notification: { state: 'failed' } });
    f.runtime.stop();

    resumed = f.create();
    await claimRun(resumed, 'parked-proposal-latest');
    await waitForRunToSettle(resumed);
    const second = f.store.read().run!.id;
    expect(f.store.read().resultNotices?.map(notice => notice.runId)).toEqual([second]);
    expect(f.store.readProposal(first)?.notification.state).toBe('failed');
    expect(f.store.readProposal(second)).toMatchObject({ state: 'pending', notification: { state: 'failed' } });
    resumed.stop();

    resumed = f.create();
    await resumed.tick();
    expect(f.store.read().resultNotices?.map(notice => notice.runId)).toEqual([second]);
    expect(f.store.readProposal(first)?.notification.state).toBe('failed');
    expect(f.proposalNotices.map(proposal => proposal.id)).toEqual([first]);

    const delivery = f.blockBeforeProposalNotice();
    f.failProposalNotice(undefined);
    resumed.retryResultDelivery(owner);
    await delivery.entered;
    // The explicit retry restores a sendable proposal before transport starts.
    expect(f.store.readProposal(second)?.notification.state).toBe('pending');
    expect(f.store.readProposal(first)?.notification.state).toBe('failed');
    delivery.complete();
    await vi.waitFor(() => expect(f.store.readProposal(second)?.notification.state).toBe('sent'));
    expect(f.proposalNotices.map(proposal => proposal.id)).toEqual([first, second]);
    expect(f.store.read().resultNotices).toEqual([]);
  } finally { resumed?.stop(); f.dispose(); }
});

it('sends the terminal card even when the start card was still waiting to write', async () => {
  const f = fixture();
  try {
    const delivery = f.blockBeforeStartNotice();
    f.failAnalysis(new Error('isolated_cli_unsupported'));
    await claimRun(f.runtime, 'start-not-delivered');
    await delivery.entered;
    await vi.waitFor(() => expect(f.resultNotices).toHaveLength(1));
    delivery.complete();
    await vi.waitFor(() => expect(f.startWriteChecks).toEqual([false]));
    expect(f.startNotices).toEqual([]);
  } finally { f.dispose(); }
});

it('does not send the terminal card before an in-flight start card settles', async () => {
  const f = fixture();
  try {
    const receipt = f.blockStartReceipt();
    f.failAnalysis(new Error('model_request_failed'));
    await claimRun(f.runtime, 'waiting-for-start-receipt');
    await receipt.entered;
    expect(f.store.read().run?.state).toBe('running');
    expect(f.resultNotices).toEqual([]);
    receipt.complete();
    await vi.waitFor(() => expect(f.resultNotices).toHaveLength(1));
  } finally { f.dispose(); }
});

it('skips a manual start notice when the run finishes before the card is written', async () => {
  const f = fixture();
  try {
    const delivery = f.blockBeforeStartNotice();
    await claimRun(f.runtime, 'slow-start-notice');
    await delivery.entered;
    await waitForRunToSettle(f.runtime);
    expect(f.store.read().run?.state).toBe('done');
    delivery.complete();
    await vi.waitFor(() => expect(f.startWriteChecks).toEqual([false]));
    expect(f.startNotices).toEqual([]);
    expect(f.resultNotices).toEqual([]);
    await vi.waitFor(() => expect(f.store.read().proposals[0]?.notification.state).toBe('sent'));
  } finally { f.dispose(); }
});

it('reports proposal presence as unknown for a legacy run without an ID', async () => {
  const f = fixture();
  try {
    await claimRun(f.runtime, 'legacy-status');
    await waitForRunToSettle(f.runtime);
    f.store.transaction(state => {
      Reflect.deleteProperty(state.run!, 'id');
      return { value: undefined };
    });
    const status = f.runtime.status(owner);
    expect(status.run?.state).toBe('done');
    expect(status.proposals).toHaveLength(1);
    expect(status).not.toHaveProperty('runHasProposal');
  } finally { f.dispose(); }
});

it('does not overwrite a queued result when a later run finishes during delivery', async () => {
  const f = fixture();
  try {
    const delivery = f.blockBeforeFailureNotice();
    f.failAnalysis(new Error('isolated_cli_unsupported'));
    await claimRun(f.runtime, 'slow-failure-notice');
    await delivery.entered;
    const first = f.store.read().run!.id;
    f.failAnalysis(undefined);
    f.answerWith('{"edits":[]}');
    await claimRun(f.runtime, 'new-run');
    await waitForRunToSettle(f.runtime);
    const second = f.store.read().run!.id;
    expect(f.store.read().resultNotices?.map(notice => notice.runId)).toEqual([first, second]);
    delivery.complete();
    await vi.waitFor(async () => {
      await f.runtime.tick();
      expect(f.resultNotices.map(notice => notice.runId)).toEqual([first, second]);
    });
  } finally { f.dispose(); }
});

it('still delivers the result after the same owner supersedes an unsent proposal', async () => {
  const f = fixture();
  const delivery = f.blockBeforeProposalNotice();
  try {
    await claimRun(f.runtime, 'proposal-before-disable');
    await delivery.entered;
    const id = f.store.read().run!.id;
    f.config.enabled = false;
    f.runtime.configChanged();
    delivery.complete();
    await vi.waitFor(() => expect(f.store.read().resultNotices?.[0]?.retryCount).toBe(1));
    f.advanceTime(30_000);
    await vi.waitFor(async () => {
      await f.runtime.tick();
      expect(f.store.read().proposals[0]?.notification.state).toBe('sent');
    });
    expect(f.proposalNotices).toEqual([expect.objectContaining({ id, owner, state: 'superseded' })]);
  } finally { delivery.complete(); f.dispose(); }
});

it('fences a delayed send on owner change and leaves it queued for the original owner', async () => {
  const f = fixture();
  try {
    const delivery = f.blockBeforeFailureNotice();
    f.failAnalysis(new Error('isolated_cli_unsupported'));
    await claimRun(f.runtime, 'old-owner');
    await delivery.entered;
    f.setOwner('ou_new');
    f.runtime.configChanged();
    delivery.complete();
    await vi.waitFor(() => expect(f.failureWriteChecks).toEqual([false]));
    await f.runtime.tick();
    expect(f.resultNotices).toEqual([]);
    expect(f.runtime.status('ou_new').run).toBeNull();
    f.setOwner(owner);
    f.advanceTime(30_000);
    await vi.waitFor(async () => {
      await f.runtime.tick();
      expect(f.resultNotices).toEqual([expect.objectContaining({ owner, error: 'isolated_cli_unsupported' })]);
    });
  } finally { f.dispose(); }
});

it('reuses a pending legacy manual failure UUID and does not replay it after acknowledgment', async () => {
  const f = fixture();
  try {
    await f.runtime.check();
    f.store.transaction(state => {
      state.run = { id: 'legacy-id', key: 'legacy-key', date: '2026-07-14', epoch: state.configEpoch,
        state: 'failed', startedAt: day, startedNoticeSent: true, error: 'model_request_failed',
        manualFailureNotice: { attemptedAt: day + 35 * 60_000 } };
      return { value: undefined };
    });
    await vi.waitFor(async () => {
      await f.runtime.tick();
      expect(f.store.read().resultNotices).toEqual([]);
    });
    await f.runtime.tick();
    expect(f.resultAttempts).toEqual(['failed-legacy-id']);
  } finally { f.dispose(); }
});

it.each(['legacy-scheduled', 'older-same-cause'])(
  'shows an old scheduled send without a trustworthy receipt time as unconfirmed (%s)', async receiptId => {
  const f = fixture();
  try {
    await f.runtime.check();
    f.store.transaction(state => {
      state.run = { id: 'legacy-scheduled', key: '2026-07-14', date: '2026-07-14', epoch: state.configEpoch,
        state: 'failed', startedAt: day, error: 'isolated_cli_unsupported' };
      state.daily['2026-07-14'] = state.run.id;
      state.failureNotice = { runId: receiptId, error: state.run.error!, epoch: state.configEpoch };
      return { value: undefined };
    });
    f.advanceTime(receiptId === 'legacy-scheduled' ? 61 * 60_000 : 60_000);
    await f.runtime.tick();
    expect(f.runtime.status(owner).resultDelivery).toEqual({ blocked: 0, retired: 0, unconfirmed: 1 });
    expect(f.store.read().resultNotices?.map(notice => notice.legacyUuid)).toEqual([`failure-${receiptId}`]);
    expect(f.resultAttempts).toEqual([]);
  } finally { f.dispose(); }
});

it('loads a legacy analyzer from bots.json and records its run as unsupported without collecting evidence', async () => {
  const f = fixture(analyzerFor);
  try {
    const [saved] = parseBotConfigsFromText(JSON.stringify([{
      larkAppId: appId, larkAppSecret: 'fixture-secret', cliId: 'grok', allowedUsers: [owner],
      oncallSelfImprovement: { ...f.config, analyzer: { kind: 'bot-cli', fromBot: 'cli_legacy' } },
    }]));
    f.bot.cliId = saved.cliId;
    f.bot.oncallSelfImprovement = saved.oncallSelfImprovement;
    await claimRun(f.runtime, 'legacy-analyzer');
    await waitForRunToSettle(f.runtime);
    expect(f.runtime.status(owner)).toMatchObject({
      config: { analyzer: { kind: 'unsupported' } },
      run: { state: 'failed', error: 'analyzer_unsupported' },
    });
    expect(f.collectionWindows).toEqual([]);
  } finally { f.dispose(); }
});

it.skipIf(process.platform !== 'linux' || !systemBwrapPath())(
  'reports eligibility for registered CLI wrappers in the Dashboard view', () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'oncall-cli-eligibility-')));
    const f = fixture(undefined, undefined, root);
    try {
      const wrapper = join(root, 'wrapper');
      writeFileSync(wrapper, '#!/bin/sh\nexit 1\n', { mode: 0o700 });
      const profile = join(root, 'profile');
      mkdirSync(profile);
      writeFileSync(join(profile, 'settings.json'), JSON.stringify({
        env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:8317', ANTHROPIC_AUTH_TOKEN: 'fixture' },
        hooks: { SessionStart: [{ command: 'fixture' }] },
      }));
      vi.stubEnv('BOTMUX_SANDBOX', undefined);
      vi.stubEnv('BOTMUX_GLOBAL_CONFIG_FILE', join(root, 'global.json'));
      Object.assign(f.bot, { cliPathOverride: wrapper, envPolicy: { mode: 'strict' } });
      for (const id of ['codex', 'claude-code', 'traex', 'qodercli', 'atomcode', 'pi'] as const) {
        f.bot.cliId = id;
        f.bot.cliConfigDir = id === 'claude-code' ? profile : undefined;
        expect(f.runtime.status(owner)).toMatchObject({ botCliEligible: true, botCliUnavailableReason: undefined });
      }
      f.bot.cliId = 'cursor';
      expect(f.runtime.status(owner)).toMatchObject({
        botCliEligible: false, botCliUnavailableReason: 'isolated_cli_adapter',
      });
    } finally {
      vi.unstubAllEnvs();
      f.dispose();
    }
  });

it.skipIf(process.platform !== 'linux')('rechecks the running Bot CLI before handing collected evidence to it', async () => {
  vi.stubEnv('BOTMUX_SANDBOX', undefined);
  const analyze = vi.fn(async () => '{"edits":[]}');
  const f = fixture((config, bot, dataDir) => {
    analyzerFor(config, bot, dataDir);
    return { analyze };
  });
  try {
    f.bot.cliId = 'codex';
    f.bot.codexAuthSync = 'isolated';
    f.bot.envPolicy = { mode: 'strict' };
    f.bot.oncallSelfImprovement = { ...f.config, analyzer: { kind: 'bot-cli', scope: 'current-bot' } };
    const collection = f.blockCollection();
    await claimRun(f.runtime, 'cli-changed-during-collection');
    await vi.waitFor(() => expect(f.collectionWindows).toHaveLength(1));
    f.bot.wrapperCli = '/fixture/wrapper';
    collection.complete();
    await waitForRunToSettle(f.runtime);
    expect(f.runtime.status(owner)).toMatchObject({
      botCliEligible: false, botCliUnavailableReason: 'isolated_cli_native_required',
      run: { state: 'failed', error: 'isolated_cli_native_required' },
    });
    expect(analyze).not.toHaveBeenCalled();
  } finally {
    f.dispose();
    vi.unstubAllEnvs();
  }
});

it('forwards one live TraeX home snapshot into an evidence collection run', async () => {
  const homes = new Map([['session-live', '/launch/home-a']]);
  const f = fixture(undefined, undefined, undefined, homes);
  try {
    await claimRun(f.runtime, 'live-traex-home-snapshot');
    await waitForRunToSettle(f.runtime);
    expect(f.collectionHomes).toEqual([homes]);
  } finally { f.dispose(); }
});

it.each([
  { replyCount: 10, truncated: false },
  { replyCount: 11, truncated: true },
])('wires the extra persisted reply into overflow coverage (count=$replyCount)', async ({ replyCount, truncated }) => {
  const sessionId = `session-reply-overflow-${replyCount}`;
  const turnId = `turn-reply-overflow-${replyCount}`;
  const evidenceCounts: number[] = [];
  const analyze = vi.fn(async (_system: string, payload: string) => {
    evidenceCounts.push(JSON.parse(payload).evidence.length);
    return '{"edits":[]}';
  });
  const read: ReadLark = async () => ({ code: 0, data: { items: [], has_more: false } });
  const sessions = [{
    sessionId, larkAppId: appId, chatType: 'p2p', ownerOpenId: owner,
    cliId: 'claude-code', workingDir: '/tmp/project', createdAt: new Date(day).toISOString(),
  }] as Session[];
  const f = fixture(() => ({ analyze }), read, undefined, undefined, sessions);
  try {
    stageSessionTurnInbound(f.dataDir, sessionId, turnId, projectLarkTurnInbound({
      messageId: turnId, rootId: turnId, parentId: 'fixture-parent', senderId: owner,
      senderType: 'user', createTime: String(day), msgType: 'text', content: 'investigate', mentions: [],
    }, [], turnId, 'Owner'));
    recordSessionTurnInput({ dataDir: f.dataDir, sessionId, turnId, input: 'investigate', cliId: 'claude-code', at: day + 4 * 60_000 });
    recordSessionTurnReplies(f.dataDir, sessionId, turnId, Array.from({ length: replyCount }, (_, index) => ({
      messageId: `om_final_${index}`, responseKind: 'final' as const,
      at: day + 5 * 60_000 + index, text: `Conclusion ${index}`,
    })));
    await claimRun(f.runtime, `reply-overflow-${replyCount}`);
    await waitForRunToSettle(f.runtime);
    expect(evidenceCounts).toEqual([replyCount - (truncated ? 1 : 0)]);
    expect(f.store.read().run).toMatchObject({ state: 'done', coverage: { sessionsRead: 1, truncated } });
  } finally { f.dispose(); }
});

it('surfaces persisted reply read failures as truncated session coverage', async () => {
  const sessionId = 'session-reply-read-failure';
  const analyze = vi.fn(async () => '{"edits":[]}');
  const read: ReadLark = async () => ({ code: 0, data: { items: [], has_more: false } });
  const sessions = [{
    sessionId, larkAppId: appId, chatType: 'p2p', ownerOpenId: owner,
    cliId: 'claude-code', workingDir: '/tmp/project', createdAt: new Date(day).toISOString(),
  }] as Session[];
  const f = fixture(() => ({ analyze }), read, undefined, undefined, sessions);
  try {
    mkdirSync(join(f.dataDir, 'session-turns'), { recursive: true });
    writeFileSync(join(f.dataDir, 'session-turns', 'turns.sqlite'), 'not a sqlite database');
    await claimRun(f.runtime, 'reply-read-failure');
    await waitForRunToSettle(f.runtime);
    expect(f.store.read().run).toMatchObject({
      state: 'done',
      coverage: { sessionsRead: 0, sessionsSkipped: 1, truncated: true },
    });
  } finally { f.dispose(); }
});

it('uses two analyzer calls and persists only evidence from bound and selected groups', async () => {
  const read: ReadLark = async (resource, params) => {
    const chatId = params.get('container_id')!;
    return { code: 0, data: { has_more: false, items: resource === 'chats'
      ? [{ chat_id: 'oc_unselected' }, { chat_id: 'oc_selected' }]
      : [{ chat_id: chatId, message_id: `om_chat_${chatId}`, create_time: String(day + 5 * 60_000),
        msg_type: 'text', body: { content: JSON.stringify({ text: `Reproduction from ${chatId}` }) } }] } };
  };
  const analyze = vi.fn(async (_system: string, payload: string) => {
    const input = JSON.parse(payload);
    if (input.chats) {
      expect(input.chats.map((chat: { chatId: string }) => chat.chatId)).toEqual(['oc_unselected', 'oc_selected']);
      return JSON.stringify({ chatIds: ['oc_selected', 'oc_outside'] });
    }
    type Observation = { id: string; source: string; text: string };
    const observations = input.evidence as Observation[];
    expect(observations.map(item => item.text)).toEqual(['Reproduction from oc_fixture', 'Reproduction from oc_selected']);
    return JSON.stringify({ edits: [{ targetId: 'team-role', rationale: 'Add the reproduction steps.',
      content: 'Record the reproduction steps.', evidenceIds: observations.map(item => item.id) }] });
  });
  const f = fixture(() => ({ analyze }), read);
  try {
    f.bot.oncallSelfImprovement = { ...f.config, expansion: { kind: 'all' } };
    await claimRun(f.runtime, 'expansion-directory');
    await waitForRunToSettle(f.runtime);
    const state = f.store.read();
    expect(analyze).toHaveBeenCalledTimes(2);
    expect(state.run).toMatchObject({ state: 'done', coverage: { expansionDirectory: { active: 2, shown: 2, selected: 1 } } });
    expect(f.store.readProposal(state.run!.id)?.evidence.map(ref => ref.chatId)).toEqual(['oc_fixture', 'oc_selected']);
  } finally { f.dispose(); }
});

it.each([99991661, 99991663])('records business rate limit %s as a history gap without converting the review to a permission failure', async rateLimit => {
  const f = fixture(undefined, async () => ({ code: rateLimit }));
  try {
    await claimRun(f.runtime, 'history-rate-limited');
    await vi.waitFor(() => expect(f.resultNotices).toEqual([expect.objectContaining({
      owner, coverage: expect.objectContaining({ chatsSkipped: [{ chatId: 'oc_fixture', reason: 'history_unavailable' }] }),
    })]));
    expect(f.store.read().run?.state).toBe('done');
  } finally { f.dispose(); }
});

it('reports a permission failure when actual history reads are denied after a successful permission probe', async () => {
  const f = fixture(undefined, async () => ({ code: 230027 }));
  try {
    expect((await f.runtime.check()).state).toBe('ready');
    await claimRun(f.runtime, 'history-auth-changed');
    await vi.waitFor(() => expect(f.resultNotices).toEqual([expect.objectContaining({ owner, error: 'history_permission_denied' })]));
    expect(f.store.read().run).toMatchObject({
      state: 'failed', coverage: { chatsRead: 0, chatsSkipped: [{ chatId: 'oc_fixture', reason: 'history_permission_denied' }] },
    });
  } finally { f.dispose(); }
});

it.each(['isolated_cli_login_required', 'isolated_cli_model_provider'])(
  'notifies for a scheduled current-Bot CLI failure (%s)', async error => {
  const f = fixture();
  try {
    f.bot.oncallSelfImprovement = { ...f.config, analyzer: { kind: 'bot-cli', scope: 'current-bot' } };
    f.failAnalysis(new Error(error));
    await scheduledRun(f, 0);
    expect(f.store.read().run).toMatchObject({ state: 'failed', error });
    await vi.waitFor(() => expect(f.resultNotices).toEqual([expect.objectContaining({ owner, error })]));
  } finally { f.dispose(); }
});

it('uses consecutive scheduled cutoffs even when a weekly run starts late', async () => {
  const f = fixture();
  try {
    f.bot.oncallSelfImprovement = { ...f.config, weekdays: [2] };
    expect((await f.runtime.check()).state).toBe('ready');
    const due = day + 60 * 60_000;
    const week = 7 * 24 * 60 * 60_000;
    f.setTime(due + 5 * 60_000);
    await vi.waitFor(async () => {
      await f.runtime.tick();
      expect(f.store.read().run).toMatchObject({ date: '2026-07-14', state: 'done' });
    });
    f.setTime(due + week + 10 * 60_000);
    await vi.waitFor(async () => {
      await f.runtime.tick();
      expect(f.store.read().run).toMatchObject({ date: '2026-07-21', state: 'done' });
    });
    expect(f.collectionWindows).toEqual([{ from: due - week, to: due - 1 }, { from: due, to: due + week - 1 }]);
  } finally { f.dispose(); }
});

it('records which rule rejected the answer and keeps the rejected output for diagnosis', async () => {
  const f = fixture();
  try {
    const answer = JSON.stringify({ edits: [{ targetId: 'team-role', evidenceIds: ['not-in-input'], rationale: 'r', content: 'Revised.' }] });
    f.answerWith(answer);
    await claimRun(f.runtime, 'rejected-output');
    await waitForRunToSettle(f.runtime);
    const run = f.store.read().run!;
    expect(run).toMatchObject({ state: 'failed', error: 'invalid_analyzer_edit_evidence' });
    const saved = JSON.parse(readFileSync(`${f.store.path}.last-rejected-output.json`, 'utf8'));
    expect(saved).toMatchObject({ runId: run.id, error: 'invalid_analyzer_edit_evidence', output: answer });
  } finally { f.dispose(); }
});

it('trims unusable citations instead of rejecting the run', async () => {
  const f = fixture();
  try {
    f.answerWith(JSON.stringify({ edits: [{ targetId: 'team-role', evidenceIds: ['observed', 'unknown-id'], rationale: 'Avoid repeat questions.',
      content: 'Record the reproduction steps.' }] }));
    await claimRun(f.runtime, 'trimmed-citations');
    await waitForRunToSettle(f.runtime);
    expect(f.store.read().run?.state).toBe('done');
    const proposal = f.store.readProposal(f.store.read().run!.id)!;
    expect(proposal.edits[0]!.evidenceIds).toEqual(['observed']);
  } finally { f.dispose(); }
});

it('keeps the list of left-out edits with the proposal', () => {
  const f = fixture();
  try {
    const dropped = [{ targetId: 'skill-a', reason: 'unsafe_analyzer_edit' }];
    f.store.transaction(state => {
      f.store.addProposal(state, { id: 'p-dropped', version: 'v', nonce: 'n', epoch: 1, owner, createdAt: day, state: 'pending',
        edits: [], coverage: { chatsRead: 0, chatsSkipped: [], sessionsRead: 0, sessionsSkipped: 0, truncated: false },
        evidence: [], notification: { state: 'pending' }, dropped });
      return { value: undefined };
    });
    expect(f.store.readProposal('p-dropped')?.dropped).toEqual(dropped);
  } finally { f.dispose(); }
});

it('tells the owner a manual run started and shows how far the analysis got', async () => {
  const f = fixture();
  try {
    const gate = f.blockAnalyzer();
    await claimRun(f.runtime, 'progress-run');
    await gate.entered;
    const running = f.store.read().run!;
    expect(running.progress).toEqual({ stage: 'analyzing', done: 0, total: 1 });
    await vi.waitFor(() => expect(f.startNotices).toEqual([`${owner}:${running.id}`]));
    gate.complete();
    await waitForRunToSettle(f.runtime);
    expect(f.store.read().run).toMatchObject({ id: running.id, state: 'done' });
    expect(f.store.read().run?.progress).toBeUndefined();
  } finally { f.dispose(); }
});

it('does not announce the scheduled daily run', async () => {
  const f = fixture();
  try {
    expect((await f.runtime.check()).state).toBe('ready');
    f.setTime(day + 65 * 60_000);
    await f.runtime.tick();
    await vi.waitFor(() => expect(f.store.read().run?.state).toBe('done'));
    expect(f.startNotices).toEqual([]);
  } finally { f.dispose(); }
});

describe('improvementDashboardUrl', () => {
  const path = `/#/bot-defaults?bot=${appId}&section=oncall-self-improve`;
  it('prefers the platform login link, else the Dashboard origin, never a token', () => {
    expect(improvementDashboardUrl(appId, next => `https://platform.example.test/open/m?next=${next}`, () => 'http://10.0.0.1:7891'))
      .toBe(`https://platform.example.test/open/m?next=${path}`);
    expect(improvementDashboardUrl(appId, () => undefined, () => 'http://10.0.0.1:7891')).toBe(`http://10.0.0.1:7891${path}`);
    expect(improvementDashboardUrl(appId, () => undefined, () => undefined)).toBeUndefined();
  });
});

it('reviews with the owner prompt saved in the config', async () => {
  const f = fixture();
  try {
    (f.config as { reviewPrompt?: string }).reviewPrompt = '重点看用户要先提供哪些信息。';
    f.runtime.configChanged();
    await claimRun(f.runtime, 'custom-prompt');
    await waitForRunToSettle(f.runtime);
    expect(f.lastInstructions().startsWith('重点看用户要先提供哪些信息。')).toBe(true);
  } finally { f.dispose(); }
});
