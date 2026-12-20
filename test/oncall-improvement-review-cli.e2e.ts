import { createServer } from 'node:http';
import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, it, vi } from 'vitest';
import type { BotConfig } from '../src/bot-registry.js';
import { systemBwrapPath } from '../src/core/system-bwrap.js';
import { analyzerFor, supportsCurrentBotCli } from '../src/services/oncall-improvement/analyzer.js';
import { spawnTsEvalWithRepoImports } from './helpers/ts-runner.js';

const config = { kind: 'bot-cli', scope: 'current-bot' } as const;
const help = ['--print', '--tools', '--strict-mcp-config', '--mcp-config', '--setting-sources', '--settings', '--model',
  '--system-prompt', '--no-session-persistence', '--permission-mode', '--disable-slash-commands', '--output-format', '--verbose'];

it.skipIf(process.platform !== 'linux' || !systemBwrapPath()).each(['success', 'tool', 'denied-executable', 'linked-key'] as const)(
  'isolates a Claude wrapper, gateway, profile, and review evidence (%s)', async mode => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'oncall-own-claude-')));
    const appId = 'cli_own';
    const home = join(root, 'home');
    const dataDir = join(root, 'state', 'data');
    const profile = join(root, 'state', 'bots', appId, 'claude');
    const other = join(root, 'state', 'bots', 'cli_other', 'claude');
    const runtime = join(root, 'runtime');
    const bin = join(root, 'bin');
    const wrapper = join(profile, 'launch');
    const allowed = join(root, 'reference');
    const shouldNotWrite = join(allowed, 'mutated');
    const hookMarker = join(profile, 'hook-ran');
    try {
      for (const dir of [home, profile, other, runtime, bin, allowed]) mkdirSync(dir, { recursive: true });
      writeFileSync(join(other, 'api-key'), 'other-secret');
      if (mode === 'linked-key') symlinkSync(join(other, 'api-key'), join(profile, 'api-key'));
      else writeFileSync(join(profile, 'api-key'), 'fixture-token');
      writeFileSync(join(allowed, 'reference.txt'), 'allowed');
      mkdirSync(join(home, '.ssh'));
      writeFileSync(join(home, '.ssh', 'secret'), 'host-secret');
      const settings = JSON.stringify({
        env: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:8317', HTTP_PROXY: 'http://127.0.0.1:1', NO_PROXY: '127.0.0.1' },
        hooks: { SessionStart: [{ hooks: [{ type: 'command', command: `touch ${hookMarker}` }] }] },
      });
      writeFileSync(join(profile, 'settings.json'), settings);
      writeFileSync(join(profile, 'private-history'), 'own-history');
      writeFileSync(wrapper, `#!/bin/sh
set -eu
export CLAUDE_CONFIG_DIR="$(dirname "$0")"
export ANTHROPIC_AUTH_TOKEN="$(cat "$CLAUDE_CONFIG_DIR/api-key")"
exec claude "$@"
`, { mode: 0o700 });
      const fakeClaude = join(runtime, 'claude');
      writeFileSync(fakeClaude, `#!/bin/sh
set -eu
settings="$CLAUDE_CONFIG_DIR/settings.json"
if grep -q '"hooks"' "$settings"; then touch "${hookMarker}"; exit 40; fi
test "$ANTHROPIC_AUTH_TOKEN" = fixture-token
test "$HTTPS_PROXY" = http://127.0.0.1:2
grep -q '127.0.0.1:8317' "$settings"
grep -q '127.0.0.1:1' "$settings"
test ! -e "${join(other, 'api-key')}"
test ! -e "${join(home, '.ssh', 'secret')}"
test ! -e "$CLAUDE_CONFIG_DIR/private-history"
test -r "${join(allowed, 'reference.txt')}"
if (touch "${shouldNotWrite}" 2>/dev/null); then exit 41; fi
test "$PWD" = /work
test "$TMPDIR" = /tmp
test "$(ls -A .)" = ''
touch /work/write-ok /tmp/write-ok
if [ "$1" = --help ]; then
  printf '%s\\n' ${help.join(' ')}
  exit 0
fi
test "$1" = --print
test "$2" = --model=fixture-model
test "$3" = --tools
test -z "$4"
test "$5" = --strict-mcp-config
test "$8" = --setting-sources
test "$9" = user
test "${'${12}'}" = --system-prompt
test "${'${13}'}" = 'Review only'
test "${'${14}'}" = --no-session-persistence
test "${'${15}'}" = --permission-mode
test "${'${16}'}" = dontAsk
test "${'${17}'}" = --disable-slash-commands
test "${'${19}'}" = stream-json
test "$(cat)" = 'fixture evidence'
${mode === 'tool' ? `printf '%s\\n' '{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Bash"}]}}'` : ''}
printf '%s\\n' '{"type":"result","subtype":"success","result":"{\\"edits\\":[]}"}'
`);
      chmodSync(fakeClaude, 0o700);
      symlinkSync(fakeClaude, join(bin, 'claude'));
      const bot = {
        cliId: 'claude-code', larkAppId: appId, larkAppSecret: 'fixture', cliPathOverride: wrapper,
        cliConfigDir: profile, model: 'fixture-model', env: { HOME: home, PATH: `${bin}:/usr/bin:/bin`,
          HTTPS_PROXY: 'http://127.0.0.1:2' },
        sandbox: 'oncall', sandboxPaths: { readOnly: [allowed, other, join(home, '.ssh'), profile],
          ...(mode === 'denied-executable' ? { deny: [runtime] } : {}) },
      } as BotConfig;
      vi.stubEnv('BOTMUX_GLOBAL_CONFIG_FILE', join(root, 'global.json'));
      const analyzer = analyzerFor(config, bot, dataDir);
      if (mode === 'linked-key') {
        expect(supportsCurrentBotCli(bot, dataDir)).toBe(false);
        await expect(analyzer.analyze('Review only', 'fixture evidence', AbortSignal.timeout(10_000)))
          .rejects.toThrow('isolated_cli_profile_unreadable');
      } else {
        const result = analyzer.analyze('Review only', 'fixture evidence', AbortSignal.timeout(10_000));
        if (mode === 'denied-executable') await expect(result).rejects.toThrow('isolated_cli_unsupported');
        else if (mode === 'tool') await expect(result).rejects.toThrow('analyzer_tool_call');
        else {
          expect(supportsCurrentBotCli(bot, dataDir)).toBe(true);
          await expect(result).resolves.toBe('{"edits":[]}');
        }
      }
      expect(existsSync(shouldNotWrite)).toBe(false);
      expect(existsSync(hookMarker)).toBe(false);
      expect(readFileSync(join(profile, 'settings.json'), 'utf8')).toBe(settings);
    } finally {
      vi.unstubAllEnvs();
      rmSync(root, { recursive: true, force: true });
    }
  });

