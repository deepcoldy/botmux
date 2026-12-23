# Bot 工作目录 AGENTS.md 编辑

## 目标与范围

在 Bot 配置页「高级」中的独立「项目规则文件」板块提供 AGENTS.md 查看和编辑入口。只管理已保存配置指向的工作目录根文件，不递归查找，不编辑 CLI home、用户 home 或会话独立 worktree 中的文件。文件不存在时可创建，支持 UTF-8 Markdown 源码和预览。

本次入口接入飞书 / Lark Bot 的工作目录模块。企业微信和钉钉配置继续使用各自平台能力，不向它们开放未实现的文件接口。CLI 和 PTY / tmux 后端无需适配，Dashboard 直接读写宿主文件；CLI 是否支持 AGENTS.md、是否在后续轮次重新读取，仍由 CLI 自己决定。保存无需重启 CLI，不主动重启既有会话。

## 交互

- 入口作为高级设置的独立板块，登记到区块表，支持筛选、深链和命令面板定位；复用 InfoTip、ModalDialog、LoadingState、RefreshIconButton 和离页保护。
- 目标目录仅取已保存配置；「常用」中尚未保存的目录草稿不影响文件路径，弹窗展示服务端解析的真实路径。
- 文件存在时先预览，切换「编辑源码」进行修改；文件不存在时直接显示空编辑区与创建按钮。
- 显示服务端返回的真实文件路径、存在状态、UTF-8 字节数；自动 worktree 模式说明编辑源仓库，独立 worktree 不自动同步。新 worktree 由 Git 提交生成，也不会自动继承源目录未提交的文件修改。
- 保存后留在弹窗，显示成功回执。支持 Ctrl/Cmd+S；保存进行中禁止关闭和重复提交。
- 关闭、Esc、重新读取、页面导航和浏览器刷新保护未保存草稿。冲突或失败保留草稿，重新读取前明确询问是否放弃。
- 预览复用安全 Markdown renderer，原始 HTML 不执行，图片不自动加载。

## API 与存储

`GET /api/bots/:appId/workspace-agents` 返回 `{ok,path,directoryRevision,revision,exists,content,maxBytes}`。

`PUT /api/bots/:appId/workspace-agents` 接受 `{directoryRevision,revision,content,expectedContent?}`；拒绝附加路径或其它字段。`expectedContent` 是前端按请求所基于的旧快照、经共享 BOM/CRLF 格式函数算出的最终正文，仅用于 stale-revision（丢响应重试）分支把当前文件与首次写入结果做只读幂等核对；正常首次写路径仍由服务端在锁内重读旧文件后自行推导正文，不采信该字段。256 KiB 上限检查只作用于 revision 匹配的写入/无操作路径，stale 重试先完成 `expectedContent` 匹配与持久化确认。

路径只来自实时重读的 Bot 配置：defaultWorkingDir 优先，其次启用的 defaultOncall.workingDir；两者没有时只接受唯一配置候选目录。多候选提示先配置默认目录，无配置不猜测宿主 HOME，不创建目录。

读写均要求本机 Dashboard 管理身份，匿名与平台协管身份不能读取。写入另外验证 Origin 和绑定认证会话的 CSRF。响应 no-store，不在日志里打印内容，不写入 bots.json。

普通文件最大 256 KiB，拒绝叶子符号链接、硬链接、目录、特殊文件、非 UTF-8 与 NUL。符号链接工作目录解析到实际目录后允许使用。Linux 固定目录 fd，读、加锁、原子写使用同一目录；macOS 使用解析后的绝对目录路径并核对目录 inode。保存保留文件 mode、BOM 和已有 CRLF 换行；新文件默认 0644。

文件 revision 包含目录身份、文件 inode、mode、修改时间和内容哈希。锁内重新读取配置与文件，目录或文件变更返回 409，禁止旧编辑器覆盖新内容。原子写复用统一 atomic-write 工具（临时文件 + rename + fsync）。rename 之前的失败保留旧文件；rename 之后的落盘确认失败可能已替换文件，此时保留草稿并报告失败。重试相同内容会重新 fsync 文件和目录，再返回当前快照而不再次替换文件。

