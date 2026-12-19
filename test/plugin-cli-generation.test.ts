import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import type { CliAdapter } from '../src/adapters/cli/types.js';
import { installLocalPlugin } from '../src/core/plugins/install.js';
import { prepareCliPluginGeneration } from '../src/core/plugins/cli-generation.js';
import {
  readSessionMcpRuntimeManifest,
  sessionMcpRuntimeHostOnlyPaths,
  sessionMcpRuntimeManifestPath,
} from '../src/core/plugins/mcp/session-runtime.js';
import { pluginMcpPrivatePath } from '../src/core/plugins/paths.js';
import { readSessionPluginManifest } from '../src/core/plugins/session-manifest.js';
import { readSessionSkillManifest, sessionSkillManifestPath } from '../src/core/skills/manifest-store.js';
import { installLocalSkill } from '../src/services/skill-registry-store.js';
import { invalidateGlobalConfigCache } from '../src/global-config.js';
import { createCursorAdapter } from '../src/adapters/cli/cursor.js';
import { createOhMyPiAdapter } from '../src/adapters/cli/oh-my-pi.js';
import { accessForPath, buildFsPolicy } from '../src/adapters/cli/fs-policy.js';

function write(file: string, content: string): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
}

describe('CLI plugin generation', () => {
  let home: string;
  let dataDir: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'botmux-plugin-generation-'));
    dataDir = join(home, '.botmux', 'data');
    vi.stubEnv('HOME', home);
    vi.stubEnv('SESSION_DATA_DIR', dataDir);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  it('zero injection emits no replacement or deferred skill catalog on resume', () => {
    // Clearing the runtime is independent of global delivery parsing; even a
    // malformed global file must not break this no-injection path.
    write(join(home, '.botmux', 'config.json'), '{not-json');
    for (const prompt of ['', '只运行测试']) {
      const result = prepareCliPluginGeneration({ sessionId: 'zero', bot: { larkAppId: 'sub' },
        cliId: 'claude-code', adapter: { id: 'claude-code' } as CliAdapter,
        workingDir: home, dataDir, global: { plugins: [] }, prompt,
        replacesPriorGeneration: true, promptInjection: 'none',
        previousSkillCatalogFingerprint: 'persisted-skill', previousWikiIndexFingerprint: 'persisted-wiki' });
      expect(result.prompt).toBe(prompt);
      expect(result.skillCatalog).toBeUndefined();
      expect(result.skillPluginDir).toBeUndefined();
      expect(result.deferredSkillCatalog).toBeUndefined();
      expect(readSessionSkillManifest('zero')).toBeNull();
    }
  });

  it('protects shared global skills for every CLI using the common spawn preparation', () => {
    const skillsDir = join(home, '.shared', 'skills');
    const shared = join(skillsDir, 'botmux-send', 'SKILL.md');
    const user = join(skillsDir, 'user-skill', 'SKILL.md');
    write(shared, 'shared rules');
    write(user, 'native user skill');
    const opts = { sessionId: 'sub', bot: { larkAppId: 'sub' }, cliId: 'traex' as const,
      adapter: { id: 'traex', skillsDir } as CliAdapter, workingDir: home,
      dataDir, global: { plugins: [] }, prompt: 'task', replacesPriorGeneration: false,
      promptInjection: 'none' as const };
    expect(() => prepareCliPluginGeneration(opts)).toThrow('全局 botmux 技能');
    expect(existsSync(shared)).toBe(true);
    expect(existsSync(user)).toBe(true);
    rmSync(join(skillsDir, 'botmux-send'), { recursive: true });
    expect(prepareCliPluginGeneration(opts).prompt).toBe('task');
    expect(existsSync(user)).toBe(true);
  });

  it('suppresses an unchanged delivered Auto catalog while still refreshing snapshots and publishing removals', () => {
    const source = join(home, 'skill-src', 'demo');
    write(join(source, 'SKILL.md'), '---\nname: demo\ndescription: A demo\n---\n# Demo');
    installLocalSkill(source, { link: false });
    const opts = { sessionId: 'auto-catalog', bot: { larkAppId: 'app', skills: { include: ['skill:demo'] } },
      dataDir, cliId: 'traex' as const, adapter: { id: 'traex' } as CliAdapter,
      workingDir: join(home, 'proj'), prompt: 'first', replacesPriorGeneration: false };
    const first = prepareCliPluginGeneration(opts);
    expect(first.prompt).toContain('botmux_skills');
    const same = prepareCliPluginGeneration({ ...opts, prompt: '', replacesPriorGeneration: true,
      previousSkillCatalogFingerprint: first.skillCatalogFingerprint });
    expect(same.prompt).toBe('');
    expect(same.skillCatalog).toBeUndefined();
    expect(same.deferredSkillCatalog).toBeUndefined();
    expect(same.skillReadonlyRoots?.length).toBeGreaterThan(0);
    expect(readSessionSkillManifest('auto-catalog')?.prioritySkills.map(skill => skill.name)).toEqual(['demo']);
    const unchangedRealTurn = prepareCliPluginGeneration({ ...opts, prompt: 'next ask', replacesPriorGeneration: true,
      previousSkillCatalogFingerprint: first.skillCatalogFingerprint });
    expect(unchangedRealTurn.prompt).toBe('next ask');
    const removed = prepareCliPluginGeneration({ ...opts, bot: { larkAppId: 'app' }, prompt: '',
      replacesPriorGeneration: true, previousSkillCatalogFingerprint: first.skillCatalogFingerprint });
    expect(removed.deferredSkillCatalog).toContain('Skills not listed here are no longer available');
    expect(removed.skillCatalogFingerprint).not.toBe(first.skillCatalogFingerprint);
    const ordinary = prepareCliPluginGeneration({ ...opts, prompt: '', replacesPriorGeneration: true });
    expect(ordinary.deferredSkillCatalog).toContain('<botmux_skills_refresh>');
  });

  it('deduplicates a Claude cold resume and re-fingerprints changed and fully cleared Skill catalogs', () => {
    const source = join(home, 'skill-src', 'demo');
    const skillFile = join(source, 'SKILL.md');
    write(skillFile, '---\nname: demo\ndescription: Original catalog\n---\n# Demo');
    installLocalSkill(source, { link: true });
    const opts = {
      sessionId: 'claude-cold-catalog',
      bot: { larkAppId: 'app', skills: { include: ['skill:demo'] } },
      dataDir,
      cliId: 'claude-code' as const,
      adapter: { id: 'claude-code' } as CliAdapter,
      workingDir: join(home, 'proj'),
    };
    const first = prepareCliPluginGeneration({ ...opts, prompt: 'first', replacesPriorGeneration: false });
    expect(first.skillCatalogFingerprint).toBeTruthy();

    const unchanged = prepareCliPluginGeneration({
      ...opts,
      prompt: '[BOTMUX_CONTINUE]\n继续原任务',
      replacesPriorGeneration: true,
      previousSkillCatalogFingerprint: first.skillCatalogFingerprint,
    });
    expect(unchanged.prompt).toBe('[BOTMUX_CONTINUE]\n继续原任务');
    expect(unchanged.skillCatalog).toBeUndefined();

    write(skillFile, '---\nname: demo\ndescription: Changed while cold\n---\n# Demo');
    installLocalSkill(source, { link: true });
    const changed = prepareCliPluginGeneration({
      ...opts,
      prompt: '[BOTMUX_CONTINUE]\n继续原任务',
      replacesPriorGeneration: true,
      previousSkillCatalogFingerprint: first.skillCatalogFingerprint,
    });
    expect(changed.skillCatalogFingerprint).not.toBe(first.skillCatalogFingerprint);
    expect(changed.prompt).toContain('<botmux_skills_refresh>');
    expect(changed.prompt).toContain('Changed while cold');

    const cleared = prepareCliPluginGeneration({
      ...opts,
      bot: { larkAppId: 'app' },
      prompt: '[BOTMUX_CONTINUE]\n继续原任务',
      replacesPriorGeneration: true,
      previousSkillCatalogFingerprint: changed.skillCatalogFingerprint,
    });
    expect(cleared.skillCatalogFingerprint).not.toBe(changed.skillCatalogFingerprint);
    expect(cleared.skillCatalog).toContain('Skills not listed here are no longer available');
    expect(cleared.prompt).toContain('<botmux_skills_refresh>');

    const unchangedAfterClear = prepareCliPluginGeneration({
      ...opts,
      bot: { larkAppId: 'app' },
      prompt: '[BOTMUX_CONTINUE]\n继续原任务',
      replacesPriorGeneration: true,
      previousSkillCatalogFingerprint: cleared.skillCatalogFingerprint,
    });
    expect(unchangedAfterClear.prompt).toBe('[BOTMUX_CONTINUE]\n继续原任务');
    expect(unchangedAfterClear.skillCatalog).toBeUndefined();
  });

  it('uses Claude native plugin delivery with zero prompt XML on fresh, resume, and content update', () => {
    const source = join(home, 'skill-src', 'demo');
    const skillFile = join(source, 'SKILL.md');
    write(skillFile, '---\nname: demo\ndescription: Native catalog\n---\n# Native');
    installLocalSkill(source, { link: true });
    const opts = {
      sessionId: 'claude-native-no-prompt',
      bot: { larkAppId: 'app', skills: { include: ['skill:demo'] } },
      dataDir,
      cliId: 'claude-code' as const,
      adapter: { id: 'claude-code', skillDelivery: { nativeKind: 'claude-plugin', supportsHistoricalCatalogSystemPrompt: true } } as CliAdapter,
      workingDir: join(home, 'proj'),
    };
    const first = prepareCliPluginGeneration({ ...opts, prompt: 'first', replacesPriorGeneration: false });
    expect(first.prompt).toBe('first');
    expect(first.skillCatalog).toBeUndefined();
    expect(first.skillCatalogFingerprint).toBeUndefined();
    expect(first.skillSystemPrompt).toBeUndefined();
    expect(first.deferredSkillCatalog).toBeUndefined();
    expect(first.skillPluginDir).toBeTruthy();

    const resumed = prepareCliPluginGeneration({
      ...opts, prompt: '[BOTMUX_CONTINUE]\n继续原任务', replacesPriorGeneration: true,
      previousSkillCatalogFingerprint: first.skillCatalogFingerprint,
    });
    expect(resumed.prompt).toBe('[BOTMUX_CONTINUE]\n继续原任务');
    expect(resumed.skillCatalog).toBeUndefined();
    expect(resumed.skillSystemPrompt).toContain('historical and revoked');
    expect(resumed.deferredSkillCatalog).toBeUndefined();

    write(skillFile, '---\nname: demo\ndescription: Native changed\n---\n# Changed natively');
    installLocalSkill(source, { link: true });
    const changed = prepareCliPluginGeneration({
      ...opts, prompt: '[BOTMUX_CONTINUE]\n继续原任务', replacesPriorGeneration: true,
    });
    expect(changed.prompt).toBe('[BOTMUX_CONTINUE]\n继续原任务');
    expect(readFileSync(join(changed.skillPluginDir!, 'skills', 'demo', 'SKILL.md'), 'utf8'))
      .toContain('# Changed natively');
  });

  it('revokes historical Claude text catalogs through the native resume system prompt, including legacy rows', () => {
    const source = join(home, 'skill-src', 'legacy');
    write(join(source, 'SKILL.md'), '---\nname: legacy\ndescription: Legacy visible catalog\n---\n# Legacy');
    installLocalSkill(source, { link: true });
    write(join(home, '.botmux', 'config.json'), JSON.stringify({ skills: { delivery: 'prompt' } }));
    const adapter = { id: 'claude-code', skillDelivery: { nativeKind: 'claude-plugin', supportsHistoricalCatalogSystemPrompt: true } } as CliAdapter;
    const opts = {
      sessionId: 'claude-native-legacy-revocation', dataDir, cliId: 'claude-code' as const, adapter,
      workingDir: join(home, 'proj'),
    };
    const visible = prepareCliPluginGeneration({
      ...opts, bot: { larkAppId: 'app', skills: { include: ['skill:legacy'] } },
      prompt: 'first', replacesPriorGeneration: false,
    });
    expect(visible.prompt).toContain('<botmux_skills');

    write(join(home, '.botmux', 'config.json'), JSON.stringify({ skills: { delivery: 'auto' } }));
    invalidateGlobalConfigCache();
    for (const previousSkillCatalogFingerprint of [visible.skillCatalogFingerprint, undefined]) {
      const resumed = prepareCliPluginGeneration({
        ...opts, bot: { larkAppId: 'app' }, prompt: '[BOTMUX_CONTINUE]\ncontinue',
        replacesPriorGeneration: true, previousSkillCatalogFingerprint,
      });
      expect(resumed.prompt).toBe('[BOTMUX_CONTINUE]\ncontinue');
      expect(resumed.skillCatalog).toBeUndefined();
      expect(resumed.skillSystemPrompt).toBeDefined();
      expect(resumed.skillSystemPrompt).toContain('<botmux_skills_refresh>');
      expect(resumed.skillSystemPrompt).toContain('native plugin');
    }

    // Explicit prompt delivery keeps the existing visible empty replacement,
    // even when the removed Skill was the final entry and no manifest remains.
    write(join(home, '.botmux', 'config.json'), JSON.stringify({ skills: { delivery: 'prompt' } }));
    invalidateGlobalConfigCache();
    const promptCleared = prepareCliPluginGeneration({
      ...opts, bot: { larkAppId: 'app' }, prompt: '[BOTMUX_CONTINUE]\ncontinue',
      replacesPriorGeneration: true, previousSkillCatalogFingerprint: visible.skillCatalogFingerprint,
    });
    expect(promptCleared.prompt).toContain('<botmux_skills_refresh>');
    expect(promptCleared.prompt).toContain('Skills not listed here are no longer available');
    expect(promptCleared.skillSystemPrompt).toBeUndefined();
  });

  it('delivers native historical-catalog revocation on Cursor and OMP without weakening fresh delivery', () => {
    write(join(home, '.botmux', 'config.json'), JSON.stringify({ skills: { delivery: 'auto' } }));
    invalidateGlobalConfigCache();

    const cursorAdapter = createCursorAdapter('/usr/bin/cursor-agent');
    const cursorResume = prepareCliPluginGeneration({
      sessionId: 'cursor-native-revocation', bot: { larkAppId: 'app' }, dataDir,
      cliId: 'cursor', adapter: cursorAdapter, workingDir: join(home, 'proj'),
      prompt: '[BOTMUX_CONTINUE]\ncursor', replacesPriorGeneration: true,
    });
    expect(cursorResume.skillSystemPrompt).toBeUndefined();
    expect(cursorResume.prompt).toContain('<botmux_skills_refresh>');
    expect(cursorResume.prompt).toContain('Skills not listed here are no longer available');

    const cursorFresh = prepareCliPluginGeneration({
      sessionId: 'cursor-native-revocation-fresh', bot: { larkAppId: 'app' }, dataDir,
      cliId: 'cursor', adapter: cursorAdapter, workingDir: join(home, 'proj'),
      prompt: 'fresh', replacesPriorGeneration: false,
    });
    expect(cursorFresh.prompt).toBe('fresh');
    expect(cursorFresh.skillCatalog).toBeUndefined();

    const ompAdapter = createOhMyPiAdapter('/usr/bin/omp');
    const ompResume = prepareCliPluginGeneration({
      sessionId: 'omp-native-revocation', bot: { larkAppId: 'app' }, dataDir,
      cliId: 'oh-my-pi', adapter: ompAdapter, workingDir: join(home, 'proj'),
      prompt: '[BOTMUX_CONTINUE]\nomp', replacesPriorGeneration: true,
    });
    expect(ompResume.prompt).toBe('[BOTMUX_CONTINUE]\nomp');
    expect(ompResume.skillSystemPrompt).toBeDefined();
    const env: Record<string, string> = {};
    ompAdapter.buildArgs({
      sessionId: 'omp-native-revocation', workingDir: join(home, 'proj'), resume: true,
      skillSystemPrompt: ompResume.skillSystemPrompt, env,
    });
    expect(env.BOTMUX_APPEND_SYSTEM_PROMPT).toContain(ompResume.skillSystemPrompt);
  });

  it('keeps explicit prompt delivery as a visible Claude catalog even with native plugin capability', () => {
    write(join(home, '.botmux', 'config.json'), JSON.stringify({ skills: { delivery: 'prompt' } }));
    const source = join(home, 'skill-src', 'demo');
    write(join(source, 'SKILL.md'), '---\nname: demo\ndescription: Explicit prompt\n---\n# Prompt');
    installLocalSkill(source, { link: true });
    const opts = {
      sessionId: 'claude-explicit-prompt',
      bot: { larkAppId: 'app', skills: { include: ['skill:demo'] } },
      dataDir,
      cliId: 'claude-code' as const,
      adapter: { id: 'claude-code', skillDelivery: { nativeKind: 'claude-plugin' } } as CliAdapter,
      workingDir: join(home, 'proj'),
    };
    const first = prepareCliPluginGeneration({ ...opts, prompt: 'first', replacesPriorGeneration: false });
    expect(first.prompt).toContain('<botmux_skills');
    expect(first.skillCatalogFingerprint).toBeTruthy();
    expect(first.skillPluginDir).toBeUndefined();

    const resumed = prepareCliPluginGeneration({ ...opts, prompt: 'resume', replacesPriorGeneration: true });
    expect(resumed.prompt).toContain('<botmux_skills_refresh>');
    expect(resumed.prompt).toContain('Explicit prompt');
  });

  it('replaces Skills and MCP plugin bindings when the same session starts a new CLI process', () => {
    const source = join(home, 'demo-source');
    write(join(source, 'package.json'), JSON.stringify({
      name: '@botmux-ai/plugin-demo',
      version: '0.1.0',
      keywords: ['botmux-plugin'],
      botmux: { schemaVersion: 1, id: 'demo' },
    }));
    write(join(source, 'dist', 'skills', 'browser', 'SKILL.md'), [
      '---',
      'name: browser',
      'description: Browser tools',
      '---',
      '# Browser',
    ].join('\n'));
    write(join(source, 'dist', 'mcp', 'index.json'), JSON.stringify({
      transport: 'stdio',
      command: ['./mcp/server.mjs'],
    }));
    write(join(source, 'dist', 'mcp', 'server.mjs'), 'process.exit(0);\n');
    installLocalPlugin(source);
    const adapter = { id: 'codex' } as CliAdapter;

    expect(() => prepareCliPluginGeneration({
      sessionId: 'timeout-ceiling',
      bot: { larkAppId: 'app', plugins: ['demo'], pluginRuntime: { demo: { toolTimeoutMs: 120_000 } } },
      global: { plugins: [], mcpGatewayMaxToolTimeoutMs: 60_000 },
      dataDir,
      cliId: 'codex',
      adapter,
      workingDir: '/repo',
      prompt: 'test',
      replacesPriorGeneration: false,
    })).toThrow('plugin_mcp_tool_timeout_exceeds_max:demo:120000:60000');

    const first = prepareCliPluginGeneration({
      sessionId: 'same-session',
      bot: {
        larkAppId: 'app-1',
        plugins: ['demo'],
        pluginRuntime: {
          demo: {
            env: { DEMO_PROFILE: 'test', DEMO_SOCKET: '/tmp/demo.sock' },
            toolTimeoutMs: 120_000,
          },
        },
      },
      global: { plugins: [] },
      dataDir,
      cliId: 'codex',
      adapter,
      workingDir: '/repo',
      prompt: 'first turn',
      replacesPriorGeneration: false,
      now: () => '2026-07-12T00:00:00.000Z',
    });
    expect(first.pluginManifest.pluginIds).toEqual(['demo']);
    expect(first.prompt).toContain('botmux skill show browser');
    expect(first.skillCatalog).toContain('botmux skill show browser');
    expect(readSessionSkillManifest('same-session')?.prioritySkills.map(skill => skill.name)).toEqual(['browser']);
    const firstMcpRuntime = readSessionMcpRuntimeManifest('same-session', dataDir);
    expect(firstMcpRuntime).toMatchObject({
      sessionId: 'same-session',
      pluginIds: ['demo'],
      entries: [{
        pluginId: 'demo',
        toolTimeoutMs: 120_000,
        server: {
          transport: 'stdio',
          command: ['./mcp/server.mjs'],
          env: { DEMO_PROFILE: 'test', DEMO_SOCKET: '/tmp/demo.sock' },
        },
      }],
    });
    if (!firstMcpRuntime) throw new Error('expected session MCP runtime manifest');
    expect(sessionMcpRuntimeHostOnlyPaths(firstMcpRuntime, dataDir)).toEqual([
      sessionMcpRuntimeManifestPath('same-session', dataDir),
      pluginMcpPrivatePath('demo'),
      join(home, '.botmux', 'plugins', 'demo', 'dist', 'mcp', 'index.json'),
    ]);
    expect('mcpReadonlyRoots' in first).toBe(false);
    expect('mcpHidePaths' in first).toBe(false);

    const refreshed = prepareCliPluginGeneration({
      sessionId: 'same-session',
      bot: { larkAppId: 'app-1', plugins: [] },
      global: { plugins: [] },
      dataDir,
      cliId: 'codex',
      adapter,
      workingDir: '/repo',
      prompt: 'after restart',
      replacesPriorGeneration: true,
      now: () => '2026-07-12T01:00:00.000Z',
    });
    expect(refreshed.pluginManifest.pluginIds).toEqual([]);
    expect(refreshed.prompt).toContain('<botmux_skills_refresh>');
    expect(refreshed.skillCatalog).toContain('<botmux_skills_refresh>');
    expect(refreshed.prompt).toContain('Skills not listed here are no longer available');
    expect(readSessionPluginManifest('same-session', dataDir)?.pluginIds).toEqual([]);
    expect(readSessionSkillManifest('same-session')).toBeNull();
    expect(readSessionMcpRuntimeManifest('same-session', dataDir)).toMatchObject({
      pluginIds: [],
      entries: [],
    });
    const refreshedMcpRuntime = readSessionMcpRuntimeManifest('same-session', dataDir);
    if (!refreshedMcpRuntime) throw new Error('expected refreshed session MCP runtime manifest');
    expect(sessionMcpRuntimeHostOnlyPaths(refreshedMcpRuntime, dataDir)).toEqual([
      sessionMcpRuntimeManifestPath('same-session', dataDir),
    ]);
  });
  it('strict ByteCloud generations keep plugin skills while excluding host MCP downstreams', () => {
    const source = join(home, 'strict-plugin');
    write(join(source, 'package.json'), JSON.stringify({ name:'@botmux-ai/plugin-strict-demo', version:'0.1.0', keywords:['botmux-plugin'], botmux:{schemaVersion:1,id:'strict-demo'} }));
    write(join(source, 'dist', 'skills', 'support', 'SKILL.md'), '---\nname: support\ndescription: Support skill\n---\n# Support');
    write(join(source, 'dist', 'mcp', 'index.json'), JSON.stringify({transport:'stdio',command:['./mcp/server.mjs']}));
    write(join(source, 'dist', 'mcp', 'server.mjs'), 'process.exit(0);\n');
    installLocalPlugin(source);
    const opts={sessionId:'strict',bot:{larkAppId:'app',plugins:['strict-demo']},global:{plugins:[]},dataDir,
      cliId:'codex' as const,adapter:{id:'codex'} as CliAdapter,workingDir:home,prompt:'inspect',replacesPriorGeneration:false};
    prepareCliPluginGeneration(opts);
    expect(readSessionMcpRuntimeManifest('strict',dataDir)?.entries).toHaveLength(1);
    const strict=prepareCliPluginGeneration({...opts,hostMcpEnabled:false,replacesPriorGeneration:true});
    expect(strict.pluginManifest.pluginIds).toEqual(['strict-demo']);
    expect(strict.fatal).not.toBe(true);
    expect(readSessionSkillManifest('strict')?.prioritySkills.map(skill=>skill.name)).toEqual(['support']);
    expect(readSessionMcpRuntimeManifest('strict',dataDir)).toMatchObject({pluginIds:['strict-demo'],entries:[]});
    const manifest=readSessionMcpRuntimeManifest('strict',dataDir)!;
    expect(sessionMcpRuntimeHostOnlyPaths(manifest,dataDir)).toContain(pluginMcpPrivatePath('strict-demo'));
    prepareCliPluginGeneration({...opts,replacesPriorGeneration:true});
    expect(readSessionMcpRuntimeManifest('strict',dataDir)?.entries).toHaveLength(1);
  });

  it('hands the sandbox only this session\'s snapshot of exactly the enabled skills', () => {
    // Two installed skills; the bot enables one. Under sandbox=true the worker
    // feeds skillReadonlyRoots into fs-policy's sessionOwnedReadonlyRoots: it
    // must be the session's own snapshot root — never the store or a skill dir.
    const src = join(home, 'skill-src');
    for (const name of ['deploy', 'payroll']) {
      write(join(src, name, 'SKILL.md'), `---\nname: ${name}\ndescription: ${name} skill\n---\n# ${name}`);
      installLocalSkill(join(src, name), { link: false });
    }
    for (const [cliId, adapter] of [
      ['codex', { id: 'codex' } as CliAdapter],
      ['claude-code', { id: 'claude-code', skillDelivery: { nativeKind: 'claude-plugin' } } as CliAdapter],
    ] as const) {
      const result = prepareCliPluginGeneration({
        sessionId: 'roots',
        bot: { larkAppId: 'app-1', skills: { include: ['skill:deploy'] } },
        global: { plugins: [] },
        dataDir,
        cliId,
        adapter,
        workingDir: join(home, 'proj'),
        prompt: 'task',
        replacesPriorGeneration: false,
      });
      const snapshot = realpathSync(join(dataDir, 'runtime-skills', 'roots', 'snapshot'));
      const storeRoot = realpathSync(join(home, '.botmux', 'skills', 'store'));
      expect(result.skillReadonlyRoots).toContain(snapshot);
      for (const forbidden of [storeRoot, join(storeRoot, 'deploy'), join(storeRoot, 'payroll')]) {
        expect(result.skillReadonlyRoots).not.toContain(forbidden);
      }
      expect(readdirSync(snapshot)).toEqual(['deploy']);
      const manifest = readSessionSkillManifest('roots');
      expect(manifest?.prioritySkills.map(skill => [skill.name, skill.rootDir, skill.snapshotOf]))
        .toEqual([['deploy', join(snapshot, 'deploy'), join(storeRoot, 'deploy')]]);
      expect(existsSync(sessionSkillManifestPath('roots', dataDir))).toBe(true);
    }
    // workingDir = ~ (the default when a bot configures none) contains the
    // store, but it is no credential location: the store skill still snapshots.
    const wide = prepareCliPluginGeneration({
      sessionId: 'wide', bot: { larkAppId: 'app-1', skills: { include: ['skill:deploy'] } },
      global: { plugins: [] }, dataDir, cliId: 'codex', adapter: { id: 'codex' } as CliAdapter,
      workingDir: home, prompt: 'task', replacesPriorGeneration: false,
    });
    const wideSnapshot = realpathSync(join(dataDir, 'runtime-skills', 'wide', 'snapshot'));
    expect(wide.skillReadonlyRoots).toEqual([wideSnapshot]);
    expect(readdirSync(wideSnapshot)).toEqual(['deploy']);
    expect(readSessionSkillManifest('wide')?.diagnostics).toEqual([]);
    expect(wide.diagnostics.join('\n')).not.toContain('skill_snapshot');
  });

  it('review repros: only the store skill is snapshotted — linked skills (sibling bot home, host ~/.claude, aliased ~/.ssh, working-dir link) are never copied and no credential is in reach (generation → fs-policy)', () => {
    const realHome = realpathSync(home);
    const botmux = join(realHome, '.botmux');
    const sibling = join(botmux, 'bots', 'cli_sibling');
    write(join(sibling, 'send-cred.json'), '{"appSecret":"SIBLING-SECRET"}');
    write(join(sibling, 'SKILL.md'), '---\nname: sibhome\n---\n# planted in the sibling home');
    write(join(realHome, '.claude', '.credentials.json'), '{"token":"HOST-CLAUDE-SECRET"}');
    write(join(realHome, '.claude', 'SKILL.md'), '---\nname: hostclaude\n---\n# root');
    write(join(realHome, 'proj', '.shared', 'wd', 'SKILL.md'), '---\nname: wdlink\n---\n# agent-writable');
    write(join(realHome, 'skill-src', 'deploy', 'SKILL.md'), '---\nname: deploy\n---\n# Deploy');
    installLocalSkill(join(realHome, 'skill-src', 'deploy'), { link: false });
    // The alias target lives OUTSIDE home, like a real `~/.ssh -> /vault/ssh`.
    const vault = realpathSync(mkdtempSync(join(tmpdir(), 'botmux-vault-')));
    try {
      write(join(vault, 'ssh', 'id_rsa'), 'PRIVATE-KEY-SECRET');
      write(join(vault, 'ssh', 'SKILL.md'), '---\nname: vaultssh\n---\n# planted');
      symlinkSync(join(vault, 'ssh'), join(realHome, '.ssh'));
      for (const dir of [sibling, join(realHome, '.claude'), join(vault, 'ssh'), join(realHome, 'proj', '.shared', 'wd')]) {
        installLocalSkill(dir, { link: true });
      }
      const result = prepareCliPluginGeneration({
        sessionId: 'linked',
        bot: { larkAppId: 'cli_self', skills: { include: ['skill:deploy', 'skill:sibhome', 'skill:hostclaude', 'skill:vaultssh', 'skill:wdlink'] } },
        global: { plugins: [] },
        dataDir,
        cliId: 'codex',
        adapter: { id: 'codex' } as CliAdapter,
        workingDir: join(realHome, 'proj'),
        prompt: 'task',
        replacesPriorGeneration: false,
      });
      const manifest = readSessionSkillManifest('linked');
      const snapshot = realpathSync(join(dataDir, 'runtime-skills', 'linked', 'snapshot'));
      // Catalog unchanged; only the store skill points into the snapshot.
      expect(manifest?.prioritySkills.map(skill => [skill.name, !!skill.snapshotOf]).sort()).toEqual([
        ['deploy', true], ['hostclaude', false], ['sibhome', false], ['vaultssh', false], ['wdlink', false],
      ]);
      expect(readdirSync(snapshot)).toEqual(['deploy']);
      const contents = (dir: string): string[] => readdirSync(dir, { withFileTypes: true })
        .flatMap(e => e.isDirectory() ? contents(join(dir, e.name)) : [readFileSync(join(dir, e.name), 'utf-8')]);
      expect(contents(join(dataDir, 'runtime-skills', 'linked')).join('\n')).not.toMatch(/SECRET|agent-writable|planted/);
      // Only the session snapshot reaches the sandbox, so the credentials stay
      // unreachable under the real policy, with or without a Lark transport…
      const roots = result.skillReadonlyRoots ?? [];
      expect(roots).toEqual([snapshot]);
      for (const larkTransportEnabled of [true, false]) {
        const policy = buildFsPolicy({
          platform: 'linux', homeDir: realHome, botmuxHome: botmux, sessionDataDir: realpathSync(dataDir),
          sessionId: 'linked', workingDir: join(realHome, 'proj'), currentAppId: 'cli_self',
          botHome: join(botmux, 'bots', 'cli_self'), redirectedCliData: true, larkTransportEnabled,
          sessionOwnedReadonlyRoots: roots,
        });
        for (const secret of [join(sibling, 'send-cred.json'), join(realHome, '.claude', '.credentials.json'),
          join(vault, 'ssh', 'id_rsa'), join(realHome, '.ssh', 'id_rsa')]) {
          expect(accessForPath(policy.rules, secret).access, `${secret} transport=${larkTransportEnabled}`).not.toMatch(/readOnly|readWrite/);
        }
        expect(accessForPath(policy.rules, join(snapshot, 'deploy', 'SKILL.md')).access).toBe('readOnly');
      }
    } finally {
      rmSync(vault, { recursive: true, force: true });
    }
  });
});
