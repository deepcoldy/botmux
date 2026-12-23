import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

/** Transcript of one topic where the first question finished its tasks and two
 * subagents, and the second created tasks that continue the same numbering. */
export function claudeTwoTurnTasks(home: string, sessionId: string, cwd: string, secondTurnAtMs: number) {
  const dir = join(home, '.claude', 'projects', cwd.replace(/[^A-Za-z0-9-]/g, '-'));
  mkdirSync(dir, { recursive: true });
  let use = 0;
  const line = (atMs: number, type: 'assistant' | 'user', block: object, extra: object = {}) =>
    appendFileSync(join(dir, `${sessionId}.jsonl`),
      `${JSON.stringify({ type, timestamp: new Date(atMs).toISOString(), ...extra, message: { role: type, content: [block] } })}\n`);
  const create = (atMs: number, id: number, subject: string) => {
    const toolUse = `create-${++use}`;
    line(atMs, 'assistant', { type: 'tool_use', id: toolUse, name: 'TaskCreate', input: { subject } });
    line(atMs, 'user', { type: 'tool_result', tool_use_id: toolUse, content: `Task #${id} created successfully: ${subject}` });
  };
  const update = (atMs: number, id: number, status: string) =>
    line(atMs, 'assistant', { type: 'tool_use', id: `update-${++use}`, name: 'TaskUpdate', input: { taskId: String(id), status } });
  const subagent = (atMs: number, id: string, title: string, done = true) => {
    line(atMs, 'assistant', { type: 'tool_use', id, name: 'Task', input: { description: title } });
    if (done) line(atMs, 'user', { type: 'tool_result', tool_use_id: id, content: 'ok' });
  };
  const first = secondTurnAtMs - 60_000;
  for (let id = 1; id <= 5; id++) create(first, id, `first-${id}`);
  subagent(first, 'agent-1', 'first agent A');
  subagent(first, 'agent-2', 'first agent B');
  return { first, create, update, subagent, finishFirst: (...ids: number[]) => ids.forEach(id => update(first + 1_000, id, 'completed')) };
}
