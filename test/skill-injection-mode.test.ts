import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { globalConfigPath, invalidateGlobalConfigCache } from '../src/global-config.js';
import {
  resolveSkillInjectionMode,
  globalBuiltinSkillInjectionDefault,
  resolveSkillInjectionModeForApp,
  shouldInstallGlobalSkills,
  resolveSkillInjectionSupport,
  builtinSkillEntries,
  builtinSkillContent,
  buildBuiltinSkillCatalogBlock,
  builtinSkillHelpPointer,
  builtinSkillBlockForInjectsSessionContext,
  isSkillInjectionMode,
} from '../src/skills/injection-mode.js';
import { createCliAdapterSync } from '../src/adapters/cli/registry.js';
import { createQodercliAdapter } from '../src/adapters/cli/qodercli.js';
import { createGrokAdapter } from '../src/adapters/cli/grok.js';
import { createGeniusAdapter } from '../src/adapters/cli/genius.js';
import { createCodebuddyAdapter } from '../src/adapters/cli/codebuddy.js';
import { qoderReadIsolationRedirectSupported } from '../src/adapters/cli/read-isolation.js';
import { buildNewTopicPrompt } from '../src/core/session-manager.js';
import { runSkillsAdminCommand } from '../src/core/skills/cli-admin-command.js';
import { readFileSync } from 'node:fs';
import { invalidateCustomizationCache, setSkillOverrideBody } from '../src/services/customization-store.js';
import * as sessionStore from '../src/services/session-store.js';
import { cliSelectionSnapshot } from '../src/core/cli-selection-snapshot.js';

const APP = 'cli_app_codex';

function writeConfig(obj: unknown): void {
  mkdirSync(dirname(globalConfigPath()), { recursive: true });
  writeFileSync(globalConfigPath(), JSON.stringify(obj));
  invalidateGlobalConfigCache();
}

function writeBots(entries: unknown[], home: string): void {
  const p = join(home, 'bots.json');
  writeFileSync(p, JSON.stringify(entries));
  vi.stubEnv('BOTS_CONFIG', p);
}

function codexBot(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { larkAppId: APP, larkAppSecret: 'secret', cliId: 'codex', ...extra };
}

