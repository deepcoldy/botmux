# bytedcli 每日失败报告与 owner 身份登记

> 此历史方案已由 [失败报告查询与管理员直接登记](2026-12-19-bytedcli-failure-query-registration.md) 取代；定时投递与 owner 审批已停用。

目标：按天完整统计 Botmux 包装器/broker 记录的失败调用及使用场景，向指定 Bot 的 owner 私信审批卡片；勾选只修改该 Bot 的机器身份规则。

## 边界

- 宿主管理员显式启用每个 Bot 的报告，指定同租户 owner union_id、时区、发送时间和允许审批的效果。默认关闭。
- 不自动开启混合身份模式，不修改机器账号或上游 ACL，不自动重放历史命令。
- 审计属于观察证据；只有宿主已有命令目录/声明提供可登记的完整路径和效果。身份调整保留参数声明，未知命令提示进入现有命令配置编辑器补充声明。
- owner 通过目标 Bot 查询核验；卡片绑定 report、nonce、message、Bot、owner、settings revision 和配置 revision。转发、伪造候选、旧 owner 和过期配置拒绝。
- 宿主显式 actor/deny 不被 Bot 规则覆盖；auth/help/git 等控制路径不参与审批。

## 归集

现有 intent/result 折叠新增调用复合 ID、开始时间和安全上游诊断投影。宿主完整扫描不受 Dashboard 的 1000 条限制，按开始时间归属日期，迟到结果修正对应日报。

SQLite 保存调用索引、报告快照、逐页投递和登记任务。每个 Bot 的完整失败条目保留 request/session/turn 引用、脱敏命令、错误类别、轮次来源。报告按命令、实际身份和错误类别聚合。仅明确 success=false 计为失败；未知结果单列。

## 审批与登记

已有 operation ID 使用 Bot policy.rules；已有 custom 声明仅替换 rule，保留参数和效果。调用现有 rmwBotEntry 写入 bots.json，旧客户端声明差量继续由 registry 合并，不直接修改全局 registry 或宿主 policy。

登记前保存目标 policy 和原配置 revision；写前持久化 applying，再检查当前 owner/settings/config；写后读回。崩溃恢复先核对目标已生效与否，不能重新覆盖管理员后续编辑。失败、冲突和结果未知均可见。

投递使用固定 UUID，先持久化 sending。无法确认发送结果时标记 unknown，不无限重发；管理员可重新投递并更换 nonce，使旧卡失效。每个 Bot 持久租约串行处理 tick/投递/审批。暂停或 owner 变化在 egress beforeWrite 和配置 beforeCommit 再检查。

## 影响面与验证

审计公共查询覆盖全部 CLI；混合、普通、原生模式均可统计，只有混合模式允许登记。PTY/tmux、话题/群/恢复/定时会话通过持久会话引用关联，不依赖当前活跃 worker。新增服务使用既有 SQLite 双运行时兼容层，无新依赖。

验证完整扫描、别名/条件命令身份范围、跨日迟到结果、结果未知、私有持久存储、非 owner/转发/重复回调、并发编辑、半完成写入、暂停/改 owner、慢投递与 tick 交叠。新增守卫做变异复验，持久语义做独立异常探针。UI 附窄屏/桌面截图。完成后构建并使用 bun daemon 脚本部署。

## 异常探针与修复证据

| 级别 | 场景 / 探针证据 | 修复 |
| --- | --- | --- |
| P1 | 慢投递失租约后，新的 nonce 已投递 `sent/om_new`；旧发送返回将状态覆盖为 `unknown` | 投递分区绑定 revision+nonce，事务内核对当前报告，拒绝旧报告写入 |
| P2 | 跨天迟到 result 已进入调用索引，旧日报仍为失败 0 / 未知 1；索引落盘后日报保存失败也可能丢失更正 | dirty 日期随调用索引事务持久化，日报落盘时原子清除，下一轮或重启重建历史报告 |
| P2 | 忽略项落盘后审批记录保存失败，owner 收到失败却被静默抑制 7 天 | 忽略与审批记录在同一 SQLite 事务提交 |
| P2 | 历史更正已保存，当前日报投递失败中断 tick，重启后没有重新投递历史更正 | 每轮从持久 reports 恢复历史待投递报告 |
| P1 | 自定义父规则本次为读取，但修改父身份会覆盖另一个写入子命令；实探 remove 从 actor 变 machine，绕过 allowWrite | 按最终被修改路径的全部子声明和目录项计算效果范围，写入与未知分别要求审批 |
| P2 | 自定义命令本次为读取、完整条件声明仍有写入分支；或父路径 machine/叶路径 actor 使无变化的父规则被误报 applied | 按完整声明授权效果；选择最具体叶声明，交叠 actor 限制拒绝自动覆盖 |
| P1/P2 | 旧版本保存的未提交 applying 继续写入旧的错误范围；无变化的旧父 target 在叶仍 actor 时被误报已完成 | 未提交目标按当前规则重验所选调用与目标差量；已完成读回同时验证所有所选调用最终规则为 machine |

19 条真实 runtime/store/writer + 假时钟探针通过，包含中途暂停、换 owner、人工配置编辑、转发卡片、写后读回、半完成写入、恢复保留人工配置及慢审批与周期交叠。

移除提交前身份守卫、写后 readback、配置 CAS、nonce 隔离、dirty 日期持久化、忽略事务或历史待投递恢复，共 7 项变异均触发失败；在 fenced-run 的临时源码副本中执行。

