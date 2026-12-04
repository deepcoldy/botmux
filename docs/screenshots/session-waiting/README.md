# 等待原因截图

`dashboard.png` 来自实际 Dashboard React 会话表格，使用模拟会话数据。
它展示主机资源、CLI 启动、上一轮等待的三种精确投递状态（待发送 Pending / 已送达 CLI Steer / 已送达 CLI Queued，
以及旧版通用文案）、交互选择、工具执行及模型容量等待，不含真实用户或会话数据。

生成命令：

```bash
BOTMUX_SCREENSHOT_OUTPUT=docs/screenshots/session-waiting/dashboard.png bun x vitest run --project e2e test/session-waiting-layout.e2e.ts
```

浏览器需要已安装 Playwright Chromium 及相应系统库。运行时等待信号由行为测试和现有 worker 接线探针分别验证。
