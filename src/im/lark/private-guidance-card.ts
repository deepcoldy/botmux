import { buildReplyConsoleUrl } from '../../core/dashboard-url.js';
import { buildWorkbenchHash } from '../../dashboard/web/agent-workbench-model.js';
import type { GuidanceView } from '../../services/private-guidance.js';

export const GUIDANCE_ACTION = 'dash_sessions_private_guidance';
export function guidanceCard(sessionId: string, operator: string, view: GuidanceView): string {
  const value = { action: GUIDANCE_ACTION, session_id: sessionId, invoker_open_id: operator,
    topic: view.topic, revision: view.revision };
  const button = (text: string, op: string) => ({
    tag: 'button', text: { tag: 'plain_text', content: text }, behaviors: [{ type: 'callback', value: { ...value, op } }],
  });
  const paragraph = (content: string) => ({ tag: 'div', text: { tag: 'plain_text', content } });
  const latest = view.turns.at(-1);
  const elements: unknown[] = [paragraph(view.question.slice(0, 1500))];
  if (view.topics.length > 1) elements.push({
    tag: 'select_static', placeholder: { tag: 'plain_text', content: '选择原话题' },
    options: view.topics.slice(0, 100).map(topic => ({ text: { tag: 'plain_text', content: topic }, value: topic })),
    behaviors: [{ type: 'callback', value: { ...value, op: 'select' } }],
  });
  if (latest) elements.push(paragraph('内部补充\n' + latest.input), paragraph('内部答复\n' + latest.answer), paragraph('将发回原话题\n' + latest.draft));
  if (view.error) elements.push(paragraph(view.error));
  if (view.busy) elements.push(paragraph('AI 正在处理，完成后会私信你。'));
  else elements.push({ tag: 'form', name: 'guidance', elements: [
    { tag: 'input', name: 'note', input_type: 'multiline_text', required: true, placeholder: { tag: 'plain_text', content: '给 AI 补充线索' } },
    { ...button('私下发送', 'ask'), name: 'send', action_type: 'form_submit', type: 'primary' },
  ] });
  if (latest?.published) elements.push(paragraph('已发回原话题'));
  else if (latest && !view.busy && !view.error) elements.push(button('让 AI 回原话题', 'publish'));
  elements.push(button('刷新', 'open'));
  const base = buildReplyConsoleUrl();
  if (base) {
    const url = new URL(base);
    url.searchParams.set('guidanceTopic', view.topic);
    url.hash = buildWorkbenchHash('main', sessionId);
    elements.push({ tag: 'button', text: { tag: 'plain_text', content: '在后台打开完整对话' },
      behaviors: [{ type: 'open_url', default_url: url.href }] });
  }
  return JSON.stringify({ schema: '2.0', header: { title: { tag: 'plain_text', content: '私下纠偏 · ' + view.title } }, body: { elements } });
}
