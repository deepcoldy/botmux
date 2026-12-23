import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildCloseResultMessage,
  classifyRestartTeardown,
  classifyUnprovenTermination,
  mayRestoreWriteAdmission,
  normalizeDestroyResult,
} from '../src/adapters/backend/destroy-result.js';

describe('destroy-result normalization, write admission, and close IPC payload', () => {
  it('normalizes remote vs local destroy results safely', () => {
    expect(normalizeDestroyResult({ ok: 'yes' }, { remote: true })).toMatchObject({
      ok: false, error: 'remote_close_result_missing', recovery: 'uncertain',
    });
    for (const raw of [undefined, null, 'ok', 42, {}]) {
      expect(normalizeDestroyResult(raw, { remote: true }), `raw=${String(raw)}`).toMatchObject({ ok: false, recovery: 'uncertain' });
    }
    expect(normalizeDestroyResult(undefined, { remote: false })).toEqual({ ok: true });
    expect(normalizeDestroyResult({ ok: 'yes' }, { remote: false })).toEqual({ ok: true });
    const exact = { ok: false, taskId: 'sid-1', error: 'boom', recovery: 'irreversible' as const };
    expect(normalizeDestroyResult(exact, { remote: true })).toBe(exact);
  });

  it('restores write admission only for reversible failures', () => {
    expect(mayRestoreWriteAdmission({ ok: false, recovery: 'retryable' })).toBe(true);
    expect(mayRestoreWriteAdmission({ ok: false, recovery: 'uncertain' })).toBe(false);
    expect(mayRestoreWriteAdmission({ ok: false, recovery: 'irreversible' })).toBe(false);
    expect(mayRestoreWriteAdmission({ ok: false })).toBe(true);
    expect(mayRestoreWriteAdmission({ ok: true })).toBe(false);
  });

  it('carries recovery and lineage across close_result IPC and omits absent optional fields', () => {
    expect(buildCloseResultMessage('req-1', { ok: false, error: 'mojo_lineage_not_materialized', recovery: 'uncertain' })).toEqual({
      type: 'close_result', requestId: 'req-1', ok: false, error: 'mojo_lineage_not_materialized', recovery: 'uncertain',
    });
    expect(buildCloseResultMessage('req-2', { ok: true })).toEqual({ type: 'close_result', requestId: 'req-2', ok: true });
    expect(buildCloseResultMessage('req-3', { ok: false, taskId: 'sid-9', error: 'cancel failed', recovery: 'retryable' }))
      .toMatchObject({ taskId: 'sid-9', recovery: 'retryable' });
  });
});

describe('classifyRestartTeardown & worker.ts restart teardown fence', () => {
  it('allows respawn only on proven teardown and refuses timeout, rejection, resolved failure, or malformed remote result', () => {
    expect(classifyRestartTeardown({ kind: 'settled', raw: { ok: true } }, { remote: true })).toEqual({ mayRespawn: true });
    expect(classifyRestartTeardown({ kind: 'absent' }, { remote: false })).toEqual({ mayRespawn: true });
    expect(classifyRestartTeardown({ kind: 'absent' }, { remote: true })).toEqual({ mayRespawn: true });
    expect(classifyRestartTeardown({ kind: 'settled', raw: undefined }, { remote: false })).toEqual({ mayRespawn: true });

    expect(classifyRestartTeardown({ kind: 'timeout' }, { remote: true })).toMatchObject({
      mayRespawn: false, reason: 'restart_teardown_timeout', recovery: 'uncertain',
    });
    const rej = classifyRestartTeardown({ kind: 'rejected', error: new Error('cancel exploded') }, { remote: true });
    expect(rej).toMatchObject({ mayRespawn: false, recovery: 'uncertain' });
    expect(rej.reason).toContain('cancel exploded');

    expect(classifyRestartTeardown(
      { kind: 'settled', raw: { ok: false, error: 'mojo_lineage_not_materialized', recovery: 'uncertain' } },
      { remote: true },
    )).toEqual({ mayRespawn: false, reason: 'mojo_lineage_not_materialized', recovery: 'uncertain' });
    expect(classifyRestartTeardown(
      { kind: 'settled', raw: { ok: false, error: 'cancel not proven', recovery: 'retryable' } },
      { remote: true },
    )).toMatchObject({ mayRespawn: false, recovery: 'retryable' });

    for (const raw of [undefined, null, {}, { ok: 'yes' }, 'done', 0]) {
      expect(classifyRestartTeardown({ kind: 'settled', raw }, { remote: true }), `raw=${String(raw)}`).toMatchObject({ mayRespawn: false });
    }
  });

  // 源码结构护栏(K2)：restartCliProcess 在 worker 闭包里，决策已抽成 classifyRestartTeardown
  // （上面的行为用例覆盖），但「verdict 必须先于 killCli/respawn 生效」只能在源码上看到——
  // 否则就要起真实 worker。守的不变量：teardown 未证实时拒绝 respawn（不然会在可能仍存活的
  // 凭证子树上再起一条带新 env nonce 的 lineage），且这条路径绝不回滚 admission（mojo 后端 #803）。
  it('worker.ts refuses to respawn over an unproven teardown and never rolls admission back', () => {
    const src = readFileSync(join(import.meta.dirname, '../src/worker.ts'), 'utf-8');
    const restart = src.slice(src.indexOf('async function restartCliProcess('));
    const killCli = restart.search(/killCli\(\{\s*preservePending: opts\.preservePending,\s*preservePolicyCapability: true/);
    expect(killCli).toBeGreaterThan(-1);
    const code = restart.slice(0, killCli)
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .split('\n')
      .map(line => line.replace(/\/\/.*$/, ''))
      .join('\n');
    const verdict = code.indexOf('classifyRestartTeardown(');
    const guard = code.search(/if \(!\w+\.mayRespawn\)/);
    expect(verdict).toBeGreaterThan(-1);
    expect(guard).toBeGreaterThan(verdict);
    expect(code.indexOf('return', guard)).toBeGreaterThan(guard);
    expect(code).not.toMatch(/abortDestroySession/);
  });
});

describe('classifyUnprovenTermination', () => {
  it('routes only unsupported-platform to residual-close and keeps fence for alive, unscannable, and unknown kinds', () => {
    expect(classifyUnprovenTermination('unsupported-platform')).toEqual({
      outcome: 'residual-close', reason: 'mojo_local_termination_unprovable_on_platform',
    });
    expect(classifyUnprovenTermination('alive')).toEqual({
      outcome: 'fence', reason: 'mojo_local_child_termination_unproven',
    });
    expect(classifyUnprovenTermination('unscannable')).toEqual({
      outcome: 'fence', reason: 'mojo_local_termination_unscannable',
    });
    for (const kind of [undefined, '', 'contained-proven', 'diagnostic-clean', 'something-new']) {
      expect(classifyUnprovenTermination(kind).outcome, `kind=${String(kind)}`).toBe('fence');
    }
    const residual = [
      'unsupported-platform', 'alive', 'unscannable', 'contained-proven',
      'diagnostic-clean', undefined, 'bogus',
    ].filter(k => classifyUnprovenTermination(k).outcome === 'residual-close');
    expect(residual).toEqual(['unsupported-platform']);
  });
});
