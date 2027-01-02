import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createAntigravityAdapter } from '../src/adapters/cli/antigravity.js';
import { createGrokAdapter } from '../src/adapters/cli/grok.js';
import { createClaudeCodeAdapter } from '../src/adapters/cli/claude-code.js';
import { createCodexAdapter } from '../src/adapters/cli/codex.js';
import { createCodexAppAdapter } from '../src/adapters/cli/codex-app.js';
import { trustGuestGuardHook } from '../src/adapters/cli/codex-family-guest-guard.js';
import registerPiExtension from '../src/adapters/cli/pi-turn-boundary-extension.js';
import { createTraexAdapter } from '../src/adapters/cli/traex.js';
import { OPENCODE_GUEST_GUARD_PLUGIN, prepareGuestGuardHooks } from '../src/adapters/guest-guard-hooks.js';
import { guestGuardHookCommand } from '../src/adapters/hook-command.js';
import { GUEST_APPROVAL_TIMEOUT_MS } from '../src/core/guest-guard/approvals.js';
import { GUEST_GUARD_ENV } from '../src/core/guest-guard/hook.js';
import { grokHome, grokHooksDir } from '../src/services/grok-paths.js';

const BASE = { sessionId: 'guarded', resume: false, workingDir: '/tmp', guestGuard: true } as const;
const COMMAND = guestGuardHookCommand('pre-tool-use', 'session');
const configValues = (args: string[]) => args.flatMap((arg, i) => arg === '-c' ? [args[i + 1]!] : []);
/** The last override of a key is the one Codex applies. */
const configValue = (args: string[], key: string) => configValues(args).filter(item => item.startsWith(`${key}=`)).at(-1)?.slice(key.length + 1);

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'guest-adapters-')); });
afterEach(() => { vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true }); });

function fakeTraex(version: string): string {
  const bin = join(dir, version, 'traex');
  mkdirSync(dirname(bin), { recursive: true });
  writeFileSync(bin, `#!/bin/sh\necho "traex ${version}"\n`);
  chmodSync(bin, 0o755);
  return bin;
}

