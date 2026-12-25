import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { OnlyLoopsAcpSession } from '../src/services/onlyloops-acp.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeFakeAcpBin(scriptBody: string): { bin: string; logFile: string } {
  const dir = makeTempDir('botmux-ol-sp-');
  const bin = join(dir, 'fake-onlyloops.mjs');
  const logFile = join(dir, 'rpc.jsonl');
  writeFileSync(
    bin,
    `#!/usr/bin/env node\nimport fs from 'node:fs';\nimport readline from 'node:readline';\nconst LOG = ${JSON.stringify(logFile)};\nconst rl = readline.createInterface({ input: process.stdin });\nconst send = (obj) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...obj }) + '\\n');\nrl.on('line', (line) => {\n  const msg = JSON.parse(line);\n  fs.appendFileSync(LOG, JSON.stringify({ method: msg.method, params: msg.params }) + '\\n');\n${scriptBody}\n});\n`,
  );
  chmodSync(bin, 0o755);
  return { bin, logFile };
}

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('OnlyLoops ACP appendSystemPrompt transport', () => {
  it('passes _meta.appendSystemPrompt on session/new, session/load, and session/fork when server advertises capability, keeping prompt clean', async () => {
    const { bin, logFile } = makeFakeAcpBin(`
      if (msg.method === 'initialize') {
        send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { fork: {} }, _meta: { appendSystemPrompt: true } } } });
      } else if (msg.method === 'session/new') {
        send({ id: msg.id, result: { sessionId: 'fl-clean-1' } });
      } else if (msg.method === 'session/load') {
        send({ id: msg.id, result: { sessionId: msg.params.sessionId, loaded: true } });
      } else if (msg.method === 'session/fork') {
        send({ id: msg.id, result: { sessionId: 'fl-clean-fork' } });
      } else if (msg.method === 'session/prompt') {
        send({ method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } } } });
        send({ id: msg.id, result: { stopReason: 'end_turn' } });
      }
    `);

    const hostPrompt = '<botmux_routing>\nroute via host\n</botmux_routing>';

    // 1. session/new
    const s1 = new OnlyLoopsAcpSession({
      executable: bin,
      cwd: process.cwd(),
      env: process.env,
      appendSystemPrompt: hostPrompt,
    });
    try {
      await s1.prompt('Pure user question', {}, new AbortController().signal);
    } finally {
      await s1.close();
    }

    // 2. session/load
    const s2 = new OnlyLoopsAcpSession({
      executable: bin,
      cwd: process.cwd(),
      env: process.env,
      nativeSessionId: 'fl-clean-1',
      appendSystemPrompt: hostPrompt,
    });
    try {
      await s2.prompt('Follow-up question', {}, new AbortController().signal);
    } finally {
      await s2.close();
    }

    // 3. session/fork
    const s3 = new OnlyLoopsAcpSession({
      executable: bin,
      cwd: process.cwd(),
      env: process.env,
      forkFromSessionId: 'fl-clean-1',
      appendSystemPrompt: hostPrompt,
    });
    try {
      await s3.prompt('Forked question', {}, new AbortController().signal);
    } finally {
      await s3.close();
    }

    const calls = readFileSync(logFile, 'utf8')
      .trim()
      .split('\n')
      .map(l => JSON.parse(l) as { method: string; params: Record<string, unknown> });

    const newCall = calls.find(c => c.method === 'session/new');
    const loadCall = calls.find(c => c.method === 'session/load');
    const forkCall = calls.find(c => c.method === 'session/fork');
    expect((newCall?.params._meta as Record<string, unknown>)?.appendSystemPrompt).toBe(hostPrompt);
    expect((loadCall?.params._meta as Record<string, unknown>)?.appendSystemPrompt).toBe(hostPrompt);
    expect((forkCall?.params._meta as Record<string, unknown>)?.appendSystemPrompt).toBe(hostPrompt);

    const prompts = calls
      .filter(c => c.method === 'session/prompt')
      .map(c => ((c.params.prompt as Array<{ text?: string }>)[0]?.text ?? ''));
    expect(prompts).toEqual(['Pure user question', 'Follow-up question', 'Forked question']);
    for (const p of prompts) expect(p).not.toContain('<botmux_routing>');
  });

  it('falls back to prepending appendSystemPrompt inline on turn 1 only when talking to legacy OnlyLoops without capability', async () => {
    const { bin, logFile } = makeFakeAcpBin(`
      if (msg.method === 'initialize') {
        send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
      } else if (msg.method === 'session/new') {
        send({ id: msg.id, result: { sessionId: 'fl-legacy-1' } });
      } else if (msg.method === 'session/load') {
        send({ id: msg.id, result: { sessionId: msg.params.sessionId, loaded: true } });
      } else if (msg.method === 'session/prompt') {
        send({ method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } } } });
        send({ id: msg.id, result: { stopReason: 'end_turn' } });
      }
    `);

    const hostPrompt = '<botmux_routing>\nlegacy fallback\n</botmux_routing>';
    const sessionsDir = makeTempDir('botmux-ol-sp-sessions-');

    // New session: turn 1 gets inline fallback, turn 2 does NOT repeat it
    const s1 = new OnlyLoopsAcpSession({
      executable: bin,
      cwd: process.cwd(),
      env: process.env,
      sessionsDir,
      appendSystemPrompt: hostPrompt,
    });
    try {
      await s1.prompt('Turn one', {}, new AbortController().signal);
      await s1.prompt('Turn two', {}, new AbortController().signal);
    } finally {
      await s1.close();
    }

    // Resumed legacy session: the durable receipt proves injection, so do NOT prepend again
    const s2 = new OnlyLoopsAcpSession({
      executable: bin,
      cwd: process.cwd(),
      env: process.env,
      sessionsDir,
      nativeSessionId: 'fl-legacy-1',
      appendSystemPrompt: hostPrompt,
    });
    try {
      await s2.prompt('Turn three', {}, new AbortController().signal);
    } finally {
      await s2.close();
    }

    const calls = readFileSync(logFile, 'utf8')
      .trim()
      .split('\n')
      .map(l => JSON.parse(l) as { method: string; params: Record<string, unknown> });

    const newCall = calls.find(c => c.method === 'session/new');
    expect(newCall?.params._meta).toBeUndefined();

    const prompts = calls
      .filter(c => c.method === 'session/prompt')
      .map(c => ((c.params.prompt as Array<{ text?: string }>)[0]?.text ?? ''));
    expect(prompts[0]).toBe(`${hostPrompt}\n\nTurn one`);
    expect(prompts[1]).toBe('Turn two');
    expect(prompts[2]).toBe('Turn three');
  });

  it('replays legacy inline context after a crash between native ID publication and the first prompt, then proves it across restarts', async () => {
    const { bin, logFile } = makeFakeAcpBin(`
      if (msg.method === 'initialize') {
        send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
      } else if (msg.method === 'session/new') {
        send({ id: msg.id, result: { sessionId: 'fl-legacy-recovery' } });
      } else if (msg.method === 'session/load') {
        send({ id: msg.id, result: { sessionId: msg.params.sessionId, loaded: true } });
      } else if (msg.method === 'session/prompt') {
        send({ method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } } } });
        send({ id: msg.id, result: { stopReason: 'end_turn' } });
      }
    `);
    const hostPrompt = '<botmux_routing>\nrecovery boundary\n</botmux_routing>';
    const sessionsDir = makeTempDir('botmux-ol-sp-recovery-');
    const controller = new AbortController();
    let nativeSessionId = '';
    const first = new OnlyLoopsAcpSession({
      executable: bin,
      cwd: process.cwd(),
      env: process.env,
      sessionsDir,
      appendSystemPrompt: hostPrompt,
      onSession(id) {
        nativeSessionId = id;
        controller.abort();
      },
    });
    await expect(first.prompt('Original opening turn', {}, controller.signal)).rejects.toThrow();
    await first.close();
    expect(nativeSessionId).toBe('fl-legacy-recovery');

    const readCalls = () => readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean)
      .map(line => JSON.parse(line) as { method: string; params: Record<string, unknown> });
    expect(readCalls().filter(call => call.method === 'session/prompt')).toEqual([]);

    const resumed = new OnlyLoopsAcpSession({
      executable: bin,
      cwd: process.cwd(),
      env: process.env,
      sessionsDir,
      nativeSessionId,
      appendSystemPrompt: hostPrompt,
    });
    await resumed.prompt('Replayed opening turn', {}, new AbortController().signal);
    await resumed.prompt('Ordinary second turn', {}, new AbortController().signal);
    await resumed.close();

    // A separate process can now prove the exact prompt reached native history.
    const confirmed = new OnlyLoopsAcpSession({
      executable: bin,
      cwd: process.cwd(),
      env: process.env,
      sessionsDir,
      nativeSessionId,
      appendSystemPrompt: hostPrompt,
    });
    await confirmed.prompt('Confirmed restart', {}, new AbortController().signal);
    await confirmed.close();

    const calls = readCalls();
    expect(calls.filter(call => call.method === 'session/load')).toHaveLength(2);
    const prompts = calls.filter(call => call.method === 'session/prompt')
      .map(call => ((call.params.prompt as Array<{ text?: string }>)[0]?.text ?? ''));
    expect(prompts).toEqual([
      `${hostPrompt}\n\nReplayed opening turn`,
      'Ordinary second turn',
      'Confirmed restart',
    ]);
  });

  it('requires fork injection proof without repeating a confirmed legacy prompt in the forked history', async () => {
    const { bin, logFile } = makeFakeAcpBin(`
      if (msg.method === 'initialize') {
        send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { fork: {} } } } });
      } else if (msg.method === 'session/new') {
        send({ id: msg.id, result: { sessionId: 'fl-legacy-source' } });
      } else if (msg.method === 'session/fork') {
        send({ id: msg.id, result: { sessionId: msg.params.sessionId + '-fork' } });
      } else if (msg.method === 'session/load') {
        send({ id: msg.id, result: { sessionId: msg.params.sessionId, loaded: true } });
      } else if (msg.method === 'session/prompt') {
        send({ method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } } } });
        send({ id: msg.id, result: { stopReason: 'end_turn' } });
      }
    `);
    const hostPrompt = '<botmux_routing>\nfork boundary\n</botmux_routing>';
    const sessionsDir = makeTempDir('botmux-ol-sp-fork-receipt-');
    const controller = new AbortController();
    const source = new OnlyLoopsAcpSession({
      executable: bin,
      cwd: process.cwd(),
      env: process.env,
      sessionsDir,
      appendSystemPrompt: hostPrompt,
      onSession() { controller.abort(); },
    });
    await expect(source.prompt('Never dispatched', {}, controller.signal)).rejects.toThrow();
    await source.close();

    // Crash both fork shapes immediately after destination ID publication.
    const unprovenFork = new OnlyLoopsAcpSession({
      executable: bin,
      cwd: process.cwd(),
      env: process.env,
      sessionsDir,
      forkFromSessionId: 'fl-legacy-source',
      appendSystemPrompt: hostPrompt,
      onSession() { throw new Error('unproven fork publication failed'); },
    });
    await expect(unprovenFork.prompt('Never dispatched fork', {}, new AbortController().signal))
      .rejects.toThrow('unproven fork publication failed');
    await unprovenFork.close();

    // No prompt or receipt reached the fork, so its subsequent load must recover inline.
    const recoveredFork = new OnlyLoopsAcpSession({
      executable: bin,
      cwd: process.cwd(),
      env: process.env,
      sessionsDir,
      nativeSessionId: 'fl-legacy-source-fork',
      appendSystemPrompt: hostPrompt,
    });
    await recoveredFork.prompt('Fork replay', {}, new AbortController().signal);
    await recoveredFork.close();

    // A matching source receipt is copied BEFORE the destination ID is published.
    const confirmedFork = new OnlyLoopsAcpSession({
      executable: bin,
      cwd: process.cwd(),
      env: process.env,
      sessionsDir,
      forkFromSessionId: 'fl-legacy-source-fork',
      appendSystemPrompt: hostPrompt,
      onSession() { throw new Error('confirmed fork publication failed'); },
    });
    await expect(confirmedFork.prompt('Never dispatched confirmed fork', {}, new AbortController().signal))
      .rejects.toThrow('confirmed fork publication failed');
    await confirmedFork.close();
    const confirmedLoad = new OnlyLoopsAcpSession({
      executable: bin,
      cwd: process.cwd(),
      env: process.env,
      sessionsDir,
      nativeSessionId: 'fl-legacy-source-fork-fork',
      appendSystemPrompt: hostPrompt,
    });
    await confirmedLoad.prompt('Fork restart', {}, new AbortController().signal);
    await confirmedLoad.close();

    const calls = readFileSync(logFile, 'utf8').trim().split('\n')
      .map(line => JSON.parse(line) as { method: string; params: Record<string, unknown> });
    const prompts = calls.filter(call => call.method === 'session/prompt')
      .map(call => ((call.params.prompt as Array<{ text?: string }>)[0]?.text ?? ''));
    expect(prompts).toEqual([
      `${hostPrompt}\n\nFork replay`,
      'Fork restart',
    ]);
  });

  it('rejects a stale prompt digest, injects the replacement once, and then keeps later restarts clean', async () => {
    const { bin, logFile } = makeFakeAcpBin(`
      if (msg.method === 'initialize') {
        send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
      } else if (msg.method === 'session/new') {
        send({ id: msg.id, result: { sessionId: 'fl-legacy-digest' } });
      } else if (msg.method === 'session/load') {
        send({ id: msg.id, result: { sessionId: msg.params.sessionId, loaded: true } });
      } else if (msg.method === 'session/prompt') {
        send({ method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } } } });
        send({ id: msg.id, result: { stopReason: 'end_turn' } });
      }
    `);
    const sessionsDir = makeTempDir('botmux-ol-sp-digest-');
    const hostA = '<botmux_routing>HOST-A</botmux_routing>';
    const hostB = '<botmux_routing>HOST-B</botmux_routing>';
    const first = new OnlyLoopsAcpSession({
      executable: bin, cwd: process.cwd(), env: process.env, sessionsDir, appendSystemPrompt: hostA,
    });
    await first.prompt('a1', {}, new AbortController().signal);
    await first.close();

    const changed = new OnlyLoopsAcpSession({
      executable: bin, cwd: process.cwd(), env: process.env, sessionsDir,
      nativeSessionId: 'fl-legacy-digest', appendSystemPrompt: hostB,
    });
    await changed.prompt('b1', {}, new AbortController().signal);
    await changed.prompt('b2', {}, new AbortController().signal);
    await changed.close();
    const confirmed = new OnlyLoopsAcpSession({
      executable: bin, cwd: process.cwd(), env: process.env, sessionsDir,
      nativeSessionId: 'fl-legacy-digest', appendSystemPrompt: hostB,
    });
    await confirmed.prompt('b3', {}, new AbortController().signal);
    await confirmed.close();

    const prompts = readFileSync(logFile, 'utf8').trim().split('\n')
      .map(line => JSON.parse(line) as { method: string; params: Record<string, unknown> })
      .filter(call => call.method === 'session/prompt')
      .map(call => ((call.params.prompt as Array<{ text?: string }>)[0]?.text ?? ''));
    expect(prompts).toEqual([`${hostA}\n\na1`, `${hostB}\n\nb1`, 'b2', 'b3']);
  });

  it('heals transient receipt write failures on later clean turns for both inline recovery and inherited forks', async () => {
    const { bin, logFile } = makeFakeAcpBin(`
      if (msg.method === 'initialize') {
        send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { fork: {} } } } });
      } else if (msg.method === 'session/new') {
        send({ id: msg.id, result: { sessionId: 'fl-legacy-flaky' } });
      } else if (msg.method === 'session/fork') {
        send({ id: msg.id, result: { sessionId: msg.params.sessionId + '-fork' } });
      } else if (msg.method === 'session/load') {
        send({ id: msg.id, result: { sessionId: msg.params.sessionId, loaded: true } });
      } else if (msg.method === 'session/prompt') {
        send({ method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } } } });
        send({ id: msg.id, result: { stopReason: 'end_turn' } });
      }
    `);
    const sessionsDir = makeTempDir('botmux-ol-sp-flaky-');
    const hostPrompt = '<botmux_routing>HOST-PARTIAL</botmux_routing>';
    const sourceBlocker = join(sessionsDir, 'fl-legacy-flaky');
    writeFileSync(sourceBlocker, 'receipt directory is temporarily unavailable');
    const source = new OnlyLoopsAcpSession({
      executable: bin, cwd: process.cwd(), env: process.env, sessionsDir, appendSystemPrompt: hostPrompt,
    });
    await source.prompt('source one', {}, new AbortController().signal);
    rmSync(sourceBlocker);
    await source.prompt('source two', {}, new AbortController().signal);
    await source.close();
    const sourceRestart = new OnlyLoopsAcpSession({
      executable: bin, cwd: process.cwd(), env: process.env, sessionsDir,
      nativeSessionId: 'fl-legacy-flaky', appendSystemPrompt: hostPrompt,
    });
    await sourceRestart.prompt('source after restart', {}, new AbortController().signal);
    await sourceRestart.close();

    const forkBlocker = join(sessionsDir, 'fl-legacy-flaky-fork');
    writeFileSync(forkBlocker, 'fork receipt directory is temporarily unavailable');
    const fork = new OnlyLoopsAcpSession({
      executable: bin, cwd: process.cwd(), env: process.env, sessionsDir,
      forkFromSessionId: 'fl-legacy-flaky', appendSystemPrompt: hostPrompt,
    });
    await fork.prompt('fork one', {}, new AbortController().signal);
    rmSync(forkBlocker);
    await fork.prompt('fork two', {}, new AbortController().signal);
    await fork.close();
    const forkRestart = new OnlyLoopsAcpSession({
      executable: bin, cwd: process.cwd(), env: process.env, sessionsDir,
      nativeSessionId: 'fl-legacy-flaky-fork', appendSystemPrompt: hostPrompt,
    });
    await forkRestart.prompt('fork after restart', {}, new AbortController().signal);
    await forkRestart.close();

    const prompts = readFileSync(logFile, 'utf8').trim().split('\n')
      .map(line => JSON.parse(line) as { method: string; params: Record<string, unknown> })
      .filter(call => call.method === 'session/prompt')
      .map(call => ((call.params.prompt as Array<{ text?: string }>)[0]?.text ?? ''));
    expect(prompts).toEqual([
      `${hostPrompt}\n\nsource one`,
      'source two',
      'source after restart',
      'fork one',
      'fork two',
      'fork after restart',
    ]);
  });
});
