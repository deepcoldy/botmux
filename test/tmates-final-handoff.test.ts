import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { reuseTMatesFinal, tmatesFinalAttempt } from '../src/services/tmates-final-handoff.js';
import { UniversalOutputHandoff, outputSnapshot } from '../src/services/universal-output-handoff.js';
import { outputDeliveryJournal } from '../src/services/output-delivery-journal.js';
import { WorkerOutputJournal } from '../src/services/worker-output-journal.js';
import type { WorkerFinalOutput } from '../src/types.js';

const appId = 'cli_tmates';
const sessionId = 'tmates-session';
const turnId = 'om_answer';
const output: WorkerFinalOutput = { type: 'final_output', turnId, sessionId, lastUuid: turnId,
  content: 'answer', dispatchAttempt: 5 };
const original = outputSnapshot(appId, { ...output, linkRefMode: 'enabled', persistAckRequestId: 'old' });
const cleanup: Array<() => void> = [];
function fixture() {
  const dataDir = mkdtempSync(join(tmpdir(), 'tmates-replay-'));
  const host = outputDeliveryJournal(dataDir, appId);
  const worker = new WorkerOutputJournal(dataDir, appId, sessionId);
  const sent: WorkerFinalOutput[] = [];
  const handoff = new UniversalOutputHandoff({
    appId, sessionId, token: 'new-worker',
    persist: s => worker.save(s), remove: s => worker.remove(s), restore: () => worker.readPending(),
    send: message => sent.push(message), error: error => { throw error; },
  });
  const confirm = vi.fn();
  const replay = (msg = output) => reuseTMatesFinal(dataDir, appId, msg, handoff, confirm);
  cleanup.push(() => { handoff.stop(); host.close(); rmSync(dataDir, { recursive: true, force: true }); });
  return { host, worker, handoff, sent, confirm, replay };
}
afterEach(() => { for (const dispose of cleanup.splice(0)) dispose(); });

describe('TMates pending final and durable IM handoff', () => {
  it('recovers the original dispatch attempt without attributing a different turn', () => {
    const state = { provider: 'tmates', version: 1 as const, generation: 1,
      providerState: { receipts: [{ turnId, dispatchAttempt: 5 }, { turnId: 'om_other' }] } };
    expect(tmatesFinalAttempt(state, turnId)).toBe(5);
    expect(tmatesFinalAttempt(state, 'om_other')).toBeUndefined();
    expect(() => tmatesFinalAttempt(state, 'om_missing')).toThrow();
    expect(() => tmatesFinalAttempt({ ...state, providerState: { receipts: [{ turnId, dispatchAttempt: '5' }] } }, turnId)).toThrow();
  });

  it('confirms a settled V2 delivery after a crash before final_ack, without publishing again', () => {
    const { host, replay, sent, confirm, worker } = fixture();
    const record = host.accept(original, { kind: 'managed' });
    const owner = host.newOwner();
    expect(host.claim(record.id, owner)).toBe(true);
    expect(host.complete(record.id, owner, { status: 'delivered', messageId: 'om_delivered' })).toBe(true);
    expect(replay({ ...output, dispatchAttempt: 6 })).toBe(false);
    expect(() => replay({ ...output, content: 'substituted' })).toThrow();
    expect(confirm).not.toHaveBeenCalled();
    expect(replay()).toBe(true);
    expect(confirm).toHaveBeenCalledWith(true);
    expect(sent).toEqual([]);
    expect(worker.readPending()).toEqual([]);
  });

  it.each(['staged', 'accepted'])('reuses the exact %s envelope and waits for authenticated settlement', phase => {
    const { host, worker, replay, handoff, sent, confirm } = fixture();
    if (phase === 'staged') worker.save(original);
    else host.accept(original, { kind: 'managed' });
    handoff.start();
    expect(replay()).toBe(true);
    expect(sent).toHaveLength(1);
    for (const message of sent) {
      expect(message).toMatchObject({ content: 'answer', dispatchAttempt: 5, linkRefMode: 'enabled' });
      host.accept(outputSnapshot(appId, message), { kind: 'managed' });
    }
    expect(host.forTurn(sessionId, turnId)).toHaveLength(1);
    const receipt = { type: 'final_output_settled' as const, ...sent.at(-1)!.handoff! };
    expect(handoff.acknowledge({ ...receipt, token: 'earlier-worker' })).toBe(false);
    expect(handoff.acknowledge({ ...receipt, fingerprint: 'wrong' })).toBe(false);
    expect(confirm).not.toHaveBeenCalled();
    expect(handoff.acknowledge(receipt)).toBe(true);
    expect(handoff.acknowledge(receipt)).toBe(false);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(worker.readPending()).toEqual([]);
  });

  it('leaves a rejected record unconfirmed and keeps a first delivery on the normal path', () => {
    const { host, replay, sent, confirm } = fixture();
    expect(replay()).toBe(false);
    const record = host.accept(original, { kind: 'managed' });
    const owner = host.newOwner();
    expect(host.claim(record.id, owner)).toBe(true);
    expect(host.rejectTerminal(record.id, owner, 'output_target_changed')).toBe(true);
    expect(replay()).toBe(true);
    expect(confirm).not.toHaveBeenCalled();
    expect(sent).toEqual([]);
  });
});
