import { EventEmitter } from 'node:events';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { drainCodexRollout } from '../src/services/codex-transcript.js';
import type { ChildProcess } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { InternalParentParkControl, type InternalParkControlRequest } from '../src/core/internal-parent-park-control.js';
import { sendInternalParentPark } from '../src/core/internal-parent-park-ipc.js';
import type { InternalParentWaitRecord } from '../src/core/internal-parent-wait.js';
const request: InternalParkControlRequest = { requestId: 'stop', turnId: 'turn', dispatchAttempt: 1, execution: { workerGeneration: 3, runtimeBindingId: 'binding', nativeSessionId: 'native-session', nativeTurnId: 'native-turn' }, timeoutMs: 1000 };
afterEach(() => vi.useRealTimers());
describe('native park barrier', () => {
  it('interrupt write is not proof; only the exact native terminal confirms', async () => {
    const stop = vi.fn(async () => 'sent' as const); const control = new InternalParentParkControl(() => request, stop);
    let done = false; const pending = control.request(request).then(result => { done = true; return result; });
    await Promise.resolve(); expect(done).toBe(false);
    control.terminal({ ...request, dispatchAttempt: 2 }); await Promise.resolve(); expect(done).toBe(false);
    control.terminal(request); expect(await pending).toEqual({ outcome: 'confirmed' });
    expect(stop).toHaveBeenCalledTimes(1);
  });
  it('wrong native identity is rejected without touching the executor', async () => {
    const stop = vi.fn(async () => 'sent' as const); const control = new InternalParentParkControl(() => request, stop);
    expect(await control.request({ ...request, execution: { ...request.execution, nativeTurnId: 'other' } })).toMatchObject({ outcome: 'refused' });
    expect(stop).not.toHaveBeenCalled();
  });
  it('deduplicates exact stop requests and times out unknown rather than marking waiting', async () => {
    vi.useFakeTimers(); const stop = vi.fn(async () => 'sent' as const); const control = new InternalParentParkControl(() => request, stop);
    const first = control.request(request), second = control.request(request);
    expect(first).toBe(second); await vi.advanceTimersByTimeAsync(1000);
    expect(await first).toMatchObject({ outcome: 'unknown' }); expect(stop).toHaveBeenCalledTimes(1);
  });
  it('an unknown stop can retry only the same live native tuple, never a replacement turn',async()=>{
    vi.useFakeTimers();let current:Omit<InternalParkControlRequest,'requestId'>|undefined=request;
    const stop=vi.fn(async()=> 'sent' as const),control=new InternalParentParkControl(()=>current,stop);
    const first=control.request(request);await vi.advanceTimersByTimeAsync(1000);expect((await first).outcome).toBe('unknown');
    const retry=control.request(request);control.terminal(request);expect((await retry).outcome).toBe('confirmed');expect(stop).toHaveBeenCalledTimes(2);
    const late=vi.fn(),other=new InternalParentParkControl(()=>current,stop,late);const pending=other.request(request);await vi.advanceTimersByTimeAsync(1000);await pending;
    current={...request,turnId:'replacement'};expect((await other.request(request)).outcome).toBe('refused');expect(stop).toHaveBeenCalledTimes(3);
    const terminal={kind:'assistant_final',terminalErrorCode:'codex_turn_aborted:user_interrupt',sourceTurnId:request.execution.nativeTurnId,sourceSessionId:request.execution.nativeSessionId};
    other.codexInterrupted(terminal,3,'binding');
    other.codexInterrupted(terminal,3,'binding');
    expect(late).toHaveBeenCalledExactlyOnceWith(request);
  });
  it('late exact terminal after timeout produces one durable confirmation callback', async () => {
    vi.useFakeTimers(); const late = vi.fn();
    const control = new InternalParentParkControl(() => request, async () => 'sent', late);
    const pending = control.request(request); await vi.advanceTimersByTimeAsync(1000);
    expect(await pending).toMatchObject({ outcome: 'unknown' });
    control.terminal({ ...request, execution: { ...request.execution, nativeTurnId: 'stale' } });
    expect(late).not.toHaveBeenCalled();
    control.terminal(request); control.terminal(request);
    expect(late).toHaveBeenCalledExactlyOnceWith(request);
  });
  it('daemon IPC trusts exact native proof, not transport acknowledgement or a stale worker', async () => {
    const emitter = new EventEmitter();
    const sent: unknown[] = [];
    const worker = Object.assign(emitter, { killed: false, connected: true, send: (message: unknown, callback: (error?: Error) => void) => { sent.push(message); callback(); return true; } }) as unknown as ChildProcess;
    const record: InternalParentWaitRecord = { format: 1, version: 1, phase: 'stopping', preparedAt: 1, updatedAt: 1, stopRequestId: 'stop', parentTaskId: 'parent', planRevision: 1,
      turn: { larkAppId: 'app', sessionId: 'session', turnId: 'turn', dispatchAttempt: 1 }, execution: request.execution,
      origin: { chatId: 'chat', sourceMessageId: 'turn', requesterOpenId: 'user', authContextRef: 'host-ref' } };
    const command = { version: 2 as const, runtime: { runtimeId: 'runtime', epoch: 1 }, execution: { executionId: 'execution', turnId: 'turn', dispatchAttempt: 1 } };
    let done = false; const pending = sendInternalParentPark(worker, record, command).then(r => { done = true; return r; });
    await Promise.resolve(); expect(sent).toHaveLength(1); expect(done).toBe(false);
    const receipt = { type: 'internal_parent_park_result', requestId: 'stop', turnId: 'turn', dispatchAttempt: 1, outcome: 'confirmed', sessionContract: { version: 2, session: { appId: 'app', sessionId: 'session' }, producer: { workerId: 'worker', generation: 2 }, eventId: 'worker:1', sequence: 1, scope: { runtime: command.runtime, execution: command.execution } } };
    emitter.emit('message', receipt); await Promise.resolve(); expect(done).toBe(false);
    receipt.sessionContract.producer.generation = 3; emitter.emit('message', receipt);
    expect(await pending).toBe('confirmed'); expect(emitter.listenerCount('message')).toBe(0);
  });
});

