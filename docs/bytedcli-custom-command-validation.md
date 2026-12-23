# 手动登记 bytedcli 命令：参数与读写声明验证

手动登记的 bytedcli 原生命令可配置封闭参数 schema、固定读写效果或按参数值分类。声明经 Dashboard 保存到已有 v2 策略，authority 在个人身份查询前校验，executor 根据冻结策略重新解析；broker 和客户端共同核验同一调用的参数、ID 和分类。无效果声明的旧规则继续按 unknown 处理。

## 影响面

- 混合模式 bytedcli 的 fallback 路径、配置解析、配额、审计和请求去重；静态目录及非法静态参数继续由原封闭 schema 判定。
- 全局/Bot 的所有匹配 schema 同时生效。明确 unknown > write > read；仅身份的旧规则不修改分类。身份限制仍为 deny > actor > machine。
- 只作用于严格混合模式。机器/触发者模式、Lark/Meego 授权、其他 AI CLI 适配器、PTY/Tmux 与 IM 入口沿用原合同；配置跨模式保存和执行轮次权限另有回归覆盖。
- Linux 原生隔离、输入快照、账号匹配和委托/定时任务检查保留。共享声明解析不依赖 Node globals；Node/Bun 模块图与删除全部源文件/JSON 后的单文件编译夹具已验证。
- 不增加依赖、修改锁文件或发布版本。用户通过 Dashboard 编辑，无需手改 JSON；界面标注来源为“手动登记”，与原命令共用列表、筛选及编辑入口。

## 实际验证

```bash
bun run test test/bytedcli-command-declarations.test.ts test/bytedcli-command-declaration-adversarial.test.ts test/bytedcli-custom-command-policy.test.ts test/bytedcli-custom-command-adversarial.test.ts test/bytedcli-operation-policy-runtime.test.ts test/bytedcli-operation-policy-dashboard.test.ts test/bytedcli-operation-policy-config.test.ts test/bytedcli-operation-policy.test.ts test/bytedcli-fallback-operation.test.ts test/bytedcli-executor.test.ts test/bytedcli-exec-client.test.ts test/bytedcli-exec-protocol.test.ts test/bytedcli-broker-authority.test.ts test/bytedcli-broker-route.test.ts test/bytedcli-broker-acceptance.test.ts test/bytedcli-operation-catalog-embedded.test.ts test/bytedcli-host-operation-policy.test.ts test/dashboard-i18n.test.ts test/test-hygiene.test.ts test/bot-defaults-save.test.ts test/bytedcli-mode-config.test.ts test/trigger-user-auth.test.ts test/plugin-bytedcli-operation-presets.test.ts
```

23 文件，488 项通过。包含真实 HTTP 策略新增/修改/删除及原子拒绝、参数校验先于 mint、全链路 effect/proof 复核、条件读写审计/限额、历史 ID 去重、身份/撤权/委托/定时任务及跨模式保留。测试中的外部身份/凭据提供者及子进程使用假实现，授权、配置 reader、executor、audit、HTTP 和客户端使用真实组件。

```bash
BOTMUX_TEST_BROWSER_EXECUTABLE=/usr/bin/chromium BOTMUX_SCREENSHOT_OUTPUT_DIR=/tmp/botmux-command-declaration-preview bun run test:e2e test/dashboard-bytedcli-command-rule-layout.e2e.ts
```

1280/390 视口验证：参数和分类表单、必填与整数/小数范围、条件选项、保存失败保留完整草稿、重试、同表展示、身份筛选、编辑/删除保留声明、取消与焦点恢复；无横向溢出或脚本错误。截图见[使用说明](bytedcli-read-write-identity.md)。

## 异常场景与修复证据

真实 Authority、CredentialResolver、Executor、HostPolicyReader、BrokerAudit 与可控 timer，覆盖人工中途干预、半步持久写入、周期运行与长请求交叠。

