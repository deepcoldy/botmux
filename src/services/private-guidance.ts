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
  conversation?: GuidanceMessage[];
  conversationError?: string;
}

export interface GuidanceIo {
  context(): Promise<TopicContext>;
  generate(prompt: string): Promise<{ answer: string; draft: string; target?: FrozenSessionReplyTarget }>;
  publish(draft: string, id: string, target: FrozenSessionReplyTarget | undefined, beforeWrite: () => void): Promise<string>;
  conversation(): Promise<GuidanceMessage[]>;
}

const running = new Set<string>();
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
  if (record.pending && !running.has(file)) {
    record.error = '上次内部对话中断，可取回输入后重试。';
    record.failedInput = { text: record.pending, history: record.pendingHistoryAt !== undefined };
    delete record.pending;
    delete record.pendingHistoryAt;
    record.revision = randomUUID();
    save(record);
  }
  const view = (): GuidanceView => ({ ...read(), title: session.title || session.chatId, busy: running.has(file) });
  if (body.op === 'inspect') {
    const current = view();
    try { current.conversation = await io.conversation(); }
    catch { current.conversationError = '暂时无法读取原 AI 对话，可点击刷新重试。'; }
    return current;
  }
  if (body.op === 'open') return view();
  if (running.has(file) || body.revision !== record.revision) throw new Error('会话已更新，请刷新后重试');
  if (body.op === 'publish' || body.op === 'publish-answer') {
    const selected = body.op === 'publish-answer';
    const turn = selected ? record.turns.find(t => t.history && t.id === body.turnId) : record.turns.at(-1);
    const content = selected ? turn?.answer : turn?.draft;
    if (!turn || !content?.trim()) throw new Error('找不到可发送的回答');
    if (turn.published) return view();
    running.add(file);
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
    } finally { running.delete(file); }
    return view();
  }
  if (typeof body.text !== 'string' || !body.text.trim() || body.text.length > 8000) throw new Error('请输入 1 至 8000 字的线索');
  const text = body.text.trim();
  record.revision = randomUUID();
  record.pending = text;
  const askedAt = Date.now();
  if (body.op === 'append') record.pendingHistoryAt = askedAt;
  delete record.failedInput;
  delete record.error;
  save(record);
  running.add(file);
  void (async () => {
    try {
      const result = await io.generate(text);
      record.turns.push({ input: text, ...result, id: randomUUID(),
        ...(body.op === 'append' ? { history: true, askedAt, answeredAt: Date.now() } : {}) });
    } catch {
      record.failedInput = { text, history: body.op === 'append' };
      record.error = '本轮未完成，请检查原话题及 Codex 会话后重新发送。';
    } finally {
      delete record.pending;
      delete record.pendingHistoryAt;
      record.revision = randomUUID();
      try { save(record); } finally { running.delete(file); }
    }
  })().catch(err => logger.error('Failed to persist a private guidance turn', err));
  return view();
}
