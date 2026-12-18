// View 1: Overview — Trust Level ladder, Attention Budget, 4 KPI Cards, Wiki Summaries, Compile Timeline.

import {
  api,
  isReadAuthRequiredError,
  isStaleAuthError,
  setAuthRequiredForReads,
  setAuthRequiredForWrites,
} from '../lib/api.js';
import { renderRatioBar } from '../lib/charts.js';
import {
  badge,
  chip,
  clear,
  el,
  fmtDate,
  fmtNum,
  fmtPct,
  fmtRelative,
  getOverlayEpoch,
  icon,
  isOverlayLocked,
  openModal,
  closeModal,
  progressEl,
  renderEmpty,
  renderError,
  renderLoading,
  toast,
} from '../lib/dom.js';
import { openDigestPreviewModal } from './evolution.js';

const TRUST_LEVELS = [
  { id: 'L0', label: 'L0 静默观察', desc: '仅编译记忆与记录 OpenLoop，不主动推送打扰' },
  { id: 'L1', label: 'L1 每日聚合', desc: '按低打扰节奏生成每日确认卡，等待人工确认' },
  { id: 'L2', label: 'L2 主动提醒', desc: '在每日注意力预算内主动发送高价值提醒' },
  { id: 'L3', label: 'L3 自主推进', desc: '允许高置信度草拟提案与自动跟进闭环' },
];

const TEMPLATE_LABELS = {
  team: '团队库',
  personal: '个人库',
  research: '研究库',
};

function lintBadge(status, errCount = 0) {
  if (status === 'pass') return badge('Lint PASS', 'success');
  if (status === 'fail') return badge(`Lint FAIL (${errCount})`, 'danger');
  return badge('Lint 未知', 'neutral');
}

function runStatusBadge(status) {
  if (status === 'completed') return badge('已完成', 'success');
  if (status === 'rolled_back') return badge('已回滚', 'warning');
  if (status === 'failed') return badge('失败', 'danger');
  if (status === 'noop') return badge('无变更', 'neutral');
  return badge(status || '未知', 'neutral');
}

