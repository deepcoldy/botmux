import { describe, it, expect } from 'vitest';
import { buildBotWorkerEnv, buildSessionChildEnv, botInjectedEnv, inheritBotEnv, normalizeEnvPolicy } from '../src/core/env-policy.js';
import { applySessionOwnerEnv } from '../src/utils/child-env.js';
import { buildBotmuxEnvAssignments } from '../src/adapters/backend/tmux-backend.js';
import { wecomManagedCoreEnvironment } from '../src/im/wecom/config/managed-core-env.js';
import { envPolicyId, envPolicyRequiresColdStart, readEnvPolicyStamp, writeEnvPolicyStamp } from '../src/services/env-policy-stamp.js';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ProtectedMcpWorkerPolicy } from '../src/core/protected-mcp-capabilities.js';

const strict = { mode: 'strict' as const, inherit: ['HTTPS_PROXY', 'NODE_EXTRA_CA_CERTS', 'TOOLCHAIN_ROOT'] };
const host = { HOME: '/test/home', PATH: '/usr/bin', LANG: 'C.UTF-8',
  UNLISTED_CLOUD_CREDENTIAL: 'host-sentinel', BOTMUX_UNKNOWN_CREDENTIAL: 'host-sentinel',
  OPENAI_API_KEY: 'sibling-sentinel', HTTPS_PROXY: 'proxy-sentinel', NODE_EXTRA_CA_CERTS: 'ca-sentinel',
  TOOLCHAIN_ROOT: 'tool-sentinel', GITHUB_TOKEN: 'daemon-sentinel', LARK_APP_SECRET: 'im-sentinel',
  BASH_ENV: '/test/poison', BOTMUX_DASHBOARD_FEISHU_H5_FUTURE: 'h5-sentinel',
};
const protectedPolicy: ProtectedMcpWorkerPolicy = {
  capabilities: [],
  protectedHomePaths: ['.fixture-credential'],
  redactEnv: ['FIXTURE_SECRET', 'FIXTURE_TOKEN'],
};