describe('guard in the launch arguments', () => {
  it('Claude Code: puts the guard before every tool and cannot be switched off by user settings', () => {
    const settingsOf = (options: object) => {
      const args = createClaudeCodeAdapter('/usr/bin/claude').buildArgs({ ...BASE, ...options });
      const raw = args[args.indexOf('--settings') + 1]!;
      return JSON.parse(raw.startsWith('{') ? raw : readFileSync(raw, 'utf8'));
    };
    const settings = settingsOf({ settingsFilePath: join(dir, 'settings.json') });
    expect(settings.disableAllHooks).toBe(false);
    // A settings file's `env` reaches Claude Code after its launch environment,
    // so these switches have to be off in the strongest of those files.
    const off = { CLAUDE_CODE_SIMPLE: '0', CLAUDE_CODE_SAFE_MODE: '0' };
    expect(settings.env).toMatchObject(off);
    expect(settingsOf({
      settingsFilePath: join(dir, 'env.json'), settingsEnv: { ANTHROPIC_MODEL: 'm', CLAUDE_CODE_SIMPLE: '1' },
    }).env).toMatchObject({ ANTHROPIC_MODEL: 'm', ...off });
    const guard = settings.hooks.PreToolUse.find((group: any) => group.hooks[0].command === COMMAND);
    expect(guard.matcher).toBe('*');
    expect(guard.hooks[0].onFailure).toBe('block');
    // The CLI must outlast the owner's answer window: some run the tool on a hook timeout.
    expect(guard.hooks[0].timeout * 1000).toBeGreaterThan(GUEST_APPROVAL_TIMEOUT_MS);
    // Botmux' own hooks stay in place next to it.
    const ordinary = settingsOf({ guestGuard: false, settingsFilePath: join(dir, 'other.json') });
    expect(ordinary).not.toHaveProperty('disableAllHooks');
    for (const [event, groups] of Object.entries(ordinary.hooks ?? {})) {
      expect(JSON.stringify(settings.hooks[event]), event).toContain(JSON.stringify((groups as unknown[])[0]));
    }
  });

  it('Claude Code: refuses to start when the settings cannot be written', () => {
    writeFileSync(join(dir, 'file'), '');
    const adapter = createClaudeCodeAdapter('/usr/bin/claude');
    const blocked = join(dir, 'file', 'settings.json');
    expect(() => adapter.buildArgs({ ...BASE, settingsEnv: { FOO: 'x' }, settingsFilePath: blocked })).toThrow();
    expect(() => adapter.buildArgs({ ...BASE, guestGuard: false, settingsEnv: { FOO: 'x' }, settingsFilePath: blocked })).not.toThrow();
  });

  it.each([
    ['Codex', () => createCodexAdapter('/bin/codex')],
    ['TraeX', () => createTraexAdapter(fakeTraex('0.225.0'))],
  ] as const)('%s: trusts and enables the guard even for a restricted bot', (_name, create) => {
    for (const disableCliBypass of [false, true]) {
      const args = create().buildArgs({ ...BASE, disableCliBypass, bypassHookTrust: false });
      expect(args).toContain('--dangerously-bypass-hook-trust');
      expect(configValue(args, 'features.hooks')).toBe('true');
      // Its background agent calls tools without asking hooks.
      expect(configValue(args, 'features.memories')).toBe('false');
      expect(configValue(args, 'hooks.PreToolUse')).toContain(JSON.stringify(COMMAND));
    }
    const plain = create().buildArgs({ ...BASE, guestGuard: false });
    expect(configValues(plain).filter(item => /^(?:features\.(?:hooks|memories)|hooks\.)/.test(item))).toEqual([]);
  });

  it('Codex: takes away the terminal whose input no hook sees', () => {
    expect(configValue(createCodexAdapter('/bin/codex').buildArgs({ ...BASE }), 'features.unified_exec_tty')).toBe('false');
  });

  it('TraeX: keeps its sub-agent hook, and refuses versions that would ignore the guard', () => {
    const args = createTraexAdapter(fakeTraex('0.225.0')).buildArgs({ ...BASE, nativeSubagentRuntimeHookCommand: 'botmux native-hook' });
    expect(configValues(args).filter(item => item.startsWith('hooks.PreToolUse='))).toHaveLength(1);
    expect(configValue(args, 'hooks.PreToolUse')).toContain('botmux native-hook');
    expect(configValue(args, 'hooks.PreToolUse')).toContain(JSON.stringify(COMMAND));
    expect(() => createTraexAdapter(fakeTraex('0.100.0')).buildArgs({ ...BASE })).toThrow(/upgrade/);
  });

  it('refuses a server that was started without the guard', () => {
    const remote = { ...BASE, remoteWsUrl: 'ws://127.0.0.1:1', remoteThreadId: 't' };
    expect(() => createCodexAdapter('/bin/codex').buildArgs(remote)).toThrow();
    expect(() => createTraexAdapter(fakeTraex('0.225.0')).buildArgs(remote)).toThrow();
  });

  it('Grok and Antigravity: never run their tools in a process another session started', () => {
    const grok = createGrokAdapter('/bin/grok');
    expect(grok.buildArgs({ ...BASE })).toContain('--no-leader');
    expect(grok.buildArgs({ ...BASE, guestGuard: false })).not.toContain('--no-leader');
    const agy = createAntigravityAdapter('/bin/agy');
    expect(agy.buildArgs({ ...BASE, cliVersion: '1.6.4' })).toContain('--no-server');
    // An unknown version must rather fail to start than share a server.
    expect(agy.buildArgs({ ...BASE })).toContain('--no-server');
    // Before 1.6 there was neither the server nor the flag.
    expect(agy.buildArgs({ ...BASE, cliVersion: '1.5.12' })).not.toContain('--no-server');
    expect(agy.buildArgs({ ...BASE, guestGuard: false, cliVersion: '1.6.4' })).not.toContain('--no-server');
    expect(() => agy.buildArgs({ ...BASE, cliVersion: '1.6.4', resume: true, resumeSessionId: 'c', antigravitySharedServer: true })).toThrow();
  });

  it('Codex App: hands the guard to its runner, without the browser that no hook sees', () => {
    const codexBrowser = { enabled: true } as never;
    const args = createCodexAppAdapter('/bin/codex').buildArgs({ ...BASE, codexBrowser });
    expect(args).toContain('--guest-guard');
    expect(args.some(arg => /browser/i.test(arg))).toBe(false);
    expect(createCodexAppAdapter('/bin/codex').buildArgs({ ...BASE, guestGuard: false, codexBrowser })).not.toContain('--guest-guard');
  });
});

