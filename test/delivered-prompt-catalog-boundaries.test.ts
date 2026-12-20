import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { prepareCliPluginGeneration } from '../src/core/plugins/cli-generation.js';
import { installLocalSkill } from '../src/services/skill-registry-store.js';
import { createGrokAdapter } from '../src/adapters/cli/grok.js';
import { loadWorkerFunction } from './helpers/worker-function-harness.js';
import { loadWorkerPoolMessageHandlers } from './helpers/worker-pool-message-harness.js';
import { workerSubmitHarness } from './helpers/worker-submit-harness.js';

function write(file: string, content: string): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
}

describe('delivered prompt catalog identity boundaries', () => {
  let home: string;
  let dataDir: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'delivered-catalog-boundary-'));
    dataDir = join(home, '.botmux', 'data');
    vi.stubEnv('HOME', home);
    vi.stubEnv('SESSION_DATA_DIR', dataDir);
    vi.stubEnv('BOTMUX_TIME_SCALE', '0.01');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  it('leaves a fresh-fallback write unbound instead of suppressing the abandoned conversation next resume', async () => {
    const source = join(home, 'skill-src', 'demo');
    const skillFile = join(source, 'SKILL.md');
    write(skillFile, '---\nname: demo\ndescription: Old catalog\n---\n# Old');
    installLocalSkill(source, { link: true });
    // Kimi's real writeInput has this same receipt shape: no native id is
    // returned, so the write must remain unbound after a fresh demotion.
    const adapter = { id: 'kimi', reliableTurnTerminal: true, writeInput: vi.fn(async () => ({ submitted: true })) };
    const sessionId = 'fresh-fallback-identity';
    const bot = { larkAppId: 'app', skills: { include: ['skill:demo' as const] } };
    const original = prepareCliPluginGeneration({
      sessionId, bot, dataDir, cliId: 'kimi', adapter,
      workingDir: join(home, 'proj'), prompt: 'original', replacesPriorGeneration: false,
      global: { plugins: [] },
    });
    expect(original.skillCatalogFingerprint).toBeTruthy();

    write(skillFile, '---\nname: demo\ndescription: New catalog after fallback\n---\n# New');
    installLocalSkill(source, { link: true });

    const h = workerSubmitHarness();
    const pty = { pasteText: vi.fn(), sendSpecialKeys: vi.fn(), write: vi.fn() };
    Object.assign(h.scope, {
      sessionId,
      backend: pty,
      cliAdapter: adapter,
      inputDeliveryObservedCliSessionId: undefined,
      currentBotmuxTurnId: undefined,
      currentBotmuxDispatchAttempt: undefined,
      nativeSessionForkPending: () => false,
      traexAutoModelRuntimeEligible: () => false,
      deliveredPromptCatalog: undefined,
      deliveredPromptCatalogDirty: false,
      promptCatalogNativeIdentityEpoch: 0,
      promptCatalogWriteIdentities: new WeakMap(),
      deliveredPluginSkillCatalogFingerprint: undefined,
      deliveredWikiIndexFingerprint: undefined,
      pluginSkillCatalogWriteSequence: 0,
      deliveredPluginSkillCatalogWriteSequence: 0,
      pluginSkillCatalogWriteSequences: new WeakMap(),
      wikiIndexWriteSequence: 0,
      deliveredWikiIndexWriteSequence: 0,
      pendingItemWikiIndexFingerprints: new WeakMap(),
      pendingItemWikiIndexWriteSequences: new WeakMap(),
      preRefreshPluginPrompts: new WeakMap(),
      resolvePluginGenerationBot: () => bot,
      readGlobalConfig: () => ({ plugins: [] }),
      prepareCliPluginGeneration,
      config: { session: { dataDir } },
      codexRpcEligible: () => false,
      sandboxEnabled: () => false,
    });
    const refresh = loadWorkerFunction<(cfg: any, adapter: any, preserve?: boolean) => void>(
      'refreshCliPluginGeneration', h.scope,
    );
    h.scope.refreshCliPluginGeneration = refresh;
    const fallback = loadWorkerFunction<(cfg: any, adapter: any) => void>(
      'refreshCliPluginGenerationAfterFreshFallback', h.scope,
    );
    h.scope.publishDeliveredPromptCatalog = loadWorkerFunction('publishDeliveredPromptCatalog', h.scope);
    h.scope.noteDeliveredPromptCatalogDelivery = loadWorkerFunction('noteDeliveredPromptCatalogDelivery', h.scope);
    h.scope.bindPromptCatalogWriteIdentity = loadWorkerFunction('bindPromptCatalogWriteIdentity', h.scope);

    const cfg: any = {
      sessionId, workingDir: join(home, 'proj'), larkAppId: 'app', cliId: 'kimi',
      cliSessionId: 'native-abandoned', prompt: '[BOTMUX_CONTINUE]\ncontinue', resume: true,
      deliveredPromptCatalog: {
        cliId: 'kimi', cliSessionId: 'native-abandoned',
        skillCatalogFingerprint: original.skillCatalogFingerprint,
      },
    };
    h.scope.lastInitConfig = cfg;
    refresh(cfg, adapter, false);
    expect(cfg.prompt).toContain('New catalog after fallback');
    fallback(cfg, adapter);
    expect(cfg.resume).toBe(true);
    expect(cfg.prompt).toContain('New catalog after fallback');
    expect(cfg.cliSessionId).toBeUndefined();

    h.scope.pendingMessages.splice(0, h.scope.pendingMessages.length, {
      content: cfg.prompt,
      turnId: 'fresh-fallback-turn',
      skillCatalogFingerprint: h.scope.pendingInitialSkillCatalogFingerprint,
    });
    await h.flush();
    const reports = h.scope.send.mock.calls.map((call: any[]) => call[0])
      .filter((message: any) => message.type === 'delivered_prompt_catalog');
    expect(reports).toEqual([]);

    const worker = {};
    const ds: any = {
      worker, workerGeneration: 7,
      session: {
        sessionId, cliId: 'kimi', cliSessionId: 'native-abandoned', workerGeneration: 7,
        deliveredPromptCatalog: cfg.deliveredPromptCatalog,
      },
    };
    const updateSession = vi.fn();
    const handle = loadWorkerPoolMessageHandlers(['delivered_prompt_catalog'], {
      ds, worker, workerGeneration: 7, effectiveCliId: 'kimi', sessionStore: { updateSession },
    });
    for (const report of reports) handle(report);

    const coldResume: any = {
      sessionId, workingDir: join(home, 'proj'), larkAppId: 'app', cliId: 'kimi',
      cliSessionId: 'native-abandoned', prompt: '[BOTMUX_CONTINUE]\nresume original', resume: true,
      deliveredPromptCatalog: ds.session.deliveredPromptCatalog,
    };
    h.scope.lastInitConfig = coldResume;
    refresh(coldResume, adapter, false);
    expect(coldResume.prompt).toContain('New catalog after fallback');
  });

  it('rejects a foreign Grok history line without a session id as durable catalog proof', async () => {
    const grokHome = join(home, 'grok-home');
    const cwd = join(home, 'shared-project');
    const content = 'shared continuation\nwith catalog';
    vi.stubEnv('GROK_HOME', grokHome);
    const pty: any = {
      cliCwd: cwd,
      write: vi.fn(),
      pasteText: vi.fn(() => true),
      sendSpecialKeys: vi.fn((key: string) => {
        if (key !== 'Enter') return true;
        const file = join(grokHome, 'sessions', encodeURIComponent(cwd), 'prompt_history.jsonl');
        mkdirSync(dirname(file), { recursive: true });
        // Only a sibling wrote these bytes; the line has no native session id.
        appendFileSync(file, `${JSON.stringify({ timestamp: new Date().toISOString(), prompt: content })}\n`);
        return true;
      }),
    };
    const h = workerSubmitHarness();
    Object.assign(h.scope, {
      backend: pty,
      cliAdapter: createGrokAdapter('/bin/grok'),
      lastInitConfig: { cliId: 'grok', cliSessionId: 'native-current' },
      inputDeliveryObservedCliSessionId: 'native-current',
      nativeSessionForkPending: () => false,
      traexAutoModelRuntimeEligible: () => false,
      deliveredPromptCatalog: undefined,
      deliveredPromptCatalogDirty: false,
      promptCatalogNativeIdentityEpoch: 0,
      promptCatalogWriteIdentities: new WeakMap(),
      deliveredPluginSkillCatalogFingerprint: undefined,
      deliveredWikiIndexFingerprint: undefined,
      pluginSkillCatalogWriteSequence: 0,
      deliveredPluginSkillCatalogWriteSequence: 0,
      pluginSkillCatalogWriteSequences: new WeakMap(),
      wikiIndexWriteSequence: 0,
      deliveredWikiIndexWriteSequence: 0,
      pendingItemWikiIndexFingerprints: new WeakMap(),
      pendingItemWikiIndexWriteSequences: new WeakMap(),
    });
    h.scope.publishDeliveredPromptCatalog = loadWorkerFunction('publishDeliveredPromptCatalog', h.scope);
    h.scope.noteDeliveredPromptCatalogDelivery = loadWorkerFunction('noteDeliveredPromptCatalogDelivery', h.scope);
    h.scope.bindPromptCatalogWriteIdentity = loadWorkerFunction('bindPromptCatalogWriteIdentity', h.scope);
    h.scope.pendingMessages.splice(0, h.scope.pendingMessages.length, {
      content, turnId: 'grok-current-turn', skillCatalogFingerprint: 'skill-current',
    });
    await h.flush();
    const reports = h.scope.send.mock.calls.map((call: any[]) => call[0])
      .filter((message: any) => message.type === 'delivered_prompt_catalog');
    expect(reports).toEqual([]);
    expect(h.scope.deliveredPluginSkillCatalogFingerprint).toBeUndefined();
  });
});
