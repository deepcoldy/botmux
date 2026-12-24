import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { openDatabaseSyncOrThrow, type DatabaseSyncLike } from '../services/sqlite-compat.js';
import { classifyInternalTaskReplay, internalTaskEventKey, type InternalTaskEnvelope } from '../services/internal-task-protocol.js';

export type InternalInboxStatus = 'pending' | 'processing' | 'deferred' | 'retryable' | 'suspended' | 'quarantined' | 'processed';
/** Immutable original execution identity captured at first intake. A conflict
 * replay may rewrite task/parent/root fields; the conflict path must attribute
 * to this original identity. Survives inbox payload compaction and covers every
 * event kind (not only RESULT facts). */
export interface InternalEventIdentity { parentTaskId: string; taskId: string; planRevision: number; attempt: number; sourceAppId: string; chatId: string | null; rootId: string | null }
export interface InternalInboxClaim { envelope: InternalTaskEnvelope; fingerprint: string; token: string; attempts: number; eventKey: string; conflictOriginalKey?: string; conflictOriginalParentId?:string; reconcileOnly?: boolean; reconcileAttempts?: number; /** Durable ready epoch captured at claim time, for settlement epoch fencing. */ epoch?: number; /** Immutable original identity for conflict rows. */ originalIdentity?: InternalEventIdentity }

/** Cross-process write-lock wait budget, aligned with the other SQLite stores. */
export const INTERNAL_TASK_INBOX_BUSY_TIMEOUT_MS = 30_000;

/** Receiver-local durable intake. Terminal fingerprints survive compaction. Claims,
 * retry clocks and quarantine survive restart; receiving never runs the consumer. */