describe('skill injection-mode resolution', () => {
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'botmux-skill-mode-'));
    vi.stubEnv('HOME', home);
    // Keep codex's skillsDir at <home>/.codex/skills (not a stray CODEX_HOME).
    vi.stubEnv('CODEX_HOME', '');
    invalidateGlobalConfigCache();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    invalidateGlobalConfigCache();
    rmSync(home, { recursive: true, force: true });
  });

  it('defaults to prompt when nothing is configured', () => {
    expect(globalBuiltinSkillInjectionDefault()).toBe('prompt');
    expect(resolveSkillInjectionMode(undefined)).toBe('prompt');
  });

  it('machine-wide skills.builtinInjection overrides the default', () => {
    writeConfig({ skills: { builtinInjection: 'global' } });
    expect(globalBuiltinSkillInjectionDefault()).toBe('global');
    expect(resolveSkillInjectionMode(undefined)).toBe('global');
  });

  it('ignores a bogus machine-wide value and keeps prompt', () => {
    writeConfig({ skills: { builtinInjection: 'nonsense' } });
    expect(globalBuiltinSkillInjectionDefault()).toBe('prompt');
  });

  it('per-bot override beats the machine default', () => {
    writeConfig({ skills: { builtinInjection: 'global' } });
    expect(resolveSkillInjectionMode('off')).toBe('off');
    expect(resolveSkillInjectionMode('prompt')).toBe('prompt');
    // unrecognised per-bot value falls back to the machine default (global here)
    expect(resolveSkillInjectionMode('bogus')).toBe('global');
  });

  it('isSkillInjectionMode narrows the three valid values only', () => {
    expect(isSkillInjectionMode('global')).toBe(true);
    expect(isSkillInjectionMode('prompt')).toBe(true);
    expect(isSkillInjectionMode('off')).toBe(true);
    expect(isSkillInjectionMode('native')).toBe(false);
    expect(isSkillInjectionMode(undefined)).toBe(false);
  });

  it('resolveSkillInjectionModeForApp reads the bot override by larkAppId', () => {
    writeBots([codexBot({ skillInjection: 'off' })], home);
    expect(resolveSkillInjectionModeForApp(APP)).toBe('off');
    // unknown app → machine default
    expect(resolveSkillInjectionModeForApp('cli_unknown')).toBe('prompt');
    // no app id → machine default
    expect(resolveSkillInjectionModeForApp(undefined)).toBe('prompt');
  });

  it('redirected AtomCode changes only global delivery to prompt for the effective launch', () => {
    const atom = (extra: Record<string, unknown> = {}) => codexBot({
      cliId: 'atomcode', sandbox: true, skillInjection: 'global', ...extra,
    });
    vi.stubEnv('SESSION_DATA_DIR', join(home, '.botmux', 'data'));

    writeBots([atom()], home);
    expect(resolveSkillInjectionModeForApp(APP, { cliId: 'atomcode', backendType: 'pty' })).toBe('prompt');
    writeBots([atom({ sandbox: false })], home);
    expect(resolveSkillInjectionModeForApp(APP, { cliId: 'atomcode', backendType: 'pty' })).toBe('global');
    writeBots([atom({ readIsolation: true, sandbox: false })], home);
    expect(resolveSkillInjectionModeForApp(APP, { cliId: 'atomcode', backendType: 'pty' })).toBe('prompt');
    writeBots([atom({ sandbox: 'scratch' })], home);
    expect(resolveSkillInjectionModeForApp(APP, { cliId: 'atomcode', backendType: 'pty' })).toBe('global');
    writeBots([atom({ wrapperCli: 'shim' })], home);
    expect(resolveSkillInjectionModeForApp(APP, { cliId: 'atomcode', backendType: 'pty' })).toBe('global');
    writeBots([atom({ skillInjection: 'off' })], home);
    expect(resolveSkillInjectionModeForApp(APP, { cliId: 'atomcode', backendType: 'pty' })).toBe('off');
    writeBots([atom({ assistantMode: true, sandbox: false })], home);
    expect(resolveSkillInjectionModeForApp(APP, { cliId: 'atomcode', backendType: 'pty' })).toBe('prompt');
    expect(resolveSkillInjectionModeForApp(APP, { cliId: 'atomcode', backendType: 'riff' })).toBe('global');

    // /cli may select AtomCode even when the bot's default CLI is different.
    writeBots([codexBot({ sandbox: true, skillInjection: 'global' })], home);
    expect(resolveSkillInjectionModeForApp(APP, { cliId: 'atomcode', backendType: 'pty' })).toBe('prompt');
    expect(resolveSkillInjectionModeForApp(APP, { cliId: 'codex', backendType: 'pty' })).toBe('global');

    // Without SESSION_DATA_DIR the worker cannot redirect either.
    writeBots([atom()], home);
    vi.stubEnv('SESSION_DATA_DIR', '');
    expect(resolveSkillInjectionModeForApp(APP, { cliId: 'atomcode', backendType: 'pty' })).toBe('global');
  });

  it('redirected Qoder CLI changes only global delivery to prompt for the effective launch', () => {
    const qoder = (extra: Record<string, unknown> = {}) => codexBot({
      cliId: 'qodercli', sandbox: true, skillInjection: 'global', ...extra,
    });
    const redirectedMode = qoderReadIsolationRedirectSupported('qodercli', process.platform) ? 'prompt' : 'global';
    vi.stubEnv('SESSION_DATA_DIR', join(home, '.botmux', 'data'));
    vi.stubEnv('BOTMUX_SANDBOX', '');

    writeBots([qoder({ readIsolation: true, sandbox: true })], home);
    expect(resolveSkillInjectionModeForApp(APP, { cliId: 'qodercli', backendType: 'pty' })).toBe(redirectedMode);
    writeBots([qoder({ sandbox: 'oncall' })], home);
    expect(resolveSkillInjectionModeForApp(APP, { cliId: 'qodercli', backendType: 'pty' })).toBe(redirectedMode);
    writeBots([qoder({ readIsolation: true, sandbox: false })], home);
    expect(resolveSkillInjectionModeForApp(APP, { cliId: 'qodercli', backendType: 'pty' })).toBe(redirectedMode);
    writeBots([qoder({ assistantMode: true, sandbox: false })], home);
    expect(resolveSkillInjectionModeForApp(APP, { cliId: 'qodercli', backendType: 'pty' })).toBe(redirectedMode);

    writeBots([qoder({ skillInjection: 'off', readIsolation: true })], home);
    expect(resolveSkillInjectionModeForApp(APP, { cliId: 'qodercli', backendType: 'pty' })).toBe('off');

    writeBots([qoder({ readIsolation: false, sandbox: false })], home);
    expect(resolveSkillInjectionModeForApp(APP, { cliId: 'qodercli', backendType: 'pty' })).toBe('global');
    writeBots([qoder({ sandbox: 'scratch' })], home);
    expect(resolveSkillInjectionModeForApp(APP, { cliId: 'qodercli', backendType: 'pty' })).toBe('global');
    writeBots([qoder({ wrapperCli: 'shim' })], home);
    expect(resolveSkillInjectionModeForApp(APP, { cliId: 'qodercli', backendType: 'pty' })).toBe('global');
    expect(resolveSkillInjectionModeForApp(APP, { cliId: 'qodercli', backendType: 'pty', wrapperCli: null })).toBe(redirectedMode);

    // Remote backends never run the local bwrap redirect.
    writeBots([qoder({ readIsolation: true, sandbox: true })], home);
    expect(resolveSkillInjectionModeForApp(APP, { cliId: 'qodercli', backendType: 'riff' })).toBe('global');
    expect(resolveSkillInjectionModeForApp(APP, { cliId: 'qodercli', backendType: 'remote-runner' })).toBe('global');

    // /cli launch overrides: qodercli selected on another bot, or another CLI selected on a qodercli bot.
    writeBots([codexBot({ sandbox: true, skillInjection: 'global' })], home);
    expect(resolveSkillInjectionModeForApp(APP, { cliId: 'qodercli', backendType: 'pty' })).toBe(redirectedMode);
    expect(resolveSkillInjectionModeForApp(APP, { cliId: 'codex', backendType: 'pty' })).toBe('global');

    writeBots([qoder({ readIsolation: true, sandbox: true })], home);
    expect(resolveSkillInjectionModeForApp(APP, { cliId: 'claude-code', backendType: 'pty' })).toBe('global');

    // Without SESSION_DATA_DIR the worker cannot redirect either.
    vi.stubEnv('SESSION_DATA_DIR', '');
    expect(resolveSkillInjectionModeForApp(APP, { cliId: 'qodercli', backendType: 'pty' })).toBe('global');
  });

  describe('shouldInstallGlobalSkills (per shared dir, union across bots)', () => {
    const codexSkillsDir = () => createCliAdapterSync('codex').skillsDir!;

    it('zero-injection bots do not install global skills, while another bot sharing the directory still can', () => {
      const sub = { larkAppId: 'sub', larkAppSecret: 'secret', cliId: 'traex', promptInjection: 'none', skillInjection: 'global' };
      const lead = { larkAppId: 'lead', larkAppSecret: 'secret', cliId: 'coco', skillInjection: 'global' };
      const skillsDir = createCliAdapterSync('traex').skillsDir!;
      writeBots([sub], home);
      expect(shouldInstallGlobalSkills(skillsDir)).toBe(false);
      writeBots([sub, lead], home);
      expect(shouldInstallGlobalSkills(skillsDir)).toBe(true);
      writeBots([sub, { ...lead, skillInjection: 'prompt' }], home);
      expect(shouldInstallGlobalSkills(skillsDir)).toBe(false);
    });

    it('false when every bot on the dir is prompt/off', () => {
      writeBots([codexBot({ skillInjection: 'prompt' })], home);
      expect(shouldInstallGlobalSkills(codexSkillsDir())).toBe(false);
    });

    it('true when some bot on the dir resolves to global (explicit override)', () => {
      writeBots([codexBot({ skillInjection: 'global' })], home);
      expect(shouldInstallGlobalSkills(codexSkillsDir())).toBe(true);
    });

    it('true when the machine default is global and the bot has no override', () => {
      writeConfig({ skills: { builtinInjection: 'global' } });
      writeBots([codexBot()], home);
      expect(shouldInstallGlobalSkills(codexSkillsDir())).toBe(true);
    });

    it('false for an unrelated dir even if a codex bot wants global', () => {
      writeBots([codexBot({ skillInjection: 'global' })], home);
      expect(shouldInstallGlobalSkills(join(home, '.config', 'opencode', 'skills'))).toBe(false);
    });

    it('honors per-bot ATOMCODE_HOME so an isolated global atomcode bot does not pollute the default skills dir', () => {
      const isolatedHome = join(home, 'isolated-atomcode');
      const globalBot = {
        larkAppId: 'ac_global',
        larkAppSecret: 'secret',
        cliId: 'atomcode',
        skillInjection: 'global',
        env: { ATOMCODE_HOME: isolatedHome },
      };
      const zeroBot = {
        larkAppId: 'ac_zero',
        larkAppSecret: 'secret',
        cliId: 'atomcode',
        promptInjection: 'none',
      };
      writeBots([globalBot, zeroBot], home);
      expect(shouldInstallGlobalSkills(join(home, '.atomcode', 'skills'))).toBe(false);
      expect(shouldInstallGlobalSkills(join(isolatedHome, 'skills'))).toBe(true);
    });

    it('composes the global sessionEnv layer before bot env when resolving atomcode skills dirs (cross-bot wrong-dir pollution)', () => {
      // Review #6145598072 P2: the install gate must use the same
      // resolveSessionEnv composition as the launch path (global sessionEnv →
      // bot env/envUnset), otherwise a machine-wide ATOMCODE_HOME routes the
      // global bot elsewhere while the gate still installs into the default
      // dir that another zero-injection bot actually uses.
      const globalIsolated = join(home, 'global-isolated-atomcode');
      const botOverrideHome = join(home, 'bot-override-atomcode');
      const zeroDefaultHome = join(home, '.atomcode');
      writeConfig({ sessionEnv: { set: { ATOMCODE_HOME: globalIsolated } } });
      const globalLayerBot = {
        larkAppId: 'ac_global_layer',
        larkAppSecret: 'secret',
        cliId: 'atomcode',
        skillInjection: 'global',
      };
      const overrideGlobalBot = {
        larkAppId: 'ac_bot_override',
        larkAppSecret: 'secret',
        cliId: 'atomcode',
        skillInjection: 'global',
        env: { ATOMCODE_HOME: botOverrideHome },
      };
      const zeroBot = {
        larkAppId: 'ac_zero_default',
        larkAppSecret: 'secret',
        cliId: 'atomcode',
        promptInjection: 'none',
        env: { ATOMCODE_HOME: zeroDefaultHome },
      };
      writeBots([globalLayerBot, overrideGlobalBot, zeroBot], home);
      // The zero-injection bot's explicit dir is the shared default: no
      // global-mode bot resolves there, so the gate must not mark it for install.
      expect(shouldInstallGlobalSkills(join(zeroDefaultHome, 'skills'))).toBe(false);
      // The global layer and the per-bot override each resolve their own global bot.
      expect(shouldInstallGlobalSkills(join(globalIsolated, 'skills'))).toBe(true);
      expect(shouldInstallGlobalSkills(join(botOverrideHome, 'skills'))).toBe(true);
    });
  });
});

