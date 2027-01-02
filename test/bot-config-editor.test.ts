import { describe, expect, it } from 'vitest';
import { resolveInternalTaskSource } from '../src/services/internal-task-protocol.js';
import {
  applyBotConfigEdits,
  assertUniqueBotProcessNames,
  assertOwnerWhenChatGroups,
  botProcessEnv,
  botProcessName,
  canonicalMobileKey,
  cloneBotConfig,
  entryNeedsContactResolve,
  findInvalidAllowedUserEntries,
  hasOwnerEntry,
  isMobileEntry,
  isValidAllowedUserEntry,
  normalizeBotConfig,
  normalizeMobileEntry,
  parseBotConfigsJson,
  parseBotSelection,
  removeBotConfig,
  resolveCliId,
} from '../src/setup/bot-config-editor.js';

describe('botProcessEnv', () => {
  it('keeps valid process env keys and stringifies primitive values', () => {
    expect(botProcessEnv({
      env: {
        HTTPS_PROXY: 'http://127.0.0.1:7890',
        OPENAI_TIMEOUT_MS: 30000,
        FEATURE_FLAG: true,
        EMPTY_VALUE: '',
      },
    })).toEqual({
      HTTPS_PROXY: 'http://127.0.0.1:7890',
      OPENAI_TIMEOUT_MS: '30000',
      FEATURE_FLAG: 'true',
      EMPTY_VALUE: '',
    });
  });

  it('drops invalid keys and non-primitive values', () => {
    expect(botProcessEnv({
      env: {
        '1BAD': 'x',
        'BAD-NAME': 'x',
        OK_NAME: ['x'],
        ALSO_OK: { nested: true },
        NULLISH: null,
        VALID_NAME: false,
      },
    })).toEqual({ VALID_NAME: 'false' });
  });

  it('returns an empty object when env is missing or not an object', () => {
    expect(botProcessEnv({})).toEqual({});
    expect(botProcessEnv({ env: [] })).toEqual({});
    expect(botProcessEnv({ env: 'HTTPS_PROXY=x' })).toEqual({});
  });
});

describe('parseBotSelection', () => {
  const bots = [
    { larkAppId: 'app_a', name: 'claude-main' },
    { larkAppId: 'app_b' },
  ];

  it('rejects bare-digit input now that the list shows no row numbers', () => {
    expect(parseBotSelection('0', bots)).toBeUndefined();
    expect(parseBotSelection('1', bots)).toBeUndefined();
    expect(parseBotSelection('2', bots)).toBeUndefined();
  });

  it('selects by process name', () => {
    expect(parseBotSelection('botmux-1', bots)).toBe(1);
  });

  it('does not select botmux-N when that bot has a custom process name', () => {
    expect(parseBotSelection('botmux-1', [
      { larkAppId: 'app_a', name: 'claude-main' },
      { larkAppId: 'app_b', name: 'codex-main' },
    ])).toBeUndefined();
  });

  it('selects a custom numeric process name even when it belongs to a different index', () => {
    expect(parseBotSelection('botmux-1', [
      { larkAppId: 'app_a', name: '1' },
      { larkAppId: 'app_b', name: 'codex-main' },
    ])).toBe(0);
  });

  it('selects by custom process name', () => {
    expect(parseBotSelection('botmux-claude-main', bots)).toBe(0);
    expect(parseBotSelection('claude-main', bots)).toBe(0);
  });

  it('selects by app id', () => {
    expect(parseBotSelection('app_b', bots)).toBe(1);
  });

  it('selects the current display name without changing the process identity', () => {
    expect(parseBotSelection('Current name', [
      { larkAppId: 'app_a', name: 'old-process-name', displayName: 'Current name' },
    ])).toBe(0);
  });

  it('does not guess between identical display names', () => {
    expect(parseBotSelection('Shared', [
      { larkAppId: 'app_a', name: 'a', displayName: 'Shared' },
      { larkAppId: 'app_b', name: 'b', displayName: 'Shared' },
    ])).toBeUndefined();
  });

  it('rejects unknown selections', () => {
    expect(parseBotSelection('botmux-9', bots)).toBeUndefined();
    expect(parseBotSelection('missing', bots)).toBeUndefined();
  });
});

