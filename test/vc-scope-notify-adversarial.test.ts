import './helpers/require-fenced-data-dir.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSyncTsEvalWithRepoImports } from './helpers/ts-runner.js';

const transport = vi.hoisted(() => ({
  bot: undefined as any,
  dm: vi.fn(),
  automate: vi.fn(),
  missing: [] as string[],
  replies: [] as Array<() => Promise<Response>>,
}));

vi.mock('node:fs', async importOriginal => ({ ...(await importOriginal() as object) }));

vi.mock('../src/bot-registry.js', async importOriginal => ({
  ...(await importOriginal() as object),
  getBot: () => transport.bot,
}));
vi.mock('../src/im/lark/client.js', async importOriginal => ({
  ...(await importOriginal() as object),
  sendUserMessage: transport.dm,
}));
vi.mock('../src/setup/open-platform-automation.js', async importOriginal => ({
  ...(await importOriginal() as object),
  automateOpenPlatformSetup: transport.automate,
}));

import { config } from '../src/config.js';
import { checkRequiredScopes } from '../src/im/lark/event-dispatcher.js';
import { notifyVcMissingScopesOnce } from '../src/services/vc-scope-notify-store.js';
import { BOTMUX_REQUIRED_SCOPES, VC_MEETING_FEATURE_SCOPES, VC_MEETING_REALTIME_VOICE_SCOPES } from '../src/setup/verify-permissions.js';

const appId = 'cli_vc_adversarial';
const voiceScope = 'vc:meeting.bot.realtime:write';
const allScopes = [...BOTMUX_REQUIRED_SCOPES, ...VC_MEETING_FEATURE_SCOPES, ...VC_MEETING_REALTIME_VOICE_SCOPES].map(scope => scope.name);
const makeBot = (admin = 'ou_admin', brand: 'feishu' | 'lark' = 'feishu') => ({
  config: { larkAppId: appId, larkAppSecret: 'fake-secret', brand, vcMeetingAgent: { enabled: true } },
  resolvedAllowedUsers: [admin],
  botName: 'AdversarialFixture',
});
const deferred = () => {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
};
const scopeResponse = (missing: readonly string[]) => Response.json({ code: 0, data: { app: {
  scopes: allScopes.filter(scope => !missing.includes(scope)).map(scope => ({ scope, token_types: ['tenant', 'user'] })),
} } });

