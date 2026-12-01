import { describe, expect, it } from 'vitest';
import { sessionTaskStatusText } from '../src/dashboard/web/session-task-view.js';
import { t } from '../src/dashboard/web/ui.js';

// 行为断言：restoreFailed 是本次 daemon 启动的内存诊断标记，只应在会话仍未
// 关闭时顶替表格状态文案。后端不会给 closed 行带这个标记，但关闭事件经
// session.update 浅合并后，已打开页面的缓存行可能短暂残留该字段——渲染守卫
// 必须保证关闭行回到正常的「已关闭」文案。
describe('sessionTaskStatusText startup restore-failure marker', () => {
  const failureLabel = t('sessions.restoreFailed');
  const closedLabel = t('sessions.task.closed');
  const dormantSuffix = t('sessions.status.dormant');
  const idleLabel = t('sessions.task.idle');

  it('shows the restore-failure wording for every non-closed row status', () => {
    for (const status of ['idle', 'dormant', 'active', 'working'] as const) {
      expect(sessionTaskStatusText({ restoreFailed: true, status })).toBe(failureLabel);
    }
  });

  it('falls back to the closed wording when the row is closed even if the marker lingers', () => {
    const text = sessionTaskStatusText({ restoreFailed: true, status: 'closed' });
    expect(text).toBe(closedLabel);
    expect(text).not.toContain(failureLabel);
  });

  it('keeps deriving the normal dormant status text without the marker', () => {
    expect(sessionTaskStatusText({ status: 'dormant' })).toBe(`${idleLabel} · ${dormantSuffix}`);
  });
});