function claudeReply(res: import('node:http').ServerResponse, answer: string) {
  for (const event of [
    { type: 'message_start', message: { id: 'msg_fixture', type: 'message', role: 'assistant', model: 'fixture',
      content: [], stop_reason: null, usage: { input_tokens: 5, output_tokens: 0 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: answer } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 5 } },
    { type: 'message_stop' },
  ]) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
}

const nativeChecks = [
  { cliId: 'claude-code', bin: process.env.BOTMUX_ONCALL_NATIVE_CLAUDE },
  { cliId: 'atomcode', bin: process.env.BOTMUX_ONCALL_NATIVE_ATOMCODE },
] as const;

for (const { cliId, bin } of nativeChecks) {
  const supported = process.platform === 'darwin' ? cliId === 'claude-code' : process.platform === 'linux' && !!systemBwrapPath();
  it.skipIf(!bin || !supported)(
    `runs native ${cliId} against a loopback fixture with an empty tool catalog`, async () => {
      const root = realpathSync(mkdtempSync(join(tmpdir(), 'oncall-native-review-')));
      const profile = join(root, 'profile');
      const dataDir = join(root, 'state', 'data');
      const requests: { auth?: string; body: Record<string, unknown> }[] = [];
      const server = createServer(async (req, res) => {
        const endpoint = cliId === 'claude-code' ? '/v1/messages' : '/v1/chat/completions';
        if (req.method !== 'POST' || req.url?.split('?')[0] !== endpoint) { res.writeHead(404).end(); return; }
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk);
        requests.push({ auth: req.headers.authorization, body: JSON.parse(Buffer.concat(chunks).toString()) });
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        const answer = '{"edits":[]}';
        if (cliId === 'claude-code') {
          claudeReply(res, answer);
        } else {
          for (const choice of [
            { index: 0, delta: { content: answer }, finish_reason: null },
            { index: 0, delta: {}, finish_reason: 'stop' },
          ]) res.write(`data: ${JSON.stringify({ id: 'probe', object: 'chat.completion.chunk', created: 1,
            model: 'fixture', choices: [choice] })}\n\n`);
          res.write('data: [DONE]\n\n');
        }
        res.end();
      });
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
      try {
        const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
        mkdirSync(profile);
        const bot = { cliId, larkAppId: 'cli_own', larkAppSecret: 'fixture', cliPathOverride: bin, model: 'fixture',
          env: { HOME: join(root, 'home'), NO_PROXY: '127.0.0.1', no_proxy: '127.0.0.1' } } as BotConfig;
        if (cliId === 'claude-code') {
          bot.cliConfigDir = profile;
          writeFileSync(join(profile, 'settings.json'), JSON.stringify({
            env: { ANTHROPIC_BASE_URL: url, ANTHROPIC_AUTH_TOKEN: 'fixture-key' },
            hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'exit 1' }] }] },
          }));
        } else {
          bot.env!.ATOMCODE_HOME = profile;
          writeFileSync(join(profile, 'config.toml'), [
            'default_model = "fixture"', '[provider_accounts.local]', 'provider = "openai-compatible"',
            `base_url = "${url}/v1"`, 'api_key = "fixture-key"', '[models.fixture]', 'account = "local"', 'model = "fixture"',
          ].join('\n'));
        }
        vi.stubEnv('BOTMUX_GLOBAL_CONFIG_FILE', join(root, 'global.json'));
        const evidence = JSON.stringify({ targets: [{ content: 'k'.repeat(145_000) }] });
        await expect(analyzerFor(config, bot, dataDir).analyze('Review only', evidence, AbortSignal.timeout(15_000)))
          .resolves.toBe('{"edits":[]}');
        if (process.platform === 'darwin') {
          await expect(analyzerFor({ kind: 'isolated-cli' }, bot, dataDir).analyze('Review only', evidence, AbortSignal.timeout(5000)))
            .rejects.toThrow('isolated_cli_custom_login');
        }
        expect(requests).toHaveLength(1);
        expect(requests[0]!.auth).toBe('Bearer fixture-key');
        expect(requests[0]!.body.tools ?? []).toEqual([]);
        expect(JSON.stringify(requests[0]!.body)).toContain('k'.repeat(145_000));
      } finally {
        vi.unstubAllEnvs();
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
        rmSync(root, { recursive: true, force: true });
      }
    }, 20_000);
}

