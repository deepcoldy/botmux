import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { openDatabaseSyncOrThrow, type DatabaseSyncLike } from '../../services/sqlite-compat.js';
import { questionAnchor, type SenderEvidence } from './identity.js';
import type { AuditEntry, Draft, TaskOrigin } from './policy.js';

// Only grant skew tolerance when the original provider timestamp is
// available too. Legacy rows keep the strict host binding time.
const PROVIDER_SKEW_MS = 5_000;

/** The agy print budget is 360 s. Reuse its longer deadline for initial
 * prefixed requests with reminders. Approval deadlines remain independent. */
export function guestTurnTimeoutMs(cliId: string, approved: boolean, reminderEnabled = false): number {
  return cliId === 'antigravity' || (reminderEnabled && !approved) ? 420_000 : approved ? 180_000 : 300_000;
}

export type State = 'draft' | 'answered' | 'pending' | 'executing' | 'completed' | 'rejected'
  | 'cancelled' | 'expired' | 'uncertain' | 'delivery_uncertain';
export interface Approval {
  id: string; nonce: string; state: State; expires: number;
  origin: TaskOrigin; drafts: Draft[]; conclusion: string;
  question?: string;
  notified?: boolean; dm?: string; card?: string; deadline?: number; parent?: string;
}
export interface DecisionInput extends SenderEvidence {
  appId: string; chatId: string; rootId?: string; card?: string; nonce?: string;
  messageId?: string; createdAt?: number;
  decision: 'approve' | 'reject' | 'cancel';
}
export interface PublicMessage {
  id: string; rootId: string; chatId: string; text: string; visibility: 'public' | 'private';
}

/** Scoped to one app daemon. Open only on tiered traffic. SQLite serializes
 * competing daemons, including simultaneous DM clicks and original-topic replies. */
