import { type ChildProcessWithoutNullStreams } from 'node:child_process';
import { chmodSync, mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { spawnTsScript } from './helpers/ts-runner.js';
import { killProcessTree } from './helpers/process-tree.js';

// Regression coverage for two collateral-recovery gaps in the native
// promptQueueing pipeline (review P2 findings):
//  1. A busy/unsupported rejection for a pipelined turn can arrive LATE, after
//     the head already settled and the slot was locally promoted to head. It
//     must still requeue and retry rather than surface execution_failed.
//  2. A per-turn budget abort on the head drives a session-wide cancel that
//     also cancels queued prompts. A never-executed pipelined successor must be
//     requeued and run to completion, preserving the old local-sequential
//     semantics where one turn's budget did not kill the next message.

const FAKE = `
import { appendFileSync, existsSync } from 'node:fs';
import { createInterface } from 'node:readline';
const logFile = process.env.QODER_CR_LOG;
const releaseFile = process.env.QODER_CR_RELEASE;
const gateFile = process.env.QODER_CR_GATE;
const scenario = process.env.QODER_CR_SCENARIO;
const log = e => { if (logFile) appendFileSync(logFile, JSON.stringify({ at: Date.now(), ...e }) + '\\n'); };
const send = o => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...o }) + '\\n');
const sendUpdate = u => send({ method: 'session/update', params: { sessionId: 's1', update: u } });
const textOf = msg => {
  const first = Array.isArray(msg.params?.prompt) ? msg.params.prompt[0] : null;
  return first?.type === 'text' ? first.text : '';
};
let inFlight = [];
let lateBusySent = false;
let t2BudgetAttempts = 0;
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', line => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  log({ type: 'rpc', method: msg.method, id: msg.id ?? null, text: msg.method === 'session/prompt' ? textOf(msg) : undefined, inFlight: inFlight.length });
  if (msg.method === 'initialize') {
    send({ id: msg.id, result: { protocolVersion: 1, agentInfo: { name: 'qodercli', version: '1.1.104' }, agentCapabilities: { loadSession: true, _meta: { qoder: { promptQueueing: true } } } } });
    return;
  }
  if (msg.method === 'session/new' || msg.method === 'session/resume') {
    send({ id: msg.id, result: { sessionId: 's1', modes: { currentModeId: 'yolo', availableModes: [] }, configOptions: [] } });
    return;
  }
  if (msg.method === 'session/close') { send({ id: msg.id, result: {} }); return; }
  if (msg.method === 'session/cancel') {
    log({ type: 'cancel', ids: inFlight.map(t => t.id) });
    const all = inFlight.slice();
    inFlight = [];
    for (const t of all) send({ id: t.id, result: { stopReason: 'cancelled' } });
    return;
  }
  if (msg.method !== 'session/prompt') return;
  const text = textOf(msg);

  // P2-1: first T2 prompt is admitted to the pipeline, then rejected busy only
  // after the parent observed T1 final and opened the gate. The retry succeeds.
  if (scenario === 'late-busy' && text === 't2' && !lateBusySent) {
    lateBusySent = true;
    inFlight.push({ id: msg.id, text });
    const timer = setInterval(() => {
      if (!gateFile || !existsSync(gateFile)) return;
      clearInterval(timer);
      const idx = inFlight.findIndex(t => t.id === msg.id);
      if (idx >= 0) inFlight.splice(idx, 1);
      log({ type: 'late_busy_reject', id: msg.id });
      send({ id: msg.id, error: { code: -32000, message: 'session busy: prompt already running' } });
    }, 10);
    return;
  }

  const slot = { id: msg.id, text };
  inFlight.push(slot);

  if (scenario === 'budget-cancel' && text === 't1') {
    // Hold T1 until the runner budget aborts it and drives session/cancel.
    return;
  }
  if (scenario === 'budget-cancel' && text === 't2') {
    t2BudgetAttempts += 1;
    if (t2BudgetAttempts === 1) {
      // First pipelined T2 stays queued and is collateral-cancelled.
      return;
    }
    setTimeout(() => complete(msg.id, 'reply-t2-recovered'), 20);
    return;
  }
  if (scenario === 'late-busy' && text === 't1') {
    const timer = setInterval(() => {
      if (!releaseFile || !existsSync(releaseFile)) return;
      clearInterval(timer);
      finish(msg.id, 'reply-t1');
    }, 10);
    return;
  }
  setTimeout(() => complete(msg.id, 'reply-' + text), 20);

  function complete(id, reply) {
    const idx = inFlight.findIndex(t => t.id === id);
    if (idx >= 0) inFlight.splice(idx, 1);
    sendUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply } });
    send({ id, result: { stopReason: 'end_turn' } });
  }
  function finish(id, reply) {
    const idx = inFlight.findIndex(t => t.id === id);
    if (idx >= 0) inFlight.splice(idx, 1);
    sendUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply } });
    send({ id, result: { stopReason: 'end_turn' } });
  }
});
log({ type: 'spawn', scenario });
`;

const HEAVY = 60_000;
const children: ChildProcessWithoutNullStreams[] = [];
const dirs: string[] = [];

afterEach(async () => {
  for (const c of children.splice(0)) {
    if (c.exitCode === null && c.signalCode === null) await killProcessTree(c).catch(() => {});
  }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function parseMarkers(stdout: string) {
  const re = /\x1b\]777;botmux:([a-z0-9_-]+):([A-Za-z0-9+/=]+)\x07/g;
  const out: Array<{ kind: string; payload: Record<string, any>; index: number }> = [];
  for (let m = re.exec(stdout); m; m = re.exec(stdout)) {
    out.push({ kind: m[1]!, payload: JSON.parse(Buffer.from(m[2]!, 'base64').toString('utf8')), index: m.index });
  }
  return out;
}

async function waitFor(predicate: () => boolean, timeoutMs = 20_000, label = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise(r => setTimeout(r, 15));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
}

interface Handle {
  stdout: string;
  logPath: string;
  frame: (f: Record<string, unknown>) => void;
  release: () => void;
  openGate: () => void;
}

function start(scenario: 'late-busy' | 'budget-cancel', extraArgs: string[] = []): Handle {
  const dir = mkdtempSync(join(tmpdir(), 'botmux-qoder-collateral-'));
  dirs.push(dir);
  const scriptPath = join(dir, 'fake-qoder.mjs');
  writeFileSync(scriptPath, FAKE, 'utf8');
  const bin = join(dir, 'qodercli');
  writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`, 'utf8');
  chmodSync(bin, 0o755);
  const releaseFile = join(dir, 'release.flag');
  const gateFile = join(dir, 'gate.flag');
  const logPath = join(dir, 'acp.jsonl');
  const cwd = join(dir, 'work');
  const configDir = join(dir, 'cfg');
  mkdirSync(cwd, { recursive: true });
  mkdirSync(configDir, { recursive: true });

  const child = spawnTsScript(resolve('src/qoder-runner.ts'), [
    '--qoder-bin', bin,
    '--cwd', cwd,
    '--config-dir', configDir,
    ...extraArgs,
  ], {
    env: {
      ...process.env,
      QODER_CR_SCENARIO: scenario,
      QODER_CR_RELEASE: releaseFile,
      QODER_CR_GATE: gateFile,
      QODER_CR_LOG: logPath,
    },
  }) as ChildProcessWithoutNullStreams;
  children.push(child);

  let stdout = '';
  child.stdout.on('data', chunk => { stdout += chunk.toString('utf8'); });
  child.stderr.on('data', () => { /* keep pipe drained */ });

  return {
    get stdout() { return stdout; },
    logPath,
    frame(frame) {
      const encoded = Buffer.from(JSON.stringify(frame), 'utf8').toString('base64');
      child.stdin.write(`::botmux-qodercli:${encoded}\n`);
    },
    release() { writeFileSync(releaseFile, 'go\n'); },
    openGate() { writeFileSync(gateFile, 'go\n'); },
  };
}

function promptTexts(logPath: string): string[] {
  if (!existsSync(logPath)) return [];
  return readFileSync(logPath, 'utf8')
    .trim().split('\n').filter(Boolean)
    .map(line => { try { return JSON.parse(line); } catch { return null; } })
    .filter(e => e?.type === 'rpc' && e.method === 'session/prompt')
    .map(e => e.text as string);
}

describe('qoder pipeline collateral recovery', () => {
  it('requeues and retries a LATE busy rejection that arrives after T1 final', async () => {
    const r = start('late-busy');
    await waitFor(() => /\x1b\]7501;state=idle/.test(r.stdout), 20_000, 'boot idle');

    r.frame({ type: 'prompt', text: 't1', turnId: 'cr-lb-1', dispatchAttempt: 1 });
    r.frame({ type: 'prompt', text: 't2', turnId: 'cr-lb-2', dispatchAttempt: 1 });
    await waitFor(() => promptTexts(r.logPath).filter(t => t === 't2').length === 1, 10_000, 'T2 pipelined');

    r.release();
    await waitFor(
      () => parseMarkers(r.stdout).some(m => m.kind === 'final' && m.payload.turnId === 'cr-lb-1'),
      15_000,
      'T1 final',
    );
    // Only now let the late busy rejection for T2 land.
    r.openGate();

    await waitFor(
      () => parseMarkers(r.stdout).some(m => m.kind === 'final' && m.payload.turnId === 'cr-lb-2' && !m.payload.errorCode),
      20_000,
      'T2 retried success final',
    );
    await new Promise(resolveDelay => setTimeout(resolveDelay, 150));

    const finals = parseMarkers(r.stdout).filter(m => m.kind === 'final' && (m.payload.turnId === 'cr-lb-1' || m.payload.turnId === 'cr-lb-2'));
    expect(finals.map(f => ({ turnId: f.payload.turnId, errorCode: f.payload.errorCode }))).toEqual([
      { turnId: 'cr-lb-1', errorCode: undefined },
      { turnId: 'cr-lb-2', errorCode: undefined },
    ]);
    const t2 = finals.find(f => f.payload.turnId === 'cr-lb-2')!;
    expect(String(t2.payload.content)).toContain('reply-t2');
    // T2 was sent twice: the busy-rejected attempt and the sequential retry.
    expect(promptTexts(r.logPath).filter(t => t === 't2')).toHaveLength(2);
  }, HEAVY);

  it('requeues a pipelined T2 collateral-cancelled by T1 budget exhaustion and completes it', async () => {
    const r = start('budget-cancel', ['--turn-timeout-ms', '250']);
    await waitFor(() => /\x1b\]7501;state=idle/.test(r.stdout), 20_000, 'boot idle');

    r.frame({ type: 'prompt', text: 't1', turnId: 'cr-bc-1', dispatchAttempt: 1 });
    r.frame({ type: 'prompt', text: 't2', turnId: 'cr-bc-2', dispatchAttempt: 1 });
    await waitFor(() => promptTexts(r.logPath).filter(t => t === 't2').length === 1, 10_000, 'T2 pipelined');

    await waitFor(
      () => parseMarkers(r.stdout).some(m => m.kind === 'final' && m.payload.turnId === 'cr-bc-1'),
      20_000,
      'T1 budget final',
    );
    const t1 = parseMarkers(r.stdout).find(m => m.kind === 'final' && m.payload.turnId === 'cr-bc-1')!;
    expect(t1.payload.errorCode).toBe('turn_budget_exhausted');

    await waitFor(
      () => parseMarkers(r.stdout).some(m => m.kind === 'final' && m.payload.turnId === 'cr-bc-2' && !m.payload.errorCode),
      20_000,
      'T2 recovered success final',
    );
    await new Promise(resolveDelay => setTimeout(resolveDelay, 150));

    // Exactly one T2 terminal: the collateral cancel must not emit a spurious
    // `cancelled` final before the retry succeeds.
    const t2Finals = parseMarkers(r.stdout).filter(m => m.kind === 'final' && m.payload.turnId === 'cr-bc-2');
    expect(t2Finals).toHaveLength(1);
    expect(t2Finals[0]!.payload.errorCode).toBeUndefined();
    expect(String(t2Finals[0]!.payload.content)).toContain('reply-t2-recovered');
    expect(promptTexts(r.logPath).filter(t => t === 't2')).toHaveLength(2);

    // Strict FIFO: T1 budget final before T2 recovered final.
    expect(t1.index).toBeLessThan(t2Finals[0]!.index);
  }, HEAVY);
});
