import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  readGlobalConfig,
  writePersonalSubstituteConfig,
  writePersonalSubstituteMigrationConfig,
} from '../src/global-config.js';
import { migratePersonalSubstitute, type PersonalSubstituteMigrationDeps } from '../src/services/personal-substitute-migration.js';
import type { PersonalSubstituteGlobalConfig } from '../src/core/personal-substitute-config.js';
import { resolveGuestToolPolicy } from '../src/core/guest-tool-policy.js';
import { personalSubstituteRevision } from '../src/core/personal-substitute-revision.js';
import {
  composeEffectiveSubstituteMode,
  isPersonalSubstituteOwnerSender,
  personalSubstituteTrustAdmission,
  type EffectivePersonalSubstituteMode,
} from '../src/core/personal-substitute-runtime.js';
import {
  parsePersonalSubstituteSettings,
  personalSubstituteConfigForSave,
} from '../src/dashboard/web/personal-substitute-settings.js';

function bot(larkAppId: string, replyAsOwner: boolean, patch: Record<string, unknown> = {}): any {
  return {
    larkAppId,
    cliId: 'claude-code',
    backendType: 'tmux',
    apiOnly: false,
    substituteMode: {
      enabled: true,
      targets: [{ openId: `ou_${larkAppId}` }],
      replyAsOwner,
      keywords: ['legacy'],
      customFutureField: { keep: true },
    },
    ...patch,
  };
}

function harness(bots: any[]) {
  let current: PersonalSubstituteGlobalConfig | undefined;
  const calls: string[] = [];
  const failures = new Set<string>();
  const deps: PersonalSubstituteMigrationDeps = {
    loadBots: () => bots,
    readCurrent: () => current,
    writeGlobal: config => { calls.push('global'); current = structuredClone(config); },
    clearLegacyOwner: async appId => {
      calls.push(`clear:${appId}`);
      if (failures.has(appId)) throw new Error('injected_cleanup_failure');
      const entry = bots.find(item => item.larkAppId === appId);
      delete entry.substituteMode.replyAsOwner;
    },
  };
  return { deps, calls, failures, current: () => current };
}

