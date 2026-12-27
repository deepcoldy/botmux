import { hasInternalNativeClose } from '../core/internal-task-native-close.js';
import { renderInternalTaskCard } from '../im/lark/internal-task-card.js';
import { TURN_REPLY_CARD_MAX_BYTES, turnReplyCardRequestBytes } from '../im/lark/turn-reply-card-size.js';
import {validInternalHostUsageSummary,type InternalHostUsageSummary} from './internal-task-usage-summary.js';
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, closeSync, constants, existsSync, fstatSync, mkdirSync, openSync, readdirSync, readSync, unlinkSync } from 'node:fs';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { join } from 'node:path';
import { openDatabaseSyncOrThrow, type DatabaseSyncLike } from './sqlite-compat.js';
import { INTERNAL_TASK_PREFIX, isInternalTaskEnvelope, isInternalTaskId, internalTaskEventKey, internalTaskFingerprint, type InternalTaskEnvelope, internalSampleTime, heartbeatTime, PRESENCE_TTL_MS } from './internal-task-protocol.js';

type TerminalPolicy=(sessionId:string,turnId:string,workerGeneration:number)=>boolean;
type InternalSlotStopProof={reason:'native_terminal'|'native_close'|'never_started';workerGeneration:number|null;turnId:string|null};
function validSlotStopProof(value:unknown):value is InternalSlotStopProof{
 if(!value||typeof value!=='object'||Array.isArray(value))return false;const p=value as Record<string,unknown>;
 return Object.keys(p).length===3&&Object.keys(p).every(k=>['reason','workerGeneration','turnId'].includes(k))
  &&(p.reason==='never_started'?p.workerGeneration===null&&p.turnId===null:(p.reason==='native_terminal'||p.reason==='native_close')&&Number.isSafeInteger(p.workerGeneration)&&Number(p.workerGeneration)>=1&&isInternalTaskId(p.turnId));
}
function parseSlotStopProof(raw:string):InternalSlotStopProof|undefined{
 try{const value:unknown=JSON.parse(raw);return validSlotStopProof(value)?value:undefined;}catch{return undefined;}
}
export interface InternalTransportPeer { appId: string; openId: string }
export interface InternalTaskTransportConfig { appId: string; fixedChatId: string; peers: InternalTransportPeer[] }
export interface InternalTaskWireWrite {
  appId: string; chatId: string; rootId?: string; uuid: string;
  messageType: 'text' | 'image' | 'file'; content: string;
  /** Host-only final send fence; never persisted or included in provider JSON. */
  isCurrent?:()=>boolean;
  /** Render-only context. Not part of the durable topic identity. */
  topicSpec?: unknown;
}
export interface InternalTaskWireProvider {
  requiresArtifact?(wire: string, chatId: string): boolean;
  /** Must verify the exact root and never fall back to chat top-level. */
  write(input: InternalTaskWireWrite): Promise<string>;
  upload?(appId: string, type: 'image' | 'file', bytes: Buffer, name: string): Promise<string>;
  download?(input: { appId: string; chatId: string; rootId: string; messageId: string; key: string; type: 'image' | 'file'; savePath: string }): Promise<void>;
}
export interface InternalTaskArtifact { messageId: string; key: string; type: 'image' | 'file'; name: string }
const MAX_OUTBOUND_ENVELOPE_BYTES = 256 * 1024;
const MAX_ARTIFACT_BYTES = 50 * 1024 * 1024;
const MAX_STOP_INTENT_BYTES = 16 * 1024;

function readBoundedStopIntent(path: string): string {
  const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  const fd = openSync(path, flags);
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > MAX_STOP_INTENT_BYTES) throw new Error('corrupt_internal_stop_intent');
    const chunks: Buffer[] = [];
    const buf = Buffer.alloc(Math.min(Math.max(st.size, 1), MAX_STOP_INTENT_BYTES) + 1);
    let total = 0;
    while (true) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (!n) break;
      total += n;
      if (total > MAX_STOP_INTENT_BYTES) throw new Error('corrupt_internal_stop_intent');
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    return Buffer.concat(chunks, total).toString('utf8');
  } finally {
    closeSync(fd);
  }
}

const hash = (value: string | Buffer): string => createHash('sha256').update(value).digest('hex');
const artifactDigest = (type: string, name: string, bytes: Buffer) =>
  createHash('sha256').update(`${type}:${name}:`).update(bytes).digest('hex');
const validId = isInternalTaskId;
class TransportDatabase {
  private readonly path: string;
  constructor(dataDir: string, appId: string) {
    if (!validId(appId)) throw new Error('invalid internal transport app');
    const dir = join(dataDir, 'internal-task-transport-v1'); mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.path = join(dir, `${hash(appId)}.sqlite`);
  }
  use<T>(callback: (db: DatabaseSyncLike) => T): T {
    const db = openDatabaseSyncOrThrow(this.path);
    try {
      chmodSync(this.path, 0o600);
      db.exec(`PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL;
        CREATE TABLE IF NOT EXISTS writes (id TEXT PRIMARY KEY, digest TEXT NOT NULL, wire TEXT NOT NULL,
          uuid TEXT NOT NULL, first_at INTEGER, lease_until INTEGER NOT NULL DEFAULT 0, token TEXT, message_id TEXT);
        CREATE TABLE IF NOT EXISTS uploads (id TEXT PRIMARY KEY, digest TEXT NOT NULL, resource_key TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS controls (id TEXT PRIMARY KEY, source_app TEXT NOT NULL, chat_id TEXT NOT NULL,
          root_id TEXT NOT NULL, envelope TEXT, status TEXT NOT NULL, session_id TEXT,
          lease_until INTEGER NOT NULL DEFAULT 0, token TEXT);
        CREATE TABLE IF NOT EXISTS deliveries (id TEXT PRIMARY KEY,event_id TEXT NOT NULL,target_app TEXT NOT NULL,envelope TEXT NOT NULL,fingerprint TEXT NOT NULL,round INTEGER NOT NULL DEFAULT 0,last_at INTEGER NOT NULL,received_at INTEGER);
        CREATE TABLE IF NOT EXISTS worker_confirmations (execution_id TEXT NOT NULL,block_id TEXT NOT NULL,outcome TEXT NOT NULL,PRIMARY KEY(execution_id,block_id));
        CREATE TABLE IF NOT EXISTS worker_slots (control_id TEXT PRIMARY KEY,session_id TEXT NOT NULL UNIQUE,worker_generation INTEGER,turn_id TEXT);
        CREATE TABLE IF NOT EXISTS worker_retired_turns (session_id TEXT NOT NULL,turn_id TEXT NOT NULL,generation INTEGER NOT NULL,PRIMARY KEY(session_id,turn_id,generation));
        CREATE TABLE IF NOT EXISTS worker_slot_stop_pending (session_id TEXT PRIMARY KEY,control_id TEXT NOT NULL,proof TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS worker_stopped (control_id TEXT PRIMARY KEY,proof TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS worker_quarantine (kind TEXT NOT NULL,id TEXT NOT NULL,reason TEXT NOT NULL,PRIMARY KEY(kind,id));
        CREATE TABLE IF NOT EXISTS worker_indexed_admissions (control_id TEXT PRIMARY KEY);
        CREATE TABLE IF NOT EXISTS worker_active (session_id TEXT PRIMARY KEY);
        CREATE TABLE IF NOT EXISTS worker_cancel_pending (session_id TEXT PRIMARY KEY);
        CREATE TABLE IF NOT EXISTS worker_cancel_reconcile (session_id TEXT PRIMARY KEY,next_at INTEGER NOT NULL,attempts INTEGER NOT NULL,reason TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS worker_usage_pending (session_id TEXT PRIMARY KEY,next_at INTEGER NOT NULL);
        CREATE INDEX IF NOT EXISTS worker_usage_due ON worker_usage_pending(next_at);
        CREATE TABLE IF NOT EXISTS worker_terminal (session_id TEXT PRIMARY KEY, completed_at INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS worker_cancel_handled (session_id TEXT PRIMARY KEY);
        CREATE TABLE IF NOT EXISTS transport_migrations (id TEXT PRIMARY KEY);
        CREATE TABLE IF NOT EXISTS worker_usage_checks (session_id TEXT PRIMARY KEY,last_at INTEGER NOT NULL,checks INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS worker_presence (app_id TEXT PRIMARY KEY, seq INTEGER NOT NULL, received_at INTEGER NOT NULL, payload TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS worker_reports (id TEXT PRIMARY KEY, envelope TEXT NOT NULL, sent INTEGER NOT NULL DEFAULT 0);
        CREATE TABLE IF NOT EXISTS control_events (id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS controls_active ON controls(status,lease_until);
        CREATE INDEX IF NOT EXISTS controls_session ON controls(session_id);
        CREATE INDEX IF NOT EXISTS worker_reports_pending ON worker_reports(sent);
        CREATE INDEX IF NOT EXISTS deliveries_pending ON deliveries(last_at) WHERE received_at IS NULL AND round<5;`);
      if(!db.prepare("SELECT id FROM transport_migrations WHERE id='terminal-v1'").get()){
        for(const row of db.prepare('SELECT session_id FROM controls WHERE session_id IS NOT NULL').all() as Array<{session_id:string}>){
          if(['',':recovery',':output-exception'].some(v=>db.prepare('SELECT id FROM worker_reports WHERE id=?').get(hash(`${row.session_id}:RESULT${v}`))))
            db.prepare('INSERT OR IGNORE INTO worker_terminal VALUES(?,?)').run(row.session_id,Date.now());
        }
        db.prepare("INSERT OR IGNORE INTO transport_migrations(id) VALUES('terminal-v1')").run();
      }
      if(!db.prepare("SELECT id FROM transport_migrations WHERE id='active-v1'").get()){
        db.exec("INSERT OR IGNORE INTO worker_active SELECT session_id FROM controls WHERE status='started' AND NOT EXISTS (SELECT 1 FROM worker_terminal t WHERE t.session_id=controls.session_id); INSERT OR IGNORE INTO worker_cancel_pending SELECT session_id FROM controls WHERE status='cancelled' AND session_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM worker_cancel_handled h WHERE h.session_id=controls.session_id); INSERT OR IGNORE INTO worker_usage_pending SELECT t.session_id,COALESCE(u.last_at+60000,0) FROM worker_terminal t LEFT JOIN worker_usage_checks u ON u.session_id=t.session_id WHERE u.session_id IS NULL OR u.checks<4;");
        db.prepare("INSERT OR IGNORE INTO transport_migrations(id) VALUES('active-v1')").run();
      }
      return callback(db);
    } finally { db.close(); }
  }
  transaction<T>(callback: (db: DatabaseSyncLike) => T): T {
    return this.use(db => {
      db.exec('BEGIN IMMEDIATE');
      try {
        const result = callback(db);
        db.exec('COMMIT');
        return result;
      } catch (error) {
        try { db.exec('ROLLBACK'); } catch { /* preserve original error if SQLite already rolled back */ }
        throw error;
      }
    });
  }
}

