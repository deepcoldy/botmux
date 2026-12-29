import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync,
  symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import {
  agentPlanModelAliases, hasAgentPlanProviderHeader, isLoopbackGatewayUrl, matchesAgentPlanModel,
  parseAgentPlanGatewayEnv, readAgentPlanGatewayEnv,
} from '../src/services/guest-native/agent-plan.js';
import { prepareProfile } from '../src/services/guest-native/profile.js';
import { openBridge } from '../src/services/guest-native/bridge.js';
import { matchesActualModel, planGuestTurn } from '../src/services/constrained-invocation/guest-agent.js';
import { applyIsolatedGatewayEnv, isolatedModelEnv } from '../src/services/constrained-invocation/runtime.js';
import { guestCredentialLayout, guestCredentialNotice, guestProfile } from '../src/core/guest-governance/capabilities.js';
import type { GuestAgentRequest } from '../src/core/guest-governance/workflow.js';

const state = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock('../src/services/constrained-invocation/native-process.js', () => ({
  spawnOwnedModelProcess: state.spawn,
}));

const requestedModel = 'agent-plan:0:demo-v4-1-flash-1214-261214';
const normalizedModel = 'demo-v4-1-flash-261214';
const bareModel = 'demo-v4-1-flash-1214-261214';
const settingsPath = (authHome: string) => join(authHome, 'settings.json');
const newHome = (name: string) => {
  const home = join(root, name);
  mkdirSync(home, { recursive: true, mode: 0o700 });
  return home;
};
async function openTestBridge() {
  const dir = join(root, 'guard');
  mkdirSync(dir, { recursive: true });
  return openBridge(dir, () => ({ allow: false, reason: 'fixture' }));
}

function gatewaySettings(overrides: Record<string, unknown> = {}) {
  return {
    env: {
      ANTHROPIC_BASE_URL: 'http://127.0.0.1:45678/forward',
      ANTHROPIC_AUTH_TOKEN: 'synthetic-gateway-token',
      ANTHROPIC_CUSTOM_HEADERS: 'X-Model-Provider: AgentPlan\nx-gateway-upstream: https://gateway.example.test/forward',
      CLAUDE_CODE_USE_BEDROCK: '0',
      CLAUDE_CODE_USE_VERTEX: '0',
      CLAUDE_CODE_USE_FOUNDRY: '0',
      CLAUDE_CODE_USE_ANTHROPIC_AWS: '0',
      CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD: '0',
      CLAUDE_CODE_USE_MANTLE: '0',
      BOTMUX_OWNER_OPEN_ID: 'ou_synthetic_owner',
      PRIVATE_SENTINEL: 'do-not-forward',
      ...overrides,
    },
  };
}

function writeSettings(authHome: string, value: unknown = gatewaySettings(), mode = 0o600) {
  writeFileSync(settingsPath(authHome), JSON.stringify(value), { mode });
  chmodSync(settingsPath(authHome), mode);
}

let root: string;
let cwd: string;
let authHome: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'guest-agent-plan-'));
  cwd = join(root, 'work');
  authHome = join(root, 'auth');
  mkdirSync(cwd);
  mkdirSync(authHome);
  writeFileSync(join(cwd, 'data'), 'public fixture');
});
afterEach(() => {
  state.spawn.mockReset();
  rmSync(root, { recursive: true, force: true });
});

