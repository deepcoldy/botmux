import { describe, expect, it } from 'vitest';
import { pickActiveSettingsSection } from '../src/dashboard/web/settings-page.js';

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
});