这是协作式文件锁：不使用此锁的外部编辑器仍可以独立写文件；接口检测保存前已经观察到的变更，不宣称与任意外部程序提供跨进程事务。

## 影响面与验证

改动限于 Dashboard 路由、工作目录入口和独立文件服务，不改 slash 路由、owner 环境注入、CLI 适配器、会话生命周期或持久化 registry 语义。各 CLI 共用相同文件接口，文件是否被实际加载不由 Dashboard 推断。Linux/macOS 使用现有同目录原子写工具，独立工作目录与恢复会话的指令文件不被联动修改。

定向测试覆盖：默认/Oncall/单候选/多候选目录；创建与编辑；UTF-8、换行和权限；并发创建、外部编辑、配置切换与同路径目录替换；symlink/hardlink/非文本/体积限制；写失败、丢失成功回执后的重复保存。真实 Dashboard HTTP 测试覆盖本机身份、匿名与协管拒绝、CSRF/Origin、离线 Bot、路径注入和配置切换。浏览器测试覆盖懒加载、预览、创建、保存回执、冲突保留、关闭/刷新保护与窄屏布局。

界面截图：

![桌面编辑器](../assets/workspace-agents/desktop.png)

![移动端冲突处理](../assets/workspace-agents/mobile.png)

## 异常场景与修正证据

- P2 / rename 后同步目录失败：t=100ms 真实原子写完成 rename，目录 fsync 注入 EIO；旧实现 t=200ms 重试相同正文直接返回成功。修正为重试先同步文件与目录，故障仍在时不确认成功，故障消除后成功且不再次替换 inode。
- P2 / 全选替换丢失 BOM：原文件 `BOM + CRLF`，编辑器发送无 BOM 的完整替换正文；旧实现保留换行却丢失 BOM。修正为编码前恢复原有 BOM，并在换行、BOM 处理完成后检查最终字节上限。
- 人工干预：锁内重新读取配置；人工 chmod 后重试不改回权限；同路径目录替换、成功回执丢失后又出现人工编辑，均拒绝旧内容覆盖。
- 多步写入中断：真实 writer 的临时文件写入前半段后注入 EIO，原文件保持完整，临时文件与锁被清理，下一次重试正常。
- 长操作与重试交叠：可控 timer 延迟保存；保存期间禁止编辑、重复 PUT 和 Esc 关闭；成功后解除离页保护。

变异复验共八项：删除目录锁内重读、落盘确认、BOM 恢复、revision 检查和 busy 检查；改成直接写原文件；误把缺失文件视为 dirty；禁止未编辑的空文件创建。分别在异常类型、实际文件字节、外部编辑保留、PUT 次数、离页保护或文件存在状态的行为断言处失败。直接写入变异实际留下半截内容。临时变异文件已清理。

故障注入测试需要 Vitest 的真实模块 mock，按仓库运行时分流登记 `test/workspace-agents-adversarial.test.ts` 到 `test/vitest-only-allowlist.json`。文件服务与 Dashboard HTTP 测试在 Node/Vitest 和 Bun 两腿执行，不绕过 partition gate。

实际验证命令：

- `bun run build`：完整类型检查、Dashboard bundle、领域与嵌入资源审计通过（Bun 1.4.4）。
- `bun run test test/bot-workspace-agents.test.ts test/dashboard-bot-defaults-controls.test.ts test/dashboard-bot-defaults-sections.test.ts test/dashboard-bot-defaults-filters.test.ts test/dashboard-i18n.test.ts test/dashboard-provider-ui.test.ts test/test-hygiene.test.ts`：7 文件、95 项通过。
- `bun run test test/dashboard-workspace-agents-api.test.ts`：真实 Dashboard HTTP 接口通过。
- `bun run test:e2e test/dashboard-workspace-agents.e2e.ts`：3 项通过，使用现有 Chrome，检查桌面与 375×640 移动布局。
- `bun run test:bun --files-from <定向清单>`：文件服务与 HTTP 两文件在 Bun 1.4.4 运行器通过。
- 对抗回归、服务回归、partition、hygiene：4 文件、55 项通过；其中专用对抗回归 9 项。Bun runner 自检也通过。

