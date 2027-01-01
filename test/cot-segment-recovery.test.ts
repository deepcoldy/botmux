import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';

const request = vi.fn();
vi.mock('../src/bot-registry.js', () => ({
  getBot: vi.fn(() => ({ config: { cotEnabled: true, cliId: 'antigravity' } })),
  getBotClient: vi.fn(() => ({ request })),
}));
import { getBot } from '../src/bot-registry.js';
import { config } from '../src/config.js';
import {
  cotRecoveryMatches, finalizeCotMessage, handleCotThinkingUpdate, resumeCotMessage,
  settleCotMessageForShutdown, abortCotMessage, sweepOrphanCotMessages, setCotAppendRetryDelaysForTest,
} from '../src/im/lark/cot-message.js';

let dataDir: string;
let sequence = 0;
let sessionCliId = 'antigravity';
let entities: Map<string, { status: string; events: Array<{ type: string; content: any; timestamp: number }> }>;
let intercept: ((req: any) => Promise<any> | undefined) | undefined;
const makeDs = (over: any = {}): any => ({
  larkAppId: 'app1', chatId: 'oc_chat', workerGeneration: 1,
  initConfig: { cotMaxSegments: 5 }, ...over,
  session: {
    sessionId: 'session1', rootMessageId: 'om_root', status: 'active', cliId: sessionCliId,
    cliSessionId: 'native1', backendType: 'tmux', ...(over.session ?? {}),
  },
});
const update = (ds: any, text: string, cotSegment?: number, turnId = 'om_turn'): boolean => handleCotThinkingUpdate(ds, {
  type: 'thinking_update', turnId, cotWorkerGeneration: ds.workerGeneration,
  ...(cotSegment !== undefined ? { cotSegment } : {}), entries: [{ kind: 'thinking', text }],
});
const cumulative = (ds: any, entries: string[], cotSegment?: number): boolean => handleCotThinkingUpdate(ds, {
  type: 'thinking_update', turnId: 'om_turn', cotWorkerGeneration: ds.workerGeneration,
  ...(cotSegment !== undefined ? { cotSegment } : {}),
  entries: entries.map(text => ({ kind: 'thinking', text })),
});
const flush = async () => { await vi.advanceTimersByTimeAsync(1); };
async function settled(check: () => boolean): Promise<void> {
  for (let attempt = 0; attempt < 100 && !check(); attempt++) await flush();
  expect(check()).toBe(true);
}
const markerPath = (cotId: string) => join(dataDir, 'cot-orphans', `${cotId}.json`);
const readMarker = (cotId: string) => JSON.parse(readFileSync(markerPath(cotId), 'utf8'));
const deltas = (cotId: string) => entities.get(cotId)!.events
  .filter(e => e.type === 'REASONING_MESSAGE_CONTENT').map(e => e.content.delta);
const terminalMarkers = () => readdirSync(join(dataDir, 'cot-orphans'))
  .filter(file => file.startsWith('terminal-'));
const orphanFiles = () => readdirSync(join(dataDir, 'cot-orphans'));

function deliver(req: any): any {
  if (req.method === 'POST' && req.url === '/open-apis/im/v1/message_cot') {
    const id = `cot${++sequence}`;
    entities.set(id, { status: 'open', events: [] });
    return { code: 0, data: { cot_id: id, message_id: `om_${id}` } };
  }
  const id = req.data?.cot_id ?? req.url.split('/').at(-1);
  const entity = entities.get(id);
  if (!entity) throw new Error('unknown entity');
  if (entity.status !== 'open') throw new Error('COT already in terminal state');
  if (req.method === 'PUT') {
    const events = req.data.events.map((e: any) => ({ type: e.event_type, content: JSON.parse(e.content), timestamp: e.timestamp }));
    entity.events.push(...events);
    if (events.some((e: any) => e.type === 'RUN_FINISHED')) entity.status = 'done';
  } else entity.status = req.params.reason;
  return { code: 0, data: {} };
}