describe('mobile allowedUsers entries', () => {
  it('normalizeMobileEntry strips spaces and dashes', () => {
    expect(normalizeMobileEntry('+86 130-1111-2222')).toBe('+8613011112222');
    expect(normalizeMobileEntry(' 130 1111 2222 ')).toBe('13011112222');
  });

  it('isMobileEntry accepts CN bare 11-digit and + country-code E.164', () => {
    expect(isMobileEntry('13011112222')).toBe(true);        // CN, no +86
    expect(isMobileEntry('+8613011112222')).toBe(true);      // CN with code
    expect(isMobileEntry('+14155550123')).toBe(true);        // US
    expect(isMobileEntry('+86 130-1111-2222')).toBe(true);   // spaced/dashed
  });

  it('isMobileEntry rejects things that are not phone numbers', () => {
    expect(isMobileEntry('alice')).toBe(false);              // bare prefix
    expect(isMobileEntry('alice@example.com')).toBe(false);  // email
    expect(isMobileEntry('12345')).toBe(false);              // too short / not CN
    expect(isMobileEntry('2011112222')).toBe(false);         // 10-digit non-CN, no +
    expect(isMobileEntry('ou_abc')).toBe(false);             // open_id
    expect(isMobileEntry('+123')).toBe(false);               // too short for E.164
  });

  it('isValidAllowedUserEntry treats a valid mobile as valid', () => {
    expect(isValidAllowedUserEntry('13011112222')).toBe(true);
    expect(isValidAllowedUserEntry('+14155550123')).toBe(true);
    expect(findInvalidAllowedUserEntries(['13011112222', 'alice'])).toEqual(['alice']);
  });

  it('isMobileEntry accepts the full 15-digit E.164 upper bound', () => {
    // E.164 caps the national+country number at 15 digits. The old /\+\d{6,14}/
    // bound rejected the max-length case; guard against that regression.
    expect(isMobileEntry('+123456789012345')).toBe(true);   // 15 digits — max E.164
    expect(isMobileEntry('+12345678901234')).toBe(true);    // 14 digits
    expect(isMobileEntry('+1234567890123456')).toBe(false); // 16 digits — over spec
  });

  it('entryNeedsContactResolve covers every addressable form incl. bare mobile', () => {
    // This shared predicate is the SINGLE gate the daemon startup / throw-fallback
    // / allowed-users-apply all consult. A bare mobile MUST return true, else a
    // mobile-only owner is never resolved to an ou_ and gets fail-closed locked
    // out on every cold start (the P1 this fix closes).
    expect(entryNeedsContactResolve('13011112222')).toBe(true);      // CN bare mobile
    expect(entryNeedsContactResolve('+14155550123')).toBe(true);     // E.164 mobile
    expect(entryNeedsContactResolve('+8613011112222')).toBe(true);   // CN +86
    expect(entryNeedsContactResolve('alice@example.com')).toBe(true);// email
    expect(entryNeedsContactResolve('on_abc')).toBe(true);           // union_id
    expect(entryNeedsContactResolve('ou_abc')).toBe(true);           // literal ou_ (diag)
    expect(entryNeedsContactResolve('alice')).toBe(false);           // bare prefix — unaddressable
    expect(entryNeedsContactResolve('')).toBe(false);
  });

  it('canonicalMobileKey reconciles CN bare↔+86 WITHOUT colliding US +1 numbers', () => {
    const key = (n: string) => canonicalMobileKey(normalizeMobileEntry(n));
    // CN bare 11-digit and its +86 form fold to the same key (both directions).
    expect(key('13011112222')).toBe(key('+8613011112222'));
    expect(key('13011112222')).toBe(key('8613011112222'));
    // Overseas E.164 with + is trusted as-is (country code preserved).
    expect(key('+14155550123')).toBe('14155550123');
    // CRITICAL anti-collision: a US +1 3XX number must NOT fold to the same key
    // as a CN bare 13X number (both are 11 digits starting with 1). The old
    // strip-+-then-assume-CN key SET collided these and bound the owner to the
    // wrong person / evicted a co-owner on map overwrite.
    expect(key('+13011112222')).not.toBe(key('13011112222'));
    // Different real numbers never share a key.
    expect(key('+14155550123')).not.toBe(key('+14155550999'));
    expect(key('13011112222')).not.toBe(key('13111112222'));
  });
});