describe('resolveSkillInjectionSupport (dashboard control class)', () => {
  it('classifies the whole CLI matrix by capability', () => {
    // claude-family (incl. the relay/seed forks), cursor, pi, oh-my-pi → dynamic --plugin-dir / --skill injection
    for (const id of ['claude-code', 'seed', 'relay', 'cursor', 'pi', 'oh-my-pi'] as const) {
      expect(resolveSkillInjectionSupport(id)).toBe('dynamic');
    }
    // global skills-dir CLIs → the global|prompt|off knob applies
    for (const id of ['codex', 'opencode', 'coco', 'traex', 'mtr', 'kiro-cli', 'genius', 'grok', 'antigravity'] as const) {
      expect(resolveSkillInjectionSupport(id)).toBe('global');
    }
    // no skill mechanism → control hidden
    for (const id of ['aiden', 'hermes', 'ebsd', 'mir', 'mira', 'codex-app'] as const) {
      expect(resolveSkillInjectionSupport(id)).toBe('none');
    }
  });
});

describe('built-in skill catalog', () => {
  function innerText(block: string): string {
    const match = block.match(/^<botmux_builtin_skills>\n([\s\S]*)\n<\/botmux_builtin_skills>$/);
    expect(match).not.toBeNull();
    return match![1];
  }

  it('lists the unconditional built-ins plus ask when the CLI has no hook', () => {
    const entries = builtinSkillEntries({ asksViaHook: false, whiteboardEnabled: false });
    const names = entries.map((e) => e.name);
    expect(names).toContain('botmux-send');
    expect(names).toContain('botmux-schedule');
    expect(names).toContain('botmux-ask');          // no hook → ask fallback advertised
    expect(names).not.toContain('botmux-whiteboard'); // feature off
    // every entry carries a non-empty description parsed from frontmatter
    expect(entries.every((e) => e.description.length > 0)).toBe(true);
  });

  it('drops the ask skill when the CLI takes over via hook, and adds whiteboard when enabled', () => {
    const entries = builtinSkillEntries({ asksViaHook: true, whiteboardEnabled: true });
    const names = entries.map((e) => e.name);
    expect(names).not.toContain('botmux-ask');
    expect(names).toContain('botmux-whiteboard');
  });

  it('excludeRoutingCovered keeps complex send discoverable but drops fully covered comms skills', () => {
    const names = builtinSkillEntries({ asksViaHook: false, excludeRoutingCovered: true }).map((e) => e.name);
    expect(names).toContain('botmux-send');
    for (const comms of ['botmux-history', 'botmux-quoted', 'botmux-bots']) {
      expect(names).not.toContain(comms);
    }
    // additional capabilities remain
    expect(names).toContain('botmux-schedule');
    expect(names).toContain('botmux-ask');
    // but they are still resolvable via `botmux skill show` (content map is unfiltered)
    expect(builtinSkillContent('botmux-send')).toContain('name: botmux-send');
  });

  it('builds a <botmux_builtin_skills> block that points at `botmux skill show`', () => {
    const entries = builtinSkillEntries({ asksViaHook: false, whiteboardEnabled: false });
    const block = buildBuiltinSkillCatalogBlock(entries);
    expect(block.startsWith('<botmux_builtin_skills>')).toBe(true);
    expect(block.trimEnd().endsWith('</botmux_builtin_skills>')).toBe(true);
    expect(block).toContain('botmux skill show &lt;name&gt;');
    expect(block).toContain('- botmux-send:');
    expect(block).toContain('首次复杂飞书发送前读取');
    expect(block).toContain('JSON.stringify');
    expect(block).toContain('JSON 转义产生的 \\n 当字面量');
    // The compact prompt description must not replace the full/native metadata.
    expect(entries.find((e) => e.name === 'botmux-send')?.description).toContain('向飞书发送消息');
  });

  it('compacts shipped descriptions while retaining every available entry and full on-demand content', () => {
    const entries = builtinSkillEntries({ asksViaHook: false, whiteboardEnabled: true, excludeRoutingCovered: true });
    const block = buildBuiltinSkillCatalogBlock(entries);
    const fullDescriptionChars = entries.reduce((sum, entry) => sum + entry.description.length, 0);
    expect(block.length).toBeLessThan(fullDescriptionChars);
    for (const entry of entries) {
      expect(block).toContain(`- ${entry.name}:`);
      expect(builtinSkillContent(entry.name)).toContain(`name: ${entry.name}`);
    }
    for (const name of ['botmux-schedule', 'botmux-ask', 'botmux-handoff']) {
      const entry = entries.find((entry) => entry.name === name)!;
      expect(block).not.toContain(entry.description);
      expect(entry.content).toContain(entry.description);
    }
  });

  it('retains proactive rename and schedule routing triggers in compact catalogs', () => {
    const entries = builtinSkillEntries({ asksViaHook: false, whiteboardEnabled: false, excludeRoutingCovered: true });
    for (const locale of [undefined, 'en'] as const) {
      const block = buildBuiltinSkillCatalogBlock(entries, locale);
      const renameLine = block.split('\n').find(line => line.startsWith('- botmux-session-rename:'));
      const scheduleLine = block.split('\n').find(line => line.startsWith('- botmux-schedule:'));
      expect(renameLine).toBeDefined();
      expect(scheduleLine).toBeDefined();

      // Discovery behavior: these catalog lines decide whether the model reads the full skill.
      const renameTriggers = locale === 'en' ? ['stage', 'stale'] : ['新阶段', '标题已不准确'];
      const scheduleTriggers = locale === 'en'
        ? ['persistent', 'recurring', 'crontab', 'superpowers:schedule', '/loop']
        : ['持久', 'recurring', 'crontab', 'superpowers:schedule', '/loop'];
      for (const trigger of renameTriggers) expect(renameLine).toContain(trigger);
      for (const trigger of scheduleTriggers) expect(scheduleLine).toContain(trigger);
    }
  });

  it('adds the persistent-schedule boundary only to Remote Runner catalogs', () => {
    const entries = builtinSkillEntries({ asksViaHook: false, whiteboardEnabled: false });
    const remote = buildBuiltinSkillCatalogBlock(entries, 'en', { remoteRunner: true });
    const local = buildBuiltinSkillCatalogBlock(entries, 'en');

    expect(remote).toContain('temporary Remote Runner environment');
    expect(remote).toContain('MUST use the persistent `botmux schedule`');
    expect(remote).toContain('cron_create');
    expect(local).not.toContain('temporary Remote Runner environment');
    expect(local).not.toContain('cron_create');
  });

  it('keeps catalog prose as escaped text instead of nested XML-like tags', () => {
    for (const locale of [undefined, 'en'] as const) {
      const block = buildBuiltinSkillCatalogBlock([{
        name: 'botmux-fixture',
        description: 'Use <fixture> & keep going.',
        content: '',
      }], locale);

      expect(innerText(block)).not.toMatch(/[<>]/);
      expect(block).toContain('&lt;botmux_routing&gt;');
      expect(block).toContain('botmux skill show &lt;name&gt;');
      expect(block).toContain('Use &lt;fixture&gt; &amp; keep going.');
    }
  });

  it('renders an empty block for no entries', () => {
    expect(buildBuiltinSkillCatalogBlock([])).toBe('');
  });

  it('builtinSkillContent resolves known names (incl. conditional ask) and rejects unknown', () => {
    expect(builtinSkillContent('botmux-send')).toContain('name: botmux-send');
    expect(builtinSkillContent('botmux-ask')).toContain('name: botmux-ask');
    expect(builtinSkillContent('botmux-whiteboard')).toContain('name: botmux-whiteboard');
    expect(builtinSkillContent('nope')).toBeUndefined();
  });

  it('help pointer is XML-wrapped and names the CLI help entry point', () => {
    const zh = builtinSkillHelpPointer();
    expect(zh.startsWith('<botmux_builtin_skills>')).toBe(true);
    expect(zh.trimEnd().endsWith('</botmux_builtin_skills>')).toBe(true);
    expect(zh).toContain('botmux --help');
    expect(builtinSkillHelpPointer('en')).toContain('botmux --help');
  });

  it('keeps prompt/off help prose as escaped text instead of nested XML-like tags', () => {
    const zh = builtinSkillHelpPointer();
    const en = builtinSkillHelpPointer('en');

    expect(innerText(zh)).not.toMatch(/[<>]/);
    expect(innerText(en)).not.toMatch(/[<>]/);
    expect(zh).toContain('&lt;botmux_routing&gt;');
    expect(zh).toContain('botmux &lt;子命令&gt; --help');
    expect(en).toContain('&lt;botmux_routing&gt;');
    expect(en).toContain('botmux &lt;cmd&gt; --help');
  });
});

