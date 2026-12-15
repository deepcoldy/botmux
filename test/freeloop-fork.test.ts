import { spawn } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { encodeRunnerInput } from '../src/adapters/cli/runner-input.js';
import { RunnerControlDecoder } from '../src/adapters/cli/runner-control-channel.js';
import { FreeLoopAcpSession } from '../src/services/freeloop-acp.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function makeFakeFreeLoop(dir: string, supportsFork = true): string {
  const bin = join(dir, 'fake-freeloop.mjs');
  writeFileSync(bin, `#!/usr/bin/env node
import readline from 'node:readline';
import { appendFileSync } from 'node:fs';
const logPath = process.env.FAKE_LOG;
const supportsFork = ${JSON.stringify(supportsFork)};
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', line => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  appendFileSync(logPath, JSON.stringify({ method: msg.method, params: msg.params }) + '\\n');
  const reply = (result) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\\n');
  if (msg.method === 'initialize') {
    reply({
      protocolVersion: 1,
      agentCapabilities: {
        loadSession: true,
        ...(supportsFork ? { sessionCapabilities: { fork: {} } } : {}),
        _meta: { steer: true, ...(supportsFork ? { fork: true } : {}) },
      },
    });
  } else if (msg.method === 'session/fork') {
    reply({ sessionId: 'fl_child_fork_1', forkedFrom: msg.params.sessionId });
  } else if (msg.method === 'session/load') {
    reply({ sessionId: msg.params.sessionId, loaded: true });
  } else if (msg.method === 'session/prompt') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      method: 'session/update',
      params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'forked ok' } } },
    }) + '\\n');
    reply({ stopReason: 'end_turn' });
    if (process.env.CRASH_AFTER_FIRST === '1' && msg.params.prompt[0]?.text === 'turn1') {
      process.exit(1);
    }
  }
});
`);
  chmodSync(bin, 0o755);
  return bin;
}

