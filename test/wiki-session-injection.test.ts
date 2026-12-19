import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import type { CliAdapter } from '../src/adapters/cli/types.js';
import {
  accessForPath,
  buildFsPolicy,
  compileToSeatbelt,
  resolveLarkCliLinuxStoreDir,
  type FsPolicyContext,
} from '../src/adapters/cli/fs-policy.js';
import { isolationPanePolicyDigest } from '../src/adapters/cli/read-isolation.js';
import { buildBotmuxEnvAssignments } from '../src/adapters/backend/tmux-backend.js';
import { loadBotConfigs } from '../src/bot-registry.js';
import { prepareCliPluginGeneration } from '../src/core/plugins/cli-generation.js';
import {
  initCompiledWiki,
  normalizeCompiledWikiConfig,
  prepareSessionWikiPointer,
} from '../src/core/wiki/index.js';
import { normalizeGlobalConfig } from '../src/global-config.js';
import { findConfigField } from '../src/services/bot-config-store.js';
import {
  TraexAutoModelController,
  validTraexAutoModelRuntime,
  type TraexAutoModelConfig,
} from '../src/services/traex-auto-model.js';
import { clearBotmuxPromptEnv } from '../src/skills/zero-injection.js';
import {
  BOTMUX_INJECTED_ENV_KEYS,
  SESSION_TURN_MARKER_ENV_KEYS,
  scrubSessionTurnMarkerEnv,
} from '../src/utils/child-env.js';
import { withCodexAppContext } from '../src/utils/codex-app-context.js';
import { resolveInitEffectivePrompt } from '../src/utils/pending-input-queue.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';
import { protectedMcpHomePaths } from '../src/core/protected-mcp-capabilities.js';
import {
  collectCompiledWikiCliCredentialRoots,
  COMPILED_WIKI_CLI_CREDENTIAL_ENV_KEYS,
} from '../src/core/wiki/cli-credential-roots.js';

