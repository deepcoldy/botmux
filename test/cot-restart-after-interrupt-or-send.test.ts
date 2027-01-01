import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const request = vi.fn();
vi.mock('../src/bot-registry.js', () => ({
  getBot: vi.fn(() => ({ config: { cotEnabled: true } })),
  getBotClient: vi.fn(() => ({ request })),
}));

const dataDir = mkdtempSync(join(tmpdir(), 'cot-restart-test-'));
process.env.SESSION_DATA_DIR = dataDir;
const orphanDir = join(dataDir, 'cot-orphans');

import {
  handleCotThinkingUpdate,
  rotateCotMessageForInterruption,
  finalizeCotMessage,
  handleCotThinkingSuperseded,
} from '../src/im/lark/cot-message.js';

const flush = async (): Promise<void> => {
  for (let i = 0; i < 12; i++) await Promise.resolve();
};

const makeDs = (over: any = {}): any => ({
  larkAppId: 'app1',
  chatId: 'oc_chat1',
  ...over,
  session: { sessionId: 's_restart', rootMessageId: 'om_root1', ...(over.session ?? {}) },
});

let cotSeq = 0;
let gate: { marker: string; resolve: () => void; promise: Promise<void> } | null = null;
function armGate(marker: string): void {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  gate = { marker, resolve, promise };
}
function releaseGate(): void {
  const current = gate;
  gate = null;
  current?.resolve();
}
beforeEach(() => {
  cotSeq = 0;
  gate = null;
  request.mockReset().mockImplementation(async (req: any) => {
    if (req.method === 'POST' && req.url === '/open-apis/im/v1/message_cot') {
      cotSeq += 1;
      return { code: 0, data: { cot_id: `cot_${cotSeq}`, message_id: `om_cot_${cotSeq}` } };
    }
    if (req.method === 'PUT' && gate && JSON.stringify(req.data?.events ?? []).includes(gate.marker)) {
      await gate.promise;
    }
    return { code: 0, data: {} };
  });
  rmSync(orphanDir, { recursive: true, force: true });
});

function createdCotIds(): string[] {
  return request.mock.calls
    .filter(([req]) => req.method === 'POST' && req.url === '/open-apis/im/v1/message_cot')
    .map((_, idx) => `cot_${idx + 1}`);
}

function putEventsFor(cotId: string): Array<{ type: string; content: any }> {
  return request.mock.calls
    .filter(([req]) => req.method === 'PUT' && req.data?.cot_id === cotId)
    .flatMap(([req]) => req.data.events.map((e: any) => ({
      type: e.event_type,
      content: JSON.parse(e.content),
    })));
}

