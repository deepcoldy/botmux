// View 5: RSI Eval Lab — A/B Benchmark runner, Gate PASS/FAIL Hero, 5-Dimension bars, Per-Case Checkpoint comparison, Eval Case Library, Run History.

import { api, isReadAuthRequiredError, isStaleAuthError } from '../lib/api.js';
import { renderComparisonBar } from '../lib/charts.js';
import {
  badge,
  chip,
  clear,
  el,
  fmtBytes,
  fmtDate,
  fmtNum,
  fmtPct,
  getOverlayEpoch,
  icon,
  isOverlayLocked,
  progressEl,
  renderEmpty,
  renderError,
  renderLoading,
  toast,
} from '../lib/dom.js';

function statusBadge(status) {
  if (status === 'improved') return badge('↑ 改进', 'success');
  if (status === 'regressed') return badge('↓ 回归', 'danger');
  return badge('= 持平', 'neutral');
}

function difficultyBadge(diff) {
  if (diff === 'hard') return badge('hard', 'danger');
  if (diff === 'medium') return badge('medium', 'warning');
  return badge('easy', 'success');
}

function modeBadge(mode) {
  if (mode === 'oncall') return badge('Oncall', 'accent');
  if (mode === 'general') return badge('普通', 'info');
  return badge('未知', 'neutral');
}

function gateMeta(gate) {
  if (gate === 'pass') {
    return { cls: 'gate-badge--pass', iconName: 'check', heroText: 'GATE PASS', callout: 'callout--success', shortText: 'PASS', tone: 'success' };
  }
  if (gate === 'insufficient_data') {
    return { cls: 'gate-badge--warn', iconName: 'alert', heroText: 'INSUFFICIENT DATA · 样本不足', callout: 'callout--warning', shortText: '样本不足', tone: 'warning' };
  }
  return { cls: 'gate-badge--fail', iconName: 'x', heroText: 'GATE FAIL', callout: 'callout--danger', shortText: 'FAIL', tone: 'danger' };
}

