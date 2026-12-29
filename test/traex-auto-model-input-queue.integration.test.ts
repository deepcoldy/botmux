import { writeFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { DaemonToWorker } from '../src/types.js';
import { t } from '../src/i18n/index.js';
import { fixture, rows, interruptionNote, interruptionNotices, modelOrderNoticeFragment, useTraexAutoModelIntegrationCleanup } from './helpers/traex-auto-model-integration.js';

useTraexAutoModelIntegrationCleanup();

describe("TraeX auto-model input queue and worker restart real Worker and PTY", () => {
  it.each([
    ['while busy', 'normal'], ['after idle', 'normal'],
    ['while busy', 'legacy'], ['while busy', 'off'],
    ['while busy', 'delayed'], ['while busy', 'missing'],
  ] as const)('submits an IM arriving %s after an attribution timeout with %s native status', async (arrival, nativeStatus) => {
    // Exercise a loaded PTY: receipt later than the old 24 ms test budget,
    // still inside the adapter's normal submit window. No rollout until release.
    const receipt = arrival === 'while busy' && nativeStatus === 'normal' ? { submission: 1, ms: 120 } : undefined;
    const f = await fixture(true, false, false, undefined, false, undefined, false, 'delayed-first-rollout',
      0, 0, false, false, undefined, receipt, undefined, false, false, false, 0, undefined, nativeStatus);
    const readyCount = () => f.messages.filter(message => message.type === 'prompt_ready').length;
    const readyBefore = readyCount();
    f.sendInput('first request with delayed rollout', 'om_first');
    await f.wait(() => rows(f.submissions).length === 1, 'first input accepted by TraeX');
    if (nativeStatus === 'normal') {
      await f.wait(() => f.logs.join('').includes('status received (state=working)'), 'TraeX reports working');
    }
    const sendFollowUp = () => f.sendInput('second request that was queued', 'om_second');
    if (arrival === 'while busy') sendFollowUp();
    // The unconfirmed/quarantined head is governed by the worker's 30s bounded
    // submit-verification lease (this fixture only shortens the confirmed-start
    // grace to 1.5s), and the quarantine release + prune + IPC emit + poll need
    // extra wall time on a saturated host. Give the exact-event wait room
    // above that lease; the predicate is unchanged (exact turn + reason), so
    // a real attribution regression still fails — just after the bounded wait.
    await f.wait(() => f.messages.some(message => message.type === 'turn_input_superseded'
      && message.turnId === 'om_first' && message.reason === 'structured_pre_start_expired'),
      'first attribution expired', 50_000);
    // Give post-retirement flush retries a chance to run while the stale
    // composer is visible but native working still owns the session.
    if (arrival === 'while busy') await new Promise(resolveWait => setTimeout(resolveWait, 800));
    expect(rows(f.submissions)).toHaveLength(1);
    if (nativeStatus === 'normal') expect(readyCount()).toBe(readyBefore);
    if (nativeStatus === 'legacy') expect(f.logs.join('')).toContain('reports not parsed');
    if (nativeStatus === 'off') expect(f.logs.join('')).not.toContain('status received');
    if (nativeStatus === 'delayed') {
      await f.wait(() => f.logs.join('').includes('status received (state=working)'), 'late native working report');
      expect(rows(f.submissions)).toHaveLength(1);
    }

    writeFileSync(f.release, 'finish first native turn');
    if (arrival === 'after idle') await f.wait(() => readyCount() > readyBefore, 'TraeX composer is ready');
    if (arrival === 'after idle') sendFollowUp();
    await f.wait(() => f.messages.some(message => message.type === 'turn_terminal'
      && message.turnId === 'om_second' && message.status === 'completed'), 'queued IM submitted and completed', 8_000);
    expect(rows(f.submissions).map(row => row.text.split(/[\r\n]/)[0])).toEqual([
      'first request with delayed rollout', 'second request that was queued',
    ]);
    expect(rows(f.launches).map(row => row.model)).toEqual(['core']);
    // 90s covers the 50s attribution wait plus cold fixture startup and the
    // bounded 8s successor-terminal wait on a starved self-hosted slot.
  }, 90_000);

  it('adopts positive native completion observed before attribution retirement', async () => {
    const f = await fixture(true, false, false, undefined, false, undefined, false, 'delayed-first-rollout',
      0, 0, false, false, undefined, undefined, undefined, false, false, false, 0, undefined, 'early');
    f.sendInput('first request completes before retirement', 'om_first');
    await f.wait(() => rows(f.submissions).length === 1, 'first input accepted by TraeX');
    // Let the early unmatched native user+terminal and OSC done drain while the
    // structured mark remains unstarted and its attribution lease stays valid.
    await new Promise(resolve => setTimeout(resolve, 1_500));
    f.sendInput('second request after early completion', 'om_second');
    await f.wait(() => f.messages.some(message => message.type === 'turn_input_superseded'
      && message.turnId === 'om_first' && message.reason === 'structured_pre_start_expired'),
      'first attribution expired', 50_000);
    await f.wait(() => f.messages.some(message => message.type === 'turn_terminal'
      && message.turnId === 'om_second' && message.status === 'completed'), 'successor uses the retained completion proof', 8_000);
    expect(rows(f.submissions).map(row => row.text.split(/[\r\n]/)[0])).toEqual([
      'first request completes before retirement', 'second request after early completion',
    ]);
  }, 90_000);

  it('submits a late follow-up after an expired attribution, native completion and rename', async () => {
    const f = await fixture(true, false, false, undefined, false, undefined, false, 'delayed-first-rollout');
    const readyCount = () => f.messages.filter(message => message.type === 'prompt_ready').length;
    const before = readyCount();
    f.sendInput('opening request with delayed rollout', 'om_first');
    await f.wait(() => rows(f.submissions).length === 1, 'first native submit');
    await f.wait(() => f.messages.some(message => message.type === 'turn_input_superseded'
      && message.turnId === 'om_first' && message.reason === 'structured_pre_start_expired'),
    'first attribution expired', 50_000);
    writeFileSync(f.release, 'finish the first native turn');
    await f.wait(() => readyCount() > before, 'first native turn finished');

    const beforeRename = readyCount();
    f.child.send({ type: 'rename_session', title: 'Renamed test thread' } satisfies DaemonToWorker);
    await f.wait(() => f.logs.join('').includes('Native session rename command sent'), 'rename sent');
    await f.wait(() => readyCount() > beforeRename, 'native composer ready after rename');
    f.sendInput('follow-up arriving after rename', 'om_second');
    await f.wait(() => f.messages.some(message => message.type === 'turn_terminal'
      && message.turnId === 'om_second' && message.status === 'completed'), 'follow-up completed', 8_000);
    expect(rows(f.submissions).map(row => row.text.split(/[\r\n]/)[0])).toEqual([
      'opening request with delayed rollout', 'follow-up arriving after rename',
    ]);
    expect(rows(f.launches).map(row => row.model)).toEqual(['core']);
  }, 90_000);

  it('buffers rapid fresh-start follow-ups until capacity switches to a working model', async () => {
    const f = await fixture(true, 'ordered', false, undefined, false, undefined, true, 'delayed-first-queue');
    f.child.send({ type: 'message', content: 'first request', turnId: 'om_first' } satisfies DaemonToWorker);
    await f.wait(() => rows(f.submissions).length === 1, 'first request before activity repaint');
    f.child.send({ type: 'message', content: 'second request', turnId: 'om_second' } satisfies DaemonToWorker);
    f.child.send({ type: 'message', content: 'third request', turnId: 'om_third' } satisfies DaemonToWorker);
    await new Promise(resolveWait => setTimeout(resolveWait, 300));
    expect(rows(f.submissions)).toHaveLength(1);
    await f.wait(() => rows(f.submissions).length === 4, 'recovery and both buffered requests');
    expect(rows(f.launches).map(row => row.model)).toEqual(['core', 'backup']);
    expect(rows(f.submissions).filter(row => row.text.startsWith('first request'))).toHaveLength(1);
    expect(rows(f.submissions).slice(-2).map(row => ({ text: row.text.split(/[\r\n]/)[0], model: row.model }))).toEqual([
      { text: 'second request', model: 'backup' }, { text: 'third request', model: 'backup' },
    ]);
    expect(rows(f.launches)[1].args).toContain(f.nativeId);
  }, 45_000);
  it('submits healthy running follow-ups in order on the current model', async () => {
    const f = await fixture(true, false, false, undefined, false, undefined, false, 'working');
    f.child.send({ type: 'message', content: 'original working ask', turnId: 'om_working' } satisfies DaemonToWorker);
    await f.wait(() => rows(f.submissions).length === 1, 'original working submit');
    const started = performance.now();
    const heartbeatStartMs = Date.now();
    f.measurements.length = 0;
    f.child.send({ type: 'message', content: 'healthy correction one', turnId: 'om_one' } satisfies DaemonToWorker);
    f.child.send({ type: 'message', content: 'healthy correction two', turnId: 'om_two' } satisfies DaemonToWorker);
    await f.wait(() => rows(f.submissions).length === 3, 'both running corrections');
    const elapsedMs = performance.now() - started;
    // Promptness canary for two healthy type-ahead writes. The warm burst is
    // 0.25-0.76s alone, but under the self-hosted pool's 30/30 whole-host
    // saturation scheduler starvation alone stretched it to 2.5-4.1s
    // (issue #5518, run 50168543004) without any queue/attribution wait. The
    // suites run in the Bun serial tail, removing the in-shard cold-start herd;
    // the ceiling still has to tolerate residual cross-shard host contention,
    // so it is deliberately a gross-stall tripwire (~2x the observed 4.1s
    // worst case) rather than a tight latency bound. It cannot distinguish a
    // single extra 2s deferred recheck from noise (2s < 8s); that band is not
    // gated here. Real correctness/order regressions are caught by the exact
    // submission-text/model assertions below and by the attribution tests.
    expect(elapsedMs).toBeLessThan(8_000);
    expect(rows(f.submissions).map(row => row.text.split(/[\r\n]/)[0])).toEqual([
      'original working ask', 'healthy correction one', 'healthy correction two',
    ]);
    expect(rows(f.submissions).slice(1).every(row => !row.text.includes('botmux_skills_refresh'))).toBe(true);
    expect(rows(f.launches).map(row => row.model)).toEqual(['core']);
    const heartbeats = f.measurements.filter(row => row.type === 'admission_heartbeat' && row.atMs >= heartbeatStartMs);
    const captures = f.measurements.filter(row => row.type === 'admission_capture').map(row => row.elapsedMs);
    if (!process.env.BOTMUX_TEST_WORKER_BINARY) expect(heartbeats.length).toBeGreaterThan(0);
    console.log(JSON.stringify({ measurement: 'real-worker-running-additions',
      backend: process.env.BOTMUX_TEST_WORKER_BACKEND ?? 'tmux', count: 2, elapsedMs,
      heartbeatTicks: heartbeats.length, maxHeartbeatGapMs: Math.max(0, ...heartbeats.map(row => row.gapMs)),
      captureCount: captures.length, captureMs: captures }));
  }, 45_000);
  it('keeps a successive input queued after the preceding write changes Working to capacity', async () => {
    const f = await fixture(true, false, false, undefined, false, undefined, false, 'queue-after-second');
    f.child.send({ type: 'message', content: 'original working ask', turnId: 'om_working' } satisfies DaemonToWorker);
    await f.wait(() => rows(f.submissions).length === 1, 'original working submit');
    f.child.send({ type: 'message', content: 'correction changes capacity', turnId: 'om_capacity' } satisfies DaemonToWorker);
    f.child.send({ type: 'message', content: 'held successor', turnId: 'om_held' } satisfies DaemonToWorker);
    await f.wait(() => rows(f.submissions).length >= 2, 'correction submitted');
    // The fake CLI received both real type-ahead writes before its capacity
    // repaint and appended their receipts in one observation window (1 -> 3).
    // Receipt is not execution: the native FIFO must still hold both successors.
    expect(rows(f.submissions).map(row => row.text.split(/[\r\n]/)[0])).toEqual([
      'original working ask', 'correction changes capacity', 'held successor',
    ]);
    writeFileSync(f.capacityPaint, 'paint');
    await f.wait(() => f.messages.some(message => message.type === 'screen_update'
      && message.content.includes('position 1590')), 'capacity queue painted');
    expect(rows(f.dequeued).map(row => row.text.split(/[\r\n]/)[0])).toEqual(['original working ask']);
    expect(rows(f.launches).map(row => row.model)).toEqual(['core']);
    writeFileSync(f.release, 'finish');
    await f.wait(() => rows(f.dequeued).filter(row => row.text.startsWith('held successor')).length === 1,
      'held input dequeued after composer');
    expect(rows(f.dequeued).map(row => row.text.split(/[\r\n]/)[0])).toEqual([
      'original working ask', 'correction changes capacity', 'held successor',
    ]);
    expect(rows(f.submissions).filter(row => row.text.startsWith('held successor'))).toHaveLength(1);
  }, 45_000);
  // A late history receipt quarantines one write while the original turn is
  // still open. The hold must be released by the deferred recheck and the
  // type-ahead queue re-driven; neither release may wait for the open turn.
  it.each([
    { name: 'the original ask', submission: 1, quarantinedTurn: 'om_working' },
    { name: 'the capacity-changing correction', submission: 2, quarantinedTurn: 'om_capacity' },
  ])('delivers queued follow-ups after a late receipt quarantines $name', async ({ submission, quarantinedTurn }) => {
    const f = await fixture(true, false, false, undefined, false, undefined, false, 'queue-after-second',
      0, 0, false, false, undefined, { submission, ms: 400 });
    f.child.send({ type: 'message', content: 'original working ask', turnId: 'om_working' } satisfies DaemonToWorker);
    await f.wait(() => rows(f.submissions).length === 1, 'original working submit');
    f.child.send({ type: 'message', content: 'correction changes capacity', turnId: 'om_capacity' } satisfies DaemonToWorker);
    f.child.send({ type: 'message', content: 'held successor', turnId: 'om_held' } satisfies DaemonToWorker);
    await f.wait(() => f.logs.join('').includes(`after unconfirmed submit turn=${quarantinedTurn} `), 'late receipt quarantined');
    await f.wait(() => rows(f.submissions).length >= 2, 'correction submitted');
    expect(rows(f.submissions).map(row => row.text.split(/[\r\n]/)[0])).toEqual([
      'original working ask', 'correction changes capacity', 'held successor',
    ]);
    writeFileSync(f.capacityPaint, 'paint');
    await f.wait(() => f.messages.some(message => message.type === 'screen_update'
      && message.content.includes('position 1590')), 'capacity queue painted');
    expect(rows(f.dequeued).filter(row => row.text.startsWith('held successor'))).toHaveLength(0);
    writeFileSync(f.release, 'finish');
    await f.wait(() => rows(f.dequeued).filter(row => row.text.startsWith('held successor')).length === 1,
      'held input dequeued after deferred recheck');
    expect(rows(f.dequeued).map(row => row.text.split(/[\r\n]/)[0])).toEqual([
      'original working ask', 'correction changes capacity', 'held successor',
    ]);
    expect(rows(f.launches).map(row => row.model)).toEqual(['core']);
  }, 75_000);
  it('preserves a fresh topic selection, final wait and catalog across an in-worker restart', async () => {
    const f = await fixture(true, 'busy', false, undefined, false, undefined, true);
    expect(f.init.resume).toBe(false);
    f.child.send({ type: 'message', content: 'fresh original ask', turnId: 'om_fresh' } satisfies DaemonToWorker);
    await f.wait(() => rows(f.submissions).length === 3, 'fresh-topic sequential capacity switches');
    const currentRuntime = () => f.messages.filter(message => message.type === 'active_runtime')
      .map(message => message.traexAutoModelRuntime).filter(Boolean).at(-1);
    await f.wait(() => currentRuntime()?.waitingOnFinalModel === true, 'final-model hold published');
    const before = currentRuntime()!;
    expect(before).toMatchObject({ model: 'last', nativeSessionId: f.nativeId });
    expect(before.skillCatalogFingerprint).toEqual(expect.any(String));
    expect(rows(f.launches)[0].args[0]).not.toBe('resume');

    const readyCount = f.messages.filter(message => message.type === 'prompt_ready').length;
    f.child.send({ type: 'restart', reason: 'operator', model: 'core', codexRpcInput: false,
      traexAutoModel: f.init.traexAutoModel } satisfies DaemonToWorker);
    await f.wait(() => rows(f.launches).length === 4
      && f.messages.filter(message => message.type === 'prompt_ready').length > readyCount, 'same-worker restarted CLI ready');
    expect(rows(f.launches).map(row => row.model)).toEqual(['core', 'backup', 'last', 'last']);
    expect(rows(f.launches)[3].args).toEqual(rows(f.launches)[2].args);

    const queryCount = rows(f.rpcRequests).length;
    await new Promise(resolveWait => setTimeout(resolveWait, 2_400));
    expect(rows(f.launches)).toHaveLength(4);
    expect(rows(f.rpcRequests)).toHaveLength(queryCount);
    expect(currentRuntime()).toMatchObject({ model: 'last', waitingOnFinalModel: true,
      skillCatalogFingerprint: before.skillCatalogFingerprint });
    // Restart may submit an attributed interruption note before the next user
    // input. Let that native turn finish; a final capacity wait must not admit
    // the next user turn just because the replacement reached its prompt.
    writeFileSync(f.release, 'finish resumed turn');
    f.child.send({ type: 'message', content: 'next ask after restart', turnId: 'om_after_restart' } satisfies DaemonToWorker);
    await f.wait(() => rows(f.submissions).some(row => row.text.startsWith('next ask after restart')), 'input after restart');
    expect(rows(f.launches)).toHaveLength(4);
    expect(rows(f.submissions).filter(row => row.text.startsWith('fresh original ask'))).toHaveLength(1);
    expect(rows(f.submissions).slice(1).filter(row => row.text.includes('botmux_skills_refresh'))).toEqual([]);
  }, 80_000);
  it('refuses environment argv before launching an out-of-pool model', async () => {
    const f = await fixture(true, false, false, undefined, false, '--model outside');
    expect(rows(f.launches)).toEqual([]);
    // Catalog admission is read-only; invalid argv must still prevent the
    // actual terminal launch and every thread/turn RPC.
    expect(rows(f.rpcRequests).map(row => row.method)).toEqual(['initialize', 'initialized', 'model/list']);
    expect(f.messages.some(message => message.type === 'prompt_ready')).toBe(false);
  });
  it('continues the original turn and queued follow-up when resume restores a composer without a loaded banner', async () => {
    const f = await fixture(true, false, false, undefined, true);
    f.child.send({ type: 'message', content: 'original image ask', turnId: 'om_image' } satisfies DaemonToWorker);
    await f.wait(() => rows(f.submissions).length === 1, 'original image submit');
    await f.wait(() => /authoritative viewport still shows busy marker|structured turn is unfinished/.test(f.logs.join('')), 'confirmed active queue');
    f.child.send({ type: 'message', content: 'follow-up image', turnId: 'om_followup' } satisfies DaemonToWorker);
    await f.wait(() => rows(f.submissions).length === 2, 'restored composer continuation', 30_000);
    expect(f.logs.join('')).toContain('restored composer observed on screen');
    expect(f.logs.join('')).not.toContain('WARN First prompt hard timeout');
    expect(rows(f.submissions)[1].text).toBe(t('worker.traex_auto_model.continue_prompt'));
    expect(interruptionNotices(f.messages)).toHaveLength(0);
    expect(rows(f.submissions).filter(row => row.text.startsWith('original image ask'))).toHaveLength(1);
    expect(rows(f.submissions).filter(row => row.text.startsWith('follow-up image'))).toHaveLength(0);
    expect(rows(f.launches).every(row => row.args.at(-1) === f.nativeId)).toBe(true);
    // Let the fake CLI's history receipt finish before completing its turn;
    // this scenario exercises startup recovery, not terminal-before-receipt.
    await new Promise(resolveWait => setTimeout(resolveWait, 800));
    writeFileSync(f.release, 'finish');
    await f.wait(() => rows(f.submissions).length === 3, 'queued follow-up submit', 15_000);
    expect(rows(f.submissions).filter(row => row.text.startsWith('follow-up image'))).toHaveLength(1);
    expect(f.messages.some(message => message.type === 'user_notify' && message.message.includes('90 秒'))).toBe(false);
  }, 70_000);
  it('automatically uses terminal input for legacy Auto even when the daemon sends inherited RPC', async () => {
    const f = await fixture(true, false, false, { global: true });
    expect(f.messages.some(message => message.type === 'user_notify' && message.message.includes('RPC'))).toBe(false);
    expect(rows(f.rpcRequests).map(row => row.method)).toEqual(['initialize', 'initialized', 'model/list']);
    f.child.send({ type: 'message', content: 'original ask', turnId: 'om_legacy' } satisfies DaemonToWorker);
    await f.wait(() => rows(f.submissions).length === 2, 'legacy Auto continuation');
    expect(rows(f.launches).map(row => row.model)).toEqual(['core', 'backup']);
    expect(rows(f.launches).every(row => row.args[0] === 'resume' && row.args.at(-1) === f.nativeId)).toBe(true);
    expect(rows(f.submissions).filter(row => row.text.startsWith('original ask'))).toHaveLength(1);
  }, 45_000);});
