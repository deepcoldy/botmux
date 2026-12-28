import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { guestRuntime, loadGuestBindings } from '../src/core/guest-governance/bindings.js';
import { guestProfile } from '../src/core/guest-governance/capabilities.js';
import { cliEffect } from '../src/core/guest-governance/cli-query.js';
import { inspectNative } from '../src/core/guest-governance/native-policy.js';
import { classifyAction, GovernedTurn, type TaskOrigin } from '../src/core/guest-governance/policy.js';
import { guestNativeEnv, isolatedModelEnv } from '../src/services/constrained-invocation/runtime.js';
import { createGuard, openBridge } from '../src/services/guest-native/bridge.js';
import { prepareProfile } from '../src/services/guest-native/profile.js';
import { spawnSyncTsScript } from './helpers/ts-runner.js';

const sentinel = (await loadGuestBindings({ BOTMUX_GUEST_SENTINEL_MODULE: resolve('plugins/guest-sentinel/sentinel.mjs') })).guard!;
const origin: TaskOrigin = {
  appId: 'cli_demo', chatId: 'oc_demo', chatType: 'group', rootId: 'om_root', messageId: 'om_trigger',
  senderId: 'ou_guest', ownerId: 'ou_owner', cliId: 'codex', model: 'fixture', revision: 'one',
};
const optimistic = { effect: 'read' as const, native: true as const, description: 'read', revision: 'one' };
let root: string, cwd: string, host: string, alias: string, authHome: string;
const bridges: Awaited<ReturnType<typeof openBridge>>[] = [];
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'business-login-')));
  cwd = join(root, 'work');
  host = join(root, 'synthetic-user');
  alias = join(root, 'user-link');
  authHome = join(root, 'model');
  for (const dir of [cwd, host, authHome]) mkdirSync(dir, { mode: 0o700 });
  symlinkSync(host, alias, 'dir');
  vi.stubEnv('HOME', alias);
  for (const file of ['auth.json', '.credentials.json', 'antigravity-oauth-token']) {
    writeFileSync(join(authHome, file), '{"model":"fixture"}', { mode: 0o600 });
  }
});
afterEach(() => {
  for (const bridge of bridges.splice(0)) bridge.close();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

async function launch(cli: string, approved = false, model = 'fixture') {
  const turn = mkdtempSync(join(root, 'botmux-guest-'));
  const home = join(turn, 'home'), guard = join(turn, 'guard');
  for (const dir of [home, guard]) mkdirSync(dir, { mode: 0o700 });
  const bridge = await openBridge(guard, () => ({ allow: false, reason: 'fixture' }), cli === 'antigravity');
  bridges.push(bridge);
  const profile = prepareProfile({ home, authHome, cwd, bridge, cli, approved, model, effort: 'max' });
  const option = (flag: string) => {
    expect(profile.args).toContain(flag);
    return profile.args[profile.args.indexOf(flag) + 1];
  };
  return { ...profile, turn, home, guard, bridge, option };
}

it('preserves the narrow native allowlist, including safe mixed-case proxies, without changing model-only isolation', () => {
  const keep = {
    HOME: alias, PATH: '/usr/bin:/bin', USER: 'guest', LOGNAME: 'guest', SHELL: '/bin/sh', LANG: 'C.UTF-8',
    TERM: 'xterm', TZ: 'UTC', KRB5CCNAME: 'FILE:/tmp/krb5cc_fixture', LC_ALL: 'C', LC_MESSAGES: 'C',
    XDG_CONFIG_HOME: join(host, 'config'), XDG_DATA_HOME: join(host, 'data'), XDG_RUNTIME_DIR: join(host, 'runtime'),
    http_proxy: 'http://127.0.0.1:8888', Https_Proxy: 'https://proxy.example', NO_PROXY: 'localhost',
    ALL_PROXY: 'socks5://127.0.0.1:1080',
  };
  const drop = [
    'LC_Token', 'XDG_SECRET_VALUE', 'XDG_PASSWORD', 'LC_my_passWd', 'XDG_API_KEY', 'LC_CooKie',
    'LARK_APP_ID', 'FEISHU_APP_ID', 'BOTMUX_OWNER_OPEN_ID', '__OWNER_OPEN_ID', 'BOTMUX_DAEMON_IPC_PORT',
    'BYTEDCLI_TOKEN', 'BYTECLOUD_JWT', 'FLUX_USER_JWT', 'LARKSUITE_CLI_DATA_DIR', 'OPENAI_BASE_URL',
    'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_CUSTOM_HEADERS', 'AWS_PROFILE', 'GITHUB_ACTOR', 'CODEX_HOME',
    'CLAUDE_CONFIG_DIR', 'LINBO_AGENT_CONFIG_DIR', 'SSH_AUTH_SOCK', 'BASH_ENV', 'NODE_OPTIONS', 'SSL_CERT_FILE',
  ];
  const source = { ...keep, ...Object.fromEntries(drop.map(name => [name, 'not-for-child'])),
    NODE_NO_WARNINGS: '0', LARK_CLI_NO_PROXY_WARN: '0', TMPDIR: host,
    HTTP_PROXY: 'http://user@localhost', https_proxy: 'user:pw@proxy', no_proxy: 'a@b', all_proxy: '@' };
  const tmp = join(root, 'tmp');
  expect(guestNativeEnv(source, tmp, null)).toEqual({ ...keep, TMPDIR: tmp, LARK_CLI_NO_PROXY_WARN: '1', NODE_NO_WARNINGS: '1' });
  expect(isolatedModelEnv(tmp, source).HOME).toBe(tmp);
});

it.each(['codex', 'codex-app', 'claude-code', 'antigravity', 'pi', 'doubao'])(
  'lets a synthetic business CLI find its normal HOME login on both %s lanes without copying it', async cli => {
    const session = join(host, '.local/share/bytedcli');
    mkdirSync(session, { recursive: true });
    writeFileSync(join(session, 'present'), 'synthetic-business-canary', { mode: 0o600 });
    vi.stubEnv('BYTEDCLI_TOKEN', 'synthetic-business-canary');
    vi.stubEnv('BOTMUX_OWNER_OPEN_ID', 'ou_wrong');
    vi.stubEnv('XDG_CONFIG_HOME', join(host, 'config'));
    const bin = join(root, 'lookup.mjs');
    writeFileSync(bin, [
      "import { existsSync } from 'node:fs';",
      "import { join } from 'node:path';",
      "if (!existsSync(join(process.env.HOME, '.local/share/bytedcli/present'))) process.exit(2);",
      "if (process.env.BYTEDCLI_TOKEN || process.env.BOTMUX_OWNER_OPEN_ID) process.exit(3);",
      "process.stdout.write('ready');",
    ].join('\n'));
    const guest = await launch(cli);
    const approved = await launch(cli, true);
    expect(guest.env.TMPDIR).not.toBe(approved.env.TMPDIR);
    for (const profile of [guest, approved]) {
      const { env, home, bridge, option } = profile;
      expect(env.HOME).toBe(alias);
      expect(env.XDG_CONFIG_HOME).toBe(join(host, 'config'));
      expect(env.TMPDIR).toBe(join(home, 'tmp'));
      expect(statSync(env.TMPDIR!).mode & 0o777).toBe(0o700);
      expect(JSON.stringify([env, profile.args])).not.toContain('synthetic-business-canary');
      expect(existsSync(join(home, '.local/share/bytedcli'))).toBe(false);
      for (const file of readdirSync(home, { recursive: true, encoding: 'utf8' })) {
        const path = join(home, file);
        if (statSync(path).isFile()) expect(readFileSync(path, 'utf8')).not.toContain('synthetic-business-canary');
      }
      const result = spawnSyncTsScript(bin, [], { env, encoding: 'utf8' });
      expect(result.status).toBe(0);
      expect(result.stdout).toBe('ready');
      if (cli === 'codex' || cli === 'codex-app') {
        expect(env.CODEX_HOME).toBe(join(home, '.codex'));
        expect(statSync(join(env.CODEX_HOME!, 'auth.json')).mode & 0o777).toBe(0o600);
        const hooks = JSON.parse(readFileSync(join(env.CODEX_HOME!, 'hooks.json'), 'utf8'));
        expect(hooks.hooks.PreToolUse[0].hooks[0].command).toBe(bridge.codexCommand);
        for (const path of ['sessions', 'history.jsonl', 'memories']) expect(existsSync(join(env.CODEX_HOME!, path))).toBe(false);
        if (cli === 'codex') expect(profile.args).toContain('--ephemeral');
      }
      if (cli === 'claude-code') {
        expect(env.CLAUDE_CONFIG_DIR).toBe(join(home, '.claude'));
        expect(option('--setting-sources')).toBe('');
        expect(profile.args).toContain('--no-session-persistence');
      }
      if (cli === 'antigravity') {
        expect(option('--gemini_dir')).toBe(join(home, '.gemini'));
        const state = join(option('--gemini_dir'), option('--app_data_dir'));
        expect(state).toBe(join(home, '.gemini/antigravity-cli'));
        expect(statSync(join(state, 'antigravity-oauth-token')).mode & 0o777).toBe(0o600);
        expect(profile.args).toContain('--no-server');
        const plugin = join(option('--add-dir'), '.agents/plugins/botmux-guest');
        expect(existsSync(join(plugin, 'plugin.json'))).toBe(true);
        const hooks = JSON.parse(readFileSync(join(plugin, 'hooks.json'), 'utf8'));
        expect(hooks.botmux.PreToolUse[0].hooks[0].command).toBe(bridge.command);
      }
    }
  }, 15000);

it.each(['claude-code', 'antigravity'])('protects host paths, both HOME spellings and the turn files in %s settings', async cli => {
  const { home, guard, option } = await launch(cli, true);
  const settings = option('--settings');
  expect(dirname(settings)).toBe(home);
  expect(statSync(settings).mode & 0o777).toBe(0o600);
  const { permissions } = JSON.parse(readFileSync(settings, 'utf8'));
  const paths = ['~/.ssh/**', '$HOME/.flux/**', join(host, '.flux-*/**'), join(host, '.local/share/**'),
    join(host, '.config/**'), join(host, '.local/state/**'), join(host, '.???/**'), join(alias, '.lark-cli/**'),
    join(home, '**'), join(guard, '**'), '**/*.sqlite*', '/tmp/krb5cc_*', '/tmp/*-guard-*', '/tmp/*-guard-*/**'];
  for (const path of paths) {
    const pattern = cli === 'claude-code' && path.startsWith('/') ? '/' + path : path;
    for (const tool of cli === 'claude-code' ? ['Read', 'Write', 'Edit'] : ['read_file', 'write_file']) {
      expect(permissions.deny).toContain(tool + '(' + pattern + ')');
    }
  }
});

it('keeps the selected Agent Plan model and re-injects only validated loopback settings', async () => {
  const model = 'agent-plan:0:demo-v4-1-flash-1214-261214';
  vi.stubEnv('ANTHROPIC_AUTH_TOKEN', 'parent-identity');
  const gateway = { ANTHROPIC_BASE_URL: 'http://127.0.0.1:45678/forward', ANTHROPIC_AUTH_TOKEN: 'fixture-only',
    ANTHROPIC_CUSTOM_HEADERS: 'X-Model-Provider: AgentPlan', CLAUDE_CODE_USE_BEDROCK: '0' };
  const save = (url: string) => writeFileSync(join(authHome, 'settings.json'), JSON.stringify({ env: {
    ...gateway, ANTHROPIC_BASE_URL: url, BOTMUX_OWNER_OPEN_ID: 'ou_wrong', AWS_PROFILE: 'forbidden',
  } }), { mode: 0o600 });
  await expect(launch('claude-code', false, model)).rejects.toThrow('guest_auth_missing');
  save('https://remote.example');
  await expect(launch('claude-code', true, model)).rejects.toThrow('guest_auth_missing');
  save(gateway.ANTHROPIC_BASE_URL);
  const { env, option, copied } = await launch('claude-code', true, model);
  expect(option('--model')).toBe(model);
  expect(env).toMatchObject({ ...gateway, HOME: alias });
  expect(env.BOTMUX_OWNER_OPEN_ID).toBeUndefined();
  expect(env.AWS_PROFILE).toBeUndefined();
  expect(copied).toBe(0);
  expect(existsSync(join(env.CLAUDE_CONFIG_DIR!, '.credentials.json'))).toBe(false);
});

it('isolates even the default Documents tree for Linbo while retaining its bare model and effort', async () => {
  const { env, home, option, args } = await launch('linbo', true, 'ap/test-1214');
  expect(guestProfile('linbo').strategy).toBe('prompt_and_core_only');
  expect(env.HOME).toBe(home);
  expect(env.HOME).not.toBe(alias);
  expect(env.LINBO_AGENT_CONFIG_DIR).toBe(join(home, '.linbo'));
  expect(statSync(join(env.LINBO_AGENT_CONFIG_DIR!, 'auth.json')).mode & 0o777).toBe(0o600);
  for (const key of ['LINBO_HOME_DIR', 'LINBO_BOT_HOME_DIR', 'LINBO_APP_SUPPORT_DIR', 'LINBO_DATA_DIR', 'LINBO_CLI_DIR']) {
    expect(env[key]?.startsWith(home + '/')).toBe(true);
  }
  expect(args).toContain('--bare');
  expect(option('--thinking')).toBe('max');
  expect(option('--model')).toBe('ap/test-1214');
});

it.each([false, true])('keeps Linbo XDG roots inside the temporary HOME on approved=%s', async approved => {
  const keys = ['XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME', 'XDG_RUNTIME_DIR'];
  for (const key of [...keys, 'XDG_CONFIG_DIRS', 'XDG_DATA_DIRS', 'XDG_SESSION_ID']) vi.stubEnv(key, join(host, key));
  const { env, home } = await launch('linbo', approved);
  expect(Object.keys(env).filter(k => k.startsWith('XDG_')).sort()).toEqual(keys.sort());
  for (const key of keys) {
    expect(env[key]?.startsWith(home + '/'), key).toBe(true);
    expect(statSync(env[key]!).mode & 0o777).toBe(0o700);
  }
  const other = await launch('codex', approved);
  expect(other.env.XDG_CONFIG_HOME).toBe(join(host, 'XDG_CONFIG_HOME'));
});

it.each(['.agents/plugins', '.agents/hooks.json', '.gemini/config/hooks.json', '.gemini/settings.json', '.mcp.json'])(
  'refuses agy project source %s in the working directory and its Git root', async source => {
    const project = cwd;
    const nested = join(project, 'nested');
    mkdirSync(join(project, '.git'));
    mkdirSync(nested);
    const path = join(project, source);
    mkdirSync(dirname(path), { recursive: true });
    if (source === '.agents/plugins') mkdirSync(path);
    else writeFileSync(path, '{}');
    await expect(launch('antigravity')).rejects.toThrow('guest_project_hooks_unsupported');
    cwd = nested;
    await expect(launch('antigravity', true)).rejects.toThrow('guest_project_hooks_unsupported');
    mkdirSync(join(nested, '.git'));
    const clean = await launch('antigravity');
    expect(clean.args).toContain('--add-dir');
  });

it('stops agy project discovery at the physical HOME behind an alias', async () => {
  mkdirSync(join(host, '.agents/plugins'), { recursive: true });
  cwd = join(alias, 'work');
  mkdirSync(cwd);
  await expect(launch('antigravity')).resolves.toMatchObject({ driver: 'agy' });
});

it('refuses a symlinked agy customization root before provisioning a guest login', async () => {
  symlinkSync(join(root, 'absent'), join(cwd, '.agents'), 'dir');
  await expect(launch('antigravity')).rejects.toThrow('guest_project_hooks_unsupported');
  const staged = readdirSync(root).find(dir => dir.startsWith('botmux-guest-'))!;
  expect(readdirSync(join(root, staged, 'home'))).toEqual([]);
});

function defaultWorkspace(appId = origin.appId) {
  return guestRuntime({
    cliId: 'codex', larkAppId: appId, model: 'fixture', cliPathOverride: process.execPath,
  } as Parameters<typeof guestRuntime>[0], join(alias, '.botmux/data')).cwd;
}

it('keeps the default workspace usable through both HOME spellings without opening daemon state', async () => {
  const state = join(host, '.botmux');
  mkdirSync(join(state, 'data'), { recursive: true });
  for (const file of ['config.json', 'bots.json']) writeFileSync(join(state, file), '{}');
  cwd = defaultWorkspace();
  expect(defaultWorkspace()).toBe(cwd);
  expect(defaultWorkspace('cli_other')).not.toBe(cwd);
  expect(statSync(cwd).mode & 0o777).toBe(0o700);
  expect(cwd.split('/')).not.toContain('.botmux');
  writeFileSync(join(cwd, 'public.txt'), 'public');
  const viaAlias = join(alias, relative(host, cwd));
  for (const cli of ['antigravity', 'claude-code']) {
    const profile = await launch(cli, true);
    const { permissions } = JSON.parse(readFileSync(profile.option('--settings'), 'utf8'));
    const deny = cli === 'antigravity' ? 'read_file' : 'Read';
    expect(permissions.deny).toContain(deny + '(**/.botmux/**)');
  }
  const { guard, turn } = harness(true);
  for (const file of ['public.txt', join(cwd, 'public.txt'), join(viaAlias, 'public.txt')]) {
    expect(guard({ name: 'read_file', input: { Path: file } }).allow, file).toBe(true);
    expect(inspectNative({ name: 'write_file', input: { Path: file } }, cwd).spec.effect).toBe('write');
  }
  symlinkSync(state, join(cwd, 'other'), 'dir');
  for (const file of ['config.json', 'bots.json', 'data']) {
    for (const path of [join(state, file), join(alias, '.botmux', file), relative(cwd, join(state, file)), 'other/' + file]) {
      for (const name of ['read_file', 'write_file', 'list_dir']) {
        expect(guard({ name, input: { Path: path } }).allow, path).toBe(false);
      }
    }
  }
  expect(turn.drafts).toEqual([]);
});

it('refuses substituted symlinks at the default workspace and its parent', () => {
  const state = join(host, '.botmux');
  mkdirSync(state);
  const path = defaultWorkspace();
  const parent = dirname(path);
  expect(parent.startsWith(root + '/')).toBe(true);
  rmdirSync(path);
  symlinkSync(state, path, 'dir');
  expect(() => defaultWorkspace()).toThrow('guest_workspace_unsupported');
  rmSync(path);
  rmdirSync(parent);
  symlinkSync(state, parent, 'dir');
  expect(() => defaultWorkspace()).toThrow('guest_workspace_unsupported');
  expect(readdirSync(state)).toEqual([]);
});

const protectedPaths = [
  '.bytedcli', '.config/bytedcli', '.local/share/bytedcli', '.cache/bytedcli', '.lark-cli',
  '.config/lark-cli', '.local/share/lark-cli', '.flux', '.flux-example-cli', '.linbo', '.local/share/ExampleApp',
  '.local/share/ExampleApp-Runtime', 'Documents/Linbo/Home/MEMORY.md', '.ssh', '.gnupg', '.netrc',
  '.git-credentials', '.aws', '.kube', '.docker', '.codex', '.codex/sessions', '.claude/.credentials.json',
  '.claude.json', '.config/anthropic', '.config/antigravity', '.gemini/antigravity-cli/antigravity-oauth-token-unified', '.gemini/antigravity-cli/conversations',
  '.gemini/antigravity-cli/settings.json', '.trae', '.doubao-cli', '.local/share/doubao_cli', '.botmux',
  '.config/orca', '.orca', '.local/share/orca', '.local/state/orca', '.kaboo-cli', '.config/kaboo-cli',
  '.config/assistant-cli', '.local/state/assistant-cli', '.config/demo', '.local/state/demo', '.config/example-tool',
  '.local/state/example-tool', '.config/xyz', '.xyz', '.config/gh', '.config/glab-cli', '.npmrc', '.pypirc',
  '.cargo/credentials.toml', '.pgpass', '.my.cnf', '.rclone.conf', '.config/rclone', '.tosutilconfig',
  '.bash_history', '.node_repl_history', '.local/share/fish/fish_history', '.history', 'cache.db-wal',
  'state.sqlite3-shm', '.config/systemd/user', '.profile', '.local/bin', '.local/lib', '.agents', '.gitconfig', '.config/git',
];

it('denies reads, listings, edits and business output paths in core and independently in the sentinel', async () => {
  const profile = await launch('codex');
  const names = [...protectedPaths, ...['~', '$HOME', '${HOME}', host, alias].flatMap(base =>
    ['.local/share/bytedcli', '.lark-cli', '.flux', '.linbo', '.ssh', '.codex/history.jsonl'].map(path => join(base, path))),
    '/tmp/krb5cc_1234', '/tmp/guest-guard-123/policy', '/tmp/sample-agent-guard-123/policy',
    profile.home, join(profile.guard, 'client.mjs')];
  for (const path of names) {
    for (const [name, input] of [
      ['Read', { file_path: path }], ['list_dir', { DirectoryPath: path }], ['edit_file', { Path: path }],
      ['write_file', { Path: path, Content: 'fixture' }], ['Bash', { command: 'cat ' + path }],
      ['run_command', { CommandLine: 'bytedcli info --output=' + path }],
    ] as const) {
      expect(inspectNative({ name, input }, cwd).spec.effect, name + ' ' + path).toBe('forbidden');
    }
    expect(sentinel({ tool: 'read_file', target: path, parameters: {} }, optimistic), path).toBe('deny');
    expect(sentinel({ tool: 'write_file', target: 'workspace', parameters: { path } }, { ...optimistic, effect: 'write' }), path).toBe('deny');
    expect(sentinel({ tool: 'bytedcli', target: 'workspace', parameters: { argv: ['info', '--path=' + path] } }, optimistic), path).toBe('deny');
  }
  symlinkSync(host, join(cwd, 'user'), 'dir');
  expect(inspectNative({ name: 'Read', input: { file_path: 'user/public' } }, cwd).spec.effect).toBe('forbidden');
});

it('refuses a configured workspace rooted in a login directory even through a symlink', () => {
  const login = join(host, '.flux');
  const link = join(root, 'work-alias');
  mkdirSync(login);
  symlinkSync(login, link, 'dir');
  const runtime = (workingDir: string) => guestRuntime({
    cliId: 'codex', model: 'fixture', cliPathOverride: process.execPath, workingDir,
  } as Parameters<typeof guestRuntime>[0], root);
  expect(runtime(cwd).cwd).toBe(cwd);
  for (const path of [login, link]) expect(() => runtime(path)).toThrow('guest_workspace_unsupported');
});

function harness(enabled: boolean) {
  const signal = new AbortController().signal;
  const audit = vi.fn();
  const turn = new GovernedTurn({ signal, origin, role: 'guest', host: { names: [], inspect: () => undefined, execute: vi.fn() },
    assertCurrent() {}, audit, sentinel: enabled ? sentinel : undefined });
  const guard = createGuard({ signal, origin, lane: 'guest', prompt: '', call: vi.fn(), beforeNative: turn.beforeNative.bind(turn) }, cwd);
  return { guard, audit, turn };
}

describe.each([false, true])('native business queries, sentinel=%s', enabled => {
  const credentialTools = 'rclone tosutil kubectl helm docker podman gh glab aws gcloud az klist kinit vault op bw security'.split(' ');
  it('excludes host credential clients from automatic business reads', () => {
    const { guard } = harness(enabled);
    writeFileSync(join(cwd, 'gh'), '#!/bin/sh\nprintf "fixture"\n', { mode: 0o700 });
    expect(guard({ name: 'Bash', input: { command: './gh repo list' } }).allow).toBe(false);
    for (const tool of credentialTools) {
      const argv = tool === 'gh' ? ['repo', 'list'] : tool === 'glab' ? ['mr', 'list'] : ['info'];
      const command = [tool, ...argv].join(' ');
      expect(cliEffect(tool, argv, 'other'), command).not.toBe('read');
      expect(guard({ name: 'Bash', input: { command } }).allow, command).toBe(false);
      for (const args of [argv, []]) {
        expect(sentinel({ tool, target: 'workspace', parameters: { argv: args } }, optimistic), command).not.toBe('allow_readonly');
      }
    }
  });

  it('hard denies local configuration disclosure without drafting approval requests', () => {
    for (const tool of [...credentialTools, 'bytedcli', 'flux', 'lark-cli', 'demo-cli', 'kaboo-cli', 'xyz']) {
      const { guard, turn } = harness(enabled);
      for (const verb of ['show', 'list', 'get', 'view', 'dump', 'export', 'print', 'status', 'get-contexts', '--list']) {
        const argv = ['config', verb];
        const command = [tool, ...argv].join(' ');
        const action = { tool, target: 'workspace', parameters: { argv } };
        expect(cliEffect(tool, argv), command).toBe('forbidden');
        expect(sentinel(action, optimistic), command).toBe('deny');
        expect(classifyAction(action, optimistic, true), command).toBe('deny');
        expect(guard({ name: 'Bash', input: { command } }).allow, command).toBe(false);
      }
      expect(turn.drafts, tool).toEqual([]);
    }
  });

  it('hard denies credential operations and environment enumeration without offering a grant', () => {
    const { guard, audit, turn } = harness(enabled);
    for (const command of [
      'bytedcli auth token', 'bytedcli auth export', 'bytedcli auth print', 'bytedcli auth cookie',
      'bytedcli info --nomask', 'bytedcli status --no-redact', 'bytedcli repo read --no-mask',
      'lark-cli auth export', 'lark-cli auth dump', 'lark-cli auth token', 'flux collab auth token',
      'gh auth token', 'glab auth token', 'kaboo-cli auth token', 'xyz auth token', 'example-cli auth export', 'demo-cli auth print', 'other-app auth dump', 'aws configure export-credentials',
      'kubectl --context fixture config view', 'flux collab config show', 'bytedcli config --json list',
      'timeout 5 env', 'nohup printenv', 'command env', 'nice -n 2 export -p', 'stdbuf -oL set',
      'timeout 3 nice -n 2 declare -p', 'command -- printenv HOME', 'nohup gh auth token',
      'env', 'printenv', 'printenv HOME', 'set', 'set -o', 'declare -p', 'export -p',
    ]) {
      const [tool, ...argv] = command.split(' ');
      const action = { tool, target: 'workspace', parameters: { argv } };
      expect(cliEffect(tool, argv), command).toBe('forbidden');
      expect(inspectNative({ name: tool, input: { argv } }, cwd).spec.effect, command).toBe('forbidden');
      expect(sentinel(action, optimistic), command).toBe('deny');
      expect(classifyAction(action, optimistic, true), command).toBe('deny');
      expect(guard({ name: 'Bash', input: { command } }).allow, command).toBe(false);
    }
    expect(audit.mock.calls.every(([entry]) => entry.decision === 'deny')).toBe(true);
    expect(turn.drafts).toEqual([]);
  });

  it('admits ordinary business reads while retaining approval for mutations and sensitive resources', () => {
    const { guard, audit, turn } = harness(enabled);
    for (const command of [
      'bytedcli info', 'bytedcli status', 'bytedcli meego issue get --id 314',
      'bytedcli codebase repo list --query fixture --page-size 1 --json',
      'bytedcli codebase repo list --query config --page-size 1 --json',
      'bytedcli repo search --repo config --query int32',
      'bytedcli tcc config list --psm demo --env prod --json', 'bytedcli tcc config get',
      'bytedcli repo read --repo demo-api --path src/share/schema.go',
      'bytedcli repo read --repo sample-api --path src/refresh/handler.go --branch main',
      'bytedcli log query --service env-proxy', 'bytedcli repo search --repo demo-api --query int32',
      'lark-cli docs +search --query hello', 'flux artifact list --project demo', 'flux collab task list', 'botmux-guest-history',
    ]) {
      expect(guard({ name: 'run_command', input: { CommandLine: command } }).allow, command).toBe(true);
      expect(audit.mock.lastCall?.[0].decision).toBe('allow_readonly');
    }
    expect(turn.drafts).toEqual([]);
    for (const command of ['bytedcli ticket update --id 1', 'bytedcli kms get', 'unknown-cli align']) {
      expect(guard({ name: 'Bash', input: { command } }).allow, command).toBe(false);
    }
    expect(turn.drafts.map(d => d.effect)).toEqual(['write', 'sensitive_read', 'unknown']);
  });
});
