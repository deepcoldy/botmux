import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ModelCredentialHealthStore, credentialDomain, projectToolCredentialHealth } from '../src/services/credential-health.js';
import { CredentialRecoveryCoordinator, rememberCredentialRevision, authenticationFailureMetadata, modelCredentialHealthStore } from '../src/core/credential-recovery.js';
import { recordFailedTurnTerminal } from '../src/core/failed-turn-recovery.js';
import * as sessionStore from '../src/services/session-store.js';
import * as botRegistry from '../src/bot-registry.js';
import * as loginTarget from '../src/core/dashboard-command/trae-login.js';
import * as cliRegistry from '../src/adapters/cli/registry.js';
import type { DaemonSession } from '../src/core/types.js';
import type { FailedTurnRecord } from '../src/types.js';
import type { TriggerUserAuthUserStatus } from '../src/services/trigger-user-auth-status.js';

const roots: string[] = [];
function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'credential-health-')); roots.push(root);
  let now = Date.parse('2026-12-01T01:00:00Z');
  const store = new ModelCredentialHealthStore(root, () => now);
  const domain = credentialDomain('/native/profile', '/native/traecli');
  const event = { appId: 'app', openId: 'ou_admin', root: '/native/profile', bin: '/native/traecli', loginId: 'login-1', at: now };
  const record = { turnId: 'om_failed', userPrompt: 'original', cliInput: 'original', failedAt: new Date(now - 1000).toISOString(),
    status: 'failed', retryCount: 0, errorCode: 'codex_auth_failed', directFailure: true, answersInChat: true,
    authentication: { domain, revision: 0 }, traexPromptCheckpoint: { sessionId: 'native', prefixHash: 'a'.repeat(64), offset: 100 },
    trustedCaller: { senderType: 'user', requestLarkAppId: 'app', requestUserOpenId: 'ou_original' } } as FailedTurnRecord;
  const ds = { larkAppId: 'app', session: { sessionId: 's', status: 'active', lastFailedTurn: record } } as unknown as DaemonSession;
  const recover = vi.fn(async (_id, _request, authorization) => {
    expect(authorization.stillAllowed()).toBe(true);
    ds.session.lastFailedTurn!.recovery = { requestId: _request.requestId, mode: 'fresh', turnId: 'recovery', sessionId: 's2', state: 'accepted' };
    return { ok: true, state: 'accepted' };
  });
  const notify = vi.fn(async () => {});
  const prove = vi.fn(() => true);
  const domainFor = vi.fn(() => domain);
  const service = new CredentialRecoveryCoordinator({ store, sessions: () => [ds], domain: domainFor, prove, recover, notify });
  return { root, store, domain, event, record, ds, recover, notify, prove, domainFor, service, tick: (ms: number) => { now += ms; } };
}
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

