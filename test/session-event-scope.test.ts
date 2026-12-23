import { describe, expect, it } from 'vitest';
import { WorkerSessionEventScope } from '../src/services/session-event-scope.js';

describe('WorkerSessionEventScope: liveProcessOrigin and physicalExitOrigin', () => {
  const RESTART_OP = 'restart-operation-1';

  function scopeWithRelayRebind() {
    const scope = new WorkerSessionEventScope({ appId: 'app', sessionId: 'session' }, { workerId: 'worker-1', generation: 1 });
    const launcher = scope.beginRuntime(RESTART_OP, 'cli-process');
    scope.assign(launcher.bindingId, { runtimeId: 'runtime-launcher', epoch: 2 });
    launcher.identity = { backend: 'tmux', physicalId: '100:1', proof: 'process_start' } as never;
    const live = scope.beginRuntime(RESTART_OP, launcher.physicalId);
    scope.assign(live.bindingId, { runtimeId: 'runtime-real-cli', epoch: 3 });
    return { scope, launcher, live };
  }

  it('names the live binding for superseded or unbound callbacks, refuses replaced processes, and returns undefined before first binding', () => {
    const { scope, launcher, live } = scopeWithRelayRebind();
    const origin = scope.run(launcher, () => scope.liveProcessOrigin());
    expect(origin?.bindingId).toBe(live.bindingId);
    expect(origin?.runtime).toEqual({ runtimeId: 'runtime-real-cli', epoch: 3 });
    expect(origin?.operationId).toBe(RESTART_OP);
    expect(scope.liveProcessOrigin()?.bindingId).toBe(live.bindingId);

    const replacedScope = new WorkerSessionEventScope({ appId: 'app', sessionId: 'session' }, { workerId: 'worker-1', generation: 1 });
    const replaced = replacedScope.beginRuntime(RESTART_OP, 'cli-process-1');
    replacedScope.assign(replaced.bindingId, { runtimeId: 'runtime-replaced', epoch: 1 });
    const respawned = replacedScope.beginRuntime('restart-operation-2', 'cli-process-2');
    replacedScope.assign(respawned.bindingId, { runtimeId: 'runtime-respawned', epoch: 2 });
    expect(replacedScope.run(replaced, () => replacedScope.liveProcessOrigin())).toBeUndefined();

    const empty = new WorkerSessionEventScope({ appId: 'app', sessionId: 'session' }, { workerId: 'worker-1', generation: 1 });
    expect(empty.liveProcessOrigin()).toBeUndefined();
  });

  it('resolves physicalExitOrigin across pending same-process rebinds, replacement processes, and refused ancestors', () => {
    const { scope, launcher, live } = scopeWithRelayRebind();
    scope.beginRuntime(RESTART_OP, live.physicalId);
    const pending = scope.beginRuntime(RESTART_OP, live.physicalId);
    expect(scope.run(launcher, () => scope.physicalExitOrigin())?.runtime).toEqual(live.runtime);
    expect(scope.run(launcher, () => scope.liveProcessOrigin())?.bindingId).toBe(pending.bindingId);
    scope.assign(pending.bindingId, { runtimeId: 'latest-runtime', epoch: 4 });
    expect(scope.run(launcher, () => scope.physicalExitOrigin())?.runtime).toEqual(pending.runtime);

    const s2 = scopeWithRelayRebind();
    s2.scope.beginRuntime(undefined, 'replacement-process');
    const pending2 = s2.scope.beginRuntime(undefined, 'replacement-process');
    expect(s2.scope.physicalExitOrigin()).toMatchObject({ bindingId: pending2.bindingId });
    expect(s2.scope.physicalExitOrigin()?.runtime).toBeUndefined();
    expect(s2.scope.run(s2.live, () => s2.scope.physicalExitOrigin())).toBeUndefined();

    const s3 = scopeWithRelayRebind();
    const refused = s3.scope.beginRuntime(undefined, s3.live.physicalId);
    s3.scope.beginRuntime(undefined, s3.live.physicalId);
    s3.scope.refuseBinding(refused.bindingId);
    s3.scope.assign(refused.bindingId, { runtimeId: 'late-ack', epoch: 4 });
    expect(s3.scope.physicalExitOrigin()?.runtime).toEqual(s3.live.runtime);
  });
});

describe('WorkerSessionEventScope: predecessor worker turn ownership', () => {
  const predecessorRuntime = { runtimeId: 'runtime-of-the-predecessor', epoch: 1 };
  const turn = { executionId: 'exec-1', turnId: 'om_turn' };

  function reattachedWorker() {
    const scope = new WorkerSessionEventScope({ appId: 'app', sessionId: 'session' }, { workerId: 'worker-2', generation: 2 });
    scope.noteAdmission({ ref: turn, runtime: predecessorRuntime, phase: 'reconciling' });
    return scope;
  }

  it('hands predecessor turns from live re-attached CLI, refuses earlier CLIs, and binds exclusively once assigned', () => {
    const s1 = reattachedWorker();
    const live = s1.beginRuntime(undefined, 'pane-cli');
    expect(s1.run(live, () => s1.ownsExecutionEvent(turn.turnId))).toBe(true);
    s1.assign(live.bindingId, { runtimeId: 'runtime-of-this-worker', epoch: 2 });
    expect(s1.run(live, () => s1.ownsExecutionEvent(turn.turnId))).toBe(true);

    const s2 = reattachedWorker();
    const earlier = s2.beginRuntime(undefined, 'earlier-cli');
    s2.beginRuntime(undefined, 'respawned-cli');
    expect(s2.run(earlier, () => s2.ownsExecutionEvent(turn.turnId))).toBe(false);

    const s3 = reattachedWorker();
    const executor = s3.beginRuntime(undefined, 'cli-that-ran-it');
    s3.assign(executor.bindingId, predecessorRuntime);
    const newer = s3.beginRuntime(undefined, 'respawned-cli');
    expect(s3.run(newer, () => s3.ownsExecutionEvent(turn.turnId))).toBe(false);
    expect(s3.run(executor, () => s3.ownsExecutionEvent(turn.turnId))).toBe(true);
  });
});