describe('personal substitute one-click migration', () => {
  it('keeps the format on an older form retry and allows an explicit switch', async () => {
    const h = harness([bot('cli_a', true)]);
    const migrate = (config: PersonalSubstituteGlobalConfig) =>
      migratePersonalSubstitute({ targetBotAppId: 'cli_a', config: { enableDm: false, ...config } }, h.deps);
    await migrate({ enabled: true, replyFormat: 'card' });
    await migrate({ enabled: true });
    expect(h.current()?.replyFormat).toBe('card');
    await migrate({ enabled: true, replyFormat: 'post' });
    expect(h.current()?.replyFormat).toBe('post');
  });

  it('rejects a stale migration before global write or legacy cleanup', async () => {
    const h = harness([bot('cli_a', true)]);
    await expect(migratePersonalSubstitute({ targetBotAppId: 'cli_a', revision: 'stale' }, h.deps))
      .rejects.toThrow('personalSubstitute_config_changed');
    expect(h.calls).toEqual([]);
  });

  it('commits the unique global target before cleaning every legacy Bot', async () => {
    const bots = [bot('cli_a', true), bot('cli_b', true), bot('cli_c', false)];
    const h = harness(bots);
    const result = await migratePersonalSubstitute({ targetBotAppId: 'cli_b' }, h.deps);

    expect(h.calls).toEqual(['global', 'clear:cli_a', 'clear:cli_b']);
    expect(h.current()).toMatchObject({
      enabled: true,
      targetBotAppId: 'cli_b',
      targets: [{ openId: 'ou_cli_b' }],
      readOnlyTools: true,
      allowExternal: false,
    });
    expect(h.current()).not.toHaveProperty('keywords');
    expect(bots[0].substituteMode).toMatchObject({ enabled: true, keywords: ['legacy'], customFutureField: { keep: true } });
    expect(bots[0].substituteMode.replyAsOwner).toBeUndefined();
    expect(bots[2].substituteMode.replyAsOwner).toBe(false);
    expect(result.failed).toEqual([]);
  });

  it('keeps global suppression after a partial cleanup and retries the remaining Bot', async () => {
    const bots = [bot('cli_a', true), bot('cli_b', true)];
    const h = harness(bots);
    h.failures.add('cli_a');
    const first = await migratePersonalSubstitute({ targetBotAppId: 'cli_b' }, h.deps);
    expect(first).toMatchObject({ ok: true, failed: [{ larkAppId: 'cli_a', reason: 'injected_cleanup_failure' }] });
    expect(h.current()).toMatchObject({ enabled: true, targetBotAppId: 'cli_b' });
    expect(bots[0].substituteMode.replyAsOwner).toBe(true);

    h.failures.delete('cli_a');
    const second = await migratePersonalSubstitute({ targetBotAppId: 'cli_b' }, h.deps);
    expect(second.failed).toEqual([]);
    expect(bots.every(item => item.substituteMode.replyAsOwner === undefined)).toBe(true);
  });

  it('copies supported legacy policy without moving per-Bot chat lists or keywords into global config', async () => {
    const bots = [bot('cli_a', true, {
      substituteMode: {
        enabled: true,
        targets: [{ openId: 'ou_owner_a' }],
        replyAsOwner: true,
        chats: ['oc_only'],
        excludedChats: ['oc_blocked'],
        keywords: ['urgent'],
        replyMode: 'quote',
        readOnlyTools: false,
        ownerSendSignature: '— legacy',
      },
    })];
    const h = harness(bots);
    await h.deps.writeGlobal({
      enabled: false,
      targetBotAppId: 'cli_a',
      replyMode: 'thread',
      readOnlyTools: true,
    });
    const result = await migratePersonalSubstitute({ targetBotAppId: 'cli_a' }, h.deps);
    expect(result.config).toMatchObject({
      replyMode: 'quote',
      readOnlyTools: false,
      ownerSendSignature: '— legacy',
    });
    for (const key of ['chatScope', 'chats', 'excludedChats', 'keywords']) {
      expect(result.config).not.toHaveProperty(key);
    }
    expect(bots[0].substituteMode).toMatchObject({
      chats: ['oc_only'],
      excludedChats: ['oc_blocked'],
      keywords: ['urgent'],
    });
  });

  it('rejects silently switching an already-active target during migration', async () => {
    const bots = [bot('cli_a', true), bot('cli_b', true)];
    const h = harness(bots);
    await migratePersonalSubstitute({ targetBotAppId: 'cli_b' }, h.deps);
    h.calls.length = 0;
    await expect(migratePersonalSubstitute({ targetBotAppId: 'cli_a' }, h.deps))
      .rejects.toThrow('personalSubstitute_target_conflict');
    expect(h.calls).toEqual([]);
  });

  it('validates target existence and read-only launch support before writing', async () => {
    const bots = [bot('cli_a', true, { cliId: 'opencode' })];
    const h = harness(bots);
    await expect(migratePersonalSubstitute({ targetBotAppId: 'cli_missing' }, h.deps))
      .rejects.toThrow('personalSubstitute_target_unknown');
    await expect(migratePersonalSubstitute({ targetBotAppId: 'cli_a' }, h.deps))
      .rejects.toThrow('personalSubstitute_read_only_cli_unsupported');
    expect(h.calls).toEqual([]);

    bots[0].cliId = 'codex';
    bots[0].substituteMode.readOnlyTools = false;
    const result = await migratePersonalSubstitute({ targetBotAppId: 'cli_a' }, h.deps);
    expect(result.config.readOnlyTools).toBe(false);
  });

  it('accepts Codex App isolated delivery but rejects ordinary Codex read-only mode', async () => {
    const accepted = harness([bot('cli_a', true, { cliId: 'codex-app' })]);
    const result = await migratePersonalSubstitute({ targetBotAppId: 'cli_a' }, accepted.deps);
    expect(result.config.readOnlyTools).toBe(true);
    expect(accepted.calls).toEqual(['global', 'clear:cli_a']);

    const rejected = harness([bot('cli_a', true, { cliId: 'codex' })]);
    await expect(migratePersonalSubstitute({ targetBotAppId: 'cli_a' }, rejected.deps))
      .rejects.toThrow('personalSubstitute_read_only_cli_unsupported');
    expect(rejected.calls).toEqual([]);
  });

  it('shares apiOnly and transcript capability rejection with ordinary settings', async () => {
    const bots = [bot('cli_a', true, { apiOnly: true })];
    const h = harness(bots);
    await expect(migratePersonalSubstitute({ targetBotAppId: 'cli_a' }, h.deps))
      .rejects.toThrow('personalSubstitute_target_apiOnly');
    expect(h.calls).toEqual([]);

    bots[0].apiOnly = false;
    bots[0].cliId = 'antigravity';
    bots[0].sandbox = 'scratch';
    bots[0].substituteMode.readOnlyTools = false;
    await expect(migratePersonalSubstitute({ targetBotAppId: 'cli_a' }, h.deps))
      .rejects.toThrow('personalSubstitute_transcript_unsupported');
    expect(h.calls).toEqual([]);
  });

  it('inherits the selected legacy owner when a freshly selected dashboard draft has no target rows', async () => {
    const bots = [bot('cli_a', true)];
    const h = harness(bots);
    const result = await migratePersonalSubstitute({
      targetBotAppId: 'cli_a',
      config: { enabled: false, targetBotAppId: 'cli_a', targets: [], enableDm: false, readOnlyTools: true },
    }, h.deps);
    expect(result.config).toMatchObject({ enabled: true, targets: [{ openId: 'ou_cli_a' }] });
  });

  it('uses a supplied validated form without reading stale legacy fields over it', async () => {
    const bots = [bot('cli_a', true)];
    const h = harness(bots);
    const result = await migratePersonalSubstitute({
      targetBotAppId: 'cli_a',
      config: {
        enabled: true,
        targetBotAppId: 'cli_a',
        targets: [{ openId: 'ou_new' }],
        enableDm: false,
        triggerPrefixes: ['/assistant'],
        customPrompt: 'Brief answers',
        readOnlyTools: true,
      },
    }, h.deps);
    expect(result.config).toMatchObject({ targets: [{ openId: 'ou_new' }], triggerPrefixes: ['/assistant'], customPrompt: 'Brief answers' });
  });
  it('reuses the platform capability gate before any migration write', async () => {
    const bots = [bot('cli_a', true)];
    const h = harness(bots);
    const validatePlatform = vi.fn(async () => ({ ok: false as const, error: 'personalSubstitute_platform_unavailable' }));
    h.deps.validatePlatform = validatePlatform;
    await expect(migratePersonalSubstitute({
      targetBotAppId: 'cli_a',
      config: {
        enabled: true, targetBotAppId: 'cli_a', transport: 'platform', enableDm: false,
        targets: [{ openId: 'ou_new' }], readOnlyTools: true,
      },
    }, h.deps)).rejects.toThrow('personalSubstitute_platform_unavailable');
    expect(validatePlatform).toHaveBeenCalledOnce();
    expect(h.calls).toEqual([]);
    expect(bots[0].substituteMode.replyAsOwner).toBe(true);
  });

  it('rejects an operator disable that lands while platform validation is waiting', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'botmux-migration-intervention-'));
    const configPath = join(directory, 'config.json');
    vi.stubEnv('BOTMUX_GLOBAL_CONFIG_FILE', configPath);
    const bots = [bot('cli_a', true)];
    const h = harness(bots);
    let release!: () => void;
    const validation = new Promise<{ ok: true }>(resolve => { release = () => resolve({ ok: true }); });
    h.deps.validatePlatform = vi.fn(() => validation);
    h.deps.readCurrent = () => readGlobalConfig({ fresh: true }).personalSubstitute;
    h.deps.writeGlobal = (config, expectedCurrent) => {
      writePersonalSubstituteMigrationConfig(config, { current: expectedCurrent });
    };
    try {
      writePersonalSubstituteConfig({
        enabled: true, targetBotAppId: 'cli_a', transport: 'platform', enableDm: false,
        targets: [{ openId: 'ou_cli_a' }], readOnlyTools: true,
      });
      const pending = migratePersonalSubstitute({
        targetBotAppId: 'cli_a',
        config: {
          enabled: true, targetBotAppId: 'cli_a', transport: 'platform', enableDm: false,
          targets: [{ openId: 'ou_cli_a' }], readOnlyTools: true,
        },
      }, h.deps);
      await vi.waitFor(() => expect(h.deps.validatePlatform).toHaveBeenCalledOnce());
      // A same-target operator disable used to be overwritten after the await.
      writePersonalSubstituteConfig({
        enabled: false, targetBotAppId: 'cli_a', transport: 'platform', enableDm: false,
        targets: [{ openId: 'ou_cli_a' }], readOnlyTools: true,
      });
      release();
      await expect(pending).rejects.toThrow('personalSubstitute_config_changed');
      expect(readGlobalConfig({ fresh: true }).personalSubstitute).toMatchObject({ enabled: false });
      expect(h.calls).toEqual([]);
      expect(bots[0].substituteMode.replyAsOwner).toBe(true);
    } finally {
      vi.unstubAllEnvs();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

it('preserves unique-owner authority through the real browser serializer, migration and fresh disk read', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'botmux-migration-owner-marker-'));
  vi.stubEnv('BOTMUX_GLOBAL_CONFIG_FILE', join(directory, 'config.json'));
  try {
    const current: PersonalSubstituteGlobalConfig = {
      enabled: true, targetBotAppId: 'cli_a', enableDm: false, readOnlyTools: true,
      targets: [{ openId: 'ou_a' }, { openId: 'ou_b' }], legacyUniqueOwnerRequired: true,
    };
    writePersonalSubstituteConfig(current);
    const saved = readGlobalConfig({ fresh: true, strict: true }).personalSubstitute!;
    const browser = personalSubstituteConfigForSave(parsePersonalSubstituteSettings(saved));
    expect(browser).not.toHaveProperty('legacyUniqueOwnerRequired');

    const target = bot('cli_a', true);
    const h = harness([target]);
    h.deps.readCurrent = () => readGlobalConfig({ fresh: true, strict: true }).personalSubstitute;
    h.deps.writeGlobal = (config, expectedCurrent) => {
      writePersonalSubstituteMigrationConfig(config, { current: expectedCurrent });
    };
    await migratePersonalSubstitute({
      targetBotAppId: 'cli_a', revision: personalSubstituteRevision(saved),
      config: { ...browser, targetBotAppId: 'cli_a' },
    }, h.deps);

    const fresh = readGlobalConfig({ fresh: true, strict: true }).personalSubstitute!;
    expect(fresh).toMatchObject({ readOnlyTools: true, legacyUniqueOwnerRequired: true });
    expect(fresh).not.toHaveProperty('tieredAccessEnabled');
    const effective = composeEffectiveSubstituteMode('cli_a', undefined, fresh, target) as EffectivePersonalSubstituteMode;
    for (const openId of ['ou_a', 'ou_b']) {
      const ownerSender = isPersonalSubstituteOwnerSender(effective, { openId, senderType: 'user' });
      expect(ownerSender).toBe(false);
      expect(personalSubstituteTrustAdmission(effective.personalSubstitute, { external: false }, { ownerSender }))
        .toEqual({ allow: true, readOnly: true });
    }
  } finally {
    vi.unstubAllEnvs();
    rmSync(directory, { recursive: true, force: true });
  }
});

