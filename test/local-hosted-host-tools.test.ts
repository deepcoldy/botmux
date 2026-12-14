import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startOutboxWatcher } from '../src/adapters/backend/sandbox.js';
import { createLocalHostedHostToolServer } from '../src/services/local-hosted-host-tools.js';
import {
  LOCAL_HOST_TOOLS_BINDING_FILE, RiffHostTools,
  riffHostFileArguments, type RiffHostBinding,
} from '../src/services/riff-host-tools.js';
import {
  callRiffHostTool, localHostedHostToolDisposition, maybeRunRiffHostTool, prepareRiffHostRequest,
} from '../src/cli/riff-host-tools.js';

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function localEnv(): NodeJS.ProcessEnv {
  return {
    BOTMUX_SESSION_ID: 'session-local', BOTMUX_READ_ISOLATION: '1', BOTMUX_LARK_HOSTED: '1',
    BOTMUX_SEND_RELAY: '/tmp/local-hosted-outbox',
  };
}

describe('local hosted host-tool command boundary', () => {
  it.each([
    ['send', ['send', 'hello'], 'local'],
    ['history', ['history'], 'local'],
    ['tabs', ['tabs', 'list'], 'relay'],
    ['top notice', ['top-notice', 'set'], 'relay'],
    ['card stream', ['card', 'stream', 'write'], 'relay'],
    ['report', ['report', 'done'], 'relay'],
    ['bots list', ['bots', 'list'], 'relay'],
    ['chat create', ['chat', 'create'], 'relay'],
    ['workflow run', ['workflow', 'run', 'example'], 'relay'],
    ['bots invite', ['bots', 'invite'], 'reject'],
    ['chat rename', ['chat', 'rename'], 'reject'],
    ['create group', ['create-group'], 'reject'],
    ['workflow save', ['workflow', 'save'], 'reject'],
    ['realtime speak', ['vc-agent', 'speak'], 'reject'],
    ['long VC polling', ['vc-agent', 'poll'], 'reject'],
    ['dedicated VC receipt', ['vc-agent', 'request-output'], 'local'],
    ['unrelated local command', ['status'], 'local'],
  ] as const)('classifies %s without widening the surface', (_name, argv, expected) => {
    expect(localHostedHostToolDisposition([...argv], localEnv())).toBe(expected);
  });

  it('leaves direct/non-isolated commands on their existing path', () => {
    expect(localHostedHostToolDisposition(['tabs', 'list'], { ...localEnv(), BOTMUX_LARK_HOSTED: undefined })).toBe('local');
    expect(localHostedHostToolDisposition(['tabs', 'list'], { ...localEnv(), BOTMUX_READ_ISOLATION: undefined })).toBe('local');
  });

  it('fails unsupported management commands clearly before reading a binding', async () => {
    await expect(maybeRunRiffHostTool(['bots', 'invite'], async () => '', localEnv()))
      .rejects.toThrow('hosted_sandbox_command_unsupported:bots invite');
    await expect(maybeRunRiffHostTool(['send', 'hello'], async () => '', localEnv())).resolves.toBe(false);
    await expect(maybeRunRiffHostTool(['status'], async () => '', localEnv())).resolves.toBe(false);
    await expect(maybeRunRiffHostTool(['tabs', 'list'], async () => '', localEnv()))
      .rejects.toThrow('hosted_sandbox_binding_unavailable');
  });

  it('uploads report files by content and rejects unsupported composite output paths', async () => {
    const root = mkdtempSync(join(tmpdir(), 'local-hosted-report-'));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const content = join(root, 'report.md');
    writeFileSync(content, 'completed');
    const request = await prepareRiffHostRequest(['report', '--content-file', content], async () => '');
    expect(request.files?.[0]?.dataBase64).toBe(Buffer.from('completed').toString('base64'));
    expect(request.argv[2]).not.toBe(content);
    expect(riffHostFileArguments(['report', '--result-file', 'result.json'])).toEqual([2]);
    expect(() => riffHostFileArguments(['report', '--output', 'artifact=./output.txt']))
      .toThrow('riff_host_flag_unsupported:--output');
  });
});