export class GuestLedger {
  private db: DatabaseSyncLike;
  constructor(directory: string, private readonly now = Date.now) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    this.db = openDatabaseSyncOrThrow(join(directory, 'guest-tasks.sqlite'));
    this.db.exec(`
      PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS approvals (
        id TEXT PRIMARY KEY, dedup TEXT UNIQUE NOT NULL, scope TEXT NOT NULL, state TEXT NOT NULL,
        expires INTEGER NOT NULL, deadline INTEGER, payload TEXT NOT NULL,
        bound_at INTEGER, decision_key TEXT UNIQUE, notified INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS approvals_scope ON approvals(scope,state);
      CREATE INDEX IF NOT EXISTS approvals_activity ON approvals(state,expires);
      CREATE TABLE IF NOT EXISTS guest_audit (at INTEGER, task TEXT, tool TEXT, decision TEXT, reason TEXT);
      CREATE TABLE IF NOT EXISTS seen_public (topic TEXT, lane TEXT, message TEXT,
        PRIMARY KEY(topic,lane,message));
    `);
  }
  close() { this.db.close(); }

  audit(turnId: string, entry: AuditEntry) {
    this.db.prepare('INSERT INTO guest_audit VALUES(?,?,?,?,?)')
      .run(this.now(), turnId, entry.tool, entry.decision, entry.reason);
  }

  auditLog() {
    return this.db.prepare('SELECT at, task, tool, decision, reason FROM guest_audit ORDER BY rowid').all();
  }

  private scope(origin: TaskOrigin) {
    return JSON.stringify([origin.appId, questionAnchor(origin), origin.senderId, origin.revision]);
  }

  priorApproval(origin: TaskOrigin) {
    return !!this.db.prepare("SELECT 1 FROM approvals WHERE scope=? AND state='completed' AND deadline IS NOT NULL LIMIT 1")
      .get(this.scope(origin));
  }

  /** Only commit coverage after confirmed model input. Failed turns re-fetch
   * their context. A replay cannot move a monotonic set backwards. */
  context(origin: TaskOrigin, lane: 'owner' | 'guest', messages: readonly PublicMessage[], quote?: string) {
    const topic = JSON.stringify([origin.appId, questionAnchor(origin)]);
    const seen = this.db.prepare('SELECT 1 FROM seen_public WHERE topic=? AND lane=? AND message=?');
    const allowed = new Map<string, PublicMessage>();
    for (const m of messages) {
      if (m.visibility !== 'public' || m.chatId !== origin.chatId || m.id === origin.messageId) continue;
      if (m.rootId !== origin.rootId && m.id !== origin.rootId && !(origin.chatType === 'group' && m.id === quote)) continue;
      allowed.set(m.id, m);
    }
    const history = [...allowed.values()];
    const delta = history.filter(m => !seen.get(topic, lane, m.id));
    return {
      history, delta,
      confirm: () => {
        const insert = this.db.prepare('INSERT OR IGNORE INTO seen_public VALUES (?,?,?)');
        for (const m of delta) insert.run(topic, lane, m.id);
        insert.run(topic, lane, origin.messageId);
      },
    };
  }

  private transaction<T>(operation: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = operation();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /** A reminder must never perform read()'s approval expiry transitions. */
  hasStaged(origin: TaskOrigin): boolean {
    const key = JSON.stringify([origin.appId, origin.chatId, origin.messageId, '']);
    return !!this.db.prepare('SELECT 1 FROM approvals WHERE dedup=?').get(key);
  }

  previous(origin: TaskOrigin, parent = ''): Approval | undefined {
    const key = JSON.stringify([origin.appId, origin.chatId, origin.messageId, parent]);
    const row = this.db.prepare('SELECT id FROM approvals WHERE dedup=?').get(key) as { id: string } | undefined;
    return row && this.read(row.id);
  }

  /** The payload is sealed before either send. Deterministic client request IDs
   * let the same delivery resume after a crash without minting a second task. */
  stage(origin: TaskOrigin, drafts: Draft[], conclusion: string, parent?: string, ttl = 900_000, question?: string): Approval {
    const id = randomUUID();
    const dedup = JSON.stringify([origin.appId, origin.chatId, origin.messageId, parent ?? '']);
    this.db.prepare('INSERT OR IGNORE INTO approvals(id,dedup,scope,state,expires,payload) VALUES(?,?,?,?,?,?)')
      .run(id, dedup, this.scope(origin), 'draft', this.now() + ttl, JSON.stringify({ origin, drafts, conclusion, nonce: randomUUID(), parent, question }));
    const row = this.db.prepare('SELECT id FROM approvals WHERE dedup=?').get(dedup) as { id: string };
    return this.read(row.id)!;
  }

  read(id: string): Approval | undefined {
    const now = this.now();
    this.db.prepare("UPDATE approvals SET state='expired' WHERE id=? AND state IN ('draft','answered','pending','delivery_uncertain') AND expires<=?").run(id, now);
    this.db.prepare("UPDATE approvals SET state='uncertain' WHERE id=? AND state='executing' AND deadline<=?").run(id, now);
    const row = this.db.prepare('SELECT * FROM approvals WHERE id=?').get(id) as (Approval & { payload: string }) | undefined;
    return row && { ...JSON.parse(row.payload), id, expires: row.expires, deadline: row.deadline, state: row.state, notified: Boolean(row.notified) };
  }

  /** Called once on daemon start for this app, after ownership is acquired. */
  recover(startup = true): Approval[] {
    if (startup) this.db.exec("UPDATE approvals SET state='uncertain' WHERE state='executing'");
    this.db.prepare("UPDATE approvals SET state='uncertain' WHERE state='executing' AND deadline<=?").run(this.now());
    this.db.prepare("UPDATE approvals SET state='expired' WHERE state IN ('draft','answered','pending','delivery_uncertain') AND expires<=?").run(this.now());
    return (this.db.prepare("SELECT id FROM approvals WHERE state IN ('draft','answered','delivery_uncertain') OR (state='uncertain' AND notified=0)").all() as { id: string }[])
      .map(({ id }) => this.read(id)!).filter(row => row.state !== 'expired');
  }

  notified(id: string) {
    this.db.prepare("UPDATE approvals SET notified=1 WHERE id=? AND state='uncertain'").run(id);
  }

  deliveryUncertain(id: string) {
    this.db.prepare("UPDATE approvals SET state='delivery_uncertain' WHERE id=? AND state='draft'").run(id);
  }

  answered(id: string, hasCard: boolean) {
    // A concurrent observer may have marked the draft delivery_uncertain while
    // the winning provider call was still in flight. A real returned receipt is
    // stronger evidence and must be able to finish the approval exactly once.
    return !!this.db.prepare("UPDATE approvals SET state=? WHERE id=? AND state IN ('draft','delivery_uncertain') AND expires>?")
      .run(hasCard ? 'answered' : 'completed', id, this.now()).changes;
  }

  bind(id: string, card: string, dm: string) {
    const row = this.read(id);
    if (!card || !dm || !row || !row.drafts.length || row.state !== 'answered') return false;
    return !!this.db.prepare("UPDATE approvals SET state='pending',payload=?,bound_at=? WHERE id=? AND state='answered' AND expires>?")
      .run(JSON.stringify({ ...row, card, dm }), this.now(), id, this.now()).changes;
  }

  decide(id: string | undefined, input: DecisionInput, check: (origin: TaskOrigin) => boolean, timeout?: number): Approval | undefined {
    return this.transaction(() => {
      if (!id) {
        // A bare /ok must name exactly one live task, and cannot be an old
        // message delivered again after a different card was issued.
        if (!input.messageId || !input.createdAt || !input.rootId || input.card) return;
        const candidates = (this.db.prepare("SELECT id FROM approvals WHERE state='pending' AND expires>?").all(this.now()) as { id: string }[])
          .filter(item => {
            const row = this.read(item.id);
            return row?.origin.chatId === input.chatId && row.origin.rootId === input.rootId && row.origin.appId === input.appId
              && (input.decision !== 'cancel' || input.openId === row.origin.ownerId || input.openId === row.origin.senderId);
          });
        if (candidates.length !== 1) return;
        id = candidates[0].id;
      }
      return this.claim(id, input, check, timeout);
    });
  }

  private claim(id: string, input: DecisionInput, check: (origin: TaskOrigin) => boolean, timeout?: number): Approval | undefined {
    const row = this.read(id);
    if (row?.state !== 'pending' || !row.card || !row.dm) return;
    const { origin } = row;
    const viaCard = input.card !== undefined || input.nonce !== undefined;
    if (!viaCard && origin.chatType === 'p2p') return;
    const requesterCancel = !viaCard && input.decision === 'cancel' && input.openId === origin.senderId;
    if (input.appId !== origin.appId || input.senderType !== 'user' || !input.openId
        || (input.openId !== origin.ownerId && !requesterCancel)
        || input.forwarded || input.discuss || input.tenantMismatch || !check(origin)) return;
    if (viaCard) {
      if (input.chatId !== row.dm || input.card !== row.card || input.nonce !== row.nonce) return;
    } else if (input.chatId !== origin.chatId || !input.rootId || input.rootId !== origin.rootId) return;
    const state = input.decision === 'approve' ? 'executing' : input.decision === 'reject' ? 'rejected' : 'cancelled';
    const now = this.now();
    const createdAt = input.createdAt ?? now;
    if (origin.triggeredAt && input.createdAt !== undefined && createdAt < origin.triggeredAt) return;
    const skew = origin.triggeredAt && input.createdAt !== undefined ? PROVIDER_SKEW_MS : 0;
    // Bare /ok resolves its task only inside this transaction. Use the
    // sealed origin, never an identifier supplied by the approver.
    const deadline = now + (timeout ?? guestTurnTimeoutMs(origin.cliId, true));
    const decisionKey = input.messageId ? JSON.stringify([input.appId, input.messageId]) : null;
    const won = this.db.prepare(`UPDATE OR IGNORE approvals SET state=?,deadline=?,decision_key=?
      WHERE id=? AND state='pending' AND expires>? AND bound_at<=?`)
      .run(state, deadline, decisionKey, id, now, createdAt + skew);
    return won.changes ? { ...row, state, deadline } : undefined;
  }

  /** Commit the terminal state and receipt outbox together. A crash can
   * replay delivery with its stable key but never replay a business effect. */
  settle(row: Approval, drafts: Draft[], reply: string): Approval | undefined {
    return this.transaction(() => {
      if (!this.finish(row.id, true) || this.read(row.id)?.state !== 'completed') return;
      return this.stage(row.origin, drafts, reply, row.id, undefined, row.question);
    });
  }

  finish(id: string, certain: boolean): boolean {
    const now = this.now();
    return !!this.db.prepare(`UPDATE approvals SET state=CASE WHEN deadline<=? THEN 'uncertain' ELSE ? END
      WHERE id=? AND state='executing'`).run(now, certain ? 'completed' : 'uncertain', id).changes;
  }
}