describe('actual native worker credential domain', () => {
  it.each([undefined, {}])('captures the inherited credential domain with init.env=%s', env => {
    const f = fixture(); vi.stubEnv('TRAE_HOME', f.root); vi.stubEnv('PATH', '/usr/bin:/bin');
    vi.stubEnv('TRAECLI_PERSONAL_ACCESS_TOKEN', undefined); vi.stubEnv('TRAECLI_ACCESS_TOKEN', undefined);
    vi.spyOn(botRegistry, 'getBot').mockReturnValue({ config: {} } as ReturnType<typeof botRegistry.getBot>);
    vi.spyOn(botRegistry, 'getOwnerOpenId').mockReturnValue(undefined);
    vi.spyOn(loginTarget, 'resolveTraeLoginTarget').mockReturnValue({ root: f.root, bin: '/native/traecli', env: { ...process.env } });
    vi.spyOn(cliRegistry, 'createCliAdapterSync').mockReturnValue({ resolvedBin: '/native/traecli' } as ReturnType<typeof cliRegistry.createCliAdapterSync>);
    const ds = { larkAppId: 'app', workerGeneration: 1, session: { cliId: 'traex' }, initConfig: { cliId: 'traex', backendType: 'tmux', env } } as unknown as DaemonSession;
    rememberCredentialRevision(ds);
    expect(authenticationFailureMetadata(ds, f.record, 1)).toEqual({ domain: credentialDomain(f.root, '/native/traecli'), revision: 0 });
    ds.initConfig!.env = { TRAECLI_ACCESS_TOKEN: 'fixture-token-override' }; rememberCredentialRevision(ds);
    expect(authenticationFailureMetadata(ds, f.record, 1)).toBeUndefined();
  });
  it.each([{ envUnset: ['TRAE_HOME'] }, { envPolicy: { mode: 'strict' as const } }])('attributes policy-filtered startup to the default native root (%s)', policy => {
    const f = fixture(); vi.stubEnv('TRAE_HOME', f.root); vi.stubEnv('PATH', '/usr/bin:/bin');
    vi.stubEnv('TRAECLI_PERSONAL_ACCESS_TOKEN', undefined); vi.stubEnv('TRAECLI_ACCESS_TOKEN', undefined);
    vi.spyOn(botRegistry, 'getBot').mockReturnValue({ config: {} } as ReturnType<typeof botRegistry.getBot>);
    vi.spyOn(botRegistry, 'getOwnerOpenId').mockReturnValue(undefined);
    const target = vi.spyOn(loginTarget, 'resolveTraeLoginTarget').mockReturnValue({ root: join(homedir(), '.trae'), bin: '/native/traecli', env: { ...process.env } });
    vi.spyOn(cliRegistry, 'createCliAdapterSync').mockReturnValue({ resolvedBin: '/native/traecli' } as ReturnType<typeof cliRegistry.createCliAdapterSync>);
    const ds = { larkAppId: 'app', workerGeneration: 1, session: { cliId: 'traex' }, initConfig: { cliId: 'traex', backendType: 'tmux', ...policy } } as unknown as DaemonSession;
    rememberCredentialRevision(ds);
    expect(authenticationFailureMetadata(ds, f.record, 1)).toEqual({ domain: credentialDomain(join(homedir(), '.trae'), '/native/traecli'), revision: 0 });
    target.mockReturnValue({ root: f.root, bin: '/native/traecli', env: { ...process.env } }); rememberCredentialRevision(ds);
    expect(authenticationFailureMetadata(ds, f.record, 1)).toBeUndefined();
  });
  it('does not let a historical terminal borrow the replacement credential revision', () => {
    const f = fixture(); vi.stubEnv('TRAE_HOME', f.root); vi.stubEnv('PATH', '/usr/bin:/bin');
    vi.stubEnv('TRAECLI_PERSONAL_ACCESS_TOKEN', undefined); vi.stubEnv('TRAECLI_ACCESS_TOKEN', undefined);
    vi.spyOn(botRegistry, 'getBot').mockReturnValue({ config: {} } as ReturnType<typeof botRegistry.getBot>);
    vi.spyOn(botRegistry, 'getOwnerOpenId').mockReturnValue(undefined);
    vi.spyOn(loginTarget, 'resolveTraeLoginTarget').mockReturnValue({ root: f.root, bin: '/native/traecli', env: { ...process.env } });
    vi.spyOn(cliRegistry, 'createCliAdapterSync').mockReturnValue({ resolvedBin: '/native/traecli' } as ReturnType<typeof cliRegistry.createCliAdapterSync>);
    vi.spyOn(sessionStore, 'updateSession').mockImplementation(() => {});
    const ds = { larkAppId: 'app', chatId: 'oc_chat', workerGeneration: 1,
      session: { sessionId: 's', status: 'active', cliId: 'traex', workerGeneration: 1 },
      initConfig: { cliId: 'traex', backendType: 'tmux' },
      lastCliInputTurnId: 'om_late', lastUserPrompt: 'late prompt', lastCliInput: 'late input' } as unknown as DaemonSession;
    const health = modelCredentialHealthStore();
    const domain = credentialDomain(f.root, '/native/traecli');
    rememberCredentialRevision(ds);
    expect(health.authenticated(domain, 'login-between-generations').revision).toBe(1);
    ds.workerGeneration = 2; ds.session.workerGeneration = 2; rememberCredentialRevision(ds);

    recordFailedTurnTerminal(ds, { turnId: 'om_late', status: 'failed', errorCode: 'codex_auth_failed' },
      { workerGeneration: 1, caller: f.record.trustedCaller, silent: false });
    expect(ds.session.lastFailedTurn).toMatchObject({ turnId: 'om_late' });
    expect(ds.session.lastFailedTurn!.authentication).toBeUndefined();
    expect(health.read(domain)).toMatchObject({ state: 'authorized', revision: 1 });

    ds.lastCliInputTurnId = 'om_current'; ds.lastUserPrompt = 'current prompt'; ds.lastCliInput = 'current input';
    recordFailedTurnTerminal(ds, { turnId: 'om_current', status: 'failed', errorCode: 'codex_auth_failed' },
      { workerGeneration: 2, caller: f.record.trustedCaller, silent: false });
    expect(ds.session.lastFailedTurn!.authentication).toEqual({ domain, revision: 1 });
    expect(health.read(domain)).toMatchObject({ state: 'auth-required', revision: 1 });
  });

  it('enriches an identical scheduled auth terminal redelivered by the current generation', () => {
    const f = fixture(); vi.stubEnv('TRAE_HOME', f.root); vi.stubEnv('PATH', '/usr/bin:/bin');
    vi.stubEnv('TRAECLI_PERSONAL_ACCESS_TOKEN', undefined); vi.stubEnv('TRAECLI_ACCESS_TOKEN', undefined);
    vi.spyOn(botRegistry, 'getBot').mockReturnValue({ config: {} } as ReturnType<typeof botRegistry.getBot>);
    vi.spyOn(botRegistry, 'getOwnerOpenId').mockReturnValue(undefined);
    vi.spyOn(loginTarget, 'resolveTraeLoginTarget').mockReturnValue({ root: f.root, bin: '/native/traecli', env: { ...process.env } });
    vi.spyOn(cliRegistry, 'createCliAdapterSync').mockReturnValue({ resolvedBin: '/native/traecli' } as ReturnType<typeof cliRegistry.createCliAdapterSync>);
    vi.spyOn(sessionStore, 'updateSession').mockImplementation(() => {});
    const domain = credentialDomain(f.root, '/native/traecli');
    const turnId = 'schedule:direct01:33333333-3333-3333-3333-333333333333';
    const ds = { larkAppId: 'app', chatId: 'oc_chat', workerGeneration: 1,
      session: { sessionId: 's', status: 'active', cliId: 'traex', workerGeneration: 1 },
      initConfig: { cliId: 'traex', backendType: 'tmux' },
      lastCliInputTurnId: turnId, lastUserPrompt: 'scheduled prompt', lastCliInput: 'scheduled input' } as unknown as DaemonSession;
    const caller = { senderType: 'user', requestLarkAppId: 'app', requestUserOpenId: 'ou_original' } as const;
    const health = modelCredentialHealthStore();
    rememberCredentialRevision(ds);
    expect(health.authenticated(domain, 'login-between-generations').revision).toBe(1);
    ds.workerGeneration = 2; ds.session.workerGeneration = 2; rememberCredentialRevision(ds);

    // Generation-1 historical delivery cannot borrow the generation-2 revision.
    recordFailedTurnTerminal(ds, { turnId, status: 'failed', errorCode: 'codex_auth_failed', directFailure: true },
      { workerGeneration: 1, caller: caller as any, silent: true });
    expect(ds.session.lastFailedTurn!.authentication).toBeUndefined();
    expect(health.read(domain).state).toBe('authorized');

    // The identical evidence is redelivered by the current generation: the
    // fast path must not skip current-context auth metadata and observation.
    recordFailedTurnTerminal(ds, { turnId, status: 'failed', errorCode: 'codex_auth_failed', directFailure: true },
      { workerGeneration: 2, caller: caller as any, silent: true });
    expect(ds.session.lastFailedTurn!.authentication).toEqual({ domain, revision: 1 });
    expect(health.read(domain)).toMatchObject({ state: 'auth-required', revision: 1 });
  });

  it('retries the auth observer on an exact fast-path redelivery after a transient health write failure', () => {
    vi.spyOn(botRegistry, 'getOwnerOpenId').mockReturnValue(undefined);
    vi.spyOn(sessionStore, 'updateSession').mockImplementation(() => {});
    const health = modelCredentialHealthStore();
    const domain = credentialDomain('/observer-retry-root', '/native/traecli');
    const failureSpy = vi.spyOn(health, 'failure');
    // The first observation's health write fails transiently; the observer swallows it.
    failureSpy.mockImplementationOnce(() => { throw new Error('ENOSPC'); });

    const turnId = 'schedule:direct01:77777777-7777-4777-8777-777777777777';
    const caller = { senderType: 'user', source: 'schedule_creator', taskId: 'direct01',
      requestLarkAppId: 'app', requestUserOpenId: 'ou_original' };
    const ds = { larkAppId: 'app', chatId: 'oc_chat', workerGeneration: 2,
      session: { sessionId: 's', status: 'active', workerGeneration: 2,
        lastFailedTurn: {
          turnId, status: 'failed', errorCode: 'codex_auth_failed', failedAt: '2026-12-19T07:00:00.000Z',
          userPrompt: 'p', cliInput: 'i', retryCount: 0, silent: true,
          trustedCaller: caller, authentication: { domain, revision: 0 },
        } },
      lastCliInputTurnId: turnId, lastUserPrompt: 'p', lastCliInput: 'i' } as unknown as DaemonSession;
    const terminal = { turnId, status: 'failed' as const, errorCode: 'codex_auth_failed' };
    const context = { workerGeneration: 2, caller: caller as any, silent: true };

    recordFailedTurnTerminal(ds, terminal, context);
    expect(failureSpy).toHaveBeenCalledTimes(1);
    // Exact redelivery hits the fast reflush path and must retry the observer.
    recordFailedTurnTerminal(ds, terminal, context);
    expect(failureSpy).toHaveBeenCalledTimes(2);
    expect(health.read(domain)).toMatchObject({ state: 'auth-required', revision: 0 });
  });
});

