import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handleSessionHistoryGet, type SessionHistoryRouteDeps, type SessionHistorySessionRecord } from '../src/dashboard/session-history-structured.js';
import { localSessionHistoryAllowed, localHistoryResponsePermitted, readLocalSessionHistory } from '../src/dashboard/session-history-local.js';
import { recordSessionTurnInput, stageSessionTurnInbound } from '../src/services/session-turns.js';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { TurnSendLedger } from '../src/services/turn-send-ledger.js';
import { scheduleResultTargetTurnId } from '../src/core/schedule-result-ledger-key.js';

const resolution = vi.hoisted(() => ({ path: '' }));
vi.mock('../src/services/transcript-resolver.js', () => ({
  resolveSessionTranscriptPath: vi.fn(() => resolution.path ? { path: resolution.path, kind: 'claude' } : null),
}));

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'schedule-local-history-')); resolution.path = ''; });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });
const session = (): SessionHistorySessionRecord => ({ sessionId: 'local-schedule', chatId: 'schedule-private:abcdef12:run',
  larkAppId: 'cli_test', cliId: 'claude-code', cliSessionId: 'native-local', scope: 'chat' });

function fixture(turns = 1) {
  resolution.path = join(root, 'transcript.jsonl');
  const rows = Array.from({ length: turns }, (_, i) => [
    { type: 'user', timestamp: `2026-12-21T01:00:0${i * 2}.000Z`, message: { role: 'user', content: `Sync repositories ${i}` } },
    { type: 'assistant', timestamp: `2026-12-21T01:00:0${i * 2 + 1}.000Z`, message: { id: `message-${i}`, role: 'assistant', content: [{ type: 'text', text: `Completed ${i} token=private-secret` }] } },
  ]).flat();
  writeFileSync(resolution.path, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
}

describe('private scheduled execution history', () => {
  it('renders the execution input and final output through the real safe transcript reader', () => {
    fixture();
    const page = readLocalSessionHistory(session(), new URLSearchParams(), root) as any;
    expect(page).toMatchObject({ ok: true, source: 'local', hasMore: false });
    expect(page.messages.map((m: any) => m.content).join('\n')).toContain('Sync repositories 0');
    expect(page.messages.map((m: any) => m.content).join('\n')).toContain('Completed 0');
    expect(JSON.stringify(page)).not.toContain('private-secret');
    expect(page.messages.every((m: any) => m.messageId.startsWith('local:') && m.reactions.length === 0)).toBe(true);
  });

  it('paginates local messages without duplicates and binds cursors to the execution session', () => {
    fixture(3);
    const first = readLocalSessionHistory(session(), new URLSearchParams({ limit: '2' }), root) as any;
    const second = readLocalSessionHistory(session(), new URLSearchParams({ limit: '2', pageToken: first.pageToken }), root) as any;
    expect(first.hasMore).toBe(true);
    expect(new Set([...first.messages, ...second.messages].map((m: any) => m.messageId)).size).toBe(4);
    expect(() => readLocalSessionHistory({ ...session(), sessionId: 'other-session' }, new URLSearchParams({ pageToken: first.pageToken }), root)).toThrow('invalid_page_token');
    expect(() => readLocalSessionHistory(session(), new URLSearchParams({ pageToken: 'invalid' }), root)).toThrow('invalid_page_token');
  });

  it('uses recorded local turns if the native transcript is missing, including another CLI', () => {
    stageSessionTurnInbound(root, session().sessionId, 'schedule:abcdef12:run', {
      messageId: 'input-local', text: 'Sync local inputs', via: 'trigger', placement: { kind: 'chat' },
    });
    recordSessionTurnInput({ dataDir: root, sessionId: session().sessionId, turnId: 'schedule:abcdef12:run', input: 'Sync local inputs', cliId: 'pi' });
    const page = readLocalSessionHistory({ ...session(), cliId: 'pi' }, new URLSearchParams(), root) as any;
    expect(page.messages.map((m: any) => m.content)).toEqual(['Sync local inputs']);
    expect(page.source).toBe('local');
  });

  it('returns an explicit local miss rather than querying a recipient chat', () => {
    expect(readLocalSessionHistory(session(), new URLSearchParams(), root)).toMatchObject({
      ok: true, source: 'local', messages: [], hint: 'local_history_unavailable', hasMore: false,
    });
  });

  it('uses recorded inputs when a present native transcript has no displayable records', () => {
    resolution.path = join(root, 'empty-transcript.jsonl');
    writeFileSync(resolution.path, '');
    stageSessionTurnInbound(root, session().sessionId, 'schedule:abcdef12:empty', {
      messageId: 'input-empty', text: 'Recorded task input', via: 'trigger', placement: { kind: 'chat' },
    });
    recordSessionTurnInput({ dataDir: root, sessionId: session().sessionId, turnId: 'schedule:abcdef12:empty',
      input: 'Recorded task input', cliId: 'claude-code' });
    const page = readLocalSessionHistory(session(), new URLSearchParams(), root) as any;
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
    const first = readLocalSessionHistory({ ...session(), cliId: 'pi' }, new URLSearchParams({ limit: '2' }), root) as any;
    expect(first.messages.map((message: any) => message.content)).toEqual(['Input 99', 'Input 100']);
    expect(first.hasMore).toBe(true);
    const earlier = readLocalSessionHistory({ ...session(), cliId: 'pi' }, new URLSearchParams({ limit: '200', pageToken: first.pageToken }), root) as any;
    expect(earlier.messages).toHaveLength(99);
    expect(earlier.hasMore).toBe(false);
  });

  it('rejects a cursor when previously loaded local records change but accepts an appended turn', () => {
    fixture(3);
    const first = readLocalSessionHistory(session(), new URLSearchParams({ limit: '2' }), root) as any;
    fixture(4);
    expect(() => readLocalSessionHistory(session(), new URLSearchParams({ limit: '2', pageToken: first.pageToken }), root)).not.toThrow();
    writeFileSync(resolution.path, readFileSync(resolution.path, 'utf8').replace('Sync repositories 0', 'Changed task context'));
    expect(() => readLocalSessionHistory(session(), new URLSearchParams({ pageToken: first.pageToken }), root)).toThrow('invalid_page_token');
    writeFileSync(resolution.path, JSON.stringify({ type: 'user', timestamp: '2026-12-21T01:00:00Z',
      message: { role: 'user', content: 'Changed task context' } }) + '\n');
    expect(() => readLocalSessionHistory(session(), new URLSearchParams({ pageToken: first.pageToken }), root)).toThrow('invalid_page_token');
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
      expect(JSON.stringify(readLocalSessionHistory(record, new URLSearchParams(), root))).toContain('已确认');
      const pending = key('second');
      writeFileSync(ledger.recordPath(pending), JSON.stringify({ ...pending, version: 1,
        publication: { fingerprint: 'a'.repeat(64), providerUuid: 'pending', startedAtMs: Date.now() } }));
      expect(JSON.stringify(readLocalSessionHistory(record, new URLSearchParams(), root))).toContain('未确认');
      expect(JSON.stringify(readLocalSessionHistory(record, new URLSearchParams(), root))).not.toContain('已确认');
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
      readLocalHistory: (record, params) => readLocalSessionHistory(record, params, root),
      readBotInfosRaw: () => [], getSelfIdentity: () => undefined, errorText: String,
    } satisfies SessionHistoryRouteDeps);
    expect(status).toBe(200);
    expect(JSON.parse(body).messages.length).toBeGreaterThan(0);
    expect(resolveAppId).not.toHaveBeenCalled(); expect(isTransportEnabled).not.toHaveBeenCalled();
  });
});
