// View 4: Evolution Proposals — OpenLoop 4-state micro-feedback + Feishu card preview, Skill/Role/Repo proposals with bloat traffic-light & diff, Business Repo coverage.

import { api, isReadAuthRequiredError, isStaleAuthError } from '../lib/api.js';
import { renderBloatDeltaBar } from '../lib/charts.js';
import {
  badge,
  chip,
  clear,
  closeModal,
  copyText,
  el,
  fmtBytes,
  fmtDate,
  fmtNum,
  fmtRelative,
  getOverlayEpoch,
  icon,
  isOverlayLocked,
  openModal,
  progressEl,
  renderEmpty,
  renderError,
  renderLoading,
  toast,
} from '../lib/dom.js';
import { renderDiff, renderMarkdown } from '../lib/markdown.js';

const LOOP_STATUS_LABELS = {
  watching: '观察中',
  nudged: '已提醒',
  waiting_human: '待确认',
  escalated: '已升级',
  resolved: '已闭环',
  snoozed: '已延后',
  dismissed: '已忽略',
};

const PROPOSAL_KIND_LABELS = {
  skill: 'Skill',
  role: 'Role',
  business_skill: '业务 Skill',
  business_knowledge: '业务知识',
  wiki_policy: 'Wiki 策略',
};

function loopStatusBadge(status) {
  const s = String(status || '').toLowerCase();
  const text = LOOP_STATUS_LABELS[s] || status || '未知';
  if (s === 'escalated') return badge(text, 'danger');
  if (s === 'waiting_human' || s === 'nudged') return badge(text, 'warning');
  if (s === 'resolved') return badge(text, 'success');
  return badge(text, 'info');
}

function bloatBadge(risk, deltaPct) {
  const hasPct = deltaPct !== undefined && deltaPct !== null && !Number.isNaN(Number(deltaPct));
  const numPct = hasPct ? Number(deltaPct) : 0;
  const pctStr = hasPct ? `${numPct >= 0 ? '+' : ''}${numPct.toFixed(1)}%` : '';
  if (hasPct && numPct < 0) {
    return badge(`瘦身 ${numPct.toFixed(1)}%`, risk === 'high' ? 'warning' : 'success');
  }
  if (risk === 'high') return badge(`膨胀高风险 ${pctStr}`.trim(), 'danger');
  if (risk === 'medium') return badge(`膨胀注意 ${pctStr}`.trim(), 'warning');
  return badge(`体积健康 ${pctStr}`.trim(), 'success');
}

function repoItemStatusBadge(status) {
  if (status === 'active') return badge('active · 活跃', 'success');
  if (status === 'bloated') return badge('bloated · 膨胀', 'danger');
  if (status === 'stale') return badge('stale · 过期', 'warning');
  return badge('unused · 未使用', 'neutral');
}

/* ---------- Shared Feishu Digest Card Preview Modal ---------- */

