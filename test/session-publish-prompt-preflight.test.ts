import { once } from 'node:events';
import { createServer } from 'node:http';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { spawnTsScript, tsRunnerPrefix } from './helpers/ts-runner.js';
import { SUMMARY_PROMPT } from '../src/cli/session-command.js';

const id = 'hl_12345678-1234-4234-9234-123456789012';
let dir: string;
let entry: string;
let trace: string;
let file: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'botmux-publish-prompt-'));
  entry = join(dir, 'botmux-fixture.mjs');
  trace = join(dir, 'writes.jsonl');
  file = join(dir, 'prompt.txt');
  mkdirSync(join(dir, 'headless-sessions'));
  writeFileSync(join(dir, 'headless-sessions', id + '.json'), JSON.stringify({
    schemaVersion: 1, id, sessionId: 's-existing', larkAppId: 'cli_fixture',
    title: 'Local fixture', createdAt: '2026-01-01', updatedAt: '2026-01-01',
  }));
  // Run the published CLI's orchestration; intercept its child entry before it
  // can create a real group, bind a session, generate or publish a summary.
  const moduleUrl = pathToFileURL(resolve('src/cli/session-command.ts')).href;
  writeFileSync(entry, `
    import { appendFileSync, existsSync, unlinkSync } from 'node:fs';
    const args = process.argv.slice(2);
    if (args[0] === 'session') {
      const { cmdSession } = await import(${JSON.stringify(moduleUrl)});
      process.exitCode = await cmdSession(args.slice(1));
    } else {
      appendFileSync(process.env.FIXTURE_TRACE, JSON.stringify(args) + '\\n');
      if (args[0] === 'create-group') console.log('oc_fixture');
      else if (args[1] === 'bind' && process.env.FIXTURE_REMOVE && existsSync(process.env.FIXTURE_REMOVE)) {
        unlinkSync(process.env.FIXTURE_REMOVE);
        console.log(JSON.stringify({ ok: true }));
      } else console.log(JSON.stringify({ ok: true, trigger: { triggerId: 'tr_fixture' } }));
    }
  `);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function publish(target: string[], flags: string[], removeDuringBind = false, session = id) {
  const { command, prefixArgs } = tsRunnerPrefix();
  const result = spawnSync(command, [...prefixArgs, entry, 'session', 'publish', session, ...target, ...flags, '--json'], {
    cwd: process.cwd(), encoding: 'utf8', timeout: 25_000,
    env: { PATH: process.env.PATH, HOME: dir, USERPROFILE: dir, SESSION_DATA_DIR: dir,
      FIXTURE_TRACE: trace, ...(removeDuringBind ? { FIXTURE_REMOVE: file } : {}) },
  });
  const writes = existsSync(trace) ? readFileSync(trace, 'utf8').trim().split('\n').map(line => JSON.parse(line) as string[]) : [];
  return { result, writes };
}

it.each([['--create-group','--name','Fixture'], ['--chat-id','oc_fixture']])(
  'does not start a group or binding when the local summary input cannot be read: %s', (...target) => {
    const { result, writes } = publish(target, ['--summary-prompt-file', file]);
    expect(writes).toEqual([]);
    expect(result.status).toBe(2);
    expect(JSON.parse(result.stdout)).toMatchObject({ ok: false });
  }, 35_000);

it('uses the same preflighted file contents if the local file is removed while binding', () => {
  writeFileSync(file, '  Use this exact summary\n');
  const { result, writes } = publish(['--chat-id','oc_fixture'], ['--summary-prompt', 'Fallback', '--summary-prompt-file', file], true);
  expect(result.status, result.stderr).toBe(0);
  expect(writes.map(args => args[1])).toEqual(['bind','send','publish']);
  expect(writes[1]).toContain('  Use this exact summary\n');
}, 35_000);

it('rejects whitespace and still supplies the original default prompt when omitted', () => {
  writeFileSync(file, '  \n ');
  const target = ['--chat-id','oc_fixture'];
  const blank = publish(target, ['--summary-prompt-file', file]);
  expect(blank.result.status).toBe(2);
  expect(blank.writes).toEqual([]);
  const normal = publish(target, []);
  expect(normal.result.status, normal.result.stderr).toBe(0);
  expect(normal.writes.map(args => args[1])).toEqual(['bind','send','publish']);
  // The default prompt is the production constant itself; assert equality with
  // the forwarded --prompt value instead of pinning its Chinese wording.
  const sendArgs: string[] = normal.writes[1]!;
  expect(sendArgs[sendArgs.indexOf('--prompt') + 1]).toBe(SUMMARY_PROMPT);
}, 35_000);

it('validates the file before the real CLI issues a bind to the daemon', async () => {
  const methods: string[] = [];
  const server = createServer((req, res) => {
    methods.push(req.method + ' ' + req.url);
    res.writeHead(409, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: false, error: 'binding_declined' }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('missing fixture port');
    mkdirSync(join(dir, '.botmux'));
    writeFileSync(join(dir, '.botmux', '.dashboard-secret'), 'local-test-fixture', { mode: 0o600 });
    mkdirSync(join(dir, 'dashboard-daemons'));
    writeFileSync(join(dir, 'dashboard-daemons', 'cli_fixture.json'), JSON.stringify({
      larkAppId: 'cli_fixture', ipcPort: address.port, lastHeartbeat: Date.now(),
    }));
    const run = async () => {
      const child = spawnTsScript('src/cli.ts', ['session', 'publish', id, '--chat-id', 'oc_fixture', '--summary-prompt-file', file, '--json'], {
        env: { PATH: process.env.PATH, HOME: dir, USERPROFILE: dir, SESSION_DATA_DIR: dir,
          NODE_OPTIONS: '--import=tsx' }, stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stdout = '', stderr = '';
      child.stdout!.on('data', chunk => { stdout += String(chunk); });
      child.stderr!.on('data', chunk => { stderr += String(chunk); });
      const [code] = await once(child, 'close');
      return { code, body: JSON.parse(stdout || JSON.stringify({ stderr })) };
    };
    expect((await run()).code).toBe(2);
    expect(methods).toEqual([]);
    writeFileSync(file, 'Use my summary');
    const rejected = await run();
    expect(rejected.body).toMatchObject({ ok: false, error: 'binding_declined' });
    expect(methods).toEqual(['POST /api/headless/sessions/s-existing/bind']);
  } finally {
    await new Promise<void>(done => server.close(() => done()));
  }
}, 50_000);

it('preserves session lookup precedence and rejects a directory as a local prompt file', () => {
  const flags = ['--summary-prompt-file', dir];
  const target = ['--chat-id', 'oc_fixture'];
  const unknown = publish(target, flags, false, 'missing-session');
  expect(unknown.result.status).toBe(1);
  expect(JSON.parse(unknown.result.stdout).error).toContain('headless session not found');
  const invalid = publish(target, flags);
  expect(invalid.result.status).toBe(2);
  expect(invalid.writes).toEqual([]);
}, 35_000);
