import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handleSessionHistoryGet, type SessionHistoryRouteDeps, type SessionHistorySessionRecord } from '../src/dashboard/session-history-structured.js';
import { localSessionHistoryAllowed, localHistoryResponsePermitted, readLocalSessionHistory, type LocalHistoryReadOptions } from '../src/dashboard/session-history-local.js';
import { recordSessionTurnInput, stageSessionTurnInbound } from '../src/services/session-turns.js';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { TurnSendLedger } from '../src/services/turn-send-ledger.js';
import { scheduleResultTargetTurnId } from '../src/core/schedule-result-ledger-key.js';

let root: string;
// Injected transcript resolution instead of a module vi.mock, so this file stays
// Bun-batchable (the partition gate defers vi.mock files and the allowlist is at
// its ratchet). '' means "no native transcript" (equivalent to the old mock null).
let transcriptPath = '';
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'schedule-local-history-')); transcriptPath = ''; });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });
const session = (): SessionHistorySessionRecord => ({ sessionId: 'local-schedule', chatId: 'schedule-private:abcdef12:run',
  larkAppId: 'cli_test', cliId: 'claude-code', cliSessionId: 'native-local', scope: 'chat' });

function readOptions(): LocalHistoryReadOptions {
  return { transcriptResolution: transcriptPath ? { path: transcriptPath, kind: 'claude' } : null };
}
function readHistory(record: SessionHistorySessionRecord = session(), params: URLSearchParams = new URLSearchParams()) {
  return readLocalSessionHistory(record, params, root, readOptions());
}