export function createOverviewView(ctx) {
  let latestData = null;
  let busyCompile = false;
  let busyTrust = false;

  async function render(container) {
    const epoch = getOverlayEpoch();
    clear(container);
    container.appendChild(renderLoading('正在读取系统总览…'));

    try {
      const data = await api.getOverview();
      if (epoch !== getOverlayEpoch() || isOverlayLocked()) return;
      latestData = data;
      if (typeof data?.authRequiredForWrites === 'boolean') {
        setAuthRequiredForWrites(data.authRequiredForWrites);
      }
      if (typeof data?.authRequiredForReads === 'boolean') {
        setAuthRequiredForReads(data.authRequiredForReads);
      }
      ctx.updateGlobalStatus(data);
      paint(container, data);
    } catch (err) {
      if (isReadAuthRequiredError(err) || isStaleAuthError(err) || epoch !== getOverlayEpoch() || isOverlayLocked()) return;
      clear(container);
      container.appendChild(
        renderError('无法加载系统总览', err, () => render(container))
      );
    }
  }

  async function handleTrustChange(level, container) {
    if (busyTrust || latestData?.trustLevel === level) return;
    const epoch = getOverlayEpoch();
    busyTrust = true;
    try {
      await api.setTrustLevel(level);
      if (epoch !== getOverlayEpoch() || isOverlayLocked()) return;
      toast(`信任档位已切换为 ${level}`, 'success', 3600, { epoch });
      await render(container);
    } catch (err) {
      if (
        err?.code !== 'AUTH_CANCELLED' &&
        !isStaleAuthError(err) &&
        !isReadAuthRequiredError(err) &&
        epoch === getOverlayEpoch() &&
        !isOverlayLocked()
      ) {
        toast(`切换信任档位失败：${err.message}`, 'danger', 3600, { epoch });
      }
    } finally {
      busyTrust = false;
    }
  }

  async function handleCompile(dryRun, container) {
    if (busyCompile) return;
    const wikis = Array.isArray(latestData?.wikis) ? latestData.wikis : [];

    // If multiple wikis exist, offer quick picker or compile default all
    const execute = async (wikiId) => {
      const epoch = getOverlayEpoch();
      busyCompile = true;
      try {
        const payload = { dryRun: Boolean(dryRun), scanTraces: true };
        if (wikiId) payload.wikiId = wikiId;
        const result = await api.runCompile(payload);
        if (epoch !== getOverlayEpoch() || isOverlayLocked()) return;
        const modeText = dryRun ? 'Dry-Run 预演' : '编译执行';
        const tone =
          result?.status === 'failed'
            ? 'danger'
            : result?.status === 'rolled_back'
              ? 'warning'
              : 'success';
        toast(
          `${modeText}完成（${result?.status || 'ok'}）：扫描 ${fmtNum(result?.tracesScanned)} Trace，消费 ${fmtNum(result?.inboxConsumed)} Inbox`,
          tone,
          5000,
          { epoch }
        );
        if (dryRun || result?.error || result?.status === 'rolled_back') {
          openCompileResultModal(result, epoch);
        }
        await render(container);
      } catch (err) {
        if (
          err?.code !== 'AUTH_CANCELLED' &&
          !isStaleAuthError(err) &&
          !isReadAuthRequiredError(err) &&
          epoch === getOverlayEpoch() &&
          !isOverlayLocked()
        ) {
          toast(`编译请求失败：${err.message}`, 'danger', 3600, { epoch });
        }
      } finally {
        busyCompile = false;
      }
    };

    if (wikis.length <= 1) {
      await execute(wikis[0]?.id);
      return;
    }

    const select = el(
      'select',
      { className: 'select' },
      el('option', { value: '', text: `全部 Wiki（${wikis.length} 个）` }),
      wikis.map((w) => el('option', { value: w.id, text: `${w.label || w.id} (${w.id})` }))
    );

    openModal({
      title: dryRun ? '执行 Dry-Run 预演编译' : '执行双轨编译',
      content: el(
        'div',
        { className: 'col' },
        el('div', {
          className: 'form-hint',
          text: dryRun
            ? 'Dry-Run 仅预览编译变更与 Lint 校验，不会写入磁盘或创建 Git 提交。'
            : '单写者双轨编译将扫描增量 Trace 与 Inbox 便签，更新 Compiled Wiki 并生成提案。',
        }),
        el(
          'div',
          { className: 'form-field' },
          el('label', { className: 'form-label', text: '目标 Wiki' }),
          select
        )
      ),
      footer: [
        el('button', {
          type: 'button',
          className: 'btn',
          text: '取消',
          on: { click: () => closeModal() },
        }),
        el('button', {
          type: 'button',
          className: 'btn btn--primary',
          text: dryRun ? '开始 Dry-Run' : '开始编译',
          on: {
            click: () => {
              const target = select.value;
              closeModal();
              execute(target);
            },
          },
        }),
      ],
    });
  }

  function openCompileResultModal(run, epoch = undefined) {
    openModal({
      title: run?.dryRun ? 'Dry-Run 预演结果' : '编译运行详情',
      epoch,
      content: el(
        'div',
        { className: 'col' },
        el(
          'div',
          { className: 'row' },
          runStatusBadge(run?.status),
          run?.dryRun ? badge('DRY-RUN', 'accent') : null,
          run?.wikiId ? chip(run.wikiId, { mono: true }) : null,
          run?.commitSha ? chip(String(run.commitSha).slice(0, 8), { mono: true }) : null
        ),
        el('p', { text: run?.summary || '无摘要信息' }),
        run?.error
          ? el('div', { className: 'callout callout--danger', text: run.error })
          : null,
        el(
          'div',
          { className: 'kv-grid' },
          kvCell('扫描 Trace', fmtNum(run?.tracesScanned)),
          kvCell('消费 Inbox', fmtNum(run?.inboxConsumed)),
          kvCell('新建页', fmtNum(run?.wikiPagesCreated)),
          kvCell('更新页', fmtNum(run?.wikiPagesUpdated)),
          kvCell('生成提案', fmtNum(run?.skillProposalsCreated)),
          kvCell('生成 OpenLoop', fmtNum(run?.openLoopsCreated))
        )
      ),
      footer: el('button', {
        type: 'button',
        className: 'btn btn--primary',
        text: '关闭',
        on: { click: () => closeModal() },
      }),
    });
  }

  function paint(container, data) {
    clear(container);

    const trustLevel = data?.trustLevel || 'L0';
    const trustMeta = TRUST_LEVELS.find((t) => t.id === trustLevel) || TRUST_LEVELS[0];
    const budget = data?.attentionBudget || {};
    const cap = Math.max(1, Number(budget.dailyNudgeCap) || 1);
    const used = Math.max(0, Number(budget.nudgesUsedToday) || 0);
    const remaining =
      budget.remainingNudges !== undefined
        ? Number(budget.remainingNudges)
        : Math.max(0, cap - used);
    const consecutiveNoisy = Number(budget.consecutiveNoisy) || 0;

    const wikis = Array.isArray(data?.wikis) ? data.wikis : [];
    const totalPages = wikis.reduce((acc, w) => acc + (Number(w.pageCount) || 0), 0);
    const totalInbox = wikis.reduce((acc, w) => acc + (Number(w.pendingInboxNotes) || 0), 0);
    const anyLintFail = wikis.some((w) => w.lintStatus === 'fail');
    const allLintPass = wikis.length > 0 && wikis.every((w) => w.lintStatus === 'pass');
    const primaryWiki = wikis[0] || null;
    const maxIndexRatioWiki = wikis.reduce((best, cur) => {
      const curRatio = (Number(cur.indexLines) || 0) / Math.max(1, Number(cur.indexMaxLines) || 200);
      const bestRatio = best
        ? (Number(best.indexLines) || 0) / Math.max(1, Number(best.indexMaxLines) || 200)
        : -1;
      return curRatio > bestRatio ? cur : best;
    }, primaryWiki);

    const l1Lines = Number(maxIndexRatioWiki?.indexLines) || 0;
    const l1Max = Number(maxIndexRatioWiki?.indexMaxLines) || 200;
    const l1Variant = l1Lines > l1Max ? 'danger' : l1Lines > l1Max * 0.85 ? 'warning' : 'success';

    const traces = data?.traces || {};
    const openLoops = data?.openLoops || {};
    const proposals = data?.proposals || {};
    const latestEval = data?.latestEval || null;
    const recentRuns = Array.isArray(data?.recentRuns) ? data.recentRuns : [];

    // 1. Top Control Strip
    const controlCard = el(
      'section',
      { className: 'card control-strip' },
      el(
        'div',
        { className: 'control-strip-top' },
        el(
          'div',
          { className: 'trust-ladder' },
          el('span', { className: 'form-label', text: '信任档位' }),
          el(
            'div',
            { className: 'trust-steps', role: 'group', 'aria-label': '信任档位 L0 至 L3' },
            TRUST_LEVELS.map((t) =>
              el('button', {
                type: 'button',
                className: `trust-step${trustLevel === t.id ? ' is-active' : ''}`,
                text: t.id,
                title: `${t.label}：${t.desc}`,
                on: { click: () => handleTrustChange(t.id, container) },
              })
            )
          ),
          el('span', { className: 'trust-desc', text: `${trustMeta.label} · ${trustMeta.desc}` })
        ),
        el(
          'div',
          { className: 'row' },
          el(
            'button',
            {
              type: 'button',
              className: 'btn btn--primary btn--sm',
              on: { click: () => handleCompile(false, container) },
            },
            icon('play', 13),
            '执行编译'
          ),
          el(
            'button',
            {
              type: 'button',
              className: 'btn btn--sm',
              on: { click: () => handleCompile(true, container) },
            },
            'Dry-Run'
          ),
          el(
            'button',
            {
              type: 'button',
              className: 'btn btn--sm',
              on: { click: () => openDigestPreviewModal() },
            },
            '查看确认卡预览'
          )
        )
      ),
      consecutiveNoisy >= 2
        ? el(
            'div',
            {
              className: `callout ${consecutiveNoisy >= 3 ? 'callout--danger' : 'callout--warning'}`,
            },
            icon('alert', 16),
            el('span', {
              text:
                consecutiveNoisy >= 3
                  ? `连续误扰次数已达 ${consecutiveNoisy} 次，系统已触发保护性降级至 L0。显式上调档位将重置误扰计数。`
                  : `近期连续收到 ${consecutiveNoisy} 次「太吵」反馈（达到 3 次将自动降级至 L0），建议检查 OpenLoop 触发阈值。`,
            })
          )
        : null,
      el(
        'div',
        { className: 'budget-strip' },
        el(
          'div',
          { className: 'budget-meter' },
          el(
            'div',
            { className: 'row row--between' },
            el('span', { className: 'form-hint', text: '今日注意力预算' }),
            el('span', {
              className: 'form-hint num',
              text: `已用 ${used} / ${cap}（剩余 ${remaining}）`,
            })
          ),
          progressEl(used, cap, used >= cap ? 'warning' : 'accent')
        ),
        el(
          'div',
          { className: 'row' },
          budget.inQuietHours ? badge('当前免打扰时段', 'warning') : badge('活跃窗口内', 'success'),
          badge(`冷却 ${fmtNum(budget.cooldownMinutes)} 分钟`, 'neutral'),
          consecutiveNoisy > 0
            ? badge(`连续误扰 ${consecutiveNoisy}/3`, consecutiveNoisy >= 2 ? 'warning' : 'neutral')
            : badge('零连续误扰', 'neutral')
        )
      )
    );

    // 2. Four Core KPI Cards
    const kpiWiki = el(
      'div',
      {
        className: 'card kpi-card kpi-card--clickable',
        on: { click: () => ctx.navigate('memory') },
      },
      el(
        'div',
        { className: 'kpi-label' },
        el('span', { text: 'Wiki 健康度' }),
        lintBadge(anyLintFail ? 'fail' : allLintPass ? 'pass' : 'unknown', wikis.reduce((a, w) => a + (w.lintErrorCount || 0), 0))
      ),
      el('div', { className: 'kpi-value', text: `${fmtNum(totalPages)} 页` }),
      progressEl(l1Lines, l1Max, l1Variant),
      el(
        'div',
        { className: 'kpi-meta' },
        el('span', { className: 'num', text: `L1 索引 ${l1Lines}/${l1Max} 行` }),
        el('span', { className: 'num', text: `待编译 Inbox ${fmtNum(totalInbox)}` })
      )
    );

    const kpiTraces = el(
      'div',
      {
        className: 'card kpi-card kpi-card--clickable',
        on: { click: () => ctx.navigate('traces') },
      },
      el(
        'div',
        { className: 'kpi-label' },
        el('span', { text: 'Trace 累计' }),
        badge(`观测 ${fmtNum(data?.observations?.eventsIngested || 0)}`, 'neutral')
      ),
      el('div', { className: 'kpi-value', text: fmtNum(traces.total || 0) }),
      renderRatioBar(traces.oncall || 0, traces.general || 0),
      el(
        'div',
        { className: 'kpi-meta' },
        el('span', { className: 'num', text: `Oncall ${fmtNum(traces.oncall || 0)} · 普通 ${fmtNum(traces.general || 0)}` }),
        el('span', { text: traces.lastIngestedAt ? fmtRelative(traces.lastIngestedAt) : '暂无摄入' })
      )
    );

    const kpiPending = el(
      'div',
      {
        className: 'card kpi-card kpi-card--clickable',
        on: { click: () => ctx.navigate('evolution') },
      },
      el(
        'div',
        { className: 'kpi-label' },
        el('span', { text: '待处理事项' }),
        (openLoops.overdueCount || 0) > 0
          ? badge(`逾期 ${openLoops.overdueCount}`, 'danger')
          : badge('无逾期', 'success')
      ),
      el('div', {
        className: 'kpi-value',
        text: fmtNum((openLoops.totalActive || 0) + (proposals.pending || 0)),
      }),
      el(
        'div',
        { className: 'kpi-meta' },
        el('span', { className: 'num', text: `活跃 OpenLoop ${fmtNum(openLoops.totalActive || 0)}` }),
        el('span', { className: 'num', text: `待审提案 ${fmtNum(proposals.pending || 0)}` })
      ),
      el(
        'div',
        { className: 'kpi-meta' },
        el('span', {
          className: 'form-hint num',
          text: `历史提案：已批 ${fmtNum(proposals.approved || 0)} / 已拒 ${fmtNum(proposals.rejected || 0)}`,
        })
      )
    );

    const accDelta =
      latestEval && latestEval.baseline && latestEval.candidate
        ? latestEval.candidate.accuracy - latestEval.baseline.accuracy
        : null;
    const tokDeltaPct =
      latestEval && latestEval.baseline?.avgPromptTokens > 0
        ? ((latestEval.candidate.avgPromptTokens - latestEval.baseline.avgPromptTokens) /
            latestEval.baseline.avgPromptTokens) *
          100
        : null;

    const kpiEval = el(
      'div',
      {
        className: 'card kpi-card kpi-card--clickable',
        on: { click: () => ctx.navigate('eval') },
      },
      el(
        'div',
        { className: 'kpi-label' },
        el('span', { text: '最新 RSI Gate' }),
        latestEval
          ? latestEval.gate === 'pass'
            ? badge('GATE PASS', 'success')
            : latestEval.gate === 'insufficient_data'
              ? badge('样本不足', 'warning')
              : badge('GATE FAIL', 'danger')
          : badge('未运行', 'neutral')
      ),
      el('div', {
        className: 'kpi-value',
        text: latestEval && Number(latestEval.caseCount) > 0 ? fmtPct(latestEval.candidate?.accuracy) : '—',
      }),
      el(
        'div',
        { className: 'kpi-meta' },
        el('span', {
          className: accDelta === null ? 'delta-neutral' : accDelta >= 0 ? 'delta-pos' : 'delta-neg',
          text:
            accDelta === null
              ? '尚无评测基线'
              : `准度 ${accDelta >= 0 ? '+' : ''}${(accDelta * 100).toFixed(1)}%`,
        }),
        el('span', {
          className:
            tokDeltaPct === null ? 'delta-neutral' : tokDeltaPct <= 0 ? 'delta-pos' : 'delta-neg',
          text:
            tokDeltaPct === null
              ? ''
              : `Token ${tokDeltaPct >= 0 ? '+' : ''}${tokDeltaPct.toFixed(1)}%`,
        })
      ),
      latestEval
        ? el(
            'div',
            { className: 'kpi-meta' },
            el('span', {
              className: 'form-hint num',
              text: `${latestEval.caseCount} 题 · ↑${latestEval.improved} / =${latestEval.unchanged} / ↓${latestEval.regressed}`,
            })
          )
        : null
    );

    const kpiGrid = el('section', { className: 'grid-4' }, kpiWiki, kpiTraces, kpiPending, kpiEval);

    // 3. Dual-Column Lower Section
    const wikisCard = el(
      'section',
      { className: 'card' },
      el(
        'div',
        { className: 'card-header' },
        el(
          'div',
          { className: 'card-title-group' },
          el('h2', { className: 'card-title', text: 'Compiled Wiki 实例' }),
          el('span', { className: 'card-subtitle', text: '点击任意知识库直达记忆阅读器与 Lint 状态' })
        ),
        badge(`${wikis.length} 个实例`, 'neutral')
      ),
      el(
        'div',
        { className: 'card-body col' },
        wikis.length === 0
          ? renderEmpty('暂未配置 Compiled Wiki', '在插件配置中添加 wiki 实例后即可在此查看。')
          : wikis.map((w) => {
              const maxL = Number(w.indexMaxLines) || 200;
              const curL = Number(w.indexLines) || 0;
              const pVariant = curL > maxL ? 'danger' : curL > maxL * 0.85 ? 'warning' : 'success';
              return el(
                'div',
                {
                  className: 'wiki-summary-card',
                  on: { click: () => ctx.navigate('memory', { wiki: w.id }) },
                },
                el(
                  'div',
                  { className: 'row row--between' },
                  el(
                    'div',
                    { className: 'row' },
                    el('strong', { text: w.label || w.id }),
                    badge(TEMPLATE_LABELS[w.template] || w.template || 'wiki', 'accent')
                  ),
                  lintBadge(w.lintStatus, w.lintErrorCount)
                ),
                progressEl(curL, maxL, pVariant),
                el(
                  'div',
                  { className: 'row row--between form-hint' },
                  el('span', { className: 'num', text: `L1 ${curL}/${maxL} 行 · 共 ${fmtNum(w.pageCount)} 页` }),
                  el('span', { className: 'num', text: `Inbox ${fmtNum(w.pendingInboxNotes)} 待编译` })
                ),
                el(
                  'div',
                  { className: 'row row--between form-hint' },
                  el(
                    'span',
                    null,
                    '最近编译：',
                    fmtRelative(w.lastCompiledAt)
                  ),
                  w.revision ? chip(String(w.revision).slice(0, 8), { mono: true }) : null
                )
              );
            })
      )
    );

    const runsCard = el(
      'section',
      { className: 'card' },
      el(
        'div',
        { className: 'card-header' },
        el(
          'div',
          { className: 'card-title-group' },
          el('h2', { className: 'card-title', text: '最近编译记录' }),
          el('span', { className: 'card-subtitle', text: '单写者双轨编译与自动回滚时间线' })
        ),
        badge(`${recentRuns.length} 条记录`, 'neutral')
      ),
      el(
        'div',
        { className: 'card-body card-body--flush' },
        recentRuns.length === 0
          ? renderEmpty('尚无编译记录', '点击上方「执行编译」或「Dry-Run」启动首次编译。')
          : el(
              'div',
              { className: 'timeline-list' },
              recentRuns.slice(0, 12).map((r) =>
                el(
                  'div',
                  { className: 'timeline-item' },
                  el(
                    'div',
                    { className: 'timeline-rail' },
                    el('span', {
                      className: `status-dot ${
                        r.status === 'completed'
                          ? 'status-dot--ok'
                          : r.status === 'failed'
                            ? 'status-dot--err'
                            : r.status === 'rolled_back'
                              ? 'status-dot--warn'
                              : 'status-dot--neutral'
                      }`,
                    })
                  ),
                  el(
                    'div',
                    { className: 'timeline-body' },
                    el(
                      'div',
                      { className: 'row row--between' },
                      el(
                        'div',
                        { className: 'row' },
                        runStatusBadge(r.status),
                        r.dryRun ? badge('Dry-Run', 'info') : null,
                        r.wikiId ? chip(r.wikiId, { mono: true }) : null,
                        r.commitSha ? chip(String(r.commitSha).slice(0, 8), { mono: true }) : null
                      ),
                      el('span', {
                        className: 'form-hint num',
                        title: fmtDate(r.finishedAt || r.startedAt),
                        text: fmtRelative(r.finishedAt || r.startedAt),
                      })
                    ),
                    el('div', { text: r.summary || r.error || '完成编译周期' }),
                    el(
                      'div',
                      { className: 'row form-hint num' },
                      el('span', { text: `Trace ${fmtNum(r.tracesScanned)}` }),
                      el('span', { text: `· Inbox ${fmtNum(r.inboxConsumed)}` }),
                      el('span', { text: `· +${fmtNum(r.wikiPagesCreated)} / ~${fmtNum(r.wikiPagesUpdated)} 页` }),
                      (r.skillProposalsCreated || 0) > 0
                        ? el('span', { text: `· 提案 +${fmtNum(r.skillProposalsCreated)}` })
                        : null,
                      (r.openLoopsCreated || 0) > 0
                        ? el('span', { text: `· OpenLoop +${fmtNum(r.openLoopsCreated)}` })
                        : null
                    )
                  )
                )
              )
            )
      )
    );

    const lowerGrid = el('section', { className: 'grid-2' }, wikisCard, runsCard);

    container.appendChild(el('div', { className: 'view-stack' }, controlCard, kpiGrid, lowerGrid));
  }

  return { render };
}

function kvCell(label, value) {
  return el(
    'div',
    { className: 'kv-item' },
    el('span', { className: 'kv-key', text: label }),
    el('span', { className: 'kv-val num', text: value })
  );
}
