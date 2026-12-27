import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as registry from '../src/bot-registry.js';
import type { BotConfig } from '../src/bot-registry.js';
import * as platformAuthorization from '../src/core/platform-authorization-request.js';
import { readTeamRoleStrict } from '../src/core/role-resolver.js';
import { __testOnly_resetLarkGate, executeWithLarkGate } from '../src/im/lark/api-gate.js';
import { __testOnly_resetHostedOAuthClient } from '../src/im/lark/hosted/hosted-oauth-client.js';
import type { OncallSelfImprovementConfig } from '../src/services/oncall-improvement/policy.js';
import { createOncallImprovementRuntime, saveOncallImprovementConfig } from '../src/services/oncall-improvement/runtime.js';
import { ImprovementStore, type ImprovementProposal } from '../src/services/oncall-improvement/store.js';
import { parseTriggerUserAuthConfig } from '../src/services/trigger-user-auth.js';
import { withFileLock } from '../src/utils/file-lock.js';
import { hostedOAuthTransportFor } from '../src/utils/hosted-oauth-transport.js';

const owner = 'ou_audit_owner';
const otherOwner = 'ou_audit_other';
const day = Date.parse('2026-07-14T00:00:00Z');
const emptyCoverage = { chatsRead: 1, chatsSkipped: [], sessionsRead: 0, sessionsSkipped: 0, truncated: false };

const tempRoots: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempRoots.push(dir);
  return dir;
}

