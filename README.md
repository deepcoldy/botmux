# PR #6753 评审截图（合成数据）

用 PR head 真实的 `buildTaskBoardCard` 输出卡片 JSON，经仓库自带
`FeishuCardRenderer`（Dashboard 会话历史同款渲染）在 Chromium 中渲染。
不是飞书客户端真机截图；飞书移动端实际列宽与折行建议作者在真机确认。

固定时钟：2026-12-28 17:15 Asia/Shanghai；所有任务、群链接均为合成数据。

- zh-table-desktop.png：中文表格（按状态分组），宽屏
- en-table-desktop.png：英文表格
- zh-origin-groups.png：按原话题分组（展开全部组）
- zh-table-dark.png：暗色主题
- zh-narrow-before.png / zh-narrow-after.png：390px 窄屏强制五列横排的改前/改后对比（近似飞书 flex_mode:none）
