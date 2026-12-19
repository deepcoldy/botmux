// Lightweight pure-SVG charts. Uses SVG attributes + CSS classes only (strict CSP safe).

import { el, svgEl } from './dom.js';

export function renderDailyStackedBarChart(byDay = []) {
  const days = Array.isArray(byDay) ? byDay.slice(-14) : [];
  if (days.length === 0) {
    return el('div', { className: 'card-subtitle', text: '暂无每日趋势数据' });
  }

  const width = 340;
  const height = 104;
  const padTop = 10;
  const padBottom = 22;
  const padLeft = 8;
  const padRight = 8;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;

  const maxTotal = Math.max(
    1,
    ...days.map((d) => (Number(d.oncall) || 0) + (Number(d.general) || 0))
  );

  const step = plotW / days.length;
  const barW = Math.max(6, Math.min(20, step * 0.62));

  const children = [
    svgEl('line', {
      x1: padLeft,
      y1: padTop + plotH,
      x2: width - padRight,
      y2: padTop + plotH,
      className: 'chart-grid-line',
    }),
    svgEl('line', {
      x1: padLeft,
      y1: padTop + plotH / 2,
      x2: width - padRight,
      y2: padTop + plotH / 2,
      className: 'chart-grid-line',
    }),
  ];

  days.forEach((d, idx) => {
    const oncall = Math.max(0, Number(d.oncall) || 0);
    const general = Math.max(0, Number(d.general) || 0);
    const total = oncall + general;
    const x = padLeft + idx * step + (step - barW) / 2;

    const oncallH = (oncall / maxTotal) * plotH;
    const generalH = (general / maxTotal) * plotH;

    const g = svgEl('g');
    g.appendChild(
      svgEl('title', {
        text: `${d.date || ''}: 共 ${total}（Oncall ${oncall} · 普通 ${general}）`,
      })
    );

    if (oncallH > 0) {
      g.appendChild(
        svgEl('rect', {
          x: x.toFixed(1),
          y: (padTop + plotH - oncallH).toFixed(1),
          width: barW.toFixed(1),
          height: Math.max(2, oncallH).toFixed(1),
          rx: '2',
          className: 'chart-bar-primary',
        })
      );
    }

    if (generalH > 0) {
      g.appendChild(
        svgEl('rect', {
          x: x.toFixed(1),
          y: (padTop + plotH - oncallH - generalH).toFixed(1),
          width: barW.toFixed(1),
          height: Math.max(2, generalH).toFixed(1),
          rx: '2',
          className: 'chart-bar-secondary',
        })
      );
    }

    // Show first, middle, last date labels to avoid crowding
    const showLabel =
      days.length <= 6 ||
      idx === 0 ||
      idx === days.length - 1 ||
      idx === Math.floor(days.length / 2);
    if (showLabel && d.date) {
      const shortDate = String(d.date).slice(5);
      g.appendChild(
        svgEl('text', {
          x: (x + barW / 2).toFixed(1),
          y: String(height - 5),
          'text-anchor': 'middle',
          className: 'chart-axis-text',
          text: shortDate,
        })
      );
    }

    children.push(g);
  });

  const svg = svgEl(
    'svg',
    {
      className: 'chart-svg daily-bar-svg',
      height: String(height),
      viewBox: `0 0 ${width} ${height}`,
      role: 'img',
      'aria-label': '每日 Trace 趋势柱状图',
    },
    children
  );

  return el(
    'div',
    { className: 'col' },
    el(
      'div',
      { className: 'row row--between' },
      el('span', { className: 'form-hint', text: '近 14 日趋势' }),
      el(
        'div',
        { className: 'row' },
        el('span', { className: 'badge badge--accent', text: 'Oncall' }),
        el('span', { className: 'badge badge--info', text: '普通' })
      )
    ),
    svg
  );
}