审批范围与升级恢复另有 31 项真实 runtime/store/policy 探针，覆盖完整读/写/未知声明、父子和兄弟路径、目录写入底线、交叠身份限制、旧 applying 恢复、半步结算和周期等待。按本次观察效果分类、移除 write/unknown 审批、改回首匹配父声明、去掉交叠 actor、子声明/目录效果范围、未提交恢复重验或实际身份读回，共 9 项变异均触发失败。最后 7 个定向文件 111 项通过；Bun 运行时 scope/runtime 两文件 46 项通过。

实际验证：15 个定向单测文件 214 项通过；`bun run test:bun -- --files-from /tmp/bytedcli-daily-test-files.txt --timeout=10000` 的 7 个定向文件全部通过；`bun run test:e2e -- test/dashboard-bytedcli-daily.e2e.ts test/dashboard-bytedcli-audit.e2e.ts` 使用本机 Chromium，2 项通过并保存桌面/手机截图；`bun run build` 通过。

部署前置包含原部署分支的 GDPR 非交互续期与精确域名地址族路由，两项分别提交。补齐 fresh 凭据父目录边界并使用真实 HOME 初始化日报目录；实际私有存储目录为 0700、数据库 0600。

最终候选的 `devbox-mix` 认领与重启验收均通过，两轮各 24 项业务/组件用例。构建 ID `430738568235ae956ae98d8308f203ab89ce8aecfaeb2bf32ef25f575bbacae2` 与 3 个 live daemon 的 descriptor 全部一致，supervisor/dashboard/topic-index 与全部 Bot online，飞书连接 connected。候选部署目录持久保留，避免随后源码构建影响 live spawn。尚未在飞书执行真实 owner 勾选验收，功能默认关闭。

## Dashboard 机器人选择与绑定校验

调用记录页复用 `/api/bots` 展示全部已绑定机器人，包括离线配置；选定 App ID 同时用于调用记录和日报请求。刷新列表移除已选机器人时，回到全部机器人并清空该 Bot 的日报视图。

日报 API 原先依赖 daemon 进程内的 `getBot` 注册表，独立 Dashboard 进程无法识别已绑定机器人并返回 503。改为读取当前绑定配置，保留宿主管理员和 CSRF 边界。读取请求体可能等待，写入设置或生成请求前再次复核绑定，复核后同步落盘。

| 级别 | 场景 / 探针证据 | 修复 |
| --- | --- | --- |
| P2 | PUT / POST 读取请求体等待 65 秒时移除绑定；恢复后仍返回 200 / 202，保存旧 owner 的启用设置或已解绑 Bot 的生成日期 | 等待结束后复核绑定，返回 `invalid_daily_bot`，设置和生成请求保持原状 |

6 个真实 API/store + 假时钟用例覆盖中途解绑、后续设置编辑、暂停、设置和生成请求已落盘但确认失败；摘掉写前绑定复核后，两条解绑回归均失败。5 个定向单测文件 48 项、Bun API 两文件 9 项、桌面/窄屏浏览器两项及 `bun run build` 全部通过。

## 调用筛选与审批资格联动

手动生成沿用调用记录页的 Bot、会话、执行身份和调用结果条件；保存报告设置同时保存这些条件，定时报告采用保存的条件。新报告保存筛选快照，并以 Bot、日期范围、时区、筛选共同标识；同一期间不同筛选不会覆盖。晚到调用、重启与历史修订继续使用各报告自己的条件。未保存筛选字段的旧配置仍沿用失败日报行为，升级不改变其设置版本。

新筛选报告可以展示成功、失败和结果未知；按结果分组避免把成功或未知混入失败审批。只有未使用身份、明确失败且满足既有目录/声明/效果授权的项目显示勾选框。已使用用户/机器身份的记录和成功/未知记录只读显示，服务端拒绝伪造的勾选和旧的未提交审批。已完成配置写入仍先读回结算，不重写既有政策。报告模块的改动适用于全部 CLI、PTY/tmux、普通/恢复/定时会话的审计数据；身份执行器和上游权限不变。

| 级别 | 场景 / 探针证据 | 修复 |
| --- | --- | --- |
| P2 | 旧或部分升级的快照没有 item.result，但 invocation.result 为 unknown；恢复时构造 success=false，把未知当作失败，探针观察 apply=1 | 恢复入口逐条核对未使用身份和失败结果，并把 unknown 构造为 success=null；复验 apply=0，审批状态 conflicted/candidate_not_authorized |

11 项真实 runtime/store + 假时钟异常探针覆盖人工暂停/改配置、请求与报告事务半步失败、晚到修订失败后的重启、长投递与手动/定时交叠、旧 actor/unknown 审批恢复、合法旧 none 失败只结算一次；连同新增筛选 10 项共 21 项通过。移除逐条筛选、报告 ID 筛选维度、请求持久筛选、历史重建筛选、未使用身份守卫、明确失败守卫六处变异均触发失败；恢复原 unknown 旁路时新增旧审批回归也失败。

验证：`bun run test` 的 9 个报告相关文件共 114 项通过；`bun run test:bun --files-from /tmp/bytedcli-filter-bun-files.txt` 的 5 个文件全部通过；原 Dashboard 两项与新增真实页面→API→store→runtime 的筛选浏览器验收通过，覆盖桌面/手机、未使用身份+失败、机器身份+失败、用户身份+成功及定时筛选保存。`bun run build` 通过。截图见用户文档中的 filtered 页面及卡片示意。