function makeProposal(id: string, epoch: number, state: ImprovementProposal['state'] = 'approved'): ImprovementProposal {
  return {
    id,
    version: `v-${id}`,
    nonce: `n-${id}`,
    epoch,
    owner,
    createdAt: day,
    state,
    edits: [{
      targetId: 'team-role',
      target: { kind: 'role', oldRole: '', oldMode: 'every', newMode: 'every' },
      content: 'Updated team role after guard check.',
      diff: '@@ -0,0 +1 @@\n+Updated team role after guard check.',
      rationale: 'Verify proposal applies without starvation.',
      evidenceIds: ['ev-1'],
    }],
    coverage: emptyCoverage,
    evidence: [],
    notification: { state: 'pending' },
  };
}

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return { promise, resolve };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  registry.__testOnly_resetBotRegistry();
  __testOnly_resetHostedOAuthClient();
  __testOnly_resetLarkGate();
  while (tempRoots.length) {
    const dir = tempRoots.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('saveOncallImprovementConfig disk owner and eligibility guards', () => {
  function setupBotsConfig(appId: string, initialEntry: Record<string, unknown>) {
    const root = makeTempDir('oncall-save-guards-');
    const workingDir = join(root, 'workdir');
    mkdirSync(workingDir, { recursive: true });
    const configPath = join(root, 'bots.json');
    const entry = {
      larkAppId: appId,
      larkAppSecret: 'fixture-secret',
      brand: 'feishu',
      cliId: 'codex',
      allowedUsers: [owner],
      defaultOncall: { enabled: true, workingDir, since: 0 },
      ...initialEntry,
    };
    writeFileSync(configPath, JSON.stringify([entry], null, 2), 'utf-8');
    vi.stubEnv('BOTS_CONFIG', configPath);
    registry.__testOnly_resetBotRegistry();
    registry.loadBotConfigs().forEach(c => registry.registerBot(c));
    return { root, workingDir, configPath, entry };
  }

  it.each([
    ['isolated-cli', {
      enabled: true, time: '18:00', timezone: 'UTC', teamRole: false,
      skillPaths: [], playbookSkillName: 'oncall-playbook',
      analyzer: { kind: 'isolated-cli' },
    }],
    ['openai-compatible', {
      enabled: true, time: '18:00', timezone: 'UTC', teamRole: false,
      skillPaths: [], playbookSkillName: 'oncall-playbook',
      analyzer: { kind: 'openai-compatible', endpoint: 'https://model.example.test/v1/chat/completions', model: 'fixture' },
    }],
    ['null-clear', null],
  ] as const)('rejects un-reloaded disk owner drift for %s without writing config or playbook', async (_label, draft) => {
    const appId = `cli_save_owner_${_label.replace(/[^a-z0-9]/g, '_')}`;
    const existingConfig = {
      enabled: true, time: '18:00', timezone: 'UTC', teamRole: true,
      skillPaths: [], analyzer: { kind: 'isolated-cli' },
    };
    const { workingDir, configPath, entry } = setupBotsConfig(appId, {
      oncallSelfImprovement: existingConfig,
    });

    const drifted = { ...entry, allowedUsers: [otherOwner], ownerOpenId: otherOwner };
    let pending!: ReturnType<typeof saveOncallImprovementConfig>;
    await withFileLock(configPath, async () => {
      pending = saveOncallImprovementConfig(appId, owner, draft);
      writeFileSync(configPath, JSON.stringify([drifted], null, 2), 'utf-8');
    });

    await expect(pending).rejects.toThrow('owner_required');
    expect(JSON.parse(readFileSync(configPath, 'utf-8'))).toEqual([drifted]);
    expect(existsSync(join(workingDir, '.botmux', 'skills', 'oncall-playbook', 'SKILL.md'))).toBe(false);
  });

  it.each([
    ['ownerUnionId', { ownerUnionId: 'on_replacement_owner' }],
    ['apiOnly', { apiOnly: true }],
    ['non-feishu brand', { brand: 'lark' }],
  ] as const)('rejects un-reloaded disk %s change before persisting or creating playbook', async (_label, diskPatch) => {
    const appId = `cli_save_elig_${_label.replace(/[^a-z0-9]/g, '_')}`;
    const { workingDir, configPath, entry } = setupBotsConfig(appId, {});
    const draft = {
      enabled: true, time: '18:00', timezone: 'UTC', teamRole: false,
      skillPaths: [], playbookSkillName: 'oncall-playbook',
      analyzer: { kind: 'isolated-cli' },
    };

    const drifted = { ...entry, ...diskPatch };
    let pending!: ReturnType<typeof saveOncallImprovementConfig>;
    await withFileLock(configPath, async () => {
      pending = saveOncallImprovementConfig(appId, owner, draft);
      writeFileSync(configPath, JSON.stringify([drifted], null, 2), 'utf-8');
    });

    await expect(pending).rejects.toThrow('owner_required');
    const persisted = JSON.parse(readFileSync(configPath, 'utf-8'))[0];
    expect(persisted).toEqual(drifted);
    expect(persisted.oncallSelfImprovement).toBeUndefined();
    expect(existsSync(join(workingDir, '.botmux', 'skills', 'oncall-playbook', 'SKILL.md'))).toBe(false);
  });
});

describe('evidenceAuthoritySettled starvation guards', () => {
  function setupAuthorityRuntime(appId: string, credentialOverride?: Parameters<typeof createOncallImprovementRuntime>[2]['credential']) {
    const dataDir = makeTempDir('oncall-auth-settled-');
    let now = day + 30 * 60_000;
    const settings: OncallSelfImprovementConfig = {
      enabled: true,
      time: '02:00',
      timezone: 'UTC',
      analyzer: { kind: 'isolated-cli' },
      teamRole: true,
      skillPaths: [],
      expansion: { kind: 'all' },
    };
    const bot = {
      larkAppId: appId,
      larkAppSecret: 'fixture-secret',
      brand: 'feishu',
      defaultOncall: { enabled: true, workingDir: dataDir, since: day },
      oncallSelfImprovement: settings,
    } as BotConfig;
    const readyCheck = {
      readiness: { state: 'ready' as const, source: 'local' as const, checkedAt: now },
      read: async () => ({ code: 0 }),
      readChats: async () => ({ code: 0 }),
      readFallback: async () => ({ code: 0 }),
    };
    const store = new ImprovementStore(dataDir, appId, () => now);
    const runtime = createOncallImprovementRuntime(appId, dataDir, {
      bot: () => bot,
      owner: () => owner,
      groups: () => ['oc_group'],
      sessions: () => [],
      now: () => now,
      credential: credentialOverride ?? (async () => ({ ...readyCheck, readiness: { ...readyCheck.readiness, checkedAt: now } })),
      collect: async () => ({ coverage: emptyCoverage, evidence: [] }),
      analyzer: () => ({ analyze: async () => '{"edits":[]}' }),
      notify: async () => 'om_fixture',
    });
    return { dataDir, bot, settings, store, runtime, setNow: (v: number) => { now = v; } };
  }

  it.each(['actor-mismatch', 'not-due', 'ineligible'] as const)(
    'does not starve approved proposals after launch early exit (%s)',
    async mode => {
      const appId = `cli_auth_early_${mode}`;
      const f = setupAuthorityRuntime(appId);
      try {
        await f.runtime.check();
        const epoch = f.store.read().configEpoch;
        expect(f.store.read().readySource).toBe('local');
        f.store.transaction(state => {
          f.store.addProposal(state, makeProposal('p-approved', epoch, 'approved'));
          return { value: undefined };
        });

        if (mode === 'actor-mismatch') {
          expect(await f.runtime.run('probe-other', otherOwner)).toEqual({ status: 'paused' });
        } else if (mode === 'not-due') {
          expect(await f.runtime.run()).toEqual({ status: 'not_due' });
        } else {
          f.bot.apiOnly = true;
          expect(await f.runtime.run('manual-ineligible', owner)).toEqual({ status: 'paused' });
          f.bot.apiOnly = false;
        }

        // Approved proposal must apply immediately without waiting for another check().
        f.runtime.processApplies();
        expect(f.store.readProposal('p-approved')?.state).toBe('applied');
        expect(readTeamRoleStrict(appId, f.dataDir).role).toBe('Updated team role after guard check.');
      } finally {
        f.runtime.stop();
      }
    },
  );

  it('releases approval hold after .run lock timeout without requiring another probe', async () => {
    const appId = 'cli_auth_lock_timeout';
    const f = setupAuthorityRuntime(appId);
    f.store.transaction(() => ({ value: undefined }));
    const releaseLock = deferred();
    const lockAcquired = deferred();
    const holder = withFileLock(f.store.path + '.run', async () => {
      lockAcquired.resolve();
      await releaseLock.promise;
    });
    try {
      await lockAcquired.promise;
      await f.runtime.check();
      const epoch = f.store.read().configEpoch;
      expect(f.store.read().readySource).toBe('local');
      f.store.transaction(state => {
        f.store.addProposal(state, makeProposal('p-lock-busy', epoch, 'approved'));
        return { value: undefined };
      });

      const pending = f.runtime.run('locked-busy', owner);
      // While waiting for the .run lock, the approval stays held.
      f.runtime.processApplies();
      expect(f.store.readProposal('p-lock-busy')?.state).toBe('approved');

      // Once lock acquisition times out with busy, the hold must release cleanly.
      expect(await pending).toEqual({ status: 'busy' });
      releaseLock.resolve();
      await holder;

      f.runtime.processApplies();
      expect(f.store.readProposal('p-lock-busy')?.state).toBe('applied');
    } finally {
      releaseLock.resolve();
      await holder;
      f.runtime.stop();
    }
  });

  it('does not clear evidenceAuthoritySettled when permission() reuses an in-flight probe', async () => {
    const appId = 'cli_auth_dedupe';
    const gate = deferred();
    const entered = deferred();
    let calls = 0;
    const f = setupAuthorityRuntime(appId, async () => {
      calls++;
      entered.resolve();
      await gate.promise;
      return {
        readiness: { state: 'ready', source: 'local', checkedAt: day },
        read: async () => ({ code: 0 }),
        readChats: async () => ({ code: 0 }),
        readFallback: async () => ({ code: 0 }),
      };
    });
    let firstCheck: Promise<unknown> | undefined;
    let secondCheck: Promise<unknown> | undefined;
    try {
      // Initially store.readySource is undefined, so evidenceAuthoritySettled starts true.
      firstCheck = f.runtime.check();
      await entered.promise;
      const epoch = f.store.read().configEpoch;
      f.store.transaction(state => {
        state.readySource = 'local';
        f.store.addProposal(state, makeProposal('p-dedupe', epoch, 'approved'));
        return { value: undefined };
      });

      // Second check hits the dedupe return before starting a new probe; it must
      // not clear evidenceAuthoritySettled.
      secondCheck = f.runtime.check();
      expect(calls).toBe(1);

      f.runtime.processApplies();
      expect(f.store.readProposal('p-dedupe')?.state).toBe('applied');
      gate.resolve();
      await Promise.all([firstCheck, secondCheck]);
    } finally {
      gate.resolve();
      await Promise.allSettled([firstCheck, secondCheck]);
      f.runtime.stop();
    }
  });
});

describe('deliverResults local beforeWrite guard abort vs remote failure', () => {
  function setupDeliveryRuntime(appId: string, opts: {
    enabled?: boolean;
    notify?: Parameters<typeof createOncallImprovementRuntime>[2]['notify'];
    notifyResult?: Parameters<typeof createOncallImprovementRuntime>[2]['notifyResult'];
  }) {
    const dataDir = makeTempDir('oncall-delivery-guard-');
    let now = day;
    let currentOwner = owner;
    const settings: OncallSelfImprovementConfig = {
      enabled: opts.enabled ?? false,
      time: '23:59',
      timezone: 'UTC',
      analyzer: { kind: 'isolated-cli' },
      teamRole: false,
      skillPaths: [],
    };
    const bot = {
      larkAppId: appId,
      larkAppSecret: 'fixture-secret',
      brand: 'feishu',
      defaultOncall: { enabled: true, workingDir: dataDir, since: day },
      oncallSelfImprovement: settings,
    } as BotConfig;
    const store = new ImprovementStore(dataDir, appId, () => now);
    const runtime = createOncallImprovementRuntime(appId, dataDir, {
      bot: () => bot,
      owner: () => currentOwner,
      groups: () => [],
      sessions: () => [],
      now: () => now,
      credential: async () => ({ readiness: { state: 'ready', source: 'local', checkedAt: now }, read: async () => ({ code: 0 }) }),
      collect: async () => ({ coverage: emptyCoverage, evidence: [] }),
      analyzer: () => ({ analyze: async () => '{"edits":[]}' }),
      notify: opts.notify ?? (async () => 'om_prop'),
      notifyResult: opts.notifyResult,
    });
    return {
      dataDir,
      bot,
      store,
      runtime,
      setOwner: (v: string) => { currentOwner = v; },
      advance: (ms: number) => { now += ms; },
    };
  }

  it('leaves notice untouched without retryCount or backoff and breaks on !wrote owner_changed', async () => {
    const appId = 'cli_delivery_owner_break';
    const pauseFirst = deferred();
    const enteredFirst = deferred();
    const attemptedRunIds: string[] = [];
    let shouldPause = true;
    const f = setupDeliveryRuntime(appId, {
      notifyResult: async (notice, beforeWrite) => {
        attemptedRunIds.push(notice.runId);
        if (shouldPause && notice.runId === 'run-1') {
          shouldPause = false;
          enteredFirst.resolve();
          await pauseFirst.promise;
        }
        beforeWrite();
        return `om_${notice.runId}`;
      },
    });
    try {
      f.store.transaction(state => {
        state.resultNotices = [
          { runId: 'run-1', owner, error: 'model_request_failed', recordedAt: day },
          { runId: 'run-2', owner, error: 'model_request_failed', recordedAt: day + 1000 },
        ];
        return { value: undefined };
      });

      const firstTick = f.runtime.tick();
      await enteredFirst.promise;
      f.setOwner(otherOwner);
      pauseFirst.resolve();
      await firstTick;
      await vi.waitFor(() => expect(attemptedRunIds).toEqual(['run-1']));

      // Neither notice was mutated with retryCount/lastAttemptAt/attemptedAt, and run-2 was not attempted.
      const notices = f.store.read().resultNotices ?? [];
      expect(notices.map(n => n.runId)).toEqual(['run-1', 'run-2']);
      expect(notices[0]).not.toHaveProperty('retryCount');
      expect(notices[0]).not.toHaveProperty('lastAttemptAt');
      expect(notices[0]).not.toHaveProperty('attemptedAt');
      expect(attemptedRunIds).toEqual(['run-1']);

      // Restoring owner delivers immediately on the next tick without advancing 30s.
      f.setOwner(owner);
      await vi.waitFor(async () => {
        await f.runtime.tick();
        expect(f.store.read().resultNotices ?? []).toEqual([]);
      });
      expect(attemptedRunIds).toEqual(['run-1', 'run-1', 'run-2']);
    } finally {
      pauseFirst.resolve();
      f.runtime.stop();
    }
  });

  it.each(['owner_changed', 'stale_result_notice'] as const)(
    'clears attemptedAt and resets proposal notification when retry beforeWrite aborts (%s) after ECONNREFUSED',
    async guardReason => {
      const appId = `cli_delivery_retry_unsent_${guardReason}`;
      const attemptedIds: string[] = [];
      let simulateRetryAbort = true;
      let retryGuardTriggered = false;
      const f = setupDeliveryRuntime(appId, {
        enabled: guardReason === 'stale_result_notice',
        notify: async (proposal, current) => {
          attemptedIds.push(proposal.id);
          if (!simulateRetryAbort || proposal.id !== 'prop-1') {
            current();
            return `om_${proposal.id}`;
          }
          let attempt = 0;
          return executeWithLarkGate(appId, 'sendUserMessage', async () => {
            attempt++;
            if (attempt === 1) {
              current();
              if (guardReason === 'owner_changed') {
                f.setOwner(otherOwner);
              } else {
                // Supersede proposal on disk while keeping the same owner so
                // Attempt #1's beforeWrite throws stale_result_notice.
                f.store.transaction(state => {
                  const p = state.proposals.find(item => item.id === proposal.id);
                  if (p) p.state = 'superseded';
                  return { value: undefined };
                });
              }
              throw Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:443'), {
                isAxiosError: true,
                code: 'ECONNREFUSED',
              });
            }
            retryGuardTriggered = true;
            // Attempt #1 re-checks beforeWrite -> throws LocalDeliveryGuardAbortError
            // while executeWithLarkGate attaches Attempt #0's ECONNREFUSED as priorAttemptErrors.
            current();
            return `om_${proposal.id}`;
          }, { retryMaxAttempts: 2 });
        },
      });
      try {
        const epoch = f.runtime.configChanged().state.configEpoch;
        f.store.transaction(state => {
          f.store.addProposal(state, makeProposal('prop-1', epoch, guardReason === 'stale_result_notice' ? 'pending' : 'superseded'));
          f.store.addProposal(state, makeProposal('prop-2', epoch, 'superseded'));
          state.resultNotices = [
            { proposal: true, runId: 'prop-1', owner, recordedAt: day },
            { proposal: true, runId: 'prop-2', owner, recordedAt: day + 1000 },
          ];
          return { value: undefined };
        });

        await f.runtime.tick();
        await vi.waitFor(() => expect(retryGuardTriggered).toBe(true));
        await vi.waitFor(() => {
          const notice = f.store.read().resultNotices?.find(n => n.runId === 'prop-1');
          expect(notice?.attemptedAt).toBeUndefined();
          expect(f.store.readProposal('prop-1')?.notification).toEqual({ state: 'pending' });
        });
        if (guardReason === 'owner_changed') {
          // Owner changed -> immediately broke out of loop before touching prop-2.
          expect(attemptedIds).toEqual(['prop-1']);
        } else {
          // Same-owner stale_result_notice -> continued to prop-2 and delivered it.
          await vi.waitFor(() => expect(f.store.readProposal('prop-2')?.notification.state).toBe('sent'));
          expect(attemptedIds).toEqual(['prop-1', 'prop-2']);
        }

        // Advance past the 1-hour UUID window: must NOT become permanently unconfirmed.
        f.advance(61 * 60_000);
        f.setOwner(owner);
        expect(f.runtime.status(owner).resultDelivery.unconfirmed).toBe(0);

        simulateRetryAbort = false;
        await vi.waitFor(async () => {
          await f.runtime.tick();
          expect(f.store.read().resultNotices ?? []).toEqual([]);
        });
        expect(f.store.readProposal('prop-1')?.notification.state).toBe('sent');
        expect(f.store.readProposal('prop-2')?.notification.state).toBe('sent');
      } finally {
        f.runtime.stop();
      }
    },
  );

  it('preserves attemptedAt when retry beforeWrite aborts after an ambiguous ETIMEDOUT attempt', async () => {
    const appId = 'cli_delivery_retry_ambiguous';
    const f = setupDeliveryRuntime(appId, {
      notifyResult: async (notice, beforeWrite) => {
        let attempt = 0;
        return executeWithLarkGate(appId, 'sendUserMessage', async () => {
          attempt++;
          if (attempt === 1) {
            beforeWrite();
            f.setOwner(otherOwner);
            throw Object.assign(new Error('ETIMEDOUT'), {
              isAxiosError: true,
              code: 'ETIMEDOUT',
            });
          }
          beforeWrite();
          return `om_${notice.runId}`;
        }, { retryMaxAttempts: 2 });
      },
    });
    try {
      f.store.transaction(state => {
        state.resultNotices = [{ runId: 'run-ambiguous', owner, error: 'model_request_failed', recordedAt: day }];
        return { value: undefined };
      });

      await f.runtime.tick();
      await vi.waitFor(() => expect(f.store.read().resultNotices?.[0]?.attemptedAt).toBe(day));
      f.advance(61 * 60_000);
      f.setOwner(owner);
      expect(f.runtime.status(owner).resultDelivery.unconfirmed).toBe(1);
    } finally {
      f.runtime.stop();
    }
  });

  it('does not treat a remote Error("owner_changed") as a local guard abort', async () => {
    const appId = 'cli_delivery_spoofed_err';
    const f = setupDeliveryRuntime(appId, {
      notifyResult: async (_notice, beforeWrite) => {
        beforeWrite();
        throw new Error('owner_changed');
      },
    });
    try {
      f.store.transaction(state => {
        state.resultNotices = [{ runId: 'run-spoof', owner, error: 'model_request_failed', recordedAt: day }];
        return { value: undefined };
      });

      await f.runtime.tick();
      await vi.waitFor(() => expect(f.store.read().resultNotices?.[0]?.retryCount).toBe(1));
      expect(f.store.read().resultNotices?.[0]?.attemptedAt).toBe(day);
    } finally {
      f.runtime.stop();
    }
  });
});