describe('compact catalog with user skill overrides', () => {
  let dataDir: string;
  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'botmux-catalog-override-'));
    vi.stubEnv('SESSION_DATA_DIR', dataDir);
    invalidateCustomizationCache();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    invalidateCustomizationCache();
    rmSync(dataDir, { recursive: true, force: true });
  });

  it.each(['botmux-send', 'botmux-schedule', 'botmux-handoff'])('preserves the explicit %s description', (name) => {
    const description = 'CUSTOM_TRIGGER <fixture> & explicit user rules';
    setSkillOverrideBody(name, `---\nname: ${name}\ndescription: ${description}\n---\nUSER_BODY`);
    const entries = builtinSkillEntries({ asksViaHook: false, excludeRoutingCovered: true });
    const block = buildBuiltinSkillCatalogBlock(entries);
    expect(block).toContain('CUSTOM_TRIGGER &lt;fixture&gt; &amp; explicit user rules');
    expect(builtinSkillContent(name)).toContain('USER_BODY');
  });
});

describe('buildNewTopicPrompt built-in skill delivery (antigravity)', () => {
  // agy 1.5.x loads ~/.gemini/config/skills; before, agy sessions got no
  // built-in skill at all — not even the botmux-ask fallback for when its
  // ask_question hook cannot take a question.
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'botmux-prompt-mode-agy-'));
    vi.stubEnv('HOME', home);
    invalidateGlobalConfigCache();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    invalidateGlobalConfigCache();
    rmSync(home, { recursive: true, force: true });
  });

  it('prompt mode (default) advertises botmux-ask and the other built-ins', () => {
    const p = buildNewTopicPrompt('hi', 'sess-agy', 'antigravity');
    expect(p).toContain('<botmux_builtin_skills>');
    expect(p).toContain('- botmux-ask:');
    expect(p).toContain('- botmux-schedule:');
  });

  it('global mode installs into the directory agy reads instead of inlining', () => {
    writeConfig({ skills: { builtinInjection: 'global' } });
    expect(buildNewTopicPrompt('hi', 'sess-agy', 'antigravity')).not.toContain('<botmux_builtin_skills>');
    writeBots([{ larkAppId: 'cli_app_agy', larkAppSecret: 's', cliId: 'antigravity' }], home);
    expect(shouldInstallGlobalSkills(join(home, '.gemini', 'config', 'skills'))).toBe(true);
  });
});

