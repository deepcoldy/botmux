// View 3: Traces & Team Hub — Analytics strip, filters, bundle export/import, slide-over detail drawer, distill-eval, contributor & detour insights.

import { api, isReadAuthRequiredError, isStaleAuthError } from '../lib/api.js';
import { renderDailyStackedBarChart, renderRatioBar } from '../lib/charts.js';
import {
  badge,
  chip,
  clear,
  closeDrawer,
  closeModal,
  copyText,
  downloadJson,
  el,
  fmtDate,
  fmtDuration,
  fmtNum,
  fmtPct,
  fmtRelative,
  getOverlayEpoch,
  icon,
  isOverlayLocked,
  openDrawer,
  openModal,
  renderEmpty,
  renderError,
  renderLoading,
  toast,
} from '../lib/dom.js';

const PAGE_LIMIT = 50;

function traceStatusBadge(status) {
  const s = String(status || '').toLowerCase();
  if (s === 'resolved' || s === 'closed' || s === 'completed') return badge(status, 'success');
  if (s === 'failed' || s === 'error') return badge(status, 'danger');
  if (s === 'active' || s === 'running' || s === 'open') return badge(status, 'info');
  return badge(status || 'unknown', 'neutral');
}

function unwrapSummaryValue(summary) {
  if (!summary || typeof summary !== 'object') return null;
  if (summary.value && typeof summary.value === 'object' && !Array.isArray(summary.value)) {
    return summary.value;
  }
  return summary;
}

function extractOriginMessages(origin) {
  if (!origin || typeof origin !== 'object') return [];
  const rawList = Array.isArray(origin.value)
    ? origin.value
    : Array.isArray(origin.signals)
      ? origin.signals
      : null;
  const out = [];
  if (rawList) {
    for (const entry of rawList) {
      if (typeof entry === 'string' && entry.trim()) {
        out.push({ kind: '', text: entry.trim() });
      } else if (entry && typeof entry === 'object') {
        const txt = entry.text || entry.content || entry.message || entry.signal || '';
        if (typeof txt === 'string' && txt.trim()) {
          out.push({ kind: typeof entry.kind === 'string' ? entry.kind : '', text: txt.trim() });
        }
      }
    }
  } else {
    const single = origin.text || origin.signal || origin.title || origin.initialPrompt || origin.prompt;
    if (typeof single === 'string' && single.trim()) {
      out.push({ kind: typeof origin.kind === 'string' ? origin.kind : '', text: single.trim() });
    }
  }
  const triggerIdx = out.findIndex((m) => m.kind === 'trigger');
  if (triggerIdx > 0) {
    const [trigger] = out.splice(triggerIdx, 1);
    out.unshift(trigger);
  }
  return out;
}

function collectTextList(val) {
  if (typeof val === 'string' && val.trim()) {
    return val
      .split('\n')
      .map((s) => s.replace(/^[-*•]\s*/, '').trim())
      .filter(Boolean);
  }
  if (Array.isArray(val)) {
    const out = [];
    for (const item of val) {
      if (typeof item === 'string' && item.trim()) {
        out.push(item.trim());
      } else if (item && typeof item === 'object') {
        const t = item.text || item.summary || item.message || item.description;
        if (typeof t === 'string' && t.trim()) out.push(t.trim());
      }
    }
    return out;
  }
  return [];
}

function extractFirstUserEventText(events) {
  if (!Array.isArray(events)) return '';
  for (const ev of events) {
    if (!ev || typeof ev !== 'object') continue;
    const role = String(ev.role || '').toLowerCase();
    const type = String(ev.type || ev.kind || '').toLowerCase();
    if (role === 'user' || type === 'user_message' || type === 'input') {
      const txt = ev.text || ev.content || ev.prompt || ev.message;
      if (typeof txt === 'string' && txt.trim()) return txt.trim();
    }
    const nested = Array.isArray(ev.conversationDelta?.messages)
      ? ev.conversationDelta.messages
      : Array.isArray(ev.messages)
        ? ev.messages
        : null;
    if (nested) {
      for (const msg of nested) {
        if (msg && typeof msg === 'object' && String(msg.role || '').toLowerCase() === 'user') {
          const txt = msg.text || msg.content || msg.message;
          if (typeof txt === 'string' && txt.trim()) return txt.trim();
        }
      }
    }
  }
  return '';
}