describe('OAuth callback probe and Dashboard pairing lifecycle guards', () => {
  it('syncs hosted OAuth transport in authorizeDraft prefer-bot-app fallback and completeAuthorization', async () => {
    const appId = 'cli_hosted_oauth_sync';
    const root = makeTempDir('oncall-hosted-oauth-');
    const credFile = join(root, 'hosted-cred.json');
    writeFileSync(credFile, JSON.stringify({
      hbt: 'hbt-fixture-token',
      hostedBotId: 'hb_fixture_1',
      generation: 1,
      incarnation: 1,
    }), { mode: 0o600 });

    const expanded: OncallSelfImprovementConfig = {
      enabled: true,
      time: '18:00',
      timezone: 'UTC',
      teamRole: true,
      skillPaths: [],
      analyzer: { kind: 'isolated-cli' },
      expansion: { kind: 'all' },
    };
    const bot = {
      larkAppId: appId,
      larkAppSecret: '',
      brand: 'feishu',
      larkTransport: {
        mode: 'hosted',
        platformUrl: 'https://platform.example.test',
        credentialRef: credFile,
        hostedBotId: 'hb_fixture_1',
      },
      triggerUserAuth: parseTriggerUserAuthConfig({ enabled: true, capabilities: ['lark-user'], credentialSource: 'auto' }),
      defaultOncall: { enabled: true, workingDir: root, since: day },
      oncallSelfImprovement: expanded,
    } as BotConfig;

    let transportSeenInCallback: unknown = null;
    const ask = vi.spyOn(platformAuthorization, 'askPlatformToAuthorize').mockResolvedValue({
      kind: 'scope_not_enabled',
      notEnabledScopes: ['im:chat:read'],
    });
    const runtime = createOncallImprovementRuntime(appId, root, {
      bot: () => bot,
      owner: () => owner,
      groups: () => ['oc_group'],
      sessions: () => [],
      now: () => day,
      credential: async () => ({
        readiness: { state: 'user_authorization_required', source: 'platform', checkedAt: day, missingScopes: ['im:chat:read'] },
      }),
      diagnostics: async () => ({
        appPermissions: { status: 'granted', scopes: [] },
        userPermissions: { status: 'granted', scopes: ['im:chat:read'] },
        redirect: { status: 'configured', url: 'http://127.0.0.1:9768/callback', settingsUrl: null },
        publication: { status: 'published' },
      }),
      exchangeCallback: async () => {
        transportSeenInCallback = hostedOAuthTransportFor(appId);
        return { message: '✅ 授权成功' };
      },
      collect: async () => ({ coverage: emptyCoverage, evidence: [] }),
      analyzer: () => ({ analyze: async () => '{"edits":[]}' }),
      notify: async () => 'om_fixture',
    });

    try {
      // 1. Hosted transport is absent before authorizeDraft prefer-bot-app fallback.
      expect(hostedOAuthTransportFor(appId)).toBeUndefined();
      const auth = await runtime.authorizeDraft(expanded);
      expect(ask).toHaveBeenCalledOnce();
      expect('authUrl' in auth && typeof auth.authUrl === 'string').toBe(true);
      expect(hostedOAuthTransportFor(appId)).toBeTruthy();

      // 2. Reset transport and confirm completeAuthorization reconciles it before exchangeCallback.
      __testOnly_resetHostedOAuthClient();
      expect(hostedOAuthTransportFor(appId)).toBeUndefined();
      const completed = await runtime.completeAuthorization('http://127.0.0.1:9768/callback?code=abc&state=123', expanded);
      expect(completed.ok).toBe(true);
      expect(transportSeenInCallback).toBeTruthy();
    } finally {
      runtime.stop();
      ask.mockRestore();
    }
  });

  it('forces a fresh permission probe in completeAuthorization when settings are omitted', async () => {
    const appId = 'cli_complete_auth_fresh';
    const dataDir = makeTempDir('oncall-complete-fresh-');
    const preOAuthGate = deferred();
    const preOAuthEntered = deferred();
    let probeCount = 0;
    const settings: OncallSelfImprovementConfig = {
      enabled: true,
      time: '18:00',
      timezone: 'UTC',
      teamRole: true,
      skillPaths: [],
      analyzer: { kind: 'isolated-cli' },
    };
    const bot = {
      larkAppId: appId,
      larkAppSecret: 'fixture-secret',
      brand: 'feishu',
      defaultOncall: { enabled: true, workingDir: dataDir, since: day },
      oncallSelfImprovement: settings,
    } as BotConfig;

    const runtime = createOncallImprovementRuntime(appId, dataDir, {
      bot: () => bot,
      owner: () => owner,
      groups: () => ['oc_group'],
      sessions: () => [],
      now: () => day,
      credential: async () => {
        probeCount++;
        if (probeCount === 1) {
          preOAuthEntered.resolve();
          await preOAuthGate.promise;
          return { readiness: { state: 'user_authorization_required', source: 'local', checkedAt: day } };
        }
        return { readiness: { state: 'ready', source: 'local', checkedAt: day }, read: async () => ({ code: 0 }) };
      },
      exchangeCallback: async () => ({ message: '✅ 授权成功' }),
      collect: async () => ({ coverage: emptyCoverage, evidence: [] }),
      analyzer: () => ({ analyze: async () => '{"edits":[]}' }),
      notify: async () => 'om_fixture',
    });

    let staleCheck: Promise<unknown> | undefined;
    try {
      staleCheck = runtime.check();
      await preOAuthEntered.promise;

      // Without { fresh: true }, completeAuthorization would await the stale pre-OAuth probe.
      const completed = await runtime.completeAuthorization('http://127.0.0.1:9768/callback?code=abc&state=123');
      expect(probeCount).toBe(2);
      expect(completed.ok).toBe(true);
      expect(completed.readiness.state).toBe('ready');

      preOAuthGate.resolve();
      await staleCheck;
    } finally {
      preOAuthGate.resolve();
      await Promise.allSettled([staleCheck]);
      runtime.stop();
    }
  });

  it('enforces Dashboard pairing owner switch, messageId requirement, eligibility, and stop() cleanup', async () => {
    const appId = 'cli_pair_lifecycle';
    const dataDir = makeTempDir('oncall-pair-lifecycle-');
    let now = day;
    let currentOwner = owner;
    let pairSeq = 0;
    let lastNonce = '';
    let holdPair: ReturnType<typeof deferred<string>> | undefined;
    const bot = {
      larkAppId: appId,
      larkAppSecret: 'fixture-secret',
      brand: 'feishu',
      defaultOncall: { enabled: true, workingDir: dataDir, since: day },
    } as BotConfig;

    const runtime = createOncallImprovementRuntime(appId, dataDir, {
      bot: () => bot,
      owner: () => currentOwner,
      groups: () => [],
      sessions: () => [],
      now: () => now,
      credential: async () => ({ readiness: { state: 'ready', checkedAt: now }, read: async () => ({ code: 0 }) }),
      collect: async () => ({ coverage: emptyCoverage, evidence: [] }),
      analyzer: () => ({ analyze: async () => '{"edits":[]}' }),
      notify: async () => 'om_fixture',
      pair: async (_recipient, nonce) => {
        lastNonce = nonce;
        if (holdPair) {
          const gate = holdPair;
          holdPair = undefined;
          return gate.promise;
        }
        return `om_pair_${++pairSeq}`;
      },
    });

    try {
      // 1. Owner A starts a pairing (active for 180s). Switching to Owner B immediately
      // must overwrite the stale pairing instead of locking Owner B out for 180s.
      const codeA = await runtime.requestDashboardPair('tab-a');
      const nonceA = lastNonce;
      expect(codeA).toEqual(expect.any(String));

      currentOwner = otherOwner;
      const codeB = await runtime.requestDashboardPair('tab-b');
      const nonceB = lastNonce;
      expect(codeB).toEqual(expect.any(String));
      expect(runtime.confirmDashboardPair(owner, 'om_pair_1', nonceA)).toBe(false);
      expect(runtime.confirmDashboardPair(otherOwner, 'om_pair_2', nonceB)).toBe(true);
      expect(runtime.dashboardPaired('tab-b', otherOwner)).toBe(true);

      // 2. Switching bot eligibility off (apiOnly or non-feishu) immediately revokes pairing methods.
      bot.apiOnly = true;
      expect(runtime.dashboardPaired('tab-b', otherOwner)).toBe(false);
      expect(await runtime.requestDashboardPair('tab-b')).toBeUndefined();
      bot.apiOnly = false;
      expect(runtime.dashboardPaired('tab-b', otherOwner)).toBe(true);

      // 3. confirmDashboardPair rejects while pairing.messageId is missing (in-flight pair).
      currentOwner = owner;
      const inflight = deferred<string>();
      holdPair = inflight;
      const pendingPair = runtime.requestDashboardPair('tab-c');
      await vi.waitFor(() => expect(lastNonce).not.toBe(nonceB));
      const inflightNonce = lastNonce;
      expect(runtime.confirmDashboardPair(owner, undefined as unknown as string, inflightNonce)).toBe(false);
      expect(runtime.confirmDashboardPair(owner, '', inflightNonce)).toBe(false);

      // 4. stop() clears pairing/paired and rejects in-flight pair completion + subsequent calls.
      runtime.stop();
      inflight.resolve('om_pair_late');
      expect(await pendingPair).toBeUndefined();
      expect(runtime.confirmDashboardPair(owner, 'om_pair_late', inflightNonce)).toBe(false);
      expect(runtime.dashboardPaired('tab-b', otherOwner)).toBe(false);
      expect(await runtime.requestDashboardPair('tab-d')).toBeUndefined();
    } finally {
      runtime.stop();
    }
  });
});