describe('independent VC notification adversarial boundaries', () => {
  let dataDir: string;
  let originalDataDir: string;
  const markerPath = () => join(dataDir, `vc-scope-notified-${appId}.json`);
  const checkStore = (notify: () => Promise<boolean>, missingScopes = [voiceScope]) => notifyVcMissingScopesOnce({
    dataDir, larkAppId: appId, adminOpenId: 'ou_admin', missingScopes, notify,
  });
  const childCheck = (mode: 'normal' | 'crash' = 'normal', scopes = [voiceScope]) => {
    const result = spawnSyncTsEvalWithRepoImports(`
      import { appendFileSync } from 'node:fs';
      import { notifyVcMissingScopesOnce } from './src/services/vc-scope-notify-store.js';
      await notifyVcMissingScopesOnce({
        dataDir: ${JSON.stringify(dataDir)}, larkAppId: ${JSON.stringify(appId)},
        adminOpenId: 'ou_admin', missingScopes: ${JSON.stringify(scopes)},
        notify: async () => {
          appendFileSync(${JSON.stringify(join(dataDir, 'deliveries.log'))}, 'delivered\\n');
          ${mode === 'crash' ? 'process.exit(73);' : 'return true;'}
        },
      });
    `, { encoding: 'utf8', timeout: 10_000, env: process.env });
    expect(result.error).toBeUndefined();
    expect(result.status, String(result.stderr)).toBe(mode === 'crash' ? 73 : 0);
    return result;
  };

  beforeEach(() => {
    dataDir = fs.mkdtempSync(join(tmpdir(), 'vc-adversarial-'));
    originalDataDir = config.session.dataDir;
    config.session.dataDir = dataDir;
    transport.bot = makeBot();
    transport.dm.mockReset().mockResolvedValue('fake-message-id');
    transport.automate.mockReset().mockResolvedValue({ ok: false, reason: 'invalid_session' });
    transport.missing = [voiceScope];
    transport.replies = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (String(url).includes('tenant_access_token')) return Response.json({ code: 0, tenant_access_token: 'fake-token' });
      const nextReply = transport.replies.shift();
      return nextReply ? nextReply() : scopeResponse(transport.missing);
    }));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    config.session.dataDir = originalDataDir;
    fs.rmSync(dataDir, { recursive: true, force: true });
  });

  // Upstream folds a check that starts while another check of the same app is
  // still running into that check (#3416). These cases pin that folding and
  // that the next check after it applies the fresh state exactly once.
  it('folds checks started during an hour-long delivery, then warns a changed administrator once', async () => {
    vi.useFakeTimers();
    const started = deferred();
    const delivery = deferred();
    transport.dm.mockImplementationOnce(async () => { started.resolve(); await delivery.promise; return 'old-admin-message'; });
    const first = checkRequiredScopes(appId);
    await started.promise;
    transport.bot = makeBot('ou_replacement');
    const second = checkRequiredScopes(appId);
    const third = checkRequiredScopes(appId);
    let pendingCalls: number;
    try {
      await vi.advanceTimersByTimeAsync(60 * 60 * 1_000);
      pendingCalls = transport.dm.mock.calls.length;
    } finally {
      delivery.resolve();
      await Promise.all([first, second, third]);
    }
    expect(pendingCalls).toBe(1);
    expect(transport.dm.mock.calls.map(call => call[1])).toEqual(['ou_admin']);
    await checkRequiredScopes(appId);
    await checkRequiredScopes(appId);
    expect(transport.dm.mock.calls.map(call => call[1])).toEqual(['ou_admin', 'ou_replacement']);
    const record = JSON.parse(fs.readFileSync(markerPath(), 'utf8'));
    expect(JSON.parse(record.fingerprint)).toEqual(['ou_replacement', [voiceScope]]);
  });

  it('folds a healthy check started during a long delivery; the next healthy check clears and a later regression warns', async () => {
    vi.useFakeTimers();
    const started = deferred();
    const delivery = deferred();
    transport.dm.mockImplementationOnce(async () => { started.resolve(); await delivery.promise; return 'late-message'; });
    const first = checkRequiredScopes(appId);
    await started.promise;
    transport.missing = [];
    const healthy = checkRequiredScopes(appId);
    try {
      await vi.advanceTimersByTimeAsync(60 * 60 * 1_000);
      expect(transport.dm).toHaveBeenCalledTimes(1);
    } finally {
      delivery.resolve();
      await Promise.all([first, healthy]);
    }
    // The folded healthy check observed nothing, so the delivered warning stays recorded.
    expect(fs.existsSync(markerPath())).toBe(true);
    await checkRequiredScopes(appId);
    expect(fs.existsSync(markerPath())).toBe(false);
    transport.missing = [voiceScope];
    await checkRequiredScopes(appId);
    expect(transport.dm).toHaveBeenCalledTimes(2);
  });

  it('does not lose the next regression when a healthy check was folded into an older missing-scope check', async () => {
    await checkRequiredScopes(appId);
    const snapshotStarted = deferred();
    const snapshotRelease = deferred();
    transport.replies.push(async () => {
      snapshotStarted.resolve();
      await snapshotRelease.promise;
      return scopeResponse([voiceScope]);
    });
    const stale = checkRequiredScopes(appId);
    await snapshotStarted.promise;
    transport.missing = [];
    try {
      await checkRequiredScopes(appId);
    } finally {
      snapshotRelease.resolve();
      await stale;
    }
    await checkRequiredScopes(appId);
    expect(fs.existsSync(markerPath())).toBe(false);
    const beforeRegression = transport.dm.mock.calls.length;
    transport.missing = [voiceScope];
    await checkRequiredScopes(appId);
    const regressionDeliveries = transport.dm.mock.calls.length - beforeRegression;
    console.log('stale-scope sequence', { beforeRegression, regressionDeliveries });
    expect(regressionDeliveries).toBe(1);
  });

  it('does not roll back the new administrator record when an old bot snapshot finishes later', async () => {
    const snapshotStarted = deferred();
    const snapshotRelease = deferred();
    transport.replies.push(async () => {
      snapshotStarted.resolve();
      await snapshotRelease.promise;
      return scopeResponse([voiceScope]);
    });
    const oldAdmin = checkRequiredScopes(appId);
    await snapshotStarted.promise;
    transport.bot = makeBot('ou_replacement');
    try {
      await checkRequiredScopes(appId);
    } finally {
      snapshotRelease.resolve();
      await oldAdmin;
    }
    await checkRequiredScopes(appId);
    const recipients = transport.dm.mock.calls.map(call => call[1]);
    console.log('stale-admin sequence', recipients);
    expect(recipients.filter(recipient => recipient === 'ou_replacement')).toHaveLength(1);
  });

  it.each(['rejected fetch', 'inconclusive scopes'])('keeps an older conclusive observation after a newer %s', async failure => {
    const snapshotStarted = deferred();
    const snapshotRelease = deferred();
    transport.replies.push(async () => {
      snapshotStarted.resolve();
      await snapshotRelease.promise;
      return scopeResponse([voiceScope]);
    });
    const useful = checkRequiredScopes(appId);
    await snapshotStarted.promise;
    transport.replies.push(async () => {
      if (failure === 'rejected fetch') throw new Error('injected fetch failure');
      return Response.json({ code: 0, data: { app: { scopes: [] } } });
    });
    try {
      await checkRequiredScopes(appId);
      expect(transport.dm).not.toHaveBeenCalled();
    } finally {
      snapshotRelease.resolve();
      await useful;
    }
    expect(transport.dm).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(markerPath())).toBe(true);
  });

  it('folds a newer check into a running one, then reports the newer missing scope on the next check', async () => {
    const snapshotStarted = deferred();
    const snapshotRelease = deferred();
    transport.replies.push(async () => {
      snapshotStarted.resolve();
      await snapshotRelease.promise;
      return scopeResponse([voiceScope]);
    });
    const oldCheck = checkRequiredScopes(appId);
    await snapshotStarted.promise;
    const newerMissingScope = VC_MEETING_FEATURE_SCOPES[0]!.name;
    transport.missing = [newerMissingScope];
    // Folded: returns without its own scope read while the first check runs.
    await checkRequiredScopes(appId);
    expect(transport.dm).not.toHaveBeenCalled();
    snapshotRelease.resolve();
    await oldCheck;
    await checkRequiredScopes(appId);
    await checkRequiredScopes(appId);
    const sentScopes = transport.dm.mock.calls.map(call => String(call[2]).includes(voiceScope) ? 'old' : 'new');
    console.log('folded-check sequence', sentScopes);
    expect(sentScopes).toEqual(['old', 'new']);
  });

  it('does not suppress the next real regression after a transient marker-clear failure', async () => {
    await checkRequiredScopes(appId);
    const originalRemove = fs.rmSync;
    const failedClear = vi.spyOn(fs, 'rmSync').mockImplementation(((path: any, ...options: any[]) => {
      if (String(path) === markerPath()) throw Object.assign(new Error('injected marker deletion denied'), { code: 'EACCES' });
      return (originalRemove as any)(path, ...options);
    }) as typeof fs.rmSync);
    transport.missing = [];
    try {
      await checkRequiredScopes(appId);
    } finally {
      failedClear.mockRestore();
    }
    expect(fs.existsSync(markerPath())).toBe(true);
    transport.missing = [voiceScope];
    await checkRequiredScopes(appId);
    expect(transport.dm).toHaveBeenCalledTimes(2);
  });

  it('still attempts a warning when the dedup record is unreadable as a directory', async () => {
    fs.mkdirSync(markerPath());
    await checkRequiredScopes(appId);
    await checkRequiredScopes(appId);
    expect(transport.dm.mock.calls.length).toBeGreaterThan(0);
  });

  it('still attempts a warning when the dedup record read fails with EACCES', async () => {
    const originalRead = fs.readFileSync;
    vi.spyOn(fs, 'readFileSync').mockImplementation(((path: any, ...options: any[]) => {
      if (String(path) === markerPath()) throw Object.assign(new Error('injected permission denied'), { code: 'EACCES' });
      return (originalRead as any)(path, ...options);
    }) as typeof fs.readFileSync);
    await checkRequiredScopes(appId);
    await checkRequiredScopes(appId);
    expect(transport.dm.mock.calls.length).toBeGreaterThan(0);
  });

  it('preserves the previous marker after a partial temporary write and retries once in a fresh process', async () => {
    const previousScopes = ['vc:previous-scope'];
    await checkStore(async () => true, previousScopes);
    const previousMarker = fs.readFileSync(markerPath(), 'utf8');
    const originalWrite = fs.writeFileSync;
    let injected = false;
    const partialWrite = vi.spyOn(fs, 'writeFileSync').mockImplementation(((file: any, data: any, ...options: any[]) => {
      if (!injected && typeof file === 'number') {
        injected = true;
        (originalWrite as any)(file, String(data).slice(0, 12), ...options);
        throw Object.assign(new Error('injected disk full after partial write'), { code: 'ENOSPC' });
      }
      return (originalWrite as any)(file, data, ...options);
    }) as typeof fs.writeFileSync);
    try {
      await expect(checkStore(async () => {
        fs.appendFileSync(join(dataDir, 'deliveries.log'), 'delivered\n');
        return true;
      })).rejects.toMatchObject({ code: 'ENOSPC' });
    } finally {
      partialWrite.mockRestore();
    }
    expect(injected).toBe(true);
    expect(fs.readFileSync(markerPath(), 'utf8')).toBe(previousMarker);
    expect(fs.readdirSync(dataDir).filter(name => name.endsWith('.tmp'))).toEqual([]);
    childCheck();
    childCheck();
    expect(fs.readFileSync(join(dataDir, 'deliveries.log'), 'utf8').trim().split('\n')).toHaveLength(2);
    expect(JSON.parse(JSON.parse(fs.readFileSync(markerPath(), 'utf8')).fingerprint)).toEqual(['ou_admin', [voiceScope]]);
  });

  it('demonstrates the at-least-once delivery window by exiting the sender before recording, then restarting twice', () => {
    childCheck('crash');
    expect(fs.existsSync(markerPath())).toBe(false);
    childCheck();
    childCheck();
    expect(fs.readFileSync(join(dataDir, 'deliveries.log'), 'utf8').trim().split('\n')).toHaveLength(2);
  });

  it('retains a committed marker when the post-rename directory fsync fails, without repeating on restart', async () => {
    if (process.platform === 'win32') return;
    const originalSync = fs.fsyncSync;
    let syncCalls = 0;
    const failDirectorySync = vi.spyOn(fs, 'fsyncSync').mockImplementation(descriptor => {
      syncCalls += 1;
      if (syncCalls === 2) throw Object.assign(new Error('injected directory fsync failure'), { code: 'EIO' });
      return originalSync(descriptor);
    });
    try {
      await expect(checkStore(async () => {
        fs.appendFileSync(join(dataDir, 'deliveries.log'), 'delivered\n');
        return true;
      })).rejects.toMatchObject({ code: 'EIO' });
    } finally {
      failDirectorySync.mockRestore();
    }
    expect(syncCalls).toBe(2);
    expect(fs.existsSync(markerPath())).toBe(true);
    childCheck();
    expect(fs.readFileSync(join(dataDir, 'deliveries.log'), 'utf8')).toBe('delivered\n');
  });

  // Lark 开发者后台没有实时语音权限；realtimeVoice 不配（默认开启）正是 Lark 用户实际拿到的配置。
  // fixture 已授予全部核心权限，所以这里的私信只可能来自 VC 体检。
  const vcDms = () => transport.dm.mock.calls;

  it('does not ask a Lark admin to enable the realtime voice scope, which Lark does not offer', async () => {
    transport.bot = makeBot('ou_admin', 'lark');
    await checkRequiredScopes(appId);
    expect(vcDms()).toEqual([]);
  });

  it('still warns a Lark admin about the VC scopes Lark does offer, without listing realtime voice', async () => {
    transport.bot = makeBot('ou_admin', 'lark');
    transport.missing = ['vc:meeting.bot.join:write', voiceScope];
    await checkRequiredScopes(appId);
    expect(vcDms()).toHaveLength(1);
    expect(String(vcDms()[0][2])).toContain('vc:meeting.bot.join:write');
    expect(String(vcDms()[0][2])).not.toContain(voiceScope);
  });

  it('keeps requiring the realtime voice scope for Feishu bots', async () => {
    await checkRequiredScopes(appId);
    expect(vcDms()).toHaveLength(1);
    expect(String(vcDms()[0][2])).toContain(voiceScope);
  });
});
