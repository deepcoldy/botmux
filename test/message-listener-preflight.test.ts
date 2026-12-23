import { chmodSync, existsSync, realpathSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from 'smol-toml';
import * as profiles from '../src/services/codex-profiles.js';
import { describe, afterEach, expect, it, vi } from 'vitest';
import { logger } from '../src/utils/logger.js';
import { CodexAppServerRequestError } from '../src/services/codex-app-threads.js';
import type { BotState } from '../src/bot-registry.js';
import { classifyListenerMessage, closeListenerPreflightPools } from '../src/services/message-listener-preflight.js';

const mocks = vi.hoisted(() => ({
  startHost: vi.fn(),
  thread: vi.fn(),
  closeHost: vi.fn(),
  cleanup: vi.fn(),
  run: vi.fn(),
}));

vi.mock('../src/services/codex-app-threads.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/services/codex-app-threads.js')>(),
  isolatedCodexTitleEnv: () => ({ env: {} }),
  TITLE_DISABLED_FEATURES: {},
  CodexAppServerProbe: class CodexAppServerProbe {
    static nextThreadId = 0;
    isClosed = false;
    constructor(_bin: string, _cwd: string, env: NodeJS.ProcessEnv) { mocks.startHost(env); }
    async initialize() {}
    async request(_method: string, params: { model?: string }) {
      return { thread: { id: String(++CodexAppServerProbe.nextThreadId), ephemeral: true }, ...mocks.thread(params) };
    }
    generateStructuredTurn(...args: unknown[]) { return mocks.run(...args); }
    async cleanupStructuredThread() { await mocks.cleanup(); }
    close() { this.isClosed = true; mocks.closeHost(); }
  },
}));

const bot = { config: { larkAppId: 'cli_intake', cliId: 'codex' } } as BotState;
const request = (messageId: string, chatId = 'oc_intake', signal?: AbortSignal) => classifyListenerMessage(bot, chatId, {
  messageId,
  messageType: 'text',
  rawContent: JSON.stringify({ text: 'The search panel fails to load' }),
  config: { enabled: true, prompt: 'Accept an actionable bug' },
}, { signal });

afterEach(() => {
  closeListenerPreflightPools();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.resetAllMocks();
});

describe('listener preflight pool', () => {
  it('shares a verdict across duplicate deliveries without sharing caller cancellation', async () => {
    let complete!: (value: string) => void;
    mocks.run.mockReturnValueOnce(new Promise(resolve => { complete = resolve; }));
    const controller = new AbortController();
    const polled = request('om_same', 'oc_intake', controller.signal);
    const live = request('om_same');
    await vi.waitFor(() => expect(mocks.run).toHaveBeenCalledOnce());
    controller.abort();
    expect((await polled).decision).toBe('unavailable');
    complete('{"decision":"allow"}');
    expect((await live).decision).toBe('allow');
    expect((await request('om_same')).decision).toBe('allow');
    expect(mocks.startHost).toHaveBeenCalledOnce();
    expect(mocks.run).toHaveBeenCalledOnce();
  });

  it('reuses the group host, isolates its threads and retries malformed output', async () => {
    mocks.run.mockResolvedValueOnce('{"decision":"allow","extra":true}');
    mocks.run.mockResolvedValue('{"decision":"deny"}');
    expect((await request('om_same')).decision).toBe('unavailable');
    expect((await request('om_same')).decision).toBe('deny');
    expect((await request('om_other')).decision).toBe('deny');
    expect(mocks.startHost).toHaveBeenCalledOnce();
    expect(new Set(mocks.run.mock.calls.map(([thread]) => thread)).size).toBe(3);
    expect((await request('om_same', 'oc_another')).decision).toBe('deny');
    expect(mocks.startHost).toHaveBeenCalledTimes(2);
  });

  it('reclaims the least recently used idle pool and processes the newcomer', async () => {
    mocks.run.mockResolvedValue('{"decision":"allow"}');
    await request('om_recent', 'oc_recent');
    await request('om_oldest', 'oc_oldest');
    await request('om_recent', 'oc_recent');

    // Feed groups until the first eviction, without pinning the process limit.
    for (let index = 0; index < 128 && !mocks.closeHost.mock.calls.length; index++) {
      expect((await request('om_candidate', `oc_new_${index}`)).decision).toBe('allow');
    }
    expect(mocks.closeHost).toHaveBeenCalledOnce();
    const count = mocks.startHost.mock.calls.length;
    expect((await request('om_recent', 'oc_recent')).decision).toBe('allow');
    expect(mocks.startHost).toHaveBeenCalledTimes(count);
    expect((await request('om_oldest', 'oc_oldest')).decision).toBe('allow');
    expect(mocks.startHost).toHaveBeenCalledTimes(count + 1);
  });

  it('reports saturation without evicting an active host and allows a later retry', async () => {
    let release!: (value: string) => void;
    mocks.run.mockReturnValue(new Promise(resolve => { release = resolve; }));
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    const chats = Array.from({ length: 64 }, (_, index) => `oc_busy_${index}`);
    const requests = chats.map(chatId => request('om_request', chatId));
    try {
      await vi.waitFor(() => expect(warn).toHaveBeenCalledWith(expect.stringContaining('reason=pool_capacity')));
      expect(mocks.closeHost).not.toHaveBeenCalled();
      release('{"decision":"allow"}');
      const decisions = await Promise.all(requests);
      const rejected = decisions.findIndex(verdict => verdict.decision === 'unavailable');
      expect(rejected).toBeGreaterThanOrEqual(0);
      expect(decisions.some(verdict => verdict.decision === 'allow')).toBe(true);
      expect((await request('om_request', chats[rejected])).decision).toBe('allow');
    } finally {
      release('{"decision":"allow"}');
      await Promise.all(requests);
      warn.mockRestore();
    }
  });

  it('reports the RPC code without logging provider details', async () => {
    const details = 'private provider response with /tmp/private-path';
    mocks.run.mockRejectedValue(new CodexAppServerRequestError('turn/start', -32001, details, { details }));
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      expect((await request('om_rpc_error')).decision).toBe('unavailable');
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('rpcCode=-32001'));
      expect(JSON.stringify(warn.mock.calls)).not.toContain(details);
    } finally {
      warn.mockRestore();
    }
  });
});