describe('applyBotConfigEdits', () => {
  it('normalizes the custom bot status name', () => {
    expect(botProcessName({ name: 'botmux-Codex Main' }, 0)).toBe('botmux-Codex-Main');
    expect(botProcessName({ name: '中文 名称' }, 1)).toBe('botmux-中文-名称');
    expect(botProcessName({}, 2)).toBe('botmux-2');
  });

  it('updates existing bot fields and preserves unrelated config', () => {
    const updated = applyBotConfigEdits({
      larkAppId: 'old_app',
      larkAppSecret: 'old_secret',
      cliId: 'claude-code',
      cliPathOverride: '/opt/old/claude',
      model: 'sonnet',
      workingDir: '~/old',
      oncallChats: [{ chatId: 'oc_1', workingDir: '~/repo' }],
    }, {
      name: 'codex-main',
      larkAppId: 'new_app',
      larkAppSecret: 'new_secret',
      cliChoice: '4',
      cliPathOverride: '/opt/new/codex',
      model: 'gpt-5-codex',
      workingDir: '~/new',
      allowedUsers: 'alice@example.com,ou_bob',
    });

    expect(updated).toEqual({
      larkAppId: 'new_app',
      name: 'codex-main',
      larkAppSecret: 'new_secret',
      cliId: 'codex',
      cliPathOverride: '/opt/new/codex',
      model: 'gpt-5-codex',
      workingDir: '~/new',
      allowedUsers: ['alice@example.com', 'ou_bob'],
      oncallChats: [{ chatId: 'oc_1', workingDir: '~/repo' }],
    });
  });

  it('sets wrapperCli (aiden gateway) and clears it when switching to a plain CLI', () => {
    const gateway = applyBotConfigEdits({
      larkAppId: 'app',
      larkAppSecret: 'secret',
      cliId: 'claude-code',
    }, {
      cliChoice: 'claude-code',
      wrapperCli: 'aiden x claude',
    });
    expect(gateway.cliId).toBe('claude-code');
    expect(gateway.wrapperCli).toBe('aiden x claude');

    // Switching to a plain CLI passes wrapperCli: null → the stale prefix is dropped.
    const plain = applyBotConfigEdits(gateway, { cliChoice: '4', wrapperCli: null });
    expect(plain.cliId).toBe('codex');
    expect(plain.wrapperCli).toBeUndefined();
  });

  it('leaves wrapperCli untouched when the field is undefined', () => {
    const out = applyBotConfigEdits({
      larkAppId: 'app',
      larkAppSecret: 'secret',
      cliId: 'claude-code',
      wrapperCli: 'aiden x claude',
    }, { workingDir: '~/x' });
    expect(out.wrapperCli).toBe('aiden x claude');
  });

  it('sets Forge x TraeX launch mode and clears stale wrapperCli', () => {
    const out = applyBotConfigEdits({
      larkAppId: 'app',
      larkAppSecret: 'secret',
      cliId: 'traex',
      wrapperCli: 'old wrapper',
    }, {
      cliChoice: 'traex',
      cliLaunchMode: 'forge-traex',
    });

    expect(out.cliId).toBe('traex');
    expect(out.cliLaunchMode).toBe('forge-traex');
    expect(out.wrapperCli).toBeUndefined();
  });

  it('clears Forge x TraeX launch mode when switching to a plain launch', () => {
    const out = applyBotConfigEdits({
      larkAppId: 'app',
      larkAppSecret: 'secret',
      cliId: 'traex',
      cliLaunchMode: 'forge-traex',
    }, {
      cliChoice: 'traex',
      cliLaunchMode: null,
    });

    expect(out.cliId).toBe('traex');
    expect(out.cliLaunchMode).toBeUndefined();
  });

  it('rejects unsupported Forge x TraeX config combinations', () => {
    const base = { larkAppId: 'app', larkAppSecret: 'secret', cliId: 'traex' };
    expect(() => applyBotConfigEdits(base, {
      cliChoice: 'codex',
      cliLaunchMode: 'forge-traex',
    })).toThrow(/supported only for cliId "traex"/);
    expect(() => applyBotConfigEdits({
      ...base,
      wrapperCli: 'aiden x traex',
      cliLaunchMode: 'forge-traex',
    }, {})).toThrow(/cannot be combined with wrapperCli/);
    expect(() => applyBotConfigEdits({
      ...base,
      cliPathOverride: '/opt/traex',
      cliLaunchMode: 'forge-traex',
    }, {})).toThrow(/cannot be combined with cliPathOverride/);
    expect(() => applyBotConfigEdits({
      ...base,
      sandbox: true,
      cliLaunchMode: 'forge-traex',
    }, {})).toThrow(/sandbox or readIsolation/);
  });

  it('sets and normalizes cliRuntime with an equal downgrade path shadow', () => {
    const out = applyBotConfigEdits({
      larkAppId: 'app',
      larkAppSecret: 'secret',
      cliId: 'codex',
      cliPathOverride: '/opt/old/codex',
    }, {
      cliRuntime: {
        id: 'vendor-codex',
        displayName: 'VendorCodex',
        executable: 'vendor-codex',
        update: { provider: 'auto' },
      },
    });

    expect(out.cliRuntime).toMatchObject({
      id: 'vendor-codex',
      displayName: 'VendorCodex',
      executable: 'vendor-codex',
      update: { provider: 'auto' },
    });
    expect(out.cliPathOverride).toBe('vendor-codex');
  });

  it('implements cliRuntime tri-state and keeps it when the edit omits the field', () => {
    const base = {
      larkAppId: 'app',
      larkAppSecret: 'secret',
      cliId: 'codex',
      cliRuntime: {
        id: 'vendor-codex',
        displayName: 'VendorCodex',
        executable: 'vendor-codex',
        update: { provider: 'none' },
      },
    };
    const kept = applyBotConfigEdits(base, { model: 'gpt-5' });
    expect(kept.cliRuntime).toEqual(base.cliRuntime);
    expect(kept.cliPathOverride).toBe('vendor-codex');
    const cleared = applyBotConfigEdits(kept, { cliRuntime: null });
    expect(cleared.cliRuntime).toBeUndefined();
    expect(cleared.cliPathOverride).toBeUndefined();
  });

  it('treats an empty interactive cliPathOverride answer as preserve', () => {
    const base = {
      larkAppId: 'app',
      larkAppSecret: 'secret',
      cliId: 'codex',
      cliRuntime: {
        id: 'vendor-codex',
        displayName: 'VendorCodex',
        executable: 'vendor-codex',
        update: { provider: 'none' as const },
      },
      cliPathOverride: 'vendor-codex',
    };

    const out = applyBotConfigEdits(base, {
      model: 'gpt-5',
      cliPathOverride: '   ',
    });

    expect(out.cliRuntime).toEqual(base.cliRuntime);
    expect(out.cliPathOverride).toBe('vendor-codex');
    expect(out.model).toBe('gpt-5');
  });

  it('lets an explicit legacy cliPathOverride replace cliRuntime', () => {
    const out = applyBotConfigEdits({
      larkAppId: 'app',
      larkAppSecret: 'secret',
      cliId: 'codex',
      cliRuntime: {
        id: 'vendor-codex',
        executable: 'vendor-codex',
        update: { provider: 'none' },
      },
    }, { cliPathOverride: '/opt/legacy/codex' });
    expect(out.cliRuntime).toBeUndefined();
    expect(out.cliPathOverride).toBe('/opt/legacy/codex');
  });

  it('clears a stale Codex runtime when switching to a non-Codex adapter', () => {
    const out = applyBotConfigEdits({
      larkAppId: 'app',
      larkAppSecret: 'secret',
      cliId: 'codex',
      cliRuntime: {
        id: 'vendor-codex',
        executable: 'vendor-codex',
        update: { provider: 'none' },
      },
    }, { cliChoice: 'claude-code' });
    expect(out.cliId).toBe('claude-code');
    expect(out.cliRuntime).toBeUndefined();
    expect(out.cliPathOverride).toBeUndefined();
  });

  it('configures and preserves a named Kimi-compatible CodeM distribution', () => {
    const cliRuntime = { id: 'codem', displayName: 'CodeM', executable: '/opt/bin/codem-wrapper', update: { provider: 'none' as const } };
    const configured = applyBotConfigEdits({ larkAppId: 'app', larkAppSecret: 'secret', cliId: 'kimi' }, { cliRuntime });
    expect(configured.cliRuntime).toEqual(cliRuntime);
    expect(configured.cliPathOverride).toBe(cliRuntime.executable);
    expect(applyBotConfigEdits(configured, { model: null }).cliRuntime).toEqual(cliRuntime);
  });

  it('clears the old distribution when changing between supported adapter families', () => {
    for (const [from, to] of [['codex', 'kimi'], ['kimi', 'codex']]) {
      const switched = applyBotConfigEdits({
        larkAppId: 'app', larkAppSecret: 'secret', cliId: from,
        cliRuntime: { id: 'custom', executable: '/opt/custom' }, cliPathOverride: '/opt/custom',
      }, { cliChoice: to });
      expect(switched.cliId).toBe(to);
      expect(switched.cliRuntime).toBeUndefined();
      expect(switched.cliPathOverride).toBeUndefined();
    }
  });

  it('does not strand a runtime shadow when TUI switches to a non-Codex adapter with a blank path answer', () => {
    const out = applyBotConfigEdits({
      larkAppId: 'app',
      larkAppSecret: 'secret',
      cliId: 'codex',
      cliRuntime: {
        id: 'vendor-codex',
        executable: 'vendor-codex',
        update: { provider: 'none' },
      },
      cliPathOverride: 'vendor-codex',
    }, { cliChoice: 'claude-code', cliPathOverride: '' });

    expect(out.cliId).toBe('claude-code');
    expect(out.cliRuntime).toBeUndefined();
    expect(out.cliPathOverride).toBeUndefined();
  });

  it('rejects an explicit runtime combined with another executable source', () => {
    const base = { larkAppId: 'app', larkAppSecret: 'secret', cliId: 'codex' };
    const cliRuntime = { id: 'vendor-codex', executable: 'vendor-codex' };
    expect(() => applyBotConfigEdits(base, {
      cliRuntime,
      cliPathOverride: '/opt/legacy/codex',
    })).toThrow(/conflicts with cliPathOverride/);
    expect(() => applyBotConfigEdits(base, {
      cliRuntime,
      wrapperCli: 'gateway codex',
    })).toThrow(/cannot be combined with wrapperCli/);
    expect(() => applyBotConfigEdits(base, {
      cliChoice: 'claude-code',
      cliRuntime,
    })).toThrow(/only for cliId "codex"/);
  });

  it('edits and clears allowedChatGroups', () => {
    const edited = applyBotConfigEdits({
      larkAppId: 'app',
      larkAppSecret: 'secret',
      cliId: 'claude-code',
      allowedChatGroups: ['oc_old'],
    }, {
      allowedChatGroups: 'oc_team, oc_project',
    });
    expect(edited.allowedChatGroups).toEqual(['oc_team', 'oc_project']);

    const cleared = applyBotConfigEdits(edited, { allowedChatGroups: '-' });
    expect(cleared.allowedChatGroups).toBeUndefined();
  });

  it('edits foldBackgroundUpdates as default-ON sparse boolean (only false persists)', () => {
    const base = { larkAppId: 'app', larkAppSecret: 'secret', cliId: 'claude-code' };
    expect(applyBotConfigEdits(base, { foldBackgroundUpdates: 'true' }).foldBackgroundUpdates).toBeUndefined();
    expect(applyBotConfigEdits(base, { foldBackgroundUpdates: 'on' }).foldBackgroundUpdates).toBeUndefined();
    expect(applyBotConfigEdits(base, { foldBackgroundUpdates: 'false' }).foldBackgroundUpdates).toBe(false);
    expect(applyBotConfigEdits({ ...base, foldBackgroundUpdates: true }, { foldBackgroundUpdates: 'false' }).foldBackgroundUpdates).toBe(false);
    expect(applyBotConfigEdits({ ...base, foldBackgroundUpdates: false }, { foldBackgroundUpdates: '-' }).foldBackgroundUpdates).toBeUndefined();
    expect(() => applyBotConfigEdits(base, { foldBackgroundUpdates: 'maybe' })).toThrow();
  });

  it('edits streamingCardAutoTitle as default-OFF sparse boolean (only true persists)', () => {
    const base = { larkAppId: 'app', larkAppSecret: 'secret', cliId: 'antigravity' };
    expect(applyBotConfigEdits(base, { streamingCardAutoTitle: 'true' }).streamingCardAutoTitle).toBe(true);
    expect(applyBotConfigEdits(base, { streamingCardAutoTitle: 'on' }).streamingCardAutoTitle).toBe(true);
    expect(applyBotConfigEdits({ ...base, streamingCardAutoTitle: true }, { streamingCardAutoTitle: 'false' }).streamingCardAutoTitle).toBeUndefined();
    expect(applyBotConfigEdits({ ...base, streamingCardAutoTitle: true }, { streamingCardAutoTitle: '-' }).streamingCardAutoTitle).toBeUndefined();
    expect(() => applyBotConfigEdits(base, { streamingCardAutoTitle: 'maybe' })).toThrow();
  });

  it('rejects bare email prefixes in allowedUsers (only full email or ou_ accepted)', () => {
    expect(() => applyBotConfigEdits({
      larkAppId: 'app', larkAppSecret: 'secret', cliId: 'claude-code',
    }, { allowedUsers: 'alice' })).toThrow(/完整邮箱|open_id/);

    expect(() => applyBotConfigEdits({
      larkAppId: 'app', larkAppSecret: 'secret', cliId: 'claude-code',
    }, { allowedUsers: 'ou_abc, bob' })).toThrow(/bob/);
  });

  it('accepts full emails and open_ids in allowedUsers', () => {
    const edited = applyBotConfigEdits({
      larkAppId: 'app', larkAppSecret: 'secret', cliId: 'claude-code',
    }, { allowedUsers: 'alice@example.com, ou_abc' });
    expect(edited.allowedUsers).toEqual(['alice@example.com', 'ou_abc']);
  });

  it('accepts mobile numbers in allowedUsers (CN bare 11-digit + E.164)', () => {
    const edited = applyBotConfigEdits({
      larkAppId: 'app', larkAppSecret: 'secret', cliId: 'claude-code',
    }, { allowedUsers: '13011112222, +14155550123, on_x' });
    expect(edited.allowedUsers).toEqual(['13011112222', '+14155550123', 'on_x']);
  });

  it('accepts zmx as a backendType', () => {
    const edited = applyBotConfigEdits({
      larkAppId: 'app', larkAppSecret: 'secret', cliId: 'claude-code',
    }, { backendType: 'zmx' });
    expect(edited.backendType).toBe('zmx');
  });

  it('accepts hc as a backendType and still rejects unknown ones', () => {
    const base = { larkAppId: 'app', larkAppSecret: 'secret', cliId: 'claude-code' };
    expect(applyBotConfigEdits(base, { backendType: 'hc' }).backendType).toBe('hc');
    expect(() => applyBotConfigEdits(base, { backendType: 'herdr-core' })).toThrow(/hc/);
  });

  it('drops the legacy pty migration marker on an explicit backend set or clear', () => {
    const migrated = {
      larkAppId: 'app', larkAppSecret: 'secret', cliId: 'linbo',
      backendType: 'hc', backendTypeMigratedFrom: 'pty' as const,
    };
    const setTmux = applyBotConfigEdits(migrated, { backendType: 'tmux' });
    expect(setTmux.backendType).toBe('tmux');
    expect(setTmux.backendTypeMigratedFrom).toBeUndefined();

    const setHc = applyBotConfigEdits(migrated, { backendType: 'hc' });
    expect(setHc.backendTypeMigratedFrom).toBeUndefined();

    const cleared = applyBotConfigEdits(migrated, { backendType: '-' });
    expect(cleared.backendType).toBeUndefined();
    expect(cleared.backendTypeMigratedFrom).toBeUndefined();

    // A non-backend edit must preserve the migration origin.
    const renameOnly = applyBotConfigEdits(migrated, { name: 'renamed' });
    expect(renameOnly.backendTypeMigratedFrom).toBe('pty');
  });

  it('accepts remote-runner as a backendType', () => {
    const edited = applyBotConfigEdits({
      larkAppId: 'cli_remote_runner',
      larkAppSecret: 'secret',
      cliId: 'remote-runner',
    }, { backendType: 'remote-runner' });
    expect(edited.backendType).toBe('remote-runner');
  });

  it('keeps fields unchanged on empty input and clears optional fields with dash', () => {
    const updated = applyBotConfigEdits({
      larkAppId: 'app',
      larkAppSecret: 'secret',
      cliId: 'claude-code',
      name: 'old-name',
      cliPathOverride: '/opt/legacy/claude',
      model: 'opus',
      backendType: 'tmux',
      allowedUsers: ['alice'],
    }, {
      larkAppId: '',
      larkAppSecret: '',
      cliChoice: '',
      name: '-',
      cliPathOverride: '-',
      model: '-',
      backendType: '-',
      allowedUsers: '-',
    });

    expect(updated).toEqual({
      larkAppId: 'app',
      larkAppSecret: 'secret',
      cliId: 'claude-code',
    });
  });

  it('normalizes an existing custom name when editing other fields', () => {
    const updated = applyBotConfigEdits({
      larkAppId: 'app',
      larkAppSecret: 'secret',
      name: 'Codex Main',
      workingDir: '~/old',
    }, {
      workingDir: '~/new',
    });

    expect(updated).toEqual({
      larkAppId: 'app',
      larkAppSecret: 'secret',
      name: 'Codex-Main',
      workingDir: '~/new',
    });
  });

  it('accepts cliChoice as a literal cliId', () => {
    const updated = applyBotConfigEdits({
      larkAppId: 'app',
      larkAppSecret: 'secret',
      cliId: 'claude-code',
    }, { cliChoice: 'codex' });

    expect(updated.cliId).toBe('codex');
  });

  it('trims and clears the optional model field', () => {
    const updated = applyBotConfigEdits({
      larkAppId: 'app',
      larkAppSecret: 'secret',
      cliId: 'claude-code',
    }, { model: '  opus  ' });
    expect(updated.model).toBe('opus');

    const cleared = applyBotConfigEdits(updated, { model: '-' });
    expect(cleared.model).toBeUndefined();
  });

  // 防回归：cli.ts 的 promptEditBotConfig 在切换 CLI 时会把 input.model 设成
  // null 强制清空旧 model — 这里只测 applyBotConfigEdits 把 null 解释为
  // "删字段"的契约，覆盖"切 CLI 后旧 model 残留"边界。
  it('input.model === null clears the field even when cliChoice also changes', () => {
    const updated = applyBotConfigEdits({
      larkAppId: 'app',
      larkAppSecret: 'secret',
      cliId: 'claude-code',
      model: 'opus',
    }, { cliChoice: 'aiden', model: null });
    expect(updated.cliId).toBe('aiden');
    expect(updated.model).toBeUndefined();
  });

  it('rejects unknown cliChoice instead of silently storing typos', () => {
    expect(() => applyBotConfigEdits({
      larkAppId: 'app',
      larkAppSecret: 'secret',
      cliId: 'claude-code',
    }, { cliChoice: 'claud-code' })).toThrow(/Unknown CLI 适配器 "claud-code"/);
  });
});

