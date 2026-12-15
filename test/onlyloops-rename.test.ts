import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { expect, it } from 'vitest';
import { createOnlyLoopsAdapter } from '../src/adapters/cli/onlyloops.js';
import { RunnerControlDecoder } from '../src/adapters/cli/runner-control-channel.js';
import { encodeRunnerInput } from '../src/adapters/cli/runner-input.js';
import { spawnTsScript } from './helpers/ts-runner.js';

it.each([true, false])('renames only the bound session via an advertised control RPC (supported=%s)', async supported => {
  const dir = mkdtempSync(join(tmpdir(), 'fl-rename-'));
  const log = join(dir, 'rpc.jsonl');
  const bin = join(dir, 'agent.mjs');
  writeFileSync(bin, `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
createInterface({ input: process.stdin }).on('line', line => {
  const { method, params, id } = JSON.parse(line);
  appendFileSync(${JSON.stringify(log)}, line + '\\n');
  const result = method === 'initialize' ? { protocolVersion: 1, agentCapabilities: {
    loadSession: true, sessionCapabilities: ${supported ? '{ title: {} }' : '{}'} } }
    : method === 'session/new' ? { sessionId: 'fl_live' }
    : method === 'session/set_title' ? { title: params.title }
    : { stopReason: 'end_turn' };
  console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));
});`, { mode: 0o755 });
  const child = spawnTsScript(resolve('src/onlyloops-runner.ts'), ['--onlyloops-bin', bin], { stdio: ['pipe','pipe','pipe'] });
  const decoder = new RunnerControlDecoder();
  const frame = createOnlyLoopsAdapter().buildSessionRenameFrame!;
  const title = '示例 title /stop';
  const statuses = new Map<string, string>();
  try {
    await new Promise<void>((done, fail) => {
      child.once('exit', code => fail(new Error(`early exit ${code}`)));
      child.stdout!.setEncoding('utf8').on('data', (chunk: string) => decoder.push(chunk, true, body => {
        const sep = body.indexOf(':');
        const kind = body.slice(0, sep);
        if (kind === 'final') {
          child.stdin!.write(frame(title, 'fl_other', 'stale'));
          child.stdin!.write(frame(title, 'fl_live', 'current'));
        } else if (kind === 'rename_result') {
          const result = JSON.parse(Buffer.from(body.slice(sep + 1), 'base64').toString());
          statuses.set(result.requestId, result.status);
          if (statuses.size === 2) done();
        }
      }));
      child.stdin!.write(`::botmux-onlyloops:${encodeRunnerInput('hello', undefined, 'turn1')}\n`);
    });
    expect(statuses.get('stale')).toBe('unavailable');
    expect(statuses.get('current')).toBe(supported ? 'applied' : 'unavailable');
    const calls = readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    expect(calls.filter(c => c.method === 'session/prompt')).toHaveLength(1);
    expect(calls.filter(c => c.method === 'session/set_title').map(c => c.params))
      .toEqual(supported ? [{ sessionId: 'fl_live', title }] : []);
  } finally {
    child.kill('SIGTERM');
    rmSync(dir, { recursive: true, force: true });
  }
}, 15000);

import { OnlyLoopsRename } from '../src/core/onlyloops-rename.js';

it('holds the latest busy rename through restart until exact restore, without consuming the first input', () => {
  const state = new OnlyLoopsRename();
  const a = { cliSessionId: 'A' };
  state.thread('A', a, 1, true);
  state.queue('old', a);
  state.queue('latest', a);
  state.thread('A', a, 2, false);
  expect(state.take(a, 2)).toBeUndefined();
  state.thread('A', a, 2, true);
  expect(state.take(a, 2)).toEqual({ title: 'latest', id: 'A' });
  expect(state.take(a, 2)).toBeUndefined();
  state.queue('stale', a);
  state.thread('B', a, 2, true);
  expect(state.take({ cliSessionId: 'B' }, 2)).toBeUndefined();
  state.thread('A', { cliSessionId: 'B' }, 2, true);
  expect(state.take(a, 2)).toBeUndefined();
});

it('targets only a fork child and waits for the actual binding', () => {
  const state = new OnlyLoopsRename();
  const parent = { cliSessionId: 'P', forkSession: true };
  state.queue('child', parent);
  state.thread('P', parent, 1, false);
  expect(state.take(parent, 1)).toBeUndefined();
  state.thread('C', parent, 1, false);
  const child = { cliSessionId: 'C' };
  expect(state.take(child, 1)).toBeUndefined();
  state.thread('C', child, 1, true);
  expect(state.take(child, 1)).toEqual({ title: 'child', id: 'C' });
});