function renderFeishuCardSafe(cardJson, items = []) {
  if (!cardJson || typeof cardJson !== 'object') {
    return el(
      'div',
      { className: 'feishu-card-preview' },
      el('div', { className: 'feishu-card-header', text: '每日认知确认卡（空）' }),
      el(
        'div',
        { className: 'feishu-card-body' },
        el('div', { className: 'form-hint', text: '当前无待聚合卡片内容。' })
      )
    );
  }

  const headerTitle =
    cardJson?.header?.title?.content ||
    cardJson?.header?.title?.text ||
    cardJson?.title ||
    'Botmux 每日认知确认卡';

  const elements = Array.isArray(cardJson?.elements)
    ? cardJson.elements
    : Array.isArray(cardJson?.body?.elements)
      ? cardJson.body.elements
      : [];

  const bodyNodes = [];

  if (elements.length > 0) {
    elements.forEach((elem) => {
      if (!elem || typeof elem !== 'object') return;
      if (elem.tag === 'hr') {
        bodyNodes.push(el('hr', { className: 'feishu-card-divider' }));
      } else if (elem.tag === 'markdown' && elem.content) {
        bodyNodes.push(renderMarkdown(String(elem.content)));
      } else if (elem.tag === 'div') {
        const text = elem.text?.content || elem.text?.text || '';
        if (text) bodyNodes.push(renderMarkdown(String(text)));
        if (Array.isArray(elem.fields)) {
          bodyNodes.push(
            el(
              'div',
              { className: 'kv-grid' },
              elem.fields.map((f) =>
                el('div', { className: 'kv-item' }, renderMarkdown(String(f?.text?.content || '')))
              )
            )
          );
        }
      } else if (elem.tag === 'note' && Array.isArray(elem.elements)) {
        const noteText = elem.elements
          .map((sub) => sub?.content || sub?.text || '')
          .filter(Boolean)
          .join(' · ');
        if (noteText) bodyNodes.push(el('div', { className: 'form-hint', text: noteText }));
      } else if (elem.tag === 'action' && Array.isArray(elem.actions)) {
        bodyNodes.push(
          el(
            'div',
            { className: 'row' },
            elem.actions.map((act) =>
              el('span', {
                className: `badge ${
                  act?.type === 'primary'
                    ? 'badge--accent'
                    : act?.type === 'danger'
                      ? 'badge--danger'
                      : ''
                }`,
                text: act?.text?.content || act?.text?.text || '操作',
              })
            )
          )
        );
      } else if (elem.tag === 'button') {
        bodyNodes.push(
          badge(elem?.text?.content || '按钮', elem?.type === 'primary' ? 'accent' : 'neutral')
        );
      }
    });
  } else if (Array.isArray(items) && items.length > 0) {
    items.forEach((it) => {
      bodyNodes.push(
        el(
          'div',
          { className: 'row row--between' },
          el('span', { text: it.title || it.loopId || '未命名条目' }),
          it.status ? loopStatusBadge(it.status) : null
        )
      );
    });
  } else {
    bodyNodes.push(el('div', { className: 'form-hint', text: '卡片中暂无展示元素。' }));
  }

  return el(
    'div',
    { className: 'feishu-card-preview' },
    el('div', { className: 'feishu-card-header', text: String(headerTitle) }),
    el('div', { className: 'feishu-card-body' }, bodyNodes)
  );
}

export async function openDigestPreviewModal() {
  const epoch = getOverlayEpoch();
  const bodyHost = el('div', { className: 'col' }, renderLoading('正在生成每日聚合确认卡预览…'));
  const opened = openModal({
    title: '每日聚合飞书确认卡预览',
    size: 'lg',
    content: bodyHost,
    epoch,
    footer: el('button', {
      type: 'button',
      className: 'btn btn--primary',
      text: '关闭',
      on: { click: () => closeModal() },
    }),
  });
  if (!opened) return;

  try {
    const data = await api.getDigestPreview();
    if (epoch !== getOverlayEpoch() || isOverlayLocked()) return;
    clear(bodyHost);

    const visualPane = renderFeishuCardSafe(data?.cardJson, data?.items);
    const jsonPane = el(
      'pre',
      { className: 'event-pre mono is-hidden', text: JSON.stringify(data?.cardJson || data, null, 2) }
    );

    const modeTabs = el(
      'div',
      { className: 'segmented' },
      el('button', {
        type: 'button',
        className: 'segmented-btn is-active',
        text: '飞书卡片视觉预览',
        on: {
          click: () => {
            visualPane.classList.remove('is-hidden');
            jsonPane.classList.add('is-hidden');
            modeTabs.children[0].classList.add('is-active');
            modeTabs.children[1].classList.remove('is-active');
          },
        },
      }),
      el('button', {
        type: 'button',
        className: 'segmented-btn',
        text: '原始 cardJson',
        on: {
          click: () => {
            visualPane.classList.add('is-hidden');
            jsonPane.classList.remove('is-hidden');
            modeTabs.children[0].classList.remove('is-active');
            modeTabs.children[1].classList.add('is-active');
          },
        },
      })
    );

    bodyHost.appendChild(
      el(
        'div',
        { className: 'row row--between' },
        el(
          'div',
          { className: 'row' },
          badge(`档位 ${data?.trustLevel || '—'}`, 'accent'),
          badge(data?.allowed ? '允许投递' : '暂不投递', data?.allowed ? 'success' : 'warning'),
          data?.delivery ? badge(`通道: ${data.delivery}`, 'neutral') : null
        ),
        modeTabs
      )
    );

    if (data?.reason) {
      bodyHost.appendChild(
        el('div', { className: 'callout callout--info', text: `判定依据：${data.reason}` })
      );
    }

    bodyHost.appendChild(visualPane);
    bodyHost.appendChild(jsonPane);
  } catch (err) {
    if (isReadAuthRequiredError(err) || isStaleAuthError(err) || epoch !== getOverlayEpoch() || isOverlayLocked()) return;
    clear(bodyHost);
    bodyHost.appendChild(renderError('无法加载确认卡预览', err));
  }
}