/** Host-only fixed-group transport. Peer identity never requires a local Bot config.
 * Stable provider UUIDs cover the documented one-hour dedupe window. Beyond that
 * an uncertain write is blocked for reconciliation, never replayed with a new ID.
 */
export class InternalTaskTransport {
  private readonly store: TransportDatabase;
  constructor(dataDir: string, readonly config: InternalTaskTransportConfig, private readonly provider: InternalTaskWireProvider,
    private readonly now: () => number = Date.now) {
    if (!validId(config.fixedChatId) || config.peers.some(peer => !validId(peer.appId) || !/^ou_[A-Za-z0-9_-]+$/.test(peer.openId))
      || new Set(config.peers.map(p => p.appId)).size !== config.peers.length) throw new Error('invalid internal transport configuration');
    this.store = new TransportDatabase(dataDir, config.appId);
  }
  private async write(id: string, wire: Omit<InternalTaskWireWrite, 'uuid' | 'isCurrent' | 'topicSpec'>, isCurrent?:()=>boolean, topicSpec?: unknown): Promise<string> {
    const text = JSON.stringify(wire), digest = hash(text), now = this.now(), token = randomUUID();
    const claimed = this.store.transaction(db => {
      const uuid = hash(`${this.config.appId}:${id}`).slice(0, 32);
      db.prepare('INSERT OR IGNORE INTO writes(id,digest,wire,uuid) VALUES(?,?,?,?)').run(id, digest, text, uuid);
      const row = db.prepare('SELECT * FROM writes WHERE id=?').get(id) as { digest: string; uuid: string; first_at: number | null; lease_until: number; message_id: string | null };
      if (row.digest !== digest) throw new Error('internal transport event content conflict');
      if (row.message_id) return { messageId: row.message_id, uuid: row.uuid };
      if (row.lease_until > now) throw new Error('internal transport write already claimed');
      if (row.first_at !== null && (now - row.first_at >= 55 * 60_000 || row.first_at - now > 60_000)) throw new Error('internal transport receipt uncertain; reconciliation required');
      const hadFirstAt = row.first_at !== null;
      db.prepare('UPDATE writes SET first_at=COALESCE(first_at,?),lease_until=?,token=? WHERE id=?').run(now, now + 120_000, token, id);
      return { uuid: row.uuid, hadFirstAt };
    });
    if (claimed.messageId) return claimed.messageId;
    try {
      const messageId = await this.provider.write({ ...wire, uuid: claimed.uuid, ...(isCurrent?{isCurrent}:{}), ...(topicSpec ? {topicSpec} : {}) });
      if (!validId(messageId)) throw new Error('internal transport missing provider receipt');
      this.store.use(db => {
        const update = db.prepare('UPDATE writes SET message_id=?,lease_until=0,token=NULL WHERE id=? AND token=?').run(messageId, id, token);
        if (Number(update.changes) !== 1) throw new Error('internal transport receipt lease lost; reconcile before retry');
      });
      return messageId;
    } catch (error) {
      const cancelledAtSend = error instanceof Error && error.message === 'internal_envelope_cancelled_at_send';
      try {
        this.store.use(db => {
          if (cancelledAtSend && !claimed.hadFirstAt) {
            db.prepare('UPDATE writes SET first_at=NULL,lease_until=0,token=NULL WHERE id=? AND token=? AND message_id IS NULL').run(id, token);
          } else {
            db.prepare('UPDATE writes SET lease_until=0,token=NULL WHERE id=? AND token=?').run(id, token);
          }
        });
      } catch { /* preserve original provider error */ }
      throw error;
    }
  }
  ensureTopic(parentTaskId: string, taskId: string, planRevision: number, attempt: number, topicSpec?: unknown): Promise<string> {
    if (!validId(parentTaskId) || !validId(taskId) || !Number.isSafeInteger(planRevision) || planRevision < 1 || !Number.isSafeInteger(attempt) || attempt < 1) throw new Error('invalid internal topic identity');
    // A non-addressed reserved marker is consumed/quarantined by protocol intake;
    // it never starts a normal Bot conversation. OFFER follows only after its ID is known.
    return this.write(JSON.stringify(['topic', parentTaskId, taskId, planRevision, attempt]), {
      appId: this.config.appId, chatId: this.config.fixedChatId, messageType: 'text',
      content: INTERNAL_TASK_PREFIX + JSON.stringify({ version: 1, kind: 'TOPIC_SEED', parentTaskId, taskId, planRevision, attempt }),
    }, undefined, topicSpec);
  }
  async sendEnvelope(envelope: InternalTaskEnvelope, options: {isCurrent?:()=>boolean} = {}): Promise<string> {
    if (!isInternalTaskEnvelope(envelope) || envelope.sourceAppId !== this.config.appId || envelope.executionChatId !== this.config.fixedChatId) throw new Error('invalid internal outbound envelope');
    const peer = this.config.peers.find(candidate => candidate.appId === envelope.targetAppId);
    if (!peer || peer.appId === this.config.appId) throw new Error('unknown internal task recipient');
    if (options.isCurrent && !options.isCurrent()) throw new Error('internal_envelope_cancelled');
    const address = `<at user_id="${peer.openId}"></at> ${INTERNAL_TASK_PREFIX}`;
    const inline = JSON.stringify(envelope).replace(/</g, '\\u003c');
    const needsFile = () => {
      if (Buffer.byteLength(inline) > 20_000) return true;
      // Preserve the original fingerprint when redriving an event across a
      // presentation change, even if the new format has a different budget.
      const stored = this.store.use(db => db.prepare('SELECT envelope FROM deliveries WHERE id=?')
        .get(internalTaskEventKey(envelope))) as { envelope: string } | undefined;
      if (stored) return !!JSON.parse(stored.envelope).payload.contextArtifact && !envelope.payload.contextArtifact;
      return this.provider.requiresArtifact?.(address + inline, this.config.fixedChatId) ?? false;
    };
    if ((envelope.kind === 'OFFER' || envelope.kind === 'RESULT') && needsFile()) {
      // The hashed file and its outer OFFER must carry the same identity,
      // including old plans without an explicit mode.
      const identity = envelope.kind === 'OFFER' ? { identityMode: envelope.payload.identityMode ?? 'independent_remote' } : {};
      const artifactId = `context_${hash(envelope.eventId)}`;
      let bytes = Buffer.from(JSON.stringify({ ...envelope.payload, ...identity }));
      if (envelope.kind === 'OFFER' && !Object.hasOwn(envelope.payload, 'identityMode')) {
        // A crash may have frozen the pre-upgrade upload but not its delivery.
        // Only redrive the old bytes if their exact stored digest proves it.
        const previous = this.store.use(db => db.prepare('SELECT digest FROM uploads WHERE id=?')
          .get(JSON.stringify(['artifact', envelope.executionRootId, artifactId]))) as { digest: string } | undefined;
        const legacy = Buffer.from(JSON.stringify(envelope.payload));
        if (previous?.digest === artifactDigest('file', 'task-context.json', legacy)) bytes = legacy;
      }
      if (bytes.length > 512 * 1024) throw new Error('internal context too large');
      const artifact = await this.publishArtifact(envelope.executionRootId, artifactId,
        {type:'file',name:'task-context.json',bytes}, options);
      envelope = {...envelope,payload:{...identity,
        contextArtifact:{...artifact,sha256:hash(bytes),size:bytes.length}}};
    }
    // JSON escapes prevent body text containing literal <at> from becoming extra
    // provider mentions. The receiver recovers exactly the original JSON values.
    if(options.isCurrent && !options.isCurrent())throw new Error('internal_envelope_cancelled');
    const body = JSON.stringify(envelope).replace(/</g, '\\u003c');
    if (Buffer.byteLength(INTERNAL_TASK_PREFIX + body, 'utf8') > MAX_OUTBOUND_ENVELOPE_BYTES) throw new Error('internal_envelope_too_large');
    const eventKey = internalTaskEventKey(envelope);
    const writeId = JSON.stringify(['event', eventKey]);
    let createdDelivery = false;
    if(['OFFER','RESULT','CANCEL','ACK','STARTED','BLOCKED','RESUMED','USAGE','CONFIRMATION','STOPPED'].includes(envelope.kind)) {
      createdDelivery = this.store.transaction(db=>{
        const fingerprint=internalTaskFingerprint(envelope);
        const old=db.prepare('SELECT fingerprint FROM deliveries WHERE id=?').get(eventKey) as {fingerprint:string}|undefined;
        if(old&&old.fingerprint!==fingerprint)throw new Error('internal delivery content conflict');
        const inserted = db.prepare('INSERT OR IGNORE INTO deliveries(id,event_id,target_app,envelope,fingerprint,last_at) VALUES(?,?,?,?,?,?)').run(eventKey,envelope.eventId,envelope.targetAppId,JSON.stringify(envelope),fingerprint,this.now());
        return Number(inserted.changes) === 1;
      });
    }
    try {
      return await this.write(writeId, {
        appId: this.config.appId, chatId: this.config.fixedChatId, rootId: envelope.executionRootId,
        messageType: 'text', content: address + body,
      },options.isCurrent);
    } catch (error) {
      if (createdDelivery && error instanceof Error && error.message === 'internal_envelope_cancelled_at_send') {
        try {
          this.store.transaction(db => {
            const writeRow = db.prepare('SELECT message_id FROM writes WHERE id=?').get(writeId) as { message_id: string | null } | undefined;
            if (!writeRow?.message_id) {
              db.prepare('DELETE FROM deliveries WHERE id=? AND received_at IS NULL AND round=0').run(eventKey);
            }
          });
        } catch { /* preserve original send-edge cancellation error */ }
      }
      throw error;
    }
  }
  /** Bounded physical redelivery retains the exact logical event/fingerprint. */
  nextRedeliveryAt():number|undefined{return this.store.use(db=>{const row=db.prepare('SELECT MIN(last_at+CASE round WHEN 0 THEN 30000 WHEN 1 THEN 60000 WHEN 2 THEN 120000 WHEN 3 THEN 240000 ELSE 300000 END) AS at FROM deliveries WHERE received_at IS NULL AND round<5').get() as {at:number|null};return row.at??undefined;});}
  async retransmitUnconfirmed(limit=16,canSend:(envelope:InternalTaskEnvelope)=>boolean=()=>true):Promise<number> {
    const now=this.now();
    const due=this.store.transaction(db=>{
      const rows=db.prepare('SELECT id,envelope,round,last_at FROM deliveries WHERE received_at IS NULL AND round<5 AND last_at+CASE round WHEN 0 THEN 30000 WHEN 1 THEN 60000 WHEN 2 THEN 120000 WHEN 3 THEN 240000 ELSE 300000 END<=? ORDER BY last_at LIMIT ?').all(now,limit) as Array<{id:string;envelope:string;round:number;last_at:number}>;
      const selected=rows.filter(r=>now-r.last_at>=Math.min(300_000,30_000*2**r.round));
      for(const r of selected)db.prepare('UPDATE deliveries SET round=round+1,last_at=? WHERE id=? AND round=?').run(now,r.id,r.round);
      return selected;
    });
    let firstError:unknown;
    for(const row of due){
      let e:InternalTaskEnvelope;
      try{e=JSON.parse(row.envelope);if(!isInternalTaskEnvelope(e))throw new Error('invalid delivery');}
      catch{this.store.transaction(db=>{db.prepare('UPDATE deliveries SET round=5 WHERE id=?').run(row.id);db.prepare("INSERT OR IGNORE INTO worker_quarantine VALUES('delivery',?,'corrupt_delivery')").run(row.id);});firstError??=new Error('internal_delivery_quarantined');continue;}
      if (e.sourceAppId !== this.config.appId || e.executionChatId !== this.config.fixedChatId || e.targetAppId === this.config.appId) {
        this.store.transaction(db => {
          db.prepare('UPDATE deliveries SET round=5 WHERE id=?').run(row.id);
          db.prepare("INSERT OR IGNORE INTO worker_quarantine VALUES('delivery',?,'invalid_delivery_route')").run(row.id);
        });
        firstError ??= new Error('internal_delivery_quarantined');
        continue;
      }
      const peer=this.config.peers.find(p=>p.appId===e.targetAppId);
      if(!peer||!canSend(e))continue;
      const body=JSON.stringify(e).replace(/</g,'\\u003c');
      try { await this.write(JSON.stringify(['redelivery',row.id,row.round+1]),{appId:this.config.appId,chatId:this.config.fixedChatId,rootId:e.executionRootId,messageType:'text',content:`<at user_id="${peer.openId}"></at> ${INTERNAL_TASK_PREFIX}${body}`},()=>canSend(e)); } catch(error){firstError??=error;}
    }
    if(firstError)throw firstError;
    return due.length;
  }
  async publishArtifact(rootId: string, artifactId: string, input: { type: 'image' | 'file'; name: string; bytes: Buffer }, options: {isCurrent?:()=>boolean} = {}): Promise<InternalTaskArtifact> {
    if(options.isCurrent && !options.isCurrent())throw new Error('internal_artifact_cancelled');
    if (!validId(rootId) || !validId(artifactId) || !this.provider.upload || !['image', 'file'].includes(input.type) || !input.name || !Buffer.isBuffer(input.bytes)) throw new Error('invalid internal artifact');
    if (input.bytes.length > MAX_ARTIFACT_BYTES) throw new Error('internal_artifact_too_large');
    const id = JSON.stringify(['artifact', rootId, artifactId]), digest = artifactDigest(input.type, input.name, input.bytes);
    let resourceKey = this.store.use(db => {
      const row = db.prepare('SELECT digest,resource_key FROM uploads WHERE id=?').get(id) as { digest: string; resource_key: string } | undefined;
      if (row && row.digest !== digest) throw new Error('internal artifact content conflict');
      return row?.resource_key;
    });
    if (!resourceKey) {
      const uploaded = await this.provider.upload(this.config.appId, input.type, input.bytes, input.name);
      if (!validId(uploaded)) throw new Error('invalid internal artifact receipt');
      resourceKey = this.store.transaction(db => {
        db.prepare('INSERT OR IGNORE INTO uploads(id,digest,resource_key) VALUES(?,?,?)').run(id, digest, uploaded);
        const row = db.prepare('SELECT digest,resource_key FROM uploads WHERE id=?').get(id) as { digest: string; resource_key: string };
        if (row.digest !== digest) throw new Error('internal artifact content conflict');
        return row.resource_key;
      });
    }
    const messageId = await this.write(id, { appId: this.config.appId, chatId: this.config.fixedChatId, rootId,
      messageType: input.type, content: JSON.stringify(input.type === 'image' ? { image_key: resourceKey } : { file_key: resourceKey }) }, options.isCurrent);
    return { messageId, key: resourceKey, type: input.type, name: input.name };
  }
  async downloadArtifact(rootId: string, artifact: InternalTaskArtifact, savePath: string): Promise<void> {
    if (!this.provider.download || !validId(rootId) || !validId(artifact.messageId) || !validId(artifact.key)
      || !['image', 'file'].includes(artifact.type)) throw new Error('invalid internal artifact reference');
    await this.provider.download({ appId: this.config.appId, chatId: this.config.fixedChatId, rootId,
      messageId: artifact.messageId, key: artifact.key, type: artifact.type, savePath });
  }
}

