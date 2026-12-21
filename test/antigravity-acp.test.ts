/** Behavior tests for ACP input integrity, ownership, cancellation and native compatibility. */
import { afterEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { runAntigravityAcp, type AntigravityAcpOptions } from '../src/services/antigravity-acp.js';
import { createAntigravityAcpAdapter } from '../src/adapters/cli/antigravity-acp.js';
import { createCliAdapterSync } from '../src/adapters/cli/registry.js';
import { antigravityPersistentCliVersion, antigravityTransport, invalidateAntigravityPersistentCliVersion, verifyAntigravityTransport } from '../src/services/antigravity-transport.js';
import { runnerFinalOutcome } from '../src/services/runner-final-outcome.js';
import { tsRunnerPrefix } from './helpers/ts-runner.js';
import { antigravityAcpStateDir } from '../src/services/antigravity-acp-state.js';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

/** Install a test-only peer behind the exact executable contract used by the transport. */
function fixture(mode = '') {
  const root = mkdtempSync(join(tmpdir(), 'botmux-agy-acp-')); roots.push(root);
  const executable = join(root, 'agy');
  const quote = (value: string): string => `'${value.replace(/'/g, "'\\''")}'`;
  writeFileSync(executable, `#!/bin/sh\nexec ${[tsRunnerPrefix().command, resolve('test/fixtures/fake-antigravity-acp.mjs')].map(quote).join(' ')} "$@"\n`, { mode: 0o700 });
  const log = join(root, 'calls.jsonl');
  writeFileSync(log, '');
  const sessions: string[] = [];
  const options: AntigravityAcpOptions = {
    executable, cwd: root, env: { ...process.env, BOTMUX_SESSION_ID: undefined, AGY_TEST_LOG: log, AGY_TEST_MODE: mode,
      BOTMUX_OWNER_OPEN_ID: 'ou_owner', __OWNER_OPEN_ID: 'ou_stale' },
    content: 'test prompt', onSession: id => sessions.push(id),
  };
  return { root, log, sessions, options,
    calls: () => readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) as Array<Record<string, unknown>> };
}

/** Wait on the peer's durable receipt, never on a fixed startup sleep. */
async function until(check: () => boolean): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('ACP peer did not record the expected request');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