describe('credential health metadata', () => {
  it('keeps unknown as unknown and does not expose notice bookkeeping', () => {
    const f = fixture(); expect(f.store.read(f.domain)).toEqual({ state: 'unknown', revision: 0 });
    f.store.failure(f.domain, 0); expect(f.store.claimNotice(f.domain, 'app', 'ou_owner')).toBe(true);
    expect(f.store.read(f.domain)).not.toHaveProperty('notices');
  });
  it('deduplicates a confirmed login and ignores a prior credential revision failure', () => {
    const f = fixture(); f.store.failure(f.domain, 0); f.store.authenticated(f.domain, 'login-1');
    expect(f.store.authenticated(f.domain, 'login-1').revision).toBe(1);
    expect(f.store.failure(f.domain, 0).state).toBe('authorized');
    expect(f.store.failure(f.domain, 1).state).toBe('auth-required');
  });
  it('does not restore health by replaying an older completed login', () => {
    const f = fixture(); f.store.authenticated(f.domain, 'login-1'); f.store.authenticated(f.domain, 'login-2');
    f.store.failure(f.domain, 2); const replay = f.store.authenticated(f.domain, 'login-1');
    expect(replay).toMatchObject({ state: 'auth-required', revision: 2, loginId: 'login-2' });
  });

  it('limits private notice attempts per application and actual recipient across store instances', () => {
    const f = fixture(); f.store.failure(f.domain, 0);
    expect(f.store.claimNotice(f.domain, 'app', 'ou_owner')).toBe(true);
    const second = new ModelCredentialHealthStore(f.root, () => f.event.at);
    expect(second.claimNotice(f.domain, 'app', 'ou_owner')).toBe(false);
    expect(second.claimNotice(f.domain, 'other-app', 'ou_owner')).toBe(true);
    expect(second.claimNotice(f.domain, 'app', 'ou_new_owner')).toBe(true);
    f.tick(5 * 60_000 + 1); expect(f.store.claimNotice(f.domain, 'app', 'ou_owner')).toBe(true);
  });
  it('shows stale positive observations as unverified without erasing the credential revision', () => {
    const f = fixture(); f.store.authenticated(f.domain, 'login-1'); f.tick(16 * 60_000);
    expect(f.store.read(f.domain)).toMatchObject({ state: 'unknown', revision: 1, source: 'native-login' });
  });
  it('does not promote malformed metadata or copy credentials from a provider status', () => {
    const f = fixture(); f.store.failure(f.domain, 0);
    const path = join(f.root, f.domain + '.json'); writeFileSync(path, '{"state":"authorized","revision":-1,"token":"PRIVATE"}');
    expect(f.store.read(f.domain)).toEqual({ state: 'unknown', revision: 0 });
    const tool = { state: 'authorized', basis: 'provider-probe', expiresAt: new Date(f.event.at + 60_000).toISOString(), token: 'PRIVATE', refreshToken: 'PRIVATE' };
    const raw = { openId: 'ou_actor', coverage: 'local-stores', tools: { bytedcli: tool, 'lark-cli': { state: 'authorized', basis: 'file-present' }, 'user-token': { state: 'unknown', basis: 'expiry-check' } } } as unknown as TriggerUserAuthUserStatus;
    const view = projectToolCredentialHealth(raw, f.event.at);
    expect(view.tools.bytedcli.expiringSoon).toBe(true);
    expect(view.tools['lark-cli'].expiringSoon).toBe(false);
    expect(JSON.stringify(view)).not.toContain('PRIVATE');
  });
});