describe('Codex app-server hook trust', () => {
  const guard = { key: 'g', command: COMMAND, source: 'sessionFlags', currentHash: 'h1', trustStatus: 'untrusted', enabled: true };
  const list = (hooks: unknown[]) => async () => ({ data: [{ hooks }] });

  it('trusts exactly the guard and keeps what the user had already trusted', async () => {
    const config = await trustGuestGuardHook(list([
      { key: 'mine', command: 'x', source: 'user', currentHash: 'h2', trustStatus: 'trusted', enabled: true },
      { key: 'off', command: 'x', source: 'user', currentHash: 'h3', trustStatus: 'trusted', enabled: false },
      { key: 'new', command: 'x', source: 'project', currentHash: 'h4', trustStatus: 'untrusted', enabled: true },
      guard,
    ]), '/w');
    expect(config).toEqual({ 'hooks.state': { g: { enabled: true, trusted_hash: 'h1' }, mine: { enabled: true, trusted_hash: 'h2' } } });
  });

  it('fails when the server did not load the guard', async () => {
    for (const hooks of [[], [{ ...guard, command: 'other' }], [{ ...guard, source: 'project' }], [{ ...guard, currentHash: undefined }]]) {
      await expect(trustGuestGuardHook(list(hooks), '/w')).rejects.toThrow();
    }
    await expect(trustGuestGuardHook(async () => undefined, '/w')).rejects.toThrow();
  });
});

describe('guard in user-wide hook files', () => {
  const agyFile = join(homedir(), '.gemini', 'config', 'hooks.json');
  const read = (path: string) => JSON.parse(readFileSync(path, 'utf8'));

  it('Antigravity: adds one entry and leaves the user\'s hooks alone', () => {
    mkdirSync(dirname(agyFile), { recursive: true });
    const mine = { PreToolUse: [{ matcher: 'x', hooks: [{ type: 'command', command: 'mine' }] }] };
    writeFileSync(agyFile, JSON.stringify({ mine }));
    prepareGuestGuardHooks('antigravity', {});
    prepareGuestGuardHooks('antigravity', {});
    const { mine: kept, ...added } = read(agyFile);
    expect(kept).toEqual(mine);
    const [group] = Object.values(added) as any[];
    expect(Object.keys(added)).toHaveLength(1);
    expect(group.PreToolUse[0].matcher).toBe('*');
    expect(group.PreToolUse[0].hooks[0].command).toBe(guestGuardHookCommand('antigravity', 'user-file'));
    writeFileSync(agyFile, '{ broken');
    expect(() => prepareGuestGuardHooks('antigravity', {})).toThrow();
    expect(readFileSync(agyFile, 'utf8')).toBe('{ broken');
    rmSync(agyFile);
  });

  it('Grok: installs a hook that fails closed, and refuses when the user turned it off', () => {
    prepareGuestGuardHooks('grok', process.env);
    const hook = read(join(grokHooksDir(), 'botmux-guest-guard.json')).hooks.PreToolUse[0].hooks[0];
    expect(hook).toMatchObject({ failClosed: true, command: guestGuardHookCommand('pre-tool-use', 'user-file') });
    const disabled = join(grokHome(), 'disabled-hooks');
    writeFileSync(disabled, 'botmux-guest-guard\n');
    expect(() => prepareGuestGuardHooks('grok', process.env)).toThrow();
    rmSync(disabled);
  });

  it('follows a Bot that gives its CLI another home', () => {
    prepareGuestGuardHooks('antigravity', { HOME: dir });
    prepareGuestGuardHooks('grok', { HOME: dir });
    expect(JSON.stringify(read(join(dir, '.gemini', 'config', 'hooks.json')))).toContain('guest-guard');
    expect(JSON.stringify(read(join(dir, '.grok', 'hooks', 'botmux-guest-guard.json')))).toContain('guest-guard');
    expect(existsSync(agyFile)).toBe(false);
  });

  it('touches no shared hook file for CLIs that take the guard at launch', () => {
    prepareGuestGuardHooks('claude-code', { HOME: dir });
    prepareGuestGuardHooks('opencode', { HOME: dir });
    expect(readdirSync(dir)).toEqual([]);
  });
});

