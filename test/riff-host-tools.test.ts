import { createServer, type Server } from 'node:http';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, truncateSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { seedPersistedSessionRows } from './helpers/session-store-disk.js';
import { isBunRuntime, spawnNodeTsScript } from './helpers/ts-runner.js';
import { readProcessStartIdentity } from '../src/utils/process-identity.js';
import { SkillFeedbackStore } from '../src/services/skill-feedback-store.js';
import { handleSkillFeedbackCardAction } from '../src/im/lark/skill-feedback-card.js';
import { RiffHostTools, RIFF_HOST_TOOLS_ROUTE, executeRiffHostTool, parseRiffHostRequest, riffHostFileArguments,
  RIFF_HOST_MAX_ATTACHMENT_BYTES, RIFF_HOST_MAX_BYTES,
  type RiffHostContext, type RiffHostBinding } from '../src/services/riff-host-tools.js';
import { quotedAttachments, QuotedAttachmentLimitError } from '../src/services/remote-runner-session-tool.js';
import { callRiffHostTool, installRiffHostBinding, prepareRiffHostRequest, maybeRunRiffHostTool, restoreRiffHostAttachments,
  type RiffHostHttpResponse } from '../src/cli/riff-host-tools.js';
import { assertCardPatchChat } from '../src/cli/card-dispatch.js';