describe('Agent Plan loopback gateway detection', () => {
  it('accepts only loopback HTTP(S) origins without userinfo, query or fragment', () => {
    for (const url of ['http://127.0.0.1:45678/forward', 'https://localhost:45678/v1', 'http://localhost']) {
      expect(isLoopbackGatewayUrl(url), url).toBe(true);
    }
    for (const url of [
      'http://10.0.0.1:45678', 'https://gateway.example.test', 'http://127.0.0.1.example.test',
      'http://localhost.example.test', 'http://0.0.0.0:45678', 'http://[::1]:45678',
      'http://user:pass@127.0.0.1:45678', 'http://127.0.0.1:45678?x=1', 'http://127.0.0.1:45678#frag',
      'ftp://127.0.0.1:45678', 'not-a-url', '', 123,
    ]) {
      expect(isLoopbackGatewayUrl(url as string), String(url)).toBe(false);
    }
  });

  it('requires the Agent Plan provider header and rejects malformed or injected headers', () => {
    expect(hasAgentPlanProviderHeader('X-Model-Provider: AgentPlan')).toBe(true);
    expect(hasAgentPlanProviderHeader('x-model-provider: AgentPlan\r\nx-other: ok')).toBe(true);
    for (const raw of [
      '', 'X-Model-Provider: Other', 'X-Model-Provider: AgentPlan\nX-Model-Provider: AgentPlan',
      'X-Model-Provider AgentPlan', ': AgentPlan', 'Bad Name: value\nX-Model-Provider: AgentPlan',
      'X-Model-Provider: AgentPlan\x00', 'X-Model-Provider: AgentPlan\nmissing-colon',
    ]) {
      expect(hasAgentPlanProviderHeader(raw), raw).toBe(false);
    }
  });

  it('projects only the whitelisted routing environment and fails closed on any conflict', () => {
    const env = parseAgentPlanGatewayEnv(gatewaySettings());
    expect(env).toEqual({
      ANTHROPIC_BASE_URL: 'http://127.0.0.1:45678/forward',
      ANTHROPIC_AUTH_TOKEN: 'synthetic-gateway-token',
      ANTHROPIC_CUSTOM_HEADERS: 'X-Model-Provider: AgentPlan\nx-gateway-upstream: https://gateway.example.test/forward',
      CLAUDE_CODE_USE_BEDROCK: '0',
      CLAUDE_CODE_USE_VERTEX: '0',
      CLAUDE_CODE_USE_FOUNDRY: '0',
      CLAUDE_CODE_USE_ANTHROPIC_AWS: '0',
      CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD: '0',
      CLAUDE_CODE_USE_MANTLE: '0',
    });
    expect(env).not.toHaveProperty('BOTMUX_OWNER_OPEN_ID');
    expect(env).not.toHaveProperty('PRIVATE_SENTINEL');
    expect(parseAgentPlanGatewayEnv(gatewaySettings({ CLAUDE_CODE_USE_BEDROCK: '1' }))).toBeNull();
    expect(parseAgentPlanGatewayEnv(gatewaySettings({ CLAUDE_CODE_USE_VERTEX: 'true' }))).toBeNull();
    expect(parseAgentPlanGatewayEnv(gatewaySettings({ ANTHROPIC_BASE_URL: 'https://gateway.example.test' }))).toBeNull();
    expect(parseAgentPlanGatewayEnv(gatewaySettings({ ANTHROPIC_AUTH_TOKEN: '' }))).toBeNull();
    expect(parseAgentPlanGatewayEnv(gatewaySettings({ ANTHROPIC_AUTH_TOKEN: 'bad token' }))).toBeNull();
    expect(parseAgentPlanGatewayEnv(gatewaySettings({ ANTHROPIC_CUSTOM_HEADERS: 'X-Model-Provider: Other' }))).toBeNull();
    expect(parseAgentPlanGatewayEnv(gatewaySettings({ ANTHROPIC_CUSTOM_HEADERS: 'X-Other: value' }))).toBeNull();
    expect(parseAgentPlanGatewayEnv({ env: [] })).toBeNull();
    expect(parseAgentPlanGatewayEnv(null)).toBeNull();
  });

  it('reads only a real, user-owned, non-group-writable settings.json file', () => {
    expect(readAgentPlanGatewayEnv(authHome)).toBeNull();
    writeSettings(authHome);
    expect(readAgentPlanGatewayEnv(authHome)).toMatchObject({ ANTHROPIC_BASE_URL: 'http://127.0.0.1:45678/forward' });

    rmSync(settingsPath(authHome));
    writeFileSync(join(root, 'real.json'), JSON.stringify(gatewaySettings()));
    symlinkSync(join(root, 'real.json'), settingsPath(authHome));
    expect(readAgentPlanGatewayEnv(authHome)).toBeNull();

    rmSync(settingsPath(authHome));
    writeFileSync(settingsPath(authHome), '{not-json');
    expect(readAgentPlanGatewayEnv(authHome)).toBeNull();

    writeSettings(authHome, gatewaySettings(), 0o666);
    expect(readAgentPlanGatewayEnv(authHome)).toBeNull();

    rmSync(settingsPath(authHome));
    mkdirSync(settingsPath(authHome));
    expect(readAgentPlanGatewayEnv(authHome)).toBeNull();
  });
});