describe('FreeLoop ACP session/fork support', () => {
  it('calls session/fork once on startup, adopts child sessionId, and resumes child via session/load after crash', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-fl-fork-'));
    tempDirs.push(dir);
    const logPath = join(dir, 'rpc.jsonl');
    const bin = makeFakeFreeLoop(dir, true);
    const seenSessions: string[] = [];

    const session = new FreeLoopAcpSession({
      executable: bin,
      cwd: dir,
      env: { ...process.env, FAKE_LOG: logPath, CRASH_AFTER_FIRST: '1' },
      forkFromSessionId: 'fl_parent_99',
      onSession: id => seenSessions.push(id),
    });

    const r1 = await session.prompt('turn1', {}, new AbortController().signal);
    expect(r1.content).toBe('forked ok');
    expect(session.sessionId).toBe('fl_child_fork_1');
    expect([...new Set(seenSessions)]).toEqual(['fl_child_fork_1']);

    await new Promise(r => setTimeout(r, 150));
    const r2 = await session.prompt('turn2', {}, new AbortController().signal);
    expect(r2.content).toBe('forked ok');
    await session.close();

    const entries = readFileSync(logPath, 'utf8').trim().split('\n').map(l => JSON.parse(l) as { method: string; params: Record<string, unknown> });
    const forkCalls = entries.filter(e => e.method === 'session/fork');
    const loadCalls = entries.filter(e => e.method === 'session/load');
    expect(forkCalls).toHaveLength(1);
    expect(forkCalls[0]?.params.sessionId).toBe('fl_parent_99');
    expect(loadCalls).toHaveLength(1);
    expect(loadCalls[0]?.params.sessionId).toBe('fl_child_fork_1');
  });

  it('fails closed when FreeLoop ACP does not advertise session/fork capability', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-fl-nofork-'));
    tempDirs.push(dir);
    const logPath = join(dir, 'rpc.jsonl');
    const bin = makeFakeFreeLoop(dir, false);
    const session = new FreeLoopAcpSession({
      executable: bin,
      cwd: dir,
      env: { ...process.env, FAKE_LOG: logPath },
      forkFromSessionId: 'fl_parent_99',
    });
    await expect(session.prompt('turn1', {}, new AbortController().signal)).rejects.toThrow(/session\/fork unsupported/i);
    await session.close();
  });

  it('passes --fork-from from freeloop-runner CLI into session/fork as the first control RPC', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-freeloop-runner-fork-'));
    tempDirs.push(dir);
    const rpcLogPath = join(dir, 'rpcs.jsonl');
    const bin = join(dir, 'fake-runner-freeloop.mjs');
    writeFileSync(bin, '#!/usr/bin/env node\n' + `
      import { appendFileSync } from 'node:fs';
      import readline from 'node:readline';
      const rl = readline.createInterface({ input: process.stdin });
      const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n');
      let forkCount = 0;
      rl.on('line', (line) => {
        const msg = JSON.parse(line);
        appendFileSync(${JSON.stringify(rpcLogPath)}, JSON.stringify({ method: msg.method, params: msg.params }) + '\\n');
        if (msg.method === 'initialize') {
          send({
            id: msg.id,
            result: {
              protocolVersion: 1,
              agentCapabilities: { loadSession: true, sessionCapabilities: { fork: {} }, _meta: { fork: true } },
            },
          });
        } else if (msg.method === 'session/fork') {
          forkCount += 1;
          send({ id: msg.id, result: { sessionId: 'fl_runner_child_' + forkCount, forkedFrom: msg.params.sessionId } });
        } else if (msg.method === 'session/prompt') {
          const text = msg.params.prompt[0].text;
          send({
            method: 'session/update',
            params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'reply:' + msg.params.sessionId + ':' + text } } },
          });
          send({ id: msg.id, result: { stopReason: 'end_turn' } });
        }
      });
    ` + '\n', 'utf8');
    chmodSync(bin, 0o755);

    const runnerEntry = resolve(REPO_ROOT, 'src', 'freeloop-runner.ts');
    const tsxBin = resolve(REPO_ROOT, 'node_modules', '.bin', 'tsx');
    const child = spawn(tsxBin, [runnerEntry, '--freeloop-bin', bin, '--fork-from', 'fl_parent_cli_1'], {
      cwd: REPO_ROOT,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const decoder = new RunnerControlDecoder();
    const records: Array<{ kind: string; payload: Record<string, unknown> }> = [];
    let resolveTwoFinals!: () => void;
    const twoFinals = new Promise<void>(r => { resolveTwoFinals = r; });

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      decoder.push(chunk, true, body => {
        const sep = body.indexOf(':');
        if (sep < 0) return;
        const kind = body.slice(0, sep);
        const payload = JSON.parse(Buffer.from(body.slice(sep + 1), 'base64').toString('utf8')) as Record<string, unknown>;
        records.push({ kind, payload });
        if (records.filter(r => r.kind === 'final').length >= 2) resolveTwoFinals();
      });
    });

    try {
      child.stdin.write(`::botmux-freeloop:${encodeRunnerInput('turn1', undefined, 'om_t1', undefined, undefined, 0)}\n`);
      child.stdin.write(`::botmux-freeloop:${encodeRunnerInput('turn2', undefined, 'om_t2', undefined, undefined, 0)}\n`);
      await Promise.race([
        twoFinals,
        new Promise((_, reject) => setTimeout(() => reject(new Error('runner fork test timeout')), 10_000)),
      ]);
    } finally {
      child.kill('SIGTERM');
      await new Promise<void>(r => child.once('close', () => r()));
    }

    const rpcs = readFileSync(rpcLogPath, 'utf8')
      .trim()
      .split('\n')
      .map(l => JSON.parse(l) as { method: string; params?: Record<string, unknown> });
    const sessionControlRpcs = rpcs.filter(r => r.method === 'session/new' || r.method === 'session/load' || r.method === 'session/fork');
    expect(sessionControlRpcs).toHaveLength(1);
    expect(sessionControlRpcs[0]!.method).toBe('session/fork');
    expect(sessionControlRpcs[0]!.params?.sessionId).toBe('fl_parent_cli_1');

    const promptRpcs = rpcs.filter(r => r.method === 'session/prompt');
    expect(promptRpcs.map(r => r.params?.sessionId)).toEqual(['fl_runner_child_1', 'fl_runner_child_1']);

    const threads = records.filter(r => r.kind === 'thread');
    expect(threads.map(t => t.payload.threadId)).toEqual(['fl_runner_child_1']);
    const finals = records.filter(r => r.kind === 'final');
    expect(finals.map(f => f.payload.content)).toEqual([
      'reply:fl_runner_child_1:turn1',
      'reply:fl_runner_child_1:turn2',
    ]);
  });
});
