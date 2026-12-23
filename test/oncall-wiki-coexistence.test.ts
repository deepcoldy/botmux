import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CliAdapter } from '../src/adapters/cli/types.js';
import { accessForPath, buildFsPolicy, type FsPolicyContext } from '../src/adapters/cli/fs-policy.js';
import { isolationPanePolicyDigestSet } from '../src/adapters/cli/read-isolation.js';
import { prepareCliPluginGeneration } from '../src/core/plugins/cli-generation.js';
import { initCompiledWiki } from '../src/core/wiki/index.js';
import { applyOncallTraceDirEnv } from '../src/utils/child-env.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';

describe('Oncall session coexistence with Compiled Wiki L1 injection and read-only sandbox', () => {
  let home: string;
  let dataDir: string;
  let workingDir: string;
  let wikiDir: string;
  let oncallTraceDir: string;

  beforeEach(() => {
    home = realpathSync(mkdtempSync(join(tmpdir(), 'botmux-oncall-wiki-coex-')));
    dataDir = join(home, '.botmux', 'data');
    workingDir = join(home, 'oncall-workspace');
    wikiDir = join(home, 'team-wiki');
    oncallTraceDir = join(home, 'oncall-traces', '2026-12-19', 'sess-oncall-1');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(workingDir, { recursive: true });
    mkdirSync(oncallTraceDir, { recursive: true });
    initCompiledWiki(wikiDir, { template: 'team' });
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    vi.stubEnv('SESSION_DATA_DIR', dataDir);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  it('keeps oncallTraceDir writable and wikiReadonlyRoots strictly read-only on Linux and macOS', () => {
    const botmuxHome = join(home, '.botmux');
    const siblingSecret = join(botmuxHome, 'bots', 'cli_fixture_other', 'send-cred.json');
    mkdirSync(join(botmuxHome, 'bots', 'cli_fixture_other'), { recursive: true });
    writeFileSync(siblingSecret, '{"appSecret":"fixture"}');

    const generation = prepareCliPluginGeneration({
      sessionId: 'sess-oncall-1',
      bot: { larkAppId: 'cli_fixture_oncall', compiledWiki: { root: wikiDir } },
      global: { plugins: [] },
      dataDir,
      cliId: 'codex',
      adapter: { id: 'codex' } as CliAdapter,
      workingDir,
      prompt: 'Investigate checkout alert.',
      replacesPriorGeneration: false,
      promptInjection: 'default',
    });
    expect(generation.wikiIndex).toContain('<botmux_wiki_index');
    expect(generation.prompt).toContain(generation.wikiIndex!);
    expect(generation.wikiReadonlyRoots).toEqual([wikiDir]);

    const buildWorkerPolicy = loadWorkerFunction<
      (
        baseCtx: Omit<FsPolicyContext, 'wikiReadonlyRoots' | 'wikiExtraDenyRoots'>,
        cfg: { wikiReadonlyRoots?: string[]; wikiEffectiveDenyRoots?: string[] },
        keepExistingFn: (paths: readonly (string | undefined)[]) => string[],
      ) => ReturnType<typeof buildFsPolicy>
    >('buildWorkerSandboxFsPolicy', { buildFsPolicy });

    for (const platform of ['linux', 'darwin'] as const) {
      const policy = buildWorkerPolicy(
        {
          platform,
          homeDir: home,
          botmuxHome,
          defaultBotmuxHome: botmuxHome,
          sessionDataDir: dataDir,
          sessionId: 'sess-oncall-1',
          workingDir,
          currentAppId: 'cli_fixture_oncall',
          botHome: join(botmuxHome, 'bots', 'cli_fixture_oncall'),
          redirectedCliData: true,
          larkTransportEnabled: true,
          extraWritePaths: [oncallTraceDir],
          sessionOwnedReadonlyRoots: [...(generation.skillReadonlyRoots ?? [])],
        },
        { wikiReadonlyRoots: generation.wikiReadonlyRoots },
        paths => paths.filter((p): p is string => typeof p === 'string' && p.length > 0),
      );
      expect(accessForPath(policy.rules, join(oncallTraceDir, 'notes.md')).access).toBe('readWrite');
      const indexAccess = accessForPath(policy.rules, join(wikiDir, 'index.md'));
      expect(indexAccess.access).toBe('readOnly');
      expect(indexAccess.rule?.source).toBe('user');
      expect(accessForPath(policy.rules, join(wikiDir, 'inbox', 'note.md')).access).toBe('readOnly');
      expect(accessForPath(policy.rules, siblingSecret).access).toBe('deny');
    }

    // Even if misconfigured to the exact same path, wikiReadonlyRoots stays readOnly over internal extraWritePaths.
    const overlapPolicy = buildWorkerPolicy(
      {
        platform: 'linux',
        homeDir: home,
        botmuxHome,
        defaultBotmuxHome: botmuxHome,
        sessionDataDir: dataDir,
        sessionId: 'sess-oncall-1',
        workingDir,
        currentAppId: 'cli_fixture_oncall',
        botHome: join(botmuxHome, 'bots', 'cli_fixture_oncall'),
        redirectedCliData: true,
        larkTransportEnabled: true,
        extraWritePaths: [wikiDir],
      },
      { wikiReadonlyRoots: generation.wikiReadonlyRoots },
      paths => paths.filter((p): p is string => typeof p === 'string' && p.length > 0),
    );
    expect(accessForPath(overlapPolicy.rules, join(wikiDir, 'index.md')).access).toBe('readOnly');
  });

  it('keeps BOTMUX_ONCALL_TRACE_DIR while gating wiki injection and env on promptInjection=none', () => {
    const applyWorkerWikiChildEnv = loadWorkerFunction<
      (
        env: Record<string, string | undefined>,
        cfg: { promptInjection?: 'default' | 'none'; wikiRoot?: string; wikiIndexPath?: string },
      ) => void
    >('applyWorkerWikiChildEnv', {});

    const defaultEnv: Record<string, string | undefined> = {};
    applyOncallTraceDirEnv(defaultEnv, oncallTraceDir);
    applyWorkerWikiChildEnv(defaultEnv, {
      promptInjection: 'default',
      wikiRoot: wikiDir,
      wikiIndexPath: join(wikiDir, 'index.md'),
    });
    expect(defaultEnv.BOTMUX_ONCALL_TRACE_DIR).toBe(oncallTraceDir);
    expect(defaultEnv.BOTMUX_WIKI_ROOT).toBe(wikiDir);
    expect(defaultEnv.BOTMUX_WIKI_INDEX).toBe(join(wikiDir, 'index.md'));

    const suppressed = prepareCliPluginGeneration({
      sessionId: 'sess-oncall-none',
      bot: { larkAppId: 'cli_fixture_oncall', compiledWiki: { root: wikiDir } },
      global: { plugins: [] },
      dataDir,
      cliId: 'codex',
      adapter: { id: 'codex' } as CliAdapter,
      workingDir,
      prompt: 'Investigate checkout alert.',
      replacesPriorGeneration: false,
      promptInjection: 'none',
    });
    expect(suppressed.prompt).toBe('Investigate checkout alert.');
    expect(suppressed.wikiIndex).toBeUndefined();
    expect(suppressed.wikiReadonlyRoots).toBeUndefined();

    const noneEnv: Record<string, string | undefined> = {
      BOTMUX_WIKI_ROOT: '/stale',
      BOTMUX_WIKI_INDEX: '/stale/index.md',
    };
    applyOncallTraceDirEnv(noneEnv, oncallTraceDir);
    applyWorkerWikiChildEnv(noneEnv, {
      promptInjection: 'none',
      wikiRoot: wikiDir,
      wikiIndexPath: join(wikiDir, 'index.md'),
    });
    expect(noneEnv.BOTMUX_ONCALL_TRACE_DIR).toBe(oncallTraceDir);
    expect(noneEnv.BOTMUX_WIKI_ROOT).toBeUndefined();
    expect(noneEnv.BOTMUX_WIKI_INDEX).toBeUndefined();

    // Darwin isolation digest accounts for both wikiReadonlyRoots and oncallTraceDir independently.
    const buildDarwinDigest = loadWorkerFunction<
      (opts: Record<string, unknown>) => { current: string }
    >('buildWorkerDarwinIsolationPolicyDigest', { isolationPanePolicyDigestSet });
    const baseDigestOpts = {
      cfg: { larkAppId: 'cli_fixture_oncall', cliId: 'codex', workingDir, wikiReadonlyRoots: [wikiDir] },
      dataDir,
      pluginGenerationPrepared: true,
      readIsolation: true,
      writeSandbox: true,
      scratchSandbox: false,
      writeAllowExtraPaths: [oncallTraceDir],
      homeDir: home,
      osUserHomeDir: home,
      botmuxHome: join(home, '.botmux'),
      sessionDataDir: dataDir,
      resolvedBin: '/usr/local/bin/codex',
      canonicalPolicyPath: (p: string | undefined) => p ?? '',
    };
    const both = buildDarwinDigest(baseDigestOpts).current;
    const noWiki = buildDarwinDigest({ ...baseDigestOpts, cfg: { ...baseDigestOpts.cfg, wikiReadonlyRoots: [] } }).current;
    const noTrace = buildDarwinDigest({ ...baseDigestOpts, writeAllowExtraPaths: [] }).current;
    expect(both).not.toBe(noWiki);
    expect(both).not.toBe(noTrace);
  });
});