describe('buildNewTopicPrompt built-in skill delivery (codex)', () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'botmux-prompt-mode-'));
    vi.stubEnv('HOME', home);
    vi.stubEnv('CODEX_HOME', '');
    invalidateGlobalConfigCache();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    invalidateGlobalConfigCache();
    rmSync(home, { recursive: true, force: true });
  });

  const prompt = () => buildNewTopicPrompt('hi', 'sess-1', 'codex');
  const remotePrompt = () => buildNewTopicPrompt(
    'hi', 'sess-remote', 'remote-runner', undefined, undefined, undefined, undefined, undefined,
    { name: 'Bot', openId: 'ou_bot' }, 'en', undefined,
    { larkAppId: APP, chatId: 'oc_remote', sessionBackendType: 'remote-runner' },
  );

  it('prompt mode (default) inlines complex send discovery plus additional skills', () => {
    const p = prompt();
    expect(p).toContain('<botmux_builtin_skills>');
    expect(p).toContain('botmux skill show &lt;name&gt;');
    expect(p).toContain('- botmux-schedule:');
    expect(p).toContain('- botmux-send:');
    expect(p).toContain('首次复杂飞书发送前读取');
    expect(p).not.toContain('- botmux-history:');
    expect(p).not.toContain('botmux --help');
  });

  it('prompt mode exposes the same compact send trigger on genius/grok system-prompt path', () => {
    const block = builtinSkillBlockForInjectsSessionContext(undefined, 'en');
    expect(block).toContain('- botmux-send:');
    expect(block).toContain('Read once before the first complex Lark send');
    expect(block).toContain('JSON.stringify');
    expect(block).toContain('JSON-escaped \\n as literal text');
  });

  it('off mode wraps the help pointer in the same block, no skill list', () => {
    writeConfig({ skills: { builtinInjection: 'off' } });
    const p = prompt();
    expect(p).toContain('<botmux_builtin_skills>');    // XML-wrapped, not a bare line
    expect(p).toContain('botmux --help');
    expect(p).not.toContain('- botmux-schedule:');     // no catalog list in off mode
    expect(p).not.toContain('- botmux-send:');
  });

  it('global mode injects neither catalog nor help pointer (native install handles it)', () => {
    writeConfig({ skills: { builtinInjection: 'global' } });
    const p = prompt();
    expect(p).not.toContain('<botmux_builtin_skills>');
    expect(p).not.toContain('botmux --help');
    expect(p).not.toContain('- botmux-send:');
  });

  it.each(['off', 'global'] as const)(
    'Remote Runner forces only the schedule metadata even when builtin injection is %s',
    mode => {
      writeConfig({ skills: { builtinInjection: mode } });
      const p = remotePrompt();
      expect(p).toContain('- botmux-schedule:');
      expect(p).toContain('temporary Remote Runner environment');
      expect(p).not.toContain('- botmux-send:');
      expect(p).not.toContain('- botmux-ask:');
    },
  );
});