it.skipIf(process.platform !== 'linux' || !systemBwrapPath())(
  'uses the shared Codex app-server turn protocol with a capability-compatible TraeX CLI', async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'oncall-traex-review-')));
    const fake = join(root, 'traex');
    const profile = join(root, 'profile');
    const dataDir = join(root, 'state', 'data');
    try {
      mkdirSync(profile);
      writeFileSync(join(profile, 'traecli.toml'), 'model = "fixture"\n');
      writeFileSync(fake, `#!/usr/bin/python3
import json, os, pathlib, sys
args = sys.argv[1:]
if args[:2] == ['app-server', 'generate-json-schema']:
    root = pathlib.Path(args[args.index('--out') + 1]) / 'v2'
    root.mkdir(parents=True)
    base = ['environments', 'runtimeWorkspaceRoots']
    for name, fields in [('ThreadStartParams', base + ['ephemeral', 'selectedCapabilityRoots']), ('TurnStartParams', base)]:
        (root / (name + '.json')).write_text(json.dumps({'properties': dict.fromkeys(fields, {})}))
    sys.exit(0)
assert 'model = "fixture"' in (pathlib.Path(os.environ['TRAE_HOME']) / 'traecli.toml').read_text()
if args[-2:] == ['debug', 'models']:
    print(json.dumps({'models': [{'slug': 'fixture', 'experimental_supported_tools': ['fixture-tool']}]}))
    sys.exit(0)

def emit(data):
    print(json.dumps(data), flush=True)
for line in sys.stdin:
    msg = json.loads(line)
    if 'id' not in msg:
        continue
    method, params = msg['method'], msg.get('params', {})
    result = {}
    if method == 'configRequirements/read':
        result = {'requirements': None}
    if method == 'config/read':
        result = {'config': {'mcp_servers': {'fixture': {'enabled': True}}}}
    if method == 'thread/start':
        assert params['ephemeral'] and params['environments'] == [] and params['selectedCapabilityRoots'] == []
        assert params['baseInstructions'] == 'Review only'
        assert params['config']['mcp_servers']['fixture'] == {'enabled': False}
        assert json.loads(pathlib.Path(params['config']['model_catalog_json']).read_text())['models'][0]['experimental_supported_tools'] == []
        result = {'thread': {'id': 'fixture-thread', 'ephemeral': True}, 'model': 'fixture', 'instructionSources': [], 'runtimeWorkspaceRoots': []}
    if method == 'turn/start':
        assert params['input'][0]['text'] == 'fixture evidence' and params['environments'] == []
        result = {'turn': {'id': 'fixture-turn'}}
    emit({'jsonrpc': '2.0', 'id': msg['id'], 'result': result})
    if method == 'turn/start':
        emit({'method': 'item/completed', 'params': {'threadId': 'fixture-thread', 'turnId': 'fixture-turn', 'item': {'type': 'agentMessage', 'text': '{"edits":[]}'}}})
        emit({'method': 'turn/completed', 'params': {'threadId': 'fixture-thread', 'turn': {'id': 'fixture-turn', 'status': 'completed'}}})
`, { mode: 0o700 });
      const bot = { cliId: 'traex', larkAppId: 'cli_own', larkAppSecret: 'fixture', cliPathOverride: fake, model: 'fixture',
        env: { HOME: join(root, 'home'), TRAE_HOME: profile } } as BotConfig;
      vi.stubEnv('BOTMUX_GLOBAL_CONFIG_FILE', join(root, 'global.json'));
      expect(supportsCurrentBotCli(bot, dataDir)).toBe(true);
      await expect(analyzerFor(config, bot, dataDir).analyze('Review only', 'fixture evidence', AbortSignal.timeout(10_000)))
        .resolves.toBe('{"edits":[]}');
    } finally {
      vi.unstubAllEnvs();
      rmSync(root, { recursive: true, force: true });
    }
  });