/* ---------- Main Evolution View ---------- */

export function createEvolutionView() {
  let loopStatusFilter = '';
  let proposalStatusFilter = '';
  let proposalKindFilter = '';

  let loops = [];
  let proposals = [];
  let repos = [];

  async function render(container) {
    const epoch = getOverlayEpoch();
    clear(container);
    container.appendChild(renderLoading('正在加载 OpenLoop、进化提案与业务仓覆盖率…'));

    try {
      const [loopsRes, proposalsRes, reposRes] = await Promise.all([
        api.getLoops(loopStatusFilter),
        api.getProposals({ status: proposalStatusFilter, kind: proposalKindFilter }),
        api.getBusinessRepos().catch((err) => {
          if (isReadAuthRequiredError(err) || isStaleAuthError(err)) throw err;
          return { repos: [] };
        }),
      ]);
      if (epoch !== getOverlayEpoch() || isOverlayLocked()) return;

      loops = Array.isArray(loopsRes?.items) ? loopsRes.items : Array.isArray(loopsRes) ? loopsRes : [];
      proposals = Array.isArray(proposalsRes?.items)
        ? proposalsRes.items
        : Array.isArray(proposalsRes)
          ? proposalsRes
          : [];
      repos = Array.isArray(reposRes?.repos) ? reposRes.repos : Array.isArray(reposRes) ? reposRes : [];

      paint(container);
    } catch (err) {
      if (isReadAuthRequiredError(err) || isStaleAuthError(err) || epoch !== getOverlayEpoch() || isOverlayLocked()) return;
      clear(container);
      container.appendChild(renderError('无法加载进化提案视图', err, () => render(container)));
    }
  }

  async function submitFeedback(loopId, payload, container) {
    const epoch = getOverlayEpoch();
    try {
      const res = await api.submitLoopFeedback(loopId, payload);
      if (epoch !== getOverlayEpoch() || isOverlayLocked()) return;
      const downgraded = res?.autoDowngraded || res?.trustLevel === 'L0' && payload.verdict === 'dismissed_noisy';
      toast(
        downgraded
          ? '已记录「太吵」反馈，连续误扰达到阈值已自动降级为 L0'
          : '微反馈已生效',
        downgraded ? 'warning' : 'success',
        4200,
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
        toast(`提交微反馈失败：${err.message}`, 'danger', 3600, { epoch });
      }
    }
  }

  function openProposalDecisionModal(proposal, decision, container) {
    const isApprove = decision === 'approved';
    const noteInput = el('textarea', {
      className: 'textarea',
      placeholder: isApprove
        ? '可选：批准备注或合入说明…'
        : '可选：拒绝原因（将反馈给后续编译周期）…',
    });

    const submitBtn = el('button', {
      type: 'button',
      className: `btn ${isApprove ? 'btn--success' : 'btn--danger'}`,
      text: isApprove ? '确认批准（导出补丁）' : '确认拒绝',
      on: {
        click: async () => {
          const epoch = getOverlayEpoch();
          submitBtn.disabled = true;
          try {
            const res = await api.decideProposal(proposal.proposalId, {
              decision,
              note: noteInput.value.trim() || undefined,
            });
            if (epoch !== getOverlayEpoch() || isOverlayLocked()) return;
            closeModal();
            const patchHint = res?.patchPath ? `，补丁已导出至 ${res.patchPath}` : '';
            toast(
              isApprove ? `提案已批准${patchHint}` : '提案已拒绝',
              isApprove ? 'success' : 'info',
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
              toast(`操作失败：${err.message}`, 'danger', 3600, { epoch });
            }
          } finally {
            submitBtn.disabled = false;
          }
        },
      },
    });

    openModal({
      title: isApprove ? '批准提案并导出补丁' : '拒绝进化提案',
      content: el(
        'div',
        { className: 'col' },
        el(
          'div',
          { className: `callout ${isApprove ? 'callout--info' : 'callout--warning'}` },
          el('span', {
            text: isApprove
              ? '安全保护：批准仅记录审核状态并导出补丁文件，绝不静默修改外部业务仓库。'
              : '拒绝后该提案状态将标记为 rejected，不会导出应用补丁。',
          })
        ),
        el('div', { className: 'form-hint mono', text: proposal.targetPath }),
        el(
          'div',
          { className: 'form-field' },
          el('label', { className: 'form-label', text: '审核备注（可选）' }),
          noteInput
        )
      ),
      footer: [
        el('button', { type: 'button', className: 'btn', text: '取消', on: { click: () => closeModal() } }),
        submitBtn,
      ],
    });
  }

  function paint(container) {
    clear(container);

    // Section 1: OpenLoops
    const loopStatusSelect = el(
      'select',
      {
        className: 'select select--sm',
        on: {
          change: (e) => {
            loopStatusFilter = e.target.value;
            render(container);
          },
        },
      },
      [
        ['', '全部状态'],
        ['watching', 'watching · 观察中'],
        ['nudged', 'nudged · 已提醒'],
        ['waiting_human', 'waiting_human · 待确认'],
        ['escalated', 'escalated · 已升级'],
        ['resolved', 'resolved · 已闭环'],
      ].map(([v, label]) => el('option', { value: v, text: label, selected: loopStatusFilter === v }))
    );

    const openLoopsCard = el(
      'section',
      { className: 'card' },
      el(
        'div',
        { className: 'card-header' },
        el(
          'div',
          { className: 'card-title-group' },
          el('h2', { className: 'card-title', text: `待确认 OpenLoop（${loops.length}）` }),
          el('span', { className: 'card-subtitle', text: '4 态微反馈实时校准注意力预算与知识纠正' })
        ),
        el(
          'div',
          { className: 'row' },
          loopStatusSelect,
          el(
            'button',
            {
              type: 'button',
              className: 'btn btn--sm',
              on: { click: () => openDigestPreviewModal() },
            },
            '预览每日聚合飞书卡'
          )
        )
      ),
      el(
        'div',
        { className: 'card-body card-body--flush' },
        loops.length === 0
          ? renderEmpty('当前无匹配 OpenLoop', '系统持续跟踪未闭环事项与待确认知识。')
          : loops.map((loop) => buildLoopItem(loop, container))
      )
    );

    // Section 2: Skill / Role / Business Repo Proposals
    const propStatusSelect = el(
      'select',
      {
        className: 'select select--sm',
        on: {
          change: (e) => {
            proposalStatusFilter = e.target.value;
            render(container);
          },
        },
      },
      [
        ['', '全部状态'],
        ['pending', 'pending · 待审核'],
        ['approved', 'approved · 已批准'],
        ['rejected', 'rejected · 已拒绝'],
      ].map(([v, label]) => el('option', { value: v, text: label, selected: proposalStatusFilter === v }))
    );

    const propKindSelect = el(
      'select',
      {
        className: 'select select--sm',
        on: {
          change: (e) => {
            proposalKindFilter = e.target.value;
            render(container);
          },
        },
      },
      [
        ['', '全部类型'],
        ['skill', 'Skill'],
        ['role', 'Role'],
        ['business_skill', '业务 Skill'],
        ['business_knowledge', '业务知识'],
        ['wiki_policy', 'Wiki 策略'],
      ].map(([v, label]) => el('option', { value: v, text: label, selected: proposalKindFilter === v }))
    );

    const proposalsCard = el(
      'section',
      { className: 'card' },
      el(
        'div',
        { className: 'card-header' },
        el(
          'div',
          { className: 'card-title-group' },
          el('h2', { className: 'card-title', text: `Skill / Role / 业务仓提案（${proposals.length}）` }),
          el('span', { className: 'card-subtitle', text: '带体积膨胀红绿灯与安全 Diff 审查；批准仅导出补丁' })
        ),
        el('div', { className: 'row' }, propStatusSelect, propKindSelect)
      ),
      el(
        'div',
        { className: 'card-body card-body--flush' },
        proposals.length === 0
          ? renderEmpty('暂无进化提案', '编译周期发现可沉淀的 Skill/Role 改进后将在此呈现。')
          : proposals.map((p) => buildProposalItem(p, container))
      )
    );

    // Section 3: Business Repos Coverage
    const reposCard = el(
      'section',
      { className: 'card' },
      el(
        'div',
        { className: 'card-header' },
        el(
          'div',
          { className: 'card-title-group' },
          el('h2', { className: 'card-title', text: `业务仓库覆盖率（${repos.length}）` }),
          el('span', { className: 'card-subtitle', text: '各业务仓 Skill 与 Knowledge 资产健康状态与 Trace 命中度' })
        )
      ),
      el(
        'div',
        { className: 'card-body col' },
        repos.length === 0
          ? renderEmpty('暂未关联业务仓库快照', '在插件配置中注册业务仓路径后即可监测 Skill 覆盖与膨胀状态。')
          : repos.map((repo) => buildRepoSnapshotCard(repo))
      )
    );

    container.appendChild(
      el('div', { className: 'view-stack' }, openLoopsCard, proposalsCard, reposCard)
    );
  }

  function buildLoopItem(loop, container) {
    const loopId = loop.loopId || loop.id;
    const entities = Array.isArray(loop.entities)
      ? loop.entities
      : loop.entity
        ? [loop.entity]
        : [];
    const evidences = Array.isArray(loop.evidenceIds)
      ? loop.evidenceIds
      : Array.isArray(loop.evidence)
        ? loop.evidence
        : [];
    const isOverdue = loop.dueAt && new Date(loop.dueAt).getTime() < Date.now() && loop.status !== 'resolved';

    // Inline panels for Snooze & Correct
    const snoozePanel = el(
      'div',
      { className: 'inline-action-panel is-hidden' },
      el('span', { className: 'form-hint', text: '选择延后时长：' }),
      [
        [60, '60 分钟'],
        [240, '4 小时'],
        [1440, '24 小时'],
      ].map(([mins, label]) =>
        el('button', {
          type: 'button',
          className: 'btn btn--xs',
          text: label,
          on: {
            click: () => submitFeedback(loopId, { verdict: 'snoozed', snoozeMinutes: mins }, container),
          },
        })
      ),
      el('button', {
        type: 'button',
        className: 'btn btn--ghost btn--xs',
        text: '取消',
        on: { click: () => snoozePanel.classList.add('is-hidden') },
      })
    );

    const correctionInput = el('input', {
      type: 'text',
      className: 'input input--sm',
      placeholder: '输入纠正说明（将写入 Wiki Inbox 供编译）…',
    });

    const correctPanel = el(
      'div',
      { className: 'inline-action-panel is-hidden' },
      correctionInput,
      el('button', {
        type: 'button',
        className: 'btn btn--primary btn--xs',
        text: '提交纠正',
        on: {
          click: () => {
            const text = correctionInput.value.trim();
            if (!text) {
              toast('请填写简短纠正内容', 'warning');
              return;
            }
            submitFeedback(loopId, { verdict: 'corrected', correctionText: text }, container);
          },
        },
      }),
      el('button', {
        type: 'button',
        className: 'btn btn--ghost btn--xs',
        text: '取消',
        on: { click: () => correctPanel.classList.add('is-hidden') },
      })
    );

    return el(
      'div',
      { className: 'item-card' },
      el(
        'div',
        { className: 'row row--between' },
        el(
          'div',
          { className: 'row' },
          badge(loop.kind || 'open_loop', 'accent'),
          loopStatusBadge(loop.status),
          isOverdue ? badge('已逾期', 'danger') : null,
          el('strong', { text: loop.title || loopId })
        ),
        loop.dueAt
          ? el('span', { className: 'form-hint num', text: `截止 ${fmtDate(loop.dueAt)}` })
          : loop.updatedAt
            ? el('span', { className: 'form-hint num', text: fmtRelative(loop.updatedAt) })
            : null
      ),
      loop.summary || loop.description
        ? el('div', { className: 'card-subtitle', text: loop.summary || loop.description })
        : null,
      entities.length > 0 || evidences.length > 0
        ? el(
            'div',
            { className: 'row' },
            entities.map((e) => chip(`实体: ${String(e)}`)),
            evidences.map((ev) => chip(`证据: ${String(ev)}`, { mono: true }))
          )
        : null,
      el(
        'div',
        { className: 'feedback-bar' },
        el(
          'button',
          {
            type: 'button',
            className: 'btn btn--success btn--xs',
            on: { click: () => submitFeedback(loopId, { verdict: 'accepted' }, container) },
          },
          icon('check', 12),
          '采纳'
        ),
        el('button', {
          type: 'button',
          className: 'btn btn--xs',
          text: '延后',
          on: {
            click: () => {
              correctPanel.classList.add('is-hidden');
              snoozePanel.classList.toggle('is-hidden');
            },
          },
        }),
        el('button', {
          type: 'button',
          className: 'btn btn--warning btn--xs',
          text: '太吵',
          on: { click: () => submitFeedback(loopId, { verdict: 'dismissed_noisy' }, container) },
        }),
        el('button', {
          type: 'button',
          className: 'btn btn--xs',
          text: '纠正',
          on: {
            click: () => {
              snoozePanel.classList.add('is-hidden');
              correctPanel.classList.toggle('is-hidden');
              if (!correctPanel.classList.contains('is-hidden')) {
                correctionInput.focus();
              }
            },
          },
        })
      ),
      snoozePanel,
      correctPanel
    );
  }

  function buildProposalItem(p, container) {
    const diffContainer = el('div', { className: 'is-hidden' }, renderDiff(p.diff || ''));
    const statusTone =
      p.status === 'approved' ? 'success' : p.status === 'rejected' ? 'danger' : 'warning';
    const gateTone =
      p.evalGateStatus === 'pass' ? 'success' : p.evalGateStatus === 'fail' ? 'danger' : 'neutral';
    const isPending = p.status === 'pending';

    return el(
      'div',
      { className: 'item-card' },
      el(
        'div',
        { className: 'row row--between' },
        el(
          'div',
          { className: 'row' },
          badge(p.status || 'pending', statusTone),
          badge(PROPOSAL_KIND_LABELS[p.kind] || p.kind || 'proposal', 'accent'),
          p.repoName ? chip(`仓库: ${p.repoName}`) : null,
          p.evalGateStatus ? badge(`Eval Gate: ${p.evalGateStatus}`, gateTone) : null
        ),
        el('span', { className: 'form-hint num', text: fmtDate(p.createdAt) })
      ),
      el('strong', { text: p.title || p.proposalId }),
      el('div', { className: 'form-hint mono', text: p.targetPath || '' }),
      p.rationale ? el('div', { text: p.rationale }) : null,
      Array.isArray(p.evidenceIds) && p.evidenceIds.length > 0
        ? el(
            'div',
            { className: 'row' },
            el('span', { className: 'form-hint', text: '证据:' }),
            p.evidenceIds.map((id) => chip(String(id), { mono: true }))
          )
        : null,
      el(
        'div',
        { className: 'bloat-meter' },
        bloatBadge(p.bloatRisk || 'low', p.deltaPct),
        el('span', {
          className: 'form-hint num',
          text: `${fmtBytes(p.beforeBytes)} → ${fmtBytes(p.afterBytes)} (${p.deltaBytes >= 0 ? '+' : ''}${fmtBytes(p.deltaBytes)})`,
        }),
        renderBloatDeltaBar(p.deltaPct || 0, p.bloatRisk || 'low')
      ),
      p.reviewNote
        ? el('div', { className: 'form-hint', text: `审核备注：${p.reviewNote}` })
        : null,
      el(
        'div',
        { className: 'row' },
        el('button', {
          type: 'button',
          className: 'btn btn--xs',
          text: '展开 / 收起 Diff',
          on: { click: () => diffContainer.classList.toggle('is-hidden') },
        }),
        el(
          'button',
          {
            type: 'button',
            className: 'btn btn--xs',
            on: { click: () => copyText(p.diff || '', '补丁 Diff 已复制') },
          },
          icon('copy', 12),
          '复制补丁'
        ),
        isPending
          ? el('button', {
              type: 'button',
              className: 'btn btn--success btn--xs',
              text: '批准（导出补丁）',
              on: { click: () => openProposalDecisionModal(p, 'approved', container) },
            })
          : null,
        isPending
          ? el('button', {
              type: 'button',
              className: 'btn btn--danger btn--xs',
              text: '拒绝',
              on: { click: () => openProposalDecisionModal(p, 'rejected', container) },
            })
          : null
      ),
      diffContainer
    );
  }

  function buildRepoSnapshotCard(repo) {
    const items = Array.isArray(repo.items) ? repo.items : [];
    const coverageVal =
      typeof repo.coverage === 'number'
        ? repo.coverage
        : typeof repo.coverageRate === 'number'
          ? repo.coverageRate
          : null;
    const coveragePct = coverageVal !== null ? (coverageVal <= 1 ? coverageVal * 100 : coverageVal) : null;
    const bloatCount =
      repo.bloatCount ??
      repo.bloatItems ??
      items.filter((i) => i.status === 'bloated').length;

    return el(
      'div',
      { className: 'card' },
      el(
        'div',
        { className: 'card-header' },
        el(
          'div',
          { className: 'row' },
          el('strong', { text: repo.name || '未命名仓库' }),
          badge(`Skill ${fmtNum(repo.skillsCount ?? items.filter((i) => i.kind === 'skill').length)}`, 'accent'),
          badge(`Knowledge ${fmtNum(repo.knowledgeCount ?? items.filter((i) => i.kind !== 'skill').length)}`, 'info'),
          bloatCount > 0 ? badge(`膨胀 ${fmtNum(bloatCount)}`, 'danger') : badge('零膨胀', 'success')
        ),
        coveragePct !== null
          ? el(
              'div',
              { className: 'row' },
              el('span', { className: 'form-hint num', text: `Trace 覆盖率 ${coveragePct.toFixed(0)}%` }),
              progressEl(coveragePct, 100, coveragePct >= 60 ? 'success' : 'warning')
            )
          : null
      ),
      el(
        'div',
        { className: 'card-body card-body--flush' },
        items.length === 0
          ? renderEmpty('该仓库下暂无 Skill / Knowledge 清单')
          : el(
              'div',
              { className: 'table-wrap' },
              el(
                'table',
                { className: 'data-table' },
                el(
                  'thead',
                  null,
                  el('tr', null, ['路径', '类型', '标题', '行数 / 体积', 'Trace 命中', '状态'].map((h) => el('th', { text: h })))
                ),
                el(
                  'tbody',
                  null,
                  items.map((it) =>
                    el(
                      'tr',
                      null,
                      el('td', { className: 'mono cell-truncate', title: it.path, text: it.path || '' }),
                      el('td', null, badge(it.kind || 'skill', 'neutral')),
                      el('td', { text: it.title || '—' }),
                      el('td', { className: 'num', text: `${fmtNum(it.lines)} 行 · ${fmtBytes(it.bytes)}` }),
                      el('td', { className: 'num', text: fmtNum(it.traceHits ?? 0) }),
                      el('td', null, repoItemStatusBadge(it.status))
                    )
                  )
                )
              )
            )
      )
    );
  }

  return { render };
}