describe('Antigravity ACP transport', () => {
  it('a pre-cancelled first turn leaves transcript authority and disk state untouched', async () => {
    const f = fixture();
    const controller = new AbortController(); controller.abort();
    await expect(runAntigravityAcp({ ...f.options, env: { ...f.options.env, HOME: f.root, BOTMUX_SESSION_ID: 'cancelled-topic' } },
      controller.signal)).rejects.toThrow();
    expect(existsSync(antigravityAcpStateDir('cancelled-topic', f.root))).toBe(false);
    expect(f.calls()).toEqual([]);
  });

  it('concurrent topics cannot execute a sibling interrupted task or change HOME', async () => {
    const f = fixture('recover-interrupted');
    const shared = join(f.root, '.gemini', 'antigravity-cli');
    mkdirSync(shared, { recursive: true });
    writeFileSync(join(shared, 'foreign-interrupted-task'), 'belongs to a different topic');
    const receipt = join(f.root, 'foreign-task-ran');
    const env = { ...f.options.env, HOME: f.root, AGY_TEST_RECOVERY_RECEIPT: receipt };
    await Promise.all(['topic-a', 'topic-b'].map(BOTMUX_SESSION_ID => runAntigravityAcp({
      ...f.options, env: { ...env, BOTMUX_SESSION_ID },
    }, new AbortController().signal)));
    expect(existsSync(receipt)).toBe(false);
    const launches = f.calls().filter(call => call.method === 'initialize');
    expect(launches).toHaveLength(2);
    expect(launches.every(call => call.home === f.root)).toBe(true);
    const names = launches.map(call => {
      const args = call.args as string[];
      expect(args).toContain('--app-data-dir');
      return args[args.indexOf('--app-data-dir') + 1];
    });
    expect(new Set(names).size).toBe(2);
    expect(readFileSync(join(shared, 'foreign-interrupted-task'), 'utf8')).toBe('belongs to a different topic');
  });

  it('reports native currentValue after a successful settings update rather than the requested level', async () => {
    const f = fixture('effort-override'); const values: unknown[] = [];
    await runAntigravityAcp({ ...f.options, effort: 'high', onReasoningEffort: level => values.push(level) }, new AbortController().signal);
    expect(values).toEqual(['low', 'medium']);
  });

  it('does not report an unconfirmed selection when the native settings request is rejected', async () => {
    const f = fixture('effort-denied'); const values: unknown[] = [];
    await expect(runAntigravityAcp({ ...f.options, effort: 'medium', onReasoningEffort: level => values.push(level) }, new AbortController().signal)).rejects.toThrow();
    expect(values).toEqual(['low']);
    expect(f.calls().some(c => c.method === 'session/prompt')).toBe(false);
  });

  it('clears effort on a native config_option_update to default', async () => {
    const f = fixture('effort-clear'); const values: unknown[] = [];
    await runAntigravityAcp({ ...f.options, effort: 'high', onReasoningEffort: level => values.push(level) }, new AbortController().signal);
    expect(values).toEqual(['low', 'high', null]);
  });

  it('an optional display observer failure does not stop the native business turn', async () => {
    const f = fixture();
    expect(await runAntigravityAcp({ ...f.options, effort: 'high', onReasoningEffort: () => { throw new Error('observer unavailable'); } },
      new AbortController().signal)).toBe('中文 complete answer');
  });

  it.each(['early-runtime', 'early-history-runtime'])('retains coalesced runtime updates without replaying load history: %s', async mode => {
    const f = fixture(mode); const runtime: Array<{ model?: string }> = [];
    expect(await runAntigravityAcp({ ...f.options, nativeSessionId: 'exact-native', onRuntime: value => runtime.push(value) }, new AbortController().signal))
      .toBe('中文 complete answer');
    expect(runtime.at(-1)?.model).toBe('early-model');
  });
  it('reports native default/restored models and subsequent configuration updates', async () => {
    const f = fixture('runtime');
    const runtime: unknown[] = [];
    await runAntigravityAcp({ ...f.options, nativeSessionId: 'exact-native', onRuntime: value => runtime.push(value) }, new AbortController().signal);
    expect(runtime).toEqual([
      { model: 'gemini-test', reasoningEffort: 'low' },
      { model: 'gemini-runtime-updated', reasoningEffort: 'medium' },
    ]);
  });

  it('uses the acknowledged native selection and keeps metadata callback failures cosmetic', async () => {
    const f = fixture();
    const runtime: unknown[] = [];
    await expect(runAntigravityAcp({ ...f.options, model: 'gemini-test-high', effort: 'high', onRuntime: value => {
      runtime.push(value); throw new Error('cosmetic failure');
    } }, new AbortController().signal)).resolves.toBe('中文 complete answer');
    expect(runtime.at(-1)).toEqual({ model: 'Gemini Test High', reasoningEffort: 'high' });
  });
  it('announces only the selection this turn runs on when set_model echoes base-only options later', async () => {
    const f = fixture('agy-1.5.4');
    const runtime: unknown[] = [];
    await runAntigravityAcp({ ...f.options, model: 'gemini-test-high', onRuntime: value => runtime.push(value) }, new AbortController().signal);
    expect(runtime).toEqual([{ model: 'Gemini Test High', reasoningEffort: 'high' }]);
  });
  it('delivers long UTF-8 multi-line prompts intact and returns only the final answer', async () => {
    const f = fixture();
    const content = '<user_message>\n' + '中文 😀 line\n'.repeat(2_000) + '</user_message>';
    expect(await runAntigravityAcp({ ...f.options, content }, new AbortController().signal)).toBe('中文 complete answer');
    const calls = f.calls();
    expect(calls.filter(call => call.method === 'session/prompt')).toHaveLength(1);
    expect(calls.find(call => call.method === 'session/prompt')?.params).toEqual({
      sessionId: 'native-agy-test-session', prompt: [{ type: 'text', text: content }],
    });
    expect(f.sessions).toEqual(['native-agy-test-session']);
    expect(calls.every(call => call.owner === 'ou_owner' && call.legacyOwner === 'ou_owner')).toBe(true);
  });

  it('restores only the exact native session and applies supported model configuration', async () => {
    const f = fixture();
    await runAntigravityAcp({ ...f.options, nativeSessionId: 'exact-native', model: 'gemini-test', effort: 'high' }, new AbortController().signal);
    const calls = f.calls();
    expect(calls.some(call => call.method === 'session/new')).toBe(false);
    expect(calls.find(call => call.method === 'session/load')?.params).toEqual({ sessionId: 'exact-native', cwd: f.root, mcpServers: [] });
    expect(calls.filter(call => call.method === 'session/set_config_option').map(call => call.params)).toEqual([
      { sessionId: 'exact-native', configId: 'model', value: 'gemini-test' },
      { sessionId: 'exact-native', configId: 'effort', value: 'high' },
    ]);
  });

  it('preserves CLI model aliases through the native ACP model catalog', async () => {
    const f = fixture();
    await runAntigravityAcp({ ...f.options, model: 'gemini-test-high', effort: 'high' }, new AbortController().signal);
    expect(f.calls().find(call => call.method === 'session/set_model')?.params).toEqual({
      sessionId: 'native-agy-test-session', modelId: 'gemini-test-high',
    });
    expect(f.calls().filter(call => call.method === 'session/set_config_option').map(call => call.params)).toEqual([
      { sessionId: 'native-agy-test-session', configId: 'effort', value: 'high' },
    ]);
  });

  it.each(['wrong-load', 'no-restore'])('does not fall back to a new conversation after %s', async mode => {
    const f = fixture(mode);
    await expect(runAntigravityAcp({ ...f.options, nativeSessionId: 'exact-native' }, new AbortController().signal)).rejects.toThrow();
    expect(f.calls().some(call => call.method === 'session/new' || call.method === 'session/prompt')).toBe(false);
  });

  it.each(['exit', 'invalid-json', 'foreign-update', 'permission', 'limit'])('fails instead of reporting a completed turn on %s', async mode => {
    const f = fixture(mode);
    await expect(runAntigravityAcp(f.options, new AbortController().signal)).rejects.toThrow();
    expect(f.calls().filter(call => call.method === 'session/prompt')).toHaveLength(1);
  });

  it('cancels a running prompt and reaps its owned native process without touching the test process', async () => {
    const f = fixture('hang');
    const controller = new AbortController();
    const task = runAntigravityAcp(f.options, controller.signal);
    // Bun's rejection matcher waits immediately; observe the task without
    // asserting until the test has delivered its cancellation signal.
    const rejected = task.catch((error: unknown) => error);
    await until(() => f.calls().some(call => call.method === 'session/prompt'));
    const pid = f.calls()[0].pid as number;
    controller.abort();
    const error = await rejected;
    expect(error).toBeInstanceOf(Error);
    expect(error).toHaveProperty('message', 'Antigravity ACP cancelled');
    await until(() => {
      try { return /^[ZX]/.test(execFileSync('ps', ['-p', String(pid), '-o', 'stat='], {
        encoding: 'utf8', timeout: 1_000, stdio: ['ignore', 'pipe', 'ignore'],
      }).trim()); } catch { return true; }
    });
    expect(() => process.kill(process.pid, 0)).not.toThrow();
  });

  it('records session/cancel before reaping when the peer acknowledges cancellation', async () => {
    // #5595: under Bun the immediate stdin.end()+SIGTERM could reach the process
    // group before the peer's readline consumed session/cancel. The runner now
    // waits for the cancelled-prompt ACK (bounded by a short grace), so the frame
    // is durably logged before teardown for an ACK-capable peer.
    const f = fixture('steer-hold');
    const controller = new AbortController();
    const task = runAntigravityAcp(f.options, controller.signal);
    const rejected = task.catch((error: unknown) => error);
    await until(() => f.calls().some(call => call.method === 'session/prompt'));
    controller.abort();
    const error = await rejected;
    expect(error).toBeInstanceOf(Error);
    expect(error).toHaveProperty('message', 'Antigravity ACP cancelled');
    expect(f.calls().some(call => call.method === 'session/cancel')).toBe(true);
  });

  it('does not send a prompt if the configured model is unavailable', async () => {
    const f = fixture();
    await expect(runAntigravityAcp({ ...f.options, model: 'missing-model' }, new AbortController().signal)).rejects.toThrow('configuration unavailable');
    expect(f.calls().some(call => call.method === 'session/prompt')).toBe(false);
  });
});