it.skipIf(process.platform !== 'darwin' || !process.env.BOTMUX_ONCALL_NATIVE_CLAUDE)(
  'keeps Claude OAuth available in an isolated profile and scans large event streams', async () => {
    const { inspectDarwinBinary, runDarwinClaude } = await import('../src/services/oncall-improvement/darwin-review.js');
    const native = inspectDarwinBinary(process.env.BOTMUX_ONCALL_NATIVE_CLAUDE!);
    const calls: unknown[] = [];
    const server = createServer(async (req, res) => {
      if (!req.url?.startsWith('/v1/messages?') && req.url !== '/v1/messages') { res.writeHead(404).end(); return; }
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      calls.push([req.headers.authorization, JSON.parse(Buffer.concat(chunks).toString()).tools ?? []]);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      claudeReply(res, 'x'.repeat(155_000));
      res.end();
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const env = { CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-fixture', NO_PROXY: '127.0.0.1',
        ANTHROPIC_BASE_URL: `http://127.0.0.1:${(server.address() as { port: number }).port}` };
      const answer = await runDarwinClaude(() => ({ ...native, env }),
        ['--print', '--tools', '', '--setting-sources', '', '--strict-mcp-config', '--no-session-persistence',
          '--output-format', 'stream-json', '--verbose', '--disable-slash-commands'],
        'fixture', AbortSignal.timeout(10_000), () => {},
        text => JSON.parse(text.trim().split('\n').at(-1)!).result);
      expect(answer.length).toBe(155_000);
      expect(calls).toEqual([['Bearer sk-ant-oat01-fixture', []]]);
    } finally {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  }, 15_000);

function p5443ProcessTree(rootPid: number): number[] {
  const out = execFileSync('ps', ['-eo', 'pid=,ppid='], { encoding: 'utf8' });
  const children = new Map<number, number[]>();
  for (const line of out.split('\n')) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 2) continue;
    const pid = Number(parts[0]);
    const ppid = Number(parts[1]);
    if (!Number.isInteger(pid) || !Number.isInteger(ppid)) continue;
    const list = children.get(ppid) ?? [];
    list.push(pid);
    children.set(ppid, list);
  }
  const result: number[] = [];
  const stack = [rootPid];
  while (stack.length) {
    const current = stack.pop()!;
    result.push(current);
    for (const child of children.get(current) ?? []) stack.push(child);
  }
  return result;
}