describe('guard in the environment', () => {
  const pluginsOf = (env: NodeJS.ProcessEnv) => {
    const config = JSON.parse(prepareGuestGuardHooks('opencode', env).OPENCODE_CONFIG_CONTENT!);
    return { config, guard: config.plugin.at(-1) as string };
  };

  it('OpenCode: names the plugin in its inline config, whatever that already holds', () => {
    const { config, guard } = pluginsOf({});
    expect(readFileSync(guard, 'utf8')).toBe(OPENCODE_GUEST_GUARD_PLUGIN);
    expect(config.plugin).toEqual([guard]);
    expect(pluginsOf({ OPENCODE_CONFIG_CONTENT: JSON.stringify({ username: 'me', plugin: ['mine'] }) }).config)
      .toEqual({ username: 'me', plugin: ['mine', guard] });
    for (const broken of ['{ nope', '[]', '"x"']) {
      expect(() => prepareGuestGuardHooks('opencode', { OPENCODE_CONFIG_CONTENT: broken }), broken).toThrow();
    }
  });

  it.each([
    ['claude-code', 'CLAUDE_CODE_SIMPLE'], ['claude-code', 'CLAUDE_CODE_SAFE_MODE'], ['opencode', 'OPENCODE_PURE'],
  ])('%s: overrides %s, which would start it without hooks', (cliId, name) => {
    // Both CLIs count only 1/true/yes/on as set.
    expect(prepareGuestGuardHooks(cliId, { [name]: '1' })[name]).toBe('0');
  });

});

/** Runs the hook command the worker put into the environment. */
describe('guard in JavaScript hooks', () => {
  type Refusal = { block: true; reason: string } | undefined;
  type Check = (tool: string, input: unknown) => Promise<Refusal>;
  const piCheck = (register: (pi: never) => void): Check | undefined => {
    let handler: ((event: unknown) => Promise<Refusal>) | undefined;
    register({ on: (event: string, fn: typeof handler) => { if (event === 'tool_call') handler = fn; }, appendEntry: () => {} } as never);
    return handler && ((toolName, input) => handler!({ toolName, input }));
  };
  const loaders: Array<[string, () => Promise<Check | undefined>]> = [
    ['Pi extension (typed twin, loaded by npm installs)', async () => piCheck(registerPiExtension as never)],
    ['Pi extension (embedded copy)', async () => piCheck((await import('../src/adapters/cli/pi-turn-boundary-extension.mjs' as string)).default)],
    ['OpenCode plugin', async () => {
      const file = join(dir, 'plugin.mjs');
      writeFileSync(file, OPENCODE_GUEST_GUARD_PLUGIN);
      const hooks = await (await import(/* @vite-ignore */ `${pathToFileURL(file).href}?${Math.random()}`)).BotmuxGuestGuard({ directory: '/w' });
      const before = hooks['tool.execute.before'];
      return before && (async (tool: string, args: unknown) => {
        try { await before({ tool }, { args }); return undefined; } catch (error) { return { block: true as const, reason: (error as Error).message }; }
      });
    }],
  ];

  it.each(loaders)('%s asks before each call and refuses unless told otherwise', async (_name, load) => {
    vi.stubEnv(GUEST_GUARD_ENV, undefined);
    expect(await load()).toBeUndefined();

    const log = join(dir, 'log');
    const script = join(dir, 'hook.sh');
    writeFileSync(script, `#!/bin/sh\ncat > '${log}'\n[ -z "$FAKE_OUT" ] || printf '%s' "$FAKE_OUT"\nexit \${FAKE_EXIT:-0}\n`);
    chmodSync(script, 0o755);
    vi.stubEnv(GUEST_GUARD_ENV, JSON.stringify({ hook: { cmd: script, args: [] } }));
    const check = (await load())!;
    await expect(check('bash', { command: 'ls' })).resolves.toBeUndefined();
    expect(JSON.parse(readFileSync(log, 'utf8'))).toMatchObject({ tool_name: 'bash', tool_input: { command: 'ls' } });

    vi.stubEnv('FAKE_OUT', JSON.stringify({ block: true, reason: 'owner declined' }));
    await expect(check('bash', {})).resolves.toEqual({ block: true, reason: 'owner declined' });
    vi.stubEnv('FAKE_OUT', 'garbage');
    await expect(check('bash', {})).resolves.toMatchObject({ block: true });
    vi.stubEnv('FAKE_OUT', '');
    vi.stubEnv('FAKE_EXIT', '2');
    await expect(check('bash', {})).resolves.toMatchObject({ block: true });
    vi.stubEnv('FAKE_EXIT', '0');
    for (const broken of [JSON.stringify({ hook: { cmd: join(dir, 'missing'), args: [] } }), '{']) {
      vi.stubEnv(GUEST_GUARD_ENV, broken);
      await expect(check('bash', {})).resolves.toMatchObject({ block: true });
    }
  });
});
