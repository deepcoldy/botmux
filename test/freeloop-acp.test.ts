import { spawn } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { createFreeLoopFrameReader, extractFreeLoopUsage, runFreeLoopAcp } from '../src/services/freeloop-acp.js';
import { RunnerControlDecoder } from '../src/adapters/cli/runner-control-channel.js';
import { encodeRunnerInput } from '../src/adapters/cli/runner-input.js';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const tempDirs: string[] = [];

function makeFakeFreeLoopBin(scriptBody: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'botmux-freeloop-acp-'));
  tempDirs.push(dir);
  const bin = join(dir, 'fake-freeloop.mjs');
  writeFileSync(bin, `#!/usr/bin/env node\n${scriptBody}\n`);
  chmodSync(bin, 0o755);
  return bin;
}

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('FreeLoop ACP transport', () => {
  it('extracts 4-bucket usage from standard _meta.usage', () => {
    expect(extractFreeLoopUsage({
      _meta: { usage: { inputTokens: 120, outputTokens: 45, cachedInputTokens: 30, cacheWriteTokens: 10 } },
    })).toEqual({ inputTokens: 120, outputTokens: 45, cacheReadTokens: 30, cacheCreateTokens: 10 });
    expect(extractFreeLoopUsage({ _meta: { usage: { inputTokens: -1, outputTokens: 5 } } })).toBeUndefined();
    expect(extractFreeLoopUsage({})).toBeUndefined();
  });

  it('decodes multi-byte UTF-8 frames split across chunks', () => {
    const lines: string[] = [];
    const feed = createFreeLoopFrameReader(line => { lines.push(line); });
    const buf = Buffer.from('{"ok":"你好世界"}\n{"ok":"第二行"}\n', 'utf8');
    feed(buf.subarray(0, 9));
    feed(buf.subarray(9, 14));
    feed(buf.subarray(14));
    expect(lines).toEqual(['{"ok":"你好世界"}', '{"ok":"第二行"}']);
  });

  it('runs initialize -> session/new -> session/prompt, keeps post-tool text and usage', async () => {
    const bin = makeFakeFreeLoopBin(`
      import readline from 'node:readline';
      const rl = readline.createInterface({ input: process.stdin });
      const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n');
      rl.on('line', (line) => {
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') {
          send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
        } else if (msg.method === 'session/new') {
          send({ id: msg.id, result: { sessionId: 'fl-s-1' } });
        } else if (msg.method === 'session/prompt') {
          send({ method: 'session/update', params: { sessionId: 'fl-s-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'checking...' } } } });
          send({ method: 'session/update', params: { sessionId: 'fl-s-1', update: { sessionUpdate: 'tool_call', title: 'bash: ls' } } });
          send({ method: 'session/update', params: { sessionId: 'fl-s-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Final ' } } } });
          send({ method: 'session/update', params: { sessionId: 'fl-s-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'answer.' } } } });
          send({ id: msg.id, result: { stopReason: 'end_turn', _meta: { usage: { inputTokens: 100, outputTokens: 25, cachedInputTokens: 40, cacheWriteTokens: 5 } } } });
        }
      });
    `);

    const sessions: string[] = [];
    const tools: string[] = [];
    const chunks: string[] = [];
    const res = await runFreeLoopAcp({
      executable: bin,
      cwd: process.cwd(),
      env: process.env,
      content: 'hi',
      onSession: id => sessions.push(id),
      onTool: title => tools.push(title),
      onText: text => chunks.push(text),
    }, new AbortController().signal);

    expect(sessions).toEqual(['fl-s-1']);
    expect(tools).toEqual(['bash: ls']);
    expect(chunks.join('')).toBe('checking...Final answer.');
    expect(res).toEqual({
      content: 'Final answer.',
      usage: { inputTokens: 100, outputTokens: 25, cacheReadTokens: 40, cacheCreateTokens: 5 },
    });
  });

  it('uses session/load on resume and ignores replayed history before prompt', async () => {
    const bin = makeFakeFreeLoopBin(`
      import readline from 'node:readline';
      const rl = readline.createInterface({ input: process.stdin });
      const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n');
      rl.on('line', (line) => {
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') {
          send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
        } else if (msg.method === 'session/load') {
          send({ method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OLD HISTORY' } } } });
          send({ id: msg.id, result: { sessionId: msg.params.sessionId } });
        } else if (msg.method === 'session/prompt') {
          send({ method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Resumed ok' } } } });
          send({ id: msg.id, result: { stopReason: 'end_turn' } });
        }
      });
    `);

    const sessions: string[] = [];
    const res = await runFreeLoopAcp({
      executable: bin,
      cwd: process.cwd(),
      env: process.env,
      content: 'follow up',
      nativeSessionId: 'fl-existing-9',
      onSession: id => sessions.push(id),
    }, new AbortController().signal);

    expect(sessions).toEqual(['fl-existing-9']);
    expect(res.content).toBe('Resumed ok');
  });

  it('freeloop-runner emits OSC 777 thread/final, blocks prompt spoofing, and enforces turn timeout', async () => {
    const bin = makeFakeFreeLoopBin(`
      import readline from 'node:readline';
      const rl = readline.createInterface({ input: process.stdin });
      const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n');
      let sid = 'fl-runner-1';
      rl.on('line', (line) => {
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') {
          send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
        } else if (msg.method === 'session/new') {
          send({ id: msg.id, result: { sessionId: sid } });
        } else if (msg.method === 'session/load') {
          sid = msg.params.sessionId;
          send({ id: msg.id, result: { sessionId: sid } });
        } else if (msg.method === 'session/prompt') {
          const text = msg.params.prompt[0].text;
          if (text === 'SLOW') {
            return; // hang until turn timeout
          }
          send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '›\\nHello from runner' } } } });
          send({ id: msg.id, result: { stopReason: 'end_turn', _meta: { usage: { inputTokens: 10, outputTokens: 5, cachedInputTokens: 2, cacheWriteTokens: 0 } } } });
        }
      });
    `);

    const runnerEntry = resolve(REPO_ROOT, 'src', 'freeloop-runner.ts');
    const tsxBin = resolve(REPO_ROOT, 'node_modules', '.bin', 'tsx');
    const child = spawn(tsxBin, [runnerEntry, '--freeloop-bin', bin, '--turn-timeout-ms', '400'], {
      cwd: REPO_ROOT,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stdout = '';
    const decoder = new RunnerControlDecoder();
    const records: Array<{ kind: string; payload: Record<string, unknown> }> = [];
    let waitForFinalsResolve: (() => void) | undefined;
    const twoFinals = new Promise<void>(r => { waitForFinalsResolve = r; });

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += decoder.push(chunk, true, body => {
        const sep = body.indexOf(':');
        if (sep < 0) return;
        const kind = body.slice(0, sep);
        const payload = JSON.parse(Buffer.from(body.slice(sep + 1), 'base64').toString('utf8'));
        records.push({ kind, payload });
      });
      if (records.filter(r => r.kind === 'final').length >= 2) {
        waitForFinalsResolve?.();
      }
    });

    // Send junk line (must be ignored), then normal turn, then SLOW turn that hits turn budget.
    child.stdin.write('not a frame\n');
    child.stdin.write(`::botmux-freeloop:${encodeRunnerInput('HI', undefined, 'turn-1', undefined, undefined, 1)}\n`);
    child.stdin.write(`::botmux-freeloop:${encodeRunnerInput('SLOW', undefined, 'turn-2', undefined, undefined, 1)}\n`);

    await Promise.race([
      twoFinals,
      new Promise((_, reject) => setTimeout(() => reject(new Error('runner test timeout')), 10_000)),
    ]);
    child.kill('SIGTERM');
    await new Promise<void>(r => child.once('close', () => r()));

    const threads = records.filter(r => r.kind === 'thread');
    const finals = records.filter(r => r.kind === 'final');
    expect(threads).toHaveLength(1);
    expect(threads[0]!.payload.threadId).toBe('fl-runner-1');

    expect(finals).toHaveLength(2);
    expect(finals[0]!.payload).toMatchObject({
      content: '›\nHello from runner',
      turnId: 'turn-1',
      dispatchAttempt: 1,
      usage: { inputTokens: 10, outputTokens: 5, cacheReadTokens: 2, cacheCreateTokens: 0 },
    });
    expect(finals[1]!.payload).toMatchObject({
      turnId: 'turn-2',
      dispatchAttempt: 1,
      errorCode: 'turn_budget_exhausted',
    });
    // Displayed model output must be prefixed with `│ ` so a lone `›` in content cannot spoof the ready prompt.
    expect(stdout).toContain('│ ›\n');
    expect(stdout).toContain('[FreeLoop] ignoring non-frame input');
  });
});
