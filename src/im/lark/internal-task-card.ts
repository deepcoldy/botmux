import { INTERNAL_TASK_PREFIX, isInternalTaskEnvelope, type InternalTaskEnvelope } from '../../services/internal-task-protocol.js';

const PANEL = 'botmux_internal_v1';
const DATA = 'botmux_wire_v1';
const SEED = 'botmux_topic_v1';
const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

// Preview is plain text. It never participates in routing, validation or replay.
function preview(value: unknown, limit = 120): string {
  if (typeof value !== 'string' && typeof value !== 'number') return '';
  const text = String(value).replace(/[\s\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]+/gu, ' ').trim();
  if (/^(?:\{|\[)|(?:^|\s)(?:cli|ou|om|oc)_[\w-]+|[A-Za-z0-9_-]{40,}|BOTMUX_INTERNAL_TASK:/i.test(text)) return '';
  const chars = Array.from(text);
  return chars.length > limit ? chars.slice(0, limit).join('') + '…' : text;
}

function instruction(spec: unknown): string {
  if (!record(spec)) return '';
  const input = record(spec.input) ? spec.input : {};
  const title = preview(spec.instruction);
  const args = Object.entries(input).filter(([key, value]) => /^[\p{L}][\p{L}\d_]{0,15}$/u.test(key)
    && typeof value === 'number' && Number.isFinite(value) && !title.includes(String(value)))
    .slice(0, 4).map(([key, value]) => key + ' = ' + value);
  return [title, args.join('，')].filter(Boolean).join(' · ');
}

function label(event: InternalTaskEnvelope): string {
  const p = event.payload;
  switch (event.kind) {
    case 'OFFER': return '请处理 · ' + (instruction(p.spec) || (p.contextArtifact ? '任务说明见随附文件' : '子任务详情见下方'));
    case 'ACK': return '已接单';
    case 'STARTED': return '已开始执行';
    case 'HEARTBEAT': return '任务仍在执行';
    case 'PROGRESS': return preview(p.summary) || preview(p.message) || '进度已更新';
    case 'RESULT': {
      if (p.contextArtifact) return '已回传结果文件，待核验';
      const status = p.sideEffect === 'unknown' ? '操作结果待核实'
        : p.outcome === 'completed' ? '子任务已完成' : p.outcome === 'failed' ? '子任务未完成' : '结果待核验';
      const content = record(p.output) && preview(p.output.content, 240);
      return content ? status + ' · ' + content : status;
    }
    case 'CANCEL': return '已请求取消任务';
    case 'RECEIPT': return '已收到消息';
    case 'PRESENCE': return p.online === false ? '已离线' :
      Number.isSafeInteger(p.running) && Number.isSafeInteger(p.capacity) ? '在线 · 执行中 ' + p.running + ' / ' + p.capacity : '在线状态已更新';
    case 'BLOCKED': return p.reason === 'credential_needed' ? '等待原用户授权' : '等待确认';
    case 'RESUMED': return '已恢复执行';
    case 'USAGE': return '已回传用量记录';
    case 'CONFIRMATION': return p.outcome === 'approved' ? '已确认' : '未获确认';
    case 'STOPPED': return '本次执行已结束';
  }
}

const div = (element_id: string, content: string) => ({
  element_id, tag: 'div', text: { tag: 'plain_text', content },
});
const card = (summary: string, elements: unknown[]) => JSON.stringify({
  schema: '2.0', config: { summary: { content: preview(summary, 80) }, update_multi: true }, body: { elements },
});

/** Only the provider changes representation. The journal, UUID, delivery
 * fingerprint, artifact references and exact execution root remain unchanged. */
export function renderInternalTaskCard(wire: string, topicSpec?: unknown): string {
  if (wire.startsWith(INTERNAL_TASK_PREFIX)) {
    const seed = JSON.parse(wire.slice(INTERNAL_TASK_PREFIX.length));
    if (seed?.kind !== 'TOPIC_SEED') throw new Error('invalid_internal_topic_card');
    const title = seed.parentTaskId === 'presence' ? '助手在线状态 · 自动更新'
      : '协作任务 · ' + (instruction(topicSpec) || preview(seed.taskId, 40) || '进度和结果见话题');
    return card(title, [div(SEED, title)]);
  }
  const match = /^<at user_id="(ou_[A-Za-z0-9_-]+)"><\/at> /.exec(wire);
  if (!match) throw new Error('invalid_internal_card_recipient');
  const body = wire.slice(match[0].length);
  if (!body.startsWith(INTERNAL_TASK_PREFIX)) throw new Error('invalid_internal_card_wire');
  const event: unknown = JSON.parse(body.slice(INTERNAL_TASK_PREFIX.length));
  if (!isInternalTaskEnvelope(event)) throw new Error('invalid_internal_card_envelope');
  const summary = label(event);
  const compact = ['RECEIPT', 'PRESENCE', 'HEARTBEAT', 'USAGE', 'STOPPED'].includes(event.kind);
  const address = { tag: 'markdown', content: '<at id=' + match[1] + '></at>' };
  const panel = {
    tag: 'collapsible_panel', element_id: PANEL, expanded: false,
    header: {
      title: { tag: 'plain_text', content: compact ? summary : '技术详情' },
      icon: { tag: 'standard_icon', token: 'down_outlined', color: 'grey' },
      icon_position: 'right', icon_expanded_angle: -180,
    },
    elements: [...(compact ? [address] : []), div(DATA, body)],
  };
  return card(summary, compact ? [panel] : [address, div('task_summary', summary), panel]);
}

type CardRead = { kind: 'ordinary' | 'unresolved' | 'consume' } | { kind: 'protocol'; text: string };

/** No recursive search through arbitrary forwarded card text. Only accept the
 * reserved top-level panel and one plain-text wire in its exact data slot.
 * Lark adds layout fields and element IDs, but preserves explicit IDs. */
export function readInternalTaskCard(raw: unknown, authoritative = false): CardRead {
  if (typeof raw !== 'string') return { kind: 'unresolved' };
  try {
    let parsed = JSON.parse(raw);
    if (typeof parsed?.user_dsl === 'string') parsed = JSON.parse(parsed.user_dsl);
    if (parsed?.schema !== '2.0' || !Array.isArray(parsed?.body?.elements)) {
      // V1 and flattened list representations can look alike. Only classify
      // a nonempty V1 card after fetching user_card_content for the exact ID.
      if (authoritative && Array.isArray(parsed?.elements) && parsed.elements.length
        && !raw.includes('请升级至最新版本客户端')) return { kind: 'ordinary' };
      return { kind: 'unresolved' };
    }
    const elements: unknown[] = parsed.body.elements;
    const panels = elements.filter(record).filter(e => e.element_id === PANEL);
    if (!panels.length) {
      return { kind: elements.some(e => record(e) && (e.element_id === SEED || e.element_id === DATA)) ? 'consume' : 'ordinary' };
    }
    const [panel] = panels;
    if (panels.length !== 1 || panel.tag !== 'collapsible_panel' || !Array.isArray(panel.elements)
      || elements.at(-1) !== panel || (elements.length !== 1 && elements.length !== 3)
      || panel.elements.length !== (elements.length === 1 ? 2 : 1)) return { kind: 'consume' };
    const data = panel.elements.at(-1);
    const text = data?.text?.content;
    if (data?.element_id !== DATA || data.tag !== 'div' || data.text?.tag !== 'plain_text'
      || typeof text !== 'string' || !text.startsWith(INTERNAL_TASK_PREFIX)) return { kind: 'consume' };
    return { kind: 'protocol', text };
  } catch { return { kind: 'unresolved' }; }
}