function fixture(turns = 1) {
  transcriptPath = join(root, 'transcript.jsonl');
  const rows = Array.from({ length: turns }, (_, i) => [
    { type: 'user', timestamp: `2026-12-21T01:00:0${i * 2}.000Z`, message: { role: 'user', content: `Sync repositories ${i}` } },
    { type: 'assistant', timestamp: `2026-12-21T01:00:0${i * 2 + 1}.000Z`, message: { id: `message-${i}`, role: 'assistant', content: [{ type: 'text', text: `Completed ${i} token=private-secret` }] } },
  ]).flat();
  writeFileSync(transcriptPath, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
}

describe('private scheduled execution history', () => {
  it('renders the execution input and final output through the real safe transcript reader', () => {
    fixture();
    const page = readHistory() as any;
    expect(page).toMatchObject({ ok: true, source: 'local', hasMore: false });
    expect(page.messages.map((m: any) => m.content).join('\n')).toContain('Sync repositories 0');
    expect(page.messages.map((m: any) => m.content).join('\n')).toContain('Completed 0');
    expect(JSON.stringify(page)).not.toContain('private-secret');
    expect(page.messages.every((m: any) => m.messageId.startsWith('local:') && m.reactions.length === 0)).toBe(true);
  });

  it('paginates local messages without duplicates and binds cursors to the execution session', () => {
    fixture(3);
    const first = readHistory(session(), new URLSearchParams({ limit: '2' })) as any;
    const second = readHistory(session(), new URLSearchParams({ limit: '2', pageToken: first.pageToken })) as any;
    expect(first.hasMore).toBe(true);
    expect(new Set([...first.messages, ...second.messages].map((m: any) => m.messageId)).size).toBe(4);
    expect(() => readHistory({ ...session(), sessionId: 'other-session' }, new URLSearchParams({ pageToken: first.pageToken }))).toThrow('invalid_page_token');
    expect(() => readHistory(session(), new URLSearchParams({ pageToken: 'invalid' }))).toThrow('invalid_page_token');
  });

  it('uses recorded local turns if the native transcript is missing, including another CLI', () => {
    stageSessionTurnInbound(root, session().sessionId, 'schedule:abcdef12:run', {
      messageId: 'input-local', text: 'Sync local inputs', via: 'trigger', placement: { kind: 'chat' },
    });
    recordSessionTurnInput({ dataDir: root, sessionId: session().sessionId, turnId: 'schedule:abcdef12:run', input: 'Sync local inputs', cliId: 'pi' });
    const page = readHistory({ ...session(), cliId: 'pi' }) as any;
    expect(page.messages.map((m: any) => m.content)).toEqual(['Sync local inputs']);
    expect(page.source).toBe('local');
  });

  it('returns an explicit local miss rather than querying a recipient chat', () => {
    expect(readHistory()).toMatchObject({
      ok: true, source: 'local', messages: [], hint: 'local_history_unavailable', hasMore: false,
    });
  });

  it('uses recorded inputs when a present native transcript has no displayable records', () => {
    transcriptPath = join(root, 'empty-transcript.jsonl');
    writeFileSync(transcriptPath, '');
    stageSessionTurnInbound(root, session().sessionId, 'schedule:abcdef12:empty', {
      messageId: 'input-empty', text: 'Recorded task input', via: 'trigger', placement: { kind: 'chat' },
    });
    recordSessionTurnInput({ dataDir: root, sessionId: session().sessionId, turnId: 'schedule:abcdef12:empty',
      input: 'Recorded task input', cliId: 'claude-code' });
    const page = readHistory() as any;
    expect(page.messages.map((message: any) => message.content)).toEqual(['Recorded task input']);
    expect(page.hint).toBeUndefined();
  });

  it('includes the newest audit turns after the first hundred and pages back to older inputs', () => {
    for (let index = 0; index < 101; index++) {
      const turnId = `schedule:abcdef12:run-${index}`;
      stageSessionTurnInbound(root, session().sessionId, turnId, { messageId: `input-${index}`, text: `Input ${index}`,
        via: 'trigger', placement: { kind: 'chat' } });
      recordSessionTurnInput({ dataDir: root, sessionId: session().sessionId, turnId, input: `Input ${index}`, cliId: 'pi' });
    }
    const first = readHistory({ ...session(), cliId: 'pi' }, new URLSearchParams({ limit: '2' })) as any;
    expect(first.messages.map((message: any) => message.content)).toEqual(['Input 99', 'Input 100']);
    expect(first.hasMore).toBe(true);
    const earlier = readHistory({ ...session(), cliId: 'pi' }, new URLSearchParams({ limit: '200', pageToken: first.pageToken })) as any;
    expect(earlier.messages).toHaveLength(99);
    expect(earlier.hasMore).toBe(false);
  });

  it('rejects a cursor when previously loaded local records change but accepts an appended turn', () => {
    fixture(3);
    const first = readHistory(session(), new URLSearchParams({ limit: '2' })) as any;
    fixture(4);
    expect(() => readHistory(session(), new URLSearchParams({ limit: '2', pageToken: first.pageToken }))).not.toThrow();
    writeFileSync(transcriptPath, readFileSync(transcriptPath, 'utf8').replace('Sync repositories 0', 'Changed task context'));
    expect(() => readHistory(session(), new URLSearchParams({ pageToken: first.pageToken }))).toThrow('invalid_page_token');
    writeFileSync(transcriptPath, JSON.stringify({ type: 'user', timestamp: '2026-12-21T01:00:00Z',
      message: { role: 'user', content: 'Changed task context' } }) + '\n');
    expect(() => readHistory(session(), new URLSearchParams({ pageToken: first.pageToken }))).toThrow('invalid_page_token');
  });

  it('does not label a result delivered while another final publication remains unconfirmed', async () => {
    const record = session();
    const turnId = 'schedule:abcdef12:00000000-0000-4000-8000-000000000001';
    record.scheduledRun = { taskId: 'abcdef12', runId: 'run', turnId, resultDelivery: { users: ['ou_target'], chats: [] } };
    const ledger = new TurnSendLedger(root);
    const key = (content: string) => ({ sessionId: record.sessionId, larkAppId: record.larkAppId!,
      turnId: scheduleResultTargetTurnId(turnId, { kind: 'user', id: 'ou_target' }, content) });
    try {
      await ledger.execute(key('first'), 'final', 'first', async () => 'om_first');
      expect(JSON.stringify(readHistory(record))).toContain('已确认');
      const pending = key('second');
      writeFileSync(ledger.recordPath(pending), JSON.stringify({ ...pending, version: 1,
        publication: { fingerprint: 'a'.repeat(64), providerUuid: 'pending', startedAtMs: Date.now() } }));
      expect(JSON.stringify(readHistory(record))).toContain('未确认');
      expect(JSON.stringify(readHistory(record))).not.toContain('已确认');
    } finally { ledger.close(); }
  });

  it('shares latest-publication settlement after a definite rejection and a later success', async () => {
    const record = session();
    const turnId = 'schedule:abcdef12:00000000-0000-4000-8000-000000000001';
    record.scheduledRun = { taskId: 'abcdef12', runId: 'run', turnId, resultDelivery: { users: ['ou_target'], chats: [] } };
    const ledger = new TurnSendLedger(root);
    const key = (content: string) => ({ sessionId: record.sessionId, larkAppId: record.larkAppId!,
      turnId: scheduleResultTargetTurnId(turnId, { kind: 'user', id: 'ou_target' }, content) });
    const eventAtMs = Date.now();
    try {
      await ledger.execute(key('first'), 'final', 'first', async () => 'om_first', { scheduleResultEventAtMs: eventAtMs });
      await expect(ledger.execute(key('second'), 'final', 'second', async () => {
        throw new Error('definite rejection');
      }, { fenced: true, noSideEffect: () => true, scheduleResultEventAtMs: eventAtMs + 1 })).rejects.toThrow('definite rejection');
      expect(JSON.stringify(readHistory(record))).toContain('未确认');
      expect(JSON.stringify(readHistory(record))).not.toContain('已确认');

      await ledger.execute(key('third'), 'final', 'third', async () => 'om_third', { scheduleResultEventAtMs: eventAtMs + 2 });
      expect(JSON.stringify(readHistory(record))).toContain('已确认');
    } finally { ledger.close(); }
  });

  it('keeps local transcripts behind host authority while ordinary Feishu history retains its existing access', () => {
    expect(localSessionHistoryAllowed(session().chatId, false)).toBe(false);
    expect(localSessionHistoryAllowed(session().chatId, true)).toBe(true);
    expect(localSessionHistoryAllowed('oc_real', false)).toBe(true);
  });

  it('rechecks the upstream source for a stale aggregate row and passes non-local/error bodies through', () => {
    expect(localHistoryResponsePermitted(JSON.stringify({ source: 'local', messages: [] }), false)).toBe(false);
    expect(localHistoryResponsePermitted(JSON.stringify({ source: 'local' }), true)).toBe(true);
    expect(localHistoryResponsePermitted(JSON.stringify({ ok: true, messages: [] }), false)).toBe(true);
    expect(localHistoryResponsePermitted('not-json', false)).toBe(true);
    expect(localHistoryResponsePermitted(JSON.stringify({ source: 'feishu' }), false)).toBe(true);
  });

  it('returns local history through the real handler without resolving Feishu transport or app identity', async () => {
    fixture();
    let status = 0; let body = '';
    const response = { writeHead: (code: number) => { status = code; }, end: (value: string) => { body = value; } } as unknown as ServerResponse;
    const resolveAppId = vi.fn(() => { throw new Error('unexpected app lookup'); });
    const isTransportEnabled = vi.fn(() => { throw new Error('unexpected Feishu transport'); });
    await handleSessionHistoryGet({ url: '/history?cache=only', headers: {} } as IncomingMessage, response, session().sessionId, {
      findSessionRecord: () => session(), resolveAppId, isTransportEnabled,
      readLocalHistory: (record, params) => readLocalSessionHistory(record, params, root, readOptions()),
      readBotInfosRaw: () => [], getSelfIdentity: () => undefined, errorText: String,
    } satisfies SessionHistoryRouteDeps);
    expect(status).toBe(200);
    expect(JSON.parse(body).messages.length).toBeGreaterThan(0);
    expect(resolveAppId).not.toHaveBeenCalled(); expect(isTransportEnabled).not.toHaveBeenCalled();
  });
});