describe('buildNewTopicPrompt AtomCode redirected skill delivery', () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'botmux-atomcode-prompt-mode-'));
    vi.stubEnv('HOME', home);
    vi.stubEnv('SESSION_DATA_DIR', join(home, '.botmux', 'data'));
    invalidateGlobalConfigCache();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    invalidateGlobalConfigCache();
    rmSync(home, { recursive: true, force: true });
  });

  const prompt = () => buildNewTopicPrompt(
    'hi', 'sess-atomcode', 'atomcode', undefined, undefined, undefined, undefined, undefined,
    { name: 'AtomCode', openId: 'ou_bot' }, 'en', undefined,
    { larkAppId: APP, chatId: 'oc_atomcode', sessionBackendType: 'pty' },
  );

  it('global mode falls back to the prompt catalog when AtomCode will redirect', () => {
    writeBots([codexBot({ cliId: 'atomcode', sandbox: true, skillInjection: 'global' })], home);
    const p = prompt();
    expect(p).toContain('<botmux_builtin_skills>');
    expect(p).toContain('- botmux-schedule:');
    expect(p).toContain('- botmux-send:');
    expect(p).not.toContain('botmux --help');
  });

  it('off remains help-only even when AtomCode will redirect', () => {
    writeBots([codexBot({ cliId: 'atomcode', sandbox: true, skillInjection: 'off' })], home);
    const p = prompt();
    expect(p).toContain('<botmux_builtin_skills>');
    expect(p).toContain('botmux --help');
    expect(p).not.toContain('- botmux-schedule:');
  });

  it('non-redirected AtomCode keeps native global delivery', () => {
    writeBots([codexBot({ cliId: 'atomcode', sandbox: false, skillInjection: 'global' })], home);
    const p = prompt();
    expect(p).not.toContain('<botmux_builtin_skills>');
    expect(p).not.toContain('- botmux-schedule:');
  });

  it('uses the effective /cli-selected AtomCode rather than the default bot CLI', () => {
    writeBots([codexBot({ cliId: 'codex', sandbox: true, skillInjection: 'global' })], home);
    const p = prompt();
    expect(p).toContain('<botmux_builtin_skills>');
    expect(p).toContain('- botmux-schedule:');
  });

  it('honors /cli clearing a wrapped default bot before choosing prompt delivery', () => {
    writeBots([codexBot({ cliId: 'codex', sandbox: true, skillInjection: 'global', wrapperCli: 'shim' })], home);
    const selected = cliSelectionSnapshot('atomcode');
    expect(selected.wrapperCli).toBeNull();
    const getSession = vi.spyOn(sessionStore, 'getSession').mockReturnValue({ cliLaunchSnapshot: selected } as any);
    try {
      const p = prompt();
      expect(p).toContain('<botmux_builtin_skills>');
      expect(p).toContain('- botmux-schedule:');
      expect(p).not.toContain('botmux --help');
    } finally {
      getSession.mockRestore();
    }
  });
});

