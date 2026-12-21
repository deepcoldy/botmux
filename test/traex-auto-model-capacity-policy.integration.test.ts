import { writeFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { DaemonToWorker } from '../src/types.js';
import { t } from '../src/i18n/index.js';
import { fixture, rows, interruptionNote, interruptionNotices, modelOrderNoticeFragment, useTraexAutoModelIntegrationCleanup } from './helpers/traex-auto-model-integration.js';

useTraexAutoModelIntegrationCleanup();

describe("TraeX auto-model capacity policy real Worker and PTY", () => {
  it('when all loads are high, tries every allowlisted model in order, holds the last model and publishes its card identity', async () => {
    const f = await fixture(true, 'busy', false, { global: true, override: false });
    f.child.send({ type: 'message', content: 'original ask', turnId: 'om_first' } satisfies DaemonToWorker);
    await f.wait(() => f.messages.some(message => message.type === 'user_notify' && message.message.includes('保持等待')), 'final-model hold after trying all high-load models', 55_000);
    expect(rows(f.launches).map(row => row.model), f.logs.join('')).toEqual(['core', 'backup', 'last']);
    expect(rows(f.launches)[0].args).toContain('model_reasoning_effort="high"');
    expect(rows(f.launches)[0].args).toContain('model_backend_variant="standard"');
    expect(rows(f.launches)[1].args).toContain('model_reasoning_effort="xhigh"');
    expect(rows(f.launches)[1].args).toContain('model_backend_variant="standard"');
    expect(rows(f.launches)[2].args).toContain('model_reasoning_effort="xhigh"');
    expect(rows(f.launches)[2].args).toContain('model_backend_variant="max"');
    expect(rows(f.submissions).map(row => row.model)).toEqual(['core', 'backup', 'last']);
    await f.wait(() => f.messages.some(message => message.type === 'active_runtime' && message.model === 'last'), 'card model identity');
    expect(f.messages).toContainEqual(expect.objectContaining({ type: 'active_runtime', model: 'last',
      reasoningEffort: 'xhigh', modelBackendVariant: 'max' }));
    await f.wait(
      () => f.messages.filter(message => message.type === 'user_notify' && message.message.includes('120%')).length >= 2,
      '120% switch notifications',
    );
    expect(f.messages.filter(message => message.type === 'user_notify' && message.message.includes('160%'))).toHaveLength(1);
    expect(f.messages.filter(message => message.type === 'user_notify' && message.message.includes('120%'))).toHaveLength(2);
    await new Promise(resolveWait => setTimeout(resolveWait, 2_400));
    expect(rows(f.launches)).toHaveLength(3);
    expect(rows(f.submissions).filter(row => row.text.startsWith('original ask'))).toHaveLength(1);
    // Three launch catalogs and one load check for each queued candidate; no inference RPC.
    expect(rows(f.rpcRequests).map(row => row.method)).toEqual(
      Array.from({ length: 6 }, () => ['initialize', 'initialized', 'model/list']).flat(),
    );
    writeFileSync(f.release, 'go');
    f.child.send({ type: 'message', content: 'next ask', turnId: 'om_next' } satisfies DaemonToWorker);
    await f.wait(() => rows(f.submissions).some(row => row.text === 'next ask'), 'sticky input without repeated skill catalog');
    expect(rows(f.launches).map(row => row.model)).toEqual(['core', 'backup', 'last']);
    expect(f.messages).toContainEqual(expect.objectContaining({ type: 'active_runtime',
      traexAutoModelRuntime: expect.objectContaining({ model: 'last', waitingOnFinalModel: true }) }));
  }, 65_000);
  it('prefers the earlier available model, proceeds if it queues, then retains it for the next turn', async () => {
    // Last positional arg: hold the 2nd capacity-switch notice in the worker
    // for 1.8s (deterministic stand-in for CI IPC scheduling lag — see fixture).
    const f = await fixture(true, 'ordered', false, undefined, undefined, undefined, undefined, undefined, undefined, 1_800);
    f.child.send({ type: 'message', content: 'original ask', turnId: 'om_first' } satisfies DaemonToWorker);
    await f.wait(() => rows(f.submissions).length === 2, 'earlier available backup');
    expect(rows(f.launches).map(row => row.model)).toEqual(['core', 'backup']);
    expect(rows(f.launches)[1].args).toContain('model_reasoning_effort="xhigh"');
    expect(rows(f.launches)[1].args).toContain('model_backend_variant="standard"');
    expect(f.messages).toContainEqual(expect.objectContaining({ type: 'active_runtime',
      model: 'backup', reasoningEffort: 'xhigh', modelBackendVariant: 'standard' }));
    await f.wait(() => f.messages.some(message => message.type === 'screen_update'
      && message.content.includes('position 1000')), 'backup capacity viewport');
    f.child.send({ type: 'message', content: 'next ask', turnId: 'om_next' } satisfies DaemonToWorker);
    await f.wait(() => rows(f.submissions).length === 3, 'later model after backup queues');
    expect(rows(f.launches).map(row => row.model)).toEqual(['core', 'backup', 'last']);
    expect(rows(f.launches)[2].args).toContain('model_backend_variant="max"');
    expect(rows(f.submissions).filter(row => row.text.startsWith('next ask'))).toHaveLength(0);
    expect(rows(f.submissions).filter(row => row.text.startsWith('original ask'))).toHaveLength(1);
    // The switch notice travels on the worker IPC channel, the submission on
    // the PTY channel: submissions===3 does not imply both notices arrived.
    // Wait on the SAME channel we assert (loaded CI runners otherwise see 1);
    // this test injects a worker-side delay on the 2nd notice via
    // delaySecondModelOrderNoticeMs to make that ordering deterministic.
    await f.wait(
      () => f.messages.filter(message => message.type === 'user_notify'
        && message.message.includes(modelOrderNoticeFragment)).length === 2,
      'both capacity-switch notices (core→backup, backup→last)',
    );
    expect(f.messages.filter(message => message.type === 'user_notify' && message.message.includes(modelOrderNoticeFragment))).toHaveLength(2);
    for (const launch of rows(f.launches)) {
      expect(launch.args[0]).toBe('resume');
      expect(launch.args.at(-1)).toBe(f.nativeId);
    }
    await f.wait(() => f.messages.some(message => message.type === 'user_notify' && message.message.includes('保持等待')), 'final wait');
    await new Promise(resolveWait => setTimeout(resolveWait, 2_400));
    expect(rows(f.launches)).toHaveLength(3);
    expect(new Set(rows(f.rpcRequests).map(row => row.method))).toEqual(new Set(['initialize', 'initialized', 'model/list']));
    // Three launch catalogs and one load check for each queued candidate.
    expect(rows(f.rpcRequests).filter(row => row.method === 'model/list')).toHaveLength(6);
    writeFileSync(f.release, 'go');
    await f.wait(() => rows(f.submissions).some(row => row.text.startsWith('next ask')), 'next turn on retained model');
    expect(rows(f.launches).map(row => row.model)).toEqual(['core', 'backup', 'last']);
    expect(rows(f.submissions).filter(row => row.text.startsWith('next ask'))).toEqual([{ model: 'last', text: 'next ask' }]);
    expect(rows(f.submissions).slice(1).every(row => !row.text.includes('botmux_skills_refresh'))).toBe(true);
  }, 100_000);
  it('leaves capacity queues alone when the feature is disabled', async () => {
    const f = await fixture(false);
    f.child.send({ type: 'message', content: 'original ask', turnId: 'om_first' } satisfies DaemonToWorker);
    await f.wait(() => rows(f.submissions).length === 1, 'submit');
    await new Promise(resolveWait => setTimeout(resolveWait, 2_400));
    expect(rows(f.launches)).toHaveLength(1);
    expect(f.messages.filter(message => message.type === 'user_notify' && /白名单|allowlist/.test(message.message))).toHaveLength(0);
  }, 50_000);});
