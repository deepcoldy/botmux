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
    // The notification predicate must accept both load-known and load-unknown
    // production variants; otherwise the hold hook and the assertion can both
    // miss a perfectly valid second notice under startup timing pressure.
    for (const key of [
      'worker.traex_auto_model.capacity_switch',
      'worker.traex_auto_model.capacity_switch_with_load',
      'worker.traex_auto_model.queued_backup',
      'worker.traex_auto_model.queued_backup_with_load',
    ] as const) {
      expect(t(key, { fromModel: 'core', toModel: 'backup', seconds: 5, load: 100 }))
        .toContain(modelOrderNoticeFragment);
    }
    // Last positional arg: hold the 2nd capacity-switch notice in the worker
    // until this test releases it after the third PTY submission (see fixture).
    const f = await fixture(true, 'ordered', false, undefined, undefined, undefined, undefined, undefined, undefined, true);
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
    const capacitySwitchNotices = () => f.messages.filter(message => message.type === 'user_notify'
      && message.message.includes(modelOrderNoticeFragment));
    // The switch notice travels on worker IPC while the submission travels on
    // the PTY. The fixture still holds the second notice here, proving that
    // submissions===3 does not imply both notices arrived; release it only now,
    // then wait on the SAME channel we assert. No fixed-delay race remains.
    expect(capacitySwitchNotices()).toHaveLength(1);
    f.releaseSecondModelOrderNotice();
    await f.wait(
      () => capacitySwitchNotices().length === 2,
      'both capacity-switch notices (core→backup, backup→last)',
    );
    expect(capacitySwitchNotices()).toHaveLength(2);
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
