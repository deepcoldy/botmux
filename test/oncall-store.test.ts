/**
 * Unit tests for default-oncall persistence semantics.
 *
 * Run: pnpm vitest run test/oncall-store.test.ts
 */
import { promises as fsp, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('@larksuiteoapi/node-sdk', () => {
  class FakeClient {
    opts: Record<string, unknown>;
    constructor(opts: Record<string, unknown>) {
      this.opts = opts;
    }
  }
  return { Client: FakeClient };
});

import * as registry from '../src/bot-registry.js';
import * as managedDirs from '../src/services/managed-directory-retention.js';
import * as store from '../src/services/oncall-store.js';
import { FileLockTimeoutError } from '../src/utils/file-lock.js';

async function freshModules() {
  registry.__testOnly_resetBotRegistry();
  return { registry, store };
}

describe('default-oncall store persistence', () => {
  let configPath: string;

  beforeEach(() => {
    registry.__testOnly_resetBotRegistry();
    vi.useFakeTimers();
    const dir = mkdtempSync(join(tmpdir(), 'botmux-oncall-store-'));
    configPath = join(dir, 'bots.json');
    vi.stubEnv('BOTS_CONFIG', configPath);
  });

  afterEach(() => {
    rmSync(dirname(configPath), { recursive: true, force: true });
    vi.restoreAllMocks();
    registry.__testOnly_resetBotRegistry();
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });

  function writeConfig(entry: Record<string, unknown> = {}) {
    writeFileSync(configPath, JSON.stringify([{
      larkAppId: 'app_default',
      larkAppSecret: 'secret',
      cliId: 'claude-code',
      ...entry,
    }], null, 2), 'utf-8');
  }

  function readConfig(): any {
    return JSON.parse(readFileSync(configPath, 'utf-8'))[0];
  }

  const saveFilter = (pattern?: string, enabled?: boolean, dir = '/trace') =>
    store.setOncallTraceSettings('app_default', dir, 0, () => true, undefined, undefined, undefined, pattern, enabled);

  it('persists trace-only settings without a binding, a working directory or access to Oncall prompts', async () => {
    writeConfig();
    registry.loadBotConfigs().forEach(registry.registerBot);
    const live = registry.getBot('app_default').config;
    const saved = await saveFilter('  ^infra-告警  ', true);
    expect(saved).toEqual({
      enabled: false, workingDir: '', since: Date.now(), traceDir: '/trace',
      traceGroupNameRegex: '^infra-告警', traceGroupNameRegexEnabled: true,
    });
    expect(live.defaultOncall).toEqual(saved);
    expect(registry.loadBotConfigs()[0].defaultOncall).toEqual(saved);
    expect(await store.ensureDefaultOncallBound('app_default', 'oc_new', 'group')).toBeUndefined();
    expect(registry.findOncallChat('app_default', 'oc_new')).toBeUndefined();
    expect(readConfig()).not.toHaveProperty('oncallChats');
    const { prompts, revision } = store.getOncallTracePrompts('app_default');
    await expect(store.setOncallTracePrompts('app_default', prompts, revision, () => true)).rejects.toThrow('oncall_required');
    vi.advanceTimersByTime(1000);
    await saveFilter(undefined, undefined, '');
    expect(readConfig().defaultOncall).not.toHaveProperty('traceDir');
    expect(await saveFilter()).toEqual(saved);
    await saveFilter(undefined, false);
    for (const mode of ['default', 'oncall', 'off'] as const) {
      await store.setWorkingDirMode('app_default', mode, '/repo');
      expect(live.defaultOncall).toMatchObject({ enabled: mode === 'oncall',
        traceGroupNameRegex: '^infra-告警', traceGroupNameRegexEnabled: false });
    }
    await store.updateBotDefaultOncall('app_default', { enabled: false, workingDir: '' });
    expect(registry.loadBotConfigs()[0].defaultOncall).toMatchObject({
      traceGroupNameRegex: '^infra-告警', traceGroupNameRegexEnabled: false,
    });
    await saveFilter('   ', false);
    expect(readConfig().defaultOncall).not.toHaveProperty('traceGroupNameRegex');
  });

  it('rejects invalid, missing and unsafe filters atomically and never restores one from disk', async () => {
    const prior = { enabled: false, workingDir: '/saved', since: 12 };
    writeConfig({ defaultOncall: prior });
    registry.loadBotConfigs().forEach(registry.registerBot);
    for (const pattern of [undefined, '   ', '(', '(a+)+$', 'x'.repeat(257)]) {
      await expect(saveFilter(pattern, true)).rejects.toThrow('invalid_trace_group_regex');
    }
    await expect(saveFilter('([a-z]+)+', false)).rejects.toThrow('invalid_trace_group_regex');
    expect(readConfig().defaultOncall).toEqual(prior);
    expect(registry.getBot('app_default').config.defaultOncall).toEqual(prior);
    writeConfig({ defaultOncall: { ...prior, traceDir: '/trace', traceGroupNameRegex: '(a+)+$', traceGroupNameRegexEnabled: true } });
    expect(registry.loadBotConfigs()[0].defaultOncall?.traceGroupNameRegex).toBeUndefined();
  });

  it('persists, validates and preserves traceScope and traceIncludePrivate across writes and reloads', async () => {
    writeConfig();
    registry.loadBotConfigs().forEach(registry.registerBot);
    const live = registry.getBot('app_default').config;
    await expect(store.setOncallTraceSettings('app_default', '/trace', 0, () => true, undefined, undefined, undefined, undefined, undefined, 'bogus' as any))
      .rejects.toThrow('invalid_trace_scope');
    await expect(store.setOncallTraceSettings('app_default', '/trace', 0, () => true, undefined, undefined, undefined, undefined, undefined, 'all_chats', 'yes' as any))
      .rejects.toThrow('invalid_trace_include_private');
    await expect(store.setOncallTraceSettings('app_default', '/trace', 0, () => true, undefined, undefined, undefined, undefined, undefined, 'group_regex'))
      .rejects.toThrow('invalid_trace_group_regex');
    expect(await store.updateBotDefaultOncall('app_default', { enabled: false, workingDir: '', traceScope: 'bad' as any }))
      .toEqual({ ok: false, reason: 'invalid_trace_scope' });
    expect(await store.setWorkingDirMode('app_default', 'default', '/repo', false, undefined, undefined, undefined, undefined, 'bad' as any))
      .toEqual({ ok: false, reason: 'invalid_trace_scope' });

    const saved = await store.setOncallTraceSettings('app_default', '/trace', 0, () => true, undefined, undefined, undefined, undefined, undefined, 'all_chats', true);
    expect(saved).toMatchObject({ enabled: false, traceDir: '/trace', traceScope: 'all_chats', traceIncludePrivate: true });
    expect(registry.loadBotConfigs()[0].defaultOncall).toMatchObject({ traceScope: 'all_chats', traceIncludePrivate: true });

    for (const mode of ['default', 'oncall', 'off'] as const) {
      await store.setWorkingDirMode('app_default', mode, '/repo');
      expect(live.defaultOncall).toMatchObject({ enabled: mode === 'oncall', traceScope: 'all_chats', traceIncludePrivate: true });
    }
    await store.updateBotDefaultOncall('app_default', { enabled: false, workingDir: '', traceScope: 'oncall_only', traceIncludePrivate: false });
    expect(registry.loadBotConfigs()[0].defaultOncall).toMatchObject({ traceScope: 'oncall_only', traceIncludePrivate: false });

    // Legacy regex-only toggle keeps an explicit oncall_only traceScope from shadowing it.
    await saveFilter('^ops', true);
    expect(live.defaultOncall).toMatchObject({ traceScope: 'group_regex', traceGroupNameRegex: '^ops', traceGroupNameRegexEnabled: true });

    // Hand-edited invalid traceScope/traceIncludePrivate fail closed without falling back to legacy flags.
    writeConfig({
      defaultOncall: {
        enabled: false, workingDir: '', since: 1, traceDir: '/trace',
        traceScope: 'everywhere', traceGroupNameRegexEnabled: true, traceGroupNameRegex: '^ops', traceIncludePrivate: true,
      },
    });
    const reparsed = registry.loadBotConfigs()[0].defaultOncall;
    expect(reparsed).not.toHaveProperty('traceScope');
    expect(reparsed).not.toHaveProperty('traceGroupNameRegexEnabled');
    expect(reparsed).not.toHaveProperty('traceIncludePrivate');
    expect(reparsed?.traceScopeInvalid).toBe(true);
    // Saving with traceDir without repairing the invalid scope fails loudly.
    await expect(store.setOncallTraceSettings('app_default', '/trace', 0, () => true))
      .rejects.toThrow('invalid_trace_scope');
    // Repairing with a valid scope clears traceScopeInvalid and derives the legacy boolean.
    const repaired = await store.setOncallTraceSettings('app_default', '/trace', 0, () => true, undefined, undefined, undefined, undefined, undefined, 'all_chats', true);
    expect(repaired).toMatchObject({ traceScope: 'all_chats', traceGroupNameRegexEnabled: false, traceIncludePrivate: true });
    expect(repaired).not.toHaveProperty('traceScopeInvalid');

    // Conflicting traceScope and traceGroupNameRegexEnabled are rejected.
    await expect(store.setOncallTraceSettings('app_default', '/trace', 0, () => true, undefined, undefined, undefined, '^ops', false, 'group_regex'))
      .rejects.toThrow('conflicting_trace_scope');
    await expect(store.setOncallTraceSettings('app_default', '/trace', 0, () => true, undefined, undefined, undefined, '^ops', true, 'all_chats'))
      .rejects.toThrow('conflicting_trace_scope');
    await expect(store.setOncallTraceSettings('app_default', '/trace', 0, () => true, undefined, undefined, undefined, '^ops', true, 'oncall_only'))
      .rejects.toThrow('conflicting_trace_scope');

    // Legacy client operating on all_chats narrows to group_regex or oncall_only instead of staying all_chats.
    await saveFilter('^ops', true);
    expect(live.defaultOncall).toMatchObject({ traceScope: 'group_regex', traceGroupNameRegexEnabled: true });
    await store.setOncallTraceSettings('app_default', '/trace', 0, () => true, undefined, undefined, undefined, undefined, undefined, 'all_chats');
    await saveFilter(undefined, false);
    expect(live.defaultOncall).toMatchObject({ traceScope: 'oncall_only', traceGroupNameRegexEnabled: false });

    // updateBotDefaultOncall and setWorkingDirMode enforce group_regex regex completeness.
    writeConfig({ defaultOncall: { enabled: false, workingDir: '', since: 1, traceDir: '/trace', traceScope: 'oncall_only' } });
    registry.loadBotConfigs().forEach(registry.registerBot);
    expect(await store.updateBotDefaultOncall('app_default', { enabled: false, workingDir: '', traceScope: 'group_regex' }))
      .toEqual({ ok: false, reason: 'invalid_trace_group_regex' });
    expect(await store.setWorkingDirMode('app_default', 'default', '/repo', false, undefined, undefined, undefined, undefined, 'group_regex'))
      .toEqual({ ok: false, reason: 'invalid_trace_group_regex' });
    expect(readConfig().defaultOncall).toMatchObject({ traceScope: 'oncall_only' });
  });

  it('updates only trace settings without advancing the group cutoff or applying a stale owner edit', async () => {
    const prior = { enabled: true, workingDir: '/repo', since: 123 };
    writeConfig({ defaultOncall: prior });
    registry.loadBotConfigs().forEach(registry.registerBot);
    await store.setOncallTraceSettings('app_default', '/trace', 30, () => true, true);
    const next = { ...prior, traceBytedcli: true, traceDir: '/trace', traceRetentionDays: 30 };
    expect(readConfig().defaultOncall).toEqual(next);
    expect(registry.loadBotConfigs()[0].defaultOncall).toEqual(next);
    let checks = 0;
    await expect(store.setOncallTraceSettings('app_default', '', 0, () => ++checks === 1)).rejects.toThrow();
    expect(registry.getBot('app_default').config.defaultOncall).toEqual(next);
    expect(readConfig().defaultOncall).toEqual(next);
    await store.setOncallTraceSettings('app_default', '', 0, () => true, false);
    expect(readConfig().defaultOncall).toEqual(prior);
  });

  it('requires explicit thread followup opt-in and preserves preferences across older writes', async () => {
    const prior = { enabled: true, workingDir: '/repo', since: 123, traceDir: '/trace' };
    writeConfig({ defaultOncall: prior });
    registry.loadBotConfigs().forEach(registry.registerBot);
    const live = registry.getBot('app_default').config;
    expect(live.defaultOncall?.traceThreadFollowup).toBeUndefined();
    const save = (settings: unknown) => store.setOncallTraceSettings('app_default', '/trace', 0, () => true, undefined, settings);
    for (const invalid of [{ enabled: 'true' }, { enabled: true, delayHours: 1.5 },
      { enabled: true, maxMessages: 0 }, { enabled: true, maxBytes: 2 ** 24 }, { enabled: true, typo: 1 }]) {
      await expect(save(invalid)).rejects.toThrow('invalid_trace_thread_followup');
      expect(readConfig().defaultOncall).toEqual(prior);
    }
    const followup = { enabled: true, delayHours: 12, maxMessages: 20, maxBytes: 4096 };
    await save(followup);
    await save(undefined);
    await store.setWorkingDirMode('app_default', 'oncall', '/repo', false);
    expect(registry.loadBotConfigs()[0].defaultOncall?.traceThreadFollowup).toEqual(followup);
    await save({ enabled: false });
    expect(live.defaultOncall?.traceThreadFollowup?.enabled).toBe(false);
    writeConfig({ defaultOncall: { ...prior, traceThreadFollowup: { enabled: true, maxMessages: -1 } } });
    expect(registry.loadBotConfigs()[0].defaultOncall?.traceThreadFollowup).toBeUndefined();
  });

  it('keeps flat group opt-in independent of thread preferences across legacy updates', async () => {
    const prior = { enabled: true, workingDir: '/repo', since: 123, traceDir: '/trace' };
    writeConfig({ defaultOncall: prior });
    registry.loadBotConfigs().forEach(registry.registerBot);
    const live = registry.getBot('app_default').config;
    expect(live.defaultOncall?.traceChatFollowup).toBeUndefined();
    const save = (chat: unknown) => store.setOncallTraceSettings('app_default', '/trace', 0, () => true, undefined, undefined, chat);
    await expect(save({ enabled: 1 })).rejects.toThrow('invalid_trace_chat_followup');
    expect(readConfig().defaultOncall).toEqual(prior);
    await save({ enabled: true });
    await store.setOncallTraceSettings('app_default', '/trace', 0, () => true, false, { enabled: false });
    await store.setWorkingDirMode('app_default', 'oncall', '/repo', false);
    expect(registry.loadBotConfigs()[0].defaultOncall).toMatchObject({
      traceChatFollowup: { enabled: true, delayHours: 24 }, traceThreadFollowup: { enabled: false },
    });
    await save({ enabled: false });
    expect(live.defaultOncall?.traceChatFollowup?.enabled).toBe(false);
  });

  it('round-trips a trimmed trace directory through old clients, mode changes, and a reload', async () => {
    writeConfig({ defaultOncall: { enabled: true, workingDir: '/repo', since: 1, traceDir: '  ~/old  ', traceBytedcli: true } });
    registry.loadBotConfigs().forEach(registry.registerBot);
    const live = registry.getBot('app_default').config;
    expect(live.defaultOncall?.traceDir).toBe('~/old');
    expect(live.defaultOncall?.traceBytedcli).toBe(true);

    await store.setWorkingDirMode('app_default', 'oncall', '/repo', false, undefined, '  ~/new  ');
    expect(live.defaultOncall?.traceDir).toBe('~/new');
    for (const mode of ['off', 'default', 'oncall'] as const) {
      const result = await store.setWorkingDirMode('app_default', mode, '/repo', false, undefined,
        mode === 'oncall' ? undefined : 'ignored');
      expect(result).toMatchObject({ ok: true, defaultOncall: { enabled: mode === 'oncall', traceDir: '~/new' } });
      expect(readConfig().defaultOncall.traceDir).toBe('~/new');
      expect(live.defaultOncall?.traceDir).toBe('~/new');
      expect(live.defaultOncall?.traceBytedcli).toBe(true);
    }
    expect(registry.loadBotConfigs()[0].defaultOncall?.traceDir).toBe('~/new');
    expect(registry.loadBotConfigs()[0].defaultOncall?.traceBytedcli).toBe(true);
    const cleared = await store.setWorkingDirMode('app_default', 'oncall', '/repo', false, undefined, ' ');
    expect(cleared).toMatchObject({ ok: true });
    expect(cleared.ok && cleared.defaultOncall).not.toHaveProperty('traceDir');
    expect(live.defaultOncall).not.toHaveProperty('traceDir');
    expect(readConfig().defaultOncall).not.toHaveProperty('traceDir');
  });

  it('lets the Dashboard explicitly set and clear traceBytedcli while omitted values preserve it', async () => {
    writeConfig({ defaultOncall: { enabled: true, workingDir: '/repo', since: 1 } });
    registry.loadBotConfigs().forEach(registry.registerBot);
    const live = registry.getBot('app_default').config;

    const on = await store.setWorkingDirMode('app_default', 'oncall', '/repo', false, undefined, '/trace', true);
    expect(on).toMatchObject({ ok: true, defaultOncall: { traceBytedcli: true } });
    expect(live.defaultOncall?.traceBytedcli).toBe(true);
    expect(readConfig().defaultOncall.traceBytedcli).toBe(true);

    // An older caller that omits the flag must not silently turn it off.
    await store.setWorkingDirMode('app_default', 'oncall', '/repo', false, undefined, '/trace');
    expect(live.defaultOncall?.traceBytedcli).toBe(true);

    const off = await store.setWorkingDirMode('app_default', 'oncall', '/repo', false, undefined, '/trace', false);
    expect(off).toMatchObject({ ok: true });
    expect(off.ok && off.defaultOncall).not.toHaveProperty('traceBytedcli');
    expect(live.defaultOncall).not.toHaveProperty('traceBytedcli');
    expect(readConfig().defaultOncall).not.toHaveProperty('traceBytedcli');
  });

  it('applies the same trace directory semantics to legacy default Oncall updates', async () => {
    writeConfig({ defaultOncall: { enabled: true, workingDir: '/repo', since: 1, traceDir: '  ' } });
    registry.loadBotConfigs().forEach(registry.registerBot);
    const live = registry.getBot('app_default').config;
    expect(live.defaultOncall).not.toHaveProperty('traceDir');
    for (const patch of [
      { enabled: true, workingDir: '/repo', traceDir: ' ~/trace ' },
      { enabled: false, workingDir: '', traceDir: '' },
      { enabled: true, workingDir: '/repo' },
    ]) {
      expect(await store.updateBotDefaultOncall('app_default', patch))
        .toMatchObject({ ok: true, defaultOncall: { traceDir: '~/trace' } });
      expect(readConfig().defaultOncall.traceDir).toBe('~/trace');
      expect(live.defaultOncall?.traceDir).toBe('~/trace');
    }
    await store.updateBotDefaultOncall('app_default', { enabled: true, workingDir: '/repo', traceDir: '' });
    expect(readConfig().defaultOncall).not.toHaveProperty('traceDir');
    expect(live.defaultOncall).not.toHaveProperty('traceDir');
  });

  it('stamps since on every enabled save (informational only — no cut-off semantics)', async () => {
    writeConfig({
      defaultOncall: { enabled: true, workingDir: '/old', since: 1_000 },
    });
    const { registry, store } = await freshModules();
    registry.loadBotConfigs().forEach(c => registry.registerBot(c));

    vi.setSystemTime(10_000);
    const r = await store.updateBotDefaultOncall('app_default', {
      enabled: true,
      workingDir: '/new',
    });

    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.defaultOncall).toEqual({
        enabled: true,
        workingDir: '/new',
        since: 10_000,
      });
    }
    expect(readConfig().defaultOncall).toEqual({
      enabled: true,
      workingDir: '/new',
      since: 10_000,
    });
    expect(registry.getBot('app_default').config.defaultOncall?.since).toBe(10_000);
  });

  it('disable with empty workingDir preserves the prior workingDir', async () => {
    // Round-trip case: user toggles off without retyping the path, then toggles
    // back on later — the stored path should still be there. Disable with a
    // non-empty workingDir is treated as an explicit replacement.
    writeConfig({
      defaultOncall: { enabled: true, workingDir: '/repos/payments', since: 5_000 },
    });
    const { registry, store } = await freshModules();
    registry.loadBotConfigs().forEach(c => registry.registerBot(c));

    vi.setSystemTime(20_000);
    const r = await store.updateBotDefaultOncall('app_default', {
      enabled: false,
      workingDir: '',
    });

    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.defaultOncall).toEqual({
        enabled: false,
        workingDir: '/repos/payments',
        since: 5_000, // prior `since` retained when disabling
      });
    }
  });

  it('auto-bind appends oncallChats and autobound list in one persistence flow', async () => {
    writeConfig({
      oncallChats: [{ chatId: 'oc_existing', workingDir: '/existing' }],
      defaultOncallAutoboundChats: ['oc_old'],
    });
    const { registry, store } = await freshModules();
    registry.loadBotConfigs().forEach(c => registry.registerBot(c));

    const r = await store.autoBindOncallFromDefault('app_default', 'oc_new', '/default');

    expect(r).toEqual({
      ok: true,
      created: true,
      entry: { chatId: 'oc_new', workingDir: '/default' },
    });
    expect(readConfig().oncallChats).toEqual([
      { chatId: 'oc_existing', workingDir: '/existing' },
      { chatId: 'oc_new', workingDir: '/default' },
    ]);
    expect(readConfig().defaultOncallAutoboundChats).toEqual(['oc_old', 'oc_new']);
    expect(registry.getBot('app_default').config.oncallChats).toContainEqual({
      chatId: 'oc_new',
      workingDir: '/default',
    });
    expect(registry.getBot('app_default').config.defaultOncallAutoboundChats).toEqual(['oc_old', 'oc_new']);
  });

  it('manual bindOncall does not mark chat as default-autobound', async () => {
    writeConfig({ defaultOncallAutoboundChats: ['oc_old'] });
    const { registry, store } = await freshModules();
    registry.loadBotConfigs().forEach(c => registry.registerBot(c));

    const r = await store.bindOncall('app_default', 'oc_manual', '/manual');

    expect(r.ok).toBe(true);
    expect(readConfig().oncallChats).toEqual([{ chatId: 'oc_manual', workingDir: '/manual' }]);
    expect(readConfig().defaultOncallAutoboundChats).toEqual(['oc_old']);
    expect(registry.getBot('app_default').config.defaultOncallAutoboundChats).toEqual(['oc_old']);
  });

  it('unbindOncall writes a tombstone even when the chat was never bound', async () => {
    // Tombstone for the "user-manually-fiddled" edge case: a user manually
    // unbinds a chat that defaults never reached — without the tombstone, the
    // judge would later see firstSeenAt > since with no binding and re-bind.
    writeConfig({});
    const { registry, store } = await freshModules();
    registry.loadBotConfigs().forEach(c => registry.registerBot(c));

    const r = await store.unbindOncall('app_default', 'oc_phantom');

    expect(r.ok).toBe(true);
    if (r.ok) expect(r.wasBound).toBe(false);
    expect(readConfig().defaultOncallAutoboundChats).toEqual(['oc_phantom']);
    expect(registry.getBot('app_default').config.defaultOncallAutoboundChats).toEqual(['oc_phantom']);
  });

  it('unbindOncall removes binding AND writes tombstone for a previously bound chat', async () => {
    writeConfig({
      oncallChats: [{ chatId: 'oc_real', workingDir: '/foo' }],
    });
    const { registry, store } = await freshModules();
    registry.loadBotConfigs().forEach(c => registry.registerBot(c));

    const r = await store.unbindOncall('app_default', 'oc_real');

    expect(r.ok).toBe(true);
    if (r.ok) expect(r.wasBound).toBe(true);
    expect(readConfig().oncallChats).toEqual([]);
    expect(readConfig().defaultOncallAutoboundChats).toEqual(['oc_real']);
  });

  it('autoBindOncallFromDefault skips when chat is already in tombstone (race protection)', async () => {
    // Codex r2 #1: daemon's in-memory tombstone check is a fast path; if a
    // concurrent unbind wrote the tombstone between fast-path read and lock
    // acquisition, the lock-internal authoritative re-check must skip the
    // bind. Without this gate, default would re-bind a chat the user just
    // opted out of.
    writeConfig({ defaultOncallAutoboundChats: ['oc_just_unbound'] });
    const { registry, store } = await freshModules();
    registry.loadBotConfigs().forEach(c => registry.registerBot(c));

    const r = await store.autoBindOncallFromDefault('app_default', 'oc_just_unbound', '/default');

    expect(r.ok).toBe(true);
    if (r.ok && 'skipped' in r) expect(r.skipped).toBe('tombstoned');
    // No oncall binding written, tombstone preserved
    expect(readConfig().oncallChats ?? []).toEqual([]);
    expect(readConfig().defaultOncallAutoboundChats).toEqual(['oc_just_unbound']);
  });

  it('autoBindOncallFromDefault skips when chat already has an existing binding (race protection)', async () => {
    // Another race winner — concurrent manual /oncall bind or sibling
    // daemon's autoBind landed first. We must not overwrite the existing
    // binding's workingDir with our default.
    writeConfig({
      oncallChats: [{ chatId: 'oc_taken', workingDir: '/manual' }],
    });
    const { registry, store } = await freshModules();
    registry.loadBotConfigs().forEach(c => registry.registerBot(c));

    const r = await store.autoBindOncallFromDefault('app_default', 'oc_taken', '/default');

    expect(r.ok).toBe(true);
    if (r.ok && 'skipped' in r) expect(r.skipped).toBe('already_bound');
    expect(readConfig().oncallChats).toEqual([{ chatId: 'oc_taken', workingDir: '/manual' }]);
    expect(readConfig().defaultOncallAutoboundChats ?? []).toEqual([]);
  });

  it('concurrent autoBind from same process serializes without losing writes', async () => {
    // Promise.all of 5 auto-binds. Each must land in oncallChats AND the
    // tombstone list. Without the lock, a read-modify-write race would drop
    // some entries; with it, all 5 are present.
    writeConfig({});
    // Use real timers — the lock's setTimeout retry path would deadlock under
    // fake timers if any concurrent call had to wait.
    vi.useRealTimers();
    const { registry, store } = await freshModules();
    registry.loadBotConfigs().forEach(c => registry.registerBot(c));

    const ids = ['oc_a', 'oc_b', 'oc_c', 'oc_d', 'oc_e'];
    await Promise.all(ids.map(id => store.autoBindOncallFromDefault('app_default', id, '/d')));

    const persisted = readConfig();
    const chatIds = (persisted.oncallChats ?? []).map((c: any) => c.chatId).sort();
    expect(chatIds).toEqual(ids.slice().sort());
    expect((persisted.defaultOncallAutoboundChats ?? []).slice().sort()).toEqual(ids.slice().sort());
  });

  // ── getBotDefaultOncall: 当前绑定数 ≠ 自动绑定过的累计列表（Dashboard 名字行计数） ──
  it('getBotDefaultOncall reports the live binding count apart from the autobound tombstone list', async () => {
    writeConfig({
      oncallChats: [
        { chatId: 'oc_auto_a', workingDir: '/repos/oncall' },
        { chatId: 'oc_auto_b', workingDir: '/repos/oncall' },
        { chatId: 'oc_manual', workingDir: '/repos/manual' },
      ],
      defaultOncallAutoboundChats: ['oc_auto_a', 'oc_auto_b'],
      defaultOncall: { enabled: true, workingDir: '/repos/oncall', since: 5_000 },
    });
    const { registry, store } = await freshModules();
    registry.loadBotConfigs().forEach(c => registry.registerBot(c));

    const before = store.getBotDefaultOncall('app_default');
    expect(before.oncallChatCount).toBe(3);
    expect(before.autoboundChats).toHaveLength(2);

    // /oncall unbind 和切出 oncall 模式都只让当前绑定变少；累计列表一个不减。
    expect((await store.unbindOncall('app_default', 'oc_auto_a')).ok).toBe(true);
    expect((await store.setWorkingDirMode('app_default', 'off', '')).ok).toBe(true);

    const after = store.getBotDefaultOncall('app_default');
    expect(after.oncallChatCount).toBe(1); // 只剩手动绑定的 oc_manual
    expect(after.autoboundChats.slice().sort()).toEqual(['oc_auto_a', 'oc_auto_b']);
  });

  it('getBotDefaultOncall counts bindings another process wrote to bots.json', async () => {
    writeConfig({ defaultOncallAutoboundChats: ['oc_old'] });
    const { registry, store } = await freshModules();
    registry.loadBotConfigs().forEach(c => registry.registerBot(c));
    expect(store.getBotDefaultOncall('app_default').oncallChatCount).toBe(0);

    // e.g. `botmux create-group --working-dir` binds from its own one-shot process.
    writeConfig({
      defaultOncallAutoboundChats: ['oc_old'],
      oncallChats: [{ chatId: 'oc_new_group', workingDir: '/repos/x' }],
    });
    utimesSync(configPath, 1_000_000, 1_000_000); // distinct mtime regardless of fs timestamp granularity
    expect(store.getBotDefaultOncall('app_default').oncallChatCount).toBe(1);
  });

  // ── setWorkingDirMode: dashboard 三态互斥写盘 (PR #311 Codex review) ──────────
  it('setWorkingDirMode oncall enables defaultOncall AND clears defaultWorkingDir in one write', async () => {
    writeConfig({ defaultWorkingDir: '/prev-default' }); // start in "default" mode
    const { registry, store } = await freshModules();
    registry.loadBotConfigs().forEach(c => registry.registerBot(c));

    vi.setSystemTime(30_000);
    const r = await store.setWorkingDirMode('app_default', 'oncall', '/repos/oncall');

    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.defaultOncall).toEqual({ enabled: true, workingDir: '/repos/oncall', since: 30_000 });
      expect(r.defaultWorkingDir).toBeNull();
    }
    const persisted = readConfig();
    expect(persisted.defaultOncall).toEqual({ enabled: true, workingDir: '/repos/oncall', since: 30_000 });
    expect(persisted.defaultWorkingDir).toBeUndefined(); // cleared — never enabled-oncall + defaultWorkingDir together
    const cfg = registry.getBot('app_default').config;
    expect(cfg.defaultOncall?.enabled).toBe(true);
    expect(cfg.defaultWorkingDir).toBeUndefined();
  });

  it('setWorkingDirMode default sets defaultWorkingDir AND disables defaultOncall (keeps prior oncall dir)', async () => {
    writeConfig({ defaultOncall: { enabled: true, workingDir: '/repos/oncall', since: 5_000 } }); // start oncall
    const { registry, store } = await freshModules();
    registry.loadBotConfigs().forEach(c => registry.registerBot(c));

    const r = await store.setWorkingDirMode('app_default', 'default', '/repos/dwd');

    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.defaultWorkingDir).toBe('/repos/dwd');
      expect(r.defaultOncall.enabled).toBe(false);
      expect(r.defaultOncall.workingDir).toBe('/repos/oncall'); // prior dir kept for round-trip
    }
    const persisted = readConfig();
    expect(persisted.defaultWorkingDir).toBe('/repos/dwd');
    expect(persisted.defaultOncall.enabled).toBe(false); // disabled — the active state is mutually exclusive
  });

  it('setWorkingDirMode off clears defaultWorkingDir AND disables defaultOncall (cleans up a both-set state)', async () => {
    // Seed the very inconsistent state the race could once produce: enabled
    // defaultOncall + defaultWorkingDir both present. `off` must clean both.
    writeConfig({
      defaultWorkingDir: '/repos/dwd',
      defaultOncall: { enabled: true, workingDir: '/repos/oncall', since: 5_000 },
    });
    const { registry, store } = await freshModules();
    registry.loadBotConfigs().forEach(c => registry.registerBot(c));

    const r = await store.setWorkingDirMode('app_default', 'off', '');

    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.defaultWorkingDir).toBeNull();
      expect(r.defaultOncall.enabled).toBe(false);
    }
    const persisted = readConfig();
    expect(persisted.defaultWorkingDir).toBeUndefined();
    expect(persisted.defaultOncall.enabled).toBe(false);
  });

  // ── setWorkingDirMode: 「仅默认目录」+ 自动创建 worktree 开关 ─────────────────────
  it('setWorkingDirMode default with autoWorktree persists defaultWorkingDirAutoWorktree + syncs in-memory', async () => {
    writeConfig({});
    const { registry, store } = await freshModules();
    registry.loadBotConfigs().forEach(c => registry.registerBot(c));

    const r = await store.setWorkingDirMode('app_default', 'default', '/repos/dwd', true);

    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.defaultWorkingDir).toBe('/repos/dwd');
      expect(r.defaultWorkingDirAutoWorktree).toBe(true);
    }
    expect(readConfig().defaultWorkingDirAutoWorktree).toBe(true);
    expect(registry.getBot('app_default').config.defaultWorkingDirAutoWorktree).toBe(true);
  });

  it('setWorkingDirMode default with autoWorktree=false does NOT persist the flag', async () => {
    writeConfig({ defaultWorkingDir: '/repos/dwd', defaultWorkingDirAutoWorktree: true }); // prior on
    const { registry, store } = await freshModules();
    registry.loadBotConfigs().forEach(c => registry.registerBot(c));

    const r = await store.setWorkingDirMode('app_default', 'default', '/repos/dwd', false);

    expect(r.ok).toBe(true);
    if (r.ok) expect(r.defaultWorkingDirAutoWorktree).toBe(false);
    expect(readConfig().defaultWorkingDirAutoWorktree).toBeUndefined(); // cleared, keeps bots.json clean
    expect(registry.getBot('app_default').config.defaultWorkingDirAutoWorktree).toBeUndefined();
  });

  it('setWorkingDirMode force-clears autoWorktree outside default mode (oncall / off)', async () => {
    writeConfig({ defaultWorkingDir: '/repos/dwd', defaultWorkingDirAutoWorktree: true });
    const { registry, store } = await freshModules();
    registry.loadBotConfigs().forEach(c => registry.registerBot(c));

    // Even if a stale/forged autoWorktree=true rides in with a non-default mode,
    // it must be dropped — the toggle is meaningless without defaultWorkingDir.
    const r = await store.setWorkingDirMode('app_default', 'oncall', '/repos/oncall', true);

    expect(r.ok).toBe(true);
    if (r.ok) expect(r.defaultWorkingDirAutoWorktree).toBe(false);
    expect(readConfig().defaultWorkingDirAutoWorktree).toBeUndefined();
    expect(registry.getBot('app_default').config.defaultWorkingDirAutoWorktree).toBeUndefined();
  });

  // ── setWorkingDirMode: leaving oncall mode releases auto-bound chats ─────────
  it('persists silent worktree creation, preserves it for older callers and mode changes, and reloads it', async () => {
    writeConfig({});
    registry.loadBotConfigs().forEach(c => registry.registerBot(c));
    expect(registry.getBot('app_default').config.defaultWorkingDirAutoWorktreeNotify).toBeUndefined();
    const saved = await store.setWorkingDirMode('app_default', 'default', '/repos/dwd', true, false);
    expect(saved).toMatchObject({ ok: true, defaultWorkingDirAutoWorktreeNotify: false });
    expect(readConfig().defaultWorkingDirAutoWorktreeNotify).toBe(false);
    expect(registry.getBot('app_default').config.defaultWorkingDirAutoWorktreeNotify).toBe(false);
    for (const mode of ['oncall', 'off', 'default'] as const) {
      await store.setWorkingDirMode('app_default', mode, '/repos/changed', true);
      expect(readConfig().defaultWorkingDirAutoWorktreeNotify).toBe(false);
    }
    registry.__testOnly_resetBotRegistry();
    registry.loadBotConfigs().forEach(c => registry.registerBot(c));
    expect(registry.getBot('app_default').config.defaultWorkingDirAutoWorktreeNotify).toBe(false);
    const enabled = await store.setWorkingDirMode('app_default', 'default', '/repos/dwd', true, true);
    expect(enabled).toMatchObject({ ok: true, defaultWorkingDirAutoWorktreeNotify: true });
    expect(readConfig()).not.toHaveProperty('defaultWorkingDirAutoWorktreeNotify');
    expect(registry.getBot('app_default').config.defaultWorkingDirAutoWorktreeNotify).toBeUndefined();
  });

  it('keeps disk and live workspace settings on the latest save when an earlier lock close returns late', async () => {
    writeConfig({});
    registry.loadBotConfigs().forEach(c => registry.registerBot(c));
    let closing!: () => void;
    const lockReleased = new Promise<void>(resolve => { closing = resolve; });
    const open = fsp.open;
    let delayed = false;
    vi.spyOn(fsp, 'open').mockImplementation(async (...args: Parameters<typeof fsp.open>) => {
      const handle = await open(...args);
      if (String(args[0]) === `${configPath}.lock` && args[1] === 'wx' && !delayed) {
        delayed = true;
        const close = handle.close.bind(handle);
        handle.close = async () => {
          await close();
          closing();
          await new Promise<void>(resolve => setTimeout(resolve, 1000));
        };
      }
      return handle;
    });
    const first = store.setWorkingDirMode('app_default', 'default', '/first', true, false);
    await lockReleased;
    const second = await store.setWorkingDirMode('app_default', 'oncall', '/second', false, true);
    expect(second.ok).toBe(true);
    await vi.advanceTimersByTimeAsync(1000);
    expect((await first).ok).toBe(true);
    const live = registry.getBot('app_default').config;
    const saved = readConfig();
    expect(live.defaultWorkingDirAutoWorktreeNotify).toBe(saved.defaultWorkingDirAutoWorktreeNotify);
    expect(live.defaultWorkingDir).toBe(saved.defaultWorkingDir);
    expect(live.defaultWorkingDirAutoWorktree).toBe(saved.defaultWorkingDirAutoWorktree);
    expect(live.defaultOncall).toEqual(saved.defaultOncall);
    expect(live.defaultOncall).toMatchObject({ enabled: true, workingDir: '/second' });
  });

  it('keeps live settings unchanged when persistence fails and can save again', async () => {
    writeConfig({ defaultWorkingDir: '/before', defaultWorkingDirAutoWorktreeNotify: false });
    registry.loadBotConfigs().forEach(c => registry.registerBot(c));
    const before = readConfig();
    const rename = fsp.rename;
    let failed = false;
    vi.spyOn(fsp, 'rename').mockImplementation(async (from, to) => {
      if (String(to) === configPath && !failed) {
        failed = true;
        throw new Error('disk unavailable');
      }
      return rename(from, to);
    });
    await expect(store.setWorkingDirMode('app_default', 'default', '/after', true, true)).rejects.toThrow('disk unavailable');
    expect(readConfig()).toEqual(before);
    expect(registry.getBot('app_default').config).toMatchObject({ defaultWorkingDir: '/before', defaultWorkingDirAutoWorktreeNotify: false });
    vi.mocked(fsp.rename).mockImplementation(rename);
    expect((await store.setWorkingDirMode('app_default', 'default', '/after', true, true)).ok).toBe(true);
    expect(registry.getBot('app_default').config.defaultWorkingDir).toBe('/after');
    expect(registry.getBot('app_default').config.defaultWorkingDirAutoWorktreeNotify).toBeUndefined();
  });

  it('setWorkingDirMode default releases auto-bound chats but keeps manually bound chats', async () => {
    writeConfig({
      oncallChats: [
        { chatId: 'oc_auto', workingDir: '/repos/oncall' },
        { chatId: 'oc_manual', workingDir: '/repos/manual' },
      ],
      defaultOncallAutoboundChats: ['oc_auto'],
      defaultOncall: { enabled: true, workingDir: '/repos/oncall', since: 5_000 },
    });
    const { registry, store } = await freshModules();
    registry.loadBotConfigs().forEach(c => registry.registerBot(c));

    const r = await store.setWorkingDirMode('app_default', 'default', '/repos/dwd');

    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.defaultWorkingDir).toBe('/repos/dwd');
      expect(r.defaultOncall.enabled).toBe(false);
    }
    // Auto-bound chat released; manual binding preserved.
    expect(readConfig().oncallChats).toEqual([{ chatId: 'oc_manual', workingDir: '/repos/manual' }]);
    expect(registry.getBot('app_default').config.oncallChats).toEqual([
      { chatId: 'oc_manual', workingDir: '/repos/manual' },
    ]);
    // Tombstone list stays intact so auto-bind does not re-bind on next enable.
    expect(readConfig().defaultOncallAutoboundChats).toEqual(['oc_auto']);
  });

  it('setWorkingDirMode off releases auto-bound chats and clears defaultWorkingDir', async () => {
    writeConfig({
      oncallChats: [{ chatId: 'oc_auto', workingDir: '/repos/oncall' }],
      defaultOncallAutoboundChats: ['oc_auto'],
      defaultOncall: { enabled: true, workingDir: '/repos/oncall', since: 5_000 },
    });
    const { registry, store } = await freshModules();
    registry.loadBotConfigs().forEach(c => registry.registerBot(c));

    const r = await store.setWorkingDirMode('app_default', 'off', '');

    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.defaultWorkingDir).toBeNull();
      expect(r.defaultOncall.enabled).toBe(false);
    }
    expect(readConfig().oncallChats).toEqual([]);
    expect(registry.getBot('app_default').config.oncallChats).toEqual([]);
    expect(readConfig().defaultOncallAutoboundChats).toEqual(['oc_auto']);
  });

  it('setWorkingDirMode keeps a tombstoned chat that was manually re-bound to another dir', async () => {
    // History: oc_x was unbound (or auto-bound then released) → tombstoned, then
    // the user manually re-bound it to a custom dir. Leaving oncall mode must
    // NOT silently release that explicit binding — tombstone membership alone
    // does not mean "currently auto-bound".
    writeConfig({
      oncallChats: [{ chatId: 'oc_x', workingDir: '/repos/my-custom' }],
      defaultOncallAutoboundChats: ['oc_x'],
      defaultOncall: { enabled: true, workingDir: '/repos/oncall', since: 5_000 },
    });
    const { registry, store } = await freshModules();
    registry.loadBotConfigs().forEach(c => registry.registerBot(c));

    const r = await store.setWorkingDirMode('app_default', 'default', '/repos/dwd');

    expect(r.ok).toBe(true);
    expect(readConfig().oncallChats).toEqual([{ chatId: 'oc_x', workingDir: '/repos/my-custom' }]);
    expect(registry.getBot('app_default').config.oncallChats).toEqual([
      { chatId: 'oc_x', workingDir: '/repos/my-custom' },
    ]);
  });

  it('manual re-bind to the SAME oncall dir survives leaving oncall mode (bind clears tombstone)', async () => {
    // codex 2nd-review P2: dir-matching alone cannot protect a manual re-bind
    // that happens to target the oncall dir itself. bindOncall now clears the
    // tombstone (explicit opt-in), so the release pass no longer sees oc_x as
    // auto-bound provenance.
    writeConfig({
      defaultOncall: { enabled: true, workingDir: '/repos/oncall', since: 5_000 },
      defaultOncallAutoboundChats: ['oc_x'],
    });
    const { registry, store } = await freshModules();
    registry.loadBotConfigs().forEach(c => registry.registerBot(c));

    const bind = await store.bindOncall('app_default', 'oc_x', '/repos/oncall');
    expect(bind.ok).toBe(true);
    expect(readConfig().defaultOncallAutoboundChats).toEqual([]);
    expect(registry.getBot('app_default').config.defaultOncallAutoboundChats).toEqual([]);

    const r = await store.setWorkingDirMode('app_default', 'default', '/repos/dwd');

    expect(r.ok).toBe(true);
    expect(readConfig().oncallChats).toEqual([{ chatId: 'oc_x', workingDir: '/repos/oncall' }]);
    expect(registry.getBot('app_default').config.oncallChats).toEqual([
      { chatId: 'oc_x', workingDir: '/repos/oncall' },
    ]);
  });

  it('setWorkingDirMode does not release bindings when defaultOncall was not enabled', async () => {
    // Tombstones can exist from plain /oncall unbind history without defaultOncall
    // ever having been enabled; a working-dir mode save must not touch bindings.
    writeConfig({
      oncallChats: [{ chatId: 'oc_x', workingDir: '/repos/manual' }],
      defaultOncallAutoboundChats: ['oc_x'],
      defaultOncall: { enabled: false, workingDir: '/repos/manual', since: 5_000 },
    });
    const { registry, store } = await freshModules();
    registry.loadBotConfigs().forEach(c => registry.registerBot(c));

    const r = await store.setWorkingDirMode('app_default', 'default', '/repos/dwd');

    expect(r.ok).toBe(true);
    expect(readConfig().oncallChats).toEqual([{ chatId: 'oc_x', workingDir: '/repos/manual' }]);
    expect(registry.getBot('app_default').config.oncallChats).toEqual([
      { chatId: 'oc_x', workingDir: '/repos/manual' },
    ]);
  });

  it('unbindOncall syncs bot.config.oncallChats and tombstone when post-commit managed-dir release times out (#5831)', async () => {
    writeConfig({
      oncallChats: [
        { chatId: 'oc_drop', workingDir: '/repos/a' },
        { chatId: 'oc_keep', workingDir: '/repos/b' },
      ],
    });
    const { registry, store } = await freshModules();
    registry.loadBotConfigs().forEach(c => registry.registerBot(c));

    // Simulate a sibling process writing a tombstone on disk before our locked RMW,
    // plus a registry reload replacing the live BotEntry before commit.
    writeConfig({
      oncallChats: [
        { chatId: 'oc_drop', workingDir: '/repos/a' },
        { chatId: 'oc_keep', workingDir: '/repos/b' },
      ],
      defaultOncallAutoboundChats: ['oc_sibling_tombstone'],
    });
    registry.loadBotConfigs().forEach(c => registry.registerBot(c));

    // Let writeRawConfigAtomic commit bots.json and run onAfterRename, then
    // simulate managed-directory reservation release timing out after operation().
    vi.spyOn(managedDirs, 'withManagedDirectoriesAsync').mockImplementation(async (_v, operation) => {
      await operation();
      throw new FileLockTimeoutError('/tmp/retention-state.json', process.pid, 5_000);
    });

    await expect(store.unbindOncall('app_default', 'oc_drop')).rejects.toBeInstanceOf(FileLockTimeoutError);

    expect(readConfig().oncallChats).toEqual([{ chatId: 'oc_keep', workingDir: '/repos/b' }]);
    expect(readConfig().defaultOncallAutoboundChats).toEqual(['oc_sibling_tombstone', 'oc_drop']);
    // Direct reads of bot.config (without findOncallChat mtime reload) must already match disk.
    expect(registry.getBot('app_default').config.oncallChats).toEqual([
      { chatId: 'oc_keep', workingDir: '/repos/b' },
    ]);
    expect(registry.getBot('app_default').config.defaultOncallAutoboundChats).toEqual([
      'oc_sibling_tombstone',
      'oc_drop',
    ]);
  });

  it('bindOncall and autoBindOncallFromDefault sync disk and memory on post-commit release timeout but stay untouched on rename failure (#5831)', async () => {
    writeConfig({
      defaultOncallAutoboundChats: ['oc_manual'],
    });
    const { registry, store } = await freshModules();
    registry.loadBotConfigs().forEach(c => registry.registerBot(c));

    // Rename failure (right at the atomic commit boundary): neither disk nor memory may change.
    const renameSpy = vi.spyOn(fsp, 'rename').mockRejectedValueOnce(new Error('ENOSPC'));
    await expect(store.bindOncall('app_default', 'oc_manual', '/repos/manual')).rejects.toThrow('ENOSPC');
    renameSpy.mockRestore();
    expect(readConfig().oncallChats).toBeUndefined();
    expect(readConfig().defaultOncallAutoboundChats).toEqual(['oc_manual']);
    expect(registry.getBot('app_default').config.oncallChats).toBeUndefined();
    expect(registry.getBot('app_default').config.defaultOncallAutoboundChats).toEqual(['oc_manual']);

    // Post-commit release timeout on bindOncall and autoBindOncallFromDefault.
    vi.spyOn(managedDirs, 'withManagedDirectoriesAsync').mockImplementation(async (_v, operation) => {
      await operation();
      throw new FileLockTimeoutError('/tmp/retention-state.json', process.pid, 5_000);
    });

    await expect(store.bindOncall('app_default', 'oc_manual', '/repos/manual')).rejects.toBeInstanceOf(FileLockTimeoutError);
    expect(readConfig().oncallChats).toEqual([{ chatId: 'oc_manual', workingDir: '/repos/manual' }]);
    expect(readConfig().defaultOncallAutoboundChats).toEqual([]);
    expect(registry.getBot('app_default').config.oncallChats).toEqual([
      { chatId: 'oc_manual', workingDir: '/repos/manual' },
    ]);
    expect(registry.getBot('app_default').config.defaultOncallAutoboundChats).toEqual([]);

    await expect(store.autoBindOncallFromDefault('app_default', 'oc_auto', '/repos/auto')).rejects.toBeInstanceOf(FileLockTimeoutError);
    expect(readConfig().oncallChats).toEqual([
      { chatId: 'oc_manual', workingDir: '/repos/manual' },
      { chatId: 'oc_auto', workingDir: '/repos/auto' },
    ]);
    expect(readConfig().defaultOncallAutoboundChats).toEqual(['oc_auto']);
    expect(registry.getBot('app_default').config.oncallChats).toEqual([
      { chatId: 'oc_manual', workingDir: '/repos/manual' },
      { chatId: 'oc_auto', workingDir: '/repos/auto' },
    ]);
    expect(registry.getBot('app_default').config.defaultOncallAutoboundChats).toEqual(['oc_auto']);
  });

  it('publishes loader-normalized lists in onCommitted so raw dirty entries never reach BotConfig (#5831 review)', async () => {
    writeConfig({
      oncallChats: [
        { chatId: 'oc_a', workingDir: '/a', legacy: 'x', n: 1 },
        null,
        { chatId: 'oc_b' },
        { workingDir: '/c' },
      ],
      defaultOncallAutoboundChats: ['oc_keep', 123, null, 'oc_other'],
    });
    const { registry, store } = await freshModules();
    registry.loadBotConfigs().forEach(c => registry.registerBot(c));
    // The loader already normalized the registered config.
    expect(registry.getBot('app_default').config.oncallChats).toEqual([
      { chatId: 'oc_a', workingDir: '/a' },
    ]);
    expect(registry.getBot('app_default').config.defaultOncallAutoboundChats).toEqual(['oc_keep', 'oc_other']);

    await store.unbindOncall('app_default', 'oc_new');

    // The post-commit snapshot must go through the same normalization, not the
    // raw JSON: invalid entries dropped, legacy keys stripped, tombstones strings only.
    expect(registry.getBot('app_default').config.oncallChats).toEqual([
      { chatId: 'oc_a', workingDir: '/a' },
    ]);
    expect(registry.getBot('app_default').config.defaultOncallAutoboundChats).toEqual([
      'oc_keep', 'oc_other', 'oc_new',
    ]);
    const dashboard = store.getBotDefaultOncall('app_default');
    expect(dashboard.autoboundChats).toEqual(['oc_keep', 'oc_other', 'oc_new']);
    expect(dashboard.autoboundChats.every(x => typeof x === 'string')).toBe(true);

    // A subsequent bind also publishes a normalized full snapshot.
    await store.bindOncall('app_default', 'oc_bound', '/b');
    expect(registry.getBot('app_default').config.oncallChats).toEqual([
      { chatId: 'oc_a', workingDir: '/a' },
      { chatId: 'oc_bound', workingDir: '/b' },
    ]);
  });

  it('bind publishes empty tombstones when the disk field is absent so stale memory is cleared (#5831 review)', async () => {
    writeConfig({ defaultOncallAutoboundChats: ['oc_x'] });
    const { registry, store } = await freshModules();
    registry.loadBotConfigs().forEach(c => registry.registerBot(c));
    expect(registry.getBot('app_default').config.defaultOncallAutoboundChats).toEqual(['oc_x']);

    // An external sibling/hand edit removes the optional field; the registry is
    // not reloaded, so memory still holds the stale list.
    writeFileSync(configPath, JSON.stringify([{
      larkAppId: 'app_default', larkAppSecret: 'secret', cliId: 'claude-code',
    }], null, 2), 'utf-8');

    await store.bindOncall('app_default', 'oc_x', '/d');
    expect(registry.getBot('app_default').config.defaultOncallAutoboundChats).toEqual([]);
  });
});