it('preserves supported DM options during migration without enabling them for legacy targets or recreating removed keys', async () => {
  const migrate = async (config?: PersonalSubstituteGlobalConfig, botPatch: Record<string, unknown> = {}, confirmAccessExpansion = false) =>
    (await migratePersonalSubstitute({ targetBotAppId: 'cli_a', config, confirmAccessExpansion }, harness([bot('cli_a', true, botPatch)]).deps)).config;
  const legacy = await migrate();
  expect(legacy.enableDm).toBe(false);
  expect(legacy).not.toHaveProperty('dmScope');
  expect(legacy).not.toHaveProperty('topicGroups');
  expect(legacy).not.toHaveProperty('topicActiveSessionTrigger');
  expect(legacy.dmReplyMode).toBeUndefined();
  const options = { enabled: true, enableDm: true,
    replyMode: 'quote', dmReplyMode: 'thread' } as const;
  expect(await migrate(options, {}, true)).toMatchObject(options);
  expect(await migrate(options, { model: 'fixture' }, true)).toMatchObject(options);
});

it('requires confirmation before migrating legacy readonly replies to an explicit off target', async () => {
  const target = bot('cli_a', true, { guestToolPolicy: 'off' });
  target.substituteMode.readOnlyTools = true;
  const h = harness([target]);
  await expect(migratePersonalSubstitute({ targetBotAppId: 'cli_a' }, h.deps))
    .rejects.toThrow('personalSubstitute_confirm_access_expansion');
  expect(h.calls).toEqual([]);
  expect(target.substituteMode.replyAsOwner).toBe(true);

  const result = await migratePersonalSubstitute({ targetBotAppId: 'cli_a', confirmAccessExpansion: true }, h.deps);
  expect(result.config.readOnlyTools).toBe(true);
  expect(resolveGuestToolPolicy(target, result.config)).toEqual({ mode: 'off', source: 'configured' });
  expect(h.calls).toEqual(['global', 'clear:cli_a']);
});

