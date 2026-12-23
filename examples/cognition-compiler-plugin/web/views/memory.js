// View 2: Memory Wiki — Dual Wiki switcher, L1/L2 tree, safe Markdown reader, frontmatter, backlinks, Git diff & rollback, Lint, Inbox writer.

import { api, isReadAuthRequiredError, isStaleAuthError } from '../lib/api.js';
import {
  badge,
  chip,
  clear,
  closeDrawer,
  closeModal,
  el,
  fmtBytes,
  fmtDate,
  fmtNum,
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
import { renderDiff, renderMarkdown, stripFrontmatter } from '../lib/markdown.js';

const L2_CATEGORIES = [
  { key: 'entities', label: 'entities · 实体' },
  { key: 'topics', label: 'topics · 主题' },
  { key: 'decisions', label: 'decisions · 决策' },
  { key: 'preferences', label: 'preferences · 偏好' },
  { key: 'patterns', label: 'patterns · 模式' },
];

const ROOT_DOCS = [
  { path: 'index.md', label: 'index.md · 总目', field: 'indexMd' },
  { path: 'SCHEMA.md', label: 'SCHEMA.md · 规范', field: 'schemaMd' },
  { path: 'log.md', label: 'log.md · 编译日志', field: 'logMd' },
];

export function createMemoryView(ctx) {
  let wikis = [];
  let activeWikiId = '';
  let treeData = null;
  let activeSelection = { kind: 'root', path: 'index.md' };
  let activePageData = null;
  let treeFilter = '';
  const collapsedGroups = new Set();

  async function render(container, params = {}) {
    const epoch = getOverlayEpoch();
    clear(container);
    container.appendChild(renderLoading('正在加载 Compiled Wiki…'));

    try {
      const listRes = await api.getWikis();
      if (epoch !== getOverlayEpoch() || isOverlayLocked()) return;
      wikis = Array.isArray(listRes) ? listRes : Array.isArray(listRes?.wikis) ? listRes.wikis : [];
      if (wikis.length === 0) {
        clear(container);
        container.appendChild(
          el(
            'div',
            { className: 'card' },
            renderEmpty('暂无已配置的 Wiki 实例', '请先在插件配置中注册至少一个 Compiled Wiki 目录。')
          )
        );
        return;
      }

      if (params.wiki && wikis.some((w) => w.id === params.wiki)) {
        activeWikiId = params.wiki;
      } else if (!activeWikiId || !wikis.some((w) => w.id === activeWikiId)) {
        activeWikiId = wikis[0].id;
      }

      treeData = await api.getWikiTree(activeWikiId);
      if (epoch !== getOverlayEpoch() || isOverlayLocked()) return;

      if (params.path) {
        await selectPathFromLink(params.path, container, false);
        if (epoch !== getOverlayEpoch() || isOverlayLocked()) return;
      } else {
        if (!activeSelection || !selectionExistsInTree(activeSelection, treeData)) {
          activeSelection = { kind: 'root', path: 'index.md' };
          activePageData = null;
        }
        if (activeSelection.kind === 'page') {
          activePageData = await fetchPageSafe(activeWikiId, activeSelection.path);
          if (epoch !== getOverlayEpoch() || isOverlayLocked()) return;
        }
      }

      paint(container);
    } catch (err) {
      if (isReadAuthRequiredError(err) || isStaleAuthError(err) || epoch !== getOverlayEpoch() || isOverlayLocked()) return;
      clear(container);
      container.appendChild(renderError('无法加载记忆 Wiki', err, () => render(container, params)));
    }
  }

  function selectionExistsInTree(sel, tree) {
    if (!sel || !tree) return false;
    if (sel.kind === 'root') return ROOT_DOCS.some((r) => r.path === sel.path);
    if (sel.kind === 'inbox') return (tree.inbox || []).some((n) => n.filename === sel.filename);
    if (sel.kind === 'page') return (tree.pages || []).some((p) => p.path === sel.path);
    return false;
  }

  async function fetchPageSafe(wikiId, pagePath) {
    const epoch = getOverlayEpoch();
    try {
      return await api.getWikiPage(wikiId, pagePath);
    } catch (err) {
      if (isReadAuthRequiredError(err) || isStaleAuthError(err) || epoch !== getOverlayEpoch() || isOverlayLocked()) {
        return null;
      }
      toast(`读取页面失败：${err.message}`, 'danger', 3600, { epoch });
      return null;
    }
  }

  async function switchWiki(wikiId, container) {
    if (wikiId === activeWikiId) return;
    activeWikiId = wikiId;
    activeSelection = { kind: 'root', path: 'index.md' };
    activePageData = null;
    await render(container, { wiki: wikiId });
  }

  async function selectPathFromLink(targetPath, container, shouldRepaint = true) {
    const epoch = getOverlayEpoch();
    const clean = String(targetPath || '').replace(/^\.?\//, '');
    if (ROOT_DOCS.some((r) => r.path === clean)) {
      activeSelection = { kind: 'root', path: clean };
      activePageData = null;
      if (shouldRepaint) paint(container);
      return;
    }
    const inboxMatch = (treeData?.inbox || []).find(
      (item) => item.filename === clean || `inbox/${item.filename}` === clean
    );
    if (inboxMatch) {
      activeSelection = { kind: 'inbox', filename: inboxMatch.filename };
      activePageData = null;
      if (shouldRepaint) paint(container);
      return;
    }
    activeSelection = { kind: 'page', path: clean };
    activePageData = await fetchPageSafe(activeWikiId, clean);
    if (epoch !== getOverlayEpoch() || isOverlayLocked()) return;
    if (shouldRepaint) paint(container);
  }

  async function handleRunLint(container) {
    const epoch = getOverlayEpoch();
    try {
      const res = await api.lintWiki(activeWikiId);
      if (epoch !== getOverlayEpoch() || isOverlayLocked()) return;
      const lint = res?.lint || res;
      if (treeData) treeData.lint = lint;
      toast(
        lint?.ok
          ? 'Lint 校验通过（0 错误）'
          : `Lint 发现 ${(lint?.errors || []).length} 个错误`,
        lint?.ok ? 'success' : 'warning',
        3600,
        { epoch }
      );
      paint(container);
      openLintModal(lint, container, epoch);
    } catch (err) {
      if (
        err?.code !== 'AUTH_CANCELLED' &&
        !isStaleAuthError(err) &&
        !isReadAuthRequiredError(err) &&
        epoch === getOverlayEpoch() &&
        !isOverlayLocked()
      ) {
        toast(`运行 Lint 失败：${err.message}`, 'danger', 3600, { epoch });
      }
    }
  }

  function openLintModal(lint, container, epoch = undefined) {
    const errors = Array.isArray(lint?.errors) ? lint.errors : [];
    const warnings = Array.isArray(lint?.warnings) ? lint.warnings : [];

    const renderIssueList = (items, tone) =>
      items.length === 0
        ? el('div', { className: 'form-hint', text: '无记录' })
        : el(
            'div',
            { className: 'col' },
            items.map((item) =>
              el(
                'div',
                { className: `callout callout--${tone}` },
                el(
                  'div',
                  { className: 'col' },
                  el(
                    'div',
                    { className: 'row' },
                    badge(item.gate || 'lint', tone),
                    item.file
                      ? chip(item.line ? `${item.file}:${item.line}` : item.file, {
                          mono: true,
                          clickable: true,
                          onClick: () => {
                            closeModal();
                            selectPathFromLink(item.file, container, true);
                          },
                        })
                      : null
                  ),
                  el('span', { text: item.message || '' })
                )
              )
            )
          );

    openModal({
      title: `Lint 诊断报告 · ${activeWikiId}`,
      size: 'lg',
      epoch,
      content: el(
        'div',
        { className: 'col' },
        el(
          'div',
          { className: `callout ${lint?.ok ? 'callout--success' : 'callout--danger'}` },
          el('strong', {
            text: lint?.ok
              ? `Lint PASS · ${errors.length} 错误，${warnings.length} 警告`
              : `Lint FAIL · ${errors.length} 错误，${warnings.length} 警告`,
          })
        ),
        el('div', { className: 'form-label', text: `错误（${errors.length}）` }),
        renderIssueList(errors, 'danger'),
        el('div', { className: 'form-label', text: `警告（${warnings.length}）` }),
        renderIssueList(warnings, 'warning')
      ),
      footer: [
        el('button', {
          type: 'button',
          className: 'btn',
          text: '重新运行 Lint',
          on: {
            click: () => {
              closeModal();
              handleRunLint(container);
            },
          },
        }),
        el('button', {
          type: 'button',
          className: 'btn btn--primary',
          text: '关闭',
          on: { click: () => closeModal() },
        }),
      ],
    });
  }

  function openAddInboxModal(container) {
    const sourceInput = el(
      'select',
      { className: 'select' },
      ['manual', 'oncall', 'meeting', 'review', 'incident'].map((s) =>
        el('option', { value: s, text: s })
      )
    );
    const kindInput = el(
      'select',
      { className: 'select' },
      ['entity', 'topic', 'decision', 'preference', 'pattern'].map((k) =>
        el('option', { value: k, text: k })
      )
    );
    const confidenceInput = el(
      'select',
      { className: 'select' },
      ['high', 'medium', 'low'].map((c) => el('option', { value: c, text: c }))
    );
    const entityInput = el('input', {
      type: 'text',
      className: 'input',
      placeholder: '例如：payment-gateway / deploy-pipeline',
    });
    const titleInput = el('input', {
      type: 'text',
      className: 'input',
      placeholder: '简短一句话标题',
    });
    const refInput = el('input', {
      type: 'text',
      className: 'input',
      placeholder: '可选：关联 Trace ID / 议题编号',
    });
    const bodyInput = el('textarea', {
      className: 'textarea',
      placeholder: '记录事实、依赖关系、踩坑结论或决策依据（建议 <= 40 行）…',
    });

    const submitBtn = el('button', {
      type: 'button',
      className: 'btn btn--primary',
      text: '写入 Inbox',
      on: {
        click: async () => {
          const title = titleInput.value.trim();
          const body = bodyInput.value.trim();
          const entity = entityInput.value.trim();
          if (!title || !body || !entity) {
            toast('请填写实体、标题和便签正文', 'warning');
            return;
          }
          const epoch = getOverlayEpoch();
          submitBtn.disabled = true;
          try {
            const payload = {
              source: sourceInput.value,
              entity,
              title,
              body,
              kind: kindInput.value,
              confidence: confidenceInput.value,
            };
            if (refInput.value.trim()) payload.ref = refInput.value.trim();
            const res = await api.addWikiInbox(activeWikiId, payload);
            if (epoch !== getOverlayEpoch() || isOverlayLocked()) return;
            closeModal();
            toast(`已写入 Inbox 便签：${res?.filename || title}`, 'success', 3600, { epoch });
            await render(container, { wiki: activeWikiId });
          } catch (err) {
            if (
              err?.code !== 'AUTH_CANCELLED' &&
              !isStaleAuthError(err) &&
              !isReadAuthRequiredError(err) &&
              epoch === getOverlayEpoch() &&
              !isOverlayLocked()
            ) {
              toast(`写入 Inbox 失败：${err.message}`, 'danger', 3600, { epoch });
            }
          } finally {
            submitBtn.disabled = false;
          }
        },
      },
    });

    openModal({
      title: `新增 Inbox 便签 · ${activeWikiId}`,
      content: el(
        'div',
        { className: 'col' },
        el(
          'div',
          { className: 'form-grid' },
          field('来源 source', sourceInput),
          field('分类 kind', kindInput),
          field('实体 entity', entityInput),
          field('置信度 confidence', confidenceInput)
        ),
        field('标题 title', titleInput),
        field('引用 ref（可选）', refInput),
        field('便签正文 body', bodyInput)
      ),
      footer: [
        el('button', {
          type: 'button',
          className: 'btn',
          text: '取消',
          on: { click: () => closeModal() },
        }),
        submitBtn,
      ],
    });
  }

  async function openHistoryDrawer(container) {
    const epoch = getOverlayEpoch();
    const bodyHost = el('div', { className: 'col' }, renderLoading('正在读取 Git 提交历史…'));
    const opened = openDrawer({
      title: 'Git 历史与安全回滚',
      subtitle: activeWikiId,
      content: bodyHost,
      epoch,
    });
    if (!opened) return;

    try {
      const res = await api.getWikiHistory(activeWikiId, 20);
      if (epoch !== getOverlayEpoch() || isOverlayLocked()) return;
      const commits = Array.isArray(res?.commits) ? res.commits : [];
      clear(bodyHost);

      if (commits.length === 0) {
        bodyHost.appendChild(renderEmpty('暂无 Git 提交历史', '该知识库尚未产生提交记录。'));
        return;
      }

      commits.forEach((c) => {
        const diffSlot = el('div', { className: 'col is-hidden' });
        let loaded = false;

        const toggleDiff = async () => {
          const willOpen = diffSlot.classList.contains('is-hidden');
          diffSlot.classList.toggle('is-hidden', !willOpen);
          if (willOpen && !loaded) {
            const diffEpoch = getOverlayEpoch();
            clear(diffSlot);
            diffSlot.appendChild(renderLoading('正在加载 unified diff…'));
            try {
              const diffRes = await api.getWikiDiff(activeWikiId, c.sha);
              if (diffEpoch !== getOverlayEpoch() || isOverlayLocked()) return;
              loaded = true;
              clear(diffSlot);
              diffSlot.appendChild(renderDiff(diffRes?.diff || ''));
            } catch (err) {
              if (isReadAuthRequiredError(err) || isStaleAuthError(err) || diffEpoch !== getOverlayEpoch() || isOverlayLocked()) return;
              clear(diffSlot);
              diffSlot.appendChild(renderError('加载 diff 失败', err));
            }
          }
        };

        const item = el(
          'div',
          { className: 'card' },
          el(
            'div',
            { className: 'card-body col' },
            el(
              'div',
              { className: 'row row--between' },
              el(
                'div',
                { className: 'row' },
                chip(c.shortSha || String(c.sha || '').slice(0, 8), { mono: true }),
                el('strong', { text: c.message || '（无提交说明）' })
              ),
              el('span', { className: 'form-hint num', text: fmtDate(c.date) })
            ),
            el(
              'div',
              { className: 'row row--between' },
              el(
                'div',
                { className: 'row form-hint num' },
                el('span', { text: `${fmtNum(c.filesChanged)} 文件` }),
                el('span', { className: 'delta-pos', text: `+${fmtNum(c.insertions)}` }),
                el('span', { className: 'delta-neg', text: `-${fmtNum(c.deletions)}` })
              ),
              el(
                'div',
                { className: 'row' },
                el('button', {
                  type: 'button',
                  className: 'btn btn--xs',
                  text: '展开 Diff',
                  on: { click: toggleDiff },
                }),
                el('button', {
                  type: 'button',
                  className: 'btn btn--danger btn--xs',
                  text: '回滚此提交',
                  on: { click: () => confirmRollback(c, container) },
                })
              )
            ),
            diffSlot
          )
        );
        bodyHost.appendChild(item);
      });
    } catch (err) {
      if (isReadAuthRequiredError(err) || isStaleAuthError(err) || epoch !== getOverlayEpoch() || isOverlayLocked()) return;
      clear(bodyHost);
      bodyHost.appendChild(renderError('无法加载 Git 历史', err));
    }
  }

  function confirmRollback(commit, container) {
    const confirmBtn = el('button', {
      type: 'button',
      className: 'btn btn--danger',
      text: '确认回滚（git revert）',
      on: {
        click: async () => {
          const epoch = getOverlayEpoch();
          confirmBtn.disabled = true;
          try {
            const res = await api.rollbackWiki(activeWikiId, commit.sha);
            if (epoch !== getOverlayEpoch() || isOverlayLocked()) return;
            closeModal();
            closeDrawer();
            const lintOk = res?.lint?.ok !== false;
            toast(
              `已安全回滚提交 ${commit.shortSha || commit.sha.slice(0, 8)} → 新提交 ${String(res?.newSha || '').slice(0, 8)}（Lint ${lintOk ? 'PASS' : 'FAIL'}）`,
              lintOk ? 'success' : 'warning',
              5000,
              { epoch }
            );
            await render(container, { wiki: activeWikiId });
          } catch (err) {
            if (
              err?.code !== 'AUTH_CANCELLED' &&
              !isStaleAuthError(err) &&
              !isReadAuthRequiredError(err) &&
              epoch === getOverlayEpoch() &&
              !isOverlayLocked()
            ) {
              toast(`回滚失败：${err.message}`, 'danger', 3600, { epoch });
            }
          } finally {
            confirmBtn.disabled = false;
          }
        },
      },
    });

    openModal({
      title: '二次确认：安全回滚 Wiki 提交',
      content: el(
        'div',
        { className: 'col' },
        el(
          'div',
          { className: 'callout callout--warning' },
          icon('alert', 16),
          el('span', {
            text: '将执行 git revert --no-edit 生成反向提交，并自动重新运行 Lint 校验。原有 Git 历史保留，不会强推或丢弃历史。',
          })
        ),
        el(
          'div',
          { className: 'kv-grid' },
          el(
            'div',
            { className: 'kv-item' },
            el('span', { className: 'kv-key', text: '目标 Wiki' }),
            el('span', { className: 'kv-val mono', text: activeWikiId })
          ),
          el(
            'div',
            { className: 'kv-item' },
            el('span', { className: 'kv-key', text: '提交 SHA' }),
            el('span', { className: 'kv-val mono', text: commit.sha })
          )
        ),
        el('div', { className: 'form-hint', text: `提交说明：${commit.message || ''}` })
      ),
      footer: [
        el('button', {
          type: 'button',
          className: 'btn',
          text: '取消',
          on: { click: () => closeModal() },
        }),
        confirmBtn,
      ],
    });
  }

  function paint(container) {
    clear(container);

    const lint = treeData?.lint || { ok: true, errors: [], warnings: [] };
    const pages = Array.isArray(treeData?.pages) ? treeData.pages : [];
    const inbox = Array.isArray(treeData?.inbox) ? treeData.inbox : [];

    // Top bar: wiki switcher + actions
    const topBar = el(
      'section',
      { className: 'card' },
      el(
        'div',
        { className: 'card-header' },
        el(
          'div',
          { className: 'segmented', role: 'tablist', 'aria-label': '切换知识库' },
          wikis.map((w) =>
            el('button', {
              type: 'button',
              role: 'tab',
              'aria-selected': String(w.id === activeWikiId),
              className: `segmented-btn${w.id === activeWikiId ? ' is-active' : ''}`,
              text: w.label || w.id,
              on: { click: () => switchWiki(w.id, container) },
            })
          )
        ),
        el(
          'div',
          { className: 'row' },
          el(
            'button',
            {
              type: 'button',
              className: `btn btn--sm ${lint.ok ? '' : 'btn--danger'}`,
              on: { click: () => openLintModal(lint, container) },
            },
            lint.ok
              ? `Lint PASS (${(lint.warnings || []).length} 警告)`
              : `Lint FAIL (${(lint.errors || []).length} 错误)`
          ),
          el(
            'button',
            {
              type: 'button',
              className: 'btn btn--sm',
              on: { click: () => handleRunLint(container) },
            },
            icon('shield', 14),
            '运行 Lint'
          ),
          el(
            'button',
            {
              type: 'button',
              className: 'btn btn--primary btn--sm',
              on: { click: () => openAddInboxModal(container) },
            },
            icon('plus', 14),
            '新增 Inbox 便签'
          ),
          el(
            'button',
            {
              type: 'button',
              className: 'btn btn--sm',
              on: { click: () => openHistoryDrawer(container) },
            },
            icon('history', 14),
            '查看 Git 历史'
          )
        )
      )
    );

    // Left Tree
    const filterInput = el('input', {
      type: 'search',
      className: 'input input--sm',
      placeholder: '筛选页面标题或路径…',
      value: treeFilter,
      on: {
        input: (e) => {
          treeFilter = e.target.value;
          paintTreeList(treeListHost, pages, inbox, container);
        },
      },
    });
    const treeListHost = el('div', { className: 'wiki-tree-scroll' });
    paintTreeList(treeListHost, pages, inbox, container);

    const treeCard = el(
      'aside',
      { className: 'card wiki-tree-card' },
      el('div', { className: 'card-header' }, filterInput),
      treeListHost
    );

    // Right Reader
    const readerCard = buildReaderCard(pages, inbox, container);

    const layout = el('div', { className: 'wiki-layout' }, treeCard, readerCard);
    container.appendChild(el('div', { className: 'view-stack' }, topBar, layout));
  }

  function paintTreeList(host, pages, inbox, container) {
    clear(host);
    const q = treeFilter.trim().toLowerCase();

    // Root docs
    const rootGroup = el(
      'div',
      { className: 'tree-group' },
      el('div', { className: 'tree-group-header', text: 'L1 总览与规范' }),
      ROOT_DOCS.filter((d) => !q || d.label.toLowerCase().includes(q) || d.path.toLowerCase().includes(q)).map((doc) =>
        el(
          'button',
          {
            type: 'button',
            className: `tree-item${activeSelection.kind === 'root' && activeSelection.path === doc.path ? ' is-active' : ''}`,
            on: {
              click: () => {
                activeSelection = { kind: 'root', path: doc.path };
                activePageData = null;
                paint(container);
              },
            },
          },
          el('span', { className: 'tree-item-label mono', text: doc.label })
        )
      )
    );
    host.appendChild(rootGroup);

    // L2 categories
    const knownKeys = new Set(L2_CATEGORIES.map((c) => c.key));
    const grouped = new Map(L2_CATEGORIES.map((c) => [c.key, []]));
    const extraPages = [];

    for (const p of pages) {
      if (q) {
        const hay = `${p.path || ''} ${p.title || ''} ${p.summary || ''}`.toLowerCase();
        if (!hay.includes(q)) continue;
      }
      const prefix = String(p.path || '').split('/')[0];
      const cat = knownKeys.has(prefix) ? prefix : knownKeys.has(p.type) ? p.type : null;
      if (cat) {
        grouped.get(cat).push(p);
      } else {
        extraPages.push(p);
      }
    }

    const categoriesToRender = [...L2_CATEGORIES];
    if (extraPages.length > 0) {
      categoriesToRender.push({ key: '_other', label: '其他 L2 页面' });
      grouped.set('_other', extraPages);
    }

    for (const cat of categoriesToRender) {
      const items = grouped.get(cat.key) || [];
      const isCollapsed = collapsedGroups.has(cat.key) && !q;
      const groupNode = el(
        'div',
        { className: 'tree-group' },
        el(
          'button',
          {
            type: 'button',
            className: 'tree-group-header',
            on: {
              click: () => {
                if (collapsedGroups.has(cat.key)) collapsedGroups.delete(cat.key);
                else collapsedGroups.add(cat.key);
                paintTreeList(host, pages, inbox, container);
              },
            },
          },
          el(
            'span',
            { className: 'row' },
            icon(isCollapsed ? 'chevronRight' : 'chevronDown', 12),
            el('span', { text: cat.label })
          ),
          el('span', { className: 'num', text: String(items.length) })
        ),
        !isCollapsed
          ? items.length === 0
            ? el('div', { className: 'form-hint tree-item', text: '（空）' })
            : items.map((p) =>
                el(
                  'button',
                  {
                    type: 'button',
                    className: `tree-item${activeSelection.kind === 'page' && activeSelection.path === p.path ? ' is-active' : ''}`,
                    title: p.path,
                    on: {
                      click: async () => {
                        const epoch = getOverlayEpoch();
                        activeSelection = { kind: 'page', path: p.path };
                        activePageData = await fetchPageSafe(activeWikiId, p.path);
                        if (epoch !== getOverlayEpoch() || isOverlayLocked()) return;
                        paint(container);
                      },
                    },
                  },
                  el('span', { className: 'tree-item-label', text: p.title || p.path })
                )
              )
          : null
      );
      host.appendChild(groupNode);
    }

    // Inbox section
    const filteredInbox = inbox.filter((n) => {
      if (!q) return true;
      return `${n.filename || ''} ${n.title || ''} ${n.entity || ''}`.toLowerCase().includes(q);
    });
    const inboxCollapsed = collapsedGroups.has('inbox') && !q;
    host.appendChild(
      el(
        'div',
        { className: 'tree-group' },
        el(
          'button',
          {
            type: 'button',
            className: 'tree-group-header',
            on: {
              click: () => {
                if (collapsedGroups.has('inbox')) collapsedGroups.delete('inbox');
                else collapsedGroups.add('inbox');
                paintTreeList(host, pages, inbox, container);
              },
            },
          },
          el(
            'span',
            { className: 'row' },
            icon(inboxCollapsed ? 'chevronRight' : 'chevronDown', 12),
            el('span', { text: 'inbox/ · 待编译' })
          ),
          badge(String(filteredInbox.length), filteredInbox.length > 0 ? 'warning' : 'neutral')
        ),
        !inboxCollapsed
          ? filteredInbox.length === 0
            ? el('div', { className: 'form-hint tree-item', text: '（无待编译便签）' })
            : filteredInbox.map((note) =>
                el(
                  'button',
                  {
                    type: 'button',
                    className: `tree-item${activeSelection.kind === 'inbox' && activeSelection.filename === note.filename ? ' is-active' : ''}`,
                    on: {
                      click: () => {
                        activeSelection = { kind: 'inbox', filename: note.filename };
                        activePageData = null;
                        paint(container);
                      },
                    },
                  },
                  el('span', { className: 'tree-item-label', text: note.title || note.filename }),
                  note.kind ? badge(note.kind, 'neutral') : null
                )
              )
          : null
      )
    );
  }

  function buildReaderCard(pages, inbox, container) {
    const onInternalLink = (resolvedPath) => {
      selectPathFromLink(resolvedPath, container, true);
    };

    if (activeSelection.kind === 'root') {
      const doc = ROOT_DOCS.find((d) => d.path === activeSelection.path) || ROOT_DOCS[0];
      const rawContent = treeData?.[doc.field] || '';
      const lineCount = rawContent ? rawContent.split('\n').length : 0;

      return el(
        'article',
        { className: 'card' },
        el(
          'div',
          { className: 'wiki-reader-header' },
          el(
            'div',
            { className: 'row row--between' },
            el(
              'div',
              { className: 'row' },
              el('strong', { className: 'mono', text: doc.path }),
              badge('根文档', 'accent')
            ),
            el('span', { className: 'form-hint num', text: `${lineCount} 行` })
          )
        ),
        el(
          'div',
          { className: 'wiki-reader-body' },
          renderMarkdown(rawContent, { currentPath: doc.path, onInternalLink })
        )
      );
    }

    if (activeSelection.kind === 'inbox') {
      const note = inbox.find((n) => n.filename === activeSelection.filename);
      if (!note) {
        return el('article', { className: 'card' }, renderEmpty('便签不存在或已被编译消费'));
      }
      return el(
        'article',
        { className: 'card' },
        el(
          'div',
          { className: 'wiki-reader-header' },
          el(
            'div',
            { className: 'row row--between' },
            el('strong', { text: note.title || note.filename }),
            badge('待编译 Inbox', 'warning')
          ),
          el(
            'div',
            { className: 'frontmatter-panel' },
            el(
              'div',
              { className: 'row' },
              note.kind ? badge(note.kind, 'accent') : null,
              note.entity ? chip(`实体: ${note.entity}`) : null,
              note.source ? chip(`来源: ${note.source}`) : null,
              note.confidence ? badge(`置信度 ${note.confidence}`, 'info') : null,
              note.createdAt ? el('span', { className: 'form-hint', text: fmtDate(note.createdAt) }) : null
            ),
            el('div', { className: 'form-hint mono', text: `inbox/${note.filename}` })
          )
        ),
        el(
          'div',
          { className: 'wiki-reader-body' },
          renderMarkdown(stripFrontmatter(note.content || ''), {
            currentPath: `inbox/${note.filename}`,
            onInternalLink,
          })
        )
      );
    }

    // L2 Page
    const pageMeta = pages.find((p) => p.path === activeSelection.path);
    const fm = activePageData?.frontmatter || {};
    const title = fm.title || pageMeta?.title || activeSelection.path;
    const type = fm.type || pageMeta?.type || String(activeSelection.path).split('/')[0];
    const updated = fm.updated || pageMeta?.updated || '';
    const summary = fm.summary || pageMeta?.summary || '';
    const sources = Array.isArray(fm.sources)
      ? fm.sources
      : Array.isArray(pageMeta?.sources)
        ? pageMeta.sources
        : [];
    const backlinks = Array.isArray(activePageData?.backlinks) ? activePageData.backlinks : [];
    const rawMd = activePageData?.content || '';

    return el(
      'article',
      { className: 'card' },
      el(
        'div',
        { className: 'wiki-reader-header' },
        el(
          'div',
          { className: 'row row--between' },
          el(
            'div',
            { className: 'col' },
            el('strong', { text: title }),
            el('span', { className: 'form-hint mono', text: activeSelection.path })
          ),
          pageMeta
            ? el('span', {
                className: 'form-hint num',
                text: `${fmtNum(pageMeta.lines)} 行 · ${fmtBytes(pageMeta.bytes)}`,
              })
            : null
        ),
        el(
          'div',
          { className: 'frontmatter-panel' },
          el(
            'div',
            { className: 'row' },
            type ? badge(type, 'accent') : null,
            updated ? badge(`更新于 ${fmtRelative(updated)}`, 'neutral') : null
          ),
          summary ? el('div', { text: summary }) : null,
          sources.length > 0
            ? el(
                'div',
                { className: 'row' },
                el('span', { className: 'form-hint', text: 'sources:' }),
                sources.map((s) => chip(String(s), { mono: true }))
              )
            : null
        )
      ),
      el(
        'div',
        { className: 'wiki-reader-body' },
        activePageData
          ? renderMarkdown(stripFrontmatter(rawMd), {
              currentPath: activeSelection.path,
              onInternalLink,
            })
          : renderEmpty('未能读取页面内容', '该页面可能已被移动或删除。')
      ),
      el(
        'div',
        { className: 'wiki-backlinks col' },
        el('div', { className: 'form-label', text: `Backlinks 反向链接（${backlinks.length}）` }),
        backlinks.length === 0
          ? el('span', { className: 'form-hint', text: '暂无其他页面链接到此页。' })
          : el(
              'div',
              { className: 'row' },
              backlinks.map((bl) =>
                chip(bl, {
                  mono: true,
                  clickable: true,
                  onClick: () => selectPathFromLink(bl, container, true),
                })
              )
            )
      )
    );
  }

  return { render };
}

function field(label, control) {
  return el('div', { className: 'form-field' }, el('label', { className: 'form-label', text: label }), control);
}