/** Native Lark adapter deliberately avoids ordinary chat body rewrite hooks.
 * Only this local app's credentials are used; remote peers are configuration IDs.
 */
export function createLarkInternalTaskProvider(presentation: 'text' | 'card' = 'text'): InternalTaskWireProvider {
  const verify = async (appId: string, chatId: string, messageId: string, rootId: string) => {
    const { getMessageDetail } = await import('../im/lark/client.js');
    const detail = await getMessageDetail(appId, messageId, { userCardContent: false });
    const matches = (detail.items ?? []).filter((item: {message_id?:string;deleted?:boolean;chat_id?:string;root_id?:string}) => item.message_id === messageId);
    const item = matches.length === 1 ? matches[0] : undefined;
    if (!item || item.deleted !== false || item.chat_id !== chatId || (messageId !== rootId && item.root_id !== rootId)
      || (messageId === rootId && item.root_id && item.root_id !== rootId)) throw new Error('internal task destination unavailable or mismatched');
    return item;
  };
  return {
    requiresArtifact: (wire, chatId) => presentation === 'card'
      && turnReplyCardRequestBytes(renderInternalTaskCard(wire), chatId) > TURN_REPLY_CARD_MAX_BYTES,
    async write(input) {
      const { getBotClient } = await import('../bot-registry.js');
      const { executeWithLarkGate } = await import('../im/lark/api-gate.js');
      return executeWithLarkGate(input.appId, 'internal-task-write', async () => {
        const client = getBotClient(input.appId);
        const card = presentation === 'card' && input.messageType === 'text' ? renderInternalTaskCard(input.content, input.topicSpec) : undefined;
        // Pre-upgrade inline deliveries cannot change fingerprint on retry.
        const msg_type = card && turnReplyCardRequestBytes(card, input.chatId, input.uuid) <= TURN_REPLY_CARD_MAX_BYTES
          ? 'interactive' : input.messageType;
        const content = msg_type === 'interactive' ? card!
          : msg_type === 'text' ? JSON.stringify({ text: input.content }) : input.content;
        if (input.rootId) await verify(input.appId, input.chatId, input.rootId, input.rootId);
        if(input.isCurrent&&!input.isCurrent())throw new Error('internal_envelope_cancelled_at_send');
        const response = input.rootId
          ? await client.im.v1.message.reply({ path: { message_id: input.rootId }, data: { msg_type, content, reply_in_thread: true, uuid: input.uuid } })
          : await client.im.v1.message.create({ params: { receive_id_type: 'chat_id' }, data: { receive_id: input.chatId, msg_type, content, uuid: input.uuid } });
        if (response.code !== 0 || !response.data?.message_id) throw new Error(`internal task Lark write failed: ${response.code ?? 'no receipt'}`);
        return response.data.message_id;
      }, { singleAttempt: true });
    },
    async upload(appId, type, bytes, name) {
      const { uploadImage, uploadFile } = await import('../im/lark/client.js');
      return type === 'image' ? uploadImage(appId, bytes, { sensitive: true }) : uploadFile(appId, { name, bytes }, { sensitive: true });
    },
    async download(input) {
      const item = await verify(input.appId, input.chatId, input.messageId, input.rootId);
      // File/image keys are scoped to the app reading the message. A sender's
      // upload key is not usable by the receiver, even in the same thread.
      if (item.msg_type !== input.type || typeof item.body?.content !== 'string') {
        throw new Error('internal artifact message type mismatch');
      }
      const content: unknown = JSON.parse(item.body.content);
      const key = content && typeof content === 'object' && !Array.isArray(content)
        ? (content as Record<string, unknown>)[input.type === 'image' ? 'image_key' : 'file_key']
        : undefined;
      if (!validId(key)) throw new Error('internal artifact receiver key unavailable');
      const { downloadMessageResource } = await import('../im/lark/client.js');
      await downloadMessageResource(input.appId, input.messageId, key, input.type, input.savePath, undefined,
        { allowUserTokenFallback: false, quiet: true });
    },
  };
}