it('requires confirmation when an enabled global block without a target hides legacy read-only', async () => {
  const target = bot('cli_a', true, { guestToolPolicy: 'off' });
  target.substituteMode.readOnlyTools = true;
  const h = harness([target]);
  h.deps.readCurrent = () => ({ enabled: true, readOnlyTools: false });

  await expect(migratePersonalSubstitute({ targetBotAppId: 'cli_a' }, h.deps))
    .rejects.toThrow('personalSubstitute_confirm_access_expansion');
  expect(h.calls).toEqual([]);
  expect(target.substituteMode.replyAsOwner).toBe(true);
});

it('requires confirmation when the current target has no matchable owner targets', async () => {
  const target = bot('cli_a', true, { guestToolPolicy: 'off' });
  target.substituteMode.readOnlyTools = true;
  const h = harness([target]);
  h.deps.readCurrent = () => ({ enabled: true, targetBotAppId: 'cli_a', targets: [], readOnlyTools: false });

  await expect(migratePersonalSubstitute({ targetBotAppId: 'cli_a' }, h.deps))
    .rejects.toThrow('personalSubstitute_confirm_access_expansion');
  expect(h.calls).toEqual([]);
  expect(target.substituteMode.replyAsOwner).toBe(true);
});

it('requires confirmation before activating unrestricted replies suppressed by empty global targets', async () => {
  const target = bot('cli_a', true, { guestToolPolicy: 'off' });
  target.substituteMode.readOnlyTools = false;
  const h = harness([target]);
  h.deps.readCurrent = () => ({ enabled: true, targetBotAppId: 'cli_a', targets: [], readOnlyTools: false });

  await expect(migratePersonalSubstitute({ targetBotAppId: 'cli_a' }, h.deps))
    .rejects.toThrow('personalSubstitute_confirm_access_expansion');
  expect(h.calls).toEqual([]);
  expect(target.substituteMode.replyAsOwner).toBe(true);
});

