import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Session } from '../types.js';
import { atomicWriteFileSync } from '../utils/atomic-write.js';

export interface GuidanceTurn { input: string; answer: string; draft: string; id: string; published?: string }
export interface GuidanceView {
  topic: string; topics: string[]; title: string; question: string; history: string[];
  turns: GuidanceTurn[]; busy: boolean; error?: string; revision: string;
}
interface RecordData {
  question: string; history: string[]; turns: GuidanceTurn[]; revision: string; error?: string; pending?: string;
}
export interface GuidanceIo {
  context(topic: string): Promise<{ question: string; history: string[] }>;
  generate(prompt: string): Promise<{ answer: string; draft: string }>;
  publish(topic: string, draft: string, id: string): Promise<string>;
  notify?(view: GuidanceView): Promise<void>;
}
const running = new Set<string>();
export async function privateGuidance(dir: string, session: Session, input: unknown, io: GuidanceIo): Promise<GuidanceView> {
  const body = input as Partial<Record<'op'|'topic'|'text'|'revision', unknown>> | null;
  if (!body || !['open', 'ask', 'publish'].includes(String(body.op))) throw new Error('操作无效');
  if (!session.larkAppId || session.chatType === 'p2p' || !session.chatId.startsWith('oc_') || session.cliId !== 'codex-app') {
    throw new Error('请选择飞书群里的 Codex App 会话');
  }
  const roots = session.scope === 'chat'
    ? [session.currentReplyTarget?.rootMessageId, session.quoteTargetId, ...Object.values(session.replyTargets ?? {}).reverse().map(t => t.rootMessageId), session.rootMessageId]
    : [session.rootMessageId];
  const topics = [...new Set(roots.filter((s): s is string => !!s && /^om_[a-zA-Z0-9]+$/.test(s)))];
  const topic = body.topic ?? topics[0];
  if (typeof topic !== 'string' || !/^om_[a-zA-Z0-9]+$/.test(topic)) throw new Error('没有可回复的原消息');
  const key = createHash('sha256').update(JSON.stringify([session.larkAppId, session.sessionId, topic])).digest('hex');
  const folder = join(dir, 'private-guidance');
  const file = join(folder, key + '.json');
  if (!topics.includes(topic) && !existsSync(file)) throw new Error('该话题不属于所选会话');
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const read = (): RecordData => JSON.parse(readFileSync(file, 'utf8'));
  const save = (data: RecordData) => atomicWriteFileSync(file, JSON.stringify(data), { mode: 0o600 });
  if (!existsSync(file)) {
    const context = await io.context(topic);
    if (!existsSync(file)) save({ ...context, turns: [], revision: randomUUID() });
  }
  const record = read();
  if (record.pending && !running.has(file)) {
    record.error = '上次内部对话中断，请重新发送。';
    delete record.pending;
    record.revision = randomUUID();
    save(record);
  }
  const view = (): GuidanceView => ({ ...read(), title: session.title || session.chatId, topic, topics, busy: running.has(file) });
  if (body.op === 'open') return view();
  if (running.has(file) || body.revision !== record.revision) throw new Error('会话已更新，请刷新后重试');
  if (body.op === 'publish') {
    const turn = record.turns.at(-1);
    if (!turn || record.error) throw new Error('请先取得可公开的答复');
    if (turn.published) return view();
    running.add(file);
    try {
      turn.published = await io.publish(topic, turn.draft, turn.id);
      record.revision = randomUUID();
      save(record);
    } finally { running.delete(file); }
    return view();
  }
  if (typeof body.text !== 'string' || !body.text.trim() || body.text.length > 8000) throw new Error('请输入 1 至 8000 字的线索');
  const text = body.text.trim();
  record.revision = randomUUID();
  record.pending = text;
  delete record.error;
  save(record);
  running.add(file);
  void (async () => {
    try {
      const latest = await io.context(topic);
      Object.assign(record, latest);
      const result = await io.generate(JSON.stringify({ topic, ...latest, conversation: record.turns, operator: text }));
      record.turns.push({ input: text, ...result, id: randomUUID() });
    } catch {
      record.error = '本轮未完成，请检查原话题及 Codex 会话后重新发送。';
    } finally {
      delete record.pending;
      record.revision = randomUUID();
      try { save(record); } finally { running.delete(file); }
    }
    await io.notify?.(view());
  })().catch(() => { /* The card can be refreshed if private notification delivery failed. */ });
  return view();
}