describe('tool login notices', () => {
  const HOUR = 60 * 60_000;
  it('repeats an unresolved cause after 4 hours, then at most once a day, across restarts', () => {
    const f = fixture();
    const claim = () => new ModelCredentialHealthStore(f.root, () => now).claimToolNotice('app', 'ou_a', 'lark-cli', 'needs-login');
    let now = f.event.at; const told: number[] = [];
    for (let minute = 0; minute <= 54 * 60; minute += 10) {
      now = f.event.at + minute * 60_000;
      if (claim()) told.push(minute / 60);
    }
    expect(told).toEqual([0, 4, 28, 52]);
  });
  it('keeps people, tools and causes apart', () => {
    const f = fixture();
    expect(f.store.claimToolNotice('app', 'ou_a', 'lark-cli', 'expiring')).toBeTruthy();
    expect(f.store.claimToolNotice('app', 'ou_a', 'lark-cli', 'needs-login')).toBeTruthy();
    expect(f.store.claimToolNotice('app', 'ou_a', 'bytedcli', 'expiring')).toBeTruthy();
    expect(f.store.claimToolNotice('app', 'ou_b', 'lark-cli', 'expiring')).toBeTruthy();
    expect(f.store.claimToolNotice('app', 'ou_a', 'lark-cli', 'expiring')).toBeUndefined();
  });
  it('throttles each cause from its own slot, even when the other cause was never told', () => {
    // A wrong read that consults the other cause's slot would make a lone
    // `expiring` cause lose its dedup and re-claim on every turn.
    const f = fixture();
    expect(f.store.claimToolNotice('app', 'ou_a', 'bytedcli', 'expiring')).toBeTruthy();
    expect(f.store.claimToolNotice('app', 'ou_a', 'bytedcli', 'expiring')).toBeUndefined();
    expect(f.store.claimToolNotice('app', 'ou_b', 'lark-cli', 'needs-login')).toBeTruthy();
    expect(f.store.claimToolNotice('app', 'ou_b', 'lark-cli', 'needs-login')).toBeUndefined();
    // The other cause still has its own first claim, and its later cadence is
    // driven by its own timestamp, not by the first cause's.
    expect(f.store.claimToolNotice('app', 'ou_a', 'bytedcli', 'needs-login')).toBeTruthy();
    f.tick(4 * HOUR);
    expect(f.store.claimToolNotice('app', 'ou_a', 'bytedcli', 'expiring')).toBeTruthy();
  });
  it('tells a new logout after a login, but neither a flapping login nor a routine token rollover', () => {
    const f = fixture();
    f.store.claimToolNotice('app', 'ou_a', 'lark-cli', 'needs-login');
    f.store.claimToolNotice('app', 'ou_a', 'lark-cli', 'expiring');
    f.store.resolveToolLogin('app', 'ou_a', 'lark-cli');
    f.tick(HOUR - 1);
    expect(f.store.claimToolNotice('app', 'ou_a', 'lark-cli', 'needs-login')).toBeUndefined();
    f.tick(1);
    expect(f.store.claimToolNotice('app', 'ou_a', 'lark-cli', 'needs-login')).toBeTruthy();
    expect(f.store.claimToolNotice('app', 'ou_a', 'lark-cli', 'expiring')).toBeUndefined();
  });
  it('knows an earlier login from a working one or from notices recorded by older versions', () => {
    const f = fixture(); const had = (user: string) => f.store.hadToolLogin('app', user, 'lark-cli');
    f.store.claimToolNotice('app', 'ou_told', 'lark-cli', 'needs-login');
    f.store.claimToolNotice('app', 'ou_expiring', 'lark-cli', 'expiring');
    f.store.resolveToolLogin('app', 'ou_login', 'lark-cli');
    expect(['ou_new', 'ou_told', 'ou_expiring', 'ou_login'].map(had)).toEqual([false, false, true, true]);
    expect(f.store.hadToolLogin('app', 'ou_login', 'bytedcli')).toBe(false);
    f.store.forgetToolLogins('app', 'ou_login');
    f.store.forgetToolLogins('app', 'ou_expiring');
    expect(['ou_expiring', 'ou_login'].map(had)).toEqual([false, false]);
  });
  it('does not stay silent after the clock moves back', () => {
    const f = fixture();
    f.store.claimToolNotice('app', 'ou_a', 'lark-cli', 'needs-login');
    f.tick(-HOUR);
    expect(f.store.claimToolNotice('app', 'ou_a', 'lark-cli', 'needs-login')).toBeTruthy();
    expect(f.store.claimToolNotice('app', 'ou_a', 'lark-cli', 'needs-login')).toBeUndefined();
  });
});

