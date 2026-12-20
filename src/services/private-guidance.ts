import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseDashboardUploads, type DashboardUpload } from '../core/dashboard-images.js';
import { logger } from '../utils/logger.js';
import type { FrozenSessionReplyTarget, Session } from '../types.js';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { guidanceDispatchTurnId } from '../utils/duty-turn.js';
import { guidanceReceipt } from '../utils/duty-steering.js';
import { canonicalDutyPublicationTarget, dutyPublicationTextHash, dutyPublicationUuid } from './duty-publication.js';

export interface GuidancePublicationAttempt {
  uuid: string;
  textHash: string;
  target?: FrozenSessionReplyTarget;
  startedAt: number;
  source: 'agent' | 'operator';
}

export interface GuidanceTurn {
  id: string;
  input: string;
  images?: Array<{ name: string; mimeType: string }>; // Older image-only records.
  attachments?: Array<{ name: string; mimeType: string }>;
  answer: string;
  draft: string;
  state?: 'pending' | 'running' | 'failed' | 'guided';
  published?: string;
  publishedBy?: 'agent' | 'operator';
  publicationAttempt?: GuidancePublicationAttempt;
  /** Legacy attempt records only carried this timestamp. New writes mirror the
   *  same first-attempt time kept in publicationAttempt. */
  publishStartedAt?: number;
  askedAt?: number;
  answeredAt?: number;
  history?: boolean;
  allowPublish?: boolean;
  dispatchTurnId?: string;
  steerSuccessorTurnId?: string;
  target?: FrozenSessionReplyTarget;
}

export interface GuidanceMessage {
  role: 'user' | 'assistant';
  text: string;
}

interface TopicContext {
  question: string;
  topicUrl?: string;
}

interface RecordData extends TopicContext {
  turns: GuidanceTurn[];
  revision: string;
  error?: string;
  pending?: string;
  pendingHistoryAt?: number;
  failedInput?: { text: string; history: boolean };
}

export interface GuidanceView extends RecordData {
  title: string;
  busy: boolean;
  canAgentPublish?: boolean;
  active?: { question: string; queued?: number; target?: string; replyDestination?: 'dashboard' | 'feishu' };
  conversation?: GuidanceMessage[];
  conversationError?: string;
}

export interface GuidanceIo {
  context(): Promise<TopicContext>;
  generate(prompt: string, attachments: DashboardUpload[] | undefined, allowPublish: true | undefined, dispatchTurnId: string): Promise<{ answer: string; draft: string; guided?: boolean; waiting?: boolean; target?: FrozenSessionReplyTarget }>;
  publish(draft: string, id: string, target: FrozenSessionReplyTarget | undefined, beforeWrite: () => void): Promise<string>;
  conversation(): Promise<GuidanceMessage[]>;
}

const publishing = new Set<string>();
const generating = new Set<string>();
/** Process-local proof that a running record still has a late-outcome owner.
 * A fresh daemon deliberately does not inherit this set. */
const awaitingLateOutcome = new Set<string>();
class GuidanceAlreadyPublishedError extends Error {}
type GuidanceSessionKey = Pick<Session, 'larkAppId' | 'sessionId'>;

function guidanceRecordPath(dir: string, session: GuidanceSessionKey): string {
  const key = createHash('sha256').update(JSON.stringify([session.larkAppId, session.sessionId])).digest('hex');
  return join(dir, 'duty-sessions', key);
}

export function readGuidanceTurns(dir: string, session: GuidanceSessionKey): readonly GuidanceTurn[] {
  const file = guidanceRecordPath(dir, session) + '.json';
  if (!existsSync(file)) return [];
  const record: RecordData = JSON.parse(readFileSync(file, 'utf8'));
  return record.turns;
}

