# bytedcli 会话调用记录

机器人会话通过 PATH 中的 `bytedcli` 包装器调用命令时，自动记录命令、机器人 App ID、Botmux 会话 ID、当前轮次、实际执行身份、调用结果、退出码和耗时。此能力对所有 CLI 适配器共用，包含普通用户身份、原生执行与混合模式；混合模式仍通过既有宿主 broker 执行。

## 查看记录

Dashboard 的「数据」导航组中打开 **bytedcli 调用记录**（`#/bytedcli-audit`），按会话 ID、机器人 App ID、机器 / 用户身份与成功 / 失败 / 结果未知筛选。机器人下拉框显示当前已绑定机器人的名称和 App ID，包含离线机器人；选择「全部机器人」取消机器人筛选。刷新会同步更新机器人列表；选中的机器人已移除时自动回到「全部机器人」。页面显示最近 200 条匹配记录，可刷新或导出当前结果为 JSON。记录包含用户与账号信息，接口只向宿主管理员开放，公开只读访客和平台协管身份不能读取。

机器人选择示意使用虚构数据：[桌面](assets/bytedcli-audit/bytedcli-audit-bot-picker-1280.png)、[手机](assets/bytedcli-audit/bytedcli-audit-bot-picker-390.png)。

点击记录中的会话 ID，可直接进入会话控制面板并打开该会话的详情抽屉。历史会话不在当前列表时会单独查找；会话已经删除或不可读取时，面板提供不可用提示及重试入口。

桌面与手机示意（使用测试数据）：

![桌面调用记录](assets/bytedcli-audit/bytedcli-audit-1280.png)

![手机调用记录](assets/bytedcli-audit/bytedcli-audit-390.png)

命令行查询：

```sh
botmux bytedcli-audit
botmux bytedcli-audit --session <会话ID> --json
botmux bytedcli-audit --identity user --result failure --limit 1000
```

## 身份和结果

- **混合模式**：使用 executor 实际取得的 lease，记录 machine / actor 和 machine / local / platform 来源。账号名与邮箱来自该 lease 的官方 userinfo 校验；用户身份还带 credential open_id 与可用的 union_id。机器调用不借用消息发送者的身份。
- **普通用户模式**：执行包装器在当前轮次身份解析后、真正调用 CLI 前，把模式、用户 open_id 和 turn ID 交给调用监督进程。每次调用重新解析；身份尚未取得或命令被拒绝时显示未使用身份。
- **原生模式**：记录为机器身份，即 CLI 使用宿主自己的登录配置；没有官方账号校验的原生调用不推测账号名或把 owner 当作执行用户。
- **成功**：命令以退出码 0 完成，并通过该执行路径要求的返回校验。非零退出或执行前拒绝记录失败。写入已经派发，但超时、取消或身份变化导致结果不明时显示结果未知；记录存在 intent 而缺少 result 也显示结果未知。记录本身不会触发重试。

## 存储与边界

混合模式使用 `~/.botmux/host-authority/bytedcli-broker/audit/records`，普通和原生调用使用 `<SESSION_DATA_DIR>/bytedcli-audit/<会话ID>/records`。目录为 0700，文件为 0600；每条记录独立写入 `.pending`，文件 fsync 后原子改名为 `.json`，再 fsync 目录。查询只读已提交的 `.json`，兼容 broker 旧 `audit.jsonl`，不会截断历史或把未完成记录当成功。

普通 / 原生调用先持久保存 intent 再执行，结果记录失败会保留 intent 并输出提示。Linux 文件与 scratch 沙盒只开放本会话的审计目录；macOS 对应授予本会话目录权限。目录位于持久数据区，不随 scratch 会话清理而删除。

命令参数中的常见 JWT、密码、token、授权 header、URL 用户密码、正文和文件参数会脱敏；不保存 stdout、stderr 或文件内容。命令展示有长度上限，完整输入仍由摘要绑定，执行参数不受脱敏影响。

记录覆盖 Botmux 安装的会话 PATH 包装器和宿主 broker。显式绕过包装器调用 CLI 绝对路径，以及尚未刷新包装器的已运行原生会话，不在包装器的观测范围。普通 / 原生记录是会话内可写的运行观察，混合模式日志则留在宿主权限区；前者不作为抵抗同会话恶意篡改的证据。查询会扫描历史记录，文件数量决定查询成本。

## 异常场景验证

- 提前拒绝：冻结 authority 后、派发前返回 `policy_changed`，持久结果为 rejected / 未使用身份 / 失败，派发次数为 0。
- 返回校验与超时交叠：executor 已完成写入，但 broker 的返回校验还在等待；假时钟推进到 1000ms deadline，HTTP 与查询立即同时变为结果未知，不等阻塞的校验返回。
- 更正与身份元数据交叠：platform actor 已派发，返回阶段身份变化；最终结果未知，同时保留实际账号、platform 来源和 dispatched 状态，不以更正路径的占位身份覆盖。
- 普通用户调用执行中切换轮次，首条仍为原用户，下一条使用新用户；native SIGTERM 保留退出码 143 和结果未知；结果落盘 ENOSPC 保留 intent 与隔离的 pending；并发重复写入在取消时只派发一次。

上述 7 个生命周期回归通过。去掉 broker 异常更正后，提前拒绝与超时用例失败；去掉查询的实际身份元数据保留后，platform 来源用例失败。命令脱敏用例在移除脱敏守卫后也失败。
