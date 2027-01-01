import { describe, it, expect, vi, beforeEach } from 'vitest';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const request = vi.fn();
vi.mock('../src/bot-registry.js', () => ({
  getBot: vi.fn(() => ({ config: { cotEnabled: true, cliId: 'codex' } })),
  getBotClient: vi.fn(() => ({ request })),
}));

const dataDir = mkdtempSync(join(tmpdir(), 'cot-intent-race-'));
process.env.SESSION_DATA_DIR = dataDir;
const orphanDir = join(dataDir, 'cot-orphans');

import {
  handleCotThinkingUpdate,
  rotateCotMessageForInterruption,
} from '../src/im/lark/cot-message.js';

const flush = async (n = 30) => {
  for (let i = 0; i < n; i++) await Promise.resolve();
};

const makeDs = (): any => ({
  larkAppId: 'app1',
  chatId: 'oc_chat1',
  session: {
    sessionId: 's_intent_race',
    rootMessageId: 'om_root1',
    status: 'active',
    cliId: 'codex',
    backendType: 'tmux',
    cliSessionId: 'native-session-1',
  },
});

let cotSeq = 0;
let putGate: { marker: string; resolve: () => void; promise: Promise<void> } | null = null;
let postGate: { resolve: () => void; promise: Promise<void> } | null = null;

function armPutGate(marker: string) {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  putGate = { marker, resolve, promise };
}
function releasePut() { const g = putGate; putGate = null; g?.resolve(); }
function armPostGate() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  postGate = { resolve, promise };
}
function releasePost() { const g = postGate; postGate = null; g?.resolve(); }

function createIntents(): string[] {
  try {
    return readdirSync(orphanDir).filter(f => f.startsWith('create-'));
  } catch { return []; }
}

beforeEach(() => {
  cotSeq = 0;
  putGate = null;
  postGate = null;
  request.mockReset().mockImplementation(async (req: any) => {
    if (req.method === 'POST' && req.url === '/open-apis/im/v1/message_cot') {
      cotSeq += 1;
      if (cotSeq === 2 && postGate) await postGate.promise;
      return { code: 0, data: { cot_id: `cot_${cotSeq}`, message_id: `om_cot_${cotSeq}` } };
    }
    if (req.method === 'PUT' && putGate
      && JSON.stringify(req.data?.events ?? []).includes(putGate.marker)) {
      await putGate.promise;
    }
    return { code: 0, data: {} };
  });
  rmSync(orphanDir, { recursive: true, force: true });
});

describe('CoT rotation create-intent ownership', () => {
  it('old bubble terminal checkpoint must not delete the successor create intent while its POST is in flight', async () => {
    const ds = makeDs();
    const e1: any = { kind: 'text', text: '第一批内容' };
    const e2: any = { kind: 'text', text: '在途批次内容' };
    const e3: any = { kind: 'text', text: '中断之后的新内容' };

    handleCotThinkingUpdate(ds, { type: 'thinking_update', turnId: 'om_t1', entries: [e1] });
    await flush();
    expect(createIntents()).toEqual([]);

    // Second cumulative batch PUT blocked in flight.
    armPutGate('在途批次内容');
    handleCotThinkingUpdate(ds, { type: 'thinking_update', turnId: 'om_t1', entries: [e1, e2] });
    await flush(5);
    expect(putGate).not.toBeNull();

    // Rotation while old append is in flight.
    expect(rotateCotMessageForInterruption(ds, { turnId: 'om_t1' })).toBe(true);

    // New bubble's create POST is blocked in flight; its intent is on disk.
    armPostGate();
    handleCotThinkingUpdate(ds, { type: 'thinking_update', turnId: 'om_t1', entries: [e1, e2, e3] });
    await flush(10);
    expect(cotSeq).toBe(2);
    expect(createIntents().length).toBe(1);

    // Old append succeeds; old pump reaches terminal checkpoint.
    releasePut();
    await flush(40);

    const intentsAfterOldTerminal = createIntents();
    expect(intentsAfterOldTerminal.length).toBe(1);

    // New create ACK lands; its marker replaces the intent.
    releasePost();
    await flush(40);
    expect(createIntents()).toEqual([]);

    rmSync(dataDir, { recursive: true, force: true });
  });
});
