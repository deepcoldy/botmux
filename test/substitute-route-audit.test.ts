import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDatabaseSyncOrThrow } from '../src/services/sqlite-compat.js';
import {
  admitSubstituteRoute, getSubstituteRoute, listSubstituteRoutes,
  recordSubstituteRoute, recordSubstituteRouteReply,
} from '../src/services/substitute-route-audit.js';

describe('substitute route audit', () => {
  const bot = 'cli_shadow';
  const chatId = 'oc_group';
  let dataDir: string;
  beforeEach(() => { dataDir = mkdtempSync(join(tmpdir(), 'substitute-route-audit-')); });
  afterEach(() => rmSync(dataDir, { recursive: true, force: true }));

  it('records one decision per message and pages through each bot independently', () => {
    expect(listSubstituteRoutes(dataDir, bot).rows).toEqual([]);
    recordSubstituteRoute(dataDir, bot, { chatId, messageId: 'om_a', reason: 'classifier_ignore', ignored: true });
    recordSubstituteRoute(dataDir, bot, { chatId: 'oc_other', messageId: 'om_a', reason: 'classifier_uncertain', ignored: false });
    recordSubstituteRoute(dataDir, bot, { chatId, messageId: 'om_b', reason: 'quoted_message', ignored: false });
    recordSubstituteRoute(dataDir, 'cli_other', { chatId, messageId: 'om_c', reason: 'classifier_ignore', ignored: true });
    const first = listSubstituteRoutes(dataDir, bot, { limit: 1 });
    expect(first.counts).toEqual({ total: 2, ignored: 1, passed: 1, opened: 0, answered: 0 });
    expect(first.rows.map(row => row.messageId)).toEqual(['om_b']);
    expect(first.nextCursor).toBeGreaterThan(0);
    const next = listSubstituteRoutes(dataDir, bot, { cursor: first.nextCursor });
    expect(next.rows).toMatchObject([{ messageId: 'om_a', reason: 'classifier_ignore', status: 'ignored' }]);
    expect(getSubstituteRoute(dataDir, bot, 'om_c')).toBeUndefined();
  });

  it('links an exact admitted turn to its delivered final reply', () => {
    recordSubstituteRoute(dataDir, bot, { chatId, messageId: 'om_question', reason: 'classifier_handle', ignored: false });
    admitSubstituteRoute(dataDir, bot, 'oc_other', 'om_question', 'session-a', 'turn-a');
    expect(getSubstituteRoute(dataDir, bot, 'om_question')).toMatchObject({ status: 'passed' });
    admitSubstituteRoute(dataDir, bot, chatId, 'om_question', 'session-a', 'turn-a');
    expect(getSubstituteRoute(dataDir, bot, 'om_question')).toMatchObject({ status: 'opened', sessionId: 'session-a' });
    admitSubstituteRoute(dataDir, bot, chatId, 'om_question', 'session-b', 'turn-b');
    recordSubstituteRouteReply(dataDir, bot, 'oc_other', 'session-a', 'turn-a', 'om_unrelated');
    recordSubstituteRouteReply(dataDir, bot, chatId, 'session-a', 'turn-b', 'om_unrelated');
    recordSubstituteRouteReply(dataDir, bot, chatId, 'session-b', 'turn-b', 'om_unrelated');
    // Wrong SESSION but the SAME turn must not bind the answer: this isolates
    // the session_id guard in the reply UPDATE (the session-b/turn-b probe above
    // differs on both keys and would stay green even if the session guard were
    // dropped).
    recordSubstituteRouteReply(dataDir, bot, chatId, 'session-b', 'turn-a', 'om_wrong_session');
    expect(getSubstituteRoute(dataDir, bot, 'om_question')).toMatchObject({
      status: 'opened', sessionId: 'session-a', replyMessageId: null,
    });
    recordSubstituteRouteReply(dataDir, bot, chatId, 'session-a', 'turn-a', '');
    expect(listSubstituteRoutes(dataDir, bot, { status: 'answered' }).rows).toEqual([]);
    recordSubstituteRouteReply(dataDir, bot, chatId, 'session-a', 'turn-a', 'om_response');
    recordSubstituteRouteReply(dataDir, bot, chatId, 'session-a', 'turn-a', 'om_retry');
    expect(listSubstituteRoutes(dataDir, bot, { status: 'answered' }).rows).toMatchObject([
      { messageId: 'om_question', status: 'answered', replyMessageId: 'om_response' },
    ]);
    expect(listSubstituteRoutes(dataDir, bot, { status: 'opened' }).rows).toEqual([]);
  });

  it('keeps historical records in the existing per-bot SQLite store', () => {
    const directory = join(dataDir, 'substitute-routes');
    mkdirSync(directory);
    const db = openDatabaseSyncOrThrow(join(directory, `${bot}.db`));
    try {
      db.exec(`CREATE TABLE routes (
        message_id TEXT PRIMARY KEY, chat_id TEXT NOT NULL, reason TEXT NOT NULL, routed_at INTEGER NOT NULL,
        status TEXT NOT NULL, session_id TEXT, turn_id TEXT, reply_message_id TEXT
      );`);
      db.prepare('INSERT INTO routes(message_id,chat_id,reason,routed_at,status) VALUES (?,?,?,?,?)')
        .run('om_historical', chatId, 'seed_handle', 123, 'passed');
    } finally { db.close(); }

    recordSubstituteRoute(dataDir, bot, { chatId, messageId: 'om_current', reason: 'direct_mention', ignored: false });
    expect(listSubstituteRoutes(dataDir, bot).rows).toMatchObject([
      { messageId: 'om_current', reason: 'direct_mention', status: 'passed' },
      { messageId: 'om_historical', reason: 'seed_handle', routedAt: 123, status: 'passed' },
    ]);
  });

  it('repairs an earlier ignored decision on replay and never downgrades a delivered reply', () => {
    const messageId = 'om_replayed';
    recordSubstituteRoute(dataDir, bot, { chatId, messageId, reason: 'classifier_ignore', ignored: true });
    const originalTimestamp = getSubstituteRoute(dataDir, bot, messageId)?.routedAt;
    recordSubstituteRoute(dataDir, bot, { chatId, messageId, reason: 'classifier_handle', ignored: false });
    expect(getSubstituteRoute(dataDir, bot, messageId)).toMatchObject({
      reason: 'classifier_handle', status: 'passed', routedAt: originalTimestamp,
    });
    admitSubstituteRoute(dataDir, bot, chatId, messageId, 'session-a', 'turn-a');
    recordSubstituteRoute(dataDir, bot, { chatId, messageId, reason: 'classifier_ignore', ignored: true });
    expect(getSubstituteRoute(dataDir, bot, messageId)).toMatchObject({ reason: 'classifier_handle', status: 'opened' });
    recordSubstituteRouteReply(dataDir, bot, chatId, 'session-a', 'turn-a', 'om_final');
    recordSubstituteRoute(dataDir, bot, { chatId, messageId, reason: 'classifier_ignore', ignored: true });
    expect(getSubstituteRoute(dataDir, bot, messageId)).toMatchObject({
      reason: 'classifier_handle', status: 'answered', replyMessageId: 'om_final',
    });
  });

  it('reconciles an edited direct mention only when the original route was observed', () => {
    const messageId = 'om_edited';
    const edit = { chatId, messageId, reason: 'direct_mention', ignored: false, existingOnly: true } as const;
    recordSubstituteRoute(dataDir, bot, edit);
    expect(getSubstituteRoute(dataDir, bot, messageId)).toBeUndefined();
    recordSubstituteRoute(dataDir, bot, { chatId, messageId, reason: 'classifier_ignore', ignored: true });
    recordSubstituteRoute(dataDir, bot, edit);
    admitSubstituteRoute(dataDir, bot, chatId, messageId, 'session-a', 'turn-a');
    expect(getSubstituteRoute(dataDir, bot, messageId)).toMatchObject({ status: 'opened', reason: 'direct_mention' });
  });

  it.each(['admission', 'reply'])('retries a locked %s write in submission order', async stage => {
    vi.useFakeTimers();
    try {
      const messageId = 'om_question';
      recordSubstituteRoute(dataDir, bot, { chatId, messageId, reason: 'classifier_handle', ignored: false });
      if (stage === 'reply') admitSubstituteRoute(dataDir, bot, chatId, messageId, 'session-a', 'turn-a');

      const lock = openDatabaseSyncOrThrow(join(dataDir, 'substitute-routes', `${bot}.db`));
      try {
        lock.exec('BEGIN EXCLUSIVE');
        if (stage === 'admission') admitSubstituteRoute(dataDir, bot, chatId, messageId, 'session-a', 'turn-a');
        recordSubstituteRouteReply(dataDir, bot, chatId, 'session-a', 'turn-a', 'om_final');
        lock.exec('ROLLBACK');
      } finally { lock.close(); }
      expect(getSubstituteRoute(dataDir, bot, messageId)?.status).toBe(stage === 'reply' ? 'opened' : 'passed');

      await vi.runAllTimersAsync();
      expect(getSubstituteRoute(dataDir, bot, messageId)).toMatchObject({ status: 'answered', replyMessageId: 'om_final' });
    } finally { vi.useRealTimers(); }
  });

  it('reads an empty store while initialization is incomplete and recovers on the next decision', () => {
    const directory = join(dataDir, 'substitute-routes');
    mkdirSync(directory);
    writeFileSync(join(directory, `${bot}.db`), '');
    expect(listSubstituteRoutes(dataDir, bot).rows).toEqual([]);
    expect(getSubstituteRoute(dataDir, bot, 'om_current')).toBeUndefined();

    recordSubstituteRoute(dataDir, bot, { chatId, messageId: 'om_current', reason: 'quoted_message', ignored: false });
    expect(getSubstituteRoute(dataDir, bot, 'om_current')).toMatchObject({ reason: 'quoted_message', status: 'passed' });
  });
});
