import { writeFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { DaemonToWorker } from '../src/types.js';
import { t } from '../src/i18n/index.js';
import { fixture, rows, interruptionNote, interruptionNotices, modelOrderNoticeFragment, useTraexAutoModelIntegrationCleanup } from './helpers/traex-auto-model-integration.js';

useTraexAutoModelIntegrationCleanup();

describe("TraeX auto-model quota and replacement recovery real Worker and PTY", () => {
  it('quota initial prompts use admission instead of bypassing persisted blocks', async () => {
    const f = await fixture(true, false, false, undefined, false, undefined, false, undefined, 0, 0, false, false,
      { code: 'usage_limit_exceeded', initial: true, blocked: true });
    await f.wait(() => f.messages.some(m => m.type === 'turn_terminal' && m.turnId === 'om_initial_quota' && m.status === 'failed'), 'blocked initial input settled');
    expect(rows(f.submissions)).toHaveLength(0);
  }, 45_000);
  it('quota initial fresh prompts recover on the discovered exact native session', async () => {
    const f = await fixture(true, false, false, undefined, false, undefined, true, undefined, 0, 0, false, false,
      { code: 'usage_limit_exceeded', initial: true });
    await f.wait(() => f.messages.some(m => m.type === 'turn_terminal' && m.turnId === 'om_initial_quota' && m.status === 'completed'), 'fresh initial recovery');
    expect(rows(f.launches).map(row => row.model)).toEqual(['core', 'backup', 'last']);
    expect(rows(f.submissions).filter(row => row.text.startsWith('initial quota task'))).toHaveLength(1);
    expect(rows(f.launches).slice(1).every(row => row.args.includes(f.nativeId))).toBe(true);
  }, 60_000);
  it('quota recovery preserves native identity, ordered models and one original input', async () => {
    const f = await fixture(true, false, false, undefined, false, undefined, false, undefined, 0, 0, false, false,
      { code: 'usage_limit_exceeded' });
    f.child.send({ type: 'message', content: 'original quota task', turnId: 'om_quota' } satisfies DaemonToWorker);
    await f.wait(() => f.messages.some(m => m.type === 'turn_terminal' && m.turnId === 'om_quota' && m.status === 'completed'), 'quota recovery complete');
    expect(rows(f.launches).map(row => row.model)).toEqual(['core', 'backup', 'last']);
    expect(rows(f.launches).every(row => row.args.includes(f.nativeId))).toBe(true);
    expect(rows(f.submissions).filter(row => row.text.startsWith('original quota task'))).toHaveLength(1);
    expect(rows(f.submissions).slice(1).every(row => row.text.includes(t('worker.traex_auto_model.continue_prompt')))).toBe(true);
    expect(f.messages.filter(m => m.type === 'turn_terminal' && m.turnId === 'om_quota')).toHaveLength(1);
    // Only the two structured failures query quotas; initial admission does not.
    expect(rows(f.rpcRequests).filter(row => row.method === 'debug/models')).toHaveLength(2);
  }, 60_000);
  it('quota mode stops after all models fail without cycling or replaying', async () => {
    const f = await fixture(true, false, false, undefined, false, undefined, false, undefined, 0, 0, false, false,
      { code: 'usageLimitExceeded', exhaustLast: true });
    f.child.send({ type: 'message', content: 'all depleted task', turnId: 'om_all' } satisfies DaemonToWorker);
    await f.wait(() => f.messages.some(m => m.type === 'turn_terminal' && m.turnId === 'om_all' && m.status === 'failed'), 'all quotas failed');
    expect(rows(f.launches).map(row => row.model)).toEqual(['core', 'backup', 'last']);
    expect(rows(f.submissions)).toHaveLength(3);
    expect(f.messages.filter(m => m.type === 'turn_terminal' && m.turnId === 'om_all')).toHaveLength(1);
  }, 60_000);
  it('quota mode does not turn ordinary rate limits into model switches', async () => {
    const f = await fixture(true, false, false, undefined, false, undefined, false, undefined, 0, 0, false, false,
      { code: 'rateLimitExceeded' });
    f.child.send({ type: 'message', content: 'rate limited task', turnId: 'om_rate' } satisfies DaemonToWorker);
    await f.wait(() => f.messages.some(m => m.type === 'turn_terminal' && m.turnId === 'om_rate' && m.status === 'failed'), 'ordinary failure');
    expect(rows(f.launches).map(row => row.model)).toEqual(['core']);
    expect(rows(f.submissions)).toHaveLength(1);
    expect(rows(f.rpcRequests).filter(row => row.method === 'debug/models')).toHaveLength(0);
  }, 45_000);
  it('keeps planned model recovery silent and still reports a later genuine crash', async () => {
    const f = await fixture(true, 'busy');
    f.child.send({ type: 'message', content: 'original ask', turnId: 'om_original' } satisfies DaemonToWorker);
    await f.wait(() => f.messages.some(message => message.type === 'user_notify' && message.message.includes('保持等待')), 'Auto exhaustion on last');
    expect(rows(f.launches).map(row => row.model)).toEqual(['core', 'backup', 'last']);
    expect(rows(f.launches).every(row => row.args.at(-1) === f.nativeId)).toBe(true);
    expect(rows(f.submissions)).toHaveLength(3);
    expect(rows(f.submissions)[1].text).toBe(t('worker.traex_auto_model.continue_prompt'));
    expect(rows(f.submissions)[2].text).toBe(t('worker.traex_auto_model.continue_prompt'));
    expect(interruptionNotices(f.messages)).toHaveLength(0);

    // The replacement's submitted continuation now owns the still-open turn.
    // Its real process death must arm the ordinary interruption scan again.
    await new Promise(resolveWait => setTimeout(resolveWait, 600));
    writeFileSync(f.crash, '1');
    await f.wait(() => f.messages.some(message => message.type === 'claude_exit'), 'genuine replacement crash');
    f.child.send({ type: 'restart', reason: 'cli_crash' } satisfies DaemonToWorker);
    await f.wait(() => interruptionNotices(f.messages).length === 1, 'genuine interruption notice');
    await f.wait(() => rows(f.submissions).length === 4, 'genuine restart continuation');
    expect(interruptionNotices(f.messages)[0]).toMatchObject({ turnId: 'om_original' });
    expect(rows(f.submissions)[3].text).toContain(interruptionNote());
    expect(rows(f.submissions).filter(row => row.text.startsWith('original ask'))).toHaveLength(1);
  }, 60_000);
  it('reports a replacement that exits before its first prompt instead of inheriting the planned cause', async () => {
    const f = await fixture(true, 'busy', false, undefined, false, undefined, false, undefined, 0, 0, true);
    f.child.send({ type: 'message', content: 'original ask', turnId: 'om_original' } satisfies DaemonToWorker);
    await f.wait(() => f.messages.some(message => message.type === 'claude_exit'), 'replacement exited before prompt');
    expect(f.messages.filter(message => message.type === 'prompt_ready')).toHaveLength(1);
    // Supply the daemon's normal crash-restart response; the fixture runs only
    // the real worker, so no daemon exists to answer claude_exit on its behalf.
    f.child.send({ type: 'restart', reason: 'cli_crash' } satisfies DaemonToWorker);
    await f.wait(() => interruptionNotices(f.messages).length === 1, 'failed replacement interruption notice');
    expect(interruptionNotices(f.messages)[0]).toMatchObject({ turnId: 'om_original' });
    expect(rows(f.launches).map(row => row.model)).toEqual(['core', 'backup', 'backup']);
    expect(rows(f.submissions).filter(row => row.text.startsWith('original ask'))).toHaveLength(1);
  }, 60_000);
  it('surfaces a failed Auto launch through the existing worker error path', async () => {
    const f = await fixture(true, 'busy');
    f.child.send({ type: 'message', content: 'original ask', turnId: 'om_original' } satisfies DaemonToWorker);
    await f.wait(() => rows(f.submissions).length === 1, 'original submit');
    writeFileSync(f.removeCliAfterCatalog, '1');
    await f.wait(() => f.messages.some(message => message.type === 'error'), 'failed Auto launch error');
    expect(rows(f.launches)).toHaveLength(1);
    expect(rows(f.submissions)).toHaveLength(1);
  }, 45_000);});