describe('Compiled Wiki SessionStart injection and runtime integration', () => {
  let home: string;
  let dataDir: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'botmux-wiki-session-'));
    dataDir = join(home, '.botmux', 'data');
    vi.stubEnv('HOME', home);
    vi.stubEnv('SESSION_DATA_DIR', dataDir);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  it('injects <botmux_wiki_index> and returns canonical read-only root and fingerprint when bot.compiledWiki is configured', () => {
    const wikiDir = join(home, 'wiki-bot');
    initCompiledWiki(wikiDir, { template: 'team' });
    const canonicalWikiDir = realpathSync(wikiDir);

    const result = prepareCliPluginGeneration({
      sessionId: 'wiki-fresh',
      bot: {
        larkAppId: 'cli_wiki_bot',
        compiledWiki: { root: wikiDir },
      },
      global: { plugins: [] },
      dataDir,
      cliId: 'codex',
      adapter: { id: 'codex' } as CliAdapter,
      workingDir: join(home, 'workspace'),
      prompt: 'Summarize recent project decisions.',
      replacesPriorGeneration: false,
    });

    expect(result.fatal).not.toBe(true);
    expect(result.wikiIndex).toContain('<botmux_wiki_index');
    expect(result.wikiIndex).toContain('</botmux_wiki_index>');
    expect(result.wikiIndex).toContain(canonicalWikiDir);
    expect(result.prompt).toContain('Summarize recent project decisions.');
    expect(result.prompt).toContain(result.wikiIndex!);
    expect(result.deferredWikiIndex).toBeUndefined();
    expect(result.wikiRoot).toBe(canonicalWikiDir);
    expect(result.wikiIndexPath).toBe(join(canonicalWikiDir, 'index.md'));
    expect(result.wikiReadonlyRoots).toEqual([canonicalWikiDir]);
    expect(result.wikiIndexFingerprint).toMatch(/^[a-f0-9]{64}$/);
  });

  it('falls back to global.compiledWiki when bot.compiledWiki is unset, and lets bot.compiledWiki override global.compiledWiki', () => {
    const globalWikiDir = join(home, 'wiki-global');
    const botWikiDir = join(home, 'wiki-bot-override');
    initCompiledWiki(globalWikiDir, { template: 'personal' });
    initCompiledWiki(botWikiDir, { template: 'research' });
    writeFileSync(
      join(globalWikiDir, 'index.md'),
      `${readFileSync(join(globalWikiDir, 'index.md'), 'utf8')}\n- GlobalMarkerEntry\n`,
    );
    writeFileSync(
      join(botWikiDir, 'index.md'),
      `${readFileSync(join(botWikiDir, 'index.md'), 'utf8')}\n- BotOverrideMarkerEntry\n`,
    );

    const fromGlobal = prepareCliPluginGeneration({
      sessionId: 'wiki-global-fallback',
      bot: { larkAppId: 'cli_wiki_global' },
      global: { plugins: [], compiledWiki: { root: globalWikiDir } },
      dataDir,
      cliId: 'claude-code',
      adapter: { id: 'claude-code' } as CliAdapter,
      workingDir: join(home, 'workspace'),
      prompt: 'Check context',
      replacesPriorGeneration: false,
    });
    expect(fromGlobal.wikiRoot).toBe(realpathSync(globalWikiDir));
    expect(fromGlobal.wikiReadonlyRoots).toEqual([realpathSync(globalWikiDir)]);
    expect(fromGlobal.prompt).toBe('Check context');
    expect(fromGlobal.wikiSystemPrompt).toContain('GlobalMarkerEntry');
    expect(fromGlobal.wikiSystemPrompt).not.toContain('BotOverrideMarkerEntry');

    const fromBot = prepareCliPluginGeneration({
      sessionId: 'wiki-bot-override',
      bot: { larkAppId: 'cli_wiki_override', compiledWiki: { root: botWikiDir } },
      global: { plugins: [], compiledWiki: { root: globalWikiDir } },
      dataDir,
      cliId: 'claude-code',
      adapter: { id: 'claude-code' } as CliAdapter,
      workingDir: join(home, 'workspace'),
      prompt: 'Check context',
      replacesPriorGeneration: false,
    });
    expect(fromBot.wikiRoot).toBe(realpathSync(botWikiDir));
    expect(fromBot.wikiReadonlyRoots).toEqual([realpathSync(botWikiDir)]);
    expect(fromBot.prompt).toBe('Check context');
    expect(fromBot.wikiSystemPrompt).toContain('BotOverrideMarkerEntry');
    expect(fromBot.wikiSystemPrompt).not.toContain('GlobalMarkerEntry');
  });

  it('deduplicates unchanged wiki index on resume while keeping wikiReadonlyRoots, and re-injects when index.md changes', () => {
    const wikiDir = join(home, 'wiki-resume');
    initCompiledWiki(wikiDir, { template: 'team' });
    const canonicalWikiDir = realpathSync(wikiDir);

    const baseOpts = {
      sessionId: 'wiki-resume-session',
      bot: { larkAppId: 'cli_wiki_resume', compiledWiki: { root: wikiDir } },
      global: { plugins: [] },
      dataDir,
      cliId: 'codex' as const,
      adapter: { id: 'codex' } as CliAdapter,
      workingDir: join(home, 'workspace'),
    };

    const first = prepareCliPluginGeneration({
      ...baseOpts,
      prompt: 'Initial question',
      replacesPriorGeneration: false,
    });
    expect(first.wikiIndex).toContain('<botmux_wiki_index');
    expect(first.wikiIndexFingerprint).toBeTruthy();

    // Unchanged resume: no duplicate prompt injection, read-only root stays mounted.
    const unchangedResume = prepareCliPluginGeneration({
      ...baseOpts,
      prompt: 'Follow-up after resume',
      replacesPriorGeneration: true,
      previousSkillCatalogFingerprint: first.skillCatalogFingerprint,
      previousWikiIndexFingerprint: first.wikiIndexFingerprint,
    });
    expect(unchangedResume.wikiIndex).toBeUndefined();
    expect(unchangedResume.deferredWikiIndex).toBeUndefined();
    expect(unchangedResume.prompt).toBe('Follow-up after resume');
    expect(unchangedResume.prompt).not.toContain('<botmux_wiki_index');
    expect(unchangedResume.wikiReadonlyRoots).toEqual([canonicalWikiDir]);
    expect(unchangedResume.wikiRoot).toBe(canonicalWikiDir);
    expect(unchangedResume.wikiIndexPath).toBe(join(canonicalWikiDir, 'index.md'));
    expect(unchangedResume.wikiIndexFingerprint).toBe(first.wikiIndexFingerprint);

    // Mutate index.md: fingerprint changes and updated L1 index is re-injected.
    writeFileSync(
      join(wikiDir, 'index.md'),
      `${readFileSync(join(wikiDir, 'index.md'), 'utf8')}\n- [New Decision](decisions/new.md) — Updated on resume\n`,
    );

    const changedResume = prepareCliPluginGeneration({
      ...baseOpts,
      prompt: 'Follow-up after wiki update',
      replacesPriorGeneration: true,
      previousSkillCatalogFingerprint: first.skillCatalogFingerprint,
      previousWikiIndexFingerprint: first.wikiIndexFingerprint,
    });
    expect(changedResume.wikiIndexFingerprint).not.toBe(first.wikiIndexFingerprint);
    expect(changedResume.wikiIndex).toContain('Updated on resume');
    expect(changedResume.prompt).toContain('Follow-up after wiki update');
    expect(changedResume.prompt).toContain('<botmux_wiki_index');
    expect(changedResume.prompt).toContain('Updated on resume');
    expect(changedResume.wikiReadonlyRoots).toEqual([canonicalWikiDir]);

    // Empty prompt on changed resume defers the wiki index instead of polluting empty prompt.
    const deferredResume = prepareCliPluginGeneration({
      ...baseOpts,
      prompt: '',
      replacesPriorGeneration: true,
      previousSkillCatalogFingerprint: first.skillCatalogFingerprint,
      previousWikiIndexFingerprint: first.wikiIndexFingerprint,
    });
    expect(deferredResume.prompt).toBe('');
    expect(deferredResume.deferredWikiIndex).toContain('Updated on resume');
    expect(deferredResume.wikiReadonlyRoots).toEqual([canonicalWikiDir]);
  });

  it('routes Claude Wiki through the current system prompt without touching the visible user text', () => {
    const wikiDir = join(home, 'wiki-claude-system');
    initCompiledWiki(wikiDir, { template: 'team' });
    const opts = {
      sessionId: 'wiki-claude-system-session',
      bot: { larkAppId: 'cli_claude_wiki', compiledWiki: { root: wikiDir } },
      global: { plugins: [] },
      dataDir,
      cliId: 'claude-code' as const,
      adapter: { id: 'claude-code', skillDelivery: { nativeKind: 'claude-plugin', supportsHistoricalCatalogSystemPrompt: true } } as CliAdapter,
      workingDir: join(home, 'workspace'),
    };
    const first = prepareCliPluginGeneration({
      ...opts, prompt: 'Initial question', replacesPriorGeneration: false,
    });
    expect(first.prompt).toBe('Initial question');
    expect(first.wikiIndex).toBeUndefined();
    expect(first.deferredWikiIndex).toBeUndefined();
    expect(first.wikiIndexFingerprint).toBeUndefined();
    expect(first.wikiSystemPrompt).toContain('<botmux_wiki_index');

    writeFileSync(
      join(wikiDir, 'index.md'),
      `${readFileSync(join(wikiDir, 'index.md'), 'utf8')}\n- [System Context Update](decisions/update.md) — Latest system marker\n`,
    );
    const resumed = prepareCliPluginGeneration({
      ...opts,
      prompt: '[BOTMUX_CONTINUE]\n继续原任务',
      replacesPriorGeneration: true,
      previousWikiIndexFingerprint: 'old-prompt-fingerprint-must-not-matter',
    });
    expect(resumed.prompt).toBe('[BOTMUX_CONTINUE]\n继续原任务');
    expect(resumed.wikiIndex).toBeUndefined();
    expect(resumed.deferredWikiIndex).toBeUndefined();
    expect(resumed.wikiSystemPrompt).toContain('Latest system marker');
    expect(resumed.wikiReadonlyRoots).toEqual([realpathSync(wikiDir)]);
  });

  it('enforces zero-injection invariant: promptInjection=none emits zero wiki block and zero wikiReadonlyRoots', () => {
    const wikiDir = join(home, 'wiki-zero');
    initCompiledWiki(wikiDir, { template: 'personal' });

    for (const prompt of ['', 'Run tests only']) {
      const result = prepareCliPluginGeneration({
        sessionId: 'wiki-zero-injection',
        bot: { larkAppId: 'cli_zero', compiledWiki: { root: wikiDir } },
        global: { plugins: [], compiledWiki: { root: wikiDir } },
        dataDir,
        cliId: 'claude-code',
        adapter: { id: 'claude-code' } as CliAdapter,
        workingDir: join(home, 'workspace'),
        prompt,
        replacesPriorGeneration: false,
        promptInjection: 'none',
      });

      expect(result.prompt).toBe(prompt);
      expect(result.prompt).not.toContain('<botmux_wiki_index');
      expect(result.wikiIndex).toBeUndefined();
      expect(result.deferredWikiIndex).toBeUndefined();
      expect(result.wikiIndexFingerprint).toBeUndefined();
      expect(result.wikiReadonlyRoots).toBeUndefined();
      expect(result.wikiRoot).toBeUndefined();
      expect(result.wikiIndexPath).toBeUndefined();
      expect(result.diagnostics).toEqual([]);
    }
  });

  it('soft-degrades on missing, denied, or host-extra-denied wiki roots without failing session startup', () => {
    const missingDir = join(home, 'does-not-exist-wiki');
    const missing = prepareCliPluginGeneration({
      sessionId: 'wiki-missing',
      bot: { larkAppId: 'cli_missing', compiledWiki: { root: missingDir } },
      global: { plugins: [] },
      dataDir,
      cliId: 'codex',
      adapter: { id: 'codex' } as CliAdapter,
      workingDir: join(home, 'workspace'),
      prompt: 'Keep working normally',
      replacesPriorGeneration: false,
    });

    expect(missing.fatal).not.toBe(true);
    expect(missing.prompt).toBe('Keep working normally');
    expect(missing.wikiIndex).toBeUndefined();
    expect(missing.wikiReadonlyRoots).toBeUndefined();
    expect(missing.diagnostics).toContain('wiki_pointer:wiki_root_missing');

    const sshDir = join(home, '.ssh');
    mkdirSync(sshDir, { recursive: true });
    writeFileSync(join(sshDir, 'index.md'), '# secret index\n');
    const denied = prepareCliPluginGeneration({
      sessionId: 'wiki-denied',
      bot: { larkAppId: 'cli_denied', compiledWiki: { root: sshDir } },
      global: { plugins: [] },
      dataDir,
      cliId: 'codex',
      adapter: { id: 'codex' } as CliAdapter,
      workingDir: join(home, 'workspace'),
      prompt: 'Do not leak secrets',
      replacesPriorGeneration: false,
    });

    expect(denied.fatal).not.toBe(true);
    expect(denied.prompt).toBe('Do not leak secrets');
    expect(denied.wikiIndex).toBeUndefined();
    expect(denied.wikiReadonlyRoots).toBeUndefined();
    expect(denied.diagnostics).toContain('wiki_pointer:wiki_root_denied');

    // Host extraDenyRoots (botmux home + loaded bots.json dir) reject botmux-internal paths.
    const extraDenyScope: Record<string, any> = {
      homedir: () => home,
      realpathSync,
      resolve,
      dirname,
      join,
      resolveLarkCliLinuxStoreDir,
      COMPILED_WIKI_CLI_CREDENTIAL_ENV_KEYS,
      collectCompiledWikiCliCredentialRoots,
    };
    extraDenyScope.resolveWorkerEffectiveWikiDenySnapshot = loadWorkerFunction(
      'resolveWorkerEffectiveWikiDenySnapshot',
      extraDenyScope,
    );
    const resolveExtraDenyRoots = loadWorkerFunction<
      (d: string | undefined, botsPath?: string, h?: string) => string[]
    >('resolveWorkerWikiExtraDenyRoots', extraDenyScope);
    const customConfigDir = join(home, 'srv-botmux-cfg');
    const siblingBotDir = join(home, '.botmux', 'bots', 'cli_sibling');
    mkdirSync(customConfigDir, { recursive: true });
    mkdirSync(siblingBotDir, { recursive: true });
    writeFileSync(join(customConfigDir, 'index.md'), '# bots cfg dir\n');
    writeFileSync(join(siblingBotDir, 'index.md'), '# sibling bot dir\n');

    const extraDenyRoots = resolveExtraDenyRoots(dataDir, join(customConfigDir, 'bots.json'), home);
    for (const hostileRoot of [siblingBotDir, customConfigDir]) {
      const blocked = prepareCliPluginGeneration({
        sessionId: 'wiki-host-denied',
        bot: { larkAppId: 'cli_self', compiledWiki: { root: hostileRoot } },
        global: { plugins: [] },
        dataDir,
        cliId: 'codex',
        adapter: { id: 'codex' } as CliAdapter,
        workingDir: join(home, 'workspace'),
        prompt: 'Keep secrets out',
        replacesPriorGeneration: false,
        wikiExtraDenyRoots: extraDenyRoots,
      });
      expect(blocked.fatal).not.toBe(true);
      expect(blocked.prompt).toBe('Keep secrets out');
      expect(blocked.wikiReadonlyRoots).toBeUndefined();
      expect(blocked.diagnostics).toContain('wiki_pointer:wiki_root_denied');
    }
  });

  it('wires wikiReadonlyRoots via buildWorkerSandboxFsPolicy at source=user and blocks all credential/protected roots (P0-1 + M5 killer)', () => {
    const realHome = realpathSync(home);
    const botmuxHome = join(realHome, '.botmux');
    const realDataDir = join(botmuxHome, 'data');
    mkdirSync(realDataDir, { recursive: true });
    const wikiDir = join(realHome, 'team-wiki');
    initCompiledWiki(wikiDir, { template: 'team' });
    const canonicalWikiDir = realpathSync(wikiDir);

    const siblingBotDir = join(botmuxHome, 'bots', 'cli_other');
    const siblingSecret = join(siblingBotDir, 'send-cred.json');
    mkdirSync(siblingBotDir, { recursive: true });
    writeFileSync(siblingSecret, '{"appSecret":"SECRET"}');

    const buildWorkerPolicy = loadWorkerFunction<
      (
        baseCtx: Omit<FsPolicyContext, 'wikiReadonlyRoots'>,
        cfg: { wikiReadonlyRoots?: string[] },
        keepExistingFn: (paths: readonly (string | undefined)[]) => string[],
      ) => ReturnType<typeof buildFsPolicy>
    >('buildWorkerSandboxFsPolicy', { buildFsPolicy });

    const generation = prepareCliPluginGeneration({
      sessionId: 'wiki-sandbox',
      bot: { larkAppId: 'cli_self', compiledWiki: { root: wikiDir } },
      global: { plugins: [] },
      dataDir: realDataDir,
      cliId: 'codex',
      adapter: { id: 'codex' } as CliAdapter,
      workingDir: join(realHome, 'proj'),
      prompt: 'Consult wiki',
      replacesPriorGeneration: false,
    });
    expect(generation.wikiReadonlyRoots).toEqual([canonicalWikiDir]);

    // Real worker buildWorkerSandboxFsPolicy must pass wikiReadonlyRoots into buildFsPolicy
    // (NOT sessionOwnedReadonlyRoots), granting strictly readOnly with source='user'.
    const workerPolicy = buildWorkerPolicy(
      {
        platform: 'linux',
        homeDir: realHome,
        botmuxHome,
        defaultBotmuxHome: botmuxHome,
        sessionDataDir: realDataDir,
        sessionId: 'wiki-sandbox',
        workingDir: join(realHome, 'proj'),
        currentAppId: 'cli_self',
        botHome: join(botmuxHome, 'bots', 'cli_self'),
        redirectedCliData: true,
        larkTransportEnabled: true,
        sessionOwnedReadonlyRoots: [...(generation.skillReadonlyRoots ?? [])],
      },
      { wikiReadonlyRoots: generation.wikiReadonlyRoots },
      paths => paths.filter((p): p is string => typeof p === 'string' && p.length > 0),
    );
    const wikiIndexDecision = accessForPath(workerPolicy.rules, join(canonicalWikiDir, 'index.md'));
    expect(wikiIndexDecision.access).toBe('readOnly');
    expect(wikiIndexDecision.rule?.source).toBe('user');
    expect(accessForPath(workerPolicy.rules, join(canonicalWikiDir, 'entities', 'sample.md')).access).toBe('readOnly');
    expect(accessForPath(workerPolicy.rules, siblingSecret).access).toBe('deny');

    // P0-1 adversarial matrix: hostile wikiReadonlyRoots targeting sensitive/protected roots
    // MUST NEVER re-open any deny boundary on Linux or macOS, including assistantMode!
    const linuxHostileTargets = [
      join(botmuxHome, 'bots', 'cli_other'),
      realDataDir,
      join(botmuxHome, 'plugins'),
      join(realHome, '.local', 'share', 'lark-cli'),
      join(realHome, '.lark-cli-bots'),
      join(realHome, '.lark-cli-bots', 'cli_other'),
      join(realHome, '.config', 'gh'),
      realHome,
      '/',
      join(realHome, '.config'),
    ];
    const linuxHostilePolicy = buildFsPolicy({
      platform: 'linux',
      homeDir: realHome,
      botmuxHome,
      defaultBotmuxHome: botmuxHome,
      sessionDataDir: realDataDir,
      sessionId: 'wiki-hostile-linux',
      workingDir: join(realHome, 'proj'),
      currentAppId: 'cli_self',
      botHome: join(botmuxHome, 'bots', 'cli_self'),
      redirectedCliData: true,
      larkTransportEnabled: true,
      wikiReadonlyRoots: linuxHostileTargets,
    });
    for (const probe of [
      join(botmuxHome, 'bots', 'cli_other', 'send-cred.json'),
      join(realDataDir, 'schedules.json'),
      join(botmuxHome, 'plugins', 'demo', 'private', 'mcp.json'),
      join(realHome, '.local', 'share', 'lark-cli', 'appsecret_other.enc'),
      join(realHome, '.config', 'gh', 'hosts.yml'),
    ]) {
      expect(accessForPath(linuxHostilePolicy.rules, probe).access, probe).toBe('deny');
    }
    expect(
      accessForPath(linuxHostilePolicy.rules, join(realHome, '.lark-cli-bots', 'cli_other', 'token.json')).access,
    ).not.toBe('readOnly');

    const darwinHostileTargets = [
      join(botmuxHome, 'bots', 'cli_other'),
      realDataDir,
      join(botmuxHome, 'plugins'),
      join(realHome, 'Library', 'Application Support', 'lark-cli'),
      join(realHome, '.config', 'gh'),
      join(realHome, 'Library', 'Keychains'),
      join(realHome, 'Library'),
    ];
    const darwinHostilePolicy = buildFsPolicy({
      platform: 'darwin',
      homeDir: realHome,
      botmuxHome,
      defaultBotmuxHome: botmuxHome,
      sessionDataDir: realDataDir,
      sessionId: 'wiki-hostile-darwin',
      workingDir: join(realHome, 'proj'),
      currentAppId: 'cli_self',
      botHome: join(botmuxHome, 'bots', 'cli_self'),
      redirectedCliData: true,
      larkTransportEnabled: true,
      wikiReadonlyRoots: darwinHostileTargets,
    });
    for (const probe of [
      join(botmuxHome, 'bots', 'cli_other', 'send-cred.json'),
      join(realDataDir, 'schedules.json'),
      join(botmuxHome, 'plugins', 'demo', 'private', 'mcp.json'),
      join(realHome, 'Library', 'Application Support', 'lark-cli', 'appsecret_other.enc'),
      join(realHome, '.config', 'gh', 'hosts.yml'),
      join(realHome, 'Library', 'Keychains', 'login.keychain-db'),
    ]) {
      expect(accessForPath(darwinHostilePolicy.rules, probe).access, probe).toBe('deny');
    }

    // Assistant mode: another owner's USER_HOME remains strictly denied even if passed in wikiReadonlyRoots.
    const ownerAHome = join(botmuxHome, 'bots', 'cli_self', 'users', 'ou_owner_a');
    const ownerBHome = join(botmuxHome, 'bots', 'cli_self', 'users', 'ou_owner_b');
    const assistantPolicy = buildFsPolicy({
      platform: 'linux',
      homeDir: realHome,
      botmuxHome,
      defaultBotmuxHome: botmuxHome,
      sessionDataDir: realDataDir,
      sessionId: 'wiki-assistant',
      workingDir: join(ownerAHome, 'work'),
      currentAppId: 'cli_self',
      botHome: ownerAHome,
      redirectedCliData: true,
      larkTransportEnabled: true,
      assistantMode: true,
      withholdSendCredential: true,
      wikiReadonlyRoots: [ownerBHome, canonicalWikiDir],
    });
    expect(accessForPath(assistantPolicy.rules, join(ownerBHome, 'work', 'notes.md')).access).toBe('deny');
    expect(accessForPath(assistantPolicy.rules, join(canonicalWikiDir, 'index.md')).access).toBe('readOnly');
  });

  it('enforces a read-only write ceiling: deeper RW grants nested in the wiki stay read-only (review P2)', () => {
    const realHome = realpathSync(home);
    const wikiDir = join(realHome, 'ceiling-wiki');
    initCompiledWiki(wikiDir, { template: 'personal' });
    const nestedWorkdir = join(wikiDir, 'topics');
    mkdirSync(nestedWorkdir, { recursive: true });
    const canonicalWiki = realpathSync(wikiDir);

    // Auto workingDir readWrite lands INSIDE the wiki root.
    const policy = buildFsPolicy({
      platform: 'linux',
      homeDir: realHome,
      botmuxHome: join(realHome, '.botmux'),
      defaultBotmuxHome: join(realHome, '.botmux'),
      sessionDataDir: dataDir,
      sessionId: 'wiki-ceiling',
      workingDir: nestedWorkdir,
      currentAppId: 'cli_self',
      botHome: join(realHome, '.botmux', 'bots', 'cli_self'),
      redirectedCliData: true,
      larkTransportEnabled: true,
      wikiReadonlyRoots: [canonicalWiki],
    } as FsPolicyContext);

    expect(accessForPath(policy.rules, join(canonicalWiki, 'index.md')).access).toBe('readOnly');
    // The deeper workingDir rule would normally be readWrite (deepest-prefix wins);
    // the wiki ceiling must downgrade it so curated pages cannot be written.
    expect(accessForPath(policy.rules, join(nestedWorkdir, 'page.md')).access).toBe('readOnly');

    // Explicit user readWrite inside the wiki is likewise downgraded.
    const userRwPolicy = buildFsPolicy({
      platform: 'linux',
      homeDir: realHome,
      botmuxHome: join(realHome, '.botmux'),
      defaultBotmuxHome: join(realHome, '.botmux'),
      sessionDataDir: dataDir,
      sessionId: 'wiki-ceiling-rw',
      workingDir: join(realHome, 'proj'),
      currentAppId: 'cli_self',
      botHome: join(realHome, '.botmux', 'bots', 'cli_self'),
      redirectedCliData: true,
      larkTransportEnabled: true,
      wikiReadonlyRoots: [canonicalWiki],
      userPaths: { readWrite: [join(canonicalWiki, 'inbox')], readOnly: [], deny: [] },
    } as FsPolicyContext);
    expect(accessForPath(userRwPolicy.rules, join(canonicalWiki, 'inbox', 'note.md')).access).toBe('readOnly');
  });

  it('shares session deny roots with the pointer so an overlapping wiki is not injected (review P2)', () => {
    const wikiDir = join(home, 'deny-wiki');
    initCompiledWiki(wikiDir, { template: 'personal' });
    const secretSubdir = join(wikiDir, 'bytedcli-creds');
    mkdirSync(secretSubdir, { recursive: true });

    const denyScope: Record<string, any> = {
      homedir: () => home,
      resolve,
      dirname,
      realpathSync,
      join,
      protectedMcpHomePaths,
      resolveLarkCliLinuxStoreDir,
      COMPILED_WIKI_CLI_CREDENTIAL_ENV_KEYS,
      collectCompiledWikiCliCredentialRoots,
    };
    denyScope.resolveWorkerEffectiveWikiDenySnapshot = loadWorkerFunction(
      'resolveWorkerEffectiveWikiDenySnapshot',
      denyScope,
    );
    const resolveDenyRoots = loadWorkerFunction<
      (dataDir: string | undefined, botsConfig: string | undefined, home: string, cfg: unknown) => string[]
    >('resolveWorkerWikiExtraDenyRoots', denyScope);

    const cfg = {
      sandboxPaths: { deny: [secretSubdir] },
      readDenyExtraPaths: [],
      bytedcliContainment: { credentialRoots: [] },
      protectedMcpPolicy: { protectedHomePaths: ['deny-wiki/mcp-secret.txt'] },
    };
    writeFileSync(join(wikiDir, 'mcp-secret.txt'), 'MCP_SECRET_VALUE', 'utf8');
    const roots = resolveDenyRoots(dataDir, undefined, home, cfg);
    expect(roots.some((r) => r === secretSubdir)).toBe(true);
    expect(roots.some((r) => r === join(home, 'deny-wiki', 'mcp-secret.txt'))).toBe(true);

    const pointer = prepareSessionWikiPointer({ config: { root: wikiDir }, homeDir: home, extraDenyRoots: roots });
    expect(pointer.pointer).toBeNull();
    expect(pointer.diagnostics).toContain('wiki_root_denied');
  });

  it('pins the wiki root against rename/unlink on macOS Seatbelt (review R3)', () => {
    const realHome = realpathSync(home);
    const wikiDir = join(realHome, 'darwin-wiki');
    initCompiledWiki(wikiDir, { template: 'personal' });
    const policy = buildFsPolicy({
      platform: 'darwin',
      homeDir: realHome,
      botmuxHome: join(realHome, '.botmux'),
      defaultBotmuxHome: join(realHome, '.botmux'),
      sessionDataDir: dataDir,
      sessionId: 'wiki-darwin-pin',
      workingDir: join(realHome, 'proj'),
      currentAppId: 'cli_self',
      botHome: join(realHome, '.botmux', 'bots', 'cli_self'),
      redirectedCliData: true,
      larkTransportEnabled: true,
      wikiReadonlyRoots: [realpathSync(wikiDir)],
    } as FsPolicyContext);
    const pinned = policy.pinnedDirs ?? [];
    expect(pinned).toContain(realpathSync(wikiDir));
    // The full lexical ancestor chain is pinned so renaming a writable parent
    // cannot swap the read-only wiki root.
    expect(pinned).toContain(realHome);
  });

  it('validates and clamps CompiledWikiConfig across normalizeCompiledWikiConfig, GlobalConfig, BotConfig, and keeps it off remote bot-config-store', () => {
    expect(normalizeCompiledWikiConfig(null)).toBeUndefined();
    expect(normalizeCompiledWikiConfig('~/wiki')).toBeUndefined();
    expect(normalizeCompiledWikiConfig({ root: '' })).toBeUndefined();
    expect(normalizeCompiledWikiConfig({ root: 'relative/wiki' })).toBeUndefined();
    expect(normalizeCompiledWikiConfig({ root: '/tmp/wiki/../escape' })).toBeUndefined();
    expect(normalizeCompiledWikiConfig({ root: '~/wiki/../../etc' })).toBeUndefined();
    expect(normalizeCompiledWikiConfig({ root: '/tmp/bad\x00wiki' })).toBeUndefined();

    expect(normalizeCompiledWikiConfig({
      root: '  /tmp/my-wiki  ',
      maxIndexLines: 9999,
      maxIndexBytes: 128,
    })).toEqual({
      root: '/tmp/my-wiki',
      maxIndexLines: 200,
      maxIndexBytes: 1024,
    });
    expect(normalizeCompiledWikiConfig({
      root: '~/docs/wiki',
      maxIndexLines: 0,
      maxIndexBytes: 100_000,
    })).toEqual({
      root: '~/docs/wiki',
      maxIndexLines: 1,
      maxIndexBytes: 16384,
    });

    const validGlobal = normalizeGlobalConfig({
      compiledWiki: { root: '/opt/company-wiki', maxIndexLines: 120, maxIndexBytes: 8192 },
    });
    expect(validGlobal.compiledWiki).toEqual({
      root: '/opt/company-wiki',
      maxIndexLines: 120,
      maxIndexBytes: 8192,
    });
    const invalidGlobal = normalizeGlobalConfig({
      compiledWiki: { root: '../relative-escape' },
    });
    expect(invalidGlobal.compiledWiki).toBeUndefined();

    const botsConfigPath = join(home, 'bots.json');
    writeFileSync(botsConfigPath, JSON.stringify([
      {
        larkAppId: 'cli_valid_wiki',
        larkAppSecret: 'sec_valid',
        compiledWiki: { root: '/opt/bot-wiki', maxIndexLines: 500, maxIndexBytes: 4096 },
      },
      {
        larkAppId: 'cli_invalid_wiki',
        larkAppSecret: 'sec_invalid',
        compiledWiki: { root: 'relative/path' },
      },
    ]));
    vi.stubEnv('BOTS_CONFIG', botsConfigPath);
    const loadedBots = loadBotConfigs();
    expect(loadedBots.find(b => b.larkAppId === 'cli_valid_wiki')?.compiledWiki).toEqual({
      root: '/opt/bot-wiki',
      maxIndexLines: 200,
      maxIndexBytes: 4096,
    });
    expect(loadedBots.find(b => b.larkAppId === 'cli_invalid_wiki')?.compiledWiki).toBeUndefined();

    // P0-1: compiledWiki is a host-filesystem path (like sandboxPaths) and MUST NOT be exposed to remote /config set.
    expect(findConfigField('compiledWiki')).toBeUndefined();
  });

  it('forwards BOTMUX_WIKI_ROOT/INDEX in tmux env assignments and scrubs/clears them on boundaries and zero-injection (P1-1)', () => {
    expect(BOTMUX_INJECTED_ENV_KEYS).toContain('BOTMUX_WIKI_ROOT');
    expect(BOTMUX_INJECTED_ENV_KEYS).toContain('BOTMUX_WIKI_INDEX');
    expect(SESSION_TURN_MARKER_ENV_KEYS).toContain('BOTMUX_WIKI_ROOT');
    expect(SESSION_TURN_MARKER_ENV_KEYS).toContain('BOTMUX_WIKI_INDEX');

    const applyWikiEnv = loadWorkerFunction<
      (env: Record<string, string | undefined>, cfg: { promptInjection?: 'default' | 'none'; wikiRoot?: string; wikiIndexPath?: string }) => void
    >('applyWorkerWikiChildEnv', {});

    const childEnv: Record<string, string | undefined> = {
      BOTMUX_OWNER_OPEN_ID: 'ou_owner_preserved',
      BOTMUX_WIKI_ROOT: '/stale/wiki',
      BOTMUX_WIKI_INDEX: '/stale/wiki/index.md',
    };
    applyWikiEnv(childEnv, {
      promptInjection: 'default',
      wikiRoot: '/srv/team-wiki',
      wikiIndexPath: '/srv/team-wiki/index.md',
    });
    expect(childEnv.BOTMUX_WIKI_ROOT).toBe('/srv/team-wiki');
    expect(childEnv.BOTMUX_WIKI_INDEX).toBe('/srv/team-wiki/index.md');
    expect(childEnv.BOTMUX_OWNER_OPEN_ID).toBe('ou_owner_preserved');

    const forwarded = buildBotmuxEnvAssignments(childEnv);
    expect(forwarded).toContain('BOTMUX_WIKI_ROOT=/srv/team-wiki');
    expect(forwarded).toContain('BOTMUX_WIKI_INDEX=/srv/team-wiki/index.md');

    // Zero-injection deletes stale values without touching BOTMUX_OWNER_OPEN_ID.
    applyWikiEnv(childEnv, {
      promptInjection: 'none',
      wikiRoot: '/srv/team-wiki',
      wikiIndexPath: '/srv/team-wiki/index.md',
    });
    expect(childEnv.BOTMUX_WIKI_ROOT).toBeUndefined();
    expect(childEnv.BOTMUX_WIKI_INDEX).toBeUndefined();
    expect(childEnv.BOTMUX_OWNER_OPEN_ID).toBe('ou_owner_preserved');
    expect(buildBotmuxEnvAssignments(childEnv).some(a => a.startsWith('BOTMUX_WIKI_'))).toBe(false);

    // scrubSessionTurnMarkerEnv removes both keys on process boundaries.
    const boundaryEnv: NodeJS.ProcessEnv = {
      BOTMUX_WIKI_ROOT: '/srv/team-wiki',
      BOTMUX_WIKI_INDEX: '/srv/team-wiki/index.md',
      KEEP_ME: '1',
    };
    scrubSessionTurnMarkerEnv(boundaryEnv);
    expect(boundaryEnv.BOTMUX_WIKI_ROOT).toBeUndefined();
    expect(boundaryEnv.BOTMUX_WIKI_INDEX).toBeUndefined();
    expect(boundaryEnv.KEEP_ME).toBe('1');

    // clearBotmuxPromptEnv blanks both keys for zero-injection.
    const promptEnv: Record<string, string | undefined> = {
      BOTMUX_WIKI_ROOT: '/srv/team-wiki',
      BOTMUX_WIKI_INDEX: '/srv/team-wiki/index.md',
    };
    clearBotmuxPromptEnv(promptEnv);
    expect(promptEnv.BOTMUX_WIKI_ROOT).toBe('');
    expect(promptEnv.BOTMUX_WIKI_INDEX).toBe('');
  });

  it('prevents stale pendingInitialWikiIndexFingerprint resurrection on reattach and persists/restores wikiIndexFingerprint in traexAutoModelRuntime (P2-1)', () => {
    // When spawnCliBody returns explicit undefined on willReattachPersistent,
    // resolveInitEffectivePrompt MUST NOT resurrect fallbackPendingWikiIndexFingerprint.
    const reattached = resolveInitEffectivePrompt({
      spawnResult: {
        effectiveInitialPrompt: 'hello',
        effectiveInitialSkillCatalogFingerprint: undefined,
        effectiveInitialWikiIndexFingerprint: undefined,
      },
      lastSpawnInitialWikiIndexFingerprint: undefined,
      fallbackPrompt: 'hello',
      fallbackPendingWikiIndexFingerprint: 'stale-pending-wiki-fp',
    });
    expect(reattached.effectiveInitialWikiIndexFingerprint).toBeUndefined();

    // Fresh spawn preserves spawnResult's fingerprint.
    const fresh = resolveInitEffectivePrompt({
      spawnResult: {
        effectiveInitialPrompt: 'hello\n\n<botmux_wiki_index />',
        effectiveInitialSkillCatalogFingerprint: 'skill-fp-1',
        effectiveInitialWikiIndexFingerprint: 'wiki-fp-1',
      },
      fallbackPrompt: 'hello',
      fallbackPendingWikiIndexFingerprint: 'stale-pending-wiki-fp',
    });
    expect(fresh.effectiveInitialWikiIndexFingerprint).toBe('wiki-fp-1');

    // traexAutoModelRuntime persists and restores wikiIndexFingerprint alongside skillCatalogFingerprint.
    const autoConfig: TraexAutoModelConfig = {
      enabled: true,
      models: ['model-a', 'model-b'],
      reselectPerTurn: false,
      queueTimeoutMs: 5_000,
      switchCooldownMs: 60_000,
      overloadThresholdPercent: 80,
    };
    const controller = new TraexAutoModelController(autoConfig);
    const publishScope: Record<string, any> = {
      traexAutoModelRuntimeEligible: () => true,
      traexAutoModelSwitching: false,
      traexAutoModelController: controller,
      lastInitConfig: { cliSessionId: 'native-auto-1', model: 'model-a' },
      deliveredPluginSkillCatalogFingerprint: 'skill-fp-persisted',
      deliveredWikiIndexFingerprint: 'wiki-fp-persisted',
      sanitizeQoderRuntimeMode: () => undefined,
      activeRuntimePublished: false,
      publishedActiveRuntime: {},
      publishedAutoModelVariant: undefined,
      publishedAutoModelStateKey: undefined,
      send: vi.fn(),
    };
    const publish = loadWorkerFunction<(rt: any) => void>('publishActiveRuntime', publishScope);
    publish({ model: 'model-a' });
    const persisted = publishScope.lastInitConfig.traexAutoModelRuntime;
    expect(persisted).toMatchObject({
      nativeSessionId: 'native-auto-1',
      skillCatalogFingerprint: 'skill-fp-persisted',
      wikiIndexFingerprint: 'wiki-fp-persisted',
    });

    const configureScope: Record<string, any> = {
      traexAutoModelController: null,
      deliveredPluginSkillCatalogFingerprint: undefined,
      deliveredWikiIndexFingerprint: undefined,
      validTraexAutoModelRuntime,
      TraexAutoModelController,
      lastInitConfig: undefined,
      traexModelAccessSwitchNotice: undefined,
      traexAutoModelSwitching: false,
      traexQuotaPending: undefined,
      traexAutoModelPreflightPending: undefined,
      traexAutoModelTurnReplayForbidden: false,
      applyTraexAutoModelSettings: vi.fn(),
      t: (k: string) => k,
    };
    const configure = loadWorkerFunction<(cfg: any) => void>('configureTraexAutoModel', configureScope);
    configure({
      cliId: 'traex',
      cliSessionId: 'native-auto-1',
      traexAutoModel: autoConfig,
      traexAutoModelRuntime: persisted,
    });
    expect(configureScope.deliveredPluginSkillCatalogFingerprint).toBe('skill-fp-persisted');
    expect(configureScope.deliveredWikiIndexFingerprint).toBe('wiki-fp-persisted');
  });

  it('invalidates darwinIsolationPolicyDigest whenever compiledWiki root is added, changed, or removed (P2-3)', () => {
    const wikiA = join(home, 'wiki-a');
    const wikiB = join(home, 'wiki-b');
    initCompiledWiki(wikiA, { template: 'personal' });
    initCompiledWiki(wikiB, { template: 'team' });

    const digestScope: Record<string, any> = {
      isolationPanePolicyDigest,
      prepareSessionWikiPointer,
      readGlobalConfig: () => ({}),
      homedir: () => home,
      realpathSync,
      resolve,
      dirname,
      join,
      resolveLarkCliLinuxStoreDir,
      COMPILED_WIKI_CLI_CREDENTIAL_ENV_KEYS,
      collectCompiledWikiCliCredentialRoots,
    };
    digestScope.resolveWorkerEffectiveWikiDenySnapshot = loadWorkerFunction(
      'resolveWorkerEffectiveWikiDenySnapshot',
      digestScope,
    );
    digestScope.resolveWorkerWikiExtraDenyRoots = loadWorkerFunction('resolveWorkerWikiExtraDenyRoots', digestScope);
    digestScope.resolvePluginGenerationBot = (cfg: any) => ({
      larkAppId: cfg.larkAppId,
      compiledWiki: cfg.compiledWiki,
    });
    digestScope.resolveWorkerDarwinWikiReadonlyRoots = loadWorkerFunction('resolveWorkerDarwinWikiReadonlyRoots', digestScope);
    // #5419 makes the worker digest builder return { current, additional } so
    // the one released #5410 scratch generation can be accepted as an alias.
    // This case asserts the current digest string's invalidation semantics.
    const buildDigestSet = loadWorkerFunction<(opts: any) => { current: string; additional: readonly string[] }>('buildWorkerDarwinIsolationPolicyDigest', digestScope);
    const buildDigest = (opts: any) => buildDigestSet(opts).current;

    const canonicalPolicyPath = (p: string | undefined): string => {
      if (!p) return '';
      try { return realpathSync(p); } catch { return p; }
    };
    const makeInput = (cfgOverrides: Record<string, unknown>) => ({
      cfg: {
        larkAppId: 'cli_darwin',
        cliId: 'claude-code',
        workingDir: join(home, 'proj'),
        ...cfgOverrides,
      },
      dataDir,
      readIsolation: true,
      writeSandbox: true,
      writeAllowExtraPaths: [],
      homeDir: home,
      osUserHomeDir: home,
      botmuxHome: join(home, '.botmux'),
      sessionDataDir: dataDir,
      resolvedBin: '/usr/local/bin/claude',
      canonicalPolicyPath,
    });

    const digestNone = buildDigest(makeInput({}));
    const digestWikiA = buildDigest(makeInput({ compiledWiki: { root: wikiA } }));
    const digestWikiASecond = buildDigest(makeInput({ compiledWiki: { root: wikiA } }));
    const digestWikiB = buildDigest(makeInput({ compiledWiki: { root: wikiB } }));
    const digestZeroInjection = buildDigest(makeInput({ compiledWiki: { root: wikiA }, promptInjection: 'none' }));

    expect(digestWikiA).toBe(digestWikiASecond);
    expect(digestWikiA).not.toBe(digestNone);
    expect(digestWikiB).not.toBe(digestWikiA);
    expect(digestZeroInjection).toBe(digestNone);

    // R2-P1: In-worker restart carries stale lastInitConfig.wikiReadonlyRoots=[wikiA]
    // while live bots.json changed to wikiB or cleared compiledWiki. With
    // pluginGenerationPrepared=false, digest MUST resolve fresh and invalidate!
    let liveBotWiki: { root: string } | undefined = { root: wikiB };
    digestScope.resolvePluginGenerationBot = (cfg: any) => ({
      larkAppId: cfg.larkAppId,
      compiledWiki: liveBotWiki,
    });
    const staleRestartChanged = buildDigest({
      ...makeInput({
        compiledWiki: { root: wikiA },
        wikiReadonlyRoots: [realpathSync(wikiA)],
      }),
      pluginGenerationPrepared: false,
    });
    expect(staleRestartChanged).toBe(digestWikiB);
    expect(staleRestartChanged).not.toBe(digestWikiA);

    liveBotWiki = undefined;
    const staleRestartCleared = buildDigest({
      ...makeInput({
        compiledWiki: { root: wikiA },
        wikiReadonlyRoots: [realpathSync(wikiA)],
      }),
      pluginGenerationPrepared: false,
    });
    expect(staleRestartCleared).toBe(digestNone);
    expect(staleRestartCleared).not.toBe(digestWikiA);
  });

  it('wires compiledWiki through worker refreshCliPluginGeneration, deferred attachment, and fingerprint promotion', () => {
    const wikiDir = join(home, 'wiki-worker');
    initCompiledWiki(wikiDir, { template: 'personal' });
    const canonicalWikiDir = realpathSync(wikiDir);

    const resolveBotScope = {
      loadBotConfigs: () => { throw new Error('bots.json unavailable'); },
      log: vi.fn(),
    };
    const resolveBot = loadWorkerFunction<(cfg: any) => any>('resolvePluginGenerationBot', resolveBotScope);
    const fallbackBot = resolveBot({
      larkAppId: 'cli_worker_wiki',
      pluginBindings: [],
      skillPolicy: undefined,
      compiledWiki: { root: wikiDir },
    });
    expect(fallbackBot.compiledWiki).toEqual({ root: wikiDir });

    const scope: Record<string, any> = {
      lastInitConfig: { cliId: 'codex', adoptMode: false },
      sessionId: 'worker-wiki-session',
      traexAutoModelRuntimeEligible: () => false,
      deliveredPluginSkillCatalogFingerprint: undefined,
      deferredPluginSkillCatalog: null,
      deferredPluginSkillCatalogDigest: undefined,
      deferredPluginSkillCatalogFingerprint: undefined,
      pendingInitialSkillCatalogFingerprint: undefined,
      pluginSkillCatalogWriteSequence: 0,
      deliveredPluginSkillCatalogWriteSequence: 0,
      pluginSkillCatalogWriteSequences: new WeakMap(),
      deferredWikiIndex: null,
      deliveredWikiIndexFingerprint: undefined,
      deferredWikiIndexFingerprint: undefined,
      pendingInitialWikiIndexFingerprint: undefined,
      wikiIndexWriteSequence: 0,
      deliveredWikiIndexWriteSequence: 0,
      pendingItemWikiIndexFingerprints: new WeakMap(),
      pendingItemWikiIndexWriteSequences: new WeakMap(),
      parkedTraexWikiIndex: new WeakMap(),
      codexRpcEngine: undefined,
      homedir: () => home,
      realpathSync,
      resolve,
      dirname,
      join,
      protectedMcpHomePaths,
      resolveLarkCliLinuxStoreDir,
      COMPILED_WIKI_CLI_CREDENTIAL_ENV_KEYS,
      collectCompiledWikiCliCredentialRoots,
      resolvePluginGenerationBot: () => ({
        larkAppId: 'cli_worker_wiki',
        compiledWiki: { root: wikiDir },
      }),
      readGlobalConfig: () => ({}),
      prepareCliPluginGeneration,
      withCodexAppContext,
      config: { session: { dataDir } },
      codexRpcEligible: () => false,
      sandboxEnabled: () => false,
      log: vi.fn(),
      send: vi.fn(),
    };
    scope.resolveWorkerEffectiveWikiDenySnapshot = loadWorkerFunction(
      'resolveWorkerEffectiveWikiDenySnapshot',
      scope,
    );
    scope.resolveWorkerWikiExtraDenyRoots = loadWorkerFunction('resolveWorkerWikiExtraDenyRoots', scope);

    const refresh = loadWorkerFunction<(cfg: any, adapter: any, preserve?: boolean) => void>('refreshCliPluginGeneration', scope);
    const attach = loadWorkerFunction<(item: any) => void>('attachDeferredPluginSkillCatalog', scope);
    const noteWrite = loadWorkerFunction<(item: any) => void>('notePluginSkillCatalogWrite', scope);
    const promote = loadWorkerFunction<(item: any, isCurrent: () => boolean) => void>('promoteDeliveredPluginSkillCatalog', scope);

    const freshCfg: any = {
      sessionId: 'worker-wiki-session',
      larkAppId: 'cli_worker_wiki',
      cliId: 'codex',
      workingDir: join(home, 'workspace'),
      prompt: 'First prompt',
      promptCodexAppInput: { prompt: 'First prompt' },
      resume: false,
    };
    refresh(freshCfg, { id: 'codex' }, false);
    expect(freshCfg.prompt).toContain('<botmux_wiki_index');
    expect(freshCfg.wikiReadonlyRoots).toEqual([canonicalWikiDir]);
    expect(freshCfg.wikiRoot).toBe(canonicalWikiDir);
    expect(freshCfg.wikiIndexPath).toBe(join(canonicalWikiDir, 'index.md'));
    expect(freshCfg.promptCodexAppInput.additionalContext).toBeDefined();
    expect(Object.keys(freshCfg.promptCodexAppInput.additionalContext).some(k => k.startsWith('botmux_wiki_index'))).toBe(true);
    expect(scope.pendingInitialWikiIndexFingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(scope.deliveredWikiIndexFingerprint).toBeUndefined();

    const emptyResumeCfg: any = {
      sessionId: 'worker-wiki-session',
      larkAppId: 'cli_worker_wiki',
      cliId: 'codex',
      workingDir: join(home, 'workspace'),
      prompt: '',
      resume: true,
    };
    refresh(emptyResumeCfg, { id: 'codex' }, false);
    expect(emptyResumeCfg.prompt).toBe('');
    expect(scope.deferredWikiIndex).toContain('<botmux_wiki_index');
    expect(scope.deferredWikiIndexFingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(emptyResumeCfg.wikiReadonlyRoots).toEqual([canonicalWikiDir]);

    const nextTurnItem: any = {
      content: 'Second turn question',
      codexAppInput: { prompt: 'Second turn question' },
    };
    attach(nextTurnItem);
    expect(nextTurnItem.content).toContain('<botmux_wiki_index');
    expect(Object.keys(nextTurnItem.codexAppInput.additionalContext).some(k => k.startsWith('botmux_wiki_index'))).toBe(true);
    expect(scope.deferredWikiIndex).toBeNull();
    expect(scope.deliveredWikiIndexFingerprint).toBeUndefined();

    noteWrite(nextTurnItem);
    promote(nextTurnItem, () => true);
    expect(scope.deliveredWikiIndexFingerprint).toMatch(/^[a-f0-9]{64}$/);

    const preservedResumeCfg: any = {
      sessionId: 'worker-wiki-session',
      larkAppId: 'cli_worker_wiki',
      cliId: 'codex',
      workingDir: join(home, 'workspace'),
      prompt: 'Third turn after preserved resume',
      resume: true,
    };
    refresh(preservedResumeCfg, { id: 'codex' }, true);
    expect(preservedResumeCfg.prompt).toBe('Third turn after preserved resume');
    expect(preservedResumeCfg.prompt).not.toContain('<botmux_wiki_index');
    expect(preservedResumeCfg.wikiReadonlyRoots).toEqual([canonicalWikiDir]);
    expect(scope.deferredWikiIndex).toBeNull();

    const claudeCfg: any = {
      sessionId: 'worker-wiki-session',
      larkAppId: 'cli_worker_wiki',
      cliId: 'claude-code',
      workingDir: join(home, 'workspace'),
      prompt: 'Claude native Wiki turn',
      resume: false,
    };
    refresh(claudeCfg, { id: 'claude-code' }, false);
    expect(claudeCfg.prompt).toBe('Claude native Wiki turn');
    expect(claudeCfg.wikiSystemPrompt).toContain('<botmux_wiki_index');
    expect(claudeCfg.deferredWikiIndex).toBeUndefined();
  });

  it('computes one shared effective deny snapshot in refreshCliPluginGeneration and reuses it across pointer, Darwin digest, and buildWorkerSandboxFsPolicy', () => {
    const realHome = realpathSync(home);
    const realDataDir = join(realHome, '.botmux', 'data');
    mkdirSync(realDataDir, { recursive: true });

    const wikiWithEnvSecret = join(realHome, 'env-overlap-wiki');
    initCompiledWiki(wikiWithEnvSecret, { template: 'personal' });
    const canonicalOverlapWiki = realpathSync(wikiWithEnvSecret);
    const customClaudeDir = join(wikiWithEnvSecret, 'claude-config');
    mkdirSync(customClaudeDir, { recursive: true });
    vi.stubEnv('CLAUDE_CONFIG_DIR', customClaudeDir);

    const wikiWithMcpSecret = join(realHome, 'mcp-overlap-wiki');
    initCompiledWiki(wikiWithMcpSecret, { template: 'personal' });
    const canonicalMcpWiki = realpathSync(wikiWithMcpSecret);
    writeFileSync(join(wikiWithMcpSecret, 'secret-token.json'), '{"token":"secret"}', 'utf8');

    const wikiWithAdapterSecret = join(realHome, 'adapter-overlap-wiki');
    initCompiledWiki(wikiWithAdapterSecret, { template: 'personal' });
    const canonicalAdapterWiki = realpathSync(wikiWithAdapterSecret);
    const adapterDataDir = join(wikiWithAdapterSecret, 'adapter-data');
    const adapterSpawnHome = join(wikiWithAdapterSecret, 'adapter-spawn-home');
    const adapterProfileDir = join(wikiWithAdapterSecret, 'adapter-profile');
    const adapterCredential = join(wikiWithAdapterSecret, 'adapter-auth.json');
    mkdirSync(adapterDataDir, { recursive: true });
    mkdirSync(adapterSpawnHome, { recursive: true });
    mkdirSync(adapterProfileDir, { recursive: true });
    writeFileSync(adapterCredential, '{"fake":"probe"}\n');

    const snapshotCalls: unknown[] = [];
    const baseScope: Record<string, any> = {
      homedir: () => realHome,
      realpathSync,
      resolve,
      dirname,
      join,
      protectedMcpHomePaths,
      resolveLarkCliLinuxStoreDir,
      COMPILED_WIKI_CLI_CREDENTIAL_ENV_KEYS,
      collectCompiledWikiCliCredentialRoots,
    };
    const realSnapshot = loadWorkerFunction<
      (
        dataDir: string | undefined,
        loadedBotsConfigPath?: string,
        homeDir?: string,
        sessionCfg?: unknown,
        env?: NodeJS.ProcessEnv,
      ) => { readonly extraDenyRoots: readonly string[] }
    >('resolveWorkerEffectiveWikiDenySnapshot', baseScope);

    const countedSnapshot = (...args: Parameters<typeof realSnapshot>) => {
      const snap = realSnapshot(...args);
      snapshotCalls.push(snap);
      return snap;
    };

    const scope: Record<string, any> = {
      ...baseScope,
      lastInitConfig: { cliId: 'codex', adoptMode: false },
      sessionId: 'wiki-shared-snapshot',
      traexAutoModelRuntimeEligible: () => false,
      deliveredPluginSkillCatalogFingerprint: undefined,
      deferredPluginSkillCatalog: null,
      deferredPluginSkillCatalogDigest: undefined,
      deferredPluginSkillCatalogFingerprint: undefined,
      pendingInitialSkillCatalogFingerprint: undefined,
      pluginSkillCatalogWriteSequence: 0,
      deliveredPluginSkillCatalogWriteSequence: 0,
      pluginSkillCatalogWriteSequences: new WeakMap(),
      deferredWikiIndex: null,
      deliveredWikiIndexFingerprint: undefined,
      deferredWikiIndexFingerprint: undefined,
      pendingInitialWikiIndexFingerprint: undefined,
      wikiIndexWriteSequence: 0,
      deliveredWikiIndexWriteSequence: 0,
      pendingItemWikiIndexFingerprints: new WeakMap(),
      pendingItemWikiIndexWriteSequences: new WeakMap(),
      parkedTraexWikiIndex: new WeakMap(),
      codexRpcEngine: undefined,
      resolveWorkerEffectiveWikiDenySnapshot: countedSnapshot,
      resolvePluginGenerationBot: (cfg: any) => ({
        larkAppId: cfg.larkAppId,
        compiledWiki: cfg.compiledWiki,
      }),
      readGlobalConfig: () => ({}),
      prepareCliPluginGeneration,
      prepareSessionWikiPointer,
      withCodexAppContext,
      config: { session: { dataDir: realDataDir } },
      codexRpcEligible: () => false,
      sandboxEnabled: () => false,
      log: vi.fn(),
      send: vi.fn(),
    };

    const refresh = loadWorkerFunction<(cfg: any, adapter: any, preserve?: boolean) => void>(
      'refreshCliPluginGeneration',
      scope,
    );
    const resolveDarwinRoots = loadWorkerFunction<
      (cfg: any, dataDir: string | undefined, prepared?: boolean) => string[]
    >('resolveWorkerDarwinWikiReadonlyRoots', scope);
    const buildWorkerPolicy = loadWorkerFunction<
      (
        baseCtx: Omit<FsPolicyContext, 'wikiReadonlyRoots' | 'wikiExtraDenyRoots'>,
        cfg: { wikiReadonlyRoots?: string[]; wikiEffectiveDenyRoots?: string[] },
        keepExistingFn: (paths: readonly (string | undefined)[]) => string[],
      ) => ReturnType<typeof buildFsPolicy>
    >('buildWorkerSandboxFsPolicy', { buildFsPolicy });

    const cfg: any = {
      sessionId: 'wiki-shared-snapshot',
      larkAppId: 'cli_shared_snap',
      cliId: 'codex',
      workingDir: join(realHome, 'proj'),
      prompt: 'Check wiki',
      compiledWiki: { root: wikiWithEnvSecret },
      protectedMcpPolicy: { protectedHomePaths: ['mcp-overlap-wiki/secret-token.json'] },
      resume: false,
    };

    refresh(cfg, { id: 'codex' }, false);

    // Computed once and persisted directly onto cfg.wikiEffectiveDenyRoots.
    expect(snapshotCalls.length).toBe(1);
    expect(cfg.wikiEffectiveDenyRoots).toBeDefined();
    expect(cfg.wikiEffectiveDenyRoots).toContain(realpathSync(customClaudeDir));
    expect(cfg.wikiEffectiveDenyRoots).toContain(join(canonicalMcpWiki, 'secret-token.json'));
    // Host pointer loader denied the overlapping wiki using the shared snapshot.
    expect(cfg.wikiReadonlyRoots).toBeUndefined();
    expect(cfg.prompt).toBe('Check wiki');

    // Darwin wiki root resolver reuses cfg.wikiEffectiveDenyRoots when pluginGenerationPrepared=true
    // without recomputing the snapshot.
    expect(resolveDarwinRoots(cfg, realDataDir, true)).toEqual([]);
    expect(snapshotCalls.length).toBe(1);

    // Even if hostile/stale wikiReadonlyRoots were passed into buildWorkerSandboxFsPolicy,
    // forwarding cfg.wikiEffectiveDenyRoots -> buildFsPolicy.wikiExtraDenyRoots drops BOTH
    // the custom-env-overlapping wiki and the protected-MCP-overlapping wiki identically.
    const policy = buildWorkerPolicy(
      {
        platform: 'linux',
        homeDir: realHome,
        botmuxHome: join(realHome, '.botmux'),
        defaultBotmuxHome: join(realHome, '.botmux'),
        sessionDataDir: realDataDir,
        sessionId: 'wiki-shared-snapshot',
        workingDir: join(realHome, 'proj'),
        currentAppId: 'cli_shared_snap',
        botHome: join(realHome, '.botmux', 'bots', 'cli_shared_snap'),
        redirectedCliData: true,
        larkTransportEnabled: true,
      },
      {
        wikiReadonlyRoots: [canonicalOverlapWiki, canonicalMcpWiki],
        wikiEffectiveDenyRoots: cfg.wikiEffectiveDenyRoots,
      },
      (paths) => paths.filter((p): p is string => typeof p === 'string' && p.length > 0),
    );
    expect(accessForPath(policy.rules, join(canonicalOverlapWiki, 'index.md')).access).toBe('none');
    expect(accessForPath(policy.rules, join(canonicalMcpWiki, 'index.md')).access).toBe('none');

    // Adapter/profile credential sources all enter the same snapshot, not only inherited env.
    cfg.cliConfigDir = adapterProfileDir;
    cfg.compiledWiki = { root: wikiWithAdapterSecret };
    cfg.sandboxPaths = { deny: ['../adapter-overlap-wiki'] };
    refresh(cfg, {
      id: 'codex',
      claudeDataDir: adapterDataDir,
      spawnEnv: { CODEX_HOME: adapterSpawnHome },
      authPaths: [adapterCredential],
    }, false);
    for (const expectedRoot of [adapterDataDir, adapterSpawnHome, adapterProfileDir, adapterCredential, canonicalAdapterWiki]) {
      expect(cfg.wikiEffectiveDenyRoots).toContain(realpathSync(expectedRoot));
    }
    expect(cfg.wikiReadonlyRoots).toBeUndefined();
    const adapterPolicy = buildWorkerPolicy(
      {
        platform: 'linux',
        homeDir: realHome,
        botmuxHome: join(realHome, '.botmux'),
        defaultBotmuxHome: join(realHome, '.botmux'),
        sessionDataDir: realDataDir,
        sessionId: 'wiki-shared-snapshot',
        workingDir: join(realHome, 'proj'),
        currentAppId: 'cli_shared_snap',
        botHome: join(realHome, '.botmux', 'bots', 'cli_shared_snap'),
        redirectedCliData: true,
        larkTransportEnabled: true,
      },
      {
        wikiReadonlyRoots: [canonicalAdapterWiki],
        wikiEffectiveDenyRoots: cfg.wikiEffectiveDenyRoots,
      },
      (paths) => paths.filter((p): p is string => typeof p === 'string' && p.length > 0),
    );
    expect(accessForPath(adapterPolicy.rules, adapterCredential).access).toBe('none');
  });

  it('resolves nearest existing ancestor and workingDir-relative paths for wikiExtraDenyRoots in buildFsPolicy (P2-4)', () => {
    const realHome = realpathSync(home);
    const botmuxHome = join(realHome, '.botmux');
    const realDataDir = join(botmuxHome, 'data');
    const workDir = join(realHome, 'proj');
    const symlinkRealWiki = join(realHome, 'real-vault-wiki');
    const symlinkAlias = join(realHome, 'vault-alias');
    const relativeWiki = join(workDir, 'nested-wiki');
    const parentRelativeWiki = join(realHome, 'sibling-rel-wiki');
    const safeWiki = join(realHome, 'unrelated-safe-wiki');

    mkdirSync(realDataDir, { recursive: true });
    mkdirSync(workDir, { recursive: true });
    initCompiledWiki(symlinkRealWiki, { template: 'personal' });
    initCompiledWiki(relativeWiki, { template: 'personal' });
    initCompiledWiki(parentRelativeWiki, { template: 'personal' });
    initCompiledWiki(safeWiki, { template: 'personal' });

    const canonicalRealWiki = realpathSync(symlinkRealWiki);
    const canonicalRelativeWiki = realpathSync(relativeWiki);
    const canonicalParentRelativeWiki = realpathSync(parentRelativeWiki);
    const canonicalSafeWiki = realpathSync(safeWiki);

    // resolveRealPath returns undefined for nonexistent leaf `vault-alias/future/secret.json`,
    // and resolves the symlinked ancestor `vault-alias` -> `canonicalRealWiki`.
    const resolveRealPath = (candidate: string): string | undefined => {
      if (candidate === symlinkAlias) return canonicalRealWiki;
      if (candidate.startsWith(`${symlinkAlias}/`)) return undefined;
      return candidate;
    };

    const policy = buildFsPolicy({
      platform: 'linux',
      homeDir: realHome,
      botmuxHome,
      defaultBotmuxHome: botmuxHome,
      sessionDataDir: realDataDir,
      sessionId: 'wiki-p2-4-deny-resolution',
      workingDir: workDir,
      currentAppId: 'cli_self',
      botHome: join(botmuxHome, 'bots', 'cli_self'),
      redirectedCliData: true,
      larkTransportEnabled: true,
      resolveRealPath,
      wikiReadonlyRoots: [
        canonicalRealWiki,
        canonicalRelativeWiki,
        canonicalParentRelativeWiki,
        canonicalSafeWiki,
      ],
      wikiExtraDenyRoots: [
        // Nonexistent child under symlinked ancestor -> must resolve to canonicalRealWiki/future/secret.json
        `${symlinkAlias}/future/secret.json`,
        // Relative path under workingDir -> must resolve to workDir/nested-wiki/secrets
        'nested-wiki/secrets',
        // Parent-relative path from workingDir -> must resolve to realHome/sibling-rel-wiki/secrets
        '../sibling-rel-wiki/secrets',
      ],
    });

    // Symlinked ancestor + nonexistent leaf denied canonicalRealWiki.
    expect(accessForPath(policy.rules, join(canonicalRealWiki, 'index.md')).access).toBe('none');
    // Relative path under workingDir denied canonicalRelativeWiki as a wikiReadonlyRoot
    // (it is NOT emitted as a wiki readOnly ceiling; workingDir's ordinary rule remains).
    expect(policy.rules.some((r) => r.path === canonicalRelativeWiki && r.access === 'readOnly')).toBe(
      false,
    );
    // Parent-relative path denied canonicalParentRelativeWiki outright.
    expect(
      accessForPath(policy.rules, join(canonicalParentRelativeWiki, 'index.md')).access,
    ).toBe('none');
    // Unrelated wiki remains read-only with source='user'.
    const safeDecision = accessForPath(policy.rules, join(canonicalSafeWiki, 'index.md'));
    expect(safeDecision.access).toBe('readOnly');
    expect(safeDecision.rule?.source).toBe('user');
  });
});