describe('controlled Agent Plan response model matching', () => {
  it('allows only exact derived aliases for agent-plan:0:<slug>', () => {
    expect(agentPlanModelAliases(requestedModel)).toEqual([requestedModel, bareModel, normalizedModel]);
    expect(matchesAgentPlanModel(requestedModel, requestedModel)).toBe(true);
    expect(matchesAgentPlanModel(requestedModel, bareModel)).toBe(true);
    expect(matchesAgentPlanModel(requestedModel, normalizedModel)).toBe(true);
    for (const actual of [
      'demo-v4-1-flash', 'demo-v4-1-flash-1214', 'demo-v4-1-flash-261215',
      'demo-v4-2-flash-261214', 'demo-v4-1-flash-261214-extra', 'agent-plan:0:other',
      'claude-sonnet-4-5', 'claude-opus-4-6', 'auto', '', 'demo-v4-1-flash-261214 ',
    ]) {
      expect(matchesAgentPlanModel(requestedModel, actual), actual).toBe(false);
    }
    expect(agentPlanModelAliases('agent-plan:1:demo-v4-1-flash-1214-261214')).toEqual([]);
    expect(agentPlanModelAliases('agent-plan:0:Bad Model')).toEqual([]);
    expect(matchesAgentPlanModel('agent-plan:0:sample-lite-260915', 'sample-lite-260915')).toBe(true);
    expect(matchesAgentPlanModel('agent-plan:0:example-6-2-base-261117', 'example-6.2-base')).toBe(false);
  });

  it('plugs into claude-code actual-model verification without widening other CLIs', async () => {
    expect(matchesActualModel('claude-code', requestedModel, normalizedModel)).toBe(true);
    expect(matchesActualModel('claude-code', requestedModel, bareModel)).toBe(true);
    expect(matchesActualModel('claude-code', requestedModel, 'claude-sonnet-4-5')).toBe(false);
    expect(matchesActualModel('codex-app', requestedModel, normalizedModel)).toBe(false);
    const turn = {
      lane: 'guest' as const, prompt: 'synthetic', call: vi.fn(async () => ({})),
      signal: new AbortController().signal,
      origin: { appId: 'cli_test', chatId: 'oc_group', chatType: 'group' as const, rootId: 'om_root',
        messageId: 'om_in', senderId: 'ou_guest', ownerId: 'ou_owner', cliId: 'claude-code',
        model: requestedModel, revision: 'test' },
    };
    const inference = (actualModel: string) => vi.fn().mockResolvedValue({
      configuredModel: requestedModel, actualModel, output: { answer: 'safe', proposals: [] },
    });
    await expect(planGuestTurn(turn, inference(normalizedModel))).resolves.toBe('safe');
    await expect(planGuestTurn(turn, inference('claude-sonnet-4-5'))).rejects.toThrow('guest_model_changed');
  });
});