| 级别 / 场景 | 复现证据与修复 |
| --- | --- |
| P1，已派发 read 改为 write 后同 ID 再次执行 | 原完成序列在 0/100ms 派发两次；300ms 长执行与 100ms 改配置也同时派发两次。现在同轮已派发 fallback read 的记录同样保留，旧 ID 返回 policy_changed、清空输出；两条探针都只有 0ms 的一次派发。 |
| P2，历史写入未知被新的 read 声明降级 | intent 已落 `.json`，result fsync 失败留下 `.pending`；改 read 后原 write_outcome_unknown 变为 rejected。现在旧 effect 与冻结声明一起返回，真实 HTTP/client 仍保留 write_outcome_unknown，且不再次派发。 |
| P1，Bot 禁用后恢复的 ABA | mint 等待 200ms，50ms 改 deny、100ms 改回原 read，原 JSON 值比较在 200ms 允许旧请求派发。现在同时绑定 registry 初始策略对象引用，恢复也拒绝旧权限，policy_changed、零派发。正常无编辑请求仍可执行。 |
| 参数变窄 / 全局文件撕裂 | 等待中修改参数范围拒绝旧请求；全局文件只写 `{` 时新调用拒绝、旧权限撤销，修复不复活旧调用。 |
| 布尔原生参数与声明不一致 | 原生 Commander 不消费后置 false。现在布尔声明表示开关是否启用，=true 转裸开关、=false 省略；实际派发 argv 与分类一致，不吞后置布尔。 |
| 数值条件表示差异 | 3 与 3.0 不得绕过写分类；真实执行器派发前按数值等价比较。 |
| 声明响应超限 | 完整策略限制 32 KiB UTF-8，拒绝超限保存并保留上次有效策略；两层合法大声明的真实 HTTP/client 结果可验证，避免已执行后因 proof 超限丢响应。 |
| 超时 / 周期改规则 / 排队交叠 | 取消不释放尚未结束的资源；长 child 至 300ms 才结束，100/200ms 改 deny/re-enable 时旧排队不派发，新请求按当前规则处理。 |

独立异常场景命令 `bun scripts/fenced-run.ts -- bun run test test/bytedcli-command-declaration-adversarial.test.ts test/bytedcli-custom-command-adversarial.test.ts`：16/16 通过。

摘掉守卫的临时副本复验：必填、未知选项、枚举、数值等价条件、原生布尔转换、proof 路径匹配均触发行为断言失败。已派发 manual read 防重、历史声明 proof、UTF-8 上限、Bot ABA、布尔转换及数值条件的独立变异复验中，6 类守卫对应 8 项行为断言均失败；最新 UTF-8 计数实现另行复验也失败。

## 构建与部署

完整 `bun run build` / `bun run switch:here` 已通过，后端 runtime build 为 `0713ec67c150`，包含 emit、typecheck、domain/asset audit 与 Dashboard bundle。本机 Bun 1.4.3，仓库钉 1.4.4：构建保留既有告警，未改工具链。

部署命令为 `bun run daemon:restart`。真实 Dashboard 使用带身份的只读浏览器探针，阻止所有写请求，并比较真实 bots.json 前后哈希；验证已存手动规则位于统一 table、参数/分类表单可用、非法草稿禁用保存，最后取消草稿。


实际部署于 2026-11-29 21:11（PRC）完成：supervisor、两个 Bot、Dashboard、topic-index 在线，两个飞书连接均 connected，无重启循环。随后通过以下探针：

```bash
timeout 90s bun scripts/fenced-run.ts -- /data00/home/kepeilin/.nvm/versions/node/v22.23.2/bin/node /tmp/botmux-command-rule-live-verify.mjs
```

结果：`configuredCount:89`、`savedCustomCount:1`、`unifiedTable:true`、`parametersSupported:true`、`conditionalSupported:true`、`configUnchanged:true`、`blockedMutations:0`。仅打开并取消草稿，原有配置哈希不变，未发起真实业务调用。最终 Dashboard 定向复跑 43/43 通过，`git diff --check` 通过。