describe('tool login notice retry', () => {
  it('does not reopen the retry phase or refresh the cadence anchor after the dedup window', () => {
    const f = fixture(); const MIN = 60_000;
    const claim = () => f.store.claimToolNotice('app', 'ou_a', 'lark-cli', 'needs-login');
    f.store.toolNoticeFailed('app', 'ou_a', 'lark-cli', 'needs-login', claim()!);
    // 235 minutes out: past the 1h retry phase but still inside the 4h regular interval.
    f.tick(235 * MIN);
    expect(claim()).toBeUndefined();
    // At 240 minutes the regular ladder claims a new generation, count advances.
    f.tick(5 * MIN);
    expect(claim()).toEqual({ at: f.event.at + 240 * MIN, count: 2 });
  });
  it('bounds sparse persistent failures so hourly returns cannot reset count and loop', () => {
    // Review R1 P2-1: activity every 61 minutes with every send deterministically
    // failing used to re-anchor `at` and keep count=1 forever -> an hourly DM loop.
    const f = fixture(); const MIN = 60_000;
    const claim = () => f.store.claimToolNotice('app', 'ou_sparse', 'bytedcli', 'needs-login');
    const attempts: number[] = [];
    let elapsed = 0;
    for (const m of [0, 61, 122, 183, 244, 305, 366]) {
      f.tick(m * MIN - elapsed); elapsed = m * MIN;
      const claimed = claim();
      if (claimed) {
        attempts.push(m);
        f.store.toolNoticeFailed('app', 'ou_sparse', 'bytedcli', 'needs-login', claimed);
      }
    }
    expect(attempts).toEqual([0, 244]);
  });
  it('keeps the first claim time, and so its message uuid, while the provider still dedups', () => {
    const f = fixture();
    const claim = () => f.store.claimToolNotice('app', 'ou_a', 'lark-cli', 'needs-login');
    const first = claim()!;
    f.store.toolNoticeFailed('app', 'ou_a', 'lark-cli', 'needs-login', first);
    f.tick(6 * 60_000);
    expect(claim()).toEqual(first);
  });
  it('closes the retry phase at the dedup boundary instead of minting a new uuid anchor', () => {
    // Review R1 P2-2: with a 2-minute in-flight delay the provider window runs past
    // claim+60m; rolling `at` forward at 60m switched uuid and duplicated the send.
    const f = fixture(); const MIN = 60_000;
    const claim = () => f.store.claimToolNotice('app', 'ou_bound', 'lark-cli', 'needs-login');
    const first = claim()!;
    f.store.toolNoticeFailed('app', 'ou_bound', 'lark-cli', 'needs-login', first);
    f.tick(60 * MIN);
    expect(claim()).toBeUndefined();
    f.tick(180 * MIN);
    expect(claim()).toMatchObject({ at: f.event.at + 240 * MIN, count: 2 });
  });
});

