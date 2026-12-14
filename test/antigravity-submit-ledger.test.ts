import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { AntigravitySubmitLedger, type AntigravitySubmitBaseline } from '../src/services/antigravity-submit-ledger.js';
import { hashAntigravitySubmittedTextWeak } from '../src/services/antigravity-transcript.js';

let brain: string;
beforeEach(() => { brain = mkdtempSync(join(tmpdir(), 'agy-ledger-')); });
afterEach(() => { rmSync(brain, { recursive: true, force: true }); });

const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const logDir = (cid: string) => join(brain, cid, '.system_generated', 'logs');
const fullPath = (cid: string) => join(logDir(cid), 'transcript_full.jsonl');
const compactPath = (cid: string) => join(logDir(cid), 'transcript.jsonl');
const record = (step: number, payload: string, extra: Record<string, unknown> = {}) => JSON.stringify({
  step_index: step, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE',
  content: `<USER_REQUEST>\n${payload}\n</USER_REQUEST>`, ...extra,
}) + '\n';

function seed(path: string, body: string): void {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, body);
}

function baselineOf(cid: string, path: string): AntigravitySubmitBaseline {
  return { conversationId: cid, transcriptPath: path, transcriptSize: statSync(path).size, transcriptCreatedAfter: false };
}

function applySettledCapacityPressure(ledger: AntigravitySubmitLedger, cid: string): void {
  // Comfortably exceed the bounded ledger without coupling the assertion to a
  // particular capacity value. Every unrelated entry is safely settleable.
  for (let i = 0; i < 600; i++) {
    const entry = ledger.register(sha(`unrelated-${i}`), baselineOf(cid, fullPath(cid)));
    ledger.settle(entry);
  }
}