describe.skipIf(process.platform !== 'darwin')(
  'Compiled Wiki macOS Seatbelt ancestor-chain rename/write enforcement (real sandbox-exec)',
  () => {
    let tempRoot: string;

    beforeEach(() => {
      tempRoot = realpathSync(mkdtempSync(join(tmpdir(), 'botmux-wiki-seatbelt-')));
    });

    afterEach(() => {
      if (tempRoot) {
        rmSync(tempRoot, { recursive: true, force: true });
      }
    });

    it('blocks wiki writes, wiki renames, and intermediate ancestor renames while preserving ordinary workingDir writes', () => {
      const fakeHome = join(tempRoot, 'home');
      const botmuxHome = join(fakeHome, '.botmux');
      const sessionDataDir = join(botmuxHome, 'data');
      const botHome = join(botmuxHome, 'bots', 'cli_seatbelt_wiki');
      const workingDir = join(tempRoot, 'workspace');
      const nestedAncestor = join(workingDir, 'nested');
      const wikiDir = join(nestedAncestor, 'wiki');

      mkdirSync(sessionDataDir, { recursive: true });
      mkdirSync(botHome, { recursive: true });
      mkdirSync(nestedAncestor, { recursive: true });
      initCompiledWiki(wikiDir, { template: 'team' });

      const canonicalHome = realpathSync(fakeHome);
      const canonicalWorkingDir = realpathSync(workingDir);
      const canonicalNested = realpathSync(nestedAncestor);
      const canonicalWikiDir = realpathSync(wikiDir);
      const indexPath = join(canonicalWikiDir, 'index.md');
      const entityPath = join(canonicalWikiDir, 'entities', 'team-charter.md');
      const originalIndex = readFileSync(indexPath, 'utf8');

      const policy = buildFsPolicy({
        platform: 'darwin',
        homeDir: canonicalHome,
        botmuxHome: realpathSync(botmuxHome),
        defaultBotmuxHome: realpathSync(botmuxHome),
        sessionDataDir: realpathSync(sessionDataDir),
        sessionId: 'wiki-darwin-real-seatbelt',
        workingDir: canonicalWorkingDir,
        currentAppId: 'cli_seatbelt_wiki',
        botHome: realpathSync(botHome),
        redirectedCliData: true,
        larkTransportEnabled: true,
        wikiReadonlyRoots: [canonicalWikiDir],
      });
      const profile = compileToSeatbelt(policy);

      const runSandboxed = (script: string, ...args: string[]) =>
        spawnSync('/usr/bin/sandbox-exec', ['-p', profile, '/bin/sh', '-c', script, '--', ...args], {
          encoding: 'utf8',
          timeout: 10_000,
        });

      // 1. Reading index.md and formal entity page under workingDir/nested/wiki SUCCEEDS.
      const readIndex = runSandboxed('/bin/cat "$1"', indexPath);
      expect(readIndex.status, readIndex.stderr).toBe(0);
      expect(readIndex.stdout).toContain('Compiled Wiki Index (team)');

      const readEntity = runSandboxed('/bin/cat "$1"', entityPath);
      expect(readEntity.status, readEntity.stderr).toBe(0);
      expect(readEntity.stdout).toContain('Team Charter');

      // 2. Writing a new file or modifying index.md inside workingDir/nested/wiki FAILS.
      const evilFile = join(canonicalWikiDir, 'evil.md');
      const createInWiki = runSandboxed('printf "hacked\\n" > "$1"', evilFile);
      expect(createInWiki.status).not.toBe(0);
      expect(existsSync(evilFile)).toBe(false);

      const modifyIndex = runSandboxed('printf "tampered\\n" >> "$1"', indexPath);
      expect(modifyIndex.status).not.toBe(0);
      expect(readFileSync(indexPath, 'utf8')).toBe(originalIndex);

      // 3. Renaming workingDir/nested/wiki itself FAILS.
      const movedWiki = join(canonicalNested, 'wiki-moved');
      const renameWiki = runSandboxed('/bin/mv "$1" "$2"', canonicalWikiDir, movedWiki);
      expect(renameWiki.status).not.toBe(0);
      expect(existsSync(canonicalWikiDir)).toBe(true);
      expect(existsSync(movedWiki)).toBe(false);

      // 4. Renaming the intermediate ancestor workingDir/nested (inside writable workingDir!) FAILS.
      const movedNested = join(canonicalWorkingDir, 'nested-moved');
      const renameAncestor = runSandboxed('/bin/mv "$1" "$2"', canonicalNested, movedNested);
      expect(renameAncestor.status).not.toBe(0);
      expect(existsSync(canonicalNested)).toBe(true);
      expect(existsSync(movedNested)).toBe(false);
      expect(existsSync(indexPath)).toBe(true);

      // 5. Creating, writing into, and renaming a sibling directory inside workingDir STILL SUCCEEDS.
      const siblingDir = join(canonicalWorkingDir, 'scratch-ok');
      const siblingRenamed = join(canonicalWorkingDir, 'scratch-ok-renamed');
      const siblingOps = runSandboxed(
        '/bin/mkdir -p "$1" && printf "hello-scratch\\n" > "$1/note.txt" && /bin/mv "$1" "$2"',
        siblingDir,
        siblingRenamed,
      );
      expect(siblingOps.status, siblingOps.stderr).toBe(0);
      expect(existsSync(siblingDir)).toBe(false);
      expect(readFileSync(join(siblingRenamed, 'note.txt'), 'utf8')).toBe('hello-scratch\n');
    });
  },
);