describe('cloneBotConfig hosted transport identity', () => {
  const source = {
    larkAppId: 'cli_source',
    larkAppSecret: 'source-secret',
    cliId: 'codex',
    larkTransport: {
      mode: 'hosted',
      platformUrl: 'https://source-platform.example.com',
      hostedBotId: 'hb_source',
      credentialRef: '/source/hosted-credential.json',
    },
  };

  it('does not inherit a hosted source transport onto a direct target', () => {
    const sourceBefore = structuredClone(source);
    const target = { larkAppId: 'cli_target', larkAppSecret: 'target-secret' };

    const cloned = cloneBotConfig(source, target);

    expect(cloned).not.toHaveProperty('larkTransport');
    expect(cloned).toMatchObject({
      larkAppId: 'cli_target',
      larkAppSecret: 'target-secret',
      cliId: 'codex',
    });
    expect(source).toEqual(sourceBefore);
    expect(target).toEqual({ larkAppId: 'cli_target', larkAppSecret: 'target-secret' });
  });

  it('keeps the target own independent hosted transport', () => {
    const targetTransport = {
      mode: 'hosted',
      platformUrl: 'https://target-platform.example.com',
      hostedBotId: 'hb_target',
      credentialRef: '/target/hosted-credential.json',
    };

    const cloned = cloneBotConfig(source, {
      larkAppId: 'cli_target',
      larkAppSecret: 'target-secret',
      larkTransport: targetTransport,
    });

    expect(cloned.larkTransport).toEqual(targetTransport);
    expect(cloned.larkTransport).not.toEqual(source.larkTransport);
  });
});