export interface InternalTaskWorkerClaim { id: string; token: string; sessionId: string; envelope: InternalTaskEnvelope }
/** Durable worker-side OFFER/CANCEL admission. Callbacks must persist their work;
 * no ACK/worker launch is inferred just from an inbound message being received. */
export class InternalTaskWorkerInbox {
  private readonly store: TransportDatabase;
  constructor(private readonly dataDir:string,private readonly appId:string,private readonly options:{capacity?:number}={}){
    if(options.capacity!==undefined&&(!Number.isSafeInteger(options.capacity)||options.capacity<1))throw new Error('invalid_internal_worker_capacity');
    this.store=new TransportDatabase(dataDir,appId);
  }
  private key(e: InternalTaskEnvelope): string { return JSON.stringify([e.sourceAppId, e.parentTaskId, e.taskId, e.planRevision, e.attempt]); }
  acceptControl(envelope: InternalTaskEnvelope, fingerprint: string): 'processed' | 'duplicate' | 'deferred' | 'rejected' {
    if (!isInternalTaskEnvelope(envelope) || envelope.targetAppId !== this.appId || envelope.sourceAppId === this.appId || !/^[a-f0-9]{64}$/.test(fingerprint)) return 'rejected';
    if (!['OFFER', 'CANCEL', 'RECEIPT', 'PRESENCE', 'CONFIRMATION'].includes(envelope.kind)) return 'deferred';
    return this.store.transaction(db => {
      const eventKey = internalTaskEventKey(envelope), previous = db.prepare('SELECT fingerprint FROM control_events WHERE id=?').get(eventKey) as { fingerprint: string } | undefined;
      if (previous) return previous.fingerprint === fingerprint ? 'duplicate' : 'rejected';
      if(envelope.kind==='CONFIRMATION'){
        const p=envelope.payload;if(Object.keys(p).some(k=>!['blockId','outcome'].includes(k))||typeof p.blockId!=='string'||!/^[a-f0-9]{64}$/.test(p.blockId)||!['approved','denied'].includes(p.outcome as string))return 'rejected';
        const id=this.key(envelope),row=db.prepare('SELECT envelope,status FROM controls WHERE id=?').get(id) as {envelope:string|null;status:string}|undefined;
        if(!row)return 'deferred';
        if(row.status==='cancelled'||row.status==='quarantined')return 'rejected';
        if(!row.envelope)return 'deferred';
        let offer:InternalTaskEnvelope;
        try{
          const parsed:unknown=JSON.parse(row.envelope);
          if(!isInternalTaskEnvelope(parsed))return 'rejected';
          offer=parsed;
        }catch{return 'rejected';}
        if(offer.executionChatId!==envelope.executionChatId||offer.executionRootId!==envelope.executionRootId)return 'rejected';
        const old=db.prepare('SELECT outcome FROM worker_confirmations WHERE execution_id=? AND block_id=?').get(id,p.blockId) as {outcome:string}|undefined;
        if(old&&old.outcome!==p.outcome)return 'rejected';
        db.prepare('INSERT OR IGNORE INTO worker_confirmations(execution_id,block_id,outcome) VALUES(?,?,?)').run(id,p.blockId,p.outcome);
      } else if(envelope.kind==='RECEIPT'){
        const p=envelope.payload;if(Object.keys(p).some(k=>!['eventId','fingerprint'].includes(k))||!isInternalTaskId(p.eventId)||typeof p.fingerprint!=='string'||!/^([a-f0-9]{64})$/.test(p.fingerprint))return 'rejected';
        const deliveryId=JSON.stringify([envelope.sourceAppId,this.appId,p.eventId]);
        const row=(db.prepare('SELECT id,envelope,fingerprint FROM deliveries WHERE id=?').get(deliveryId)
          ?? db.prepare('SELECT id,envelope,fingerprint FROM deliveries WHERE event_id=? AND target_app=? AND fingerprint=?').get(p.eventId,envelope.sourceAppId,p.fingerprint)) as {id:string;envelope:string;fingerprint:string}|undefined;
        if(row){
          if(row.fingerprint!==p.fingerprint)return 'rejected';
          let original:InternalTaskEnvelope;
          try{
            const parsed:unknown=JSON.parse(row.envelope);
            if(!isInternalTaskEnvelope(parsed))return 'rejected';
            original=parsed;
          }catch{return 'rejected';}
          if(original.executionRootId!==envelope.executionRootId||original.executionChatId!==envelope.executionChatId||original.taskId!==envelope.taskId||original.parentTaskId!==envelope.parentTaskId||original.attempt!==envelope.attempt||original.planRevision!==envelope.planRevision)return 'rejected';
          db.prepare('UPDATE deliveries SET received_at=COALESCE(received_at,?) WHERE id=?').run(Date.now(),row.id);
        }
      } else if (envelope.kind === 'PRESENCE') {
        const p=envelope.payload;
        if(Object.keys(p).some(k=>!['online','running','capacity'].includes(k)) || typeof p.online!=='boolean'
          || !Number.isSafeInteger(p.running) || Number(p.running)<0 || !Number.isSafeInteger(p.capacity) || Number(p.capacity)<1) return 'rejected';
        const previous=db.prepare('SELECT seq,payload FROM worker_presence WHERE app_id=?').get(envelope.sourceAppId) as {seq:number;payload:string}|undefined;
        const payload=JSON.stringify(p);
        if(previous?.seq===envelope.seq && previous.payload!==payload) return 'rejected';
        const observedAt = internalSampleTime(envelope.seq * 60_000, Date.now(), PRESENCE_TTL_MS);
        if(observedAt !== undefined && (!previous || previous.seq<envelope.seq)) {db.prepare('INSERT INTO worker_presence(app_id,seq,received_at,payload) VALUES(?,?,?,?) ON CONFLICT(app_id) DO UPDATE SET seq=excluded.seq,received_at=excluded.received_at,payload=excluded.payload')
          .run(envelope.sourceAppId,envelope.seq,observedAt,payload);
        db.prepare("DELETE FROM worker_quarantine WHERE kind='presence' AND id=?").run(envelope.sourceAppId);}
      } else {
        const id = this.key(envelope), existing = db.prepare('SELECT * FROM controls WHERE id=?').get(id) as { root_id: string; chat_id: string; status: string; envelope: string | null } | undefined;
        if (existing && (existing.chat_id !== envelope.executionChatId || existing.root_id !== envelope.executionRootId)) return 'rejected';
        if (envelope.kind === 'OFFER' && existing?.envelope && existing.envelope !== JSON.stringify(envelope)) return 'rejected';
        if (!existing) db.prepare('INSERT INTO controls(id,source_app,chat_id,root_id,envelope,status) VALUES(?,?,?,?,?,?)')
          .run(id, envelope.sourceAppId, envelope.executionChatId, envelope.executionRootId, envelope.kind === 'OFFER' ? JSON.stringify(envelope) : null, envelope.kind === 'CANCEL' ? 'cancelled' : 'offered');
        else if (envelope.kind === 'CANCEL') {
          db.prepare("UPDATE controls SET status='cancelled',token=NULL,lease_until=0 WHERE id=?").run(id);
          db.prepare('INSERT OR IGNORE INTO worker_cancel_pending SELECT session_id FROM controls WHERE id=? AND session_id IS NOT NULL').run(id);
          db.prepare('DELETE FROM worker_active WHERE session_id IN (SELECT session_id FROM controls WHERE id=?)').run(id);
        }
        else if (!existing.envelope) db.prepare('UPDATE controls SET envelope=? WHERE id=?').run(JSON.stringify(envelope), id);
        // Atomic with first OFFER. A duplicate or a legacy row must never be upgraded by replay.
        if(envelope.kind==='OFFER'&&!existing?.envelope)db.prepare('INSERT OR IGNORE INTO worker_indexed_admissions(control_id) VALUES(?)').run(id);
        if(envelope.kind==='CANCEL'){
          const control=db.prepare('SELECT session_id FROM controls WHERE id=?').get(id) as {session_id:string|null};
          if(control.session_id===null){
            // CANCEL before OFFER (or before a claim) is proven no-start in the
            // same admission transaction; a user need not wait for a session
            // that will never exist to release the source's scheduling slot.
            const proof={reason:'never_started',workerGeneration:null,turnId:null};
            const stopped:InternalTaskEnvelope={...envelope,eventId:hash(`${id}:STOPPED`),kind:'STOPPED',seq:6,sourceAppId:this.appId,targetAppId:envelope.sourceAppId,payload:proof};
            db.prepare('INSERT OR IGNORE INTO worker_stopped(control_id,proof) VALUES(?,?)').run(id,JSON.stringify(proof));
            db.prepare('INSERT OR IGNORE INTO worker_reports(id,envelope) VALUES(?,?)').run(stopped.eventId,JSON.stringify(stopped));
          }
        }
      }
      db.prepare('INSERT INTO control_events(id,fingerprint) VALUES(?,?)').run(eventKey, fingerprint);
      return 'processed';
    });
  }
  hasProcessedControl(envelope: InternalTaskEnvelope, fingerprint: string): boolean {
    if (!isInternalTaskEnvelope(envelope) || envelope.targetAppId !== this.appId) return false;
    return this.store.use(db => (db.prepare('SELECT fingerprint FROM control_events WHERE id=?').get(internalTaskEventKey(envelope)) as { fingerprint: string } | undefined)?.fingerprint === fingerprint);
  }
  queueReceipt(envelope:InternalTaskEnvelope,fingerprint:string):void {
    if(!['OFFER','RESULT','CANCEL','ACK','STARTED','BLOCKED','RESUMED','USAGE','CONFIRMATION','STOPPED'].includes(envelope.kind))return;
    if(!isInternalTaskEnvelope(envelope)||envelope.targetAppId!==this.appId||envelope.sourceAppId===this.appId||internalTaskFingerprint(envelope)!==fingerprint)throw new Error('invalid_receipt_source');
    const eventId=hash(`receipt:${this.appId}:${envelope.sourceAppId}:${envelope.eventId}:${fingerprint}:${Math.floor(Date.now()/30_000)}`);
    const receipt:InternalTaskEnvelope={...envelope,eventId,kind:'RECEIPT',sourceAppId:this.appId,targetAppId:envelope.sourceAppId,payload:{eventId:envelope.eventId,fingerprint}};
    this.store.use(db=>{db.prepare('INSERT OR IGNORE INTO worker_reports(id,envelope) VALUES(?,?)').run(eventId,JSON.stringify(receipt));
      db.prepare('UPDATE worker_reports SET sent=0 WHERE id=?').run(eventId);});
  }
  confirmation(sessionId:string,blockId:string):'approved'|'denied'|undefined {
    const offer=this.sessionOffer(sessionId);if(!offer||this.isCancelled(sessionId))return undefined;
    return this.store.use(db=>(db.prepare('SELECT outcome FROM worker_confirmations WHERE execution_id=? AND block_id=?').get(this.key(offer),blockId) as {outcome:'approved'|'denied'}|undefined)?.outcome);
  }
  observedPeers():Array<{appId:string;presence:{observedAt:number;expiresAt:number;online:boolean;running:number;capacity:number}}>{
    return this.store.transaction(db=>{
      const rows=db.prepare("SELECT app_id,seq,received_at,payload FROM worker_presence WHERE NOT EXISTS (SELECT 1 FROM worker_quarantine q WHERE q.kind='presence' AND q.id=worker_presence.app_id)").all() as Array<{app_id:string;seq:number;received_at:number;payload:string}>;
      const output:Array<{appId:string;presence:{observedAt:number;expiresAt:number;online:boolean;running:number;capacity:number}}>=[];
      const now = Date.now();
      for (const r of rows) {
        try {
          const p = JSON.parse(r.payload);
          if (!p || typeof p !== 'object' || Array.isArray(p) || Object.keys(p).some(k => !['online','running','capacity'].includes(k))
            || !Number.isSafeInteger(r.received_at) || r.received_at < 0 || r.received_at > now
            || typeof p.online !== 'boolean' || !Number.isSafeInteger(p.running) || p.running < 0
            || !Number.isSafeInteger(p.capacity) || p.capacity < 1) throw new Error('invalid presence');
          // Also cap rows written by an older version at the sample time.
          const sample = internalSampleTime(r.seq * 60_000, now, PRESENCE_TTL_MS);
          if (sample === undefined) continue;
          const observedAt = Math.min(sample, r.received_at);
          if (observedAt + PRESENCE_TTL_MS > now) output.push({appId:r.app_id,presence:{...p,observedAt,expiresAt:observedAt+PRESENCE_TTL_MS}});
        } catch { db.prepare("INSERT OR IGNORE INTO worker_quarantine VALUES('presence',?,'corrupt_presence')").run(r.app_id); }
      }
      return output;
    });
  }
  queuePresence(targetAppId:string,chatId:string,rootId:string,running:number,capacity:number,now=Date.now()):void {
    const minute=Math.floor(now/60_000),eventId=hash(`presence:${this.appId}:${targetAppId}:${minute}`);
    const envelope:InternalTaskEnvelope={version:1,eventId,kind:'PRESENCE',taskId:'presence',parentTaskId:'presence',attempt:1,planRevision:1,seq:minute,
      sourceAppId:this.appId,targetAppId,executionChatId:chatId,executionRootId:rootId,payload:{online:true,running,capacity}};
    if(!isInternalTaskEnvelope(envelope))throw new Error('invalid_internal_presence');
    // Freeze the first load sample of this minute; retries must not rewrite it.
    this.store.use(db=>{db.prepare('INSERT OR IGNORE INTO worker_reports(id,envelope) VALUES(?,?)').run(eventId,JSON.stringify(envelope));});
  }
  claimOffers(now = Date.now(), limit = 16): InternalTaskWorkerClaim[] {
    return this.store.transaction(db => {
      this.restoreSlots(db);
      let occupied=Number((db.prepare('SELECT COUNT(*) AS n FROM worker_slots').get() as {n:number}).n);
      const capacity=this.options.capacity??1;
      const rows = db.prepare("SELECT id,envelope,session_id FROM controls WHERE status IN ('offered','starting') AND lease_until<=? AND NOT EXISTS (SELECT 1 FROM worker_stopped s WHERE s.control_id=controls.id) ORDER BY CASE status WHEN 'starting' THEN 0 ELSE 1 END,rowid LIMIT ?").all(now, limit) as Array<{ id: string; envelope: string; session_id: string | null }>;
      const claims:InternalTaskWorkerClaim[]=[];
      for(const row of rows){
        let envelope:InternalTaskEnvelope;try{envelope=JSON.parse(row.envelope);if(!isInternalTaskEnvelope(envelope)||envelope.kind!=='OFFER'||envelope.targetAppId!==this.appId)throw new Error('invalid offer');}
        catch{db.prepare("UPDATE controls SET status='quarantined',token=NULL,lease_until=0 WHERE id=?").run(row.id);db.prepare("INSERT OR IGNORE INTO worker_quarantine VALUES('control',?,'corrupt_offer')").run(row.id);continue;}
        const owned=db.prepare('SELECT session_id FROM worker_slots WHERE control_id=?').get(row.id) as {session_id:string}|undefined;
        if(!owned&&occupied>=capacity)continue;
        const token=randomUUID(),digest=hash(`${this.appId}:${row.id}`);
        const sessionId=row.session_id??`${digest.slice(0,8)}-${digest.slice(8,12)}-5${digest.slice(13,16)}-a${digest.slice(17,20)}-${digest.slice(20,32)}`;
        if(owned&&owned.session_id!==sessionId)throw new Error('internal_slot_session_conflict');
        if(!owned){db.prepare('INSERT INTO worker_slots(control_id,session_id) VALUES(?,?)').run(row.id,sessionId);occupied++;}
        db.prepare("UPDATE controls SET status='starting',token=?,lease_until=?,session_id=? WHERE id=?").run(token,now+120000,sessionId,row.id);
        claims.push({id:row.id,token,sessionId,envelope});
      }return claims;
    });
  }
  completeStart(claim: InternalTaskWorkerClaim, sessionId: string = claim.sessionId): boolean {
    if (!validId(sessionId) || sessionId !== claim.sessionId) throw new Error('internal worker must reuse reserved session identity');
    return this.store.transaction(db=>{const changed=Number(db.prepare("UPDATE controls SET status='started',session_id=?,token=NULL,lease_until=0 WHERE id=? AND token=? AND status='starting' AND NOT EXISTS (SELECT 1 FROM worker_stopped s WHERE s.control_id=controls.id)").run(sessionId,claim.id,claim.token).changes)===1;if(changed)db.prepare('INSERT OR IGNORE INTO worker_active(session_id) VALUES(?)').run(sessionId);return changed;});
  }
  /** Host recovery/report lookup, never a worker-supplied dispatch-root guess. */
  usesIndexedContinuations(sessionId:string):boolean {
    return this.store.use(db=>!!db.prepare('SELECT 1 FROM controls JOIN worker_indexed_admissions ON control_id=controls.id WHERE controls.session_id=?').get(sessionId));
  }
  sessionOffer(sessionId: string): InternalTaskEnvelope | undefined {
    return this.store.use(db => {
      const row = db.prepare('SELECT envelope FROM controls WHERE session_id=?').get(sessionId) as { envelope: string | null } | undefined;
      return row?.envelope ? JSON.parse(row.envelope) as InternalTaskEnvelope : undefined;
    });
  }
  startedExecutions(onError?:(sessionId:string,error:unknown)=>void):Array<{sessionId:string;offer:InternalTaskEnvelope}>{
    return this.store.use(db=>{
      const rows=db.prepare("SELECT controls.session_id,envelope FROM worker_active a CROSS JOIN controls ON controls.session_id=a.session_id WHERE controls.status='started'").all() as Array<{session_id:string;envelope:string}>;
      const result:Array<{sessionId:string;offer:InternalTaskEnvelope}>=[];
      for(const row of rows){try{const offer=JSON.parse(row.envelope);if(!isInternalTaskEnvelope(offer))throw new Error('corrupt_worker_offer');result.push({sessionId:row.session_id,offer});}catch(error){db.prepare("UPDATE controls SET status='quarantined' WHERE session_id=? AND status='started'").run(row.session_id);db.prepare('DELETE FROM worker_active WHERE session_id=?').run(row.session_id);db.prepare("INSERT OR IGNORE INTO worker_quarantine VALUES('session',?,'corrupt_started_offer')").run(row.session_id);onError?.(row.session_id,error);}}
      return result;
    });
  }
  queueReport(sessionId: string, kind: 'ACK' | 'STARTED' | 'RESULT', payload: InternalTaskEnvelope['payload']): void {
    this.queueWorkerReport(sessionId,kind,payload);
  }
  hasReport(sessionId: string, kind: 'ACK' | 'STARTED' | 'RESULT', variant = ''): boolean {
    return this.store.use(db => !!db.prepare('SELECT id FROM worker_reports WHERE id=?').get(hash(`${sessionId}:${kind}${variant}`)));
  }
  claimUsageCheckpoint(sessionId:string,now=Date.now()):boolean {
    return this.store.transaction(db=>{
      const row=db.prepare('SELECT last_at,checks FROM worker_usage_checks WHERE session_id=?').get(sessionId) as {last_at:number;checks:number}|undefined;
      if(row&&(row.checks>=4||now-row.last_at<60_000))return false;
      db.prepare('INSERT INTO worker_usage_checks(session_id,last_at,checks) VALUES(?,?,1) ON CONFLICT(session_id) DO UPDATE SET last_at=excluded.last_at,checks=worker_usage_checks.checks+1').run(sessionId,now);
      if((row?.checks??0)+1>=4)db.prepare('DELETE FROM worker_usage_pending WHERE session_id=?').run(sessionId);
      else db.prepare('UPDATE worker_usage_pending SET next_at=? WHERE session_id=?').run(now+60000,sessionId);return true;
    });
  }
  queueUsage(sessionId:string,summary:InternalHostUsageSummary):void {
    if(!validInternalHostUsageSummary(summary)||summary.sessionId!==sessionId)throw new Error('invalid_internal_usage_summary');
    this.queueWorkerReport(sessionId,'USAGE',{...summary},`:usage:${summary.snapshotAt}`,summary.snapshotAt);
  }
  queueHeartbeat(sessionId: string, now = Date.now()): void {
    const minute = Math.floor(now / 60_000);
    this.queueWorkerReport(sessionId,'HEARTBEAT',{observedAt:minute * 60_000},`:minute:${minute}`,minute + 4);
  }
  queueBlocked(sessionId: string, blockId: string, reason: 'credential_needed'|'confirmation_needed', request: Record<string,unknown>): void {
    this.queueWorkerReport(sessionId,'BLOCKED',{blockId,reason,request},`:block:${blockId}`);
  }
  queueResumed(sessionId: string, blockId: string): void {
    this.queueWorkerReport(sessionId,'RESUMED',{blockId},`:resume:${blockId}`);
  }
  queueOutputException(sessionId: string, code: string, detail?: string): void {
    this.queueWorkerReport(sessionId,'RESULT',{outcome:'failed',sideEffect:'unknown',
      evidence:['Host intercepted non-protocol internal worker output; no ordinary IM delivery occurred.'],
      output:{code,requiresReconciliation:true,...(detail?{detail}: {})}},':output-exception',4);
  }
  queueUnknownExecution(sessionId: string): void {
    this.queueWorkerReport(sessionId,'RESULT',{outcome:'failed',sideEffect:'unknown',
      evidence:[`Host could not establish a live unfinished worker for durable session ${sessionId}; no automatic replay was performed.`],
      output:{code:'internal_execution_uncertain',requiresReconciliation:true}},':recovery',4);
  }
  private queueWorkerReport(sessionId: string, kind: 'ACK' | 'STARTED' | 'RESULT' | 'HEARTBEAT' | 'BLOCKED' | 'RESUMED' | 'USAGE', payload: InternalTaskEnvelope['payload'], variant = '', explicitSeq?: number): void {
    const offer = this.sessionOffer(sessionId);
    if (!offer || (kind !== 'RESULT' && kind !== 'USAGE' && this.isCancelled(sessionId))) throw new Error('internal_worker_offer_unavailable');
    const eventId = hash(`${sessionId}:${kind}${variant}`), seq = explicitSeq ?? (kind === 'ACK' ? 1 : kind === 'STARTED' ? 2 : 3);
    const envelope: InternalTaskEnvelope = { ...offer, eventId, kind, seq, sourceAppId: this.appId,
      targetAppId: offer.sourceAppId, payload };
    const value = JSON.stringify(envelope);
    this.store.transaction(db => {
      const previous = db.prepare('SELECT envelope FROM worker_reports WHERE id=?').get(eventId) as { envelope: string } | undefined;
      if (previous && previous.envelope !== value) throw new Error('internal_worker_report_conflict');
      db.prepare('INSERT OR IGNORE INTO worker_reports(id,envelope) VALUES(?,?)').run(eventId, value);
      if(kind==='RESULT'){
        db.prepare('INSERT OR IGNORE INTO worker_terminal(session_id,completed_at) VALUES(?,?)').run(sessionId,Date.now());
        db.prepare('DELETE FROM worker_active WHERE session_id=?').run(sessionId);
        const usage=db.prepare('SELECT checks,last_at FROM worker_usage_checks WHERE session_id=?').get(sessionId) as {checks:number;last_at:number}|undefined;
        if(!usage||usage.checks<4)db.prepare('INSERT OR IGNORE INTO worker_usage_pending(session_id,next_at) VALUES(?,?)').run(sessionId,usage?usage.last_at+60000:0);
      }
    });
  }
  pendingReports():InternalTaskEnvelope[]{return this.store.transaction(db=>{
    const rows=db.prepare('SELECT id,envelope FROM worker_reports WHERE sent=0 ORDER BY rowid').all() as Array<{id:string;envelope:string}>;const output:InternalTaskEnvelope[]=[];
    const now = Date.now();
    for (const r of rows) {
      try {
        const report = JSON.parse(r.envelope);
        if (!isInternalTaskEnvelope(report) || report.sourceAppId !== this.appId) throw new Error('invalid report');
        if ((report.kind === 'PRESENCE' && internalSampleTime(report.seq * 60_000, now, PRESENCE_TTL_MS) === undefined)
          || (report.kind === 'HEARTBEAT' && heartbeatTime(report, now) === undefined)) {
          db.prepare('UPDATE worker_reports SET sent=3 WHERE id=?').run(r.id); // expired, never acknowledged
          continue;
        }
        output.push(report);
      } catch {
        db.prepare('UPDATE worker_reports SET sent=2 WHERE id=?').run(r.id);
        db.prepare("INSERT OR IGNORE INTO worker_quarantine VALUES('report',?,'corrupt_report')").run(r.id);
      }
    }
    return output;
  });}
  reportSent(eventId: string): void { this.store.use(db => { db.prepare('UPDATE worker_reports SET sent=1 WHERE id=?').run(eventId); }); }
  /** Occupancy is NOT a result/effect judgment. Unknown processes keep their
   * slot across restart; RESULT and CANCEL alone cannot release physical load. */
  private restoreSlots(db:DatabaseSyncLike,force=false):void{
    if(!force&&db.prepare("SELECT id FROM transport_migrations WHERE id='worker-slots-v1'").get())return;
    db.exec("INSERT OR IGNORE INTO worker_slots(control_id,session_id) SELECT id,session_id FROM controls WHERE session_id IS NOT NULL AND status IN ('starting','started','cancelled') AND NOT EXISTS (SELECT 1 FROM worker_stopped s WHERE s.control_id=controls.id)");
    db.prepare("INSERT OR IGNORE INTO transport_migrations(id) VALUES('worker-slots-v1')").run();
  }
  bindSlotExecution(sessionId:string,turnId:string,workerGeneration:number):void{
    if(!isInternalTaskId(turnId)||!Number.isSafeInteger(workerGeneration)||workerGeneration<1)throw new Error('invalid_internal_slot_executor');
    this.store.transaction(db=>{
      const row=db.prepare('SELECT worker_generation,turn_id FROM worker_slots WHERE session_id=?').get(sessionId) as {worker_generation:number|null;turn_id:string|null}|undefined;
      if(!row)throw new Error('internal_worker_slot_missing');
      // A native bind proves that a pending no-start assumption was overtaken.
      // Invalidate it atomically with binding; never erase a real stop proof.
      const pending=db.prepare('SELECT proof FROM worker_slot_stop_pending WHERE session_id=?').get(sessionId) as {proof:string}|undefined;
      if(pending){
        const prior=parseSlotStopProof(pending.proof);
        if(prior?.reason!=='never_started')throw new Error('internal_worker_slot_stopping');
        db.prepare('DELETE FROM worker_slot_stop_pending WHERE session_id=?').run(sessionId);
      }
      if(row.worker_generation!==null&&row.worker_generation>workerGeneration)throw new Error('stale_internal_slot_executor');
      if(row.worker_generation===workerGeneration && row.turn_id===turnId)return;
      if(db.prepare('SELECT 1 FROM worker_retired_turns WHERE session_id=? AND turn_id=? AND generation=?').get(sessionId,turnId,workerGeneration))throw new Error('stale_internal_slot_executor');
      if(row.worker_generation===workerGeneration && row.turn_id!==null){
        db.prepare('INSERT OR IGNORE INTO worker_retired_turns VALUES(?,?,?)').run(sessionId,row.turn_id,workerGeneration);
      }
      db.prepare('UPDATE worker_slots SET worker_generation=?,turn_id=? WHERE session_id=?').run(workerGeneration,turnId,sessionId);
    });
  }
  private get stopDirectory():string {
    return join(this.dataDir,'internal-task-stop-intents-v1',hash(this.appId));
  }
  // Only native terminal events have no other recovery source. Native closes
  // have a host receipt and unstarted cancellations remain pending in controls.
  // Persist the exact binding before the first SQLite write. A stale journal
  // can never create an execution or release a replacement worker.
  releaseSlot(sessionId:string,proof:InternalSlotStopProof):boolean {
    if(!validSlotStopProof(proof))throw new Error('invalid_internal_slot_stop_proof');
    if(proof.reason!=='native_terminal')return this.recordSlotStop(sessionId,proof);
    return this.stageTerminal(sessionId,proof);
  }
  // The callback can require inbox reads itself. Journal even before those
  // reads, and require the same policy to be provided on every recovery.
  observeTerminal(sessionId:string,turnId:string,workerGeneration:number,policy:TerminalPolicy):boolean {
    return this.stageTerminal(sessionId,{reason:'native_terminal',turnId,workerGeneration},policy);
  }
  private stageTerminal(sessionId:string,proof:InternalSlotStopProof,policy?:TerminalPolicy):boolean {
    if(!validId(sessionId)||!validSlotStopProof(proof))throw new Error('invalid_internal_slot_stop_proof');
    const payload=JSON.stringify({appId:this.appId,sessionId,proof,observed:!!policy});
    const dir=this.stopDirectory, path=join(dir,hash(payload)+'.json');
    mkdirSync(dir,{recursive:true,mode:0o700});
    atomicWriteFileSync(path,payload,{mode:0o600,durable:true,followTargetSymlink:false});
    // A false policy means the terminal is intentionally deferred (e.g. an
    // active confirmation block). Keep the durable journal so a later pump /
    // restart can re-evaluate it once the block resolves; deleting it here
    // would permanently lose the native-terminal intent and leak the slot.
    let released=false;
    if(!policy) released=this.recordSlotStop(sessionId,proof);
    else if(policy(sessionId,proof.turnId!,proof.workerGeneration!)) released=this.recordSlotStop(sessionId,proof);
    // Retire only on a confirmed release or when the slot is already gone;
    // a policy deferral with a live slot keeps the journal for replay.
    if(released||!this.slotExecution(sessionId))this.retireStopIntent(path);
    return released;
  }
  private retireStopIntent(path:string):void {
    try{unlinkSync(path);}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
  }
  private recordSlotStop(sessionId:string,proof:InternalSlotStopProof):boolean {
    const recorded=this.store.transaction(db=>{
      const row=db.prepare('SELECT s.control_id,s.worker_generation,s.turn_id,c.status FROM worker_slots s JOIN controls c ON c.id=s.control_id WHERE s.session_id=?').get(sessionId) as {control_id:string;worker_generation:number|null;turn_id:string|null;status:string}|undefined;
      if(!row)return false;
      if(proof.reason==='never_started'&&(row.worker_generation!==null||row.turn_id!==null||row.status!=='cancelled'))throw new Error('internal_slot_may_have_started');
      if(proof.reason!=='never_started'&&(row.worker_generation===null||row.worker_generation!==proof.workerGeneration||row.turn_id!==proof.turnId))throw new Error('stale_internal_slot_stop');
      const previous=db.prepare('SELECT proof FROM worker_slot_stop_pending WHERE session_id=?').get(sessionId) as {proof:string}|undefined;
      if(previous&&previous.proof!==JSON.stringify(proof)){
        // Upgrade a pre-fix stranded no-start intent only after the exact
        // generation and turn above have both been proven by the native stop.
        const prior=parseSlotStopProof(previous.proof);
        if(prior?.reason!=='never_started'||proof.reason==='never_started')throw new Error('conflicting_internal_slot_stop');
        db.prepare('DELETE FROM worker_slot_stop_pending WHERE session_id=?').run(sessionId);
      }
      db.prepare('INSERT OR IGNORE INTO worker_slot_stop_pending(session_id,control_id,proof) VALUES(?,?,?)').run(sessionId,row.control_id,JSON.stringify(proof));return true;
    });
    if(!recorded)return false;
    const finished=this.finishSlotStop(sessionId);
    if(!finished&&this.slotExecution(sessionId))throw new Error('internal_slot_stop_overtaken');
    return finished;
  }
  private finishSlotStop(sessionId:string):boolean{return this.store.transaction(db=>{
    const row=db.prepare('SELECT p.control_id,p.proof,s.worker_generation,s.turn_id,c.status,c.envelope FROM worker_slot_stop_pending p JOIN worker_slots s ON s.control_id=p.control_id AND s.session_id=p.session_id JOIN controls c ON c.id=s.control_id WHERE p.session_id=?').get(sessionId) as {control_id:string;proof:string;worker_generation:number|null;turn_id:string|null;status:string;envelope:string}|undefined;
    if(!row)return false;const proof:unknown=JSON.parse(row.proof);
    if(!validSlotStopProof(proof))throw new Error('corrupt_internal_slot_stop_proof');
    if(proof.reason==='never_started'&&(row.worker_generation!==null||row.turn_id!==null||row.status!=='cancelled')){
      db.prepare('DELETE FROM worker_slot_stop_pending WHERE session_id=?').run(sessionId);
      return false;
    }
    if(proof.reason!=='never_started'&&(row.worker_generation===null||row.worker_generation!==proof.workerGeneration||row.turn_id!==proof.turnId))throw new Error('stale_internal_slot_stop');
    const offer=JSON.parse(row.envelope) as InternalTaskEnvelope;if(!isInternalTaskEnvelope(offer)||offer.kind!=='OFFER')throw new Error('corrupt_internal_slot_offer');
    const envelope:InternalTaskEnvelope={...offer,eventId:hash(`${row.control_id}:STOPPED`),kind:'STOPPED',seq:6,sourceAppId:this.appId,targetAppId:offer.sourceAppId,payload:{...proof}};
    db.prepare('INSERT OR IGNORE INTO worker_stopped(control_id,proof) VALUES(?,?)').run(row.control_id,row.proof);
    db.prepare('INSERT OR IGNORE INTO worker_reports(id,envelope) VALUES(?,?)').run(envelope.eventId,JSON.stringify(envelope));
    db.prepare("UPDATE controls SET status='stopped',token=NULL,lease_until=0 WHERE id=? AND status IN ('offered','starting')").run(row.control_id);
    db.prepare('DELETE FROM worker_active WHERE session_id=?').run(sessionId);
    db.prepare('DELETE FROM worker_retired_turns WHERE session_id=?').run(sessionId);
    db.prepare('DELETE FROM worker_slots WHERE control_id=?').run(row.control_id);
    db.prepare('DELETE FROM worker_slot_stop_pending WHERE session_id=?').run(sessionId);return true;
  });}
  recoverSlotStops(onError:(error:unknown)=>void=()=>{},policy?:TerminalPolicy):void{
    const pending=this.store.use(db=>db.prepare('SELECT session_id FROM worker_slot_stop_pending').all() as Array<{session_id:string}>);
    for(const row of pending){try{this.finishSlotStop(row.session_id);}catch(error){onError(error);}}
    const dir=this.stopDirectory;
    let files:string[];
    try{files=readdirSync(dir);}catch(error){
      if((error as NodeJS.ErrnoException).code!=='ENOENT')onError(error);
      return;
    }
    for(const name of files){
      if(!/^[a-f0-9]{64}\.json$/.test(name))continue;
      const path=join(dir,name);
      try{
        const raw=readBoundedStopIntent(path);
        const record=JSON.parse(raw) as {appId:string;sessionId:string;proof:InternalSlotStopProof;observed:boolean};
        const {sessionId,proof}=record;
        if(hash(raw)+'.json'!==name||record.appId!==this.appId||!validId(sessionId)||typeof record.observed!=='boolean'
            ||!validSlotStopProof(proof)||proof.reason!=='native_terminal')throw new Error('corrupt_internal_stop_intent');
        const live=this.slotExecution(sessionId);
        if(live&&live.workerGeneration===proof.workerGeneration&&live.turnId===proof.turnId){
          if(record.observed&&!policy)continue; // no policy to decide; keep for a later pass
          const allowed=!record.observed||policy!(sessionId,proof.turnId!,proof.workerGeneration!);
          if(!allowed){
            // Policy still defers (e.g. active confirmation block): retain the
            // journal so a later pump/restart can re-evaluate, instead of
            // losing the terminal intent and leaking the slot.
            continue;
          }
          const done=this.recordSlotStop(sessionId,proof);
          if(done||!this.slotExecution(sessionId))this.retireStopIntent(path);
          // If not done and the slot is still live, recordSlotStop throws
          // overtaken; otherwise keep the journal for retry.
        }else{
          // Slot gone or now bound to a different generation/turn: this old
          // terminal can never release the current slot; safe to retire.
          this.retireStopIntent(path);
        }
      }catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')onError(error);}
    }
  }
  hasNativeClose(sessionId: string, workerGeneration: number, turnId: string): boolean {
    const offer = this.sessionOffer(sessionId);
    if (!offer || !isInternalTaskEnvelope(offer) || offer.kind !== 'OFFER' || offer.targetAppId !== this.appId) return false;
    return hasInternalNativeClose(this.dataDir, this.appId, sessionId, { eventId: offer.eventId, workerGeneration, turnId });
  }
  slotExecution(sessionId:string):{workerGeneration:number|null;turnId:string|null}|undefined{return this.store.use(db=>{
    const r=db.prepare('SELECT worker_generation,turn_id FROM worker_slots WHERE session_id=?').get(sessionId) as {worker_generation:number|null;turn_id:string|null}|undefined;
    return r?{workerGeneration:r.worker_generation,turnId:r.turn_id}:undefined;
  });}
  /** Durable host-verified native-terminal evidence for one exact executor
   * binding. Sources are the stop-pending row and the write-ahead stop-intent
   * journal, both written only from a verified native terminal callback. This
   * never reads in-memory turn state and never synthesizes a proof; restart
   * convergence uses it to distinguish a real terminal edge from an unknown
   * process so it can release a slot without emitting a fabricated STOPPED. */
  findDurableTerminalProof(sessionId:string,turnId?:string,workerGeneration?:number):InternalSlotStopProof|undefined{
    const current=this.slotExecution(sessionId);
    const wantedTurn=turnId??current?.turnId;
    const wantedGeneration=workerGeneration??current?.workerGeneration;
    if(!validId(sessionId)||typeof wantedTurn!=='string'||!wantedTurn
      ||typeof wantedGeneration!=='number'||!Number.isSafeInteger(wantedGeneration)||wantedGeneration<1)return undefined;
    const turn:string=wantedTurn,generation:number=wantedGeneration;
    const pending=this.store.use(db=>(db.prepare('SELECT proof FROM worker_slot_stop_pending WHERE session_id=?').get(sessionId) as {proof:string}|undefined)?.proof);
    const pendingProof=pending?parseSlotStopProof(pending):undefined;
    if(pendingProof?.reason==='native_terminal'&&pendingProof.turnId===turn&&pendingProof.workerGeneration===generation)return pendingProof;
    let files:string[];
    try{files=readdirSync(this.stopDirectory);}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return undefined;throw error;}
    for(const name of files){
      if(!/^[a-f0-9]{64}\.json$/.test(name))continue;
      const path=join(this.stopDirectory,name);
      try{
        const raw=readBoundedStopIntent(path);
        if(hash(raw)+'.json'!==name)continue;
        const record=JSON.parse(raw) as {appId?:string;sessionId?:string;proof?:unknown};
        if(record.appId!==this.appId||record.sessionId!==sessionId)continue;
        if(validSlotStopProof(record.proof)&&record.proof.reason==='native_terminal'
          &&record.proof.turnId===turn&&record.proof.workerGeneration===generation)return record.proof;
      }catch{/* A torn/partial journal is ignored; the pending row or next pass owns it. */}
    }
    return undefined;
  }
  deferCancellation(sessionId:string,reason:string,now=Date.now()):void{this.store.transaction(db=>{
    // A late timeout must not recreate retry state after a different process
    // committed STOPPED and consumed the cancellation.
    if(db.prepare('SELECT 1 FROM worker_cancel_handled WHERE session_id=?').get(sessionId)
        &&this.stoppedCancellation(db,sessionId))return;
    const old=db.prepare('SELECT attempts FROM worker_cancel_reconcile WHERE session_id=?').get(sessionId) as {attempts:number}|undefined;
    const attempts=(old?.attempts??0)+1,next=now+Math.min(300000,60000*attempts);
    db.prepare('INSERT INTO worker_cancel_reconcile(session_id,next_at,attempts,reason) VALUES(?,?,?,?) ON CONFLICT(session_id) DO UPDATE SET next_at=excluded.next_at,attempts=excluded.attempts,reason=excluded.reason').run(sessionId,next,attempts,reason);
  });}
  cancellationReconciliation(sessionId:string):{nextAt:number;attempts:number;reason:string}|undefined{return this.store.use(db=>{
    const r=db.prepare('SELECT next_at,attempts,reason FROM worker_cancel_reconcile WHERE session_id=?').get(sessionId) as {next_at:number;attempts:number;reason:string}|undefined;
    return r?{nextAt:r.next_at,attempts:r.attempts,reason:r.reason}:undefined;
  });}
  occupiedSlots():number{return this.store.use(db=>Number((db.prepare('SELECT COUNT(*) AS n FROM worker_slots').get() as {n:number}).n));}
  private activeRecoveryAt=0;
  recoverActiveIndexes(now=Date.now()):void {
    if(now<this.activeRecoveryAt)return;
    this.store.transaction(db=>{
      this.restoreSlots(db,true);
      // A pre-fix "handled" marker may predate a successful native bind.
      // Repair it in the same transaction that reconstructs pending work.
      db.exec(`DELETE FROM worker_cancel_handled WHERE session_id IN (
        SELECT s.session_id FROM worker_slots s JOIN controls c ON c.id=s.control_id
        WHERE c.status='cancelled' AND NOT EXISTS (
          SELECT 1 FROM worker_stopped w WHERE w.control_id=c.id))`);

      db.exec("DELETE FROM worker_active; INSERT OR IGNORE INTO worker_active SELECT session_id FROM controls WHERE status='started' AND NOT EXISTS (SELECT 1 FROM worker_terminal t WHERE t.session_id=controls.session_id); DELETE FROM worker_cancel_pending; INSERT OR IGNORE INTO worker_cancel_pending SELECT session_id FROM controls WHERE status='cancelled' AND session_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM worker_cancel_handled h WHERE h.session_id=controls.session_id); DELETE FROM worker_usage_pending; INSERT OR IGNORE INTO worker_usage_pending SELECT t.session_id,COALESCE(u.last_at+60000,0) FROM worker_terminal t LEFT JOIN worker_usage_checks u ON u.session_id=t.session_id WHERE u.session_id IS NULL OR u.checks<4;");
    });this.activeRecoveryAt=now+300_000;
  }
  // Only a committed STOPPED proof with no live slot permits cleanup
  // after restart. Recheck it transactionally when consuming cancellation.
  private stoppedCancellation(db:DatabaseSyncLike,sessionId:string):boolean {
    return !!db.prepare(`SELECT 1 FROM controls c JOIN worker_stopped w ON w.control_id=c.id
      WHERE c.session_id=? AND c.status='cancelled'
        AND NOT EXISTS (SELECT 1 FROM worker_slots s WHERE s.session_id=c.session_id)`).get(sessionId);
  }
  hasStoppedCancellation(sessionId:string):boolean {
    return this.store.use(db=>this.stoppedCancellation(db,sessionId));
  }
  settleStoppedCancellation(sessionId:string):boolean {
    return this.store.transaction(db=>{
      if(!this.stoppedCancellation(db,sessionId))return false;
      db.prepare('INSERT OR IGNORE INTO worker_cancel_handled(session_id) VALUES(?)').run(sessionId);
      db.prepare('DELETE FROM worker_cancel_pending WHERE session_id=?').run(sessionId);
      db.prepare('DELETE FROM worker_cancel_reconcile WHERE session_id=?').run(sessionId);
      return true;
    });
  }
  pendingCancelledSessions(now=Date.now()):string[]{return this.store.use(db=>(db.prepare("SELECT p.session_id FROM worker_cancel_pending p LEFT JOIN worker_cancel_reconcile r ON r.session_id=p.session_id WHERE r.next_at IS NULL OR r.next_at<=?").all(now) as Array<{session_id:string}>).map(r=>r.session_id));}
  cancellationHandled(sessionId:string):void {
    if(!this.settleStoppedCancellation(sessionId))this.deferCancellation(sessionId,'stop_not_proven');
  }
  dueUsageSessions(now=Date.now()):string[]{return this.store.use(db=>(db.prepare('SELECT session_id FROM worker_usage_pending WHERE next_at<=?').all(now) as Array<{session_id:string}>).map(r=>r.session_id));}
  nextWorkAt(now=Date.now()):number|undefined{return this.store.use(db=>{
    const due:number[]=[];
    const offer=db.prepare("SELECT MIN(lease_until) AS at FROM controls WHERE status IN ('offered','starting') AND NOT EXISTS (SELECT 1 FROM worker_stopped s WHERE s.control_id=controls.id)").get() as {at:number|null};if(offer.at!==null)due.push(offer.at);
    if(db.prepare('SELECT 1 FROM worker_reports WHERE sent=0 LIMIT 1').get())due.push(now);
    const cancellation=db.prepare('SELECT MIN(COALESCE(r.next_at,0)) AS at FROM worker_cancel_pending p LEFT JOIN worker_cancel_reconcile r ON r.session_id=p.session_id').get() as {at:number|null};if(cancellation.at!==null)due.push(Math.max(now,cancellation.at));
    if(db.prepare("SELECT 1 FROM worker_active LIMIT 1").get())due.push((Math.floor(now/60000)+1)*60000);
    const usage=db.prepare('SELECT MIN(next_at) AS at FROM worker_usage_pending').get() as {at:number|null};if(usage.at!==null)due.push(usage.at);
    return due.length?Math.min(...due):undefined;
  });}
  isCancelled(sessionId:string):boolean{return this.store.use(db=>!!db.prepare("SELECT 1 FROM controls WHERE session_id=? AND status='cancelled'").get(sessionId));}
  cancelledSessions(): string[] {
    return this.store.use(db => (db.prepare("SELECT session_id FROM controls WHERE status='cancelled' AND session_id IS NOT NULL").all() as Array<{ session_id: string }>).map(row => row.session_id));
  }
}

