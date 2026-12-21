import { describe, expect, it } from 'vitest';
import { pickActiveSettingsSection, settingsNavMaxHeightPx } from '../src/dashboard/web/settings-page.js';

// 设置导航滚动联动的纯判定：几何采集（getBoundingClientRect / scrollTop）在
// E2E 里覆盖，这里钉死判定语义——锚点线穿越、滚到底强制末项、空列表。
describe('pickActiveSettingsSection', () => {
  const entries = [
    { id: 'settings-access', top: 0 },
    { id: 'settings-cards', top: 300 },
    { id: 'settings-update', top: 600 },
  ];

  it('返回最后一个顶部已越过判定线的区块', () => {
    expect(pickActiveSettingsSection(entries, 96, false)).toBe('settings-access');
    expect(pickActiveSettingsSection(entries, 300, false)).toBe('settings-cards');
    expect(pickActiveSettingsSection(entries, 599, false)).toBe('settings-cards');
    expect(pickActiveSettingsSection(entries, 600, false)).toBe('settings-update');
  });

  it('判定线在首个区块之上时仍高亮首个区块', () => {
    expect(pickActiveSettingsSection([
      { id: 'settings-access', top: 220 },
      { id: 'settings-cards', top: 520 },
    ], 96, false)).toBe('settings-access');
  });

  it('滚到容器底部时强制高亮末项（短末区块可能越不过判定线）', () => {
    expect(pickActiveSettingsSection([
      { id: 'settings-access', top: 0 },
      { id: 'settings-update', top: 9000 },
    ], 96, true)).toBe('settings-update');
  });

  it('没有可定位区块时返回 null', () => {
    expect(pickActiveSettingsSection([], 96, false)).toBeNull();
  });

  // 设置页「通用设置」卡片是 CSS multi-column 瀑布：DOM 按列排布，后一列区块的
  // top 会跌回与第一列同高，top 序列不单调。判定不能按顺序遇到第一个越线项就停。
  it('top 非单调（多列瀑布）时取越过判定线的最大 top，不漏掉后一列区块', () => {
    const entries = [
      { id: 'settings-access', top: 132 },
      { id: 'settings-task-routing', top: 3805 },
      { id: 'settings-repo-picker', top: 140 },
      { id: 'settings-schedule', top: 150 },
    ];
    expect(pickActiveSettingsSection(entries, 164, false)).toBe('settings-schedule');
  });

  it('多列中只有后一列区块越线时仍能选中它', () => {
    const entries = [
      { id: 'settings-access', top: 300 },
      { id: 'settings-repo-picker', top: 120 },
    ];
    expect(pickActiveSettingsSection(entries, 164, false)).toBe('settings-repo-picker');
  });
});

describe('settingsNavMaxHeightPx', () => {
  it('按 main 底边与导航自然顶边留出底部储备计算高度', () => {
    // 900 视口、main 底边 900、导航滚动到顶时顶边 132、下内边距 24 + 呼吸 8。
    expect(settingsNavMaxHeightPx({ mainBottom: 900, navTopAtScrollZero: 132, bottomReserve: 32 })).toBe(736);
  });
  it('极矮视口可用空间不足时不套用硬性下限，返回真实可用高度（可为 0）', () => {
    // 320 高视口：main 底边 320、自然顶边 200、储备 32 → 仅 88，绝不能返回 180 把末项推出滚动口。
    expect(settingsNavMaxHeightPx({ mainBottom: 320, navTopAtScrollZero: 200, bottomReserve: 32 })).toBe(88);
    expect(settingsNavMaxHeightPx({ mainBottom: 120, navTopAtScrollZero: 200, bottomReserve: 32 })).toBe(0);
  });
  it('导航顶边越靠下（page-heading 占位）高度越小，保证首屏不被裁', () => {
    const withHeading = settingsNavMaxHeightPx({ mainBottom: 876, navTopAtScrollZero: 150, bottomReserve: 32 });
    const noHeading = settingsNavMaxHeightPx({ mainBottom: 876, navTopAtScrollZero: 92, bottomReserve: 32 });
    expect(withHeading).toBeLessThan(noHeading);
  });
});