describe('cloneBotConfig app-scoped authorization fields', () => {
  const cases = [
    ['botActorOwnerBindings', [{
      sourceBotOpenId: 'ou_source_peer',
      sourceBotUnionId: 'on_source_peer',
      ownerUnionId: 'on_owner',
      ownerEmail: 'owner@example.com',
    }], [{
      sourceBotOpenId: 'ou_target_peer',
      sourceBotUnionId: 'on_target_peer',
      ownerUnionId: 'on_owner',
      ownerEmail: 'owner@example.com',
    }]],
    ['blockedUsers', ['ou_source_blocked', 'blocked@example.com'], ['ou_target_blocked']],
    ['grantDelegateBots', ['ou_source_delegate', 'cli_source_delegate'], ['cli_target_delegate']],
    ['substituteMode', {
      enabled: true,
      targets: [{ openId: 'ou_source_target', unionId: 'on_source_target', name: 'Source target' }],
      ignoredSenderOpenIds: ['ou_source_sender'],
      keywords: ['source-keyword'],
    }, {
      enabled: false,
      targets: [{ openId: 'ou_target_target' }],
      ignoredSenderOpenIds: ['ou_target_sender'],
    }],
    ['internalTaskIngress', {
      enabled: true,
      fixedChatId: 'oc_source_collab',
      peers: [{ appId: 'cli_source_peer', receiverOpenId: 'ou_source_peer', unionId: 'on_source_peer' }],
    }, {
      enabled: true,
      fixedChatId: 'oc_target_collab',
      peers: [{ appId: 'cli_target_peer', receiverOpenId: 'ou_target_peer' }],
    }],
  ] as const;

  it.each(cases)('%s 不继承源应用身份，且保留目标自己的配置', (key, sourceValue, targetValue) => {
    const source = { larkAppId: 'cli_source', [key]: sourceValue };
    const target = { larkAppId: 'cli_target', larkAppSecret: 'target-secret' };

    expect(cloneBotConfig(source, target)).not.toHaveProperty(key);
    expect(cloneBotConfig(source, { ...target, [key]: targetValue })[key]).toEqual(targetValue);
  });
});

