import { spawn } from 'node:child_process';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { encodeRunnerInput } from '../src/adapters/cli/runner-input.js';
import { RunnerControlDecoder } from '../src/adapters/cli/runner-control-channel.js';
import {
  FreeLoopCotCollector,
  batchFreeLoopCotEntries,
  isPublicFreeLoopThoughtUpdate,
  normalizeFreeLoopCotMarker,
} from '../src/services/freeloop-cot.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeFakeFreeLoopBin(scriptBody: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'botmux-freeloop-cot-'));
  tempDirs.push(dir);
  const scriptPath = join(dir, 'fake-freeloop.mjs');
  writeFileSync(scriptPath, `#!/usr/bin/env node\n${scriptBody}\n`, 'utf8');
  chmodSync(scriptPath, 0o755);
  return scriptPath;
}

describe('FreeLoop ACP CoT collector & marker normalizer', () => {
  it('gates agent_thought_chunk on explicit _meta.visibility === "public" and suppresses private/unannotated thoughts', () => {
    expect(isPublicFreeLoopThoughtUpdate({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'raw' } })).toBe(false);
    expect(isPublicFreeLoopThoughtUpdate({ sessionUpdate: 'agent_thought_chunk', _meta: { visibility: 'private' }, content: { type: 'text', text: 'priv' } })).toBe(false);
    expect(isPublicFreeLoopThoughtUpdate({ sessionUpdate: 'agent_thought_chunk', _meta: { visibility: 'public' }, content: { type: 'text', text: 'pub' } })).toBe(true);

    const cot = new FreeLoopCotCollector();
    const emitted = [
      ...cot.observe({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'UNANNOTATED_PRIVATE_THOUGHT' } }),
      ...cot.observe({ sessionUpdate: 'agent_thought_chunk', _meta: { visibility: 'private' }, content: { type: 'text', text: 'EXPLICIT_PRIVATE_THOUGHT' } }),
      ...cot.observe({ sessionUpdate: 'agent_thought_chunk', _meta: { visibility: 'public' }, content: { type: 'text', text: 'Inspecting repo' } }),
      ...cot.observe({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Running tests...' } }),
      ...cot.observe({
        sessionUpdate: 'tool_call',
        toolCallId: 'tc_1',
        title: 'Run vitest',
        kind: 'execute',
        status: 'in_progress',
        rawInput: { command: 'pnpm test' },
      }),
      ...cot.observe({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'tc_1',
        status: 'completed',
        rawOutput: { exitCode: 0, output: 'all passed' },
      }),
      ...cot.observe({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'TRAILING_PRIVATE_THOUGHT' } }),
      ...cot.observe({ sessionUpdate: 'agent_thought_chunk', _meta: { visibility: 'public' }, content: { type: 'text', text: 'Preparing summary' } }),
      ...cot.observe({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Final answer' } }),
      ...cot.flush(),
    ];

    const serialized = JSON.stringify(emitted);
    expect(serialized).not.toContain('UNANNOTATED_PRIVATE_THOUGHT');
    expect(serialized).not.toContain('EXPLICIT_PRIVATE_THOUGHT');
    expect(serialized).not.toContain('TRAILING_PRIVATE_THOUGHT');
    expect(serialized).not.toContain('pnpm test');
    expect(serialized).not.toContain('all passed');

    expect(emitted.some(e => e.kind === 'thinking' && e.text.includes('Inspecting repo'))).toBe(true);
    expect(emitted.some(e => e.kind === 'text' && e.text.includes('Running tests...'))).toBe(true);
    expect(emitted.some(e => e.kind === 'tool_call' && e.id === 'tc_1')).toBe(true);
    expect(emitted.some(e => e.kind === 'tool_result' && e.id === 'tc_1')).toBe(true);
    expect(emitted.some(e => e.kind === 'thinking' && e.text.includes('Preparing summary'))).toBe(true);
    expect(emitted.some(e => e.kind === 'text' && e.text.includes('Final answer'))).toBe(false);

    for (const batch of batchFreeLoopCotEntries(emitted)) {
      const normalized = normalizeFreeLoopCotMarker('freeloop', {
        entries: batch,
        turnId: 'turn_1',
        dispatchAttempt: 0,
      });
      expect(normalized?.entries).toEqual(batch);
      expect(normalized?.turnId).toBe('turn_1');
      expect(normalized?.dispatchAttempt).toBe(0);
    }
  });

  it('rejects non-freeloop cliIds and malformed payloads', () => {
    const valid = { entries: [{ kind: 'thinking', text: 'hello' }] };
    expect(normalizeFreeLoopCotMarker('atomcode', valid)).toBeUndefined();
    expect(normalizeFreeLoopCotMarker('codex', valid)).toBeUndefined();
    expect(normalizeFreeLoopCotMarker(undefined, valid)).toBeUndefined();
    expect(normalizeFreeLoopCotMarker('freeloop', { entries: [] })).toBeUndefined();
    expect(normalizeFreeLoopCotMarker('freeloop', { entries: [{ kind: 'thinking', text: 'ok' }], extra: 1 })).toBeUndefined();
  });

  it('enforces the shared-chat output boundary end-to-end in freeloop-runner', async () => {
    const bin = makeFakeFreeLoopBin(`
      import readline from 'node:readline';
      const rl = readline.createInterface({ input: process.stdin });
      const send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n');
      const sid = 'fl-cot-boundary-1';
      rl.on('line', (line) => {
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') {
          send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, _meta: { thoughtChunk: true } } } });
        } else if (msg.method === 'session/new') {
          send({ id: msg.id, result: { sessionId: sid } });
        } else if (msg.method === 'session/prompt') {
          send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'SECRET_PRIVATE_REASONING\\n' } } } });
          send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_thought_chunk', _meta: { visibility: 'private' }, content: { type: 'text', text: 'SECRET_PRIVATE_TAGGED\\n' } } } });
          send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_thought_chunk', _meta: { visibility: 'public' }, content: { type: 'text', text: 'Public plan summary.\\n' } } } });
          send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'tool_call', toolCallId: 'call_pub_1', title: 'Check git status', kind: 'execute', status: 'in_progress', rawInput: { command: 'git status' } } } });
          send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'tool_call_update', toolCallId: 'call_pub_1', status: 'completed', rawOutput: { exitCode: 0, output: 'clean' } } } });
          send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Public final reply' } } } });
          send({ id: msg.id, result: { stopReason: 'end_turn' } });
        }
      });
    `);

    const runnerEntry = resolve(REPO_ROOT, 'src', 'freeloop-runner.ts');
    const tsxBin = resolve(REPO_ROOT, 'node_modules', '.bin', 'tsx');
    const child = spawn(tsxBin, [runnerEntry, '--freeloop-bin', bin], {
      cwd: REPO_ROOT,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    let stdout = '';
    const decoder = new RunnerControlDecoder();
    const records: Array<{ kind: string; payload: Record<string, unknown> }> = [];
    let resolveFinal!: () => void;
    const sawFinal = new Promise<void>(r => { resolveFinal = r; });

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += decoder.push(chunk, true, body => {
        const sep = body.indexOf(':');
        if (sep < 0) return;
        const kind = body.slice(0, sep);
        const payload = JSON.parse(Buffer.from(body.slice(sep + 1), 'base64').toString('utf8')) as Record<string, unknown>;
        records.push({ kind, payload });
        if (kind === 'final') resolveFinal();
      });
    });

    try {
      child.stdin.write(`::botmux-freeloop:${encodeRunnerInput('inspect', undefined, 'om_turn_1', undefined, undefined, 0)}\n`);
      await Promise.race([
        sawFinal,
        new Promise((_, reject) => setTimeout(() => reject(new Error('cot boundary runner test timeout')), 10_000)),
      ]);
    } finally {
      child.kill('SIGTERM');
      await new Promise<void>(r => child.once('close', () => r()));
    }

    const cotRecords = records.filter(r => r.kind === 'cot');
    const finalRecord = records.find(r => r.kind === 'final');
    const allCotEntries = cotRecords.flatMap(r => (r.payload.entries as Array<Record<string, unknown>>) ?? []);

    // Shared-chat boundary: private/unannotated thoughts must never leak into cot, final, or terminal output.
    const serializedAll = JSON.stringify({ cotRecords, finalRecord, stdout });
    expect(serializedAll).not.toContain('SECRET_PRIVATE_REASONING');
    expect(serializedAll).not.toContain('SECRET_PRIVATE_TAGGED');

    // Public summary thought, tool activity, and final answer are preserved cleanly.
    expect(allCotEntries.some(e => e.kind === 'thinking' && String(e.text).includes('Public plan summary.'))).toBe(true);
    expect(allCotEntries.some(e => e.kind === 'tool_call' && e.id === 'call_pub_1')).toBe(true);
    expect(allCotEntries.some(e => e.kind === 'tool_result' && e.id === 'call_pub_1')).toBe(true);
    expect(allCotEntries.some(e => e.kind === 'text' && String(e.text).includes('Public final reply'))).toBe(false);
    expect(finalRecord?.payload.content).toBe('Public final reply');
  });
});


it('omits shell fallback titles and raw output from shared progress', () => {
  const cot = new FreeLoopCotCollector();
  const command = 'private-command';
  const entries = [
    ...cot.observe({ sessionUpdate: 'tool_call', toolCallId: 'call', title: command, rawInput: { command } }),
    ...cot.observe({ sessionUpdate: 'tool_call_update', toolCallId: 'call', status: 'completed', rawOutput: { output: command } }),
  ];
  expect(entries.map(entry => entry.kind)).toEqual(['tool_call', 'tool_result']);
  expect(JSON.stringify(entries)).not.toContain(command);
});
