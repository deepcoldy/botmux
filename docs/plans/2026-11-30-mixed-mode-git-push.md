# 混合模式宿主 Git 推送实现计划

**目标**：保留 `read-machine-write-actor` 和本轮 Git 署名，允许普通分支推送，个人认证材料只留在宿主。

**设计**：会话 Git wrapper 将 `push` 转给凭据无关客户端。客户端固定源提交、目标分支和 Codebase 仓库，生成相对同一远端已知提交的 bundle。现有 Bytedcli broker 的内部 `botmux-git push` 操作负责真人证明、授权租约、审计、写并发限制和不确定结果防重；新的 host-git adapter 在隔离的临时裸仓库里校验并导入 bundle，使用该人的 Codebase JWT 推送。工作区路径、配置、hooks、credential helper 和可执行程序均不传入宿主。

**范围与约束**：Linux 冷启动 PTY/Tmux 严格会话（Claude Code / Codex）；旧触发人执行模式保持原认证流程。支持 `git push`、`git push [-u|--set-upstream] <remote> [<branch>|HEAD][:<branch>]`，拒绝 force/delete/mirror、tag、多 ref、任意 URL 和 Git 执行覆盖参数。仓库域名必须匹配 Bot 配置的 `triggerUserAuth.gitHost`，域名由 daemon 冻结、不从上传参数取值；bundle 限制使用现有 2 MiB wire 上限；无新依赖、无持久上传目录。上游明确拒绝保留错误结果；断连、取消或审计失败发生在推送后时返回 `write_outcome_unknown`，不重试。

## 1. 闭合内部操作与身份选择

- [x] 新增 `src/core/git-push-operation.ts`：严格验证仓库、branch、40 位提交 SHA 和可选 `--body-file` 快照；新增 host-git 目录条目。
- [x] 先写 `test/git-push-operation.test.ts`，证明输入拒绝、bundle 字节绑定、machine 策略拒绝以及强制 actor；运行红灯。
- [x] 接入 operation parser/catalog/policy；运行绿灯并验证旧 API 目录。

## 2. 会话客户端与 wrapper

- [x] 新增 `src/cli/git-push.ts`，从本地 Git 获取冻结提交与远端 URL，生成有界 bundle，调用同一 broker 客户端。
- [x] 先写真实临时 Git 仓库测试，覆盖创建远端分支、增量提交、`-u`、参数覆盖拒绝、超限和 HTTP 断连不重试；运行红灯。
- [x] `src/cli/bytedcli-exec.ts` 增加私有 `--git-push` 入口；`cli-identity.ts` wrapper 在严格模式接管 push，仍拒绝直接凭据导出；运行绿灯。

## 3. 宿主隔离推送与生命周期

- [x] 新增 `src/core/git-push-host.ts`：冻结系统 Git 及 HTTPS helper；隔离换取 Codebase JWT；在空裸仓库获取 bundle 前置提交、验证导入后普通推送。
- [x] 先写 `test/git-push-host.test.ts` / executor 集成测试，覆盖真实本地远端推送、hooks/config 隔离、actor 租约、授权撤销、审计部分失败、并发/超时/取消；运行红灯。
- [x] executor 接入 host-git，复用 intent/result 审计与 requestId 去重；最终远端写入才标记 dispatch；输出对两个 JWT 和 Basic 编码脱敏；运行绿灯。

## 4. 文档、独立验证与部署

- [x] 更新混合模式提示和设计兼容范围，保留未适配的 MR --push / 原生凭据限制。
- [x] 定向运行新测试、broker/authority/identity/client 回归和 Bun 腿。
- [x] 按 AGENTS.md 独立上下文对人工干预、部分写入、等待窗口与重入运行真实组件 + 假时钟探针；新增守卫做变异复验，记录证据。
- [x] `bun run build`、`git diff --check`，随后 `bun run switch:here` 和 `bun run daemon:restart`；验证 daemon 与目标会话 wrapper。

仅实现并部署 Botmux 支持；不会借用机器身份替原会话执行远端 push。

## 实际验证记录

- `bun run build`：通过，含 TypeScript 类型检查、公开域名审计与编译资源审计。
- `bun run test` 定向 27 个文件：746/746 通过，包含现有 broker、客户端、策略、严格运行时、跨平台身份层及其它 CLI 共用提示回归。
- `bun test test/git-push-operation.test.ts test/git-push-client.test.ts test/git-push-host.test.ts test/git-push-adversarial.test.ts`：59/59 通过。
- 最后补充沙箱启动验证后，Git 宿主 / 对抗、layout、Linux containment、strict runtime、CLI bwrap 定向 6 文件：93/93 通过；Git 宿主 / 对抗的原生 Bun 复验：30/30 通过。
- Dashboard 真实浏览器验证 `git.push` 的身份选项仅为继承、actor、deny，并生成只展示测试夹具的截图。
- 最终部署 `bun run switch:here`、`bun run daemon:restart` 均成功，运行构建 `f83f7f65972b`；两台 bot daemon 均 online / Feishu connected。目标会话空输入唤醒后回到 idle，原 Codex native session 与工作目录保留；wrapper 含新 push 入口和目标域名，真实 CLI 的 kernel mountinfo 验证 Git 系统代码只读、宿主授权目录被遮蔽，worker 来自当前 checkout。
- 目标 Bot 仅补充既有远端对应的 `gitHost`，原混合模式、Git 署名与 89 条规则保留；业务 checkout 保持干净，未执行业务上游 push。
- 宿主隔离集成测试仅在 Linux 执行；客户端真实 Git 测试覆盖 POSIX 平台，Windows 跳过。未改变旧触发人执行模式的认证路径。
- `git diff --check`：通过。
- 对抗探针使用真实客户端、authority、executor、持久审计与隔离 Git，并控制时钟和传输完成窗口；13 项守卫变异均使对应测试失败。

| 级别 / 场景 | 探针证据 | 修复或验证结果 |
| --- | --- | --- |
| P1 / 审计资源校验遗漏 Git 字段 | 真实审计拒绝 branch/commit，返回 `audit_unavailable`，零 dispatch | 仅对 `git.push` 接受完整 repo/branch/commit 元组；真实全链路成功且持久记录保留三项 |
| P1 / usrmerge 会话启动 | 实际 worker 与真实沙箱回归均因 `/bin/sh` 词法只读叶节点缺少父规则而拒绝启动 | 会话保护真实目标，宿主隔离保留 askpass 的词法执行路径；真实会话启动及系统代码只读挂载通过 |
| 人工撤销 / 更改 Git 域名 | fetch 或取票完成后撤销：零 push；push 成功后修改：未知结果、隐藏输出，旧请求不会改投新域名 | 授权与配置逐阶段检查，不确定结果禁止重放 |
| 意图落盘后 fsync 失败 | 产生 `.pending`，零 dispatch；新请求 ID 可恢复 | 原请求不写上游，后续显式请求仍可运行 |
| 远端成功后结果 fsync 失败 | 远端分支已更新，保留 durable intent，返回未知且不重放 | 审计失败不伪装成功，不自动二次推送 |
| 超时与长操作交叠 / 同 ID 重入 | adapter 未完成前保持写配额；相同在途 ID 只获取一次租约、派发一次 | 等待底层结算后释放配额，重复 ID 不产生第二次写入 |
| 配置缺失或客户端远端不匹配 | 缺失 / 非法 host 在取身份前拒绝；另一域名、伪装子域、非默认 SSH 端口在 HTTP 前拒绝 | 目标仅取 daemon 冻结的 Bot 域名，无上传域名或机器身份旁路 |