describe('cloneBotConfig nested app-scoped identities', () => {
  it('filters only source-app reviewers and preserves stable identities and target reviewers', () => {
    const source = {
      larkAppId: 'cli_source',
      feedback: {
        enabled: true,
        audience: 'reviewers',
        reviewers: ['ou_source_reviewer', 'on_stable_reviewer', 'reviewer@example.com'],
        allowReselect: true,
      },
    };
    const target = { larkAppId: 'cli_target', larkAppSecret: 'target-secret' };

    const cloned = cloneBotConfig(source, target);
    expect(cloned.feedback.reviewers).toEqual(['on_stable_reviewer', 'reviewer@example.com']);
    expect(cloned.feedback).toMatchObject({ enabled: true, audience: 'reviewers', allowReselect: true });

    const targetReviewers = cloneBotConfig(source, {
      ...target,
      feedback: { reviewers: ['ou_target_reviewer'] },
    });
    expect(targetReviewers.feedback.reviewers).toEqual(['ou_target_reviewer']);
    expect(targetReviewers.feedback.allowReselect).toBe(true);

    const explicitlyUndefined = cloneBotConfig(source, {
      ...target,
      feedback: { reviewers: undefined },
    });
    expect(explicitlyUndefined.feedback).not.toHaveProperty('reviewers');
  });

  it('drops the source VC attention open_id and preserves target identity and behavior fields', () => {
    const source = {
      larkAppId: 'cli_source',
      vcMeetingAgent: {
        enabled: true,
        attentionTargetOpenId: 'ou_source_attention',
        timeZone: 'Asia/Shanghai',
      },
    };
    const target = { larkAppId: 'cli_target', larkAppSecret: 'target-secret' };

    const cloned = cloneBotConfig(source, target);
    expect(cloned.vcMeetingAgent).toMatchObject({ enabled: true, timeZone: 'Asia/Shanghai' });
    expect(cloned.vcMeetingAgent).not.toHaveProperty('attentionTargetOpenId');

    const targetAttention = cloneBotConfig(source, {
      ...target,
      vcMeetingAgent: { attentionTargetOpenId: 'ou_target_attention' },
    });
    expect(targetAttention.vcMeetingAgent.attentionTargetOpenId).toBe('ou_target_attention');
    expect(targetAttention.vcMeetingAgent.timeZone).toBe('Asia/Shanghai');

    const explicitlyUndefined = cloneBotConfig(source, {
      ...target,
      vcMeetingAgent: { attentionTargetOpenId: undefined },
    });
    expect(explicitlyUndefined.vcMeetingAgent).not.toHaveProperty('attentionTargetOpenId');
  });
});