export function createEvalView(ctx) {
  let wikis = [];
  let runs = [];
  let cases = [];
  let activeRun = null;
  let selectedWikiId = '';
  let runningEval = false;

  // Case filters
  let caseModeFilter = '';
  let caseDiffFilter = '';
  let caseSearch = '';

  async function render(container) {
    const epoch = getOverlayEpoch();
    clear(container);
    container.appendChild(renderLoading('正在加载 RSI 评测实验室…'));

    try {
      const [wikisRes, runsRes, casesRes] = await Promise.all([
        api.getWikis().catch((err) => {
          if (isReadAuthRequiredError(err) || isStaleAuthError(err)) throw err;
          return [];
        }),
        api.getEvalRuns().catch((err) => {
          if (isReadAuthRequiredError(err) || isStaleAuthError(err)) throw err;
          return { runs: [] };
        }),
        api.getEvalCases().catch((err) => {
          if (isReadAuthRequiredError(err) || isStaleAuthError(err)) throw err;
          return { cases: [] };
        }),
      ]);
      if (epoch !== getOverlayEpoch() || isOverlayLocked()) return;

      wikis = Array.isArray(wikisRes) ? wikisRes : Array.isArray(wikisRes?.wikis) ? wikisRes.wikis : [];
      runs = Array.isArray(runsRes?.runs) ? runsRes.runs : Array.isArray(runsRes) ? runsRes : [];
      cases = Array.isArray(casesRes?.cases) ? casesRes.cases : Array.isArray(casesRes) ? casesRes : [];

      if (!selectedWikiId && wikis.length > 0) {
        selectedWikiId = wikis[0].id;
      }

      if (runs.length > 0) {
        const targetId = activeRun?.runId && runs.some((r) => r.runId === activeRun.runId)
          ? activeRun.runId
          : runs[0].runId;
        activeRun = await api.getEvalRun(targetId).catch((err) => {
          if (isReadAuthRequiredError(err) || isStaleAuthError(err)) throw err;
          return runs[0];
        });
        if (epoch !== getOverlayEpoch() || isOverlayLocked()) return;
      } else {
        activeRun = null;
      }

      paint(container);
    } catch (err) {
      if (isReadAuthRequiredError(err) || isStaleAuthError(err) || epoch !== getOverlayEpoch() || isOverlayLocked()) return;
      clear(container);
      container.appendChild(renderError('无法加载 RSI 评测数据', err, () => render(container)));
    }
  }

  async function selectRun(runId, container) {
    const epoch = getOverlayEpoch();
    try {
      const nextRun = await api.getEvalRun(runId);
      if (epoch !== getOverlayEpoch() || isOverlayLocked()) return;
      activeRun = nextRun;
      paint(container);
    } catch (err) {
      if (isReadAuthRequiredError(err) || isStaleAuthError(err) || epoch !== getOverlayEpoch() || isOverlayLocked()) return;
      toast(`加载评测详情失败：${err.message}`, 'danger', 3600, { epoch });
    }
  }

  async function handleRunEval(container) {
    if (runningEval) return;
    const epoch = getOverlayEpoch();
    runningEval = true;
    try {
      const payload = {};
      if (selectedWikiId) payload.wikiId = selectedWikiId;

      const result = await api.runEval(payload);
      if (epoch !== getOverlayEpoch() || isOverlayLocked()) return;
      activeRun = result;
      const gm = gateMeta(result?.gate);
      toast(
        `A/B 评测完成：Gate ${gm.shortText}（${fmtNum(result?.caseCount)} 题）`,
        gm.tone === 'success' ? 'success' : 'warning',
        5000,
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
        toast(`运行 A/B 评测失败：${err.message}`, 'danger', 3600, { epoch });
      }
    } finally {
      runningEval = false;
    }
  }

  function paint(container) {
    clear(container);

    // 1. Top Toolbar
    const activeWiki = wikis.find((w) => w.id === selectedWikiId) || wikis[0] || null;
    const revShort = activeWiki?.revision ? String(activeWiki.revision).slice(0, 7) : '';
    const candidateDisplay = revShort ? `current-wiki (${revShort})` : 'current-wiki';
    const candidateChip = chip(candidateDisplay, { mono: true });

    const wikiSelect = el(
      'select',
      {
        className: 'select select--sm',
        on: {
          change: (e) => {
            selectedWikiId = e.target.value;
            const nextWiki = wikis.find((w) => w.id === selectedWikiId) || null;
            const nextRev = nextWiki?.revision ? String(nextWiki.revision).slice(0, 7) : '';
            candidateChip.textContent = nextRev ? `current-wiki (${nextRev})` : 'current-wiki';
          },
        },
      },
      wikis.length === 0
        ? el('option', { value: '', text: '默认 Wiki' })
        : wikis.map((w) =>
            el('option', {
              value: w.id,
              text: w.label || w.id,
              selected: selectedWikiId === w.id,
            })
          )
    );

    const toolbar = el(
      'section',
      { className: 'card' },
      el(
        'div',
        { className: 'card-header' },
        el(
          'div',
          { className: 'row' },
          el('span', { className: 'form-label', text: 'Wiki' }),
          wikiSelect,
          el('span', { className: 'form-label', text: '对照快照' }),
          chip('empty-wiki', { mono: true }),
          el('span', { className: 'form-hint', text: 'vs' }),
          candidateChip,
          badge('Skill 同快照（未对比）', 'neutral'),
          chip('deterministic', { mono: true })
        ),
        el(
          'button',
          {
            type: 'button',
            className: 'btn btn--primary btn--sm',
            disabled: runningEval,
            on: { click: () => handleRunEval(container) },
          },
          icon('play', 13),
          runningEval ? '评测运行中…' : '运行 A/B 评测'
        )
      )
    );

    // 2. Hero Card + 5-Dimension Bars
    const heroCard = buildHeroCard(activeRun);

    // 3. Per-Case Comparison Table
    const comparisonCard = buildComparisonCard(activeRun);

    // 4. Lower Dual Area: Case Library + Run History
    const caseLibCard = buildCaseLibraryCard();
    const historyCard = buildRunHistoryCard(container);
    const lowerGrid = el('section', { className: 'grid-2' }, caseLibCard, historyCard);

    container.appendChild(
      el('div', { className: 'view-stack' }, toolbar, heroCard, comparisonCard, lowerGrid)
    );
  }

  function buildHeroCard(run) {
    if (!run) {
      return el(
        'section',
        { className: 'card' },
        renderEmpty(
          '尚无 RSI 评测运行记录',
          '点击上方「运行 A/B 评测」对当前 Compiled Wiki 与 Skill 快照执行五维门禁评测。'
        )
      );
    }

    const gm = gateMeta(run.gate);
    const skillsNotCompared = run.skillsCompared === false;
    const b = run.baseline || {};
    const c = run.candidate || {};
    const reasons = Array.isArray(run.gateReasons) ? run.gateReasons : [];

    const accDelta = (c.accuracy ?? 0) - (b.accuracy ?? 0);
    const reworkDelta = (c.reworkRate ?? 0) - (b.reworkRate ?? 0);
    const tokDelta = (c.avgPromptTokens ?? 0) - (b.avgPromptTokens ?? 0);
    const tokDeltaPct = (b.avgPromptTokens || 0) > 0 ? (tokDelta / b.avgPromptTokens) * 100 : 0;
    const noisyDelta = (c.noisyRate ?? 0) - (b.noisyRate ?? 0);
    const bytesDelta = (c.skillTotalBytes ?? 0) - (b.skillTotalBytes ?? 0);
    const linesDelta = (c.wikiIndexLines ?? 0) - (b.wikiIndexLines ?? 0);

    const dims = [
      {
        title: '准度 Accuracy',
        baseText: fmtPct(b.accuracy),
        candText: fmtPct(c.accuracy),
        deltaText: `${accDelta >= 0 ? '↑ +' : '↓ '}${(accDelta * 100).toFixed(1)}%`,
        tone: accDelta >= 0 ? 'success' : 'danger',
        baseVal: b.accuracy || 0,
        candVal: c.accuracy || 0,
        max: 1,
      },
      {
        title: '返工率 Rework',
        baseText: fmtPct(b.reworkRate),
        candText: fmtPct(c.reworkRate),
        deltaText: `${reworkDelta <= 0 ? '↓ ' : '↑ +'}${(reworkDelta * 100).toFixed(1)}%`,
        tone: reworkDelta <= 0 ? 'success' : 'danger',
        baseVal: b.reworkRate || 0,
        candVal: c.reworkRate || 0,
        max: 1,
      },
      {
        title: '平均 Prompt Tokens',
        baseText: fmtNum(Math.round(b.avgPromptTokens || 0)),
        candText: fmtNum(Math.round(c.avgPromptTokens || 0)),
        deltaText: `${tokDelta <= 0 ? '↓ ' : '↑ +'}${tokDeltaPct.toFixed(1)}%`,
        tone: tokDeltaPct <= 5 ? 'success' : tokDeltaPct <= 15 ? 'warning' : 'danger',
        baseVal: b.avgPromptTokens || 0,
        candVal: c.avgPromptTokens || 0,
      },
      {
        title: 'L1 索引 / Skill 体积',
        baseText: `${fmtNum(b.wikiIndexLines)} 行 · ${fmtBytes(b.skillTotalBytes)}`,
        candText: `${fmtNum(c.wikiIndexLines)} 行 · ${fmtBytes(c.skillTotalBytes)}`,
        deltaText: skillsNotCompared
          ? `${linesDelta >= 0 ? '+' : ''}${linesDelta} 行 / 未对比（同快照）`
          : `${linesDelta >= 0 ? '+' : ''}${linesDelta} 行 / ${bytesDelta >= 0 ? '+' : ''}${fmtBytes(bytesDelta)}`,
        tone: (c.wikiIndexLines || 0) <= 200 && bytesDelta <= 1500 ? 'success' : 'warning',
        baseVal: b.wikiIndexLines || 0,
        candVal: c.wikiIndexLines || 0,
        max: Math.max(200, b.wikiIndexLines || 0, c.wikiIndexLines || 0),
        stacked: true,
      },
      {
        title: '噪声率 Noisy Rate',
        baseText: fmtPct(b.noisyRate),
        candText: fmtPct(c.noisyRate),
        deltaText: `${noisyDelta <= 0 ? '↓ ' : '↑ +'}${(noisyDelta * 100).toFixed(1)}%`,
        tone: noisyDelta <= 0 && (c.noisyRate || 0) <= 0.25 ? 'success' : 'danger',
        baseVal: b.noisyRate || 0,
        candVal: c.noisyRate || 0,
        max: 1,
      },
    ];

    return el(
      'section',
      { className: 'card eval-hero' },
      el(
        'div',
        { className: 'eval-hero-top' },
        el(
          'div',
          { className: 'col' },
          el(
            'div',
            { className: 'row' },
            el(
              'span',
              { className: `gate-badge ${gm.cls}` },
              icon(gm.iconName, 16),
              gm.heroText
            ),
            el('strong', { text: `${run.baselineLabel || 'empty-wiki'} vs ${run.candidateLabel || 'current-wiki'}` }),
            run.wikiId ? chip(run.wikiId, { mono: true }) : null,
            skillsNotCompared ? badge('未对比（同快照）', 'warning') : null
          ),
          el(
            'div',
            { className: 'row form-hint num' },
            el('span', { text: `Run ID: ${run.runId}` }),
            el('span', { text: `· ${fmtDate(run.createdAt)}` }),
            el('span', { text: `· 共 ${fmtNum(run.caseCount)} 题` }),
            badge(`↑ 改进 ${fmtNum(run.improved)}`, 'success'),
            badge(`= 持平 ${fmtNum(run.unchanged)}`, 'neutral'),
            badge(`↓ 回归 ${fmtNum(run.regressed)}`, run.regressed > 0 ? 'danger' : 'neutral')
          )
        )
      ),
      reasons.length > 0
        ? el(
            'div',
            { className: `callout ${gm.callout}` },
            el(
              'div',
              { className: 'col' },
              el('strong', { text: 'Gate 门禁评估依据' }),
              el(
                'div',
                { className: 'col' },
                reasons.map((r) => el('span', { text: `• ${r}` }))
              )
            )
          )
        : null,
      el(
        'div',
        { className: 'dim-grid' },
        dims.map((d) =>
          el(
            'div',
            { className: 'dim-card' },
            el('div', { className: 'dim-title', text: d.title }),
            el(
              'div',
              { className: `dim-values${d.stacked ? ' dim-values--stacked' : ''}` },
              el('span', { className: 'dim-candidate', text: d.candText }),
              el('span', {
                className: `dim-delta ${
                  d.tone === 'success'
                    ? 'delta-pos'
                    : d.tone === 'danger'
                      ? 'delta-neg'
                      : 'delta-neutral'
                }`,
                text: d.deltaText,
              })
            ),
            renderComparisonBar(d.baseVal, d.candVal, { max: d.max, candidateTone: d.tone }),
            el('div', { className: 'form-hint num', text: `Baseline: ${d.baseText}` })
          )
        )
      )
    );
  }

  function buildComparisonCard(run) {
    const comparisons = Array.isArray(run?.comparisons) ? run.comparisons : [];
    if (!run || comparisons.length === 0) {
      return el(
        'section',
        { className: 'card' },
        el(
          'div',
          { className: 'card-header' },
          el('h2', { className: 'card-title', text: '逐题 A/B 对比明细' })
        ),
        renderEmpty('暂无逐题对比明细', '运行一次评测或从下方历史记录中选择一次运行。')
      );
    }

    const tbody = el('tbody');

    comparisons.forEach((cmp) => {
      const detailRow = el(
        'tr',
        { className: 'is-hidden' },
        el(
          'td',
          { colspan: '6' },
          buildCaseComparisonDetail(cmp, run.wikiId)
        )
      );

      const mainRow = el(
        'tr',
        {
          className: 'is-clickable',
          on: { click: () => detailRow.classList.toggle('is-hidden') },
        },
        el(
          'td',
          null,
          el(
            'div',
            { className: 'col' },
            el('strong', { text: cmp.title || cmp.caseId }),
            el('span', { className: 'form-hint mono', text: cmp.caseId })
          )
        ),
        el('td', null, modeBadge(cmp.mode)),
        el('td', null, statusBadge(cmp.status)),
        el(
          'td',
          { className: 'num' },
          el('span', { text: `${fmtPct(cmp.baselineScore)} → ${fmtPct(cmp.candidateScore)} ` }),
          el('span', {
            className: cmp.delta > 0 ? 'delta-pos' : cmp.delta < 0 ? 'delta-neg' : 'delta-neutral',
            text: `(${cmp.delta >= 0 ? '+' : ''}${(cmp.delta * 100).toFixed(1)}%)`,
          })
        ),
        el(
          'td',
          { className: 'num' },
          `${fmtNum(cmp.baselineTokens)} → ${fmtNum(cmp.candidateTokens)}`
        ),
        el(
          'td',
          { className: 'num form-hint col-nowrap' },
          `Wiki ${(cmp.matchedWikiPages || []).length} · Skill ${(cmp.matchedSkills || []).length}`
        )
      );

      tbody.appendChild(mainRow);
      tbody.appendChild(detailRow);
    });

    return el(
      'section',
      { className: 'card' },
      el(
        'div',
        { className: 'card-header' },
        el(
          'div',
          { className: 'card-title-group' },
          el('h2', { className: 'card-title', text: `逐题 A/B 对比明细（${comparisons.length} 题）` }),
          el('span', { className: 'card-subtitle', text: '点击任意行展开 Checkpoint 通过对比、命中 Wiki 页与 Skill' })
        )
      ),
      el(
        'div',
        { className: 'table-wrap' },
        el(
          'table',
          { className: 'data-table eval-comparison-table' },
          el(
            'thead',
            null,
            el(
              'tr',
              null,
              ['评测题', '模式', '结果', 'Baseline → Candidate', 'Tokens', '命中资产'].map((h, idx) =>
                el('th', { text: h, className: idx === 5 ? 'col-nowrap' : undefined })
              )
            )
          ),
          tbody
        )
      )
    );
  }

  function buildCaseComparisonDetail(cmp, wikiId) {
    const cps = Array.isArray(cmp.checkpointResults) ? cmp.checkpointResults : [];
    const wikiPages = Array.isArray(cmp.matchedWikiPages) ? cmp.matchedWikiPages : [];
    const matchedSkills = Array.isArray(cmp.matchedSkills) ? cmp.matchedSkills : [];

    return el(
      'div',
      { className: 'expand-panel' },
      el(
        'div',
        { className: 'row' },
        el('span', { className: 'form-label', text: '命中 Wiki 页：' }),
        wikiPages.length === 0
          ? el('span', { className: 'form-hint', text: '无' })
          : wikiPages.map((p) =>
              chip(p, {
                mono: true,
                clickable: true,
                onClick: () => ctx.navigate('memory', { wiki: wikiId || '', path: p }),
              })
            )
      ),
      el(
        'div',
        { className: 'row' },
        el('span', { className: 'form-label', text: '命中 Skill：' }),
        matchedSkills.length === 0
          ? el('span', { className: 'form-hint', text: '无' })
          : matchedSkills.map((s) => chip(s, { mono: true }))
      ),
      el('div', { className: 'form-label', text: `Checkpoints（${cps.length}）` }),
      cps.length === 0
        ? el('span', { className: 'form-hint', text: '无 checkpoint 细项' })
        : el(
            'div',
            { className: 'col' },
            cps.map((cp) =>
              el(
                'div',
                { className: 'checkpoint-row' },
                el(
                  'div',
                  { className: 'row' },
                  chip(cp.id || 'cp', { mono: true }),
                  el('span', { text: cp.description || '' })
                ),
                el(
                  'div',
                  { className: 'row' },
                  badge(`Base: ${cp.baselinePass ? 'PASS' : 'FAIL'}`, cp.baselinePass ? 'success' : 'danger'),
                  badge(`Cand: ${cp.candidatePass ? 'PASS' : 'FAIL'}`, cp.candidatePass ? 'success' : 'danger')
                )
              )
            )
          )
    );
  }

  function buildCaseLibraryCard() {
    const listHost = el('div', { className: 'card-body card-body--flush' });

    const paintCases = () => {
      clear(listHost);
      const q = caseSearch.trim().toLowerCase();
      const filtered = cases.filter((c) => {
        if (caseModeFilter && c.mode !== caseModeFilter) return false;
        if (caseDiffFilter && c.difficulty !== caseDiffFilter) return false;
        if (q) {
          const hay = `${c.caseId || ''} ${c.title || ''} ${c.inputSignal || ''} ${(c.tags || []).join(' ')}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      });

      if (filtered.length === 0) {
        listHost.appendChild(
          renderEmpty('暂无匹配评测题', '可在「执行轨迹」视图中点击「一键蒸馏为评测题」沉淀真实场景。')
        );
        return;
      }

      filtered.forEach((c) => {
        const detail = el(
          'div',
          { className: 'expand-panel is-hidden' },
          el(
            'div',
            { className: 'col' },
            el('span', { className: 'form-label', text: '输入信号 inputSignal' }),
            el('div', { text: c.inputSignal || '—' })
          ),
          c.referenceConclusion
            ? el(
                'div',
                { className: 'col' },
                el('span', { className: 'form-label', text: '参考结论' }),
                el('div', { className: 'card-subtitle', text: c.referenceConclusion })
              )
            : null,
          Array.isArray(c.expectedCheckpoints) && c.expectedCheckpoints.length > 0
            ? el(
                'div',
                { className: 'col' },
                el('span', { className: 'form-label', text: `期望检查点（${c.expectedCheckpoints.length}）` }),
                c.expectedCheckpoints.map((cp) =>
                  el(
                    'div',
                    { className: 'checkpoint-row' },
                    el('span', { text: `${cp.description || cp.id}` }),
                    badge(`权重 ${cp.weight ?? 1}`, 'neutral')
                  )
                )
              )
            : null
        );

        const trustPct = Math.round((Number(c.trustScore) || 0) * 100);

        listHost.appendChild(
          el(
            'div',
            { className: 'item-card' },
            el(
              'div',
              {
                className: 'row row--between',
                on: { click: () => detail.classList.toggle('is-hidden') },
              },
              el(
                'div',
                { className: 'row' },
                modeBadge(c.mode),
                difficultyBadge(c.difficulty || 'medium'),
                el('strong', { text: c.title || c.caseId })
              ),
              el('button', {
                type: 'button',
                className: 'btn btn--ghost btn--xs',
                text: '详情',
              })
            ),
            el(
              'div',
              { className: 'row row--between form-hint' },
              el(
                'div',
                { className: 'row' },
                el('span', { className: 'num', text: `可信度 ${trustPct}%` }),
                progressEl(trustPct, 100, trustPct >= 75 ? 'success' : 'warning'),
                c.feedbackVerdict ? badge(c.feedbackVerdict, 'info') : null
              ),
              el('div', { className: 'row' }, (c.tags || []).slice(0, 4).map((t) => chip(String(t))))
            ),
            detail
          )
        );
      });
    };

    paintCases();

    return el(
      'section',
      { className: 'card' },
      el(
        'div',
        { className: 'card-header' },
        el(
          'div',
          { className: 'card-title-group' },
          el('h2', { className: 'card-title', text: `评测题库（${cases.length}）` }),
          el('span', { className: 'card-subtitle', text: '从真实 Trace 蒸馏的高可信检查点基准集' })
        ),
        el(
          'div',
          { className: 'row' },
          el(
            'select',
            {
              className: 'select select--sm',
              on: {
                change: (e) => {
                  caseModeFilter = e.target.value;
                  paintCases();
                },
              },
            },
            [
              ['', '全部模式'],
              ['oncall', 'Oncall'],
              ['general', '普通'],
              ['unknown', '未知'],
            ].map(([v, label]) => el('option', { value: v, text: label, selected: caseModeFilter === v }))
          ),
          el(
            'select',
            {
              className: 'select select--sm',
              on: {
                change: (e) => {
                  caseDiffFilter = e.target.value;
                  paintCases();
                },
              },
            },
            [
              ['', '全部难度'],
              ['easy', 'easy'],
              ['medium', 'medium'],
              ['hard', 'hard'],
            ].map(([v, label]) => el('option', { value: v, text: label, selected: caseDiffFilter === v }))
          ),
          el('input', {
            type: 'search',
            className: 'input input--sm',
            placeholder: '筛选题目或标签…',
            value: caseSearch,
            on: {
              input: (e) => {
                caseSearch = e.target.value;
                paintCases();
              },
            },
          })
        )
      ),
      listHost
    );
  }

  function buildRunHistoryCard(container) {
    return el(
      'section',
      { className: 'card' },
      el(
        'div',
        { className: 'card-header' },
        el(
          'div',
          { className: 'card-title-group' },
          el('h2', { className: 'card-title', text: `历史评测运行（${runs.length}）` }),
          el('span', { className: 'card-subtitle', text: '点击任意运行切换上方对比面板' })
        )
      ),
      el(
        'div',
        { className: 'card-body card-body--flush' },
        runs.length === 0
          ? renderEmpty('尚无历史评测运行')
          : el(
              'div',
              { className: 'table-wrap' },
              el(
                'table',
                { className: 'data-table' },
                el(
                  'thead',
                  null,
                  el('tr', null, ['Gate', '对照标签', '准度', '题数', '时间'].map((h) => el('th', { text: h })))
                ),
                el(
                  'tbody',
                  null,
                  runs.map((r) => {
                    const isSelected = activeRun?.runId === r.runId;
                    return el(
                      'tr',
                      {
                        className: `is-clickable${isSelected ? ' is-selected' : ''}`,
                        on: { click: () => selectRun(r.runId, container) },
                      },
                      el(
                        'td',
                        null,
                        badge(gateMeta(r.gate).shortText, gateMeta(r.gate).tone)
                      ),
                      el(
                        'td',
                        null,
                        el('strong', { text: `${r.baselineLabel || 'base'} → ${r.candidateLabel || 'cand'}` })
                      ),
                      el('td', { className: 'num', text: fmtPct(r.candidate?.accuracy) }),
                      el('td', { className: 'num', text: fmtNum(r.caseCount) }),
                      el('td', { className: 'num form-hint', text: fmtDate(r.createdAt) })
                    );
                  })
                )
              )
            )
      )
    );
  }

  return { render };
}