const roots: string[] = [], servers: Server[] = [];
function root(): string { const r = mkdtempSync(join(tmpdir(), 'riff-host-test-')); roots.push(r); return r; }
const request = (argv = ['project', 'status'], operationId = 'operation-0001') => ({ argv, operationId });
function testHostEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  // The suite's fixtures are direct bots unless a case explicitly says otherwise.
  // Never inherit the transport identity of the session running the tests.
  delete env.BOTMUX_LARK_HOSTED;
  delete env.BOTMUX_LARK_APP_SECRET;
  return env;
}
function context(dataDir = root(), overrides: Partial<RiffHostContext> = {}): RiffHostContext {
  return { sessionId: 'session-1', turnId: 'turn-1', dataDir, workingDir: dataDir, env: testHostEnv(), isCurrent: () => true, ...overrides };
}
async function listen(gateway: RiffHostTools): Promise<string> {
  const s = createServer((req, res) => { void gateway.handle(req, res); });
  servers.push(s);
  await new Promise<void>(resolve => s.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(s.address() as { port: number }).port}${RIFF_HOST_TOOLS_ROUTE}`;
}
async function post(binding: RiffHostBinding, body = request()): Promise<Response> {
  return fetch(binding.url, { method: 'POST', headers: { authorization: `Bearer ${binding.token}` }, body: JSON.stringify(body) });
}
afterEach(async () => {
  for (const s of servers.splice(0)) { s.closeAllConnections(); await new Promise<void>(r => s.close(() => r())); }
  for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true });
});

describe('Riff host boundary', () => {
  it.each(['session-file', 'receipt-file'])('still binds when receipt storage is a stale file: %s', mode => {
    const ctx = context(), session = join(ctx.dataDir, 'sessions', ctx.sessionId);
    mkdirSync(mode === 'session-file' ? join(ctx.dataDir, 'sessions') : session, { recursive: true });
    writeFileSync(mode === 'session-file' ? session : join(session, 'riff-host-operations'), 'stale');
    expect(new RiffHostTools().bind('http://host/api/riff-host-tools', ctx).turnId).toBe(ctx.turnId);
  });

  it('keeps maintenance failures out of task binding and protects execution across the fault matrix', async () => {
    // Node's syncBuiltinESMExports provides real fs fault injection. Bun does
    // not update named built-in exports through this API; use Node explicitly.
    const child = spawnNodeTsScript(fileURLToPath(new URL('./fixtures/riff-host-maintenance.ts', import.meta.url)),
      [root()], { cwd: fileURLToPath(new URL('..', import.meta.url)), stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout!.on('data', chunk => { stdout += chunk; });
    child.stderr!.on('data', chunk => { stderr += chunk; });
    const timeout = setTimeout(() => child.kill('SIGKILL'), 20_000);
    let code: number | null;
    try { code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve); }); }
    finally { clearTimeout(timeout); }
    expect(code, stderr).toBe(0);
    expect(JSON.parse(stdout)).toEqual([
      { mode: 'mkdir', status: 400, executed: 0, removed: false },
      { mode: 'readdir', status: 429, executed: 0, removed: false },
      { mode: 'stat', status: 429, executed: 0, removed: false },
      { mode: 'read', status: 429, executed: 0, removed: false },
      { mode: 'rm', status: 429, executed: 0, removed: false },
      { mode: 'race', status: 200, executed: 1, removed: true },
    ]);
  });

  it.each(['oc_test', 'oc_elsewhere', '__missing__'])('enforces the chat boundary in the real card patch CLI: %s', async chatId => {
    const directory = root(), app = 'cli_test';
    mkdirSync(join(directory, '.botmux-cli-pids'), { recursive: true });
    writeFileSync(join(directory, '.botmux-cli-pids', String(process.pid)), JSON.stringify({
      sessionId: 'session-1', turnId: 'turn-1', procStart: readProcessStartIdentity(process.pid),
    }));
    const bots = join(directory, 'bots.json');
    writeFileSync(bots, JSON.stringify([{ larkAppId: app, larkAppSecret: 'test', cliId: 'riff', backendType: 'riff' }]));
    seedPersistedSessionRows(directory, app, { 'session-1': {
      sessionId: 'session-1', larkAppId: app, status: 'active', pid: process.pid, cliId: 'riff', backendType: 'riff',
      chatId: 'oc_test', rootMessageId: 'om_root', chatType: 'group', scope: 'thread', workingDir: directory,
    } });
    const result = await executeRiffHostTool(request(['card', 'patch', '--message-id', 'om_patch', '--card-json',
      JSON.stringify({ schema: '2.0', body: { elements: [{ tag: 'markdown', content: 'updated' }] } })]),
    context(directory, { cliPath: fileURLToPath(new URL('./fixtures/send-reply-card-capture.ts', import.meta.url)),
      env: { ...testHostEnv(), BOTS_CONFIG: bots, BOTMUX_LARK_APP_ID: app, BOTMUX_CHAT_ID: 'oc_test',
        BOTMUX_ROOT_MESSAGE_ID: 'om_root', BOTMUX_LARK_TOOL_BINDING: undefined, BOTMUX_TEST_PATCH_CHAT_ID: chatId,
        ...(isBunRuntime() ? {} : { NODE_OPTIONS: `--import=${createRequire(import.meta.url).resolve('tsx')}` }) } }));
    if (chatId === 'oc_test') {
      expect(result.exitCode, result.stderr).toBe(0);
      expect(result.stdout).toContain('"method":"PATCH"');
    } else {
      expect(result.exitCode).toBe(2);
      expect(result.stderr).toContain('riff_host_message_outside_session');
      expect(result.stdout).not.toContain('CAPTURE_REPLY=');
    }
  }, 30_000);

  it('refuses cards from another chat and fails closed when lookup fails', async () => {
    await expect(assertCardPatchChat('cli_test', 'om_card', 'oc_here', async () => 'oc_here')).resolves.toBeUndefined();
    await expect(assertCardPatchChat('cli_test', 'om_card', 'oc_here', async () => 'oc_elsewhere')).rejects.toThrow('outside_session');
    await expect(assertCardPatchChat('cli_test', 'om_card', 'oc_here', async () => null)).rejects.toThrow('outside_session');
    await expect(assertCardPatchChat('cli_test', 'om_card', 'oc_here', async () => { throw new Error('lookup failed'); })).rejects.toThrow();
  });

  it('expires old-turn receipts while retaining current-turn replay protection', async () => {
    const ctx = context(), directory = join(ctx.dataDir, 'sessions', ctx.sessionId, 'riff-host-operations');
    mkdirSync(directory, { recursive: true });
    const old = join(directory, `${'a'.repeat(64)}.json`), current = join(directory, `${'b'.repeat(64)}.json`);
    writeFileSync(old, JSON.stringify({ turnId: 'previous-turn', fingerprint: 'a'.repeat(64) }));
    writeFileSync(current, JSON.stringify({ turnId: ctx.turnId, fingerprint: 'b'.repeat(64) }));
    const ancient = new Date(Date.now() - 30 * 24 * 60 * 60_000);
    utimesSync(old, ancient, ancient); utimesSync(current, ancient, ancient);
    const gateway = new RiffHostTools(); gateway.bind(await listen(gateway), ctx);
    expect(readdirSync(directory)).toEqual([`${'b'.repeat(64)}.json`]);
  });

  it('refuses more receipts instead of evicting a current-turn operation, then reclaims prior turns', async () => {
    const ctx = context(), directory = join(ctx.dataDir, 'sessions', ctx.sessionId, 'riff-host-operations');
    mkdirSync(directory, { recursive: true });
    for (let i = 0; i < 1500; i++) writeFileSync(join(directory, `${i.toString(16).padStart(64, '0')}.json`),
      JSON.stringify({ turnId: ctx.turnId, fingerprint: 'c'.repeat(64) }));
    const execute = vi.fn(async () => ({ exitCode: 0, stdout: 'ok', stderr: '' }));
    const gateway = new RiffHostTools(execute), url = await listen(gateway);
    const binding = gateway.bind(url, ctx);
    expect((await post(binding)).status).toBe(429);
    expect(readdirSync(directory)).toHaveLength(1500);
    expect(execute).not.toHaveBeenCalled();
    const next = gateway.bind(url, { ...ctx, turnId: 'next-turn' });
    expect((await callRiffHostTool(next, request())).stdout).toBe('ok');
    expect(readdirSync(directory).length).toBeLessThan(1500);
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('accepts send aliases and stream operations without allowing host paths', async () => {
    expect(parseRiffHostRequest(request(['send', 'body', '--voice', '--no-mention'])).argv).toContain('--voice');
    const path = join(root(), 'image.png'); writeFileSync(path, 'image');
    const r = await prepareRiffHostRequest(['send', 'body', '--image', path, '--no-mention'], async () => { throw new Error('unexpected stdin'); });
    expect(parseRiffHostRequest(r).files).toHaveLength(1);
    expect(parseRiffHostRequest(request(['card', 'stream', 'open', '--message-id', 'om_card'])).argv[2]).toBe('open');
    expect(parseRiffHostRequest(request(['whiteboard', 'status'])).argv[1]).toBe('status');
    expect(() => parseRiffHostRequest(request(['whiteboard', 'read', '--id', 'other']))).toThrow();
  });
  it.each(['--follow-thread-at', '--no-follow-thread'])('accepts the cross-chat follow flag %s at the Riff host boundary', flag => {
    expect(riffHostFileArguments(['send', '--chat-id', 'oc_followed', flag, 'hello'])).toEqual([]);
  });

  it('accepts the complete followed-thread reply command at the Riff host boundary', () => {
    expect(riffHostFileArguments([
      'send', '--chat-id', 'oc_followed', '--into', 'om_followed_root', '--no-follow-thread', 'hello',
    ])).toEqual([]);
    expect(riffHostFileArguments(['send', '--into=om_other', 'body'])).toEqual([]);
  });

  it.each([
    ['separate', ['send', '--chat-id', 'oc_followed', '--into', '/etc/passwd', 'hello']],
    ['inline', ['send', '--into=../../etc/passwd', 'body']],
    ['bad-prefix', ['send', '--into', 'not_an_om_id', 'body']],
  ])('rejects a non-om --into topic root (%s)', (_label, argv) => {
    expect(() => riffHostFileArguments(argv)).toThrow('riff_host_invalid_into');
  });

  it('delivers through the real host send path, indexes feedback and accepts a click without resending', async () => {
    const directory = root(), dataDir = join(directory, 'data'), app = 'cli_test', turnId = 'om_turn_host';
    mkdirSync(join(dataDir, '.botmux-cli-pids'), { recursive: true });
    writeFileSync(join(dataDir, '.botmux-cli-pids', String(process.pid)), JSON.stringify({
      sessionId: 'session-1', turnId, procStart: readProcessStartIdentity(process.pid),
    }));
    const bots = join(directory, 'bots.json');
    writeFileSync(bots, JSON.stringify([{ larkAppId: app, larkAppSecret: 'test-secret', cliId: 'riff',
      backendType: 'riff', replyCardMode: 'legacy', feedback: { enabled: true, audience: 'requester' } }]));
    seedPersistedSessionRows(dataDir, app, { 'session-1': {
      sessionId: 'session-1', larkAppId: app, status: 'active', pid: process.pid, cliId: 'riff', backendType: 'riff',
      chatId: 'oc_test', rootMessageId: 'om_root', chatType: 'group', scope: 'thread', workingDir: directory,
      replyTargets: { [turnId]: { senderOpenId: 'ou_requester', updatedAt: new Date().toISOString(),
        participants: [{ openId: 'ou_requester', isBot: false }] } },
    } });
    const env = { ...testHostEnv(), BOTMUX_LARK_TOOL_BINDING: undefined, BOTS_CONFIG: bots, BOTMUX_LARK_APP_ID: app,
      BOTMUX_CHAT_ID: 'oc_test', BOTMUX_ROOT_MESSAGE_ID: 'om_root', BOTMUX_SESSION_SCOPE: 'thread',
      ...(isBunRuntime() ? {} : { NODE_OPTIONS: `--import=${createRequire(import.meta.url).resolve('tsx')}` }) };
    const gateway = new RiffHostTools();
    const binding = gateway.bind(await listen(gateway), context(dataDir, { turnId, env,
      cliPath: fileURLToPath(new URL('./fixtures/send-reply-card-capture.ts', import.meta.url)) }));
    const argv = ['send', '--no-mention', '--response-kind', 'final', 'Riff answer'];
    const first = await callRiffHostTool(binding, request(argv));
    expect(first.exitCode, first.stderr).toBe(0);
    expect(first.stdout.split('\n').filter(l => l.startsWith('CAPTURE_REPLY='))).toHaveLength(1);
    const replay = await callRiffHostTool(binding, request(argv, 'operation-0002'));
    expect(replay.exitCode, replay.stderr).toBe(0);
    expect(replay.stdout).not.toContain('CAPTURE_REPLY=');
    const store = await SkillFeedbackStore.open(dataDir);
    try {
      const delivery = store.findDeliveryByPlatformMessage('lark', app, 'om_separate_message');
      expect(delivery).toMatchObject({ sessionId: 'session-1', turnId, requesterSubjectId: 'ou_requester', policy: { enabled: true } });
      expect(delivery?.baseCard).toBeDefined();
      const click = await handleSkillFeedbackCardAction({ context: { open_message_id: 'om_separate_message' },
        operator: { open_id: 'ou_requester' }, action: { value: { action: 'feedback_submit', result: 'conclusive_usable' } } }, app, { store });
      expect(click.card).toBeDefined();
      expect(store.listFeedbackRevisions(delivery!.deliveryId, 'ou_requester')).toHaveLength(1);
    } finally { store.close(); }
  }, 30_000);

  it.each([
    ['send', '--session-id', 'other', 'body'],
    ['chat', 'create', '--bot', 'other'], ['chat', 'members', '--lark-app-id', 'other'],
    ['schedule', 'add', 'every 1h', 'prompt', '--lark-app-id', 'other'],
    ['send', '--content-file', '/etc/passwd'], ['card', 'patch', '--card-file=/etc/passwd'],
    ['restart'], ['plugin', 'install', 'anything'], ['board', 'attach', '1', '/etc/passwd'],
  ])('rejects remote host path/identity/command selection: %j', (...argv) => {
    expect(() => parseRiffHostRequest(request(argv))).toThrow();
  });

  it('packs sandbox files and stdin without making host filenames authoritative', async () => {
    const path = join(root(), 'answer.md'); writeFileSync(path, '答案');
    const r = await prepareRiffHostRequest(['send', '--content-file', path, '--no-mention', '--response-kind', 'final'], async () => { throw new Error('unexpected stdin'); });
    expect(r.argv).toEqual(['send', '--content-file', 'riff-upload:0', '--no-mention', '--response-kind', 'final']);
    expect(Buffer.from(r.files![0]!.dataBase64, 'base64').toString()).toBe('答案');
    expect(parseRiffHostRequest(r).files).toHaveLength(1);
    const stdin = await prepareRiffHostRequest(['send', '--no-mention'], async () => 'heredoc');
    expect(stdin.stdin).toBe('heredoc');
  });

  it.each(['--voice', '--text', '--card', '--no-auto-mention'])('keeps the body after the boolean send flag %s', async flag => {
    const read = vi.fn(async () => { throw new Error('unexpected stdin'); });
    const prepared = await prepareRiffHostRequest(['send', flag, 'answer', '--no-mention'], read);
    expect(prepared.argv).toEqual(['send', flag, 'answer', '--no-mention']);
    expect(parseRiffHostRequest(prepared).argv).toContain(flag);
    expect(read).not.toHaveBeenCalled();
  });

  it('uploads stream stdin as content rather than selecting a host file', async () => {
    const read = vi.fn(async () => 'line 1\nline 2');
    const prepared = await prepareRiffHostRequest(['card', 'stream', 'write', '--stream-id', `cs_${'a'.repeat(32)}`,
      '--element-id', 'progress', '--content-file', '-'], read);
    expect(read).toHaveBeenCalledTimes(1);
    expect(parseRiffHostRequest(prepared).argv.at(-1)).toBe('riff-upload:0');
    expect(Buffer.from(prepared.files![0]!.dataBase64, 'base64').toString()).toBe('line 1\nline 2');
  });

  it('pins schedule creation to the host session working directory and refuses a missing directory', async () => {
    const directory = root(), fixture = join(directory, 'schedule.mjs');
    writeFileSync(fixture, 'console.log(JSON.stringify(process.argv.slice(2)));');
    const argv = ['schedule', 'add', 'every 1h', 'prompt'];
    const result = await executeRiffHostTool(request(argv), context(directory, { cliPath: fixture }));
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual([...argv, '--workdir', directory]);
    await expect(executeRiffHostTool(request(argv), context(directory, { cliPath: fixture, workingDir: undefined })))
      .rejects.toThrow('working_directory_unavailable');
  });

  it('keeps quoted-message reads constrained to the authenticated session chat', async () => {
    const directory = root(), fixture = join(directory, 'quoted.mjs');
    writeFileSync(fixture, 'console.log(JSON.stringify(process.argv.slice(2)));');
    const result = await executeRiffHostTool(request(['quoted', 'om_same_chat']), context(directory, { cliPath: fixture }));
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual(['quoted', 'om_same_chat', '--remote-runner-session-tool']);
  });

  it('routes ask/auth/project/board to host IPC using the frozen turn', async () => {
    const directory = root(), dataDir = join(directory, 'data'), app = 'cli_test', turnId = 'om_current';
    mkdirSync(join(dataDir, '.botmux-cli-pids'), { recursive: true });
    writeFileSync(join(dataDir, '.botmux-cli-pids', String(process.pid)), JSON.stringify({
      sessionId: 'session-1', turnId, procStart: readProcessStartIdentity(process.pid),
    }));
    const bots = join(directory, 'bots.json');
    writeFileSync(bots, JSON.stringify([{ larkAppId: app, larkAppSecret: 'test', cliId: 'riff' }]));
    seedPersistedSessionRows(dataDir, app, { 'session-1': {
      sessionId: 'session-1', larkAppId: app, status: 'active', pid: process.pid, cliId: 'riff', backendType: 'riff',
      chatId: 'oc_test', rootMessageId: 'om_root', chatType: 'group', scope: 'chat', workingDir: directory,
    } });
    const observed: Array<{ path: string; body: any }> = [];
    const ipc = createServer(async (req, res) => {
      if (req.method !== 'POST') { res.writeHead(405); res.end(); return; }
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      let body: any;
      try { body = JSON.parse(Buffer.concat(chunks).toString()); }
      catch { res.writeHead(400); res.end(); return; }
      observed.push({ path: req.url!, body });
      const response = req.url === '/api/asks'
        ? { kind: 'answered', answers: [['yes']], by: 'ou_requester' }
        : req.url?.endsWith('/auth-status') ? { ok: true, status: 'ready' }
          : req.url?.endsWith('/project') ? { ok: true, project: { title: 'host project' } }
            : { ok: true, items: [] };
      res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(response));
    });
    servers.push(ipc);
    await new Promise<void>(r => ipc.listen(0, '127.0.0.1', r));
    mkdirSync(join(dataDir, 'dashboard-daemons'));
    writeFileSync(join(dataDir, 'dashboard-daemons', `${app}.json`), JSON.stringify({
      larkAppId: app, ipcPort: (ipc.address() as { port: number }).port, lastHeartbeat: Date.now(),
    }));
    const env = { ...testHostEnv(), BOTMUX_LARK_TOOL_BINDING: undefined, BOTS_CONFIG: bots, BOTMUX_LARK_APP_ID: app, BOTMUX_CHAT_ID: 'oc_test',
      BOTMUX_SESSION_SCOPE: 'chat', BOTMUX_ROOT_MESSAGE_ID: '',
      ...(isBunRuntime() ? {} : { NODE_OPTIONS: `--import=${createRequire(import.meta.url).resolve('tsx')}` }) };
    const gateway = new RiffHostTools();
    const binding = gateway.bind(await listen(gateway), context(dataDir, { turnId, env,
      cliPath: fileURLToPath(new URL('./fixtures/send-reply-card-capture.ts', import.meta.url)) }));
    for (const [index, argv] of [
      ['ask', 'buttons', '--options', 'yes,no', 'question'],
      ['auth', 'wait', '--request-id', 'request-1', '--json'],
      ['project', 'status'], ['board', 'list', '--json'],
    ].entries()) {
      const result = await callRiffHostTool(binding, request(argv, `operation-ipc-${index}`));
      expect(result.exitCode, result.stderr).toBe(0);
    }
    expect(observed.find(r => r.path === '/api/asks')?.body).toMatchObject({ sessionId: 'session-1', originTurnId: turnId, larkAppId: app, chatId: 'oc_test' });
    expect(observed.map(r => r.path)).toEqual(expect.arrayContaining([
      '/api/sessions/session-1/auth-status', '/api/sessions/session-1/project', '/api/sessions/session-1/decision-board',
    ]));
  }, 30_000);

  it('executes with the owning worker as its marker ancestor and private upload copies', async () => {
    const dataDir = root(), fixture = join(dataDir, 'fixture.mjs');
    mkdirSync(join(dataDir, '.botmux-cli-pids'));
    writeFileSync(join(dataDir, '.botmux-cli-pids', String(process.pid)), JSON.stringify({ sessionId: 'session-1', turnId: 'turn-1' }));
    writeFileSync(fixture, `import fs from 'node:fs'; import path from 'node:path';
      const argv=process.argv.slice(2), i=argv.indexOf('--content-file');
      const marker=JSON.parse(fs.readFileSync(path.join(process.env.SESSION_DATA_DIR,'.botmux-cli-pids',String(process.ppid)),'utf8'));
      console.log(JSON.stringify({argv, content:fs.readFileSync(argv[i+1],'utf8'), marker,
        session:process.env.BOTMUX_SESSION_ID, turn:process.env.BOTMUX_TURN_ID, bridge:process.env.BOTMUX_RIFF_HOST_BINDING ?? null}));`);
    const result = await executeRiffHostTool({ ...request(['send', '--content-file', 'riff-upload:0', '--no-mention']),
      files: [{ name: 'body.md', dataBase64: Buffer.from('content').toString('base64') }] },
    context(dataDir, { cliPath: fixture, env: { ...testHostEnv(), BOTMUX_RIFF_HOST_BINDING: 'untrusted' } }));
    expect(result.exitCode).toBe(0);
    const observed = JSON.parse(result.stdout);
    expect(observed).toMatchObject({ content: 'content', session: 'session-1', turn: 'turn-1', bridge: null,
      marker: { sessionId: 'session-1', turnId: 'turn-1' } });
    expect(observed.argv[2]).not.toBe('riff-upload:0');
  });

  it('runs once for concurrent/replayed requests and returns the original result after gateway replacement', async () => {
    let complete!: () => void;
    const gate = new Promise<void>(r => { complete = r; });
    const execute = vi.fn(async () => { await gate; return { exitCode: 0, stdout: 'registered-on-host', stderr: '' }; });
    const gateway = new RiffHostTools(execute), ctx = context();
    const binding = gateway.bind(await listen(gateway), ctx);
    expect((await post(binding)).status).toBe(202);
    expect((await post(binding)).status).toBe(202);
    expect(execute).toHaveBeenCalledTimes(1);
    const conflict = await post(binding, request(['project', 'close']));
    expect(conflict.status).toBe(409);
    complete();
    const result = await callRiffHostTool(binding, request());
    expect(result.stdout).toBe('registered-on-host');
    const replacement = new RiffHostTools(execute);
    const next = replacement.bind(await listen(replacement), ctx);
    expect((await callRiffHostTool(next, request())).stdout).toBe('registered-on-host');
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('rejects a stale turn, a rotated token and a terminal/view token without executing', async () => {
    const execute = vi.fn(), gateway = new RiffHostTools(execute);
    let current = true;
    const url = await listen(gateway), ctx = context(undefined, { isCurrent: () => current });
    const old = gateway.bind(url, ctx);
    gateway.bind(url, { ...ctx, turnId: 'turn-2' });
    expect((await post(old)).status).toBe(403);
    expect((await post({ ...old, token: 'x'.repeat(43) })).status).toBe(403);
    current = false;
    expect((await post(old)).status).toBe(403);
    expect(execute).not.toHaveBeenCalled();
  });

  it('persists an unknown receipt before execution and never re-executes after a crash', async () => {
    const execute = vi.fn(() => new Promise<never>(() => {}));
    const gateway = new RiffHostTools(execute), ctx = context();
    const binding = gateway.bind(await listen(gateway), ctx);
    await post(binding);
    const replacement = new RiffHostTools(vi.fn());
    const next = replacement.bind(await listen(replacement), ctx);
    expect((await post(next)).status).toBe(409);
  });

  it('reconciles a lost POST response by GET without sending the command twice', async () => {
    const fetcher = vi.fn().mockRejectedValueOnce(new Error('connection reset'))
      .mockResolvedValueOnce(Response.json({ state: 'completed', result: { exitCode: 0, stdout: 'ok', stderr: '' } }));
    const result = await callRiffHostTool({ url: 'http://localhost/host', token: 'token', sessionId: 's', turnId: 't' }, request(), fetcher);
    expect(result.stdout).toBe('ok');
    expect(fetcher.mock.calls.map(c => c[1].method)).toEqual(['POST', 'GET']);
  });

  it('restores quoted attachments without corrupting JSON or replacing unrelated text', () => {
    const placeholder = 'riff-attachment:0';
    const result = restoreRiffHostAttachments({ exitCode: 0, stderr: '',
      stdout: JSON.stringify({ content: placeholder, attachments: [{ path: placeholder }] }),
      attachments: [{ placeholder, name: 'quoted"file.txt', type: 'file', dataBase64: Buffer.from('quoted bytes').toString('base64') }],
    });
    const parsed = JSON.parse(result.stdout);
    roots.push(join(parsed.attachments[0].path, '..'));
    expect(parsed.content).toBe(placeholder);
    expect(readFileSync(parsed.attachments[0].path, 'utf8')).toBe('quoted bytes');
  });

  function quotedFixture(sizes: number[]): { ctx: RiffHostContext; stdout: string; paths: string[] } {
    const dataDir = root(), attachmentDir = join(dataDir, 'attachments');
    mkdirSync(attachmentDir);
    const paths = sizes.map((size, index) => {
      const path = join(attachmentDir, `image-${index}.png`);
      writeFileSync(path, '');
      truncateSync(path, size);
      return path;
    });
    const stdout = JSON.stringify({ attachments: paths.map((path, index) => ({
      path, name: `image-${index}.png`, type: 'image',
    })) });
    const fixture = join(dataDir, 'quoted.mjs');
    writeFileSync(fixture, `process.stdout.write(${JSON.stringify(stdout)});`);
    return { ctx: context(dataDir, { cliPath: fixture }), stdout, paths };
  }

  it('transfers a multi-megabyte image through Riff while retaining the Remote Runner limit', async () => {
    const { ctx, stdout, paths } = quotedFixture([3_644_784]);
    writeFileSync(paths[0]!, Buffer.alloc(3_644_784, 0xa5));
    expect(() => quotedAttachments(stdout, { SESSION_DATA_DIR: ctx.dataDir }))
      .toThrow(QuotedAttachmentLimitError);
    const gateway = new RiffHostTools();
    const binding = gateway.bind(await listen(gateway), ctx);
    const result = await callRiffHostTool(binding, request(['quoted', 'om_image']));
    expect(result.exitCode, result.stderr).toBe(0);
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(RIFF_HOST_MAX_BYTES);
    expect(result.stdout).not.toContain(ctx.dataDir);
    const restored = JSON.parse(restoreRiffHostAttachments(result).stdout);
    roots.push(join(restored.attachments[0].path, '..'));
    expect(readFileSync(restored.attachments[0].path)).toEqual(readFileSync(paths[0]!));
  });

  it.each(['single', 'aggregate'])('accepts the exact %s byte limit within the HTTP response budget', async mode => {
    const sizes = mode === 'single' ? [RIFF_HOST_MAX_ATTACHMENT_BYTES]
      : [RIFF_HOST_MAX_ATTACHMENT_BYTES / 2, RIFF_HOST_MAX_ATTACHMENT_BYTES / 2];
    const { ctx } = quotedFixture(sizes);
    const gateway = new RiffHostTools();
    const binding = gateway.bind(await listen(gateway), ctx);
    const result = await callRiffHostTool(binding, request(['quoted', 'om_boundary']));
    expect(result.exitCode, result.stderr).toBe(0);
    expect(result.attachments?.map(item => Buffer.from(item.dataBase64, 'base64').length)).toEqual(sizes);
    expect(Buffer.byteLength(JSON.stringify({ state: 'completed', result }))).toBeLessThan(RIFF_HOST_MAX_BYTES);
    expect(result.stdout).not.toContain(ctx.dataDir);
  }, 30_000);

  it.each(['single', 'aggregate'])('reports byte counts for %s attachment overflow', async mode => {
    const sizes = mode === 'single' ? [RIFF_HOST_MAX_ATTACHMENT_BYTES + 1]
      : [RIFF_HOST_MAX_ATTACHMENT_BYTES / 2, RIFF_HOST_MAX_ATTACHMENT_BYTES / 2 + 1];
    const { ctx } = quotedFixture(sizes);
    const result = await executeRiffHostTool(request(['quoted', 'om_large']), ctx);
    expect(result).toMatchObject({ exitCode: 1, stdout: '' });
    expect(result.attachments).toBeUndefined();
    expect(result.stderr).toContain('riff_host_attachment_too_large');
    expect(result.stderr).toContain(`${sizes.reduce((sum, size) => sum + size, 0)} bytes`);
    expect(result.stderr).toContain(`${RIFF_HOST_MAX_ATTACHMENT_BYTES} bytes`);
    expect(result.stderr).not.toContain(ctx.dataDir);
  });

  it('reports missing attachment files without exposing host paths', async () => {
    const { ctx, paths } = quotedFixture([1]);
    rmSync(paths[0]!);
    const result = await executeRiffHostTool(request(['quoted', 'om_missing']), ctx);
    expect(result).toMatchObject({ exitCode: 1, stdout: '', stderr: 'riff_host_attachment_read_failed: ENOENT' });
    expect(result.attachments).toBeUndefined();
  });

  it.each(['file-symlink', 'root-symlink', 'outside-root', 'directory'])('retains attachment path validation for %s', async mode => {
    const { ctx, paths } = quotedFixture([1]);
    const outside = join(root(), 'outside.png');
    writeFileSync(outside, 'private-host-content');
    if (mode === 'root-symlink') {
      const attachmentRoot = join(ctx.dataDir, 'attachments');
      const movedRoot = join(ctx.dataDir, 'moved-attachments');
      renameSync(attachmentRoot, movedRoot);
      symlinkSync(movedRoot, attachmentRoot, 'junction');
    } else if (mode === 'outside-root') {
      writeFileSync(join(ctx.dataDir, 'quoted.mjs'), `process.stdout.write(${JSON.stringify(JSON.stringify({
        attachments: [{ path: outside, name: 'outside.png', type: 'image' }],
      }))});`);
    } else {
      rmSync(paths[0]!);
      if (mode === 'file-symlink') symlinkSync(outside, paths[0]!);
      else mkdirSync(paths[0]!);
    }
    const result = await executeRiffHostTool(request(['quoted', 'om_unsafe']), ctx);
    expect(result).toEqual({ exitCode: 1, stdout: '', stderr: 'riff_host_attachment_invalid' });
    expect(JSON.stringify(result)).not.toContain(outside);
    expect(JSON.stringify(result)).not.toContain('private-host-content');
  });

  it('keeps attachment count limits independent of the larger byte budget', async () => {
    const { ctx } = quotedFixture(Array(9).fill(1));
    expect(await executeRiffHostTool(request(['quoted', 'om_many']), ctx)).toEqual({ exitCode: 1, stdout: '',
      stderr: 'riff_host_attachment_too_many: 9 > 8; request fewer message ids or add --no-download' });
  });

  it.each(['plain text', '{broken json', '{"content":"no images"}', '{"attachments":[]}'])('preserves quoted output without attachments: %s', async stdout => {
    const { ctx } = quotedFixture([]);
    writeFileSync(join(ctx.dataDir, 'quoted.mjs'), `process.stdout.write(${JSON.stringify(stdout)});`);
    expect(await executeRiffHostTool(request(['quoted', 'om_text']), ctx))
      .toEqual({ exitCode: 0, stdout, stderr: '' });
  });

  it('admits evidence-retrieval history filters and quoted --no-download while refusing unknown flags', () => {
    expect(() => parseRiffHostRequest(request([
      'history', '--view', 'index', '--query', 'queue', '--type', 'text,interactive',
      '--since', '2026-11-14T00:00:00+08:00', '--until', '2026-11-15T00:00:00+08:00', '--limit', '50',
    ]))).not.toThrow();
    expect(() => parseRiffHostRequest(request(['quoted', 'om_one', 'om_two', '--no-download', '--raw']))).not.toThrow();
    expect(() => parseRiffHostRequest(request(['history', '--bogus']))).toThrow('riff_host_flag_unsupported');
    expect(() => parseRiffHostRequest(request(['quoted', 'om_one', '--bogus']))).toThrow('riff_host_flag_unsupported');
  });

  it('accepts board history --receipt at the shared Riff whitelist and host parse boundary', () => {
    // PR #4113 给 board history 增加 --receipt；Riff 会话在 cli.ts 提前改走宿主工具网关，
    // 客户端 prepareRiffHostRequest 与宿主 parseRiffHostRequest 共用 riffHostFileArguments
    // 里的 SPECS 白名单。白名单漏项会让 Riff 管家在到达 board parser 之前就被拒。
    const argv = ['board', 'history', '5', '已报 owner', '--receipt'];
    expect(riffHostFileArguments(argv)).toEqual([]);
    const parsed = parseRiffHostRequest(request(argv, 'operation-receipt-1'));
    expect(parsed.argv).toEqual(argv);
    // 布尔 flag 不接受内联值，与 board parser 的「--receipt 不接受值」一致
    expect(() => riffHostFileArguments(['board', 'history', '5', '已报', '--receipt=false']))
      .toThrow('riff_host_invalid_flag');
    // 同族未知 flag 仍被拒
    expect(() => riffHostFileArguments(['board', 'history', '5', 'x', '--receipt-now']))
      .toThrow('riff_host_flag_unsupported:--receipt-now');
  });

  it('packs nested attachments from batch quoted envelopes and keeps host paths out of stdout', () => {
    const dataDir = root();
    const attachmentDir = join(dataDir, 'attachments');
    mkdirSync(attachmentDir);
    const first = join(attachmentDir, 'a.txt');
    const second = join(attachmentDir, 'b.png');
    writeFileSync(first, 'alpha');
    writeFileSync(second, 'beta');
    const stdout = JSON.stringify({
      sessionId: 'session-1',
      messages: [
        { messageId: 'om_one', attachments: [{ path: first, name: 'a.txt', type: 'file' }] },
        { messageId: 'om_two', attachments: [{ path: second, name: 'b.png', type: 'image' }] },
      ],
      errors: [], requestedCount: 2, total: 2, incomplete: false,
    });
    const packaged = quotedAttachments(stdout, { SESSION_DATA_DIR: dataDir });
    expect(packaged.attachments).toHaveLength(2);
    expect(packaged.attachments?.map(item => item.placeholder)).toEqual([
      'botmux-session-tool://attachment/0',
      'botmux-session-tool://attachment/1',
    ]);
    const rewritten = JSON.parse(packaged.stdout);
    expect(rewritten.messages[0].attachments[0].path).toBe(packaged.attachments![0]!.placeholder);
    expect(rewritten.messages[1].attachments[0].path).toBe(packaged.attachments![1]!.placeholder);
    expect(packaged.stdout).not.toContain(dataDir);
  });

  it('rejects an unknown attachment kind even when the file exists', () => {
    const { ctx, paths } = quotedFixture([1]);
    const stdout = JSON.stringify({ attachments: [{ path: paths[0], name: 'audio.mp3', type: 'audio' }] });
    expect(() => quotedAttachments(stdout, { SESSION_DATA_DIR: ctx.dataDir })).toThrow('invalid attachment');
  });

  it('rejects batch attachments outside the attachment root and caps the count across messages', () => {
    const dataDir = root();
    const attachmentDir = join(dataDir, 'attachments');
    mkdirSync(attachmentDir);
    const outside = join(dataDir, 'secret.txt');
    writeFileSync(outside, 'no');
    const escapeStdout = JSON.stringify({
      messages: [{ messageId: 'om_one', attachments: [{ path: outside, name: 'secret.txt', type: 'file' }] }],
    });
    expect(() => quotedAttachments(escapeStdout, { SESSION_DATA_DIR: dataDir }))
      .toThrow('escaped the BotMux attachment root');

    const items = Array.from({ length: 9 }, (_, index) => {
      const path = join(attachmentDir, `f-${index}.txt`);
      writeFileSync(path, 'x');
      return { path, name: `f-${index}.txt`, type: 'file' as const };
    });
    const overCapStdout = JSON.stringify({
      messages: [
        { messageId: 'om_one', attachments: items.slice(0, 4) },
        { messageId: 'om_two', attachments: items.slice(4) },
      ],
    });
    expect(() => quotedAttachments(overCapStdout, { SESSION_DATA_DIR: dataDir }))
      .toThrow('more than 8 attachments');
  });

  function batchQuotedFixture(exitCode: number) {
    const dataDir = root(), attachmentDir = join(dataDir, 'attachments', 'cli_app', 'om_one');
    mkdirSync(attachmentDir, { recursive: true });
    const hostPath = join(attachmentDir, 'chart.png');
    writeFileSync(hostPath, 'chart bytes');
    const videoPath = join(attachmentDir, 'clip.mp4');
    writeFileSync(videoPath, Buffer.from([255, 0, 42]));
    // Same envelope cmdQuoted prints for several ids: per-id errors exit 1.
    const stdout = JSON.stringify({
      sessionId: 'session-1',
      messages: [{ messageId: 'om_one', attachments: [
        { path: hostPath, name: 'chart.png', type: 'image' },
        { path: videoPath, name: 'clip.mp4', type: 'video' },
      ] }],
      errors: exitCode ? [{ messageId: 'om_gone', error: 'not found' }] : [],
      requestedCount: 2, total: 1, incomplete: exitCode !== 0,
    });
    writeFileSync(join(dataDir, 'quoted.mjs'), `process.stdout.write(${JSON.stringify(stdout)}); process.exitCode = ${exitCode};`);
    return { ctx: context(dataDir, { cliPath: join(dataDir, 'quoted.mjs') }), dataDir };
  }

  it.each([0, 1])('restores batch quoted attachments into sandbox files end to end (exit %i)', async exitCode => {
    const { ctx, dataDir } = batchQuotedFixture(exitCode);
    const gateway = new RiffHostTools();
    const binding = gateway.bind(await listen(gateway), ctx);
    const wire = await callRiffHostTool(binding, request(['quoted', 'om_one', 'om_gone']));
    expect(wire.exitCode).toBe(exitCode);
    expect(wire.stdout).not.toContain(dataDir);
    const restored = JSON.parse(restoreRiffHostAttachments(wire).stdout);
    const path = restored.messages[0].attachments[0].path as string;
    expect(path).not.toContain('botmux-session-tool://');
    roots.push(join(path, '..'));
    expect(readFileSync(path, 'utf8')).toBe('chart bytes');
    const clip = restored.messages[0].attachments[1];
    expect(clip).toMatchObject({ name: 'clip.mp4', type: 'video' });
    expect(readFileSync(clip.path)).toEqual(Buffer.from([255, 0, 42]));
    expect(restored.errors).toEqual(exitCode ? [{ messageId: 'om_gone', error: 'not found' }] : []);
  });

  it('keeps a single quoted failure unpackaged for every non-zero status', async () => {
    const { ctx, stdout, paths } = quotedFixture([1]);
    rmSync(paths[0]!);
    writeFileSync(join(ctx.dataDir, 'quoted.mjs'), `process.stdout.write(${JSON.stringify(stdout)});
      process.stderr.write('quoted resource unavailable'); process.exitCode = 1;`);
    expect(await executeRiffHostTool(request(['quoted', 'om_failed']), ctx))
      .toEqual({ exitCode: 1, stdout, stderr: 'quoted resource unavailable' });
  });

  it('preserves a failed quoted command instead of replacing its error with packaging failure', async () => {
    const { ctx, stdout, paths } = quotedFixture([1]);
    rmSync(paths[0]!);
    writeFileSync(join(ctx.dataDir, 'quoted.mjs'), `process.stdout.write(${JSON.stringify(stdout)});
      process.stderr.write('quoted resource unavailable'); process.exitCode = 2;`);
    expect(await executeRiffHostTool(request(['quoted', 'om_failed']), ctx))
      .toEqual({ exitCode: 2, stdout, stderr: 'quoted resource unavailable' });
  });

  it('refuses a damaged operation receipt without executing again', async () => {
    const execute = vi.fn(async () => ({ exitCode: 0, stdout: 'ok', stderr: '' }));
    const gateway = new RiffHostTools(execute), ctx = context();
    const binding = gateway.bind(await listen(gateway), ctx);
    await callRiffHostTool(binding, request());
    const directory = join(ctx.dataDir, 'sessions', ctx.sessionId, 'riff-host-operations');
    writeFileSync(join(directory, readdirSync(directory)[0]!), 'null');
    const replay = await post(binding);
    expect(replay.status).toBe(400);
    expect(await replay.json()).toMatchObject({ error: 'riff_host_receipt_unreadable' });
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it('keeps local invocations local and refuses a missing enabled binding', async () => {
    expect(await maybeRunRiffHostTool(['project', 'status'], async () => '', {})).toBe(false);
    await expect(maybeRunRiffHostTool(['project', 'status'], async () => '', {
      BOTMUX_SESSION_ID: 'session-1', BOTMUX_RIFF_HOST_TOOLS: '1', SESSION_DATA_DIR: root(),
    })).rejects.toThrow(/^riff_host_binding_missing: run this turn's <botmux_host_tools> bootstrap/);
  });

  it('does not activate an old binding without this invocation explicitly enabling host tools', async () => {
    const env = { BOTMUX_SESSION_ID: 'session-1', SESSION_DATA_DIR: root() };
    const binding = { sessionId: 'session-1', turnId: 'turn', token: 'a'.repeat(43), url: 'http://127.0.0.1:1/api/riff-host-tools' };
    installRiffHostBinding(Buffer.from(JSON.stringify(binding)).toString('base64url'), env);
    expect(await maybeRunRiffHostTool(['project', 'status'], async () => '', env)).toBe(false);
    expect(await maybeRunRiffHostTool(['project', 'status'], async () => '', { ...env, BOTMUX_RIFF_HOST_TOOLS: '0' })).toBe(false);
  });

  it('installs a binding only for its own app-injected session', () => {
    const env = { BOTMUX_SESSION_ID: 'session-1', SESSION_DATA_DIR: root() };
    const b = { sessionId: 'other', turnId: 'turn', token: 'a'.repeat(43), url: 'http://localhost/api/riff-host-tools' };
    expect(() => installRiffHostBinding(Buffer.from(JSON.stringify(b)).toString('base64url'), env)).toThrow();
    b.sessionId = 'session-1';
    installRiffHostBinding(Buffer.from(JSON.stringify(b)).toString('base64url'), env);
    const dir = join(env.SESSION_DATA_DIR, 'riff-host-bindings');
    expect(JSON.parse(readFileSync(join(dir, readdirSync(dir)[0]!), 'utf8'))).toEqual(b);
  });
});

describe('Riff host client failure reporting', () => {
  const token = 'T'.repeat(43);
  const binding = (url: string): RiffHostBinding => ({ url, token, sessionId: 'session-1', turnId: 'turn-1' });
  /** A stand-in for whatever answers at the configured endpoint (gateway or worker).
   * Only requests carrying this test's token are answered and recorded, so a
   * stray client hitting a reused loopback port cannot skew the counts. */
  async function endpoint(answer: (req: { method?: string; url?: string }) => { status: number; body?: string; type?: string }) {
    const seen: string[] = [], foreign: string[] = [];
    const s = createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        if (req.headers['x-riff-host-token'] !== token) {
          foreign.push(`${req.method} ${req.url}`);
          res.writeHead(403); res.end(); return;
        }
        seen.push(req.method!);
        const { status, body, type = 'text/plain' } = answer(req);
        res.writeHead(status, { 'content-type': type });
        res.end(body);
      });
    });
    servers.push(s);
    await new Promise<void>(resolve => s.listen(0, '127.0.0.1', resolve));
    return { url: `http://127.0.0.1:${(s.address() as { port: number }).port}${RIFF_HOST_TOOLS_ROUTE}`, seen, foreign };
  }
  const failure = (promise: Promise<unknown>) => promise.then(() => { throw new Error('expected a failure'); }, (e: Error) => e.message);

  it('reports a plain-text gateway 502 by status and body, with the endpoint configuration to check', async () => {
    const gateway = await endpoint(() => ({ status: 502, body: 'Bad Gateway' }));
    const message = await failure(callRiffHostTool(binding(gateway.url), request()));
    expect(message).toMatch(/^riff_host_http_502: Bad Gateway — /);
    expect(message).toContain('riff.hostToolsUrl');
    expect(message).not.toContain('JSON');
    // An HTTP answer is definitive: no GET reconciliation, the command was not resent.
    expect(gateway.seen, `foreign: ${gateway.foreign.join(', ')}`).toEqual(['POST']);
  });

  it.each([502, 204])('reports an empty %i answer instead of a parse error or a crash', async status => {
    const gateway = await endpoint(() => ({ status }));
    const message = await failure(callRiffHostTool(binding(gateway.url), request()));
    const head = status === 502 ? 'riff_host_http_502' : 'riff_host_response_invalid (HTTP 204)';
    expect(message.startsWith(`${head}: <empty body> — `), message).toBe(true);
    expect(message).toContain('riff.hostToolsUrl');
  });

  it('reports a non-JSON 200 page as an invalid response from something other than the worker', async () => {
    const gateway = await endpoint(() => ({ status: 200, type: 'text/html', body: '<!doctype html><html><head><title>Sign in</title></head><body>Login required</body></html>' }));
    const message = await failure(callRiffHostTool(binding(gateway.url), request()));
    expect(message).toMatch(/^riff_host_response_invalid \(HTTP 200\): Sign in Login required — /);
    expect(message).toContain('riff.hostToolsUrl');
  });

  it('masks the token, strips control characters and markup, and truncates a gateway page', async () => {
    const page = `<html>\r\n<head><title>502 Bad Gateway</title></head>\r\n<body>x-riff-host-token: ${token}\u0007\u202e\u001b[31m ${'filler '.repeat(200)}</body></html>`;
    const message = await failure(callRiffHostTool(binding('http://gateway.example/api/riff-host-tools'), request(),
      async () => new Response(page, { status: 502 })));
    const excerpt = message.slice('riff_host_http_502: '.length, message.indexOf(' — '));
    expect(excerpt.startsWith('502 Bad Gateway x-riff-host-token: ***'), excerpt).toBe(true);
    expect(message).not.toContain(token);
    expect(message).not.toMatch(/[\u0000-\u001f\u007f\u202e]/);
    expect(excerpt.endsWith('…')).toBe(true);
    expect(Array.from(excerpt).length).toBeLessThanOrEqual(121);
  });

  it('keeps worker JSON errors as worker errors with their HTTP status and no reachability hint', async () => {
    const gateway = new RiffHostTools(vi.fn()), url = await listen(gateway), ctx = context();
    const old = gateway.bind(url, ctx);
    gateway.bind(url, { ...ctx, turnId: 'turn-2' });
    const message = await failure(callRiffHostTool(old, request()));
    expect(message).toBe('riff_host_http_403: riff_host_turn_unavailable');
  });

  it('treats a JSON body on a gateway status as a gateway answer', async () => {
    const message = await failure(callRiffHostTool(binding('http://gateway.example/api/riff-host-tools'), request(),
      async () => Response.json({ error: 'no healthy upstream' }, { status: 503 })));
    expect(message).toMatch(/^riff_host_http_503: \{"error":"no healthy upstream"\} — /);
    expect(message).toContain('riff.hostToolsUrl');
  });

  it('names the transport error code without the private address when the endpoint never answers', async () => {
    // The transport is injected instead of probing a closed ephemeral port: a
    // port that was just released can be re-bound by a concurrent process before
    // the client connects, which turned this case into a 404 from a stranger
    // server instead of ECONNREFUSED (flaky on busy CI shards). The error shape
    // mirrors what node:http hands the client for a refused loopback connect.
    const port = 61234;
    const refused = async (): Promise<RiffHostHttpResponse> => {
      throw Object.assign(new Error(`connect ECONNREFUSED 127.0.0.1:${port}`), { code: 'ECONNREFUSED' });
    };
    const message = await failure(callRiffHostTool(binding(`http://127.0.0.1:${port}/api/riff-host-tools`), request(), refused));
    expect(message).toMatch(/^riff_host_transport_unknown \(ECONNREFUSED\); do not repeat automatically — /);
    expect(message).toContain('riff.hostToolsUrl');
    expect(message).not.toContain(String(port));
  });

  it('keeps the code of a real transport failure and hides the address', async () => {
    // The injected case above pins the classification; this one runs the real
    // client, so the code must survive its own error path. The listener stays
    // bound for the whole case (no released port another process could take)
    // and drops each connection after reading the request.
    const dropped: string[] = [];
    const s = createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        if (req.headers['x-riff-host-token'] === token) dropped.push(req.method!);
        res.socket?.destroy();
      });
    });
    servers.push(s);
    await new Promise<void>(resolve => s.listen(0, '127.0.0.1', resolve));
    const port = (s.address() as { port: number }).port;
    const message = await failure(callRiffHostTool(binding(`http://127.0.0.1:${port}${RIFF_HOST_TOOLS_ROUTE}`), request()));
    expect(message).toMatch(/^riff_host_transport_unknown \(ECONNRESET\); do not repeat automatically — /);
    expect(message).toContain('riff.hostToolsUrl');
    expect(message).not.toContain(String(port));
    // The command went out once; the retries only asked for its outcome.
    expect(dropped).toEqual(['POST', 'GET', 'GET']);
  });

  it('still completes a normal running → completed exchange through the direct client', async () => {
    let polls = 0;
    const worker = await endpoint(req => req.method === 'POST'
      ? { status: 202, type: 'application/json', body: JSON.stringify({ state: 'running' }) }
      : ++polls < 2 ? { status: 202, type: 'application/json', body: JSON.stringify({ state: 'running' }) }
        : { status: 200, type: 'application/json', body: JSON.stringify({ state: 'completed', result: { exitCode: 0, stdout: 'sent', stderr: '' } }) });
    expect(await callRiffHostTool(binding(worker.url), request())).toEqual({ exitCode: 0, stdout: 'sent', stderr: '' });
    expect(worker.seen, `foreign: ${worker.foreign.join(', ')}`).toEqual(['POST', 'GET', 'GET']);
  });
});