describe('cloneBotConfig internal task ingress identity', () => {
  const sourceIngress = {
    enabled: true,
    fixedChatId: 'oc_collab',
    peers: [{ appId: 'cli_peer', receiverOpenId: 'ou_peer_seen_by_source', unionId: 'on_peer' }],
  };

  it('drops the source receiver open_id mapping so a cloned receiver cannot reject the peer', () => {
    const source = { larkAppId: 'cli_source', internalTaskIngress: sourceIngress };
    const cloned = cloneBotConfig(source, { larkAppId: 'cli_target', larkAppSecret: 'sec' });
    expect(cloned).not.toHaveProperty('internalTaskIngress');

    // 负对照：残留源 App 视角的 receiverOpenId 时，目标 App 视角的同一对端会被硬拒绝。
    const eventForTargetApp = {
      text: 'x', receiverAppId: 'cli_target', messageId: 'm', chatId: 'oc_collab', rootId: 'r',
      sender: { type: 'bot' as const, appId: 'cli_peer', openId: 'ou_peer_seen_by_target', unionId: 'on_peer' },
    };
    expect(resolveInternalTaskSource(eventForTargetApp, sourceIngress)).toBeUndefined();
  });

  it('keeps the target own ingress and routes the target-app peer through the real resolver', () => {
    const targetIngress = {
      enabled: true,
      fixedChatId: 'oc_collab',
      peers: [{ appId: 'cli_peer', receiverOpenId: 'ou_peer_seen_by_target', unionId: 'on_peer' }],
    };
    const cloned = cloneBotConfig(
      { larkAppId: 'cli_source', internalTaskIngress: sourceIngress },
      { larkAppId: 'cli_target', larkAppSecret: 'sec', internalTaskIngress: targetIngress },
    );
    expect(cloned.internalTaskIngress).toEqual(targetIngress);

    const resolved = resolveInternalTaskSource({
      text: 'x', receiverAppId: 'cli_target', messageId: 'm', chatId: 'oc_collab', rootId: 'r',
      sender: { type: 'bot' as const, appId: 'cli_peer', openId: 'ou_peer_seen_by_target', unionId: 'on_peer' },
    }, cloned.internalTaskIngress);
    expect(resolved).toBe('cli_peer');
  });
});

describe('resolveCliId', () => {
  it('returns undefined for empty input so callers can preserve current cliId', () => {
    expect(resolveCliId('')).toBeUndefined();
    expect(resolveCliId('   ')).toBeUndefined();
    expect(resolveCliId(undefined)).toBeUndefined();
  });

  it('maps setup menu indices to cliIds', () => {
    // 序号以 src/setup/bot-config-editor.ts 的 CLI_ID_CHOICES 为准；
    // 新 CLI 一律追加尾部，历史序号保持稳定（脚本化 setup 依赖）。
    expect(resolveCliId('1')).toBe('claude-code');
    expect(resolveCliId('3')).toBe('coco');
    expect(resolveCliId('4')).toBe('codex');
    expect(resolveCliId('7')).toBe('opencode');
    expect(resolveCliId('9')).toBe('mtr');
    expect(resolveCliId('10')).toBe('hermes');
    expect(resolveCliId('11')).toBe('codex-app');
    expect(resolveCliId('13')).toBe('seed');
    expect(resolveCliId('14')).toBe('traex');
    expect(resolveCliId('15')).toBe('pi');
    expect(resolveCliId('16')).toBe('copilot');
    expect(resolveCliId('20')).toBe('kimi');
    expect(resolveCliId('21')).toBe('genius');
    expect(resolveCliId('22')).toBe('grok');
    expect(resolveCliId('23')).toBe('kiro-cli');
    expect(resolveCliId('29')).toBe('ebsd');
    expect(resolveCliId('30')).toBe('minimax'); // v3.21.0 起已发布，禁止移位
    expect(resolveCliId('31')).toBe('mimocode');
    expect(resolveCliId('32')).toBe('remote-runner');
  });

  it('passes through literal cliIds unchanged', () => {
    expect(resolveCliId('codex')).toBe('codex');
    expect(resolveCliId('codex-app')).toBe('codex-app');
    expect(resolveCliId('opencode')).toBe('opencode');
    expect(resolveCliId('mtr')).toBe('mtr');
    expect(resolveCliId('hermes')).toBe('hermes');
    expect(resolveCliId('ebsd')).toBe('ebsd');
    expect(resolveCliId('pi')).toBe('pi');
    expect(resolveCliId('copilot')).toBe('copilot');
    expect(resolveCliId('grok')).toBe('grok');
    expect(resolveCliId('kiro-cli')).toBe('kiro-cli');
  });

  it('throws on typos and gives retired setup indices a migration notice instead of leaking into bots.json', () => {
    expect(() => resolveCliId('claud-code')).toThrow(/Unknown CLI 适配器 "claud-code"/);
    expect(() => resolveCliId('99')).toThrow(/Unknown CLI 适配器 "99"/);
    expect(() => resolveCliId('12')).toThrow(/Mira App.*已停止官方维护.*botmux setup/);
    expect(() => resolveCliId('19')).toThrow(/Mir CLI.*已停止官方维护.*botmux setup/);
  });
});

describe('normalizeBotConfig', () => {
  it('normalizes custom names before add or reconfigure writes bots.json', () => {
    expect(normalizeBotConfig({
      larkAppId: 'app',
      name: 'Codex Main',
    })).toEqual({
      larkAppId: 'app',
      name: 'Codex-Main',
    });
  });

  it('drops custom names that normalize to empty', () => {
    expect(normalizeBotConfig({
      larkAppId: 'app',
      name: '...',
    })).toEqual({
      larkAppId: 'app',
    });
  });
});