describe('Antigravity submit ledger', () => {
  it('never proves from a baseline whose transcript size could not be measured', () => {
    const cid = randomUUID();
    seed(fullPath(cid), record(1, 'X'));
    const ledger = new AntigravitySubmitLedger(brain);
    // The only matching record predates the write; an unmeasured size must not
    // fall back to offset 0 and accept it.
    const entry = ledger.register(sha('X'), { ...baselineOf(cid, fullPath(cid)), transcriptSize: undefined });
    expect(ledger.tryClaim(entry, cid)).toBe(false);
    const measured = new AntigravitySubmitLedger(brain);
    expect(measured.tryClaim(measured.register(sha('X'), { ...baselineOf(cid, fullPath(cid)), transcriptSize: 0 }), cid)).toBe(true);
  });

  it('keeps claiming after agy adds the full transcript next to the compact one', () => {
    const cid = randomUUID();
    seed(compactPath(cid), record(1, 'old'));
    const ledger = new AntigravitySubmitLedger(brain);
    const first = ledger.register(sha('A'), baselineOf(cid, compactPath(cid)));
    appendFileSync(compactPath(cid), record(2, 'A'));
    expect(ledger.tryClaim(first, cid)).toBe(true);
    // agy now writes the full log too, holding the same steps.
    seed(fullPath(cid), record(1, 'old') + record(2, 'A'));
    const second = ledger.register(sha('B'), baselineOf(cid, fullPath(cid)));
    appendFileSync(compactPath(cid), record(3, 'B'));
    appendFileSync(fullPath(cid), record(3, 'B'));
    expect(ledger.tryClaim(second, cid)).toBe(true);
  });

  it('re-aligns a pending entry\'s scan when agy switches it from the compact to the full transcript', () => {
    const cid = randomUUID();
    const long = `Q${'x'.repeat(5_000)}`;
    seed(compactPath(cid), record(1, 'old'));
    const ledger = new AntigravitySubmitLedger(brain);
    const entry = ledger.register(sha(long), baselineOf(cid, compactPath(cid)));
    expect(ledger.tryClaim(entry, cid)).toBe(false); // probed on the compact file
    // The compact log cuts long fields; only the full log, which appears now
    // with the same steps, holds the whole payload.
    appendFileSync(compactPath(cid), record(2, `${long.slice(0, 100)}<truncated>`, { truncated_fields: '["content"]' }));
    seed(fullPath(cid), record(1, 'old') + record(2, long));
    expect(ledger.tryClaim(entry, cid)).toBe(true);
  });

  it('identifies a record by its step across compact and full, so it is never claimed twice', () => {
    const cid = randomUUID();
    seed(compactPath(cid), '');
    const ledger = new AntigravitySubmitLedger(brain);
    const first = ledger.register(sha('S'), baselineOf(cid, compactPath(cid)));
    appendFileSync(compactPath(cid), record(1, 'S'));
    expect(ledger.tryClaim(first, cid)).toBe(true);
    // A later identical submit written before the full log appeared: the full
    // log replays step 1, which is already the first submit's.
    const second = ledger.register(sha('S'), { conversationId: cid, transcriptPath: compactPath(cid), transcriptSize: 0, transcriptCreatedAfter: false });
    seed(fullPath(cid), record(1, 'S'));
    expect(ledger.tryClaim(second, cid)).toBe(false);
    appendFileSync(fullPath(cid), record(2, 'S'));
    expect(ledger.tryClaim(second, cid)).toBe(true);
  });

  it('picks up a record whose line was still being written at the previous probe', () => {
    const cid = randomUUID();
    seed(fullPath(cid), record(1, 'old'));
    const ledger = new AntigravitySubmitLedger(brain);
    const entry = ledger.register(sha('P'), baselineOf(cid, fullPath(cid)));
    const line = record(2, 'P');
    appendFileSync(fullPath(cid), line.slice(0, 20));
    expect(ledger.tryClaim(entry, cid)).toBe(false);
    appendFileSync(fullPath(cid), line.slice(20));
    expect(ledger.tryClaim(entry, cid)).toBe(true);
  });

  it('uses Co-weak evidence only with the exact envelope identity', () => {
    const cid = randomUUID();
    seed(fullPath(cid), record(1, 'old'));
    const ledger = new AntigravitySubmitLedger(brain);
    const envelope = (id: string, payload: string) => `<message_location message_id="${id}" placement="thread" />\n${payload}`;
    const submitted = envelope('om_A', '正文');
    const entry = ledger.register(sha(submitted), baselineOf(cid, fullPath(cid)), {
      weakSha: hashAntigravitySubmittedTextWeak(submitted), messageLocationId: 'om_A',
    });
    appendFileSync(fullPath(cid), record(2, envelope('om_B', '正文')));
    expect(ledger.tryClaim(entry, cid)).toBe(false);
    appendFileSync(fullPath(cid), record(3, envelope('om_A', '正文')));
    expect(ledger.tryClaim(entry, cid)).toBe(true);
    expect(entry.claim?.kind).toBe('weak');
  });

  it('fails closed when multiple live candidates share a weak identity', () => {
    const cid = randomUUID();
    seed(fullPath(cid), record(1, 'old'));
    const ledger = new AntigravitySubmitLedger(brain);
    const envelope = (id: string, payload: string) => `<message_location message_id="${id}" placement="thread" />\n${payload}`;
    const a = envelope('om_A', '正文');
    const b = envelope('om_A', '正文');
    const first = ledger.register(sha(a), baselineOf(cid, fullPath(cid)), {
      weakSha: hashAntigravitySubmittedTextWeak(a), messageLocationId: 'om_A',
    });
    const second = ledger.register(sha(b), baselineOf(cid, fullPath(cid)), {
      weakSha: hashAntigravitySubmittedTextWeak(b), messageLocationId: 'om_A',
    });
    expect(first.weakSha).toBe(second.weakSha);
    appendFileSync(fullPath(cid), record(2, envelope('om_A', '正文')));
    expect(ledger.tryClaim(first, cid)).toBe(false);
    expect(ledger.tryClaim(second, cid)).toBe(false);
  });

  it('reserves a raw-exact record for its raw candidate before weak claims', () => {
    const cid = randomUUID();
    seed(fullPath(cid), record(1, 'old'));
    const ledger = new AntigravitySubmitLedger(brain);
    const envelope = (payload: string) => `<message_location message_id="om_same" placement="thread" />\n${payload}`;
    const a = envelope('正文');
    const b = envelope('正文');
    const weak = ledger.register(sha(a), baselineOf(cid, fullPath(cid)), {
      weakSha: hashAntigravitySubmittedTextWeak(a), messageLocationId: 'om_same',
    });
    const raw = ledger.register(sha(b), baselineOf(cid, fullPath(cid)), {
      weakSha: hashAntigravitySubmittedTextWeak(b), messageLocationId: 'om_same',
    });
    appendFileSync(fullPath(cid), record(2, b));
    expect(ledger.tryClaim(weak, cid)).toBe(false);
    expect(ledger.tryClaim(raw, cid)).toBe(true);
    expect(raw.claim?.kind).toBe('raw');
    expect(ledger.tryClaim(weak, cid)).toBe(false);
  });

  it('retains a settled raw competitor when capacity pressure prunes the ledger', () => {
    const cid = randomUUID();
    seed(fullPath(cid), record(1, 'old'));
    const ledger = new AntigravitySubmitLedger(brain);
    const envelope = (payload: string) => `<message_location message_id="om_same" placement="thread" />\n${payload}`;
    const a = envelope('正文');
    const b = envelope('正文');
    const weak = ledger.register(sha(a), baselineOf(cid, fullPath(cid)), {
      weakSha: hashAntigravitySubmittedTextWeak(a), messageLocationId: 'om_same',
    });
    const raw = ledger.register(sha(b), baselineOf(cid, fullPath(cid)), {
      weakSha: hashAntigravitySubmittedTextWeak(b), messageLocationId: 'om_same',
    });
    appendFileSync(fullPath(cid), record(2, b));
    expect(ledger.tryClaim(weak, cid)).toBe(false);
    ledger.settle(raw);
    applySettledCapacityPressure(ledger, cid);
    expect(ledger.tryClaim(weak, cid)).toBe(false);
  });

  it('retains a settled weak competitor when capacity pressure prunes the ledger', () => {
    const cid = randomUUID();
    seed(fullPath(cid), record(1, 'old'));
    const ledger = new AntigravitySubmitLedger(brain);
    const envelope = (payload: string) => `<message_location message_id="om_same" placement="thread" />\n${payload}`;
    const a = envelope('正文');
    const b = envelope('正文');
    const first = ledger.register(sha(a), baselineOf(cid, fullPath(cid)), {
      weakSha: hashAntigravitySubmittedTextWeak(a), messageLocationId: 'om_same',
    });
    const second = ledger.register(sha(b), baselineOf(cid, fullPath(cid)), {
      weakSha: hashAntigravitySubmittedTextWeak(b), messageLocationId: 'om_same',
    });
    expect(first.weakSha).toBe(second.weakSha);
    appendFileSync(fullPath(cid), record(2, envelope('正文')));
    expect(ledger.tryClaim(first, cid)).toBe(false);
    ledger.settle(second);
    applySettledCapacityPressure(ledger, cid);
    expect(ledger.tryClaim(first, cid)).toBe(false);
  });
});
