import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { parseBotConfigsFromText, type BotConfig } from '../src/bot-registry.js';
import { readTeamRoleStrict } from '../src/core/role-resolver.js';
import { analyzerFor } from '../src/services/oncall-improvement/analyzer.js';
import { collectImprovementEvidence, type ReadLark } from '../src/services/oncall-improvement/collector.js';
import { oncallAuthorizationDiagnostics } from '../src/services/oncall-improvement/authorization-diagnostics.js';
import { createOncallImprovementRuntime, improvementDashboardUrl } from '../src/services/oncall-improvement/runtime.js';
import { ImprovementStore, type ImprovementProposal } from '../src/services/oncall-improvement/store.js';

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
  });
}

function fixture(makeAnalyzer?: typeof analyzerFor, read?: ReadLark) {
  const dataDir = realpathSync(mkdtempSync(join(tmpdir(), 'oncall-runtime-')));
  let now = day + 40 * 60_000;
  let currentOwner = owner;
  let ready = true;
  let deferredAnalysis: ReturnType<typeof heldOperation> | undefined;
  let deferredCollection: ReturnType<typeof heldOperation> | undefined;
  let deferredNotification: ReturnType<typeof heldOperation> | undefined;
  let deferredFailureNotice: ReturnType<typeof heldOperation> | undefined;
  let deferredStartReceipt: ReturnType<typeof heldOperation> | undefined;
  let beforeStartNotice: ReturnType<typeof heldOperation> | undefined;
  let beforeFailureNotice: ReturnType<typeof heldOperation> | undefined;
  let deferredPair: ReturnType<typeof heldOperation> | undefined;
  let notifications = 0;
  let analysisError: Error | undefined;
  let analysisOutput: string | undefined;
  let lastInstructions = '';
  const failureNotices: string[] = [];
  const failureAttempts: string[] = [];
  const manualFailureAttempts: string[] = [];
  const manualFailureNotices: Array<{ recipient: string; error: string; runId: string }> = [];
  const failureWriteChecks: boolean[] = [];
  const collectionWindows: Array<{ from: number; to: number }> = [];
  let failFailureNotice = false;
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
    bot: () => bot, owner: () => currentOwner, groups: () => ['oc_fixture'], sessions: () => [], now: () => now,
    diagnostics: (bot, draft, source, options) => oncallAuthorizationDiagnostics(bot, draft, source, {
      ...options, readConsole: async () => undefined,
    }),
    credential: async () => ready
      ? { readiness: { state: 'ready', source: 'local', checkedAt: now }, read: read ?? (async () => ({ code: 0 })) }
      : { readiness: { state: 'user_authorization_required', source: 'local', checkedAt: now, missingScopes: ['im:message:readonly'] } },
    collect: read ? collectImprovementEvidence : async ({ from, to }) => {
      collectionWindows.push({ from, to });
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
    notify: async (_proposal, current) => {
      if (!current()) throw new Error('stale');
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
    notifyFailure: async (recipient, error, runId, current) => {
      if (beforeFailureNotice) await beforeFailureNotice.wait();
      const allowed = current();
      failureWriteChecks.push(allowed);
      if (!allowed) throw new Error('stale');
      failureAttempts.push(runId);
      if (failFailureNotice) throw new Error('send_failed');
      failureNotices.push(`${recipient}:${error}`);
      await deferredFailureNotice?.wait();
    },
    notifyManualFailure: async (recipient, error, runId, current) => {
      if (beforeFailureNotice) await beforeFailureNotice.wait();
      const allowed = current();
      failureWriteChecks.push(allowed);
      if (!allowed) throw new Error('stale');
      manualFailureAttempts.push(runId);
      if (failFailureNotice) throw new Error('send_failed');
      manualFailureNotices.push({ recipient, error, runId });
      await deferredFailureNotice?.wait();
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
  return { dataDir, runtime, store, create, bot, config, refreshed, pairOwners, failureNotices, failureAttempts, startNotices, collectionWindows,
    failureWriteChecks, startWriteChecks, startAttempts, manualFailureAttempts, manualFailureNotices,
    failAnalysis: (error: Error | undefined) => { analysisError = error; },
    failFailureNotice: (value: boolean) => { failFailureNotice = value; },
    blockFailureNotice: () => deferredFailureNotice = heldOperation(),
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
      deferredFailureNotice?.complete();
      deferredStartReceipt?.complete();
      beforeFailureNotice?.complete();
      beforeStartNotice?.complete();
      deferredPair?.complete();
      rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

it('defers scheduling until permission is ready and claims only one run on the same day across restart', async () => {
  const f = fixture();
  try {
    f.setReady(false);
    expect((await f.runtime.check()).state).toBe('user_authorization_required');
    f.setTime(day + 60 * 60_000);
    await f.runtime.tick();
    expect(f.store.read().run).toBeUndefined();
    f.setReady(true);
    f.setTime(day + 65 * 60_000);
    await f.runtime.tick();
    await vi.waitFor(() => expect(f.store.read().run?.state).toBe('done'));
    const runId = f.store.read().run?.id;
    await vi.waitFor(() => expect(f.store.read().proposals[0]?.notification.state).toBe('sent'));
    f.runtime.stop();
    const resumed = f.create();
    await resumed.tick();
    await vi.waitFor(() => expect(f.store.read().run?.id).toBe(runId));
    expect(f.store.read().proposals).toHaveLength(1);
    resumed.stop();
  } finally { f.dispose(); }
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
  f.setTime(now);
  await vi.waitFor(async () => {
    await runtime.tick();
    expect(f.store.read().run).toMatchObject({ date: new Date(now).toISOString().slice(0, 10) });
  });
  await waitForRunToSettle(runtime);
}

it('sends the owner a terminal card for a failed manual HTTP analysis', async () => {
  const f = fixture();
  try {
    f.bot.oncallSelfImprovement = { ...f.config,
      analyzer: { kind: 'openai-compatible', endpoint: 'https://model.example.test/v1/chat/completions', model: 'fixture' } };
    f.failAnalysis(new Error('model_request_failed'));
    await claimRun(f.runtime, 'manual-http-failure');
    await waitForRunToSettle(f.runtime);
    const runId = f.store.read().run!.id;
    expect(f.startNotices).toEqual([`${owner}:${runId}`]);
    await vi.waitFor(() => expect(f.manualFailureNotices).toEqual([
      { recipient: owner, error: 'model_request_failed', runId },
    ]));
    expect(f.failureNotices).toEqual([]);
    expect(f.store.read().failureNotice).toBeUndefined();
  } finally { f.dispose(); }
});

it('sends one terminal card for each started manual run with the same failure', async () => {
  const f = fixture();
  try {
    const error = 'isolated_cli_unsupported';
    f.failAnalysis(new Error(error));
    const ids: string[] = [];
    for (const key of ['manual-1', 'manual-2']) {
      await claimRun(f.runtime, key);
      await waitForRunToSettle(f.runtime);
      const id = f.store.read().run!.id;
      await vi.waitFor(() => expect(f.store.read().run?.manualFailureNotice?.sent).toBe(true));
      expect(await f.runtime.run(key, owner)).toEqual({ status: 'duplicate', id });
      ids.push(id);
    }
    await f.runtime.tick();
    expect(f.startNotices).toEqual(ids.map(id => `${owner}:${id}`));
    expect(f.manualFailureNotices).toEqual(ids.map(runId => ({ recipient: owner, error, runId })));
    expect(f.manualFailureAttempts).toEqual(ids);
    expect(f.failureNotices).toEqual([]);
  } finally { f.dispose(); }
});

it('waits for a pending start receipt before sending the failed result', async () => {
  const f = fixture();
  try {
    const receipt = f.blockStartReceipt();
    f.failAnalysis(new Error('model_request_failed'));
    await claimRun(f.runtime, 'waiting-for-start-receipt');
    await receipt.entered;
    expect(f.store.read().run?.state).toBe('running');
    expect(f.manualFailureNotices).toEqual([]);
    receipt.complete();
    await vi.waitFor(() => expect(f.store.read().run?.manualFailureNotice?.sent).toBe(true));
    expect(f.manualFailureNotices).toHaveLength(1);
  } finally { f.dispose(); }
});

it('reuses the start delivery after restart if the first receipt was lost', async () => {
  const f = fixture();
  let resumed: ReturnType<typeof f.create> | undefined;
  const receipt = f.blockStartReceipt();
  try {
    f.failAnalysis(new Error('model_request_failed'));
    await claimRun(f.runtime, 'recover-start-receipt');
    await receipt.entered;
    const id = f.store.read().run!.id;
    expect(f.startNotices).toEqual([`${owner}:${id}`]);
    f.runtime.stop();
    receipt.complete();
    resumed = f.create();
    await vi.waitFor(async () => {
      await resumed!.tick();
      expect(f.store.read().run?.manualFailureNotice?.sent).toBe(true);
    });
    expect(f.startAttempts).toEqual([id, id]);
    expect(f.startNotices).toEqual([`${owner}:${id}`]);
    expect(f.manualFailureNotices).toEqual([{ recipient: owner, error: 'model_request_failed', runId: id }]);
  } finally { receipt.complete(); resumed?.stop(); f.dispose(); }
});

it('omits the manual failure card when the start card is no longer current before delivery', async () => {
  const f = fixture();
  try {
    const delivery = f.blockBeforeStartNotice();
    f.failAnalysis(new Error('isolated_cli_unsupported'));
    await claimRun(f.runtime, 'start-not-delivered');
    await delivery.entered;
    await waitForRunToSettle(f.runtime);
    delivery.complete();
    await vi.waitFor(() => expect(f.startWriteChecks).toEqual([false]));
    await f.runtime.tick();
    expect(f.startNotices).toEqual([]);
    expect(f.manualFailureNotices).toEqual([]);
    expect(f.failureNotices).toEqual([]);
  } finally { f.dispose(); }
});

it('retries a failed manual delivery after restart without issuing a new delivery ID', async () => {
  const f = fixture();
  let resumed: ReturnType<typeof f.create> | undefined;
  try {
    f.failAnalysis(new Error('model_request_failed'));
    f.failFailureNotice(true);
    await claimRun(f.runtime, 'manual-retry-after-restart');
    await waitForRunToSettle(f.runtime);
    const id = f.store.read().run!.id;
    expect(f.manualFailureAttempts).toEqual([id]);
    expect(f.manualFailureNotices).toEqual([]);
    f.runtime.stop();
    f.failFailureNotice(false);
    resumed = f.create();
    await resumed.tick();
    await vi.waitFor(() => expect(f.store.read().run?.manualFailureNotice?.sent).toBe(true));
    await resumed.tick();
    expect(f.startNotices).toEqual([`${owner}:${id}`]);
    expect(f.manualFailureAttempts).toEqual([id, id]);
    expect(f.manualFailureNotices).toHaveLength(1);
  } finally { resumed?.stop(); f.dispose(); }
});

it('notifies the owner once for consecutive scheduled isolated failures with the same cause', async () => {
  const f = fixture();
  try {
    await f.runtime.check();
    f.failAnalysis(new Error('isolated_cli_native_required'));
    await scheduledRun(f, 0);
    expect(f.store.read().run).toMatchObject({ state: 'failed', error: 'isolated_cli_native_required' });
    await vi.waitFor(() => expect(f.failureNotices).toEqual([`${owner}:isolated_cli_native_required`]));

    // Same cause again (a nightly rerun): no second card.
    await scheduledRun(f, 1);
    expect(f.store.read().run?.error).toBe('isolated_cli_native_required');

    // An execution failure is a different cause.
    f.failAnalysis(new Error('isolated_cli_failed'));
    await scheduledRun(f, 2);
    expect(f.store.read().run?.error).toBe('isolated_cli_failed');

    // A different refusal after that is news again.
    f.failAnalysis(new Error('isolated_cli_unsupported'));
    await scheduledRun(f, 3);
    await vi.waitFor(() => expect(f.failureNotices).toHaveLength(3));
    expect(f.failureNotices[2]).toBe(`${owner}:isolated_cli_unsupported`);
    expect(f.startNotices).toEqual([]);
    expect(f.manualFailureNotices).toEqual([]);
  } finally { f.dispose(); }
});

it('notifies for the same scheduled isolated failure again after a successful run and restart', async () => {
  const f = fixture();
  let resumed: ReturnType<typeof f.create> | undefined;
  try {
    await f.runtime.check();
    const error = 'isolated_cli_unsupported';
    f.failAnalysis(new Error(error));
    await scheduledRun(f, 0);
    await vi.waitFor(() => expect(f.store.read().failureNotice?.sent).toBe(true));
    const firstNotice = f.failureAttempts[0];

    f.failAnalysis(undefined);
    await scheduledRun(f, 1);
    expect(f.runtime.status(owner)).toMatchObject({ run: { state: 'done' }, runHasProposal: true });
    f.runtime.stop();

    f.failAnalysis(new Error(error));
    resumed = f.create();
    await scheduledRun(f, 2, resumed);
    expect(f.failureNotices).toEqual([`${owner}:${error}`, `${owner}:${error}`]);
    expect(f.failureAttempts).toEqual([firstNotice, f.store.read().run?.id]);
    expect(f.failureAttempts[0]).not.toBe(f.failureAttempts[1]);
  } finally { resumed?.stop(); f.dispose(); }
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

it('skips a delayed failure notice when a newer run has finished', async () => {
  const f = fixture();
  try {
    const delivery = f.blockBeforeFailureNotice();
    f.failAnalysis(new Error('isolated_cli_unsupported'));
    await claimRun(f.runtime, 'slow-failure-notice');
    await delivery.entered;
    f.failAnalysis(undefined);
    await claimRun(f.runtime, 'new-run');
    await waitForRunToSettle(f.runtime);
    expect(f.store.read().run).toMatchObject({ key: 'new-run', state: 'done' });
    delivery.complete();
    await vi.waitFor(() => expect(f.failureWriteChecks).toEqual([false]));
    expect(f.failureNotices).toEqual([]);
    expect(f.manualFailureNotices).toEqual([]);
  } finally { f.dispose(); }
});

it('does not notify about a scheduled failure from a different analyzer', async () => {
  const f = fixture();
  try {
    f.bot.oncallSelfImprovement = { ...f.config, analyzer: { kind: 'openai-compatible', endpoint: 'https://model.example.test/v1/chat/completions', model: 'fixture' } };
    await f.runtime.check();
    f.failAnalysis(new Error('model_request_failed'));
    await scheduledRun(f, 0);
    expect(f.store.read().run?.state).toBe('failed');
    expect(f.failureNotices).toEqual([]);
    expect(f.manualFailureNotices).toEqual([]);
  } finally { f.dispose(); }
});

it('retries a failed scheduled notification after restart and reuses its delivery ID', async () => {
  const f = fixture();
  let resumed: ReturnType<typeof f.create> | undefined;
  try {
    await f.runtime.check();
    f.failAnalysis(new Error('isolated_cli_unsupported'));
    f.failFailureNotice(true);
    await scheduledRun(f, 0);
    expect(f.failureNotices).toEqual([]);
    const noticeId = f.failureAttempts[0];
    expect(noticeId).toBeTruthy();
    f.runtime.stop();

    f.failFailureNotice(false);
    resumed = f.create();
    await scheduledRun(f, 1, resumed);
    await scheduledRun(f, 2, resumed);
    expect(f.failureAttempts).toEqual([noticeId, noticeId]);
    expect(f.failureNotices).toEqual([`${owner}:isolated_cli_unsupported`]);
  } finally { resumed?.stop(); f.dispose(); }
});

it('allows a manual rerun while the failure card delivery awaits its receipt', async () => {
  const f = fixture();
  try {
    const delivery = f.blockFailureNotice();
    f.failAnalysis(new Error('isolated_cli_unsupported'));
    await claimRun(f.runtime, 'before-switch');
    await delivery.entered;
    f.bot.oncallSelfImprovement = { ...f.config, analyzer: { kind: 'openai-compatible', endpoint: 'https://model.example.test/v1/chat/completions', model: 'fixture' } };
    f.runtime.configChanged();
    f.failAnalysis(undefined);
    await vi.waitFor(async () => expect((await f.runtime.run('after-switch')).status).toBe('claimed'));
    await waitForRunToSettle(f.runtime);
    expect(f.store.read().run).toMatchObject({ key: 'after-switch', state: 'done' });
    delivery.complete();
    expect(f.store.read().failureNotice).toBeUndefined();
  } finally { f.dispose(); }
});

it('sends a settings notice even when an older switch card already has a delivery receipt', async () => {
  const f = fixture();
  try {
    await f.runtime.check();
    const error = 'isolated_cli_unsupported';
    f.store.transaction(state => {
      Object.assign(state, { switchNotice: { epoch: state.configEpoch, error, runId: 'old-card', sent: true } });
      return { value: undefined };
    });
    f.failAnalysis(new Error(error));
    await scheduledRun(f, 0);
    expect(f.failureNotices).toEqual([`${owner}:${error}`]);
    expect(f.store.read().failureNotice).toMatchObject({ runId: f.store.read().run?.id, sent: true });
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

it('uses two analyzer calls and persists only evidence from bound and selected groups', async () => {
  const read: ReadLark = async (resource, params) => {
    const chatId = params.get('container_id')!;
    return { code: 0, data: { has_more: false, items: resource === 'chats'
      ? [{ chat_id: 'oc_unselected' }, { chat_id: 'oc_selected' }]
      : [{ chat_id: chatId, message_id: 'om_chat_message', create_time: String(day + 5 * 60_000),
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

it('records and delivers the analyzer timeout code on manual reviews', async () => {
  const f = fixture();
  try {
    f.failAnalysis(new Error('analyzer_timeout'));
    await claimRun(f.runtime, 'analyzer-timeout');
    await waitForRunToSettle(f.runtime);
    expect(f.store.read().run).toMatchObject({ state: 'failed', error: 'analyzer_timeout' });
    await vi.waitFor(() => expect(f.manualFailureNotices).toEqual([
      { recipient: owner, error: 'analyzer_timeout', runId: f.store.read().run!.id },
    ]));
  } finally { f.dispose(); }
});

it.each(['isolated_cli_login_required', 'isolated_cli_model_provider'])(
  'notifies the owner with the reason for a scheduled current-Bot CLI failure (%s)', async error => {
  const f = fixture();
  try {
    f.bot.oncallSelfImprovement = { ...f.config, analyzer: { kind: 'bot-cli', scope: 'current-bot' } };
    await f.runtime.check();
    f.failAnalysis(new Error(error));
    await scheduledRun(f, 0);
    expect(f.store.read().run).toMatchObject({ state: 'failed', error });
    await vi.waitFor(() => expect(f.failureNotices).toEqual([`${owner}:${error}`]));
    expect(f.manualFailureNotices).toEqual([]);
  } finally {
    f.dispose();
  }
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
