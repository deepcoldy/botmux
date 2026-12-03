import { mkdirSync, writeFileSync } from 'node:fs';
import { randomUUID, createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { fixture, rows, contractEvents, useTraexAutoModelIntegrationCleanup } from './helpers/traex-auto-model-integration.js';
useTraexAutoModelIntegrationCleanup();
const { writeControl } = createRequire(import.meta.url)('./helpers/busy-input-control.cjs');
const artifactRoot = resolve('artifacts/busy-input-16/runs');
function payload(run: string, id: string, text: string) { return `BM16:${run}:${id}\n${text}\nEND:${id}`; }
const rawText = (event: any) => Buffer.from(event.payloadHex || event.hex || '', 'hex').toString();
// tmux paste-buffer -p preserves framing but maps LF to CR in the TTY.
const textOf = (event: any) => rawText(event).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
async function observed() {
  const runId = randomUUID();
  const output = join(artifactRoot, runId); mkdirSync(output, { recursive: true });
  const socket = 'bm16-' + runId.replaceAll('-', '').slice(0, 12);
  const f = await fixture(false, false, false, { global: false, override: false }, false, undefined, true,
    undefined, 0, 0, false, false, undefined, undefined, undefined, false, false, true, 0, { runId, output, socket });
  const events = () => rows(join(output, 'cli.jsonl'));
  const writes = () => rows(join(output, 'writes.jsonl'));
  let commandSeq = 0;
  async function command(type: string, policy = 'fifo') {
    const sequence = ++commandSeq;
    writeControl(join(output, 'control.json'), { sequence, type, policy });
    await f.wait(() => events().some(e => e.type === 'control_ack' && e.controlSeq === sequence), type);
  }
  async function snapshot(name: string) {
    await Promise.all(contractEvents);
    const ledger = f.controller!.store.snapshot(f.controller!.ref);
    writeFileSync(join(output, name + '-ledger.json'), JSON.stringify(ledger, null, 2));
    return ledger;
  }
  async function settledSnapshot(name: string, turnIds: string[]) {
    for (const turnId of turnIds) {
      await f.wait(() => f.messages.some(e => e.type === 'turn_terminal' && e.turnId === turnId), 'worker terminal ' + turnId);
    }
    await f.wait(() => turnIds.every(turnId => f.controller!.store.executions(f.controller!.ref)
      .some(execution => execution.ref.turnId === turnId && execution.phase === 'succeeded')), 'persisted successful executions');
    const ledger = await snapshot(name);
    for (const turnId of turnIds) {
      const terminal = f.messages.find(e => e.type === 'turn_terminal' && e.turnId === turnId) as any;
      const eventId = terminal.sessionContract?.eventId;
      expect(eventId).toEqual(expect.any(String));
      expect(ledger.tables.events.some((event: any) => event.event_id === eventId && event.type === 'execution_terminal')).toBe(true);
      expect(f.controller!.store.executions(f.controller!.ref).find(execution => execution.ref.turnId === turnId)?.phase).toBe('succeeded');
    }
    return ledger;
  }
  async function send(id: string, body: string) {
    const turnId = `om_fixture_${runId}_${id}`;
    const receiptsBefore = events().filter(e => e.type === 'receipt' && textOf(e) === body).length;
    f.sendInput(body, turnId);
    await f.wait(() => events().filter(e => e.type === 'receipt' && textOf(e) === body).length > receiptsBefore, 'CLI receipt ' + id);
    await f.wait(() => f.messages.some(e => e.type === 'turn_input_received' && e.turnId === turnId), 'worker receipt ' + id);
    return turnId;
  }
  return { f, runId, output, socket, events, writes, command, snapshot, settledSnapshot, send };
}
// The evidence launcher uses Linux /proc identity and a source-loader bootstrap.
// Compiled workers bypass that bootstrap, so skip loudly instead of losing all three observation points.
const sourceObservationAvailable = process.platform === 'linux' && !process.env.BOTMUX_TEST_WORKER_BINARY;
describe.skipIf(!sourceObservationAvailable)('real Worker, contract ledger and isolated CLI bytes', () => {
  it('connects an idle input to backend bytes, real SQLite state and consumption', async () => {
    const o = await observed();
    const body = payload(o.runId, 'P1', 'alpha-甲');
    const turnId = await o.send('I1', body);
    await o.f.wait(() => o.events().some(e => e.type === 'consume' && textOf(e) === body), 'native consumption');
    const ledger = await o.settledSnapshot('final', [turnId]);
    expect(ledger.tables.entities.some((row: any) => row.kind === 'execution' && row.value.includes(turnId))).toBe(true);
    const w = o.writes().filter(e => e.event === 'begin' && e.counted && e.kind === 'text' && textOf(e) === body);
    expect(w).toHaveLength(1);
    expect(w[0].adapterContext.turnId).toBe(turnId);
    expect(o.events().find(e => e.type === 'ready').isRaw).toBe(true);
    const frame = o.events().find(e => e.type === 'paste' && textOf(e) === body);
    const consume = o.events().find(e => e.type === 'consume' && textOf(e) === body);
    expect(consume.sourceFrames).toEqual([{ frameId: frame.frameId, start: frame.start, end: frame.end }]);
    const raw = Buffer.concat(o.events().filter(e => e.type === 'raw').map(e => Buffer.from(e.hex, 'hex')));
    expect(raw.subarray(frame.start, frame.end)).toEqual(Buffer.from(body.replaceAll('\n', '\r')));
    expect(consume.payloadHex).toBe(frame.payloadHex);
    expect(o.f.hostErrors).toEqual([]);
    expect(rows(join(o.output, 'network-denials.jsonl'))).toEqual([]);
    writeFileSync(join(o.output, 'result.json'), JSON.stringify({ scenario: 'idle', runId: o.runId, turnId, bodySha256: createHash('sha256').update(body).digest('hex'), wireSha256: createHash('sha256').update(Buffer.from(frame.payloadHex, 'hex')).digest('hex'), transportNewlines: 'tmux-paste-buffer-LF-to-CR', writes: w.length, sourceFrames: consume.sourceFrames, workerPid: o.f.child.pid, socket: o.socket }, null, 2));
  }, 120_000);
  it.each(['fifo', 'batch'])('correlates admitted busy-time writes to %s source frames without a pre-consumption repaste', async policy => {
    const o = await observed();
    await o.command('hold');
    const seed = payload(o.runId, 'P0', 'seed');
    await o.send('S0', seed);
    await o.f.wait(() => o.events().some(e => e.type === 'consume' && textOf(e) === seed), 'active seed');
    const first = payload(o.runId, 'P1', 'alpha');
    const second = payload(o.runId, 'P2', 'beta') + String.fromCharCode(10);
    const firstId = await o.send('I1', first);
    const secondId = await o.send('I2', second);
    expect(o.events().filter(e => e.type === 'consume' && textOf(e).includes(':P1'))).toEqual([]);
    expect(o.events().filter(e => e.type === 'consume' && textOf(e).includes(':P2'))).toEqual([]);
    // Busy snapshots intentionally assert admission, not worker settlement: the
    // substitute consumption policies are investigation seams, not terminal oracles.
    const busyLedger = await o.snapshot('busy');
    for (const id of [firstId, secondId]) expect(busyLedger.tables.entities.some((r: any) => r.kind === 'execution' && r.value.includes(id))).toBe(true);
    const frames = o.events().filter(e => e.type === 'paste' && [first, second].includes(textOf(e)));
    expect(frames).toHaveLength(2);
    const before = o.writes().filter(e => e.event === 'begin' && e.counted && [first, second].includes(textOf(e)));
    expect(before).toHaveLength(2);
    expect(before.map(w => w.adapterContext.turnId)).toEqual([firstId, secondId]);
    await o.command('release', policy);
    await o.f.wait(() => o.events().filter(e => e.type === 'consume').some(e => textOf(e).includes(':P2')), 'consume pending frames');
    const consumes = o.events().filter(e => e.type === 'consume' && textOf(e).includes(':P1') || e.type === 'consume' && textOf(e).includes(':P2'));
    expect(consumes.flatMap(e => e.sourceFrames.map((f: any) => f.frameId))).toEqual(frames.map(f => f.frameId));
    expect(consumes).toHaveLength(policy === 'fifo' ? 2 : 1);
    // This comparison closes only the pre-consumption write window. Worker
    // terminal handling is asynchronous and deliberately outside this assertion.
    const after = o.writes().filter(e => e.event === 'begin' && e.counted && [first, second].includes(textOf(e)));
    expect(after).toEqual(before);
    expect(rows(join(o.output, 'network-denials.jsonl'))).toEqual([]);
    expect(o.f.hostErrors).toEqual([]);
    await o.snapshot('final');
    writeFileSync(join(o.output, 'result.json'), JSON.stringify({ scenario: 'busy-' + policy, runId: o.runId, firstId, secondId, frames, writes: before, consumes, outcome: 'admitted-source-retained-no-repaste-before-consumption', ledgerScope: 'admission-only', socket: o.socket }, null, 2));
  }, 120_000);

  it('records same-turn redelivery separately from a new turn carrying identical bytes', async () => {
    const o = await observed();
    const body = payload(o.runId, 'P1', 'same-body');
    const firstId = await o.send('I1', body);
    await o.settledSnapshot('first', [firstId]);
    const start = o.f.messages.length;
    let redeliveryError: string | undefined;
    try { o.f.sendInput(body, firstId); } catch (error) { redeliveryError = (error as Error).message; }
    if (!redeliveryError) await o.f.wait(() => o.f.messages.slice(start).some(e => ['turn_input_received', 'turn_input_committed', 'turn_input_rejected', 'session_command_ack'].includes(e.type)), 'redelivery disposition');
    const redeliveryReplies = structuredClone(o.f.messages.slice(start));
    await o.snapshot('redelivery');
    const secondId = await o.send('I2', body);
    await o.f.wait(() => o.events().filter(e => e.type === 'consume' && textOf(e) === body).length === 2, 'second explicit submission');
    const frames = o.events().filter(e => e.type === 'paste' && textOf(e) === body);
    const consumes = o.events().filter(e => e.type === 'consume' && textOf(e) === body);
    const writes = o.writes().filter(e => e.event === 'begin' && e.counted && textOf(e) === body);
    expect(frames).toHaveLength(2);
    expect(writes).toHaveLength(2);
    expect(writes.map(w => w.adapterContext.turnId)).toEqual([firstId, secondId]);
    expect(consumes.map(e => e.sourceFrames[0].frameId)).toEqual(frames.map(e => e.frameId));
    expect(frames[1].start).toBeGreaterThan(frames[0].end);
    expect(consumes[0].payloadHex).toBe(consumes[1].payloadHex);
    expect(o.f.hostErrors).toEqual([]);
    expect(rows(join(o.output, 'network-denials.jsonl'))).toEqual([]);
    const ledger = await o.settledSnapshot('final', [firstId, secondId]);
    for (const id of [firstId, secondId]) expect(ledger.tables.entities.some((r: any) => r.kind === 'execution' && r.value.includes(id))).toBe(true);
    writeFileSync(join(o.output, 'result.json'), JSON.stringify({ scenario: 'redelivery-and-resubmission', runId: o.runId, firstId, secondId, redeliveryError, redeliveryReplies, frames, writes, consumes, socket: o.socket }, null, 2));
  }, 120_000);

  it('identifies consumption of the later identical copy while busy', async () => {
    const o = await observed();
    await o.command('hold');
    const seed = payload(o.runId, 'P0', 'seed');
    await o.send('S0', seed);
    await o.f.wait(() => o.events().some(e => e.type === 'consume' && textOf(e) === seed), 'active seed');
    const body = payload(o.runId, 'P1', 'same-body');
    const firstId = await o.send('I1', body);
    const laterId = await o.send('I3', body);
    // Admission is authoritative here; no terminal ownership is inferred from
    // this substitute's latest-only consumption policy.
    await o.snapshot('busy');
    expect(o.events().filter(e => e.type === 'consume' && textOf(e) === body)).toEqual([]);
    const frames = o.events().filter(e => e.type === 'paste' && textOf(e) === body);
    const writes = o.writes().filter(e => e.event === 'begin' && e.counted && textOf(e) === body);
    expect(frames).toHaveLength(2);
    expect(writes.map(w => w.adapterContext.turnId)).toEqual([firstId, laterId]);
    await o.command('release', 'latest');
    await o.f.wait(() => o.events().some(e => e.type === 'consume' && textOf(e) === body), 'later-copy consumption');
    const consumes = o.events().filter(e => e.type === 'consume' && textOf(e) === body);
    expect(consumes).toHaveLength(1);
    expect(consumes[0].sourceFrames).toEqual([{ frameId: frames[1].frameId, start: frames[1].start, end: frames[1].end }]);
    expect(o.events().filter(e => e.type === 'fixture_discard').map(e => e.frameId)).toEqual([frames[0].frameId]);
    expect(o.f.hostErrors).toEqual([]);
    expect(rows(join(o.output, 'network-denials.jsonl'))).toEqual([]);
    await o.snapshot('final');
    writeFileSync(join(o.output, 'result.json'), JSON.stringify({ scenario: 'busy-later-copy', runId: o.runId, firstId, laterId, frames, writes, consumes, policy: 'fixture-latest-control', ledgerScope: 'admission-only', socket: o.socket }, null, 2));
  }, 120_000);

});