export class InternalTaskInboxStore {
  private readonly path: string;
  constructor(dataDir: string, private readonly receiverAppId: string, private readonly clock: () => number = Date.now) {
    if (!receiverAppId) throw new Error('missing internal task receiver');
    const directory = join(dataDir, 'internal-task-inbox-v1');
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    this.path = join(directory, `${createHash('sha256').update(receiverAppId).digest('hex')}.sqlite`);
  }
  private use<T>(callback: (db: DatabaseSyncLike) => T): T {
    const db = openDatabaseSyncOrThrow(this.path);
    try {
      chmodSync(this.path, 0o600);
      db.exec(`PRAGMA busy_timeout=${INTERNAL_TASK_INBOX_BUSY_TIMEOUT_MS}; PRAGMA synchronous=FULL;
        CREATE TABLE IF NOT EXISTS internal_inbox (
          event_key TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, payload TEXT, received_at INTEGER NOT NULL,
          parent_id TEXT, status TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0,
          next_at INTEGER NOT NULL DEFAULT 0, claim_token TEXT, reason TEXT, conflict_original_key TEXT, reconcile_only INTEGER NOT NULL DEFAULT 0, reconcile_attempts INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS internal_inbox_ready (parent_id TEXT PRIMARY KEY, epoch INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS internal_event_identity (
          event_key TEXT PRIMARY KEY, parent_task_id TEXT NOT NULL, task_id TEXT NOT NULL,
          plan_revision INTEGER NOT NULL, attempt INTEGER NOT NULL, source_app_id TEXT NOT NULL,
          chat_id TEXT, root_id TEXT, created_at INTEGER NOT NULL
        );`);
      // Additive upgrade of the pre-consumer development inbox. Serialize schema
      // inspection and alterations across receiver processes; never reset data.
      db.exec('BEGIN IMMEDIATE');
      try {
        const columns = new Set((db.prepare('PRAGMA table_info(internal_inbox)').all() as Array<{name:string}>).map(row=>row.name));
        for (const [name, definition] of Object.entries({ parent_id: 'TEXT', status: "TEXT NOT NULL DEFAULT 'pending'", attempts: 'INTEGER NOT NULL DEFAULT 0', next_at: 'INTEGER NOT NULL DEFAULT 0', claim_token: 'TEXT', reason: 'TEXT', conflict_original_key: 'TEXT', reconcile_only: 'INTEGER NOT NULL DEFAULT 0', reconcile_attempts: 'INTEGER NOT NULL DEFAULT 0', claim_epoch: 'INTEGER NOT NULL DEFAULT 0' })) {
          if (!columns.has(name)) db.exec(`ALTER TABLE internal_inbox ADD COLUMN ${name} ${definition}`);
        }
        db.exec("UPDATE internal_inbox SET status='processed' WHERE payload IS NULL AND status='pending'; CREATE INDEX IF NOT EXISTS internal_inbox_due ON internal_inbox(status,next_at); CREATE INDEX IF NOT EXISTS internal_inbox_parent ON internal_inbox(parent_id,status);");
        db.exec('COMMIT');
      } catch(error) {db.exec('ROLLBACK');throw error;}
      return callback(db);
    } finally { db.close(); }
  }
  accept(envelope: InternalTaskEnvelope, fingerprint: string, now = Date.now()): 'new' | 'duplicate' | 'conflict' {
    if (envelope.targetAppId !== this.receiverAppId || !/^[0-9a-f]{64}$/.test(fingerprint)) throw new Error('invalid internal task intake');
    return this.use(db => {
      const key = internalTaskEventKey(envelope);
      db.exec('BEGIN IMMEDIATE');
      try {
        const result = db.prepare('INSERT OR IGNORE INTO internal_inbox (event_key,fingerprint,payload,received_at,parent_id) VALUES (?,?,?,?,?)').run(key,fingerprint,JSON.stringify(envelope),now,envelope.parentTaskId);
        if(Number(result.changes)===1){
          // First sighting owns the immutable identity; never overwrite on replay.
          db.prepare('INSERT OR IGNORE INTO internal_event_identity (event_key,parent_task_id,task_id,plan_revision,attempt,source_app_id,chat_id,root_id,created_at) VALUES (?,?,?,?,?,?,?,?,?)')
            .run(key, envelope.parentTaskId, envelope.taskId, envelope.planRevision, envelope.attempt, envelope.sourceAppId, envelope.executionChatId ?? null, envelope.executionRootId ?? null, now);
          db.exec('COMMIT');
          return 'new';
        }
        const previous=db.prepare('SELECT fingerprint,parent_id FROM internal_inbox WHERE event_key=?').get(key) as {fingerprint:string;parent_id:string|null}|undefined;
        if(!previous)throw new Error('internal inbox insert not recorded');
        const replay=classifyInternalTaskReplay(previous.fingerprint,fingerprint);
        if(replay==='conflict') {
          // Preserve the conflicting facts separately. RESULT must reach runtime
          // reconciliation even when its original event was already consumed.
          // Schedule the conflict row under the IMMUTABLE original parent so a
          // parent-ready epoch for the original task revives it; a rewritten
          // parent in the replacement envelope is audit-only.
          const identityRow=db.prepare('SELECT parent_task_id FROM internal_event_identity WHERE event_key=?').get(key) as {parent_task_id:string}|undefined;
          const schedulingParent=identityRow?.parent_task_id ?? previous.parent_id;
          const conflictKey=JSON.stringify(['conflict',key,fingerprint]);
          db.prepare('INSERT OR IGNORE INTO internal_inbox (event_key,fingerprint,payload,received_at,parent_id,status,reason,conflict_original_key) VALUES (?,?,?,?,?,?,?,?)')
            .run(conflictKey,fingerprint,JSON.stringify(envelope),now,schedulingParent,envelope.kind==='RESULT'?'pending':'quarantined','event_fingerprint_conflict',key);
        }
        db.exec('COMMIT');
        return replay;
      } catch(error) { db.exec('ROLLBACK'); throw error; }
    });
  }
  pendingEntries(): Array<{envelope:InternalTaskEnvelope;fingerprint:string}> {
    return this.use(db=>(db.prepare("SELECT fingerprint,payload FROM internal_inbox WHERE payload IS NOT NULL AND status NOT IN ('quarantined','processed') ORDER BY received_at,rowid").all() as Array<{fingerprint:string;payload:string}>).map(row=>({envelope:this.decode(row.payload),fingerprint:row.fingerprint})));
  }
  private decode(payload:string):InternalTaskEnvelope {
    const envelope=JSON.parse(payload) as InternalTaskEnvelope;
    if(!envelope || envelope.targetAppId!==this.receiverAppId)throw new Error('corrupt internal task inbox');
    return envelope;
  }
  pending():InternalTaskEnvelope[]{return this.pendingEntries().map(entry=>entry.envelope);}
  markProcessed(envelope:InternalTaskEnvelope,fingerprint:string):void {
    this.use(db=>{
      const result=db.prepare("UPDATE internal_inbox SET payload=NULL,status='processed',claim_token=NULL,reason=NULL WHERE event_key=? AND fingerprint=? AND status!='quarantined'").run(internalTaskEventKey(envelope),fingerprint);
      if(Number(result.changes)!==1)throw new Error('internal task receipt conflict');
    });
  }
  /** A lease prevents another consumer/old callback from stealing active work. */
  claimDue(now:number,limit=32,maxAttempts=8,leaseMs=30_000):InternalInboxClaim[] {
    const callerClockOffset = now - this.clock();
    return this.use(db=>{
      // Rollback-journal readers can delay an IMMEDIATE writer's COMMIT and
      // consume its lease before return. EXCLUSIVE drains them before claimNow.
      db.exec('BEGIN EXCLUSIVE');
      try {
        // Start the lease only after the claim lock is acquired. Preserve an
        // explicit caller/virtual-clock offset without spending it on lock waits.
        const claimNow = this.clock() + callerClockOffset;
        const rows=db.prepare("SELECT i.event_key,i.fingerprint,i.payload,(SELECT o.parent_id FROM internal_inbox o WHERE o.event_key=i.conflict_original_key) AS original_parent,i.attempts,i.conflict_original_key,i.status,i.reconcile_only,i.reconcile_attempts,(SELECT epoch FROM internal_inbox_ready r WHERE r.parent_id=COALESCE(ie.parent_task_id,(SELECT o.parent_id FROM internal_inbox o WHERE o.event_key=i.conflict_original_key),i.parent_id)) AS ready_epoch,ie.parent_task_id AS oi_parent,ie.task_id AS oi_task,ie.plan_revision AS oi_rev,ie.attempt AS oi_attempt,ie.source_app_id AS oi_source,ie.chat_id AS oi_chat,ie.root_id AS oi_root FROM internal_inbox i LEFT JOIN internal_event_identity ie ON ie.event_key=i.conflict_original_key WHERE i.status IN ('pending','deferred','retryable','processing') AND i.next_at<=? ORDER BY i.next_at,i.received_at,i.rowid LIMIT ?").all(now,limit) as Array<{event_key:string;fingerprint:string;payload:string;original_parent:string|null;attempts:number;conflict_original_key:string|null;status:InternalInboxStatus;reconcile_only:number;reconcile_attempts:number;ready_epoch:number|null;oi_parent:string|null;oi_task:string|null;oi_rev:number|null;oi_attempt:number|null;oi_source:string|null;oi_chat:string|null;oi_root:string|null}>;
        const claims:InternalInboxClaim[]=[];
        for(const row of rows){
          let envelope:InternalTaskEnvelope;
          try{envelope=this.decode(row.payload);}catch{
            // Preserve raw corrupt content for audit, but do not roll back or
            // starve other valid rows in this receiver's batch.
            db.prepare("UPDATE internal_inbox SET status='quarantined',claim_token=NULL,reason='corrupt_payload' WHERE event_key=?").run(row.event_key);
            continue;
          }
          const reconcileOnly=!!row.reconcile_only||(row.status==='processing'&&row.attempts>=maxAttempts);
          if(reconcileOnly?row.reconcile_attempts>=maxAttempts:row.attempts>=maxAttempts){
            db.prepare("UPDATE internal_inbox SET status='suspended',claim_token=NULL,reason=? WHERE event_key=?").run(reconcileOnly?'reconciliation_limit':'attempt_limit',row.event_key);continue;
          }
          const token=randomUUID();
          const claimEpoch=row.ready_epoch ?? 0;
          // Conflict rows are scheduled under the immutable original parent;
          // self-heal any row still carrying a replacement parent.
          const schedulingParent=row.oi_parent ?? (row.conflict_original_key?row.original_parent:envelope.parentTaskId);
          if(!schedulingParent){db.prepare("UPDATE internal_inbox SET status='quarantined',claim_token=NULL,reason='missing_original_event_parent' WHERE event_key=?").run(row.event_key);continue;}
          db.prepare("UPDATE internal_inbox SET status='processing',attempts=attempts+?,reconcile_only=?,next_at=?,claim_token=?,parent_id=?,claim_epoch=? WHERE event_key=?")
            .run(reconcileOnly?0:1,reconcileOnly?1:0,claimNow+leaseMs,token,schedulingParent,claimEpoch,row.event_key);
          const originalIdentity: InternalEventIdentity | undefined = row.oi_parent
            ? { parentTaskId: row.oi_parent, taskId: row.oi_task!, planRevision: row.oi_rev!, attempt: row.oi_attempt!, sourceAppId: row.oi_source!, chatId: row.oi_chat, rootId: row.oi_root }
            : undefined;
          claims.push({envelope,fingerprint:row.fingerprint,token,attempts:row.attempts+(reconcileOnly?0:1),eventKey:row.event_key,epoch:claimEpoch,...(row.conflict_original_key?{conflictOriginalKey:row.conflict_original_key,conflictOriginalParentId:schedulingParent}:{}),...(originalIdentity?{originalIdentity}:{}),...(reconcileOnly?{reconcileOnly:true,reconcileAttempts:row.reconcile_attempts+1}:{})});
        }
        db.exec('COMMIT');return claims;
      }catch(error){db.exec('ROLLBACK');throw error;}
    });
  }
  settle(claim:InternalInboxClaim,status:'processed'|'quarantined'|'deferred'|'retryable'|'suspended',nextAt:number,reason?:string):void {
    if(claim.conflictOriginalKey && status==='processed'){status='quarantined';reason='conflict_reconciled';}
    this.use(db=>{
      // Serialize the epoch check and the terminal write against concurrent
      // ready()/claimDue() connections. BEGIN IMMEDIATE takes the write lock so
      // an epoch advance cannot commit in the gap between the fence read and
      // the suspended UPDATE; whichever commits first makes the other revive or
      // requeue correctly.
      db.exec('BEGIN IMMEDIATE');
      try {
        // Epoch fence: a readiness epoch advanced while this claim was in flight
        // (e.g. the route was bound after claimDue but before settle). Recording
        // the newer epoch means a following same-epoch ready()/restart sweep will
        // not revive a suspended row. Requeue it with a fresh budget instead of
        // stranding it; the mutation path is idempotent via inbound/fact markers.
        if(status==='suspended' && typeof claim.epoch==='number'){
          const fenceParent=claim.originalIdentity?.parentTaskId ?? claim.conflictOriginalParentId ?? claim.envelope.parentTaskId;
          const epochRow=db.prepare('SELECT epoch FROM internal_inbox_ready WHERE parent_id=?').get(fenceParent) as {epoch:number}|undefined;
          const currentEpoch=epochRow?.epoch ?? 0;
          if(currentEpoch>claim.epoch){
            const requeue=db.prepare("UPDATE internal_inbox SET status='pending',attempts=0,reconcile_attempts=0,reconcile_only=0,next_at=0,reason=NULL,claim_token=NULL WHERE event_key=? AND fingerprint=? AND status='processing' AND claim_token=?")
              .run(claim.eventKey,claim.fingerprint,claim.token);
            if(Number(requeue.changes)===1){db.exec('COMMIT');return;}
          }
        }
        const result=db.prepare("UPDATE internal_inbox SET status=?,next_at=?,reason=?,reconcile_attempts=CASE WHEN ? THEN ? ELSE reconcile_attempts END,claim_token=NULL,payload=CASE WHEN ?='processed' THEN NULL ELSE payload END WHERE event_key=? AND fingerprint=? AND status='processing' AND claim_token=?")
          .run(status,nextAt,reason?.slice(0,256)??null,claim.reconcileOnly && (reason==='reconciliation_retry'||reason==='reconciliation_limit')?1:0,claim.reconcileAttempts??0,status,claim.eventKey,claim.fingerprint,claim.token);
        if(Number(result.changes)!==1)throw new Error('internal inbox claim lost');
        db.exec('COMMIT');
      } catch(error) { db.exec('ROLLBACK'); throw error; }
    });
  }
  nextDueAt():number|undefined {
    return this.use(db=>{const row=db.prepare("SELECT MIN(next_at) AS due FROM internal_inbox WHERE status IN ('pending','deferred','retryable','processing')").get() as {due:number|null};return row.due??undefined;});
  }
  /** A trusted readiness event revives only recoverable work, never quarantine. */
  ready(parentTaskId:string,epoch:number,now=Date.now()):void {
    if(!Number.isSafeInteger(epoch)||epoch<1)throw new Error('invalid readiness epoch');
    this.use(db=>{
      db.exec('BEGIN IMMEDIATE');
      try {
        const previous=db.prepare('SELECT epoch FROM internal_inbox_ready WHERE parent_id=?').get(parentTaskId) as {epoch:number}|undefined;
        if(!previous||epoch>previous.epoch){
          db.prepare('INSERT INTO internal_inbox_ready(parent_id,epoch) VALUES (?,?) ON CONFLICT(parent_id) DO UPDATE SET epoch=excluded.epoch').run(parentTaskId,epoch);
          // Revive rows scheduled under this parent, plus conflict rows whose
          // immutable original identity belongs to this parent even if a
          // rewritten replacement parent was recorded at intake/claim time.
          db.prepare("UPDATE internal_inbox SET status='pending',attempts=0,reconcile_attempts=0,reconcile_only=0,next_at=?,reason=NULL WHERE status IN ('deferred','retryable','suspended') AND (parent_id=? OR EXISTS (SELECT 1 FROM internal_event_identity ie WHERE ie.event_key=internal_inbox.conflict_original_key AND ie.parent_task_id=?) OR EXISTS (SELECT 1 FROM internal_inbox original WHERE original.event_key=internal_inbox.conflict_original_key AND original.parent_id=?))").run(now,parentTaskId,parentTaskId,parentTaskId);
        }
        db.exec('COMMIT');
      }catch(error){db.exec('ROLLBACK');throw error;}
    });
  }
  conflicts(envelope:InternalTaskEnvelope):Array<{envelope:InternalTaskEnvelope;fingerprint:string;status:InternalInboxStatus;reason:string|null}> {
    return this.use(db=>(db.prepare('SELECT payload,fingerprint,status,reason FROM internal_inbox WHERE conflict_original_key=? ORDER BY received_at,rowid').all(internalTaskEventKey(envelope)) as Array<{payload:string;fingerprint:string;status:InternalInboxStatus;reason:string|null}>).map(row=>({envelope:this.decode(row.payload),fingerprint:row.fingerprint,status:row.status,reason:row.reason})));
  }
  receipt(envelope:InternalTaskEnvelope):{status:InternalInboxStatus;attempts:number;reason:string|null}|undefined {
    return this.use(db=>db.prepare('SELECT status,attempts,reason FROM internal_inbox WHERE event_key=?').get(internalTaskEventKey(envelope)) as {status:InternalInboxStatus;attempts:number;reason:string|null}|undefined);
  }
}
