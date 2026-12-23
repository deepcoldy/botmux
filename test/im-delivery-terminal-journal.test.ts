import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { OutputDeliveryJournal } from '../src/services/output-delivery-journal.js';

describe('pending IM delivery terminals', () => {
  it('replays a write-time decision after a restart between feedback and dashboard settlement', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bmx-terminal-decision-'));
    const turn = { sessionId: 'session', turnId: 'om_turn', chatId: 'oc_chat', senderOpenId: 'ou_owner' };
    let journal = new OutputDeliveryJournal(dir, 'cli_testapp');
    try {
      journal.rememberImDeliveryTerminal(turn);
      expect(journal.decideImDeliveryTerminal(turn, () => undefined)).toBeUndefined();
      expect(journal.decideImDeliveryTerminal(turn, () => 'completed')).toBe('completed');
      journal.close();
      journal = new OutputDeliveryJournal(dir, 'cli_testapp');
      const [pending] = journal.pendingImDeliveryTerminals();
      expect(pending.decidedStatus).toBe('completed');
      expect(journal.decideImDeliveryTerminal(pending, () => { throw new Error('already decided'); })).toBe('completed');
      expect(journal.finishImDeliveryTerminal(pending, 'completed')).toBe(true);
      expect(journal.finishImDeliveryTerminal(pending, 'completed')).toBe(false);
    } finally { journal.close(); rmSync(dir, { recursive: true, force: true }); }
  });

  it('reopens the original frozen audience and timing, and settles each attempt only once', () => {
    const dir = mkdtempSync(join(tmpdir(), 'bmx-deferred-terminal-'));
    const app = 'cli_testapp';
    const first = { sessionId: 'session', turnId: 'om_turn', chatId: 'oc_chat', senderOpenId: 'ou_owner',
      completedAtMs: 1000, durationMs: 550 };
    const second = { ...first, dispatchAttempt: 2 };
    let journal = new OutputDeliveryJournal(dir, app);
    try {
      journal.rememberImDeliveryTerminal(first);
      journal.rememberImDeliveryTerminal(second);
      journal.rememberImDeliveryTerminal({ ...first, senderOpenId: 'ou_later' });
      journal.close();
      journal = new OutputDeliveryJournal(dir, app);
      expect(journal.pendingImDeliveryTerminals('session', 'om_turn')).toEqual([first, second]);
      expect(journal.ownsImDeliveryTerminal('session', 'om_turn', 3)).toBe(false);
      expect(journal.finishImDeliveryTerminal(second, 'failed')).toBe(true);
      expect(journal.finishImDeliveryTerminal(second, 'completed')).toBe(false);
      expect(journal.finishImDeliveryTerminal(first, 'completed')).toBe(true);
      journal.close();
      journal = new OutputDeliveryJournal(dir, app);
      journal.rememberImDeliveryTerminal(first);
      expect(journal.pendingImDeliveryTerminals()).toEqual([]);
      expect(journal.ownsImDeliveryTerminal('session', 'om_turn')).toBe(true);
    } finally { journal.close(); rmSync(dir, { recursive: true, force: true }); }
  });
});