describe('Antigravity ACP opt-in', () => {
  it('keeps native defaults and selects ACP only for the requested adapter', () => {
    expect(antigravityTransport(undefined)).toBe('terminal');
    expect(antigravityTransport({ AGY_BOTMUX_TRANSPORT: 'acp' })).toBe('acp');
    expect(() => antigravityTransport({ AGY_BOTMUX_TRANSPORT: 'invalid' })).toThrow();
    expect(createCliAdapterSync('antigravity', '/bin/true').runnerFramedInput).not.toBe(true);
    expect(createCliAdapterSync('antigravity', '/bin/true', { antigravityTransport: 'acp' }).runnerFramedInput).toBe(true);
    expect(createCliAdapterSync('codex', '/bin/true', { antigravityTransport: 'acp' }).runnerFramedInput).not.toBe(true);
  });

  it('rejects unsupported permissions and forks, and resumes only when the exact native id exists', async () => {
    const adapter = createAntigravityAcpAdapter('/bin/true');
    const base = { sessionId: 'test', resume: false };
    expect(() => adapter.buildArgs({ ...base, disableCliBypass: true })).toThrow('interactive permissions');
    expect(() => adapter.buildArgs({ ...base, forkSession: true })).toThrow('fork');
    // A resume without a native id (warm reattach before the first session/new)
    // must not throw: the runner starts fresh instead of killing the reattach.
    const freshArgs = adapter.buildArgs({ ...base, resume: true });
    expect(freshArgs).not.toContain('--native-session-id');
    const resumeArgs = adapter.buildArgs({ ...base, resume: true, resumeSessionId: 'native-123' });
    expect(resumeArgs.slice(resumeArgs.indexOf('--native-session-id'))).toEqual(['--native-session-id', 'native-123']);
    const writes: string[] = [];
    expect(await adapter.writeInput({ write: text => { writes.push(text); } }, 'message')).toMatchObject({ submitted: false });
    expect(writes).toEqual([]);
  });

  it('never changes the transport of an already surviving pane', () => {
    const { root } = fixture();
    const base = { dataDir: root, sessionId: 'session', reattach: true };
    expect(() => verifyAntigravityTransport({ ...base, transport: 'terminal' })).not.toThrow();
    expect(() => verifyAntigravityTransport({ ...base, transport: 'acp' })).toThrow('surviving session');
    verifyAntigravityTransport({ ...base, transport: 'acp', reattach: false });
    expect(() => verifyAntigravityTransport({ ...base, transport: 'acp' })).not.toThrow();
    expect(() => verifyAntigravityTransport({ ...base, transport: 'terminal' })).toThrow('surviving session');
    mkdirSync(join(root, 'antigravity-transport'), { recursive: true });
    writeFileSync(join(root, 'antigravity-transport', 'session.txt'), 'bad-mode');
    expect(() => verifyAntigravityTransport({ ...base, transport: 'acp' })).toThrow();
  });

  it('maps ACP errors to failure while preserving other runner outcomes', () => {
    expect(runnerFinalOutcome('antigravity', 'execution_failed').status).toBe('failed');
    expect(runnerFinalOutcome('antigravity', 'cancelled').status).toBe('cancelled');
    expect(runnerFinalOutcome('antigravity', undefined).status).toBe('completed');
    expect(runnerFinalOutcome('mira', 'execution_failed').status).toBe('completed');
  });

  it.each(['terminal', 'acp'] as const)('keeps %s history authoritative across cold restarts and rejects a mode switch without rewriting its marker', transport => {
    const { root } = fixture();
    const opts = { dataDir: root, sessionId: 'cold-topic', reattach: false, transport };
    verifyAntigravityTransport(opts);
    const marker = join(root, 'antigravity-transport', 'cold-topic.txt');
    const previous = readFileSync(marker, 'utf8');
    expect(() => verifyAntigravityTransport({ ...opts, nativeSessionId: 'native-a' })).not.toThrow();
    expect(() => verifyAntigravityTransport({ ...opts, transport: transport === 'acp' ? 'terminal' : 'acp', nativeSessionId: 'native-a' })).toThrow();
    // The host can lose an ID during session/new; that must not bypass the pin.
    expect(() => verifyAntigravityTransport({ ...opts, transport: transport === 'acp' ? 'terminal' : 'acp' })).toThrow();
    expect(readFileSync(marker, 'utf8')).toBe(previous);
    expect(() => verifyAntigravityTransport({ ...opts, sessionId: 'new-topic', transport: transport === 'acp' ? 'terminal' : 'acp' })).not.toThrow();
  });

  it('treats a saved legacy conversation without a transport marker as terminal on a cold start', () => {
    const { root } = fixture();
    const opts = { dataDir: root, sessionId: 'legacy-topic', reattach: false, nativeSessionId: 'legacy-native' };
    expect(() => verifyAntigravityTransport({ ...opts, transport: 'acp' })).toThrow();
    expect(() => verifyAntigravityTransport({ ...opts, transport: 'terminal' })).not.toThrow();
  });

  it('persists Antigravity launch cliVersion for reattach without trusting later on-disk upgrades', () => {
    const { root } = fixture();
    const sid = '11111111-2222-3333-4444-555555555555';
    // Missing record fails closed on reattach.
    expect(antigravityPersistentCliVersion(root, sid, '1.5.23', true)).toBeUndefined();
    // Fresh launch persists the actual launched version.
    expect(antigravityPersistentCliVersion(root, sid, '1.5.18', false)).toBe('1.5.18');
    // Reattach reads the launched version regardless of a newer installed cliVersion.
    expect(antigravityPersistentCliVersion(root, sid, '1.5.23', true)).toBe('1.5.18');
    // A fresh launch with unknown version clears the stale record instead of inheriting it.
    expect(antigravityPersistentCliVersion(root, sid, 'unknown', false)).toBeUndefined();
    expect(antigravityPersistentCliVersion(root, sid, '1.5.23', true)).toBeUndefined();
    // Corrupt file or non-UUID sessionId fails closed on reattach.
    mkdirSync(join(root, 'sessions'), { recursive: true });
    writeFileSync(join(root, 'sessions', `${sid}.antigravity-cli-version`), '{not-json');
    expect(antigravityPersistentCliVersion(root, sid, undefined, true)).toBeUndefined();
    expect(antigravityPersistentCliVersion(root, '../escape', '1.5.23', true)).toBeUndefined();
  });

  it('invalidates the previous generation version record before a fresh commit so a crash leaves fail-closed state', () => {
    const { root } = fixture();
    const sid = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    // Previous generation committed 1.5.18 and a reattach reads it.
    expect(antigravityPersistentCliVersion(root, sid, '1.5.18', false)).toBe('1.5.18');
    expect(antigravityPersistentCliVersion(root, sid, undefined, true)).toBe('1.5.18');
    // Fresh generation transition: the worker invalidates the old record
    // before spawn and again before committing the new version. A crash in
    // that window (or a failed write) leaves NO record for the next reattach.
    invalidateAntigravityPersistentCliVersion(root, sid);
    expect(antigravityPersistentCliVersion(root, sid, undefined, true)).toBeUndefined();
    // The new generation commits its actual version; reattach trusts it even
    // when the on-disk installation reports a different version.
    expect(antigravityPersistentCliVersion(root, sid, '1.5.3', false)).toBe('1.5.3');
    expect(antigravityPersistentCliVersion(root, sid, '1.5.23', true)).toBe('1.5.3');
    // Invalidation respects the UUID session-id guard (no path traversal).
    expect(() => invalidateAntigravityPersistentCliVersion(root, '../escape')).not.toThrow();
  });

  it('propagates invalidation I/O failures instead of swallowing them (fail-closed fence)', () => {
    const { root } = fixture();
    const sid = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
    // Make `sessions` a regular file so removing `<sessions>/<sid>.record`
    // fails with ENOTDIR: the fence must surface the error to the worker,
    // which aborts the launch rather than trusting the stale record.
    writeFileSync(join(root, 'sessions'), 'not-a-directory');
    expect(() => invalidateAntigravityPersistentCliVersion(root, sid)).toThrow();
  });
});