export function readGuidanceImage(dir: string, session: Session, turnId: string, index: string) {
  const base = guidanceRecordPath(dir, session);
  if (!/^[0-9a-f-]{36}$/.test(turnId) || !/^\d$/.test(index) || !existsSync(base + '.json')) return;
  const record: RecordData = JSON.parse(readFileSync(base + '.json', 'utf8'));
  const turn = record.turns.find(t => t.id === turnId);
  const image = (turn?.attachments ?? turn?.images)?.[Number(index)];
  if (image) return { name: image.name, mimeType: image.mimeType, bytes: readFileSync(join(base, turnId, index)) };
}

function updateGuidanceRecord(
  dir: string,
  session: Session,
  update: (record: RecordData) => boolean,
): boolean {
  const file = guidanceRecordPath(dir, session) + '.json';
  if (!existsSync(file)) return false;
  const record = JSON.parse(readFileSync(file, 'utf8')) as RecordData;
  if (!update(record)) return false;
  record.revision = randomUUID();
  atomicWriteFileSync(file, JSON.stringify(record), { mode: 0o600 });
  return true;
}

function updateDispatchedTurn(
  dir: string,
  session: Session,
  dispatchTurnId: string,
  update: (turn: GuidanceTurn) => boolean,
): boolean {
  return updateGuidanceRecord(dir, session, record => {
    const turn = record.turns.find(candidate => candidate.dispatchTurnId === dispatchTurnId);
    return !!turn && update(turn);
  });
}

export function parseGuidanceDraftContent(raw: string): { answer: string; draft: string } {
  const text = raw.trim();
  try {
    const parsed = JSON.parse(text.replace(/^\x60\x60\x60(?:json)?\s*|\s*\x60\x60\x60$/g, ''));
    if (typeof parsed.answer === 'string' && typeof parsed.draft === 'string') {
      return { answer: parsed.answer.trim(), draft: parsed.draft.trim() };
    }
  } catch { /* Unstructured replies stay private until a draft is available. */ }
  return { answer: text, draft: '' };
}

function applyLateFinal(turn: GuidanceTurn, content: string): void {
  // A recovered failure is provisional when the worker still owns a live turn:
  // a later real final is stronger evidence. Never overwrite a success/guided
  // terminal with a duplicate final.
  if (turn.answeredAt !== undefined && turn.state !== 'failed') return;
  const answeredAt = Date.now();
  if (content === guidanceReceipt(turn.dispatchTurnId!)) {
    Object.assign(turn, { answer: '', draft: '', state: 'guided' as const, answeredAt });
  } else {
    const result = turn.history ? { answer: content.trim(), draft: '' } : parseGuidanceDraftContent(content);
    Object.assign(turn, result, { answeredAt });
    if (result.answer || result.draft) delete turn.state;
    else turn.state = 'failed';
  }
  awaitingLateOutcome.delete(turn.id);
}

function applyLateFailure(turn: GuidanceTurn): void {
  if (turn.answeredAt !== undefined && turn.state !== 'failed') return;
  turn.state = 'failed';
  turn.answeredAt = Date.now();
  awaitingLateOutcome.delete(turn.id);
}

/** Persist a final whose synchronous HTTP waiter has already timed out. The
 * worker still owns the exact duty turn; a late final is not an IM fallback. */
export function recordLateGuidanceFinal(dir: string, session: Session, dispatchTurnId: string, content: string): boolean {
  return updateDispatchedTurn(dir, session, dispatchTurnId, turn => {
    applyLateFinal(turn, content);
    return true;
  });
}

export function recordLateGuidanceFailure(dir: string, session: Session, dispatchTurnId: string): boolean {
  return updateDispatchedTurn(dir, session, dispatchTurnId, turn => {
    applyLateFailure(turn);
    return true;
  });
}

export function recordGuidanceReplyTarget(
  dir: string, session: Session, dispatchTurnId: string, target: FrozenSessionReplyTarget,
): boolean {
  return updateDispatchedTurn(dir, session, dispatchTurnId, turn => {
    if (turn.target && JSON.stringify(canonicalDutyPublicationTarget(turn.target))
      !== JSON.stringify(canonicalDutyPublicationTarget(target))) {
      throw new Error('后台轮次的回复目标已发生变化');
    }
    turn.target = target;
    return true;
  });
}

