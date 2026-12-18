import { afterEach, describe, expect, it } from 'vitest';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { encodeRunnerInput } from '../src/adapters/cli/runner-input.js';
import { RunnerControlDecoder } from '../src/adapters/cli/runner-control-channel.js';
import { normalizeDoubaoCotMarker } from '../src/services/doubao-cot.js';
import { spawnTsScript, tsRunnerPrefix } from './helpers/ts-runner.js';

const roots: string[] = [];
const children = new Set<ChildProcessWithoutNullStreams>();
afterEach(async () => {
  await Promise.all([...children].map(child => {
    if (child.exitCode !== null || child.signalCode) return Promise.resolve();
    const closed = new Promise(resolve => child.once('close', resolve));
    child.kill('SIGTERM');
    return closed;
  }));
  children.clear();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

interface Marker { kind: string; payload: Record<string, any> }
function harness(mode = '') {
  const root = mkdtempSync(join(tmpdir(), 'botmux-doubao-runner-')); roots.push(root);
  const executable = join(root, 'doubao');
  const quote = (value: string): string => `'${value.replace(/'/g, "'\\''")}'`;
  const { command } = tsRunnerPrefix();
  const nativeStderr = join(root, 'native-stderr.log'); writeFileSync(nativeStderr, '');
  writeFileSync(executable, `#!/bin/sh\nexec ${[command, resolve('test/fixtures/fake-doubao-acp.mjs')].map(quote).join(' ')} "$@" 2>>${quote(nativeStderr)}\n`, { mode: 0o700 });
  const log = join(root, 'calls.jsonl'); writeFileSync(log, '');
  const child = spawnTsScript(resolve('src/doubao-runner.ts'), [
    '--doubao-bin', executable, '--permission-mode', 'bypass_permissions', '--cwd', root,
  ], {
    env: { ...process.env, DOUBAO_TEST_LOG: log, DOUBAO_TEST_MODE: mode },
    stdio: ['pipe', 'pipe', 'pipe'],
  }) as ChildProcessWithoutNullStreams;
  children.add(child);
  const markers: Marker[] = [];
  let display = ''; let stderr = '';
  const decoder = new RunnerControlDecoder();
  child.stdout.on('data', (chunk: Buffer) => {
    display += decoder.push(chunk.toString('utf8'), true, body => {
      const split = body.indexOf(':');
      const kind = body.slice(0, split);
      try { markers.push({ kind, payload: JSON.parse(Buffer.from(body.slice(split + 1), 'base64').toString('utf8')) }); }
      catch { /* Malformed markers fail the wait below with their raw output. */ }
    });
  });
  child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
  const calls = () => readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) as Array<Record<string, any>>;
  const waitFor = async (check: () => boolean): Promise<void> => {
    const deadline = Date.now() + 8_000;
    while (!check()) {
      if (Date.now() > deadline || child.exitCode !== null || child.signalCode) {
        throw new Error(`runner condition not met\nstdout=${display}\nstderr=${stderr}\nnative=${readFileSync(nativeStderr, 'utf8')}\nmarkers=${JSON.stringify(markers)}\ncalls=${JSON.stringify(calls())}`);
      }
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  };
  return {
    root, child, markers, calls, waitFor, display: () => display,
    send(turnId: string, dispatchAttempt = 0, content = `prompt ${turnId}`) {
      child.stdin.write(`::botmux-doubao:${encodeRunnerInput(content, undefined, turnId, undefined, undefined, dispatchAttempt)}\r`);
    },
    final(turnId: string) { return markers.find(marker => marker.kind === 'final' && marker.payload.turnId === turnId); },
  };
}

describe('doubao-runner', () => {
  it('keeps one framed runner across turns and emits exact thread/final/CoT identities', async () => {
    const h = harness();
    await h.waitFor(() => h.display().includes('Doubao ACP runner ready.'));
    h.send('turn-one', 4);
    await h.waitFor(() => !!h.final('turn-one'));
    expect(h.final('turn-one')?.payload).toMatchObject({
      content: '中文 clean answer', turnId: 'turn-one', dispatchAttempt: 4,
    });
    expect(h.final('turn-one')?.payload.errorCode).toBeUndefined();
    expect(h.markers.some(marker => marker.kind === 'thread' && marker.payload.threadId === '38450922917357570')).toBe(true);
    const cot = h.markers.filter(marker => marker.kind === 'cot');
    expect(cot.length).toBeGreaterThan(0);
    expect(cot.every(marker => normalizeDoubaoCotMarker('doubao', marker.payload))).toBe(true);
    expect(cot.flatMap(marker => marker.payload.entries).some((entry: any) => entry.kind === 'tool_call' && entry.name === 'Read fixture')).toBe(true);

    h.send('turn-two', 0);
    await h.waitFor(() => !!h.final('turn-two'));
    expect(h.final('turn-two')?.payload.content).toBe('中文 clean answer');
    expect(h.calls().filter(call => call.method === 'session/new')).toHaveLength(1);
    expect(h.calls().filter(call => call.method === 'session/load')).toHaveLength(1);
    expect(h.calls().filter(call => call.method === 'session/load')[0]?.params.sessionId).toBe('38450922917357570');
    expect(new Set(h.calls().filter(call => call.method === 'initialize').map(call => call.pid)).size).toBe(2);
    expect(h.child.exitCode).toBeNull();
  });

  it('cancels only the active turn and processes its successor', async () => {
    const h = harness('hang-once');
    await h.waitFor(() => h.display().includes('Doubao ACP runner ready.'));
    h.send('turn-cancel', 1);
    await h.waitFor(() => h.calls().some(call => call.method === 'session/prompt'));
    h.child.stdin.write('\x03');
    await h.waitFor(() => !!h.final('turn-cancel'));
    expect(h.final('turn-cancel')?.payload).toMatchObject({
      turnId: 'turn-cancel', dispatchAttempt: 1, errorCode: 'cancelled',
    });
    expect(h.calls().some(call => call.method === 'session/cancel')).toBe(true);

    h.send('turn-after-cancel', 2);
    await h.waitFor(() => !!h.final('turn-after-cancel'));
    expect(h.final('turn-after-cancel')?.payload).toMatchObject({
      content: '中文 clean answer', turnId: 'turn-after-cancel', dispatchAttempt: 2,
    });
    expect(h.final('turn-after-cancel')?.payload.errorCode).toBeUndefined();
    expect(h.calls().filter(call => call.method === 'session/load')).toHaveLength(1);
  });

  it('keeps the full answer when a late tool_call_update lands after answer chunks', async () => {
    const h = harness('late-tool-update');
    await h.waitFor(() => h.display().includes('Doubao ACP runner ready.'));
    h.send('turn-late-update');
    await h.waitFor(() => !!h.final('turn-late-update'));
    expect(h.final('turn-late-update')?.payload).toMatchObject({
      content: 'BEFORE|MORE|AFTER', turnId: 'turn-late-update',
    });
    expect(h.final('turn-late-update')?.payload.errorCode).toBeUndefined();
  });
});
