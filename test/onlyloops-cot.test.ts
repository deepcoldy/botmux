import { spawnTsScript } from './helpers/ts-runner.js';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { encodeRunnerInput } from '../src/adapters/cli/runner-input.js';
import { RunnerControlDecoder } from '../src/adapters/cli/runner-control-channel.js';
import {
  OnlyLoopsCotCollector,
  batchOnlyLoopsCotEntries,
  isPublicOnlyLoopsThoughtUpdate,
  normalizeOnlyLoopsCotMarker,
} from '../src/services/onlyloops-cot.js';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeFakeOnlyLoopsBin(scriptBody: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'botmux-onlyloops-cot-'));
  tempDirs.push(dir);
  const scriptPath = join(dir, 'fake-onlyloops.mjs');
  writeFileSync(scriptPath, `#!/usr/bin/env node\n${scriptBody}\n`, 'utf8');
  chmodSync(scriptPath, 0o755);
  return scriptPath;
}

describe('OnlyLoops ACP CoT collector & marker normalizer', () => {
  it('gates agent_thought_chunk on explicit _meta.visibility === "public" and suppresses private/unannotated thoughts', () => {
    expect(isPublicOnlyLoopsThoughtUpdate({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'raw' } })).toBe(false);
    expect(isPublicOnlyLoopsThoughtUpdate({ sessionUpdate: 'agent_thought_chunk', _meta: { visibility: 'private' }, content: { type: 'text', text: 'priv' } })).toBe(false);
    expect(isPublicOnlyLoopsThoughtUpdate({ sessionUpdate: 'agent_thought_chunk', _meta: { visibility: 'public' }, content: { type: 'text', text: 'pub' } })).toBe(true);

    const cot = new OnlyLoopsCotCollector();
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
    expect(serialized).not.toContain('"exitCode"');

    expect(emitted.some(e => e.kind === 'thinking' && e.text.includes('Inspecting repo'))).toBe(true);
    expect(emitted.some(e => e.kind === 'text' && e.text.includes('Running tests...'))).toBe(true);
    expect(emitted.some(e => e.kind === 'tool_call' && e.id === 'tc_1' && e.name === 'bash' && e.subject === 'Run vitest' && e.args === '')).toBe(true);
    expect(emitted.some(e => e.kind === 'tool_result' && e.id === 'tc_1' && e.result === 'all passed')).toBe(true);
    expect(emitted.some(e => e.kind === 'thinking' && e.text.includes('Preparing summary'))).toBe(true);
    expect(emitted.some(e => e.kind === 'text' && e.text.includes('Final answer'))).toBe(false);

    for (const batch of batchOnlyLoopsCotEntries(emitted)) {
      const normalized = normalizeOnlyLoopsCotMarker('onlyloops', {
        entries: batch,
        turnId: 'turn_1',
        dispatchAttempt: 0,
      });
      expect(normalized?.entries).toEqual(batch);
      expect(normalized?.turnId).toBe('turn_1');
      expect(normalized?.dispatchAttempt).toBe(0);
    }
  });

  it('rejects non-onlyloops cliIds and malformed payloads', () => {
    const valid = { entries: [{ kind: 'thinking', text: 'hello' }] };
    expect(normalizeOnlyLoopsCotMarker('atomcode', valid)).toBeUndefined();
    expect(normalizeOnlyLoopsCotMarker('codex', valid)).toBeUndefined();
    expect(normalizeOnlyLoopsCotMarker(undefined, valid)).toBeUndefined();
    expect(normalizeOnlyLoopsCotMarker('onlyloops', { entries: [] })).toBeUndefined();
    expect(normalizeOnlyLoopsCotMarker('onlyloops', { entries: [{ kind: 'thinking', text: 'ok' }], extra: 1 })).toBeUndefined();
  });

  it('enforces the shared-chat output boundary end-to-end in onlyloops-runner', async () => {
    const bin = makeFakeOnlyLoopsBin(`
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
          send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'tool_call', toolCallId: 'call_pub_2', title: 'Fetch repository status', kind: 'execute', status: 'in_progress', rawInput: { command: 'git status --porcelain' } } } });
          send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'tool_call_update', toolCallId: 'call_pub_2', status: 'completed', rawOutput: { exitCode: 0, output: '' } } } });
          send({ method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Public final reply' } } } });
          send({ id: msg.id, result: { stopReason: 'end_turn' } });
        }
      });
    `);

    const runnerEntry = resolve(REPO_ROOT, 'src', 'onlyloops-runner.ts');
    const child = spawnTsScript(runnerEntry, ['--onlyloops-bin', bin], {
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
      child.stdin.write(`::botmux-onlyloops:${encodeRunnerInput('inspect', undefined, 'om_turn_1', undefined, undefined, 0)}\n`);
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
    expect(allCotEntries.some(e => e.kind === 'tool_call' && e.id === 'call_pub_1' && e.name === 'bash' && e.subject === undefined && e.args === '')).toBe(true);
    expect(allCotEntries.some(e => e.kind === 'tool_call' && e.id === 'call_pub_2' && e.name === 'bash' && e.subject === 'Fetch repository status' && e.args === '')).toBe(true);
    expect(allCotEntries.some(e => e.kind === 'tool_result' && e.id === 'call_pub_1' && e.result === 'clean')).toBe(true);
    expect(allCotEntries.some(e => e.kind === 'tool_result' && e.id === 'call_pub_2' && e.result === '')).toBe(true);
    expect(JSON.stringify(allCotEntries)).not.toContain('git status');
    expect(allCotEntries.some(e => e.kind === 'text' && String(e.text).includes('Public final reply'))).toBe(false);
    expect(finalRecord?.payload.content).toBe('Public final reply');
  });
});


it('omits shell fallback titles and rawInput commands while forwarding clean tool output', () => {
  const cot = new OnlyLoopsCotCollector();
  const command = 'private-command --secret-flag';
  const entries = [
    ...cot.observe({ sessionUpdate: 'tool_call', toolCallId: 'call', title: command, rawInput: { command } }),
    ...cot.observe({ sessionUpdate: 'tool_call_update', toolCallId: 'call', status: 'completed', rawOutput: { exitCode: 0, output: 'line 1\nline 2' } }),
  ];
  expect(entries).toEqual([
    { kind: 'tool_call', id: 'call', name: 'bash', args: '' },
    { kind: 'tool_result', id: 'call', result: 'line 1\nline 2' },
  ]);
  expect(JSON.stringify(entries)).not.toContain(command);
});

it('forwards full terminal rawOutput.output even after incremental tool_delta chunks, and formats empty/failed/blocked cleanly', () => {
  const cot = new OnlyLoopsCotCollector();

  // Case 1: incremental tool_delta chunks followed by terminal rawOutput (no content on terminal frame)
  const deltaThenRaw = [
    ...cot.observe({ sessionUpdate: 'tool_call', toolCallId: 'tc_stream', title: 'Run build', rawInput: { command: 'pnpm build' }, status: 'in_progress' }),
    ...cot.observe({ sessionUpdate: 'tool_call_update', toolCallId: 'tc_stream', status: 'in_progress', content: [{ type: 'content', content: { type: 'text', text: 'chunk 1\n' } }] }),
    ...cot.observe({ sessionUpdate: 'tool_call_update', toolCallId: 'tc_stream', status: 'in_progress', content: [{ type: 'content', content: { type: 'text', text: 'tail' } }] }),
    ...cot.observe({ sessionUpdate: 'tool_call_update', toolCallId: 'tc_stream', status: 'completed', rawOutput: { exitCode: 0, output: 'chunk 1\nchunk 2\ntail' } }),
  ];
  expect(deltaThenRaw).toEqual([
    { kind: 'tool_call', id: 'tc_stream', name: 'bash', args: '', subject: 'Run build' },
    { kind: 'tool_result', id: 'tc_stream', result: 'chunk 1\nchunk 2\ntail' },
  ]);

  // Case 2: terminal ACP content + rawOutput together
  const withContent = [
    ...cot.observe({ sessionUpdate: 'tool_call', toolCallId: 'tc_both', title: 'Check files', rawInput: { command: 'ls' }, status: 'in_progress' }),
    ...cot.observe({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tc_both',
      status: 'completed',
      content: [{ type: 'content', content: { type: 'text', text: 'README.md\nsrc/' } }],
      rawOutput: { exitCode: 0, output: 'README.md\nsrc/' },
    }),
  ];
  expect(withContent[1]).toEqual({ kind: 'tool_result', id: 'tc_both', result: 'README.md\nsrc/' });

  // Case 3: empty completed output stays empty string (never JSON envelope)
  const emptyOk = [
    ...cot.observe({ sessionUpdate: 'tool_call', toolCallId: 'tc_empty', title: 'Touch file', rawInput: { command: 'touch a' }, status: 'in_progress' }),
    ...cot.observe({ sessionUpdate: 'tool_call_update', toolCallId: 'tc_empty', status: 'completed', rawOutput: { exitCode: 0, output: '' } }),
  ];
  expect(emptyOk[1]).toEqual({ kind: 'tool_result', id: 'tc_empty', result: '' });

  // Case 4: failed with empty output falls back to "failed"; blocked with reason surfaces reason
  const emptyFail = [
    ...cot.observe({ sessionUpdate: 'tool_call', toolCallId: 'tc_fail', title: 'Run check', rawInput: { command: 'false' }, status: 'in_progress' }),
    ...cot.observe({ sessionUpdate: 'tool_call_update', toolCallId: 'tc_fail', status: 'failed', rawOutput: { exitCode: 1, output: '' } }),
  ];
  expect(emptyFail[1]).toEqual({ kind: 'tool_result', id: 'tc_fail', result: 'failed' });

  const blocked = [
    ...cot.observe({ sessionUpdate: 'tool_call', toolCallId: 'tc_blk', title: 'Dangerous op', rawInput: { command: 'rm -rf /' }, status: 'in_progress' }),
    ...cot.observe({ sessionUpdate: 'tool_call_update', toolCallId: 'tc_blk', status: 'failed', rawOutput: { exitCode: null, output: '', blocked: true, reason: 'blocked by sandbox policy' } }),
  ];
  expect(blocked[1]).toEqual({ kind: 'tool_result', id: 'tc_blk', result: 'blocked by sandbox policy' });

  // Case 4b: terminal frame carries ACP content but no rawOutput; content is forwarded as-is
  const contentOnly = [
    ...cot.observe({ sessionUpdate: 'tool_call', toolCallId: 'tc_content', title: 'Print', rawInput: { command: 'echo hi' }, status: 'in_progress' }),
    ...cot.observe({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'tc_content',
      status: 'completed',
      content: [{ type: 'content', content: { type: 'text', text: 'hello from content' } }],
    }),
  ];
  expect(contentOnly[1]).toEqual({ kind: 'tool_result', id: 'tc_content', result: 'hello from content' });

  // Case 4c: blocked envelope without an `output` field still surfaces the reason
  const blockedNoOutput = [
    ...cot.observe({ sessionUpdate: 'tool_call', toolCallId: 'tc_blk2', title: 'Dangerous op', rawInput: { command: 'rm -rf /' }, status: 'in_progress' }),
    ...cot.observe({ sessionUpdate: 'tool_call_update', toolCallId: 'tc_blk2', status: 'failed', rawOutput: { exitCode: null, blocked: true, reason: 'blocked without output field' } }),
  ];
  expect(blockedNoOutput[1]).toEqual({ kind: 'tool_result', id: 'tc_blk2', result: 'blocked without output field' });

  // Case 5: oversized output is truncated cleanly and still passes OSC marker validation
  const huge = 'x'.repeat(2000);
  const longEntries = [
    ...cot.observe({ sessionUpdate: 'tool_call', toolCallId: 'tc_long', title: 'Dump log', rawInput: { command: 'cat big.log' }, status: 'in_progress' }),
    ...cot.observe({ sessionUpdate: 'tool_call_update', toolCallId: 'tc_long', status: 'completed', rawOutput: { exitCode: 0, output: huge } }),
  ];
  expect(longEntries[1]?.kind).toBe('tool_result');
  if (longEntries[1]?.kind === 'tool_result') {
    expect(longEntries[1].result.length).toBeLessThanOrEqual(801);
  }
  for (const batch of batchOnlyLoopsCotEntries(longEntries)) {
    expect(normalizeOnlyLoopsCotMarker('onlyloops', { entries: batch })?.entries).toEqual(batch);
  }
});

it('keeps bash tool name fixed and passes human description as subject even when it contains toolMeta keywords', () => {
  const cot = new OnlyLoopsCotCollector();
  const cases = [
    { id: 'tc_fetch', title: 'Fetch arXiv 2612.42782 and 2612.41689 abstracts', command: 'python3 fetch.py' },
    { id: 'tc_read', title: 'Read package.json and verify scripts', command: 'cat package.json' },
    { id: 'tc_task', title: 'Inspect background task queue', command: 'ps aux' },
    { id: 'tc_search', title: 'Search logs for errors', command: 'rg ERROR app.log' },
  ];

  for (const tc of cases) {
    const entries = cot.observe({
      sessionUpdate: 'tool_call',
      toolCallId: tc.id,
      title: tc.title,
      kind: 'execute',
      status: 'in_progress',
      rawInput: { command: tc.command },
    });
    expect(entries).toEqual([
      { kind: 'tool_call', id: tc.id, name: 'bash', args: '', subject: tc.title },
    ]);
    const normalized = normalizeOnlyLoopsCotMarker('onlyloops', { entries });
    expect(normalized?.entries).toEqual(entries);
    expect(JSON.stringify(entries)).not.toContain(tc.command);
  }
});

it('omits redundant or unsafe subject while preserving bash tool name', () => {
  const cot = new OnlyLoopsCotCollector();
  const bareBash = cot.observe({
    sessionUpdate: 'tool_call',
    toolCallId: 'tc_bash',
    title: 'Bash',
    rawInput: { command: 'ls -la' },
  });
  expect(bareBash).toEqual([{ kind: 'tool_call', id: 'tc_bash', name: 'bash', args: '' }]);

  const fallbackCmd = cot.observe({
    sessionUpdate: 'tool_call',
    toolCallId: 'tc_cmd',
    title: 'ls -la',
    rawInput: { command: 'ls -la' },
  });
  expect(fallbackCmd).toEqual([{ kind: 'tool_call', id: 'tc_cmd', name: 'bash', args: '' }]);
});