已执行 `bun run switch:here && bun run daemon:restart` 部署本 checkout。宿主权限下 `bun run daemon:status` 确认 supervisor、Dashboard、索引服务与 Bot 在线，飞书连接 `connected`。沙箱下进程/IPC 探测会误显示旧状态，验收以宿主权限下的健康结果为准。

本机为 macOS。Linux 的固定目录 fd 分支遵循现有原子写机制，尚未在此主机上实际运行；不把 macOS 探针标成 Linux 实测。

## 整体复验：存量功能与补充边界

扩大存量覆盖至 Bot 默认配置、平台 capability、代理路由、Dashboard API、公共脱敏、弹窗/离页保护、Bot config store、工作目录、原子写与文件锁；修正后 28 文件、812 项通过，2 项跳过。

本轮额外复现并修正：

- P1 / SSE 名单刷新丢草稿：真实 BotDefaultsPage 编辑中触发 bots.changed，profile 的 loading 替换卸载旧编辑器。弹窗改由页级 Host 管理，profile 刷新、重挂载或移除不销毁编辑草稿；原名单刷新流程保持原样。
- P2 / 非法成功响应：HTTP 200 的 HTML、空对象或其它文件的快照曾触发 undefined.replace 崩溃或错误更新草稿。响应使用运行时形状、文件路径、目录身份、存在状态与正文校验；无法确认保存时保留草稿与 dirty。
- P2 / 保存后观察到外部替换：真实 writer 返回前外部进程写入其它正文，旧回执把外部正文误当作本次保存成功。写入和幂等同步结束后重新核对配置、目录 inode 与实际正文；变化返回 conflict，不覆盖外部正文。
- P3 / 字节数与实际落盘格式不一致：保留 BOM/CRLF 后可能超过体积限制，而编辑器仅统计 LF 草稿。编码、回执与字节数共用纯文本格式函数，提前禁用超限保存。

补充回归 test/dashboard-workspace-agents-refresh.test.ts 验证页级刷新、HTML 200、无快照/错误路径/错误正文回执与 BOM/CRLF 字节数。Chromium 测试新增真实配置页 SSE 刷新后继续保存，4 项通过；截图与最终弹窗一致。

补充后端类型、默认 worktree、daemon 固定目录、v3 工作目录与命令 schema：6 文件、144 项通过；本轮存量相关回归合计 34 文件、956 项通过、2 项跳过。Node/Vitest 与 Bun 三个定向文件（文件服务、HTTP、草稿/响应边界）通过，Bun partition gate 合规。

独立异常探针覆盖确认后人工改文件、写后切换配置、SSE 删除 Bot 与延迟 PUT、同路径旧正文回执、旧弹窗延迟 GET。删除服务确认正文、写后配置核对、页级弹窗 Host、前端正文回执校验四项保护后，全部在行为断言处失败；临时变异文件已清理。

异常终验（followup、既有对抗、service、refresh、partition、hygiene）：6 文件、60 项通过。当前没有遗留经真实组件探针证实的问题；修正已通过 `bun run build` 并用 `bun run daemon:restart` 部署。

## 入口布局调整

AGENTS.md 入口从「常用 / 默认工作目录」移动至「高级 / 项目规则文件」独立板块。板块登记到统一区块表，AGENTS.md 作为搜索别名，支持命令面板和深链定位；保存接口与页级草稿保护保持原样。目标路径只来自已保存配置，工作目录草稿不影响文件操作。

布局验证：7 文件、97 项定向测试通过，Chromium 4 项通过（包含从常用切换到高级、独立入口、SSE 刷新后草稿和继续保存）。高级页测试夹具使用完整 session-env 响应合同，并按 AGENTS.md 弹窗定位，避免把其它高级设置弹窗混入测试。

![高级独立板块](../assets/workspace-agents/advanced-section.png)