it.each(['user interrupt', 'user interrupted'])('confirms a matching rollout stop for %s without settling business effects', async reason => {
  const file = join(mkdtempSync(join(tmpdir(), 'park-interrupt-')), 'rollout.jsonl');
  const {nativeSessionId, nativeTurnId} = request.execution;
  writeFileSync(file, [
    {type:'session_meta',payload:{id:nativeSessionId}},
    {type:'event_msg',payload:{type:'task_started',turn_id:nativeTurnId}},
    {type:'event_msg',payload:{type:'turn_aborted',turn_id:nativeTurnId,reason}},
  ].map(event => JSON.stringify({...event,timestamp:'2026-04-29T07:00:02.000Z'})).join('\n')+'\n');
  const terminal = drainCodexRollout(file, 0).events.find(e=>e.kind==='assistant_final')!;
  expect(terminal).toMatchObject({sourceSessionId:nativeSessionId,sourceTurnId:nativeTurnId,terminalStatus:'ambiguous'});
  vi.useFakeTimers();
  const control = new InternalParentParkControl(() => request, async () => 'sent');
  const pending = control.request(request);
  control.codexInterrupted(terminal, 3, 'binding');
  await vi.advanceTimersByTimeAsync(request.timeoutMs + 1);
  expect(await pending).toEqual({outcome:'confirmed'});
  expect(terminal.terminalStatus).toBe('ambiguous');
});

it('only a native interrupt for the same Codex session, turn, generation and binding proves parking', async () => {
  const control = new InternalParentParkControl(() => request, async () => 'sent');
  const event = { kind: 'assistant_final', terminalErrorCode: 'codex_turn_aborted:interrupted',
    sourceTurnId: request.execution.nativeTurnId, sourceSessionId: request.execution.nativeSessionId };
  const settled = vi.fn();
  const pending = control.request(request).then(settled);
  control.codexInterrupted({ ...event, kind: 'user' }, 3, 'binding');
  control.codexInterrupted({ ...event, sourceTurnId: 'other' }, 3, 'binding');
  control.codexInterrupted({ ...event, sourceSessionId: 'other' }, 3, 'binding');
  control.codexInterrupted({ ...event, terminalErrorCode: 'codex_turn_aborted:unknown' }, 3, 'binding');
  control.codexInterrupted(event, 4, 'binding');
  control.codexInterrupted(event, 3, 'stale');
  await Promise.resolve();
  expect(settled).not.toHaveBeenCalled();
  control.codexInterrupted(event, 3, 'binding');
  await pending;
  expect(settled).toHaveBeenCalledWith({ outcome: 'confirmed' });
});