function extractTraceSignal(item) {
  if (!item) return '（无摘要）';
  if (typeof item.title === 'string' && item.title.trim()) return item.title.trim();
  if (typeof item.signal === 'string' && item.signal.trim()) return item.signal.trim();
  if (typeof item.summary === 'string' && item.summary.trim()) return item.summary.trim();
  const sVal = unwrapSummaryValue(item.summary);
  if (sVal) {
    const s = sVal.signal || sVal.title || sVal.headline || sVal.problem || sVal.finding || sVal.conclusion || sVal.summary;
    if (typeof s === 'string' && s.trim()) return s.trim();
  }
  const originMsgs = extractOriginMessages(item.origin);
  if (originMsgs.length > 0) return originMsgs[0].text;
  if (typeof item.chatLabel === 'string' && item.chatLabel.trim()) return item.chatLabel.trim();
  const firstUser = extractFirstUserEventText(item.events);
  if (firstUser) return firstUser;
  return item.traceId || item.sessionId || '（无摘要）';
}

export function createTracesView(ctx) {
  const filters = {
    mode: '',
    status: '',
    skill: '',
    contributor: '',
    q: '',
    offset: 0,
  };

  let analytics = null;
  let listData = { total: 0, items: [] };
  let searchTimer = null;
  let insightsExpanded = false;

  async function render(container, params = {}) {
    if (params.mode !== undefined) filters.mode = params.mode;
    if (params.q !== undefined) filters.q = params.q;
    const epoch = getOverlayEpoch();

    clear(container);
    container.appendChild(renderLoading('正在加载执行轨迹与团队分析…'));

    try {
      const [analyticsRes, listRes] = await Promise.all([
        api.getTracesAnalytics().catch((err) => {
          if (isReadAuthRequiredError(err) || isStaleAuthError(err)) throw err;
          return null;
        }),
        api.getTraces({
          mode: filters.mode,
          status: filters.status,
          skill: filters.skill,
          contributor: filters.contributor,
          q: filters.q,
          limit: PAGE_LIMIT,
          offset: filters.offset,
        }),
      ]);
      if (epoch !== getOverlayEpoch() || isOverlayLocked()) return;
      analytics = analyticsRes;
      listData = listRes || { total: 0, items: [] };
      paint(container);
    } catch (err) {
      if (isReadAuthRequiredError(err) || isStaleAuthError(err) || epoch !== getOverlayEpoch() || isOverlayLocked()) return;
      clear(container);
      container.appendChild(renderError('无法加载执行轨迹', err, () => render(container)));
    }
  }

  async function reloadListOnly(tableCardHost) {
    const epoch = getOverlayEpoch();
    clear(tableCardHost);
    tableCardHost.appendChild(renderLoading('正在筛选 Trace…'));
    try {
      const listRes = await api.getTraces({
        mode: filters.mode,
        status: filters.status,
        skill: filters.skill,
        contributor: filters.contributor,
        q: filters.q,
        limit: PAGE_LIMIT,
        offset: filters.offset,
      });
      if (epoch !== getOverlayEpoch() || isOverlayLocked()) return;
      listData = listRes || { total: 0, items: [] };
      paintTraceTable(tableCardHost);
    } catch (err) {
      if (isReadAuthRequiredError(err) || isStaleAuthError(err) || epoch !== getOverlayEpoch() || isOverlayLocked()) return;
      clear(tableCardHost);
      tableCardHost.appendChild(renderError('筛选 Trace 失败', err, () => reloadListOnly(tableCardHost)));
    }
  }

  async function openTraceDetail(traceId) {
    const epoch = getOverlayEpoch();
    const bodyHost = el('div', { className: 'col' }, renderLoading('正在加载 Trace 详情…'));
    const distillBtn = el(
      'button',
      {
        type: 'button',
        className: 'btn btn--primary',
        disabled: true,
      },
      '一键蒸馏为评测题'
    );

    const opened = openDrawer({
      title: 'Trace 执行详情',
      subtitle: traceId,
      content: bodyHost,
      epoch,
      footer: [
        el('button', {
          type: 'button',
          className: 'btn',
          text: '复制 Trace ID',
          on: { click: () => copyText(traceId, 'Trace ID 已复制') },
        }),
        distillBtn,
      ],
    });
    if (!opened) return;

    try {
      const trace = await api.getTrace(traceId);
      if (epoch !== getOverlayEpoch() || isOverlayLocked()) return;
      clear(bodyHost);

      distillBtn.disabled = false;
      distillBtn.addEventListener('click', async () => {
        const clickEpoch = getOverlayEpoch();
        distillBtn.disabled = true;
        try {
          const res = await api.distillEvalFromTrace(traceId);
          if (clickEpoch !== getOverlayEpoch() || isOverlayLocked()) return;
          const ec = res?.evalCase || res;
          toast(`已蒸馏评测题：${ec?.title || ec?.caseId || traceId}`, 'success', 4500, { epoch: clickEpoch });
          closeDrawer();
          ctx.navigate('eval');
        } catch (err) {
          if (
            err?.code !== 'AUTH_CANCELLED' &&
            !isStaleAuthError(err) &&
            !isReadAuthRequiredError(err) &&
            clickEpoch === getOverlayEpoch() &&
            !isOverlayLocked()
          ) {
            toast(`蒸馏评测题失败：${err.message}`, 'danger', 3600, { epoch: clickEpoch });
          }
        } finally {
          distillBtn.disabled = false;
        }
      });

      const metrics = trace?.metrics || {};
      const skills = Array.isArray(trace?.loadedSkills) ? trace.loadedSkills : [];
      const events = Array.isArray(trace?.events) ? trace.events : [];

      bodyHost.appendChild(
        el(
          'div',
          { className: 'row' },
          badge(
            trace?.mode === 'oncall' ? 'Oncall' : trace?.mode === 'general' ? '普通' : '未知',
            trace?.mode === 'oncall' ? 'accent' : trace?.mode === 'general' ? 'info' : 'neutral'
          ),
          traceStatusBadge(trace?.status),
          trace?.scope ? badge(trace.scope, 'neutral') : null,
          trace?.cliId ? chip(`CLI: ${trace.cliId}`, { mono: true }) : null,
          trace?.chatRef ? chip(trace.chatRef, { mono: true }) : null
        )
      );

      // Signal & Summary (structured readable rendering + collapsible raw JSON)
      const sVal = unwrapSummaryValue(trace?.summary);
      const signalText =
        (sVal && typeof sVal.signal === 'string' && sVal.signal.trim()) ||
        (sVal && typeof sVal.problem === 'string' && sVal.problem.trim()) ||
        extractTraceSignal(trace);
      const notesList = [
        ...collectTextList(sVal?.notes),
        ...collectTextList(sVal?.evidence),
        ...collectTextList(sVal?.finding),
      ];
      const conclusionList = [
        ...collectTextList(sVal?.conclusion),
        ...collectTextList(sVal?.resolution),
        ...collectTextList(sVal?.rootCause ?? sVal?.root_cause),
      ];

      const summaryBodyChildren = [
        el(
          'div',
          { className: 'trace-section' },
          el('span', { className: 'trace-section-label', text: '告警 / 信号' }),
          el('div', { className: 'trace-text', text: signalText })
        ),
      ];
      if (notesList.length > 0) {
        summaryBodyChildren.push(
          el(
            'div',
            { className: 'trace-section' },
            el('span', { className: 'trace-section-label', text: '关键证据' }),
            el(
              'ul',
              { className: 'trace-notes-list' },
              notesList.map((n) => el('li', { text: n }))
            )
          )
        );
      }
      if (conclusionList.length > 0) {
        summaryBodyChildren.push(
          el(
            'div',
            { className: 'trace-section' },
            el('span', { className: 'trace-section-label', text: '结论' }),
            el('div', { className: 'trace-text', text: conclusionList.join('\n') })
          )
        );
      }
      if (trace?.summary && typeof trace.summary === 'object') {
        summaryBodyChildren.push(
          el(
            'details',
            { className: 'event-item' },
            el('summary', { className: 'event-summary', text: '查看原始 JSON' }),
            el('pre', { className: 'event-pre mono', text: JSON.stringify(trace.summary, null, 2) })
          )
        );
      }

      bodyHost.appendChild(
        el(
          'div',
          { className: 'card' },
          el('div', { className: 'card-header' }, el('h3', { className: 'card-title', text: 'Signal 与摘要' })),
          el('div', { className: 'card-body col' }, summaryBodyChildren)
        )
      );

      // Metrics grid
      const isActiveTrace = String(trace?.status || '').toLowerCase() === 'active';
      bodyHost.appendChild(
        el(
          'div',
          { className: 'kv-grid' },
          kvItem('轮次 Turn', fmtNum(trace?.turnCount)),
          kvItem('工具调用', fmtNum(metrics.toolCallCount)),
          kvItem('错误数', fmtNum(metrics.errorCount)),
          kvItem('耗时', fmtDuration(metrics.durationMs), isActiveTrace ? '会话仍活跃' : ''),
          kvItem('Input Tokens', fmtNum(metrics.inputTokens)),
          kvItem('Output Tokens', fmtNum(metrics.outputTokens)),
          kvItem('创建时间', fmtDate(trace?.createdAt)),
          kvItem('更新时间', fmtDate(trace?.updatedAt))
        )
      );

      // Origin
      if (trace?.origin && typeof trace.origin === 'object' && Object.keys(trace.origin).length > 0) {
        const originMsgs = extractOriginMessages(trace.origin);
        bodyHost.appendChild(
          el(
            'div',
            { className: 'card' },
            el('div', { className: 'card-header' }, el('h3', { className: 'card-title', text: 'Origin 来源上下文' })),
            el(
              'div',
              { className: 'card-body col' },
              originMsgs.length > 0
                ? originMsgs.map((m) =>
                    el(
                      'div',
                      { className: 'trace-origin-msg' },
                      m.kind ? el('div', { className: 'row' }, badge(m.kind, m.kind === 'trigger' ? 'accent' : 'neutral')) : null,
                      el('div', { className: 'trace-text', text: m.text })
                    )
                  )
                : el('div', { className: 'form-hint', text: '无可读触发消息文本' }),
              el(
                'details',
                { className: 'event-item' },
                el('summary', { className: 'event-summary', text: '查看原始 JSON' }),
                el('pre', { className: 'event-pre mono', text: JSON.stringify(trace.origin, null, 2) })
              )
            )
          )
        );
      }

      // Loaded Skills
      bodyHost.appendChild(
        el(
          'div',
          { className: 'col' },
          el('span', { className: 'form-label', text: `已加载 Skills（${skills.length}）` }),
          skills.length === 0
            ? el('span', { className: 'form-hint', text: '未命中任何 Skill（未覆盖 Trace）' })
            : el('div', { className: 'row' }, skills.map((s) => chip(String(s), { mono: true })))
        )
      );

      // Events timeline
      bodyHost.appendChild(
        el(
          'div',
          { className: 'col' },
          el('span', { className: 'form-label', text: `事件时间线（${events.length}）` }),
          events.length === 0
            ? el('span', { className: 'form-hint', text: '无详细事件记录。' })
            : el(
                'div',
                { className: 'col' },
                events.map((ev, idx) => {
                  const kind = ev?.type || ev?.kind || ev?.event || `event #${idx + 1}`;
                  const ts = ev?.ts || ev?.timestamp || ev?.at || '';
                  const preview =
                    ev?.tool || ev?.name || ev?.message || ev?.text || ev?.status || '';
                  return el(
                    'details',
                    { className: 'event-item' },
                    el(
                      'summary',
                      { className: 'event-summary' },
                      el(
                        'span',
                        { className: 'row' },
                        badge(String(kind), ev?.error ? 'danger' : 'neutral'),
                        el('span', { className: 'cell-truncate', text: String(preview).slice(0, 120) })
                      ),
                      ts ? el('span', { className: 'form-hint num', text: fmtDate(ts) }) : null
                    ),
                    el('pre', { className: 'event-pre mono', text: JSON.stringify(ev, null, 2) })
                  );
                })
              )
        )
      );
    } catch (err) {
      if (isReadAuthRequiredError(err) || isStaleAuthError(err) || epoch !== getOverlayEpoch() || isOverlayLocked()) return;
      clear(bodyHost);
      bodyHost.appendChild(renderError('加载 Trace 详情失败', err));
    }
  }

  function openExportModal() {
    const modeSelect = el(
      'select',
      { className: 'select' },
      [
        ['all', '全部模式'],
        ['oncall', '仅 Oncall'],
        ['general', '仅普通模式'],
      ].map(([v, label]) => el('option', { value: v, text: label, selected: filters.mode === v }))
    );
    const contribInput = el('input', {
      type: 'text',
      className: 'input',
      placeholder: '可选：贡献者标识',
      value: filters.contributor,
    });
    const sinceInput = el('input', {
      type: 'text',
      className: 'input',
      placeholder: '可选：ISO 起始时间，如 2026-12-01T00:00:00Z',
    });

    const exportBtn = el(
      'button',
      {
        type: 'button',
        className: 'btn btn--primary',
        on: {
          click: async () => {
            const epoch = getOverlayEpoch();
            exportBtn.disabled = true;
            try {
              const payload = { redact: true };
              if (modeSelect.value && modeSelect.value !== 'all') payload.mode = modeSelect.value;
              if (contribInput.value.trim()) payload.contributor = contribInput.value.trim();
              if (sinceInput.value.trim()) payload.since = sinceInput.value.trim();

              const bundle = await api.exportTraces(payload);
              if (epoch !== getOverlayEpoch() || isOverlayLocked()) return;
              const stamp = new Date().toISOString().slice(0, 10);
              downloadJson(`botmux-trace-bundle-${stamp}.json`, bundle);
              closeModal();
              toast(
                `已导出脱敏 Bundle（共 ${fmtNum(bundle?.traceCount ?? bundle?.traces?.length ?? 0)} 条 Trace）`,
                'success',
                3600,
                { epoch }
              );
            } catch (err) {
              if (
                err?.code !== 'AUTH_CANCELLED' &&
                !isStaleAuthError(err) &&
                !isReadAuthRequiredError(err) &&
                epoch === getOverlayEpoch() &&
                !isOverlayLocked()
              ) {
                toast(`导出 Bundle 失败：${err.message}`, 'danger', 3600, { epoch });
              }
            } finally {
              exportBtn.disabled = false;
            }
          },
        },
      },
      icon('download', 14),
      '导出脱敏 JSON'
    );

    openModal({
      title: '脱敏导出 Trace Bundle',
      content: el(
        'div',
        { className: 'col' },
        el(
          'div',
          { className: 'callout callout--info' },
          icon('shield', 16),
          el('span', {
            text: '默认启用强制脱敏（redact: true）：清除密钥/Token/宿主机路径，并以单次盐值假名化飞书 ID。',
          })
        ),
        el('div', { className: 'form-field' }, el('label', { className: 'form-label', text: '模式范围' }), modeSelect),
        el('div', { className: 'form-field' }, el('label', { className: 'form-label', text: '贡献者筛选（可选）' }), contribInput),
        el('div', { className: 'form-field' }, el('label', { className: 'form-label', text: '起始时间 since（可选）' }), sinceInput)
      ),
      footer: [
        el('button', { type: 'button', className: 'btn', text: '取消', on: { click: () => closeModal() } }),
        exportBtn,
      ],
    });
  }

  function openImportModal(container) {
    const jsonArea = el('textarea', {
      className: 'textarea mono',
      placeholder: '粘贴 botmux-trace-bundle (schemaVersion: 1) JSON 内容，或通过下方按钮选择本地 .json 文件…',
    });
    const fileNameLabel = el('span', { className: 'form-hint', text: '未选择文件' });
    const fileInput = el('input', {
      type: 'file',
      accept: '.json,application/json',
      className: 'sr-only',
      on: {
        change: async (e) => {
          const epoch = getOverlayEpoch();
          const file = e.target.files?.[0];
          if (!file) return;
          fileNameLabel.textContent = `${file.name} (${Math.round(file.size / 1024)} KB)`;
          try {
            const text = await file.text();
            if (epoch !== getOverlayEpoch() || isOverlayLocked()) return;
            jsonArea.value = text;
          } catch (err) {
            if (epoch === getOverlayEpoch() && !isOverlayLocked()) {
              toast(`读取文件失败：${err.message}`, 'danger', 3600, { epoch });
            }
          }
        },
      },
    });

    const importBtn = el(
      'button',
      {
        type: 'button',
        className: 'btn btn--primary',
        on: {
          click: async () => {
            const raw = jsonArea.value.trim();
            if (!raw) {
              toast('请粘贴或选择 Trace Bundle JSON', 'warning');
              return;
            }
            let parsed;
            try {
              parsed = JSON.parse(raw);
            } catch {
              toast('JSON 格式无效，请检查内容', 'danger');
              return;
            }
            const epoch = getOverlayEpoch();
            importBtn.disabled = true;
            try {
              const res = await api.importTraces(parsed);
              if (epoch !== getOverlayEpoch() || isOverlayLocked()) return;
              closeModal();
              toast(
                `导入完成：新增 ${fmtNum(res?.imported)}，跳过重复 ${fmtNum(res?.skipped)}，总计 ${fmtNum(res?.total)}`,
                'success',
                4500,
                { epoch }
              );
              await render(container);
            } catch (err) {
              if (
                err?.code !== 'AUTH_CANCELLED' &&
                !isStaleAuthError(err) &&
                !isReadAuthRequiredError(err) &&
                epoch === getOverlayEpoch() &&
                !isOverlayLocked()
              ) {
                toast(`导入 Bundle 失败：${err.message}`, 'danger', 3600, { epoch });
              }
            } finally {
              importBtn.disabled = false;
            }
          },
        },
      },
      icon('upload', 14),
      '校验并导入'
    );

    openModal({
      title: '导入团队 Trace Bundle',
      size: 'lg',
      content: el(
        'div',
        { className: 'col' },
        el(
          'div',
          { className: 'row' },
          el(
            'button',
            {
              type: 'button',
              className: 'btn btn--sm',
              on: { click: () => fileInput.click() },
            },
            '选择 .json 文件'
          ),
          fileInput,
          fileNameLabel
        ),
        jsonArea
      ),
      footer: [
        el('button', { type: 'button', className: 'btn', text: '取消', on: { click: () => closeModal() } }),
        importBtn,
      ],
    });
  }

  function paint(container) {
    clear(container);

    const a = analytics || {};
    const totalTraces = a.totalTraces ?? listData.total ?? 0;
    const oncallCount = a.byMode?.oncall ?? 0;
    const generalCount = a.byMode?.general ?? 0;
    const keywords = Array.isArray(a.topKeywords) ? a.topKeywords.slice(0, 10) : [];
    const topSkills = Array.isArray(a.topSkills) ? a.topSkills : [];
    const contributors = Array.isArray(a.byContributor) ? a.byContributor : [];
    const statusKeys = Object.keys(a.byStatus || {});
    const statusOptions = Array.from(new Set(['active', 'closed', 'resolved', 'failed', ...statusKeys]));

    const tableCardHost = el('div', { className: 'card-body card-body--flush' });

    // 1. Compact Analytics Strip
    const analyticsCard = el(
      'section',
      { className: 'card analytics-strip' },
      el(
        'div',
        { className: 'col' },
        el(
          'div',
          { className: 'metric-mini-grid' },
          miniMetric('总 Trace', fmtNum(totalTraces)),
          miniMetric('未覆盖 Skill', fmtNum(a.uncoveredTraces ?? 0)),
          miniMetric('平均轮次', a.avgTurns !== undefined ? Number(a.avgTurns).toFixed(1) : '—'),
          miniMetric('平均工具步', a.avgToolCalls !== undefined ? Number(a.avgToolCalls).toFixed(1) : '—')
        ),
        el(
          'div',
          { className: 'col' },
          el(
            'div',
            { className: 'row row--between form-hint num' },
            el('span', { text: `Oncall ${fmtNum(oncallCount)} vs 普通 ${fmtNum(generalCount)}` }),
            el('span', { text: `错误率 ${a.errorRate !== undefined ? fmtPct(a.errorRate) : '—'}` })
          ),
          renderRatioBar(oncallCount, generalCount)
        ),
        keywords.length > 0
          ? el(
              'div',
              { className: 'row' },
              el('span', { className: 'form-hint', text: '高频词：' }),
              keywords.map((kw) =>
                chip(`${kw.term} (${kw.count})`, {
                  clickable: true,
                  onClick: () => {
                    filters.q = kw.term;
                    filters.offset = 0;
                    searchInput.value = kw.term;
                    reloadListOnly(tableCardHost);
                  },
                })
              )
            )
          : null
      ),
      renderDailyStackedBarChart(a.byDay || [])
    );

    // 2. Filter Bar
    const searchInput = el('input', {
      type: 'search',
      className: 'input input--sm',
      placeholder: '搜索信号、标题、ID…',
      value: filters.q,
      on: {
        input: (e) => {
          const epoch = getOverlayEpoch();
          filters.q = e.target.value;
          filters.offset = 0;
          window.clearTimeout(searchTimer);
          searchTimer = window.setTimeout(() => {
            if (epoch !== getOverlayEpoch() || isOverlayLocked()) return;
            reloadListOnly(tableCardHost);
          }, 260);
        },
      },
    });

    const statusSelect = el(
      'select',
      {
        className: 'select select--sm',
        on: {
          change: (e) => {
            filters.status = e.target.value;
            filters.offset = 0;
            reloadListOnly(tableCardHost);
          },
        },
      },
      el('option', { value: '', text: '全部状态', selected: !filters.status }),
      statusOptions.map((st) => el('option', { value: st, text: st, selected: filters.status === st }))
    );

    const skillSelect = el(
      'select',
      {
        className: 'select select--sm',
        on: {
          change: (e) => {
            filters.skill = e.target.value;
            filters.offset = 0;
            reloadListOnly(tableCardHost);
          },
        },
      },
      el('option', { value: '', text: '全部 Skill', selected: !filters.skill }),
      topSkills.map((sk) =>
        el('option', {
          value: sk.skill,
          text: `${sk.skill} (${sk.hits})`,
          selected: filters.skill === sk.skill,
        })
      )
    );

    const contribSelect = el(
      'select',
      {
        className: 'select select--sm',
        on: {
          change: (e) => {
            filters.contributor = e.target.value;
            filters.offset = 0;
            reloadListOnly(tableCardHost);
          },
        },
      },
      el('option', { value: '', text: '全部贡献者', selected: !filters.contributor }),
      contributors.map((c) =>
        el('option', {
          value: c.contributor,
          text: `${c.contributor} (${c.count})`,
          selected: filters.contributor === c.contributor,
        })
      )
    );

    const modeOptions = [
      ['', '全部'],
      ['oncall', 'Oncall'],
      ['general', '普通'],
      ['unknown', '未知'],
    ];
    const modeControl = el(
      'div',
      { className: 'segmented', role: 'group', 'aria-label': 'Trace 模式筛选' },
      modeOptions.map(([val, label], idx) =>
        el('button', {
          type: 'button',
          className: `segmented-btn${filters.mode === val ? ' is-active' : ''}`,
          text: label,
          on: {
            click: () => {
              filters.mode = val;
              filters.offset = 0;
              for (const btn of modeControl.children) btn.classList.remove('is-active');
              modeControl.children[idx]?.classList.add('is-active');
              reloadListOnly(tableCardHost);
            },
          },
        })
      )
    );

    const filterCard = el(
      'section',
      { className: 'card' },
      el(
        'div',
        { className: 'card-header' },
        el('div', { className: 'row' }, modeControl, statusSelect, skillSelect, contribSelect, searchInput),
        el(
          'div',
          { className: 'row' },
          el(
            'button',
            {
              type: 'button',
              className: 'btn btn--sm',
              on: { click: () => openExportModal() },
            },
            icon('download', 14),
            '脱敏导出 Bundle'
          ),
          el(
            'button',
            {
              type: 'button',
              className: 'btn btn--primary btn--sm',
              on: { click: () => openImportModal(container) },
            },
            icon('upload', 14),
            '导入团队 Bundle'
          )
        )
      ),
      tableCardHost
    );

    paintTraceTable(tableCardHost);

    // 3. Collapsible Team Contributions & Detour Insights
    const insightsCard = buildInsightsCard(a);

    container.appendChild(el('div', { className: 'view-stack' }, analyticsCard, filterCard, insightsCard));
  }

  function paintTraceTable(host) {
    clear(host);
    const items = Array.isArray(listData?.items) ? listData.items : [];
    const total = Number(listData?.total) || items.length;

    if (items.length === 0) {
      host.appendChild(renderEmpty('没有符合条件的 Trace', '可调整筛选条件或导入团队脱敏 Bundle。'));
      return;
    }

    const tbody = el(
      'tbody',
      null,
      items.map((item) => {
        const traceId = item.traceId || item.id || item.sessionId;
        const skills = Array.isArray(item.loadedSkills) ? item.loadedSkills : [];
        const errCount = item.errorCount ?? item.metrics?.errorCount ?? 0;
        const toolCount = item.toolCallCount ?? item.metrics?.toolCallCount ?? 0;

        return el(
          'tr',
          {
            className: 'is-clickable',
            on: { click: () => openTraceDetail(traceId) },
          },
          el(
            'td',
            null,
            badge(
              item.mode === 'oncall' ? 'Oncall' : item.mode === 'general' ? '普通' : '未知',
              item.mode === 'oncall' ? 'accent' : item.mode === 'general' ? 'info' : 'neutral'
            )
          ),
          el(
            'td',
            null,
            el(
              'div',
              { className: 'col' },
              el('span', { className: 'cell-truncate', title: extractTraceSignal(item), text: extractTraceSignal(item) }),
              el('span', { className: 'form-hint mono', text: traceId })
            )
          ),
          el('td', null, traceStatusBadge(item.status)),
          el(
            'td',
            { className: 'num' },
            el('span', { text: `${fmtNum(item.turnCount ?? 0)} 轮 / ${fmtNum(toolCount)} 工具` }),
            errCount > 0 ? el('span', { className: 'delta-neg', text: ` · ${errCount} 错` }) : null
          ),
          el(
            'td',
            null,
            skills.length === 0
              ? badge('未覆盖', 'warning')
              : el(
                  'div',
                  { className: 'row' },
                  skills.slice(0, 3).map((s) => chip(String(s), { mono: true })),
                  skills.length > 3 ? chip(`+${skills.length - 3}`) : null
                )
          ),
          el('td', null, el('span', { className: 'form-hint', text: item.contributor || item.chatLabel || 'local' })),
          el(
            'td',
            { className: 'num form-hint', title: fmtDate(item.updatedAt || item.createdAt) },
            fmtRelative(item.updatedAt || item.createdAt)
          )
        );
      })
    );

    const table = el(
      'div',
      { className: 'table-wrap' },
      el(
        'table',
        { className: 'data-table' },
        el(
          'thead',
          null,
          el(
            'tr',
            null,
            ['模式', '信号 / 摘要', '状态', '步数 / 错误', 'Loaded Skills', '贡献者', '更新时间'].map((h) =>
              el('th', { text: h })
            )
          )
        ),
        tbody
      )
    );

    const startIdx = filters.offset + 1;
    const endIdx = Math.min(total, filters.offset + items.length);
    const hasPrev = filters.offset > 0;
    const hasNext = filters.offset + items.length < total;

    const pager = el(
      'div',
      { className: 'card-header' },
      el('span', { className: 'form-hint num', text: `显示第 ${startIdx}–${endIdx} 条，共 ${fmtNum(total)} 条` }),
      el(
        'div',
        { className: 'row' },
        el('button', {
          type: 'button',
          className: 'btn btn--xs',
          text: '上一页',
          disabled: !hasPrev,
          on: {
            click: () => {
              filters.offset = Math.max(0, filters.offset - PAGE_LIMIT);
              reloadListOnly(host);
            },
          },
        }),
        el('button', {
          type: 'button',
          className: 'btn btn--xs',
          text: '下一页',
          disabled: !hasNext,
          on: {
            click: () => {
              filters.offset += PAGE_LIMIT;
              reloadListOnly(host);
            },
          },
        })
      )
    );

    host.appendChild(table);
    host.appendChild(pager);
  }

  function buildInsightsCard(a) {
    const contributors = Array.isArray(a?.byContributor) ? a.byContributor : [];
    const detours = Array.isArray(a?.detourTraces) ? a.detourTraces : [];

    const body = el(
      'div',
      { className: `card-body grid-2${insightsExpanded ? '' : ' is-hidden'}` },
      el(
        'div',
        { className: 'col' },
        el('h3', { className: 'card-title', text: '贡献者分布' }),
        contributors.length === 0
          ? el('span', { className: 'form-hint', text: '暂无团队贡献数据' })
          : el(
              'div',
              { className: 'table-wrap' },
              el(
                'table',
                { className: 'data-table' },
                el(
                  'thead',
                  null,
                  el('tr', null, ['贡献者', 'Trace 数', '均轮次', '均工具', '错误'].map((h) => el('th', { text: h })))
                ),
                el(
                  'tbody',
                  null,
                  contributors.map((c) =>
                    el(
                      'tr',
                      null,
                      el('td', { text: c.contributor || 'unknown' }),
                      el('td', { className: 'num', text: fmtNum(c.count) }),
                      el('td', { className: 'num', text: Number(c.avgTurns || 0).toFixed(1) }),
                      el('td', { className: 'num', text: Number(c.avgTools || 0).toFixed(1) }),
                      el('td', { className: 'num', text: fmtNum(c.errorCount || 0) })
                    )
                  )
                )
              )
            )
      ),
      el(
        'div',
        { className: 'col' },
        el('h3', { className: 'card-title', text: 'Top 弯路 Trace（高步数 / 高错误）' }),
        detours.length === 0
          ? el('span', { className: 'form-hint', text: '暂无弯路告警 Trace' })
          : el(
              'div',
              { className: 'col' },
              detours.map((d) =>
                el(
                  'div',
                  {
                    className: 'wiki-summary-card',
                    on: { click: () => openTraceDetail(d.traceId) },
                  },
                  el(
                    'div',
                    { className: 'row row--between' },
                    el('strong', { className: 'cell-truncate', text: d.title || d.traceId }),
                    badge(
                      d.mode === 'oncall' ? 'Oncall' : d.mode === 'general' ? '普通' : '未知',
                      d.mode === 'oncall' ? 'accent' : d.mode === 'general' ? 'info' : 'neutral'
                    )
                  ),
                  el(
                    'div',
                    { className: 'row form-hint num' },
                    el('span', { text: `${fmtNum(d.turnCount)} 轮` }),
                    el('span', { text: `· ${fmtNum(d.toolCallCount)} 工具` }),
                    el('span', { className: d.errorCount > 0 ? 'delta-neg' : '', text: `· ${fmtNum(d.errorCount)} 错误` })
                  )
                )
              )
            )
      )
    );

    const toggleIconHost = el('span', { className: 'btn-icon' }, icon(insightsExpanded ? 'chevronDown' : 'chevronRight', 14));

    return el(
      'section',
      { className: 'card' },
      el(
        'div',
        { className: 'card-header' },
        el(
          'div',
          { className: 'card-title-group' },
          el('h2', { className: 'card-title', text: '团队贡献与弯路洞察' }),
          el('span', {
            className: 'card-subtitle',
            text: `${contributors.length} 位贡献者 · ${detours.length} 条高步数弯路 Trace`,
          })
        ),
        el(
          'button',
          {
            type: 'button',
            className: 'btn btn--sm',
            on: {
              click: () => {
                insightsExpanded = !insightsExpanded;
                body.classList.toggle('is-hidden', !insightsExpanded);
                clear(toggleIconHost);
                toggleIconHost.appendChild(icon(insightsExpanded ? 'chevronDown' : 'chevronRight', 14));
              },
            },
          },
          toggleIconHost,
          '展开 / 收起'
        )
      ),
      body
    );
  }

  return { render };
}

function miniMetric(label, value) {
  return el(
    'div',
    { className: 'metric-mini' },
    el('span', { className: 'metric-mini-label', text: label }),
    el('span', { className: 'metric-mini-value', text: value })
  );
}

function kvItem(label, value, subNote = '') {
  return el(
    'div',
    { className: 'kv-item' },
    el('span', { className: 'kv-key', text: label }),
    el('span', { className: 'kv-val num', text: value }),
    subNote ? el('span', { className: 'kv-sub', text: subNote }) : null
  );
}
