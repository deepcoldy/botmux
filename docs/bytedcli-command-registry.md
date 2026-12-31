# bytedcli 命令配置

混合身份模式中的命令路径、别名、参数校验、读写分类、执行方式和受管 API 请求现在由宿主配置决定。新增业务声明、放开已有命令的某个参数，均可在 Dashboard「bytedcli 命令配置」完成，无需修改命令目录代码。修改通用解释器或增加一种执行适配器仍需代码。

完整文件的 schema 为 `botmux.bytedcli-command-registry.v3`，包含三类命令与登记命令：

| 字段 | 内容 |
| --- | --- |
| `grammar` | 原有命令、参数校验器、资源选择器、帮助分组、Git 适配器 |
| `business` | 命令路径、短长参数别名、类型和范围、匹配条件、校验条件、归一化、文件输入与执行方式 |
| `apis` | JSON 输入 schema、调用入口、请求模板、读写分类和凭据区域 |
| `custom` | 全局或单 Bot 的登记声明，保留旧登记命令与身份规则 |
| `unmatched` | 未登记命令按 `unknown` 分类，身份可选择 `actor` 或 `deny` |

页面中的「声明类型」由配置所属分组决定；「执行方式」展示实际执行适配器，帮助与身份管理命令由宿主处理。页首明确提示配置只对开启 bytedcli 混合身份模式的 Bot 生效；非混合模式继续沿用原有执行方式。

参数校验和请求模板使用有预算的 JSON schema 与纯表达式，如 `{"$get":["values","--bid"]}`、`{"$op":"eq","args":[…]}`；不会执行 JavaScript、shell 或模块导入。命中声明但参数非法时拒绝执行。重叠的无条件路径在保存前拒绝，多条条件同时匹配时也拒绝执行。

Git 适配器的路径、别名与 `allowedFlags` 从配置读取；收窄参数名单会同时约束主路径和别名，包括 bundle 文件输入。

配置存储在 `~/.botmux/host-authority/bytedcli-broker/registry/`，版本文件与活动指针权限为 0600。首次运行自动将原有 18 条基础命令、54 条业务声明、22 条受管 API 与当前全局/Bot 登记命令物化为等价配置。打包默认数据只参与首次迁移；已有配置删除、损坏或活动指针丢失不会恢复默认目录。

历史列表逐个校验版本。旧版本不兼容、损坏或无法安全读取时，保留其版本号并标记为不可恢复；不会阻止读取、编辑当前有效配置，也不会删除或修改旧版本文件。当前活动版本和回滚目标仍须通过完整校验。

![历史版本校验失败时保留记录并禁用恢复按钮](screenshots/bytedcli-config-invalid-history.png)

身份层继续兼容 `triggerUserAuth.bytedcliOperationPolicy` 及宿主原有策略文件。迁移保留 operation ID、规则、混合模式开关、用户授权、会话和历史审计，未开启的 Bot 保持原状态。旧客户端编辑登记字段时按迁移基线合并差量，未编辑的旧字段不会复活已经删除的声明。新 Dashboard 的命令声明统一在宿主配置页编辑，Bot 页面调整身份规则。

业务声明可通过 `readRequiresCatalogProof` 指定身份覆盖声明仍需通过原业务参数的只读校验。旧配置省略该字段时，对带条件或语义校验的读取采用保守校验；显式设为 `false` 可由宿主管理员关闭此额外约束。此字段也属于配置，扩展命令无需修改代码。

保存前完整校验并显示差异，保存使用当前版本作并发条件。版本文件先落盘，活动指针最后原子切换；保存和回滚在锁内再次检查旧身份配置。并发编辑返回冲突，需要重新加载。活动指针保存独立的激活序号；切换配置或回滚都会递增，相同配置的普通保存保持不变。调用校验与管理员保存的并发条件同时绑定内容版本和激活标识，因此 A→B→回滚 A 也会拒绝原来的等待请求与过期草稿。旧指针在读取时保持原样，下一次激活自动补上序号，无需重新登记命令；旧工具或人工恢复指针也通过指针文件身份检测。每个调用从读取请求起绑定一个配置快照，凭据等待或排队期间配置变更会拒绝调用；业务不会自动重试。审计记录包含 `configRevision`，可对应到执行时的配置版本。

CLI 仅允许可信宿主终端调用：

```bash
botmux bytedcli-config migrate --dry-run
botmux bytedcli-config inspect
botmux bytedcli-config export > commands.json
botmux bytedcli-config validate commands.json
botmux bytedcli-config apply commands.json --expected <inspect返回的revision>
botmux bytedcli-config rollback <history中的版本> --expected <当前revision>
```

导出只包含命令声明和身份规则，不包含凭据。Dashboard 管理接口需要宿主管理员权限和写入 CSRF 校验。配置即时影响后续调用；正在执行的调用保持原快照并执行撤销检查。旧 `codebase mr/pr diff --file` 的远端文件选择器保留原传输含义；新文件上传声明使用不可变输入快照。

## 在已有配置中启用 Slardar 修复

部署含修复的 Botmux 后，从当前活动版本导出配置，参考同版本的 `src/core/bytedcli-business-command-seed.json` 修改 `business`。为普通 `slardar.web.chat.get` 增加排除 `--follow-up-receipts` 和 `--run-id` 的匹配条件，再添加 `slardar.web.chat.get.follow-up-receipts` 只读声明。若普通读取已有自定义范围，在新增声明中沿用相同范围。增加 `slardar.web.flex.config.get.mix-profile` 前检查是否已有同路径的自定义声明，避免重叠。保留当前配置中的其他声明及身份规则，用上述 `validate` 校验，确认差异后带活动版本号执行 `apply`。

本机 Slardar 放开 `slardar.web.data.list.mix-profile` 的 `--ev-type`：移除 `view` 限制，允许合法事件类型字符串。原 `origin`、`mix_h5`、生产环境、web、单 UID/DID 过滤、最多一小时、20 条及指标白名单继续约束查询。该变化作为单独配置版本发布，可恢复到首次等价迁移版本。

页面示意：[配置列表](assets/bytedcli-command-registry/list-1280.png)、[窄屏编辑](assets/bytedcli-command-registry/edit-390.png)、[Bot 身份规则](assets/bytedcli-command-registry/identities-1280.png)。