describe('CoT restart after same-topic interruption or multi-file send', () => {
  it('closes bubble #1 cleanly on rotation and lazily opens bubble #2 only when new visible work arrives', async () => {
    const ds = makeDs();
    const e1: any = { kind: 'text', text: '准备拉取对账数据' };
    const e2: any = { kind: 'tool_call', id: 'call_send', name: 'Bash', args: 'botmux send --files a.xlsx --files b.xlsx' };
    const e3: any = { kind: 'tool_result', id: 'call_send', result: 'sent 2 files' };
    const e4: any = { kind: 'text', text: '文件已分发，继续汇总趋势分析' };

    handleCotThinkingUpdate(ds, { type: 'thinking_update', turnId: 'om_turn1', entries: [e1, e2] });
    await flush();
    expect(createdCotIds()).toEqual(['cot_1']);

    // Multi-file send finishes → rotate CoT.
    expect(rotateCotMessageForInterruption(ds, { turnId: 'om_turn1', reason: 'multi_file_send' })).toBe(true);
    // Repeated calls during burst are idempotent no-ops.
    expect(rotateCotMessageForInterruption(ds, { turnId: 'om_turn1', reason: 'multi_file_send' })).toBe(false);
    await flush();

    // Bubble #1 closed with RUN_FINISHED status='done'.
    const cot1Events = putEventsFor('cot_1');
    expect(cot1Events.some(e => e.type === 'RUN_FINISHED' && e.content.status === 'done')).toBe(true);
    expect(createdCotIds()).toEqual(['cot_1']);

    // The trailing tool_result for call_send (whose tool_call lived in cot_1)
    // must NOT spawn a premature bubble #2.
    handleCotThinkingUpdate(ds, { type: 'thinking_update', turnId: 'om_turn1', entries: [e1, e2, e3] });
    await flush();
    expect(createdCotIds()).toEqual(['cot_1']);

    // Genuine new visible narration arrives → opens bubble #2 with only e4 (no replay of e1/e2/e3).
    handleCotThinkingUpdate(ds, { type: 'thinking_update', turnId: 'om_turn1', entries: [e1, e2, e3, e4] });
    await flush();
    expect(createdCotIds()).toEqual(['cot_1', 'cot_2']);

    const cot2Events = putEventsFor('cot_2');
    expect(cot2Events.some(e => e.type === 'RUN_STARTED')).toBe(true);
    expect(cot2Events.some(e => e.type === 'TEXT_MESSAGE_CONTENT' && e.content.delta.includes('继续汇总趋势分析'))).toBe(true);
    expect(cot2Events.some(e => e.type === 'TEXT_MESSAGE_CONTENT' && e.content.delta.includes('准备拉取对账数据'))).toBe(false);
    expect(cot2Events.some(e => e.type === 'TOOL_CALL_RESULT')).toBe(false);

    // Finalizing the turn settles bubble #2 cleanly.
    expect(finalizeCotMessage(ds, 'om_turn1', 'completed')).toBe(true);
    await flush();
    expect(putEventsFor('cot_2').some(e => e.type === 'RUN_FINISHED' && e.content.status === 'done')).toBe(true);
  });

  it('does not create an empty bubble #2 if the turn finishes right after rotation', async () => {
    const ds = makeDs();
    handleCotThinkingUpdate(ds, {
      type: 'thinking_update',
      turnId: 'om_turn2',
      entries: [{ kind: 'text', text: '正在发送附件' }],
    });
    await flush();
    expect(createdCotIds()).toEqual(['cot_1']);

    expect(rotateCotMessageForInterruption(ds, { turnId: 'om_turn2', reason: 'same_topic_message' })).toBe(true);
    await flush();

    expect(finalizeCotMessage(ds, 'om_turn2', 'completed')).toBe(true);
    await flush();
    expect(createdCotIds()).toEqual(['cot_1']);
  });

  it('enforces bounded rotation cap per turn and ignores mismatched turnId', async () => {
    const ds = makeDs();
    const entries: any[] = [{ kind: 'text', text: 'step 0' }];
    handleCotThinkingUpdate(ds, { type: 'thinking_update', turnId: 'om_turn3', entries: [...entries] });
    await flush();

    // Mismatched turnId is ignored.
    expect(rotateCotMessageForInterruption(ds, { turnId: 'om_other_turn', reason: 'mid_turn_send' })).toBe(false);

    // Up to 6 rotations allowed; 7th is capped.
    for (let i = 1; i <= 6; i++) {
      expect(rotateCotMessageForInterruption(ds, { turnId: 'om_turn3', reason: 'same_topic_message' })).toBe(true);
      await flush();
      entries.push({ kind: 'text', text: `step ${i}` });
      handleCotThinkingUpdate(ds, { type: 'thinking_update', turnId: 'om_turn3', entries: [...entries] });
      await flush();
    }
    expect(rotateCotMessageForInterruption(ds, { turnId: 'om_turn3', reason: 'same_topic_message' })).toBe(false);
    expect(createdCotIds().length).toBe(7);
  });

  it('keeps the per-turn rotation cap across cot segment rollovers and worker generations', async () => {
    const ds = makeDs();
    const entries: any[] = [{ kind: 'text', text: 'step 0' }];
    handleCotThinkingUpdate(ds, { type: 'thinking_update', turnId: 'om_turn_seg', entries: [...entries], cotSegment: 0 });
    await flush();

    for (let i = 1; i <= 6; i++) {
      expect(rotateCotMessageForInterruption(ds, { turnId: 'om_turn_seg', reason: 'same_topic_message' })).toBe(true);
      await flush();
      entries.push({ kind: 'text', text: `step ${i}` });
      handleCotThinkingUpdate(ds, {
        type: 'thinking_update', turnId: 'om_turn_seg', entries: [...entries], cotSegment: 0,
      });
      await flush();
    }
    expect(rotateCotMessageForInterruption(ds, { turnId: 'om_turn_seg' })).toBe(false);

    // #6926 rollover gives the same logical turn a new `#s1` full key; the
    // per-turn budget must not reset.
    entries.push({ kind: 'text', text: 'segment one' });
    handleCotThinkingUpdate(ds, {
      type: 'thinking_update', turnId: 'om_turn_seg', entries: [...entries], cotSegment: 1,
    });
    await flush();
    expect(rotateCotMessageForInterruption(ds, { turnId: 'om_turn_seg' })).toBe(false);
  });

  it('clears pending rotation cleanly when a turn is superseded', async () => {
    const ds = makeDs();
    handleCotThinkingUpdate(ds, {
      type: 'thinking_update',
      turnId: 'om_turn4',
      entries: [{ kind: 'text', text: 'old turn work' }],
    });
    await flush();

    expect(rotateCotMessageForInterruption(ds, { turnId: 'om_turn4', reason: 'same_topic_message' })).toBe(true);
    await flush();

    handleCotThinkingSuperseded(ds, { type: 'thinking_superseded', sessionId: 's_restart', turnId: 'om_turn4' });
    handleCotThinkingUpdate(ds, {
      type: 'thinking_update',
      turnId: 'om_turn5',
      entries: [{ kind: 'text', text: 'new turn work' }],
    });
    await flush();

    expect(createdCotIds()).toEqual(['cot_1', 'cot_2']);
    expect(putEventsFor('cot_2').some(e => e.type === 'TEXT_MESSAGE_CONTENT' && e.content.delta.includes('new turn work'))).toBe(true);
  });

  it('does not replay a batch whose append is in flight when rotation lands mid-PUT', async () => {
    const ds = makeDs();
    const e1: any = { kind: 'text', text: '第一批内容' };
    const e2: any = { kind: 'text', text: '在途批次内容' };
    const e3: any = { kind: 'text', text: '中断之后的新内容' };

    handleCotThinkingUpdate(ds, { type: 'thinking_update', turnId: 'om_turn6', entries: [e1] });
    await flush();

    // The next cumulative batch is blocked inside its PUT until released.
    armGate('在途批次内容');
    handleCotThinkingUpdate(ds, { type: 'thinking_update', turnId: 'om_turn6', entries: [e1, e2] });
    await flush(5);
    expect(gate).not.toBeNull();

    // A same-topic message interrupts while that append is in flight.
    expect(rotateCotMessageForInterruption(ds, { turnId: 'om_turn6', reason: 'same_topic_message' })).toBe(true);
    releaseGate();
    await flush(30);

    // The next snapshot adds genuinely new e3; bubble #2 must start at e3 and
    // must not replay e2, which was already appended to bubble #1.
    handleCotThinkingUpdate(ds, { type: 'thinking_update', turnId: 'om_turn6', entries: [e1, e2, e3] });
    await flush(30);

    expect(createdCotIds()).toEqual(['cot_1', 'cot_2']);
    const cot2Text = putEventsFor('cot_2')
      .filter(e => e.type === 'TEXT_MESSAGE_CONTENT')
      .map(e => e.content.delta);
    expect(cot2Text.some(delta => delta.includes('在途批次内容'))).toBe(false);
    expect(cot2Text.some(delta => delta.includes('中断之后的新内容'))).toBe(true);
  });
});
