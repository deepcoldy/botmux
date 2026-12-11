import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { openDatabaseSyncOrThrow, type DatabaseSyncLike } from '../services/sqlite-compat.js';
import { classifyInternalTaskReplay, internalTaskEventKey, type InternalTaskEnvelope } from '../services/internal-task-protocol.js';

export type InternalInboxStatus = 'pending' | 'processing' | 'deferred' | 'retryable' | 'suspended' | 'quarantined' | 'processed';
export interface InternalInboxClaim { envelope: InternalTaskEnvelope; fingerprint: string; token: string; attempts: number; eventKey: string; conflictOriginalKey?: string; reconcileOnly?: boolean; reconcileAttempts?: number; /** Durable ready epoch captured at claim time, for settlement epoch fencing. */ epoch?: number }
/** Receiver-local durable intake. Terminal fingerprints survive compaction. Claims,
 * retry clocks and quarantine survive restart; receiving never runs the consumer. */
export class InternalTaskInboxStore {
  private readonly path: string;
  constructor(dataDir: string, private readonly receiverAppId: string) {
    if (!receiverAppId) throw new Error('missing internal task receiver');
    const directory = join(dataDir, 'internal-task-inbox-v1');
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    this.path = join(directory, `${createHash('sha256').update(receiverAppId).digest('hex')}.sqlite`);
  }
  private use<T>(callback: (db: DatabaseSyncLike) => T): T {
    const db = openDatabaseSyncOrThrow(this.path);
    try {
      chmodSync(this.path, 0o600);
      db.exec(`PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL;
        CREATE TABLE IF NOT EXISTS internal_inbox (
          event_key TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, payload TEXT, received_at INTEGER NOT NULL,
          parent_id TEXT, status TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0,
          next_at INTEGER NOT NULL DEFAULT 0, claim_token TEXT, reason TEXT, conflict_original_key TEXT, reconcile_only INTEGER NOT NULL DEFAULT 0, reconcile_attempts INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS internal_inbox_ready (parent_id TEXT PRIMARY KEY, epoch INTEGER NOT NULL);`);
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
      const result = db.prepare('INSERT OR IGNORE INTO internal_inbox (event_key,fingerprint,payload,received_at,parent_id) VALUES (?,?,?,?,?)').run(key,fingerprint,JSON.stringify(envelope),now,envelope.parentTaskId);
      if(Number(result.changes)===1)return 'new';
      const previous=db.prepare('SELECT fingerprint FROM internal_inbox WHERE event_key=?').get(key) as {fingerprint:string}|undefined;
      if(!previous)throw new Error('internal inbox insert not recorded');
      const replay=classifyInternalTaskReplay(previous.fingerprint,fingerprint);
      if(replay==='conflict') {
        // Preserve the conflicting facts separately. RESULT must reach runtime
        // reconciliation even when its original event was already consumed.
        const conflictKey=JSON.stringify(['conflict',key,fingerprint]);
        db.prepare('INSERT OR IGNORE INTO internal_inbox (event_key,fingerprint,payload,received_at,parent_id,status,reason,conflict_original_key) VALUES (?,?,?,?,?,?,?,?)')
          .run(conflictKey,fingerprint,JSON.stringify(envelope),now,envelope.parentTaskId,envelope.kind==='RESULT'?'pending':'quarantined','event_fingerprint_conflict',key);
      }
      return replay;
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
    return this.use(db=>{
      db.exec('BEGIN IMMEDIATE');
      try {
        const rows=db.prepare("SELECT event_key,fingerprint,payload,attempts,conflict_original_key,status,reconcile_only,reconcile_attempts,(SELECT epoch FROM internal_inbox_ready r WHERE r.parent_id=internal_inbox.parent_id) AS ready_epoch FROM internal_inbox WHERE status IN ('pending','deferred','retryable','processing') AND next_at<=? ORDER BY next_at,received_at,rowid LIMIT ?").all(now,limit) as Array<{event_key:string;fingerprint:string;payload:string;attempts:number;conflict_original_key:string|null;status:InternalInboxStatus;reconcile_only:number;reconcile_attempts:number;ready_epoch:number|null}>;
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
          db.prepare("UPDATE internal_inbox SET status='processing',attempts=attempts+?,reconcile_only=?,next_at=?,claim_token=?,parent_id=?,claim_epoch=? WHERE event_key=?")
            .run(reconcileOnly?0:1,reconcileOnly?1:0,now+leaseMs,token,envelope.parentTaskId,claimEpoch,row.event_key);
          claims.push({envelope,fingerprint:row.fingerprint,token,attempts:row.attempts+(reconcileOnly?0:1),eventKey:row.event_key,epoch:claimEpoch,...(row.conflict_original_key?{conflictOriginalKey:row.conflict_original_key}:{}),...(reconcileOnly?{reconcileOnly:true,reconcileAttempts:row.reconcile_attempts+1}:{})});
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
          const epochRow=db.prepare('SELECT epoch FROM internal_inbox_ready WHERE parent_id=?').get(claim.envelope.parentTaskId) as {epoch:number}|undefined;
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
          db.prepare("UPDATE internal_inbox SET status='pending',attempts=0,reconcile_attempts=0,reconcile_only=0,next_at=?,reason=NULL WHERE parent_id=? AND status IN ('deferred','retryable','suspended')").run(now,parentTaskId);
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