beforeEach(() => {
  vi.useFakeTimers();
  dataDir = mkdtempSync(join(tmpdir(), 'cot-segment-recovery-'));
  config.session.dataDir = dataDir;
  entities = new Map(); sequence = 0; intercept = undefined; sessionCliId = 'antigravity';
  vi.mocked(getBot).mockReturnValue({ config: { cotEnabled: true, cliId: 'antigravity' } } as any);
  request.mockReset().mockImplementation(async req => intercept?.(req) ?? deliver(req));
});
afterEach(() => {
  setCotAppendRetryDelaysForTest();
  vi.useRealTimers();
  rmSync(dataDir, { recursive: true, force: true });
});

async function rollToSegmentOne(ds: any): Promise<string> {
  update(ds, 'segment zero'); await flush();
  await settled(() => deltas('cot1').includes('segment zero'));
  const staleBaseMarker = readFileSync(markerPath('cot1'), 'utf8');
  update(ds, 'segment one', 1); await flush();
  await settled(() => deltas('cot2').includes('segment one'));
  return staleBaseMarker;
}

describe('CoT generation-scoped segment recovery', () => {
  it.each(['antigravity', 'codex'])('%s replacement resets segment numbering without touching retired predecessor keys', async cliId => {
    sessionCliId = cliId;
    vi.mocked(getBot).mockReturnValue({ config: { cotEnabled: true, cliId } } as any);
    for (const replacement of ['daemon', 'worker'] as const) {
      sequence = 0; entities = new Map(); intercept = undefined;
      rmSync(join(dataDir, 'cot-orphans'), { recursive: true, force: true });
      const old = makeDs({ currentTurnId: 'om_turn' });
      await rollToSegmentOne(old);
      update(old, 'segment two', 2); await flush();
      await settled(() => deltas('cot3').includes('segment two'));
      const next = replacement === 'daemon'
        ? makeDs({ currentTurnId: 'om_turn', workerGeneration: 2 })
        : old;
      if (replacement === 'daemon') await settleCotMessageForShutdown(old);
      else { abortCotMessage(old); next.workerGeneration = 2; }
      request.mockClear();

      expect(update(next, 'replacement base')).toBe(true);
      await settled(() => deltas('cot4').includes('replacement base'));
      expect(entities.get('cot3')!.status).toBe('done');
      expect(readMarker('cot4')).toMatchObject({ turnKey: 'om_turn|#g2', workerGeneration: 2 });
      expect(update(next, 'late predecessor base')).toBe(true);
      next.workerGeneration = 1;
      const callsBeforeStale = request.mock.calls.length;
      update(next, 'stale predecessor update');
      await flush();
      expect(request.mock.calls.length).toBe(callsBeforeStale);
      next.workerGeneration = 2;

      expect(update(next, 'replacement segment one', 1)).toBe(true);
      await settled(() => deltas('cot5').includes('replacement segment one'));
      expect(entities.get('cot4')!.status).toBe('done');
      finalizeCotMessage(next, 'om_turn', 'completed');
      await settled(() => entities.get('cot5')!.status === 'done');
    }
  });

  it('defers replacement POST until the pending predecessor ACK closes by supersededBy', async () => {
    const old = makeDs({ currentTurnId: 'om_turn' });
    update(old, 'segment zero'); await flush();
    await settled(() => deltas('cot1').includes('segment zero'));
    let releaseCreate!: () => void;
    intercept = req => {
      if (req.method !== 'POST' || req.url !== '/open-apis/im/v1/message_cot') return;
      const response = deliver(req); intercept = undefined;
      return new Promise(resolve => { releaseCreate = () => resolve(response); });
    };
    update(old, 'old segment one pending', 1); await flush();
    await settleCotMessageForShutdown(old);
    expect(sequence).toBe(2);

    const next = makeDs({ currentTurnId: 'om_turn', workerGeneration: 2 });
    expect(resumeCotMessage(next)).toBe(false);
    expect(update(next, 'replacement before old ACK')).toBe(true);
    await flush();
    expect(sequence).toBe(2);
    expect(entities.has('cot3')).toBe(false);
    releaseCreate();
    await vi.advanceTimersByTimeAsync(1001);
    await settled(() => deltas('cot3').includes('replacement before old ACK'));
    expect(entities.get('cot2')!.status).toBe('done');
    expect(entities.get('cot3')!.status).toBe('open');
    expect(readMarker('cot3')).toMatchObject({ turnKey: 'om_turn|#g2', workerGeneration: 2 });
    expect(orphanFiles().some(file => file.startsWith('create-'))).toBe(false);
  });

  it('keeps only the latest snapshot when replacement reaches the same segment before ACK', async () => {
    const old = makeDs({ currentTurnId: 'om_turn' });
    update(old, 'segment zero'); await flush();
    await settled(() => deltas('cot1').includes('segment zero'));
    let releaseCreate!: () => void;
    intercept = req => {
      if (req.method !== 'POST') return;
      const response = deliver(req); intercept = undefined;
      return new Promise(resolve => { releaseCreate = () => resolve(response); });
    };
    update(old, 'old pending segment one', 1); await flush();
    await settleCotMessageForShutdown(old);
    const next = makeDs({ currentTurnId: 'om_turn', workerGeneration: 2 });
    expect(update(next, 'replacement base')).toBe(true);
    expect(update(next, 'replacement segment one', 1)).toBe(true);
    await flush();
    expect(sequence).toBe(2);
    releaseCreate();
    await vi.advanceTimersByTimeAsync(1001);
    await settled(() => deltas('cot3').includes('replacement segment one'));
    expect(deltas('cot3')).not.toContain('replacement base');
    expect(readMarker('cot3').turnKey).toBe('om_turn|#g2#s1');
  });

  it.each([
    { status: 'completed' as const, expected: 'done' },
    { status: 'cancelled' as const, expected: 'error' },
  ])('persists terminal-before-ACK ($status) and closes the late create without opening a replacement', async ({ status, expected }) => {
    const old = makeDs({ currentTurnId: 'om_turn' });
    update(old, 'segment zero'); await flush();
    await settled(() => deltas('cot1').includes('segment zero'));
    let releaseCreate!: () => void;
    intercept = req => {
      if (req.method !== 'POST') return;
      const response = deliver(req); intercept = undefined;
      return new Promise(resolve => { releaseCreate = () => resolve(response); });
    };
    update(old, 'old pending segment one', 1); await flush();
    await settleCotMessageForShutdown(old);
    const next = makeDs({ currentTurnId: 'om_turn', workerGeneration: 2 });
    expect(update(next, 'deferred replacement')).toBe(true);
    expect(finalizeCotMessage(next, 'om_turn', status)).toBe(true);
    expect(terminalMarkers()).toHaveLength(1);
    await sweepOrphanCotMessages('app1', binding => cotRecoveryMatches(next, binding));
    expect(terminalMarkers()).toHaveLength(1);
    releaseCreate();
    await vi.advanceTimersByTimeAsync(1001);
    await settled(() => entities.get('cot2')!.status === expected);
    expect(sequence).toBe(2);
    expect(entities.has('cot3')).toBe(false);
    await vi.advanceTimersByTimeAsync(1001);
    expect(orphanFiles()).toEqual([]);
    expect(resumeCotMessage(makeDs({ currentTurnId: 'om_turn', workerGeneration: 3 }), { turnId: 'om_turn' })).toBe(false);
  });

  it('settles every generation when terminal is the first event after a partial rollover', async () => {
    const old = makeDs({ currentTurnId: 'om_turn' });
    const staleBaseMarker = await rollToSegmentOne(old);
    writeFileSync(markerPath('cot1'), staleBaseMarker, { mode: 0o600 });
    entities.get('cot1')!.status = 'open';
    await settleCotMessageForShutdown(old);

    const next = makeDs({ currentTurnId: 'om_turn', workerGeneration: 2 });
    expect(finalizeCotMessage(next, 'om_turn', 'completed')).toBe(true);
    await settled(() => entities.get('cot1')!.status === 'done' && entities.get('cot2')!.status === 'done');
    await vi.advanceTimersByTimeAsync(1001);
    expect(orphanFiles()).toEqual([]);
    expect(resumeCotMessage(next, { turnId: 'om_turn' })).toBe(false);
  });

  it('cleans predecessors without currentTurnId and never resurrects them after terminal', async () => {
    const old = makeDs({ currentTurnId: 'om_turn' });
    const staleBaseMarker = await rollToSegmentOne(old);
    writeFileSync(markerPath('cot1'), staleBaseMarker, { mode: 0o600 });
    entities.get('cot1')!.status = 'open';
    await settleCotMessageForShutdown(old);

    const next = makeDs({ workerGeneration: 2 });
    expect(resumeCotMessage(next, { turnId: 'om_turn' })).toBe(true);
    await settled(() => entities.get('cot1')!.status === 'done');
    expect(update(next, 'replacement base')).toBe(true);
    await settled(() => deltas('cot3').includes('replacement base'));
    expect(entities.get('cot2')!.status).toBe('done');
    finalizeCotMessage(next, 'om_turn', 'completed');
    await settled(() => entities.get('cot3')!.status === 'done');
    await settled(() => !existsSync(markerPath('cot3')));
    const after = makeDs({ currentTurnId: 'om_turn', workerGeneration: 3 });
    expect(resumeCotMessage(after, { turnId: 'om_turn' })).toBe(false);
    await sweepOrphanCotMessages('app1', binding => cotRecoveryMatches(after, binding));
    expect(orphanFiles()).toEqual([]);
  });

  it('replays the triggering replacement snapshot immediately after an in-flight append ACK', async () => {
    const ds = makeDs({ currentTurnId: 'om_turn' });
    await rollToSegmentOne(ds);
    let release!: () => void;
    intercept = req => {
      if (req.method !== 'PUT' || req.data?.cot_id !== 'cot2') return;
      const hasInflight = req.data.events.some((event: any) => event.event_type === 'REASONING_MESSAGE_CONTENT'
        && JSON.parse(event.content).delta === 'old in flight');
      if (!hasInflight) return;
      const response = deliver(req); intercept = undefined;
      return new Promise(resolve => { release = () => resolve(response); });
    };
    cumulative(ds, ['segment one', 'old in flight'], 1);
    await flush();
    abortCotMessage(ds);
    ds.workerGeneration = 2;
    expect(update(ds, 'replacement first')).toBe(true);
    release();
    for (let index = 0; index < 10; index++) await flush();
    expect(deltas('cot3')).toContain('replacement first');
    expect(cumulative(ds, ['replacement first', 'replacement second'])).toBe(true);
    await settled(() => deltas('cot3').includes('replacement second'));
    expect(deltas('cot3')).toContain('replacement first');
  });

  it.each(['terminal', 'thinking'] as const)('does not cancel a deferred current turn for an unrelated stale %s', async event => {
    const old = makeDs({ currentTurnId: 'om_turn' });
    update(old, 'segment zero'); await flush();
    await settled(() => deltas('cot1').includes('segment zero'));
    let releaseCreate!: () => void;
    intercept = req => {
      if (req.method !== 'POST') return;
      const response = deliver(req); intercept = undefined;
      return new Promise(resolve => { releaseCreate = () => resolve(response); });
    };
    update(old, 'old pending segment one', 1); await flush();
    await settleCotMessageForShutdown(old);
    const next = makeDs({ currentTurnId: 'om_turn', workerGeneration: 2 });
    expect(update(next, 'replacement survives stale event')).toBe(true);
    if (event === 'terminal') finalizeCotMessage(next, 'om_previous', 'completed');
    else expect(update(next, 'stale previous turn', undefined, 'om_previous')).toBe(false);
    releaseCreate();
    await vi.advanceTimersByTimeAsync(1001);
    await settled(() => deltas('cot3').includes('replacement survives stale event'));
  });

  it('retries a predecessor terminal checkpoint from the durable tombstone after restart', async () => {
    const old = makeDs({ currentTurnId: 'om_turn' });
    const staleBaseMarker = await rollToSegmentOne(old);
    writeFileSync(markerPath('cot1'), staleBaseMarker, { mode: 0o600 });
    entities.get('cot1')!.status = 'open';
    await settleCotMessageForShutdown(old);
    const next = makeDs({ currentTurnId: 'om_turn', workerGeneration: 2 });
    const blocked = `${markerPath('cot1')}.${process.pid}.tmp`;
    mkdirSync(blocked);
    try {
      expect(finalizeCotMessage(next, 'om_turn', 'completed')).toBe(true);
      await settled(() => entities.get('cot2')!.status === 'done');
      expect(entities.get('cot1')!.status).toBe('open');
    } finally {
      rmSync(blocked, { recursive: true });
    }
    await vi.advanceTimersByTimeAsync(1001);
    await settled(() => entities.get('cot1')!.status === 'done');
    await vi.advanceTimersByTimeAsync(1001);
    expect(orphanFiles()).toEqual([]);
    const after = makeDs({ currentTurnId: 'om_turn', workerGeneration: 3 });
    expect(resumeCotMessage(after, { turnId: 'om_turn' })).toBe(false);
    await sweepOrphanCotMessages('app1', binding => cotRecoveryMatches(after, binding));
    expect(entities.get('cot1')!.status).toBe('done');
  });

  it('releases a replacement after a definitive create rejection', async () => {
    const old = makeDs({ currentTurnId: 'om_turn' });
    intercept = req => {
      if (req.method === 'POST' && req.url === '/open-apis/im/v1/message_cot') {
        intercept = undefined;
        return { code: 230099, data: {} };
      }
      return undefined;
    };
    update(old, 'definitively rejected create');
    await flush();
    expect(sequence).toBe(0);
    expect(orphanFiles().some(file => file.startsWith('create-'))).toBe(false);

    const next = makeDs({ currentTurnId: 'om_turn', workerGeneration: 2 });
    expect(update(next, 'replacement after rejection')).toBe(true);
    await settled(() => deltas('cot1').includes('replacement after rejection'));
    expect(sequence).toBe(1);
  });

  it('fails closed on an abandoned create intent even without a terminal tombstone', async () => {
    const old = makeDs({ currentTurnId: 'om_turn' });
    intercept = req => {
      if (req.method === 'POST' && req.url === '/open-apis/im/v1/message_cot') {
        deliver(req); intercept = undefined;
        return new Promise(() => { /* remote created, ACK never arrives */ });
      }
      return undefined;
    };
    update(old, 'remote create whose ACK is lost');
    await flush();
    const next = makeDs({ currentTurnId: 'om_turn', workerGeneration: 2 });
    expect(update(next, 'replacement without terminal')).toBe(true);
    await vi.advanceTimersByTimeAsync(31_000);

    const intentFile = orphanFiles().find(file => file.startsWith('create-'));
    expect(intentFile).toBeDefined();
    expect(JSON.parse(readFileSync(join(dataDir, 'cot-orphans', intentFile!), 'utf8'))).toMatchObject({ abandoned: true });
    expect(terminalMarkers()).toEqual([]);
    expect(sequence).toBe(1);
    expect(update(next, 'must remain fail closed without terminal')).toBe(false);
    const calls = request.mock.calls.length;
    await vi.advanceTimersByTimeAsync(5000);
    expect(request.mock.calls.length).toBe(calls);
    expect(sequence).toBe(1);
  });

  it('bounds an abandoned create intent without retrying or guessing the remote outcome', async () => {
    const old = makeDs({ currentTurnId: 'om_turn' });
    intercept = req => {
      if (req.method === 'POST' && req.url === '/open-apis/im/v1/message_cot') {
        deliver(req); intercept = undefined;
        return new Promise(() => { /* remote created, ACK never arrives */ });
      }
      return undefined;
    };
    update(old, 'remote create whose ACK is lost');
    await flush();
    expect(sequence).toBe(1);
    const next = makeDs({ currentTurnId: 'om_turn', workerGeneration: 2 });
    expect(update(next, 'replacement after daemon loss')).toBe(true);
    expect(finalizeCotMessage(next, 'om_turn', 'completed')).toBe(true);
    await vi.advanceTimersByTimeAsync(31_000);

    const intentFile = orphanFiles().find(file => file.startsWith('create-'));
    expect(intentFile).toBeDefined();
    expect(JSON.parse(readFileSync(join(dataDir, 'cot-orphans', intentFile!), 'utf8'))).toMatchObject({ abandoned: true });
    expect(sequence).toBe(1);
    expect(entities.get('cot1')!.status).toBe('open');
    expect(terminalMarkers()).toHaveLength(1);
    expect(update(next, 'must remain fail closed')).toBe(false);
    const calls = request.mock.calls.length;
    await vi.advanceTimersByTimeAsync(5000);
    expect(request.mock.calls.length).toBe(calls);
    expect(sequence).toBe(1);
  });

  it('finalizes the live entity and retries persistence after a tombstone write failure', async () => {
    const ds = makeDs({ currentTurnId: 'om_turn' });
    update(ds, 'live before terminal');
    await settled(() => deltas('cot1').includes('live before terminal'));
    const baseKey = 'om_turn|';
    const hash = createHash('sha256').update(JSON.stringify([
      ds.larkAppId, ds.session.sessionId, ds.chatId, baseKey,
      ds.session.cliSessionId, JSON.stringify([`bmx-${ds.session.sessionId.slice(0, 8)}`, '']),
    ])).digest('hex');
    const blocked = join(dataDir, 'cot-orphans', `terminal-${hash}.json.${process.pid}.tmp`);
    mkdirSync(blocked);
    try {
      expect(finalizeCotMessage(ds, 'om_turn', 'completed')).toBe(true);
    } finally {
      rmSync(blocked, { recursive: true, force: true });
    }
    await vi.advanceTimersByTimeAsync(1001);
    expect(entities.get('cot1')!.status).toBe('done');
    expect(entities.get('cot1')!.events.map(event => event.type)).toContain('RUN_FINISHED');
    await vi.advanceTimersByTimeAsync(1001);
    expect(orphanFiles()).toEqual([]);
  });

  it('retries a failed late-ACK terminal completion without creating a replacement', async () => {
    const old = makeDs({ currentTurnId: 'om_turn' });
    update(old, 'segment zero');
    await settled(() => deltas('cot1').includes('segment zero'));
    let releaseCreate!: () => void;
    let holdCreate = true;
    let failComplete = true;
    intercept = req => {
      if (holdCreate && req.method === 'POST' && req.url === '/open-apis/im/v1/message_cot') {
        holdCreate = false;
        const response = deliver(req);
        return new Promise(resolve => { releaseCreate = () => resolve(response); });
      }
      if (failComplete && req.method === 'POST' && String(req.url).includes('/complete/')) {
        failComplete = false;
        return { code: 500, data: {} };
      }
      return undefined;
    };
    update(old, 'old pending segment one', 1);
    await flush();
    await settleCotMessageForShutdown(old);
    const next = makeDs({ currentTurnId: 'om_turn', workerGeneration: 2 });
    update(next, 'deferred replacement');
    finalizeCotMessage(next, 'om_turn', 'completed');
    releaseCreate();
    await vi.advanceTimersByTimeAsync(1001);
    expect(sequence).toBe(2);
    expect(entities.has('cot3')).toBe(false);
    const before = request.mock.calls.filter(call => String(call[0].url).includes('/complete/')).length;
    await vi.advanceTimersByTimeAsync(1001);
    const after = request.mock.calls.filter(call => String(call[0].url).includes('/complete/')).length;
    expect(after).toBe(before);
    expect({ completeCalls: after, status: entities.get('cot2')!.status }).toEqual({ completeCalls: 2, status: 'done' });
    await vi.advanceTimersByTimeAsync(1001);
    expect(orphanFiles()).toEqual([]);
  });

  it('deduplicates a held completion across daemon generations and orphan sweep', async () => {
    const old = makeDs({ currentTurnId: 'om_turn' });
    update(old, 'segment zero');
    await settled(() => deltas('cot1').includes('segment zero'));
    let releaseCreate!: () => void;
    let releaseComplete!: () => void;
    intercept = req => {
      if (req.method === 'POST' && req.url === '/open-apis/im/v1/message_cot') {
        const response = deliver(req); intercept = undefined;
        return new Promise(resolve => { releaseCreate = () => resolve(response); });
      }
      return undefined;
    };
    update(old, 'old pending segment one', 1);
    await flush();
    await settleCotMessageForShutdown(old);
    const next = makeDs({ currentTurnId: 'om_turn', workerGeneration: 2 });
    update(next, 'deferred replacement');
    finalizeCotMessage(next, 'om_turn', 'completed');
    intercept = req => {
      if (req.method === 'POST' && String(req.url).includes('/complete/')) {
        const response = deliver(req);
        return new Promise(resolve => { releaseComplete = () => resolve(response); });
      }
      return undefined;
    };
    releaseCreate();
    await flush();
    const completes = () => request.mock.calls.filter(call => String(call[0].url).includes('/complete/'));
    expect(completes()).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1001);
    await sweepOrphanCotMessages('app1', binding => cotRecoveryMatches(next, binding));
    expect(completes()).toHaveLength(1);
    releaseComplete();
    await flush();
    await vi.advanceTimersByTimeAsync(1001);
    expect(completes()).toHaveLength(1);
    expect(entities.get('cot2')!.status).toBe('done');
    expect(sequence).toBe(2);
  });

  it('makes a deferred tombstone write retry observable before the pending ACK', async () => {
    const old = makeDs({ currentTurnId: 'om_turn' });
    update(old, 'segment zero');
    await settled(() => deltas('cot1').includes('segment zero'));
    let releaseCreate!: () => void;
    intercept = req => {
      if (req.method === 'POST' && req.url === '/open-apis/im/v1/message_cot') {
        const response = deliver(req); intercept = undefined;
        return new Promise(resolve => { releaseCreate = () => resolve(response); });
      }
      return undefined;
    };
    update(old, 'old pending segment one', 1);
    await flush();
    await settleCotMessageForShutdown(old);
    const next = makeDs({ currentTurnId: 'om_turn', workerGeneration: 2 });
    update(next, 'deferred replacement');
    const baseKey = 'om_turn|';
    const hash = createHash('sha256').update(JSON.stringify([
      next.larkAppId, next.session.sessionId, next.chatId, baseKey,
      next.session.cliSessionId, JSON.stringify([`bmx-${next.session.sessionId.slice(0, 8)}`, '']),
    ])).digest('hex');
    const blocked = join(dataDir, 'cot-orphans', `terminal-${hash}.json.${process.pid}.tmp`);
    mkdirSync(blocked);
    try {
      expect(finalizeCotMessage(next, 'om_turn', 'completed')).toBe(false);
    } finally {
      rmSync(blocked, { recursive: true, force: true });
    }
    await vi.advanceTimersByTimeAsync(1001);
    expect(terminalMarkers()).toHaveLength(1);
    const intentFile = orphanFiles().find(file => file.startsWith('create-'))!;
    expect(JSON.parse(readFileSync(join(dataDir, 'cot-orphans', intentFile), 'utf8'))).toMatchObject({ finishStatus: 'done' });
    releaseCreate();
    await vi.advanceTimersByTimeAsync(1001);
    await settled(() => entities.get('cot2')!.status === 'done');
  });

  it('honors a durable terminal after restart with rollover disabled', async () => {
    const old = makeDs({ currentTurnId: 'om_turn' });
    update(old, 'generated stream before terminal');
    await settled(() => deltas('cot1').includes('generated stream before terminal'));
    await settleCotMessageForShutdown(old);
    const next = makeDs({ currentTurnId: 'om_turn', workerGeneration: 2 });
    const blocked = `${markerPath('cot1')}.${process.pid}.tmp`;
    mkdirSync(blocked);
    try { finalizeCotMessage(next, 'om_turn', 'completed'); }
    finally { rmSync(blocked, { recursive: true }); }
    expect(terminalMarkers()).toHaveLength(1);

    const restored = makeDs({ currentTurnId: 'om_turn', workerGeneration: 2, initConfig: {} });
    expect(resumeCotMessage(restored, { turnId: 'om_turn' })).toBe(false);
    await settled(() => entities.get('cot1')!.status === 'done');
  });

  it('retains terminal evidence while an entity marker is unreadable', async () => {
    const old = makeDs({ currentTurnId: 'om_turn' });
    update(old, 'stream with marker read failure');
    await settled(() => deltas('cot1').includes('stream with marker read failure'));
    await settleCotMessageForShutdown(old);
    const validMarker = readFileSync(markerPath('cot1'), 'utf8');
    writeFileSync(markerPath('cot1'), '{temporary partial read', { mode: 0o600 });
    const next = makeDs({ currentTurnId: 'om_turn', workerGeneration: 2 });
    finalizeCotMessage(next, 'om_turn', 'completed');
    expect(terminalMarkers()).toHaveLength(1);
    writeFileSync(markerPath('cot1'), validMarker, { mode: 0o600 });
    const restored = makeDs({ currentTurnId: 'om_turn', workerGeneration: 3 });
    expect(resumeCotMessage(restored, { turnId: 'om_turn' })).toBe(false);
    await settled(() => entities.get('cot1')!.status === 'done');
  });

  it('retires an older generation high segment when a newer generation base survives on disk', async () => {
    const old = makeDs({ currentTurnId: 'om_turn' });
    await rollToSegmentOne(old);
    update(old, 'old generation segment two', 2);
    await settled(() => deltas('cot3').includes('old generation segment two'));
    const staleHighSegment = readFileSync(markerPath('cot3'), 'utf8');
    await settleCotMessageForShutdown(old);

    const next = makeDs({ currentTurnId: 'om_turn', workerGeneration: 2 });
    expect(update(next, 'new generation base')).toBe(true);
    await settled(() => deltas('cot4').includes('new generation base'));
    await settleCotMessageForShutdown(next);
    // Simulate a partially completed predecessor checkpoint: both generations
    // are resumable on disk, and the older generation owns the higher segment.
    writeFileSync(markerPath('cot3'), staleHighSegment, { mode: 0o600 });
    entities.get('cot3')!.status = 'open';

    const after = makeDs({ currentTurnId: 'om_turn', workerGeneration: 3 });
    expect(resumeCotMessage(after, { turnId: 'om_turn' })).toBe(true);
    await settled(() => entities.get('cot3')!.status === 'done');
    expect(entities.get('cot4')!.status).toBe('open');
    expect(readMarker('cot4')).toMatchObject({ turnKey: 'om_turn|#g2', workerGeneration: 2 });
  });

  it('composes transient append retry with terminal tombstone and completion claim', async () => {
    const ds = makeDs({ currentTurnId: 'om_turn' });
    update(ds, 'segment zero');
    await settled(() => deltas('cot1').includes('segment zero'));
    let appendAttempts = 0;
    let completeCalls = 0;
    intercept = req => {
      if (req.method === 'PUT' && req.data?.events?.some((event: any) =>
        event.event_type === 'REASONING_MESSAGE_CONTENT' && JSON.parse(event.content).delta === 'retry me')) {
        appendAttempts += 1;
        if (appendAttempts === 1) return { code: 99991400, msg: 'frequency limit' };
      }
      if (req.method === 'POST' && String(req.url).includes('/complete/')) completeCalls += 1;
      return undefined;
    };
    setCotAppendRetryDelaysForTest([1000]);
    try {
      cumulative(ds, ['segment zero', 'retry me']);
      await flush();
      expect(appendAttempts).toBe(1);
      expect(finalizeCotMessage(ds, 'om_turn', 'cancelled')).toBe(true);
      await vi.advanceTimersByTimeAsync(1001);
      await settled(() => entities.get('cot1')!.status === 'error');
      expect(appendAttempts).toBe(2);
      expect(completeCalls).toBe(1);
      await vi.advanceTimersByTimeAsync(1001);
      expect(orphanFiles()).toEqual([]);
    } finally {
      setCotAppendRetryDelaysForTest();
    }
  });

  it('rejects a replacement update after the recovered native identity changes', async () => {
    const old = makeDs({ currentTurnId: 'om_turn' });
    await rollToSegmentOne(old);
    await settleCotMessageForShutdown(old);
    const next = makeDs({ currentTurnId: 'om_turn', workerGeneration: 2 });
    expect(resumeCotMessage(next, { turnId: 'om_turn' })).toBe(true);
    next.session.cliSessionId = 'native2';
    request.mockClear();
    expect(update(next, 'wrong identity')).toBe(false);
    await flush();
    expect(request).not.toHaveBeenCalled();
    expect(sequence).toBe(2);
  });
});