describe('isolated gateway environment boundary', () => {
  it('copies only validated gateway keys and never widens caller-supplied maps', () => {
    const source = { PATH: '/usr/bin', HOME: '/host', BOTMUX_LARK_APP_SECRET: 'host-secret', PRIVATE_SENTINEL: 'x' };
    const gateway: Record<string, string> = {
      ANTHROPIC_BASE_URL: 'http://127.0.0.1:45678/forward',
      ANTHROPIC_AUTH_TOKEN: 'synthetic-gateway-token',
      ANTHROPIC_CUSTOM_HEADERS: 'X-Model-Provider: AgentPlan\nx-gateway-upstream: https://gateway.example.test',
      CLAUDE_CODE_USE_BEDROCK: '0',
      CLAUDE_CODE_USE_VERTEX: '1',
      BOTMUX_OWNER_OPEN_ID: 'ou_injected',
      PRIVATE_SENTINEL: 'injected',
    };
    const env = isolatedModelEnv('/guest-home', source, 'ou_session_owner', gateway);
    expect(env).toEqual({
      PATH: '/usr/bin',
      HOME: '/guest-home',
      BOTMUX_OWNER_OPEN_ID: 'ou_session_owner',
      __OWNER_OPEN_ID: 'ou_session_owner',
      ANTHROPIC_BASE_URL: 'http://127.0.0.1:45678/forward',
      ANTHROPIC_AUTH_TOKEN: 'synthetic-gateway-token',
      ANTHROPIC_CUSTOM_HEADERS: 'X-Model-Provider: AgentPlan\nx-gateway-upstream: https://gateway.example.test',
      CLAUDE_CODE_USE_BEDROCK: '0',
    });
    expect(env).not.toHaveProperty('BOTMUX_LARK_APP_SECRET');
    expect(env).not.toHaveProperty('PRIVATE_SENTINEL');
    expect(env.CLAUDE_CODE_USE_VERTEX).toBeUndefined();

    const nonLoopback = applyIsolatedGatewayEnv({}, {
      ANTHROPIC_BASE_URL: 'https://gateway.example.test',
      ANTHROPIC_AUTH_TOKEN: 'synthetic-gateway-token',
      ANTHROPIC_CUSTOM_HEADERS: 'X-Model-Provider: AgentPlan',
    });
    expect(nonLoopback).toEqual({
      ANTHROPIC_AUTH_TOKEN: 'synthetic-gateway-token',
      ANTHROPIC_CUSTOM_HEADERS: 'X-Model-Provider: AgentPlan',
    });
  });
});

