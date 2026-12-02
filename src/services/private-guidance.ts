import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { logger } from '../utils/logger.js';
import type { FrozenSessionReplyTarget, Session } from '../types.js';
import { atomicWriteFileSync } from '../utils/atomic-write.js';

export interface GuidanceTurn {
  id: string;
  input: string;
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
  active?: { question: string; queued?: number; target?: string };
  conversation?: GuidanceMessage[];
  conversationError?: string;
}

export interface GuidanceIo {
  context(): Promise<TopicContext>;
  generate(prompt: string): Promise<{ answer: string; draft: string; guided?: boolean; target?: FrozenSessionReplyTarget }>;
  publish(draft: string, id: string, target: FrozenSessionReplyTarget | undefined, beforeWrite: () => void): Promise<string>;
  conversation(): Promise<GuidanceMessage[]>;
}

const publishing = new Set<string>();
const generating = new Set<string>();
export async function privateGuidance(dir: string, session: Session, input: unknown, io: GuidanceIo): Promise<GuidanceView> {
  const body = input as Partial<Record<'op'|'text'|'revision'|'turnId', unknown>> | null;
  if (!body || !['open', 'inspect', 'ask', 'publish', 'append', 'publish-answer'].includes(String(body.op))) throw new Error('操作无效');
  if (!session.larkAppId || session.chatType === 'p2p' || !session.chatId.startsWith('oc_') || session.cliId !== 'codex-app') {
    throw new Error('请选择飞书群里的 Codex App 会话');
  }
  const key = createHash('sha256').update(JSON.stringify([session.larkAppId, session.sessionId])).digest('hex');
  const folder = join(dir, 'duty-sessions');
  const file = join(folder, key + '.json');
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
  if (typeof body.text !== 'string' || !body.text.trim() || body.text.length > 8000) throw new Error('请输入 1 至 8000 字的线索');
  const text = body.text.trim();
  record.revision = randomUUID();
  const turn: GuidanceTurn = { id: randomUUID(), input: text, answer: '', draft: '', askedAt: Date.now(),
    history: body.op === 'append', state: 'pending' };
  record.turns.push(turn);
  delete record.error;
  save(record);
  generating.add(turn.id);
  void (async () => {
    let result: Awaited<ReturnType<GuidanceIo['generate']>> | undefined;
    try { result = await io.generate(text); }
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