export function recordGuidanceSteerSuccessor(
  dir: string, session: Session, dispatchTurnId: string, successorTurnId: string,
): boolean {
  return updateDispatchedTurn(dir, session, dispatchTurnId, turn => {
    if (turn.steerSuccessorTurnId && turn.steerSuccessorTurnId !== successorTurnId) {
      throw new Error('后台轮次的 steer successor 已发生变化');
    }
    turn.steerSuccessorTurnId = successorTurnId;
    return true;
  });
}

export function recordSteeredGuidanceFinal(
  dir: string, session: Session, successorTurnId: string, content: string,
): boolean {
  return updateGuidanceRecord(dir, session, record => {
    const parked = record.turns.filter(turn => turn.steerSuccessorTurnId === successorTurnId);
    if (!parked.length) return false;
    for (const turn of parked) applyLateFinal(turn, content);
    return true;
  });
}

export function recordSteeredGuidanceFailure(
  dir: string, session: Session, successorTurnId: string,
): boolean {
  return updateGuidanceRecord(dir, session, record => {
    const parked = record.turns.filter(turn => turn.steerSuccessorTurnId === successorTurnId);
    if (!parked.length) return false;
    for (const turn of parked) applyLateFailure(turn);
    return true;
  });
}


interface PublicationAttemptInput {
  uuid: string;
  textHash: string;
  target?: FrozenSessionReplyTarget;
  source: 'agent' | 'operator';
}

function samePublicationAttempt(turn: GuidanceTurn, input: PublicationAttemptInput): boolean {
  const attempt = turn.publicationAttempt;
  return !attempt || (attempt.uuid === input.uuid && attempt.textHash === input.textHash
    && JSON.stringify(canonicalDutyPublicationTarget(attempt.target))
      === JSON.stringify(canonicalDutyPublicationTarget(input.target)));
}

function ensurePublicationAttempt(turn: GuidanceTurn, input: PublicationAttemptInput, now = Date.now()): void {
  if (turn.published) throw new GuidanceAlreadyPublishedError();
  if (!samePublicationAttempt(turn, input)) throw new Error('本轮已有一次不同的发布尝试，请先到原会话核对');
  const startedAt = turn.publicationAttempt?.startedAt ?? turn.publishStartedAt;
  if (startedAt !== undefined && now - startedAt >= 60 * 60 * 1000) {
    throw new Error('上次发送缺少回执，已超过飞书去重时限。请先到原会话核对投递结果。');
  }
  const firstStartedAt = startedAt ?? now;
  turn.publicationAttempt ??= { ...input, startedAt: firstStartedAt };
  turn.publishStartedAt = firstStartedAt;
}

/** Authenticated write-ahead record before the agent's provider effect. */
export function recordAgentGuidancePublicationAttempt(
  dir: string,
  session: Session,
  dispatchTurnId: string,
  input: PublicationAttemptInput,
): { found: boolean; published?: string } {
  let published: string | undefined;
  const found = updateDispatchedTurn(dir, session, dispatchTurnId, turn => {
    if (!turn.history || turn.allowPublish !== true) throw new Error('本轮没有代发授权');
    if (!turn.target) throw new Error('本轮的原回复目标尚未冻结，无法代发');
    const boundInput = { ...input, target: turn.target };
    if (turn.published) {
      if (turn.publicationAttempt?.uuid !== boundInput.uuid) throw new Error('本轮已有不同的发布结果，请先到原会话核对');
      published = turn.published;
      return true;
    }
    ensurePublicationAttempt(turn, boundInput);
    return true;
  });
  return { found, published };
}

/** Bind the provider receipt from an agent-authorized `botmux send` back to
 * the exact dashboard record. Only a persisted allowPublish turn may use it. */