describe('guest profile provisioning', () => {
  it('starts claude-code from a loopback gateway without copying host credentials or weakening hooks', async () => {
    writeSettings(authHome);
    writeFileSync(join(authHome, '.credentials.json'), '{"synthetic":"owner-login"}', { mode: 0o600 });
    const before = readFileSync(settingsPath(authHome));
    const bridge = await openTestBridge();
    const home = newHome('home');
    try {
      const { args, env, driver, copied, mode } = prepareProfile({
        cli: 'claude-code', model: requestedModel, effort: 'max', approved: false, cwd, home, authHome, bridge,
      });
      expect(driver).toBe('claude');
      expect(mode).toBe('json');
      expect(copied).toBe(0);
      expect(existsSync(join(home, '.claude', '.credentials.json'))).toBe(false);
      expect(env.HOME).toBe(process.env.HOME);
      expect(env.TMPDIR).toBe(join(home, 'tmp'));
      expect(env.CLAUDE_CONFIG_DIR).toBe(join(home, '.claude'));
      expect(env.ANTHROPIC_BASE_URL).toBe('http://127.0.0.1:45678/forward');
      expect(env.ANTHROPIC_AUTH_TOKEN).toBe('synthetic-gateway-token');
      expect(env.ANTHROPIC_CUSTOM_HEADERS).toContain('X-Model-Provider: AgentPlan');
      expect(env.CLAUDE_CODE_USE_BEDROCK).toBe('0');
      expect(env).not.toHaveProperty('BOTMUX_OWNER_OPEN_ID');
      expect(env).not.toHaveProperty('PRIVATE_SENTINEL');
      expect(args).toEqual(expect.arrayContaining([
        '--no-session-persistence', '--setting-sources', '', '--model', requestedModel, '--effort', 'max',
      ]));
      expect(args).not.toContain('--dangerously-skip-permissions');
      expect(args).not.toContain('--tools');
      const settings = JSON.parse(readFileSync(args[args.indexOf('--settings') + 1], 'utf8'));
      expect(settings.hooks.PreToolUse[0].hooks[0].command).toBe(bridge.command);
      expect(settings.permissions.deny).toEqual(expect.arrayContaining(['Read(~/.claude/**)', 'Read(~/.ssh/**)', 'Read(**/.env*)']));
      expect(readFileSync(settingsPath(authHome))).toEqual(before);
    } finally {
      bridge.close();
    }
  });

  it.each(['missing', 'invalid'])('refuses an Agent Plan model when the gateway is %s even with a regular Claude login', async state => {
    if (state === 'invalid') writeSettings(authHome, gatewaySettings({ ANTHROPIC_BASE_URL: 'https://gateway.example.test' }));
    writeFileSync(join(authHome, '.credentials.json'), '{"synthetic":"owner-login"}', { mode: 0o600 });
    const bridge = await openTestBridge();
    const home = newHome('home-no-gateway');
    try {
      expect(() => prepareProfile({
        cli: 'claude-code', model: requestedModel, approved: false, cwd, home, authHome, bridge,
      })).toThrow('guest_auth_missing');
      expect(existsSync(join(home, '.claude', '.credentials.json'))).toBe(false);
    } finally { bridge.close(); }
  });

  it('keeps claude-code fail-closed without a valid gateway or credential file', async () => {
    writeSettings(authHome, gatewaySettings({ ANTHROPIC_BASE_URL: 'https://gateway.example.test' }));
    const bridge = await openTestBridge();
    try {
      expect(() => prepareProfile({
        cli: 'claude-code', model: requestedModel, effort: 'max', approved: false, cwd,
        home: newHome('home-invalid'), authHome, bridge,
      })).toThrow('guest_auth_missing');
      rmSync(settingsPath(authHome));
      writeFileSync(join(authHome, '.credentials.json'), '{"synthetic":"owner-login"}', { mode: 0o600 });
      const profile = prepareProfile({
        cli: 'claude-code', model: 'claude-sonnet-4-5', approved: false, cwd,
        home: newHome('home-credential'), authHome, bridge,
      });
      expect(profile.copied).toBe(1);
      expect(existsSync(join(root, 'home-credential', '.claude', '.credentials.json'))).toBe(true);
      expect(profile.env.ANTHROPIC_BASE_URL).toBeUndefined();
    } finally {
      bridge.close();
    }
  });

  it('maps Linbo auth.json, forwards --thinking max and stays honestly prompt_and_core_only', async () => {
    expect(guestProfile('linbo')).toMatchObject({ strategy: 'prompt_and_core_only', driver: 'print' });
    expect(guestCredentialLayout('linbo')).toEqual({ dir: '.linbo', files: ['auth.json'] });
    expect(guestCredentialNotice('linbo')).toBe('loginCheck');
    writeFileSync(join(authHome, 'auth.json'), '{"synthetic":"linbo-auth"}', { mode: 0o600 });
    chmodSync(join(authHome, 'auth.json'), 0o600);
    const bridge = await openTestBridge();
    const home = newHome('linbo-home');
    try {
      const profile = prepareProfile({
        cli: 'linbo', model: 'ap/demo-v4.1-flash-1214', effort: 'max', approved: false,
        cwd, home, authHome, bridge,
      });
      expect(profile.driver).toBe('print');
      expect(profile.mode).toBe('text');
      expect(profile.copied).toBe(1);
      expect(statSync(join(home, '.linbo', 'auth.json')).mode & 0o777).toBe(0o600);
      expect(readFileSync(join(home, '.linbo', 'auth.json'), 'utf8')).toBe('{"synthetic":"linbo-auth"}');
      expect(profile.args).toEqual([
        '--bare', '--model', 'ap/demo-v4.1-flash-1214', '--thinking', 'max', '-p', '-',
      ]);
      expect(profile.env.HOME).toBe(home);
      expect(profile.env.LINBO_AGENT_CONFIG_DIR).toBe(join(home, '.linbo'));
      expect(profile.env.ANTHROPIC_BASE_URL).toBeUndefined();
      expect(profile.env).not.toHaveProperty('PRIVATE_SENTINEL');
      expect(profile.env.BOTMUX_OWNER_OPEN_ID).toBeUndefined();

      const local = prepareProfile({
        cli: 'linbo', model: 'local', effort: 'max', approved: false, cwd,
        home: newHome('linbo-local'), authHome: join(root, 'empty-auth'), bridge,
      });
      expect(local.args).toEqual(['--bare', '--model', 'local', '-p', '-']);
      expect(local.copied).toBe(0);

      const unsupportedEffort = prepareProfile({
        cli: 'linbo', model: 'ap/demo-v4.1-flash-1214', effort: 'ultra', approved: false, cwd,
        home: newHome('linbo-ultra'), authHome, bridge,
      });
      expect(unsupportedEffort.args).toEqual(['--bare', '--model', 'ap/demo-v4.1-flash-1214', '-p', '-']);

      expect(() => prepareProfile({
        cli: 'linbo', model: 'ap/demo-v4.1-flash-1214', effort: 'max', approved: false, cwd,
        home: newHome('linbo-missing'), authHome: join(root, 'missing-auth'), bridge,
      })).toThrow('guest_auth_missing');
    } finally {
      bridge.close();
    }
  });

  it('runs a simulated native claude turn with the loopback env and normalized response model', async () => {
    writeSettings(authHome);
    let seenArgs: string[] = [];
    let seenEnv: NodeJS.ProcessEnv = {};
    state.spawn.mockImplementation((_executable: string, args: string[], runtime: { env: NodeJS.ProcessEnv }) => {
      seenArgs = args;
      seenEnv = runtime.env;
      const child = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      });
      child.stdin.once('data', () => {
        expect(existsSync(join(runtime.env.CLAUDE_CONFIG_DIR!, '.credentials.json'))).toBe(false);
        const send = (frame: unknown) => child.stdout.write(JSON.stringify(frame) + '\n');
        send({ type: 'system', subtype: 'init', model: requestedModel });
        send({ type: 'assistant', message: { model: normalizedModel, content: [{ type: 'text', text: 'ok' }] } });
        send({ type: 'result', subtype: 'success', is_error: false,
          structured_output: { answer: 'gateway ok', pending: [], completed: [] } });
        child.emit('close', 0);
      });
      return child;
    });
    const request: GuestAgentRequest = {
      lane: 'guest', signal: new AbortController().signal, call: vi.fn(), beforeNative: vi.fn(),
      origin: { appId: 'cli_test', chatId: 'oc_group', chatType: 'group', rootId: 'om_root',
        messageId: 'om_in', senderId: 'ou_guest', ownerId: 'ou_owner', cliId: 'claude-code',
        model: requestedModel, revision: 'test' },
      prompt: 'synthetic gateway fixture',
    };
    const { runNativeGuest } = await import('../src/services/guest-native/agent.js');
    const evidence = vi.fn();
    await expect(runNativeGuest(request, { cwd, executable: 'synthetic-claude', authHome, evidence }, 'max'))
      .resolves.toBe('gateway ok');
    expect(seenArgs).toEqual(expect.arrayContaining(['--setting-sources', '', '--model', requestedModel, '--effort', 'max']));
    expect(seenEnv.ANTHROPIC_BASE_URL).toBe('http://127.0.0.1:45678/forward');
    expect(seenEnv.ANTHROPIC_AUTH_TOKEN).toBe('synthetic-gateway-token');
    expect(seenEnv.CLAUDE_CODE_USE_BEDROCK).toBe('0');
    expect(seenEnv).not.toHaveProperty('PRIVATE_SENTINEL');
    expect(evidence).toHaveBeenCalledWith(expect.objectContaining({ event: 'launch', driver: 'claude', authFiles: 0 }));
  });
});