describe('parseBotConfigsJson', () => {
  it('parses a valid bots.json array', () => {
    expect(parseBotConfigsJson('[{"larkAppId":"app"}]', '/tmp/bots.json')).toEqual([
      { larkAppId: 'app' },
    ]);
  });

  it('throws a clear error for invalid JSON', () => {
    expect(() => parseBotConfigsJson('{bad json', '/tmp/bots.json'))
      .toThrow(/Failed to parse \/tmp\/bots\.json/);
  });

  it('throws a clear error when bots.json is not an array', () => {
    expect(() => parseBotConfigsJson('{"larkAppId":"app"}', '/tmp/bots.json'))
      .toThrow(/must contain a JSON array/);
  });
});

describe('assertUniqueBotProcessNames', () => {
  it('rejects duplicate names after normalization', () => {
    expect(() => assertUniqueBotProcessNames([
      { larkAppId: 'app_a', name: 'Codex Main' },
      { larkAppId: 'app_b', name: 'Codex-Main' },
    ])).toThrow(/botmux-Codex-Main.*第 1 条和第 2 条重复/);
  });

  it('rejects collisions between custom numeric names and unnamed index names', () => {
    expect(() => assertUniqueBotProcessNames([
      { larkAppId: 'app_a', name: '1' },
      { larkAppId: 'app_b' },
    ])).toThrow(/botmux-1.*第 1 条和第 2 条重复/);
  });

  it('rejects the reserved dashboard process name', () => {
    expect(() => assertUniqueBotProcessNames([
      { larkAppId: 'app_a', name: 'dashboard' },
    ])).toThrow(/botmux-dashboard.*保留名/);
  });

  it.each(['plugin-demo', 'botmux-plugin-demo'])('rejects the reserved plugin service prefix in %j', name => {
    expect(() => assertUniqueBotProcessNames([
      { larkAppId: 'app_a', name },
    ])).toThrow(/botmux-plugin-demo.*插件 service 保留前缀/);
  });

  it('allows unique process names', () => {
    expect(() => assertUniqueBotProcessNames([
      { larkAppId: 'app_a', name: 'claude-main' },
      { larkAppId: 'app_b' },
    ])).not.toThrow();
  });
});

describe('removeBotConfig', () => {
  it('removes the selected bot without mutating the original list', () => {
    const bots = [
      { larkAppId: 'app_a', name: 'claude-main' },
      { larkAppId: 'app_b', name: 'codex-main' },
      { larkAppId: 'app_c' },
    ];

    const result = removeBotConfig(bots, 'botmux-codex-main');

    expect(result).toEqual({
      index: 1,
      removed: { larkAppId: 'app_b', name: 'codex-main' },
      bots: [
        { larkAppId: 'app_a', name: 'claude-main' },
        { larkAppId: 'app_c' },
      ],
    });
    expect(bots).toHaveLength(3);
  });

  it('returns undefined for an unknown selection', () => {
    expect(removeBotConfig([{ larkAppId: 'app_a' }], 'missing')).toBeUndefined();
  });

  it('allows removing the final bot config by process name', () => {
    const result = removeBotConfig([{ larkAppId: 'app_a' }], 'botmux-0');

    expect(result).toEqual({
      index: 0,
      removed: { larkAppId: 'app_a' },
      bots: [],
    });
  });
});

describe('allowedUsers entry validation', () => {
  it('isValidAllowedUserEntry accepts ou_ open_ids and full emails, rejects prefixes', () => {
    expect(isValidAllowedUserEntry('ou_abc123')).toBe(true);
    expect(isValidAllowedUserEntry('alice@example.com')).toBe(true);
    expect(isValidAllowedUserEntry('alice')).toBe(false);
    expect(isValidAllowedUserEntry('alice@company')).toBe(false); // no TLD
    expect(isValidAllowedUserEntry('')).toBe(false);
  });

  it('findInvalidAllowedUserEntries surfaces only the bad entries', () => {
    expect(findInvalidAllowedUserEntries(['ou_a', 'alice@example.com', 'bob', 'carol']))
      .toEqual(['bob', 'carol']);
    expect(findInvalidAllowedUserEntries(['ou_a', 'alice@example.com'])).toEqual([]);
  });

  it('hasOwnerEntry is true only when an ou_/email entry exists', () => {
    expect(hasOwnerEntry(['ou_a'])).toBe(true);
    expect(hasOwnerEntry(['alice@example.com'])).toBe(true);
    expect(hasOwnerEntry(['alice'])).toBe(false);
    expect(hasOwnerEntry([])).toBe(false);
    expect(hasOwnerEntry(undefined)).toBe(false);
  });
});

describe('assertOwnerWhenChatGroups', () => {
  it('throws when allowedChatGroups is set but no owner in allowedUsers', () => {
    expect(() => assertOwnerWhenChatGroups({ allowedChatGroups: ['oc_team'] }))
      .toThrow(/owner/);
    expect(() => assertOwnerWhenChatGroups({ allowedChatGroups: ['oc_team'], allowedUsers: [] }))
      .toThrow(/owner/);
  });

  it('passes when an owner exists or no chat groups configured', () => {
    expect(() => assertOwnerWhenChatGroups({ allowedChatGroups: ['oc_team'], allowedUsers: ['ou_admin'] }))
      .not.toThrow();
    expect(() => assertOwnerWhenChatGroups({ allowedChatGroups: ['oc_team'], allowedUsers: ['admin@example.com'] }))
      .not.toThrow();
    expect(() => assertOwnerWhenChatGroups({})).not.toThrow();
    expect(() => assertOwnerWhenChatGroups({ allowedUsers: [] })).not.toThrow();
  });
});
