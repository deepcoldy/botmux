import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseDashboardUploads, type DashboardUpload } from '../core/dashboard-images.js';
import { logger } from '../utils/logger.js';
import type { FrozenSessionReplyTarget, Session } from '../types.js';
import { atomicWriteFileSync } from '../utils/atomic-write.js';

export interface GuidanceTurn {
  id: string;
  input: string;
  images?: Array<{ name: string; mimeType: string }>; // Older image-only records.
  attachments?: Array<{ name: string; mimeType: string }>;
  answer: string;
  draft: string;
  state?: 'pending' | 'failed' | 'guided';
  published?: string;
  publishStartedAt?: number;
  askedAt?: number;
  answeredAt?: number;
  history?: boolean;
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
  generate(prompt: string, attachments?: DashboardUpload[], allowPublish?: true): Promise<{ answer: string; draft: string; guided?: boolean; target?: FrozenSessionReplyTarget }>;
  publish(draft: string, id: string, target: FrozenSessionReplyTarget | undefined, beforeWrite: () => void): Promise<string>;
  conversation(): Promise<GuidanceMessage[]>;
}

const publishing = new Set<string>();
const generating = new Set<string>();
function guidanceRecordPath(dir: string, session: Session): string {
  const key = createHash('sha256').update(JSON.stringify([session.larkAppId, session.sessionId])).digest('hex');
  return join(dir, 'duty-sessions', key);
}

export function readGuidanceImage(dir: string, session: Session, turnId: string, index: string) {
  const base = guidanceRecordPath(dir, session);
  if (!/^[0-9a-f-]{36}$/.test(turnId) || !/^\d$/.test(index) || !existsSync(base + '.json')) return;
  const record: RecordData = JSON.parse(readFileSync(base + '.json', 'utf8'));
  const turn = record.turns.find(t => t.id === turnId);
  const image = (turn?.attachments ?? turn?.images)?.[Number(index)];
  if (image) return { name: image.name, mimeType: image.mimeType, bytes: readFileSync(join(base, turnId, index)) };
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
  }
  if (recovered) { record.revision = randomUUID(); save(record); }
  const view = (): GuidanceView => {
    const current = read();
    return { ...current, title: session.title || session.chatId,
      busy: publishing.has(file) || current.turns.some(t => t.state === 'pending') };
  };
  if (body.op === 'inspect') {
    const current = view();
    try { current.conversation = await io.conversation(); }
    catch { current.conversationError = '暂时无法读取原 AI 对话，可点击刷新重试。'; }
    return current;
  }
  if (body.op === 'open') return view();
  if (publishing.has(file) || body.revision !== record.revision
    || (body.op !== 'append' && record.turns.some(t => t.state === 'pending'))) throw new Error('会话已更新，请刷新后重试');
  if (body.op === 'publish' || body.op === 'publish-answer') {
    const selected = body.op === 'publish-answer';
    const turn = selected ? record.turns.find(t => t.history && t.id === body.turnId) : record.turns.at(-1);
    const content = selected ? turn?.answer : turn?.draft;
    if (!turn || !content?.trim()) throw new Error('找不到可发送的回答');
    if (turn.published) return view();
    publishing.add(file);
    try {
      turn.published = await io.publish(content, turn.id, turn.target, () => {
        // Feishu only deduplicates a message UUID for one hour from the first write.
        const now = Date.now();
        if (turn.publishStartedAt === undefined) {
          turn.publishStartedAt = now;
          save(record);
        } else if (now - turn.publishStartedAt >= 60 * 60 * 1000) {
          throw new Error('上次发送缺少回执，已超过飞书去重时限。请先到原会话核对投递结果。');
        }
      });
      record.revision = randomUUID();
      save(record);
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
  const turn: GuidanceTurn = { id: randomUUID(), input: text, answer: '', draft: '', askedAt: Date.now(),
    history: body.op === 'append', state: 'pending' };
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
        ? await io.generate(text, uploads, true)
        : uploads.length ? await io.generate(text || '请查看附件。', uploads) : await io.generate(text);
    }
    catch { /* The operator's input remains in the timeline. */ }
    try {
      const latest = read();
      const saved = latest.turns.find(t => t.id === turn.id)!;
      if (result) {
        Object.assign(saved, { answer: result.answer, draft: result.draft, target: result.target, answeredAt: Date.now() });
        if (result.guided) saved.state = 'guided'; else delete saved.state;
      } else saved.state = 'failed';
      latest.revision = randomUUID();
      save(latest);
    } finally { generating.delete(turn.id); }
  })().catch(err => logger.error('Failed to persist a private guidance turn', err));
  return view();
}