/** Host launch classification reads durable inbox state without creating a new
 * store for ordinary apps. Corruption is an error, never proof of ordinary work. */
export function hasInternalTaskWorkerSession(dataDir: string, appId: string, sessionId: string): boolean {
  if (!validId(appId)) throw new Error('invalid_internal_execution_lookup');
  if (!existsSync(join(dataDir, 'internal-task-transport-v1', `${hash(appId)}.sqlite`))) return false;
  if (!validId(sessionId)) throw new Error('invalid_internal_execution_lookup');
  return new InternalTaskWorkerInbox(dataDir, appId).sessionOffer(sessionId) !== undefined;
}

/** Read-only discovery: a usage query must not create an empty worker database. */
export function readInternalWorkerBindings(dataDir:string,appId:string,sourceAppId:string,parentTaskId:string):Array<{sessionId:string;status:string;offer:InternalTaskEnvelope}> {
 if(!validId(appId)||!validId(sourceAppId)||!validId(parentTaskId))throw new Error('invalid_internal_execution_lookup');
 const path=join(dataDir,'internal-task-transport-v1',`${hash(appId)}.sqlite`);
 if(!existsSync(path))return [];
 const db=openDatabaseSyncOrThrow(path,{readOnly:true});
 try{
  db.exec('PRAGMA busy_timeout=5000;');
  const rows=db.prepare('SELECT session_id,status,envelope FROM controls WHERE source_app=? AND session_id IS NOT NULL AND envelope IS NOT NULL').all(sourceAppId) as Array<{session_id:string;status:string;envelope:string}>;
  const bindings:Array<{sessionId:string;status:string;offer:InternalTaskEnvelope}>=[];
  for(const r of rows){
   try{
    const offer:unknown=JSON.parse(r.envelope);
    if(isInternalTaskEnvelope(offer)&&offer.parentTaskId===parentTaskId)bindings.push({sessionId:r.session_id,status:r.status,offer});
   }catch{/* skip corrupt control row */}
  }
  return bindings;
 } finally { db.close(); }
}