it('strips retired per-Bot keys during production migration cleanup and preserves future fields', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'botmux-migration-strip-'));
  const configPath = join(directory, 'config.json');
  const botsPath = join(directory, 'bots.json');
  vi.stubEnv('BOTMUX_GLOBAL_CONFIG_FILE', configPath);
  vi.stubEnv('BOTS_CONFIG', botsPath);
  writeFileSync(configPath, JSON.stringify({ personalSubstitute: { enabled: false } }));
  writeFileSync(botsPath, JSON.stringify([{
    larkAppId: 'cli_migrationstrip', larkAppSecret: 'fixture', cliId: 'claude-code',
    substituteMode: {
      enabled: true, targets: [{ openId: 'ou_owner' }], replyAsOwner: true,
      chats: ['oc_legacy'], excludedChats: ['oc_legacy_blocked'], keywords: ['legacy-keyword'],
      topicGroups: { malformed: true }, topicActiveSessionTrigger: ['malformed'],
      futureNested: { keep: true },
    },
  }]));
  try {
    const result = await migratePersonalSubstitute({ targetBotAppId: 'cli_migrationstrip' });
    expect(result.failed).toEqual([]);
    const saved = JSON.parse(readFileSync(botsPath, 'utf8'))[0].substituteMode;
    expect(saved).not.toHaveProperty('replyAsOwner');
    expect(saved).not.toHaveProperty('topicGroups');
    expect(saved).not.toHaveProperty('topicActiveSessionTrigger');
    expect(saved).toMatchObject({
      chats: ['oc_legacy'], excludedChats: ['oc_legacy_blocked'], keywords: ['legacy-keyword'],
    });
    expect(saved.futureNested).toEqual({ keep: true });
  } finally {
    vi.unstubAllEnvs();
    rmSync(directory, { recursive: true, force: true });
  }
});
