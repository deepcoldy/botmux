import { writeFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { DaemonToWorker } from '../src/types.js';
import { t } from '../src/i18n/index.js';
import { fixture, rows, interruptionNote, interruptionNotices, modelOrderNoticeFragment, useTraexAutoModelIntegrationCleanup } from './helpers/traex-auto-model-integration.js';

useTraexAutoModelIntegrationCleanup();

describe("TraeX auto-model preflight and admission real Worker and PTY", () => {
  it('releases a cold-restored interrupted structured turn before accepting new input', async () => {
    const f = await fixture(false, false, false, undefined, false, undefined, false,
      undefined, 0, 0, false, false, undefined, undefined, undefined, true);
    await f.wait(() => f.logs.join('').includes('Cleared 1 stale structured turn(s)'), 'stale structured turn cleared');
    expect(interruptionNotices(f.messages)).toHaveLength(1);
    expect(f.logs.join('')).not.toContain('Ignoring prompt-ready heuristic while a structured turn is unfinished');

    f.child.send({ type: 'message', content: 'new request after cold recovery', turnId: 'om_after_recovery' } satisfies DaemonToWorker);
    await f.wait(() => rows(f.submissions).length === 1, 'new request submitted after recovery');
    expect(rows(f.submissions)[0]).toMatchObject({ model: 'core' });
    expect(rows(f.submissions)[0].text).toMatch(/^new request after cold recovery(?:\r|\n|$)/);
    expect(rows(f.submissions)[0].text).not.toContain('interrupted cold resume ask');
  }, 45_000);
  it('preflights a cold first turn before the only spawn and submits the original prompt once', async () => {
    const f = await fixture(true, 'ordered', false, undefined, false, undefined, true,
      undefined, 0, 0, false, false, undefined, undefined,
      { enabled: true, initialPrompt: 'cold preflight task' });
    await f.wait(() => rows(f.submissions).length === 1, 'cold prompt submitted');
    expect(rows(f.launches).map(row => row.model)).toEqual(['backup']);
    expect(rows(f.launches)[0].args).toContain('model_reasoning_effort="xhigh"');
    expect(rows(f.submissions)).toEqual([expect.objectContaining({ model: 'backup', text: 'cold preflight task' })]);
    expect(rows(f.rpcRequests).filter(row => row.method === 'model/list')).toHaveLength(1);
  }, 45_000);
  it.each(['failure', 'timeout'] as const)('fails open on a preflight probe %s without duplicating the first prompt', async probe => {
    const f = await fixture(true, 'ordered', false, undefined, false, undefined, true,
      undefined, 0, 0, false, false, undefined, undefined,
      { enabled: true, initialPrompt: `${probe} task`, probe, timeoutMs: 100 });
    await f.wait(() => rows(f.submissions).length === 1, `${probe} prompt submitted`);
    expect(rows(f.launches).map(row => row.model)).toEqual(['core']);
    expect(rows(f.submissions)).toEqual([expect.objectContaining({ model: 'core', text: `${probe} task` })]);
  }, 45_000);
  it('preflights an idle warm turn with exact resume, then keeps busy type-ahead on that model', async () => {
    const f = await fixture(true, 'ordered', false, undefined, false, undefined, false,
      'working', 0, 0, false, false, undefined, undefined, { enabled: true });
    f.child.send({ type: 'message', content: 'warm independent task', turnId: 'om_warm' } satisfies DaemonToWorker);
    await f.wait(() => rows(f.submissions).length === 1, 'warm task submitted');
    expect(rows(f.launches).map(row => row.model)).toEqual(['core', 'backup']);
    expect(rows(f.launches)[1].args).toContain(f.nativeId);
    expect(rows(f.submissions)[0]).toMatchObject({ model: 'backup' });
    expect(rows(f.submissions)[0].text).toMatch(/^warm independent task(?:\r|\n|$)/);
    const loadReads = rows(f.rpcRequests).filter(row => row.method === 'model/list').length;

    f.child.send({ type: 'message', content: 'busy correction', turnId: 'om_correction' } satisfies DaemonToWorker);
    await f.wait(() => rows(f.submissions).length === 2, 'busy correction submitted');
    expect(rows(f.launches).map(row => row.model)).toEqual(['core', 'backup']);
    expect(rows(f.submissions)[1]).toMatchObject({ model: 'backup', text: 'busy correction' });
    expect(rows(f.rpcRequests).filter(row => row.method === 'model/list')).toHaveLength(loadReads);
  }, 45_000);
  it('routes a durable dispatch through the same idle Worker admission before writing', async () => {
    const f = await fixture(true, 'ordered', false, undefined, false, undefined, false,
      'working', 0, 0, false, false, undefined, undefined, { enabled: true });
    f.child.send({ type: 'message', content: 'dispatch task', turnId: 'dispatch-turn', dispatchAttempt: 1 } satisfies DaemonToWorker);
    await f.wait(() => rows(f.submissions).length === 1, 'dispatch submitted');
    expect(rows(f.launches).map(row => row.model)).toEqual(['core', 'backup']);
    expect(rows(f.submissions)).toHaveLength(1);
    expect(rows(f.submissions)[0]).toMatchObject({ model: 'backup' });
    expect(rows(f.submissions)[0].text).toMatch(/^dispatch task(?:\r|\n|$)/);
  }, 45_000);});