describe('local hosted Unix-socket transport', () => {
  it('uses durable receipts across replay and rejects an old-turn capability', async () => {
    const root = mkdtempSync(join(tmpdir(), 'local-hosted-tools-'));
    const outbox = join(root, 'outbox'), dataDir = join(root, 'data');
    const bindingPath = join(outbox, LOCAL_HOST_TOOLS_BINDING_FILE);
    mkdirSync(outbox, { recursive: true, mode: 0o700 });
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    let executions = 0;
    const tools = new RiffHostTools(async (request, ctx) => {
      executions++;
      return { exitCode: 0, stdout: JSON.stringify({ argv: request.argv, sessionId: ctx.sessionId, turnId: ctx.turnId }), stderr: '' };
    });
    let turnId = 'turn-one';
    const local = createLocalHostedHostToolServer(tools, {
      outbox, dataDir, sessionId: 'session-local', appId: 'cli_hosted', chatId: 'oc_session', workingDir: root,
      env: {}, authority: () => ({ turnId }), isCurrent: expected => turnId === expected,
    });
    local.refresh();
    const socketPath = local.hostToolServer.socketPath;
    const readBinding = (): RiffHostBinding => JSON.parse(readFileSync(bindingPath, 'utf8'));
    let binding = readBinding();
    const initialToken = binding.token;
    local.refresh();
    expect(readBinding().token).toBe(initialToken);
    const stop = startOutboxWatcher(outbox, {}, 'session-local', { hostToolServer: local.hostToolServer });
    cleanups.push(stop);
    for (let i = 0; i < 100 && !existsSync(socketPath); i++) await new Promise(resolve => setTimeout(resolve, 10));
    expect(existsSync(socketPath)).toBe(true);
    expect(JSON.parse(readFileSync(bindingPath, 'utf8')).socketPath).toBe(socketPath);

    const request = { operationId: 'local-operation-1', argv: ['tabs', 'list', '--json'] };
    const first = await callRiffHostTool(binding, request);
    expect(first.exitCode).toBe(0);
    expect(JSON.parse(first.stdout)).toEqual({ argv: request.argv, sessionId: 'session-local', turnId: 'turn-one' });
    expect(await callRiffHostTool(binding, request)).toEqual(first);
    expect(executions).toBe(1);

    turnId = 'turn-two';
    const previous = binding;
    local.refresh();
    binding = readBinding();
    await expect(callRiffHostTool(previous, { operationId: 'local-operation-2', argv: ['tabs', 'list'] }))
      .rejects.toThrow('riff_host_turn_unavailable');
    const current = await callRiffHostTool(binding, { operationId: 'local-operation-2', argv: ['tabs', 'list'] });
    expect(JSON.parse(current.stdout).turnId).toBe('turn-two');
    expect(executions).toBe(2);

    stop();
    expect(existsSync(socketPath)).toBe(false);
    expect(existsSync(bindingPath)).toBe(false);
  });

  it('keeps a successor socket usable when an old watcher closes during overlap', async () => {
    const root = mkdtempSync(join(tmpdir(), 'local-hosted-handover-'));
    const outbox = join(root, 'outbox');
    mkdirSync(outbox, { recursive: true, mode: 0o700 });
    const stops: Array<() => void> = [];
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    cleanups.push(() => { for (const stop of stops.reverse()) stop(); });
    const tools = new RiffHostTools(async () => ({ exitCode: 0, stdout: 'host-ok', stderr: '' }));
    const open = () => {
      const local = createLocalHostedHostToolServer(tools, {
        outbox, dataDir: root, sessionId: 'session-local', appId: 'cli_hosted', chatId: 'oc_session', workingDir: root,
        env: {}, authority: () => ({ turnId: 'turn-current' }), isCurrent: () => true,
      });
      local.refresh();
      const stop = startOutboxWatcher(outbox, {}, 'session-local', { hostToolServer: local.hostToolServer });
      stops.push(stop);
      return local;
    };
    const previous = open();
    for (let i = 0; i < 100 && !existsSync(previous.hostToolServer.socketPath); i++) await new Promise(resolve => setTimeout(resolve, 10));
    const successor = open();
    for (let i = 0; i < 100 && !existsSync(successor.hostToolServer.socketPath); i++) await new Promise(resolve => setTimeout(resolve, 10));
    expect(successor.hostToolServer.socketPath).not.toBe(previous.hostToolServer.socketPath);
    const binding = JSON.parse(readFileSync(join(outbox, LOCAL_HOST_TOOLS_BINDING_FILE), 'utf8')) as RiffHostBinding;
    expect(binding.socketPath).toBe(successor.hostToolServer.socketPath);
    stops.shift()!(); // old owner closes after the successor is already serving
    expect(existsSync(successor.hostToolServer.socketPath)).toBe(true);
    expect(await callRiffHostTool(binding, { operationId: 'handover-operation', argv: ['tabs', 'list'] }))
      .toMatchObject({ exitCode: 0, stdout: 'host-ok' });
  });

  it('does not let stale cleanup remove a successor binding', () => {
    const root = mkdtempSync(join(tmpdir(), 'local-hosted-cleanup-'));
    const outbox = join(root, 'outbox');
    mkdirSync(outbox, { recursive: true, mode: 0o700 });
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const tools = new RiffHostTools(async () => ({ exitCode: 0, stdout: '', stderr: '' }));
    const options = {
      outbox, dataDir: root, sessionId: 'session-local', appId: 'cli_hosted', chatId: 'oc_session', workingDir: root,
      env: {}, authority: () => ({ turnId: 'turn-current' }), isCurrent: () => true,
    };
    const previous = createLocalHostedHostToolServer(tools, options);
    previous.refresh();
    const successor = createLocalHostedHostToolServer(tools, options);
    successor.refresh();
    const bindingPath = join(outbox, LOCAL_HOST_TOOLS_BINDING_FILE);
    const successorToken = JSON.parse(readFileSync(bindingPath, 'utf8')).token;
    previous.hostToolServer.onClose();
    expect(JSON.parse(readFileSync(bindingPath, 'utf8')).token).toBe(successorToken);
    successor.hostToolServer.onClose();
    expect(existsSync(bindingPath)).toBe(false);
  });
});