describe('native-login recovery of an unexecuted request', () => {
  it('coalesces the same successful event and retains the original caller in the failure snapshot', async () => {
    const f = fixture(); await Promise.all([f.service.authenticated(f.event), f.service.authenticated(f.event)]);
    expect(f.recover).toHaveBeenCalledOnce();
    expect(f.recover.mock.calls[0][1]).toMatchObject({ turnId: 'om_failed', failedAt: f.record.failedAt, mode: 'fresh' });
    expect(f.record.trustedCaller!.requestUserOpenId).toBe('ou_original');
    expect(f.notify).toHaveBeenCalledWith(f.event, 1, 0);
    await f.service.authenticated(f.event); expect(f.recover).toHaveBeenCalledOnce();
  });
  it.each(['progress', 'checkpoint', 'caller', 'app', 'cross-chat', 'silent', 'continuation', 'expired', 'scheduled'] as const)('keeps %s failures for manual review', async kind => {
    const f = fixture();
    if (kind === 'progress') f.record.directFailure = undefined;
    if (kind === 'checkpoint') f.record.traexPromptCheckpoint = undefined;
    if (kind === 'caller') f.record.trustedCaller = undefined;
    if (kind === 'app') f.record.trustedCaller!.requestLarkAppId = 'other';
    if (kind === 'cross-chat') f.record.crossChatOrigin = { sourceChatId: 'a', followedChatId: 'b', followedRootMessageId: 'om_other' };
    if (kind === 'silent') f.record.silent = true;
    if (kind === 'continuation') f.record.originalTurnId = 'om_earlier';
    if (kind === 'expired') f.record.failedAt = new Date(f.event.at - 25 * 60 * 60_000).toISOString();
    if (kind === 'scheduled') f.record.trustedCaller!.source = 'schedule_creator';
    await f.service.authenticated(f.event); expect(f.recover).not.toHaveBeenCalled();
    expect(f.notify).toHaveBeenCalledWith(f.event, 0, 1);
  });
  it('rechecks the native suffix and credential domain immediately before recovery', async () => {
    const f = fixture(); f.prove.mockReturnValue(false); await f.service.authenticated(f.event);
    expect(f.recover).not.toHaveBeenCalled();
    const next = fixture(); next.prove.mockImplementation(() => { next.domainFor.mockReturnValue('different'); return true; });
    await next.service.authenticated(next.event); expect(next.recover).not.toHaveBeenCalled();
  });
  it('keeps a live authorization guard throughout asynchronous recovery', async () => {
    const f = fixture(); f.recover.mockImplementation(async (_id, _request, authorization) => {
      f.domainFor.mockReturnValue('changed'); expect(authorization.stillAllowed()).toBe(false);
      return { ok: false };
    });
    await f.service.authenticated(f.event); expect(f.notify).toHaveBeenCalledWith(f.event, 0, 1);
  });
  it('does not claim dispatch uncertainty as a resumed request or repeat its attempt', async () => {
    const f = fixture(); f.recover.mockImplementation(async (_id, request) => {
      f.record.recovery = { requestId: request.requestId, mode: 'fresh', turnId: 'r', sessionId: 's', state: 'dispatch_unknown' };
      return { ok: true, state: 'dispatch_unknown' };
    });
    await f.service.authenticated(f.event); await f.service.authenticated(f.event);
    expect(f.recover).toHaveBeenCalledOnce();
    expect(f.notify.mock.calls[0]).toEqual([f.event, 0, 1]);
  });
});