export function recordAgentGuidancePublication(
  dir: string,
  session: Session,
  dispatchTurnId: string,
  messageId: string,
  publicationUuid: string,
): boolean {
  if (!/^om_[A-Za-z0-9_-]+$/.test(messageId)) throw new Error('代发回执格式无效');
  return updateDispatchedTurn(dir, session, dispatchTurnId, turn => {
    if (!turn.history || turn.allowPublish !== true) throw new Error('本轮没有代发授权');
    if (turn.publicationAttempt?.uuid !== publicationUuid) throw new Error('代发回执与写前记录不匹配');
    if (turn.published) return true;
    turn.published = messageId;
    turn.publishedBy = 'agent';
    turn.publishStartedAt = turn.publicationAttempt.startedAt;
    return true;
  });
}

export async function privateGuidance(dir: string, session: Session, input: unknown, io: GuidanceIo): Promise<GuidanceView> {
  const body = input as Partial<Record<'op'|'text'|'revision'|'turnId'|'images'|'attachments'|'allowPublish', unknown>> | null;
  if (!body || !['open', 'inspect', 'ask', 'publish', 'append', 'publish-answer'].includes(String(body.op))) throw new Error('操作无效');
  const base = guidanceRecordPath(dir, session);
  const folder = join(dir, 'duty-sessions');
  const file = base + '.json';
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const read = (): RecordData => JSON.parse(readFileSync(file, 'utf8'));
  const save = (data: RecordData) => atomicWriteFileSync(file, JSON.stringify(data), { mode: 0o600 });
  if (!existsSync(file)) {
    const context = await io.context();
    if (!existsSync(file)) save({ ...context, turns: [], revision: randomUUID() });
  }
  const record = read();
  let recovered = false;
  if (record.pending || record.failedInput) {
    const pending = record.pending ? { text: record.pending, history: record.pendingHistoryAt !== undefined } : record.failedInput!;
    record.turns.push({ id: randomUUID(), input: pending.text, history: pending.history,
      askedAt: record.pendingHistoryAt ?? Date.now(), answer: '', draft: '', state: 'failed' });
    delete record.pending;
    delete record.pendingHistoryAt;
    delete record.failedInput;
    delete record.error;
    recovered = true;
  }
  for (const turn of record.turns) {
    if (turn.state === 'pending' && !generating.has(turn.id)) { turn.state = 'failed'; recovered = true; }
    if (turn.state === 'running' && !awaitingLateOutcome.has(turn.id)) {
      // A fresh process has no late-outcome owner. Expose a terminal failure
      // instead of an infinite spinner; a recovered real final may still win.
      turn.state = 'failed';
      turn.answeredAt = Date.now();
      recovered = true;
    }
  }
  if (recovered) { record.revision = randomUUID(); save(record); }
  const view = (): GuidanceView => {
    const current = read();
    return { ...current, title: session.title || session.chatId,
      busy: publishing.has(file) || current.turns.some(t => t.state === 'pending' || t.state === 'running') };
  };
  if (body.op === 'inspect') {
    const current = view();
    try { current.conversation = await io.conversation(); }
    catch { current.conversationError = '暂时无法读取原 AI 对话，可点击刷新重试。'; }
    return current;
  }
  if (body.op === 'open') return view();
  if (publishing.has(file) || body.revision !== record.revision
    || (body.op !== 'append' && record.turns.some(t => t.state === 'pending' || t.state === 'running'))) throw new Error('会话已更新，请刷新后重试');
  if (body.op === 'publish' || body.op === 'publish-answer') {
    const selected = body.op === 'publish-answer';
    const turn = selected ? record.turns.find(t => t.history && t.id === body.turnId) : record.turns.at(-1);
    const content = selected ? turn?.answer : turn?.draft;
    if (!turn || !content?.trim()) throw new Error('找不到可发送的回答');
    if (turn.published) return view();
    publishing.add(file);
    try {
      const publishId = turn.dispatchTurnId && session.larkAppId
        ? dutyPublicationUuid(session.larkAppId, session.sessionId, turn.dispatchTurnId, turn.target, content)
        : turn.id;
      const receipt = await io.publish(content, publishId, turn.target, () => {
        const latest = read();
        const current = latest.turns.find(candidate => candidate.id === turn.id);
        if (!current) throw new Error('找不到可发送的回答');
        ensurePublicationAttempt(current, {
          uuid: publishId, textHash: dutyPublicationTextHash(content), target: turn.target, source: 'operator',
        });
        // A failed provider attempt may be retried with the same dashboard
        // revision. Only a confirmed receipt advances the conversation revision.
        save(latest);
      });
      const latest = read();
      const current = latest.turns.find(candidate => candidate.id === turn.id);
      if (!current) throw new Error('找不到可发送的回答');
      if (!current.published) {
        current.published = receipt;
        current.publishedBy = 'operator';
      }
      latest.revision = randomUUID();
      save(latest);
    } catch (error) {
      if (error instanceof GuidanceAlreadyPublishedError) return view();
      throw error;
    } finally { publishing.delete(file); }
    return view();
  }
  if (body.allowPublish !== undefined && (body.op !== 'append' || body.allowPublish !== true || typeof body.text !== 'string' || !body.text.trim())) {
    throw new Error('代发需要本轮的文字指令');
  }
  const parsed = parseDashboardUploads(body.op === 'append' ? body.attachments ?? body.images : undefined, body.attachments !== undefined);
  if (!parsed.ok) throw new Error('附件格式或大小不符合要求');
  const uploads = parsed.images;
  if (typeof body.text !== 'string' || (!body.text.trim() && !uploads.length) || body.text.length > 8000) throw new Error('请输入线索或添加文件，文字最多 8000 字');
  const text = body.text.trim();
  record.revision = randomUUID();
  const history = body.op === 'append';
  const allowPublish = body.allowPublish === true ? true as const : undefined;
  const id = randomUUID();
  const dispatchTurnId = guidanceDispatchTurnId(id, history, allowPublish);
  const turn: GuidanceTurn = { id, input: text, answer: '', draft: '', askedAt: Date.now(),
    history, allowPublish, dispatchTurnId, state: 'pending' };
  const attachmentDir = join(base, turn.id);
  try {
    if (uploads.length) {
      mkdirSync(attachmentDir, { recursive: true, mode: 0o700 });
      uploads.forEach((img, i) => writeFileSync(join(attachmentDir, String(i)), Buffer.from(img.dataBase64, 'base64'), { mode: 0o600 }));
      const metadata = uploads.map(({ name, mimeType }) => ({ name, mimeType }));
      if (body.attachments === undefined) turn.images = metadata;
      else turn.attachments = metadata;
    }
    record.turns.push(turn);
    delete record.error;
    save(record);
  } catch (error) {
    if (uploads.length) rmSync(attachmentDir, { recursive: true, force: true });
    throw error;
  }
  generating.add(turn.id);
  void (async () => {
    let result: Awaited<ReturnType<GuidanceIo['generate']>> | undefined;
    try {
      result = body.allowPublish === true
        ? await io.generate(text, uploads, true, dispatchTurnId)
        : uploads.length ? await io.generate(text || '请查看附件。', uploads, undefined, dispatchTurnId)
          : await io.generate(text, undefined, undefined, dispatchTurnId);
    }
    catch { /* The operator's input remains in the timeline. */ }
    try {
      const latest = read();
      const saved = latest.turns.find(t => t.id === turn.id)!;
      if (saved.answeredAt !== undefined) {
        // The worker can finish before the caller records dispatch acceptance.
        // Its durable result is authoritative; never move it back to running.
      } else if (result?.waiting) {
        saved.state = 'running';
        awaitingLateOutcome.add(saved.id);
      } else if (result) {
        Object.assign(saved, { answer: result.answer, draft: result.draft, target: result.target, answeredAt: Date.now() });
        if (result.guided) saved.state = 'guided'; else delete saved.state;
      } else saved.state = 'failed';
      saved.target ??= result?.target;
      latest.revision = randomUUID();
      save(latest);
    } finally { generating.delete(turn.id); }
  })().catch(err => logger.error('Failed to persist a private guidance turn', err));
  return view();
}
