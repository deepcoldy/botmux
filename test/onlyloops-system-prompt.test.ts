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

    // New session: turn 1 gets inline fallback, turn 2 does NOT repeat it
    const s1 = new OnlyLoopsAcpSession({
      executable: bin,
      cwd: process.cwd(),
      env: process.env,
      appendSystemPrompt: hostPrompt,
    });
    try {
      await s1.prompt('Turn one', {}, new AbortController().signal);
      await s1.prompt('Turn two', {}, new AbortController().signal);
    } finally {
      await s1.close();
    }

    // Resumed legacy session: does NOT prepend again
    const s2 = new OnlyLoopsAcpSession({
      executable: bin,
      cwd: process.cwd(),
      env: process.env,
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
});