describe('per-bot environment policy', () => {
  it('removes protected MCP credentials from worker, child, and configured injection environments', () => {
    const worker = buildBotWorkerEnv({
      FIXTURE_SECRET: 'host-secret',
      FIXTURE_TOKEN: 'host-token',
      BOTMUX_PROTECTED_SECRET_FD: '3',
      KEEP: 'visible',
    }, undefined, protectedPolicy);
    const child = buildSessionChildEnv({ ...worker, FIXTURE_SECRET: 'rcfile-secret' }, undefined, undefined, protectedPolicy);
    const injected = botInjectedEnv({ FIXTURE_TOKEN: 'configured-token', KEEP_INJECTED: 'yes' }, undefined, protectedPolicy);
    for (const key of ['FIXTURE_SECRET', 'FIXTURE_TOKEN', 'BOTMUX_PROTECTED_SECRET_FD']) {
      expect(worker[key], `worker ${key}`).toBeUndefined();
      expect(child[key], `child ${key}`).toBeUndefined();
      expect(injected[key], `injected ${key}`).toBeUndefined();
    }
    expect(worker.KEEP).toBe('visible');
    expect(injected.KEEP_INJECTED).toBe('yes');
  });
  it('defaults to historical inheritance plus mandatory redaction', () => {
    const env = buildSessionChildEnv(host);
    expect(env.UNLISTED_CLOUD_CREDENTIAL === host.UNLISTED_CLOUD_CREDENTIAL).toBe(true);
    expect(env.OPENAI_API_KEY === host.OPENAI_API_KEY).toBe(true);
    expect('GITHUB_TOKEN' in env).toBe(false);
    expect('LARK_APP_SECRET' in env).toBe(false);
    expect('BOTMUX_DASHBOARD_FEISHU_H5_FUTURE' in env).toBe(false);
    expect(buildSessionChildEnv(host, { mode: 'inherit' })).toEqual(env);
  });
  it('strips the retired TMates profile at inherited and configured normalization boundaries', () => {
    const profile = { TMATES_BOT_PROFILE: '/retired/private-profile.json' };
    for (const policy of [undefined, { mode: 'inherit' as const }, { mode: 'strict' as const }]) {
      const inherited = inheritBotEnv({ ...host, ...profile, KEEP: 'host' }, policy);
      const child = buildSessionChildEnv({ ...host, ...profile }, policy);
      const injected = botInjectedEnv({ ...profile, KEEP: 'configured' }, policy);
      expect(inherited.TMATES_BOT_PROFILE).toBeUndefined();
      expect(child.TMATES_BOT_PROFILE).toBeUndefined();
      expect(injected).toEqual({ KEEP: 'configured' });
    }
    // Even the worker-control boundary cannot carry the locator into a new worker.
    expect(buildBotWorkerEnv({ ...host, ...profile }, { mode: 'inherit' }).TMATES_BOT_PROFILE).toBeUndefined();
  });
  it('excludes unknown credentials at worker and CLI boundaries, grants exact names only', () => {
    const worker = buildBotWorkerEnv(host, strict);
    const env = buildSessionChildEnv(worker, strict);
    for (const key of ['UNLISTED_CLOUD_CREDENTIAL', 'BOTMUX_UNKNOWN_CREDENTIAL', 'OPENAI_API_KEY', 'BASH_ENV', 'GITHUB_TOKEN', 'LARK_APP_SECRET']) expect(key in env, key).toBe(false);
    expect('UNLISTED_CLOUD_CREDENTIAL' in worker).toBe(false);
    expect('BOTMUX_UNKNOWN_CREDENTIAL' in worker).toBe(false);
    for (const key of ['HOME', 'PATH', 'LANG', 'HTTPS_PROXY', 'NODE_EXTRA_CA_CERTS', 'TOOLCHAIN_ROOT']) expect(env[key] === host[key as keyof typeof host], key).toBe(true);
    expect(host.UNLISTED_CLOUD_CREDENTIAL === 'host-sentinel').toBe(true);
  });
  it('config injections win without cross-bot auth or host-controlled identity overrides', () => {
    const base = buildSessionChildEnv(host, strict);
    const a = { ...base, ...botInjectedEnv({ OPENAI_API_KEY: 'a-sentinel', BOTMUX_OWNER_OPEN_ID: 'ou_other', __OWNER_OPEN_ID: 'ou_other', CODEX_HOME: '/wrong', GITHUB_TOKEN: 'blocked' }, strict) };
    const b = { ...base, ...botInjectedEnv({ ANTHROPIC_AUTH_TOKEN: 'b-sentinel' }, strict) };
    applySessionOwnerEnv(a, 'ou_owner');
    applySessionOwnerEnv(b, undefined);
    expect(a.OPENAI_API_KEY === 'a-sentinel').toBe(true);
    expect('OPENAI_API_KEY' in b).toBe(false);
    expect('ANTHROPIC_AUTH_TOKEN' in a).toBe(false);
    expect(b.ANTHROPIC_AUTH_TOKEN === 'b-sentinel').toBe(true);
    expect(a.BOTMUX_OWNER_OPEN_ID === 'ou_owner').toBe(true);
    for (const key of ['BOTMUX_OWNER_OPEN_ID', '__OWNER_OPEN_ID', 'GITHUB_TOKEN', 'CODEX_HOME']) expect(key in b, key).toBe(false);
    expect('CODEX_HOME' in a).toBe(false);
    expect('GITHUB_TOKEN' in a).toBe(false);
  });
  it('preserves host worker controls and the workflow kill switch without widening CLI inheritance', () => {
    const base = { BOTMUX_WORKFLOW_ENABLED: 'false', BOTMUX_REQUIRE_MENTION_DECISION: 'true',
      WEB_HOST: '127.0.0.1', STUCK_DETECTOR_TIMEOUT_MS: '45000', UNKNOWN_CREDENTIAL: 'secret-sentinel' };
    const worker = buildBotWorkerEnv(base, { mode: 'strict' });
    for (const key of Object.keys(base).filter(key => key !== 'UNKNOWN_CREDENTIAL')) expect(worker[key]).toBe(base[key as keyof typeof base]);
    const child = buildSessionChildEnv(worker, { mode: 'strict' });
    for (const key of Object.keys(base)) expect(key in child, key).toBe(false);
  });
  it('retains brand OpenAPI base overrides in the strict worker control env but not the CLI child', () => {
    // R2 #4：strict worker 的保留清单漏了两个品牌基址变量，只配品牌 env 时
    // worker 截图上传等路径回退官方域。它们是 worker 控制面配置，不进入
    // CLI 子进程业务环境（不在 BOTMUX_INJECTED_ENV_KEYS）。
    const base = {
      ...host,
      BOTMUX_FEISHU_OPEN_API_BASE_URL: 'https://worker-a.example.com',
      BOTMUX_LARK_OPEN_API_BASE_URL: 'https://worker-lark.example.com',
    };
    const worker = buildBotWorkerEnv(base, { mode: 'strict' });
    expect(worker.BOTMUX_FEISHU_OPEN_API_BASE_URL).toBe('https://worker-a.example.com');
    expect(worker.BOTMUX_LARK_OPEN_API_BASE_URL).toBe('https://worker-lark.example.com');
    const child = buildSessionChildEnv(worker, { mode: 'strict' });
    expect(child.BOTMUX_FEISHU_OPEN_API_BASE_URL).toBeUndefined();
    expect(child.BOTMUX_LARK_OPEN_API_BASE_URL).toBeUndefined();
  });
  it('keeps hc discovery/offline knobs in the strict worker control env but not the CLI child', () => {
    // R-review P1: BOTMUX_HC_BIN/OFFLINE are consumed by the worker's
    // ensureHc/prepareHc; the strict worker allowlist previously dropped them, so
    // a pinned binary / offline contract was ignored. They must not reach the
    // CLI child (the pane never resolves hc itself).
    const base = {
      ...host,
      BOTMUX_HC_BIN: '/opt/herdr-core',
      BOTMUX_HC_OFFLINE: '1',
    };
    const worker = buildBotWorkerEnv(base, { mode: 'strict' });
    expect(worker.BOTMUX_HC_BIN).toBe('/opt/herdr-core');
    expect(worker.BOTMUX_HC_OFFLINE).toBe('1');
    const child = buildSessionChildEnv(worker, { mode: 'strict' });
    expect(child.BOTMUX_HC_BIN).toBeUndefined();
    expect(child.BOTMUX_HC_OFFLINE).toBeUndefined();
  });
  it('keeps the whole core-only configuration in a strict worker, so it re-synthesizes its daemon bot', () => {
    // The worker reloads bot configs itself; under BOTMUX_CORE_ONLY=1 that is
    // the synthetic bot built from these keys, which must match the daemon's.
    const coreEnv: NodeJS.ProcessEnv = {
      ...wecomManagedCoreEnvironment({
        managedCore: { botId: 'local_wecom_fixture', cli: 'codex', backend: 'pty', workingDirectory: '/test/work', port: 19997, stateDir: '/test/core', model: 'fixture-model' },
      }, { HOME: '/test/home', PATH: '/usr/bin' }),
      BOTMUX_CORE_CODEX_AUTH_SYNC: 'isolated',
    };
    const worker = buildBotWorkerEnv(coreEnv, { mode: 'strict' });
    const coreKeys = Object.keys(coreEnv).filter(key => /^BOTMUX_(CORE_|API_)/.test(key));
    expect(coreKeys).toContain('BOTMUX_CORE_CODEX_AUTH_SYNC');
    for (const key of coreKeys) expect(worker[key], key).toBe(coreEnv[key]);
  });
  it('keeps the fenced-run marker through strict worker, CLI and backend boundaries', () => {
    const worker = buildBotWorkerEnv({ ...host, BOTMUX_FENCED_RUN: '1' }, strict);
    const child = buildSessionChildEnv(worker, strict);
    const pane = inheritBotEnv(child, { mode: 'strict' });
    for (const [name, env] of Object.entries({ worker, child, pane })) expect(env.BOTMUX_FENCED_RUN, name).toBe('1');
    expect('BOTMUX_FENCED_RUN' in buildSessionChildEnv(buildBotWorkerEnv(host, strict), strict)).toBe(false);
  });
  it('keeps application-scoped mention suppression through strict worker and CLI boundaries', () => {
    const policy = { BOTMUX_LARK_MENTION_POLICY: 'none', BOTMUX_LARK_MENTION_APP_ID: 'cli_test' };
    const worker = buildBotWorkerEnv({ ...host, ...policy }, strict);
    const child = buildSessionChildEnv(worker, strict);
    const pane = inheritBotEnv(child, { mode: 'strict' });
    for (const env of [worker, child, pane]) expect(env).toMatchObject(policy);
    const ordinary = buildSessionChildEnv(buildBotWorkerEnv(host, strict), strict);
    expect(ordinary.BOTMUX_LARK_MENTION_POLICY).toBeUndefined();
    expect(ordinary.BOTMUX_LARK_MENTION_APP_ID).toBeUndefined();
  });
  it('forwards application-scoped mention suppression keys into tmux/zellij pane assignments', () => {
    const assignments = buildBotmuxEnvAssignments({
      BOTMUX: '1',
      BOTMUX_LARK_MENTION_POLICY: 'none',
      BOTMUX_LARK_MENTION_APP_ID: 'cli_test_app',
    });
    expect(assignments).toContain('BOTMUX_LARK_MENTION_POLICY=none');
    expect(assignments).toContain('BOTMUX_LARK_MENTION_APP_ID=cli_test_app');
    const absent = buildBotmuxEnvAssignments({ BOTMUX: '1' });
    expect(absent.some(a => a.startsWith('BOTMUX_LARK_MENTION_POLICY='))).toBe(false);
    expect(absent.some(a => a.startsWith('BOTMUX_LARK_MENTION_APP_ID='))).toBe(false);
  });
  it.each([
    { mode: 'strict' as const, socketRoot: '/test/private-tmux' },
    { mode: 'strict' as const, socketRoot: undefined },
    { mode: 'inherit' as const, socketRoot: '/test/private-tmux' },
    { mode: 'inherit' as const, socketRoot: undefined },
  ])('keeps the host tmux socket root on $mode workers without adding a CLI grant ($socketRoot)', ({ mode, socketRoot }) => {
    const base = { ...host, ...(socketRoot !== undefined ? { TMUX_TMPDIR: socketRoot } : {}) };
    const before = { ...base };
    const worker = buildBotWorkerEnv(base, { mode });
    expect(worker.TMUX_TMPDIR).toBe(socketRoot);
    const child = buildSessionChildEnv(worker, { mode });
    expect(child.TMUX_TMPDIR).toBe(mode === 'strict' ? undefined : socketRoot);
    if (socketRoot === undefined) expect(Object.hasOwn(worker, 'TMUX_TMPDIR')).toBe(false);
    expect(base).toEqual(before);
  });
  it('pins a relative tmux socket root only at the strict daemon/worker boundary', () => {
    const controlCwd = mkdtempSync(join(tmpdir(), 'worker-root-'));
    const relativeRoot = join(controlCwd, 'rel');
    mkdirSync(relativeRoot);
    const absoluteRoot = realpathSync(relativeRoot);
    const base = { ...host, TMUX_TMPDIR: 'rel' };
    const before = { ...base };
    const redaction: ProtectedMcpWorkerPolicy = {
      capabilities: [], protectedHomePaths: [], redactEnv: ['TMUX_TMPDIR'],
    };
    try {
      const worker = buildBotWorkerEnv(base, strict, undefined, controlCwd);
      expect(worker.TMUX_TMPDIR).toBe(absoluteRoot);
      expect(buildSessionChildEnv(worker, strict).TMUX_TMPDIR).toBeUndefined();
      // A missing relative path resolves to the same /tmp fallback as tmux.
      expect(buildBotWorkerEnv({ TMUX_TMPDIR: 'missing' }, strict, undefined, controlCwd).TMUX_TMPDIR).toBe('/tmp');
      // Path normalization must not resurrect a protected value.
      expect(buildBotWorkerEnv(base, strict, redaction, controlCwd).TMUX_TMPDIR).toBeUndefined();
      // Historical inheritance is unchanged for the worker and the CLI.
      const inherited = buildBotWorkerEnv(base, { mode: 'inherit' }, undefined, controlCwd);
      expect(inherited.TMUX_TMPDIR).toBe('rel');
      expect(buildSessionChildEnv(inherited, { mode: 'inherit' }).TMUX_TMPDIR).toBe('rel');
      expect(buildBotWorkerEnv({ TMUX_TMPDIR: 'missing' }, { mode: 'inherit' }, undefined, controlCwd).TMUX_TMPDIR).toBe('missing');
      expect(base).toEqual(before);
    } finally {
      rmSync(controlCwd, { recursive: true, force: true });
    }
  });
  it('preserves per-session homes and workflows after trusted injection', () => {
    const env = buildSessionChildEnv({ ...host, CODEX_HOME: '/test/bot/codex', BOTMUX_WORKFLOW: '1', BOTMUX_GOAL_PATH: '/test/goal', SESSION_DATA_DIR: '/test/data' }, strict);
    expect(env.CODEX_HOME === '/test/bot/codex').toBe(true);
    expect(env.BOTMUX_GOAL_PATH === '/test/goal').toBe(true);
    expect(env.BOTMUX_WORKFLOW === '1').toBe(true);
  });
  it('carries the durable primary classification and owning daemon port through strict mode', () => {
    const worker = buildBotWorkerEnv({
      BOTMUX_COORDINATION_MODE: 'primary',
      BOTMUX_DAEMON_IPC_PORT: '7951',
      BOTMUX_REMOTE_RUNNER_STATE_ROOT: '/srv/botmux/remote-runner',
    }, strict);
    const child = buildSessionChildEnv(worker, strict);
    expect(worker.BOTMUX_COORDINATION_MODE).toBe('primary');
    expect(child.BOTMUX_COORDINATION_MODE).toBe('primary');
    expect(child.BOTMUX_DAEMON_IPC_PORT).toBe('7951');
    expect(child.BOTMUX_REMOTE_RUNNER_STATE_ROOT).toBe('/srv/botmux/remote-runner');
  });
  it.each([null, [], 'strict', { mode: 'strcit' }, { mode: 'strict', inherit: ['*'] }, { mode: 'strict', inherit: ['KEY=value-sentinel'] }, { mode: 'strict', inherit: ['BOTMUX_OWNER_OPEN_ID'] }, { mode: 'strict', inherit: ['CODEX_HOME'] }, { mode: 'strict', inherit: ['GH_TOKEN'] }, { mode: 'strict', extra: 'secret-sentinel' }, { mode: 'inherit', inherit: ['AUTH'] }].map(raw => ({ raw })))('rejects invalid policies without echoing user input (%#)', ({ raw }) => {
    let error = '';
    try { normalizeEnvPolicy(raw); } catch (e) { error = String(e); }
    expect(Boolean(error)).toBe(true);
    expect(error.includes('sentinel')).toBe(false);
  });
  it('normalizes a secret-free name list without mutating config', () => {
    expect(normalizeEnvPolicy({ mode: 'strict', inherit: ['HTTPS_PROXY', 'PATH', 'HTTPS_PROXY'] })).toEqual({ mode: 'strict', inherit: ['HTTPS_PROXY', 'PATH'] });
    expect(normalizeEnvPolicy(undefined)).toBeUndefined();
    expect(inheritBotEnv(host, { mode: 'strict' }).OPENAI_API_KEY === undefined).toBe(true);
  });
  it('forces cold start for old, unreadable or differently granted persistent generations', () => {
    const dir = mkdtempSync(join(tmpdir(), 'env-stamp-'));
    try {
      expect(envPolicyRequiresColdStart(undefined, strict)).toBe(true);
      expect(envPolicyRequiresColdStart('unreadable', strict)).toBe(true);
      writeEnvPolicyStamp(dir, 'session', strict);
      const stamp = readEnvPolicyStamp(dir, 'session');
      expect(stamp === envPolicyId(strict)).toBe(true);
      expect(envPolicyRequiresColdStart(stamp, strict)).toBe(false);
      expect(envPolicyRequiresColdStart(stamp, { mode: 'strict', inherit: ['OPENAI_API_KEY'] })).toBe(true);
      expect(envPolicyRequiresColdStart(undefined, undefined)).toBe(false);
      expect(readFileSync(join(dir, 'sessions/session.env-policy'), 'utf8').includes('sentinel')).toBe(false);
      writeEnvPolicyStamp(dir, 'session', undefined);
      expect(readEnvPolicyStamp(dir, 'session')).toBeUndefined();
      expect(envPolicyRequiresColdStart(readEnvPolicyStamp(dir, 'session'), strict)).toBe(true);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
});
