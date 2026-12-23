import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setIpcAuthSecret, startIpcServer, type IpcServerHandle } from '../src/core/dashboard-ipc-server.js';
import * as workerPool from '../src/core/worker-pool.js';
import { config } from '../src/config.js';
import { privateGuidance, type GuidanceIo } from '../src/services/private-guidance.js';
import { guidanceDispatchTurnId } from '../src/utils/duty-turn.js';
import { dutyPublicationTextHash, dutyPublicationUuid } from '../src/services/duty-publication.js';
import type { Session } from '../src/types.js';

const SECRET = 'duty-publication-test-secret';
const CAPABILITY = 'ab12cd34'.repeat(8);
let handle: IpcServerHandle | undefined;
let previousDir: string | undefined;
let dataDir: string | undefined;

afterEach(async () => {
  if (handle) await handle.close();
  handle = undefined;
  setIpcAuthSecret(null);
  if (previousDir) config.session.dataDir = previousDir;
  previousDir = undefined;
  if (dataDir) rmSync(dataDir, { recursive: true, force: true });
  dataDir = undefined;
  vi.restoreAllMocks();
});

async function setup() {
  dataDir = mkdtempSync(join(tmpdir(), 'duty-publication-ipc-'));
  previousDir = config.session.dataDir;
  config.session.dataDir = dataDir;
  const session = {
    sessionId: 'sess-duty', larkAppId: 'cli_app', chatId: 'oc_duty', chatType: 'group',
    cliId: 'claude-code', status: 'active',
  } as Session;
  const io: GuidanceIo = {
    context: async () => ({ question: 'question' }), conversation: async () => [],
    generate: async () => ({ answer: 'public answer', draft: '', target: { mode: 'thread', rootMessageId: 'om_root' } }),
    publish: vi.fn(),
  };
  const opened = await privateGuidance(dataDir, session, { op: 'open' }, io);
  await privateGuidance(dataDir, session, { op: 'append', revision: opened.revision, text: 'publish', allowPublish: true }, io);
  const turn = (await privateGuidance(dataDir, session, { op: 'open' }, io)).turns[0]!;
  const ds = {
    session, larkAppId: 'cli_app', chatId: session.chatId, chatType: 'group',
    worker: { killed: false, connected: true, send: vi.fn() },
    managedTurnOrigin: { capability: CAPABILITY, turnId: turn.dispatchTurnId!, dispatchAttempt: 1 },
  };
  vi.spyOn(workerPool, 'findActiveBySessionId').mockImplementation(id => id === session.sessionId ? ds as never : undefined);
  setIpcAuthSecret(SECRET);
  handle = await startIpcServer({ port: 0, host: '127.0.0.1', authRequired: true });
  return { session, turn };
}

function post(body: Record<string, unknown>): Promise<Response> {
  return fetch(`http://127.0.0.1:${handle!.port}/api/sessions/sess-duty/duty-publication`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
}

describe('POST /api/sessions/:sessionId/duty-publication', () => {
  it('binds a receipt only for the exact live authorized turn', async () => {
    const { session, turn } = await setup();
    const uuid = dutyPublicationUuid('cli_app', session.sessionId, turn.dispatchTurnId!, turn.target, turn.answer);
    expect(turn.dispatchTurnId).toBe(guidanceDispatchTurnId(turn.id, true, true));
    expect((await post({ originCapability: 'wrong', expectedTurnId: turn.dispatchTurnId, messageId: 'om_agent' })).status).toBe(403);
    expect((await post({ originCapability: CAPABILITY, expectedTurnId: 'trg_duty_history_publish_other', messageId: 'om_agent' })).status).toBe(409);
    expect((await post({ originCapability: CAPABILITY, expectedTurnId: turn.dispatchTurnId, op: 'begin', uuid, textHash: dutyPublicationTextHash(turn.answer) })).status).toBe(200);
    expect((await post({ originCapability: CAPABILITY, expectedTurnId: turn.dispatchTurnId, uuid, messageId: 'invalid' })).status).toBe(400);
    expect((await post({ originCapability: CAPABILITY, expectedTurnId: turn.dispatchTurnId, uuid, messageId: 'om_agent' })).status).toBe(200);
    const view = await privateGuidance(dataDir!, session, { op: 'open' }, {
      context: async () => ({ question: 'question' }), conversation: async () => [], generate: vi.fn(), publish: vi.fn(),
    });
    expect(view.turns[0]).toMatchObject({ published: 'om_agent', publishedBy: 'agent' });
  });
});