describe('named profile screening', () => {
  let home: string;
  const profile = (token = 'example-key') => `
model = "profile-model"
model_reasoning_effort = "medium"
model_provider = "relay"
model_catalog_json = "catalog.json"
[model_providers.relay]
name = "relay"
base_url = "https://relay.example.com/v1"
wire_api = "responses"
experimental_bearer_token = "${token}"
[model_providers.unused]
name = "do-not-copy"
[mcp_servers.unused]
command = "do-not-run"
[features]
apps = true
`;
  function fixture() {
    home = mkdtempSync(join(tmpdir(), 'screening-profile-'));
    vi.stubEnv('CODEX_HOME', home);
    vi.stubEnv('BOTMUX_SANDBOX', '0');
    const file = join(home, 'selected.config.toml');
    writeFileSync(file, profile());
    writeFileSync(join(home, 'config.toml'), 'model_provider = "other"');
    writeFileSync(join(home, 'auth.json'), 'host-login');
    writeFileSync(join(home, 'catalog.json'), '{"models":[]}');
    const capability = vi.spyOn(profiles, 'probeCodexProfileCapability').mockResolvedValue({
      home, capability: { version: '0.150.0', format: 'files' },
    });
    mocks.thread.mockImplementation(({ model }) => ({ model, modelProvider: 'relay' }));
    mocks.run.mockResolvedValue('{"decision":"allow"}');
    const state = { config: { ...bot.config, codexProfile: 'selected' } } as BotState;
    const screen = (preview = false) => classifyListenerMessage(state, 'oc_intake', {
      messageId: 'om_intake', messageType: 'text', rawContent: '{"text":"example"}',
      config: { enabled: true, prompt: 'Accept bug reports' },
    }, { preview });
    return { screen, file, state, capability };
  }

  afterEach(() => { if (home) rmSync(home, { recursive: true, force: true }); });

  it('isolates only the selected provider and catalog for preview and live traffic', async () => {
    const { screen, state } = fixture();
    expect((await screen(true)).decision).toBe('allow');
    expect((await screen()).decision).toBe('allow');
    expect(mocks.run).toHaveBeenCalledTimes(2);
    expect(mocks.startHost).toHaveBeenCalledOnce();
    const target = mocks.startHost.mock.calls[0][0].CODEX_HOME;
    expect(target).not.toBe(home);
    expect(existsSync(join(target, 'auth.json'))).toBe(false);
    const file = join(target, 'config.toml');
    const isolated = parse(readFileSync(file, 'utf8'));
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(isolated).toEqual({
      model_provider: 'relay', model_providers: { relay: (parse(profile()).model_providers as Record<string, unknown>).relay },
      model_catalog_json: join(target, 'models.json'),
    });
    expect(readFileSync(join(target, 'models.json'), 'utf8')).toBe('{"models":[]}');
    expect(mocks.thread.mock.calls[0][0]).toMatchObject({ model: 'profile-model', ephemeral: true,
      sandbox: 'read-only', config: { features: { view_image: false }, project_doc_max_bytes: 0 } });
    expect(mocks.run.mock.calls[0].slice(3)).toEqual(['medium', true]);
    state.config.model = 'bot-model';
    state.config.reasoningEffort = 'high';
    expect((await screen()).decision).toBe('allow');
    expect(mocks.thread.mock.calls.at(-1)![0].model).toBe('bot-model');
    expect(mocks.run.mock.calls.at(-1)![3]).toBe('high');
    expect(existsSync(target)).toBe(false);
    state.config.groupDefaultModels = { oc_intake: { codex: { model: 'group-model', reasoningEffort: 'low' } } };
    expect((await screen()).decision).toBe('allow');
    expect(mocks.thread.mock.calls.at(-1)![0].model).toBe('group-model');
    expect(mocks.run.mock.calls.at(-1)![3]).toBe('low');
  });

  it('invalidates cached decisions and hosts when credentials or the catalog change or disappear', async () => {
    const { screen, file } = fixture();
    expect((await screen()).decision).toBe('allow');
    writeFileSync(file, profile('rotated'));
    mocks.run.mockResolvedValue('{"decision":"deny"}');
    expect((await screen()).decision).toBe('deny');
    writeFileSync(join(home, 'catalog.json'), '{"models":[{"slug":"new"}]}');
    expect((await screen()).decision).toBe('deny');
    expect(mocks.startHost).toHaveBeenCalledTimes(3);
    rmSync(file);
    expect((await screen()).decision).toBe('unavailable');
    expect(mocks.closeHost).toHaveBeenCalledTimes(3);
    expect(mocks.run).toHaveBeenCalledTimes(3);
  });

  it('does not use the host account on malformed or unsupported profiles, or log their contents', async () => {
    const { screen, file } = fixture();
    const warn = vi.spyOn(logger, 'warn').mockImplementation(() => {});
    for (const bad of ['token="SECRET', 'model="other"', profile(''), profile().replace('catalog.json', '../auth.json'),
      profile().replace('experimental_bearer_token', 'env_key'), profile() + '\n[model_providers.relay.auth]\ncommand = "unsafe"']) {
      writeFileSync(file, bad);
      expect((await screen()).decision).toBe('unavailable');
    }
    expect(mocks.startHost).not.toHaveBeenCalled();
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/SECRET|example-key|host-login|screening-profile-/);
  });

  it.each([
    ['non-loopback HTTP', profile().replace('https://relay.example.com', 'http://relay.example.com')],
    ['reserved OpenAI provider', profile().replace('model_provider = "relay"', 'model_provider = "openai"')
      .replace('[model_providers.relay]', '[model_providers.openai]')],
    ['non-Responses API', profile().replace('wire_api = "responses"', 'wire_api = "chat"')],
  ])('rejects %s before starting the App Server', async (_reason, invalidProfile) => {
    const { screen, file } = fixture();
    writeFileSync(file, invalidProfile);
    expect((await screen()).decision).toBe('unavailable');
    expect(mocks.startHost).not.toHaveBeenCalled();
  });

  it('rejects legacy CLI profiles and checks the actual route before sending input', async () => {
    const { screen, capability } = fixture();
    capability.mockResolvedValueOnce({ home, capability: { version: '0.133.0', format: 'legacy' } });
    expect((await screen()).decision).toBe('unavailable');
    expect(mocks.startHost).not.toHaveBeenCalled();
    mocks.thread.mockReturnValueOnce({ modelProvider: 'openai', model: 'profile-model' });
    expect((await screen()).decision).toBe('unavailable');
    mocks.thread.mockReturnValueOnce({ modelProvider: 'relay', model: 'wrong' });
    expect((await screen()).decision).toBe('unavailable');
    expect(mocks.run).not.toHaveBeenCalled();
  });

  it('applies the fixed instance credential boundary before checking env_key or spawning Codex', async () => {
    const { screen, file, state, capability } = fixture();
    vi.stubEnv('OPENAI_API_KEY', 'host-only');
    vi.stubEnv('CODEX_API_KEY', 'host-only');
    vi.stubEnv('OPENAI_BASE_URL', 'https://host.example.com');
    state.config.backendType = 'tmux';
    state.config.codexInstancePool = {
      enabled: false, scope: 'ordinary-feishu', strategy: 'random', defaultInstanceId: 'fixed',
      instances: [{ id: 'fixed', codexHome: realpathSync(home) }],
    };
    writeFileSync(join(home, 'config.toml'), 'cli_auth_credentials_store = "file"');
    writeFileSync(join(home, 'auth.json'), '{"OPENAI_API_KEY":"instance-key"}');
    for (const f of ['config.toml', 'auth.json']) chmodSync(join(home, f), 0o600);
    writeFileSync(file, profile('OPENAI_API_KEY').replace('experimental_bearer_token', 'env_key'));
    expect((await screen()).decision).toBe('unavailable');
    expect(mocks.startHost).not.toHaveBeenCalled();
    writeFileSync(file, profile());
    expect((await screen()).decision).toBe('allow');
    for (const env of [capability.mock.calls[0][0].probeBaseEnv!, mocks.startHost.mock.calls[0][0]]) {
      for (const key of ['OPENAI_API_KEY', 'CODEX_API_KEY', 'OPENAI_BASE_URL']) expect(env[key]).toBeUndefined();
    }
  });

  it.each([
    ['auth.json', 'catalog.json'],
    ['catalog.json', 'auth.json'],
  ])('rejects %s pointing to %s before copying the catalog', async (link, target) => {
    const { screen } = fixture();
    writeFileSync(join(home, target), '{"models":[],"tokens":{"access_token":"host-only"}}');
    rmSync(join(home, link));
    symlinkSync(target, join(home, link));
    expect((await screen()).decision).toBe('unavailable');
    expect(mocks.startHost).not.toHaveBeenCalled();
  });

  it('requires a login symlink to resolve to a file distinct from the catalog', async () => {
    const { screen } = fixture();
    rmSync(join(home, 'auth.json'));
    symlinkSync('login.json', join(home, 'auth.json'));
    expect((await screen()).decision).toBe('unavailable');
    expect(mocks.startHost).not.toHaveBeenCalled();
    writeFileSync(join(home, 'login.json'), 'host-only');
    expect((await screen()).decision).toBe('allow');
  });

  it('rejects a login symlink loop but permits an absent login file', async () => {
    const { screen } = fixture();
    const login = join(home, 'auth.json');
    rmSync(login);
    symlinkSync('auth.json', login);
    expect((await screen()).decision).toBe('unavailable');
    expect(mocks.startHost).not.toHaveBeenCalled();
    rmSync(login);
    expect((await screen()).decision).toBe('allow');
  });

  it('rejects a login file with a case alias as the catalog', async () => {
    const { file, screen } = fixture();
    writeFileSync(join(home, 'AUTH.json'), '{"models":[],"tokens":{"access_token":"host-only"}}');
    writeFileSync(file, profile().replace('catalog.json', 'AUTH.json'));
    expect((await screen()).decision).toBe('unavailable');
    expect(mocks.startHost).not.toHaveBeenCalled();
  });

  it.each(['model', 'environment'])('rechecks %s changes before passing message content to the server', async change => {
    const { screen, state } = fixture();
    mocks.thread.mockImplementationOnce(({ model }) => {
      if (change === 'model') state.config.groupDefaultModels = { oc_intake: { codex: 'new-model' } };
      else state.config.env = { HTTPS_PROXY: 'https://proxy.example.com' };
      return { model, modelProvider: 'relay' };
    });
    expect((await screen()).decision).toBe('unavailable');
    expect(mocks.run).not.toHaveBeenCalled();
  });

  it.each(['turn', 'cleanup'])('discards the default route result when a profile is selected during %s', async stage => {
    const { screen, state } = fixture();
    delete state.config.codexProfile;
    const select = () => { state.config.codexProfile = 'selected'; };
    if (stage === 'turn') {
      mocks.run.mockImplementationOnce(() => { select(); return '{"decision":"allow"}'; });
    } else {
      mocks.run.mockResolvedValueOnce('{"decision":"deny"}');
      mocks.cleanup.mockImplementationOnce(select);
    }
    expect((await screen()).decision).toBe('unavailable');
    delete state.config.codexProfile;
    expect((await screen()).decision).toBe('allow');
    expect(mocks.run).toHaveBeenCalledTimes(2);
  });

  it.each(['allow', 'deny'])('never caches a stale %s after profile removal during cleanup', async verdict => {
    const { screen, file } = fixture();
    mocks.run.mockResolvedValueOnce(JSON.stringify({ decision: verdict }));
    mocks.cleanup.mockImplementationOnce(() => rmSync(file));
    expect((await screen()).decision).toBe('unavailable');
    writeFileSync(file, profile());
    expect((await screen()).decision).toBe('allow');
    expect(mocks.run).toHaveBeenCalledTimes(2);
  });

  it('discards an in-flight decision when the profile changes', async () => {
    const { screen, file } = fixture();
    mocks.run.mockImplementationOnce(async () => {
      writeFileSync(file, profile('changed'));
      return '{"decision":"allow"}';
    });
    expect((await screen()).decision).toBe('unavailable');
    expect((await screen()).decision).toBe('allow');
    expect(mocks.run).toHaveBeenCalledTimes(2);
  });
});