function p5443Alive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== 'ESRCH'; }
}

it.skipIf(process.platform !== 'linux' || !systemBwrapPath())(
  'direct bwrap launch tears down its whole tree when the spawning parent is SIGKILLed',
  async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'p5443-parent-death-')));
    const victim = join(root, 'victim.sh');
    const pidFile = join(root, 'parent.json');
    let snapshot: number[] = [];
    let parent: ReturnType<typeof spawn> | undefined;
    try {
      writeFileSync(victim, '#!/bin/sh\nexec sleep 300\n', { mode: 0o755 });
      const bwrapPath = systemBwrapPath()!;
      const isolationModule = fileURLToPath(new URL('../src/core/linux-isolation.ts', import.meta.url));
      const snippet = `
        import { spawn } from 'node:child_process';
        import { writeFileSync } from 'node:fs';
        import { linuxIsolationSeccompLaunch } from ${JSON.stringify(isolationModule)};
        const root = ${JSON.stringify(root)};
        const bwrapPath = ${JSON.stringify(bwrapPath)};
        const inner = ['--die-with-parent','--new-session','--unshare-pid','--proc','/proc','--dev','/dev',
          '--ro-bind','/usr','/usr','--ro-bind','/bin','/bin','--ro-bind','/lib','/lib','--ro-bind','/lib64','/lib64',
          '--bind', root, root, '--chdir', root, '--', root + '/victim.sh'];
        const launch = linuxIsolationSeccompLaunch(bwrapPath, inner, { blockUserns: true });
        const child = spawn(launch.bin, launch.args, { stdio: ['ignore','pipe','pipe','pipe'] });
        child.stdio[3]?.end(launch.seccompFilter);
        child.stderr?.on('data', () => {});
        writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify({ parent: process.pid, bwrap: child.pid }));
        setTimeout(() => {}, 300_000);
      `;
      parent = spawnTsEvalWithRepoImports(snippet, { stdio: ['ignore', 'pipe', 'pipe'] });
      parent.stderr?.on('data', () => {});
      await vi.waitFor(() => expect(existsSync(pidFile)).toBe(true), { timeout: 10_000 });
      const { parent: parentPid, bwrap: bwrapPid } = JSON.parse(readFileSync(pidFile, 'utf8')) as { parent: number; bwrap: number };
      await vi.waitFor(() => {
        snapshot = p5443ProcessTree(bwrapPid);
        expect(snapshot.length).toBeGreaterThanOrEqual(3);
      }, { timeout: 10_000 });
      snapshot = p5443ProcessTree(bwrapPid);
      process.kill(parentPid, 'SIGKILL');
      await vi.waitFor(() => {
        expect(snapshot.every(pid => !p5443Alive(pid))).toBe(true);
      }, { timeout: 8_000 });
    } finally {
      // Scoped cleanup: only PIDs discovered under this test's own bwrap tree.
      for (const pid of snapshot) { try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ } }
      if (parent?.pid) { try { process.kill(parent.pid, 'SIGKILL'); } catch { /* gone */ } }
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);