describe('qodercli redirected skill delivery (system-prompt path)', () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'botmux-qodercli-prompt-mode-'));
    vi.stubEnv('HOME', home);
    vi.stubEnv('SESSION_DATA_DIR', join(home, '.botmux', 'data'));
    vi.stubEnv('BOTMUX_SANDBOX', '');
    invalidateGlobalConfigCache();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    invalidateGlobalConfigCache();
    rmSync(home, { recursive: true, force: true });
  });

  const redirected = qoderReadIsolationRedirectSupported('qodercli', process.platform);

  const systemPrompt = (opts: { readIsolation?: boolean } = {}) => {
    const adapter = createQodercliAdapter('/bin/true');
    const args = adapter.buildArgs({
      sessionId: 'sess-qodercli',
      resume: false,
      workingDir: home,
      botName: 'Qoder',
      botOpenId: 'ou_bot',
      larkAppId: APP,
      locale: 'en',
      readIsolation: opts.readIsolation,
      env: { QODER_CONFIG_DIR: join(home, 'isolated-qoder') },
    });
    const idx = args.indexOf('--append-system-prompt');
    return idx >= 0 ? args[idx + 1] : '';
  };

  it('global mode falls back to the prompt catalog in --append-system-prompt when Qoder CLI will redirect', () => {
    writeBots([codexBot({ cliId: 'qodercli', sandbox: true, readIsolation: true, skillInjection: 'global' })], home);
    const p = systemPrompt({ readIsolation: redirected });
    if (redirected) {
      expect(p).toContain('<botmux_builtin_skills>');
      expect(p).toContain('- botmux-schedule:');
      expect(p).toContain('- botmux-send:');
      expect(p).not.toContain('botmux --help');
    } else {
      expect(p).not.toContain('<botmux_builtin_skills>');
    }
  });

  it('off remains help-only even when Qoder CLI will redirect', () => {
    writeBots([codexBot({ cliId: 'qodercli', sandbox: true, readIsolation: true, skillInjection: 'off' })], home);
    const p = systemPrompt({ readIsolation: redirected });
    expect(p).toContain('<botmux_builtin_skills>');
    expect(p).toContain('botmux --help');
    expect(p).not.toContain('- botmux-schedule:');
  });

  it('non-redirected Qoder CLI keeps native global delivery', () => {
    writeBots([codexBot({ cliId: 'qodercli', sandbox: false, readIsolation: false, skillInjection: 'global' })], home);
    const p = systemPrompt({ readIsolation: false });
    expect(p).not.toContain('<botmux_builtin_skills>');
    expect(p).not.toContain('- botmux-schedule:');
  });

  it('honors /cli qodercli on another bot and cleared wrapperCli before choosing prompt delivery', () => {
    writeBots([codexBot({ cliId: 'codex', sandbox: true, skillInjection: 'global', wrapperCli: 'shim' })], home);
    const p = systemPrompt({ readIsolation: redirected });
    if (redirected) {
      expect(p).toContain('<botmux_builtin_skills>');
      expect(p).toContain('- botmux-schedule:');
      expect(p).not.toContain('botmux --help');
    } else {
      expect(p).not.toContain('<botmux_builtin_skills>');
    }
  });

  it.each([
    {
      name: 'frozen sandbox off with live sandbox on',
      bot: { sandbox: true, readIsolation: false },
      actualRedirect: false,
    },
    {
      name: 'frozen sandbox on with live sandbox off',
      bot: { sandbox: false, readIsolation: false },
      actualRedirect: redirected,
    },
    {
      name: 'frozen wrapper present with live wrapper deleted',
      bot: { sandbox: true, readIsolation: false },
      actualRedirect: false,
    },
  ])('uses the worker redirect result instead of live config: $name', ({ bot, actualRedirect }) => {
    writeBots([codexBot({ cliId: 'qodercli', skillInjection: 'global', ...bot })], home);
    const p = systemPrompt({ readIsolation: actualRedirect });
    const hasCatalog = p.includes('<botmux_builtin_skills>') && p.includes('- botmux-schedule:');
    expect(hasCatalog).toBe(actualRedirect);
  });

  it.each([
    { cli: 'grok', flag: '--rules', create: createGrokAdapter },
    { cli: 'genius', flag: '--append-system-prompt', create: createGeniusAdapter },
    { cli: 'codebuddy', flag: '--append-system-prompt', create: createCodebuddyAdapter },
  ])('keeps global delivery when /cli selects $cli on a Qoder bot', ({ cli, flag, create }) => {
    writeBots([codexBot({
      cliId: 'qodercli', sandbox: true, readIsolation: true, skillInjection: 'global',
    })], home);
    const args = create('/bin/true').buildArgs({
      sessionId: `sess-${cli}`,
      resume: true,
      resumeSessionId: `native-${cli}`,
      workingDir: home,
      botName: 'Probe',
      botOpenId: 'ou_bot',
      larkAppId: APP,
      locale: 'en',
      // These adapters do not support CLI-data redirection, so the worker passes false.
      readIsolation: false,
    });
    const idx = args.indexOf(flag);
    expect(idx).toBeGreaterThanOrEqual(0);
    expect(args[idx + 1]).not.toContain('<botmux_builtin_skills>');
  });
});