export function renderRatioBar(firstVal, secondVal, { firstLabel = 'Oncall', secondLabel = '普通' } = {}) {
  const a = Math.max(0, Number(firstVal) || 0);
  const b = Math.max(0, Number(secondVal) || 0);
  const total = a + b;
  const width = 200;
  const height = 8;
  const aWidth = total > 0 ? (a / total) * width : 0;
  const bWidth = total > 0 ? width - aWidth : 0;

  return svgEl(
    'svg',
    {
      className: 'chart-svg ratio-bar-svg',
      height: String(height),
      viewBox: `0 0 ${width} ${height}`,
      preserveAspectRatio: 'none',
      role: 'img',
      'aria-label': `${firstLabel} ${a} / ${secondLabel} ${b}`,
    },
    [
      svgEl('rect', {
        x: '0',
        y: '0',
        width: String(width),
        height: String(height),
        rx: '0',
        className: 'chart-track',
      }),
      aWidth > 0
        ? svgEl('rect', {
            x: '0',
            y: '0',
            width: aWidth.toFixed(1),
            height: String(height),
            rx: '0',
            className: 'chart-bar-primary',
          })
        : null,
      bWidth > 0
        ? svgEl('rect', {
            x: aWidth.toFixed(1),
            y: '0',
            width: bWidth.toFixed(1),
            height: String(height),
            rx: '0',
            className: 'chart-bar-secondary',
          })
        : null,
    ]
  );
}

export function renderComparisonBar(baselineVal, candidateVal, { max = null, candidateTone = 'primary' } = {}) {
  const b = Math.max(0, Number(baselineVal) || 0);
  const c = Math.max(0, Number(candidateVal) || 0);
  const peak = Math.max(max || 0, b, c, 1e-6);
  const width = 180;
  const height = 22;
  const bW = Math.min(width, (b / peak) * width);
  const cW = Math.min(width, (c / peak) * width);

  const toneClass =
    candidateTone === 'success'
      ? 'chart-bar-success'
      : candidateTone === 'danger'
        ? 'chart-bar-danger'
        : candidateTone === 'warning'
          ? 'chart-bar-warning'
          : 'chart-bar-primary';

  return svgEl(
    'svg',
    {
      className: 'chart-svg comparison-bar-svg',
      height: String(height),
      viewBox: `0 0 ${width} ${height}`,
      preserveAspectRatio: 'none',
      role: 'img',
      'aria-label': `Baseline ${b} vs Candidate ${c}`,
    },
    [
      // Baseline track + bar
      svgEl('rect', { x: '0', y: '2', width: String(width), height: '7', rx: '2', className: 'chart-track' }),
      svgEl('rect', { x: '0', y: '2', width: Math.max(2, bW).toFixed(1), height: '7', rx: '2', className: 'chart-bar-muted' }),
      // Candidate track + bar
      svgEl('rect', { x: '0', y: '13', width: String(width), height: '7', rx: '2', className: 'chart-track' }),
      svgEl('rect', { x: '0', y: '13', width: Math.max(2, cW).toFixed(1), height: '7', rx: '2', className: toneClass }),
    ]
  );
}

export function renderBloatDeltaBar(deltaPct, bloatRisk = 'low') {
  const clamped = Math.max(0, Math.min(100, Math.abs(Number(deltaPct) || 0)));
  const width = 120;
  const height = 6;
  const fillW = Math.max(4, (clamped / 100) * width);
  const toneClass =
    bloatRisk === 'high'
      ? 'chart-bar-danger'
      : bloatRisk === 'medium'
        ? 'chart-bar-warning'
        : 'chart-bar-success';

  return svgEl(
    'svg',
    {
      className: 'chart-svg bloat-bar-svg',
      height: String(height),
      viewBox: `0 0 ${width} ${height}`,
      preserveAspectRatio: 'none',
      role: 'img',
      'aria-label': `体积变化 ${deltaPct}%`,
    },
    [
      svgEl('rect', { x: '0', y: '0', width: String(width), height: String(height), rx: '0', className: 'chart-track' }),
      svgEl('rect', { x: '0', y: '0', width: fillW.toFixed(1), height: String(height), rx: '0', className: toneClass }),
    ]
  );
}