describe('botmux skills injection (machine-wide setter)', () => {
  let home: string;
  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'botmux-inj-cmd-'));
    vi.stubEnv('HOME', home);
    invalidateGlobalConfigCache();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    invalidateGlobalConfigCache();
    rmSync(home, { recursive: true, force: true });
  });

  it('no arg prints the current default (prompt when unset)', () => {
    expect(runSkillsAdminCommand(['injection']).stdout).toBe('builtinInjection: prompt\n');
  });

  it('sets, reads back, and persists to config.json', () => {
    expect(runSkillsAdminCommand(['injection', 'global']).code).toBe(0);
    expect(runSkillsAdminCommand(['injection']).stdout).toBe('builtinInjection: global\n');
    const cfg = JSON.parse(readFileSync(globalConfigPath(), 'utf-8'));
    expect(cfg.skills.builtinInjection).toBe('global');
  });

  it('preserves sibling skills keys when setting', () => {
    writeConfig({ skills: { delivery: 'prompt', trustProjectSkills: 'all' } });
    runSkillsAdminCommand(['injection', 'off']);
    const cfg = JSON.parse(readFileSync(globalConfigPath(), 'utf-8'));
    expect(cfg.skills).toEqual({ delivery: 'prompt', trustProjectSkills: 'all', builtinInjection: 'off' });
  });

  it('unset clears the key and reverts to prompt', () => {
    runSkillsAdminCommand(['injection', 'global']);
    expect(runSkillsAdminCommand(['injection', 'unset']).code).toBe(0);
    expect(runSkillsAdminCommand(['injection']).stdout).toBe('builtinInjection: prompt\n');
  });

  it('rejects a bogus mode with exit 2', () => {
    const r = runSkillsAdminCommand(['injection', 'bogus']);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain('global|prompt|off');
  });
});
