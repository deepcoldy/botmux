# bytedcli 报告查询与管理员直接登记

定时投递及 owner 审批停止使用。Dashboard 的「命令聚合统计」根据所选机器人、会话、执行身份、调用结果和多组时间段直接查询调用记录；默认查询今天的全部调用。重叠时间段合并，每次调用只统计一次，再按命令、身份、结果和错误分类聚合。

统计时间范围放在页面顶部，与机器人、会话、执行身份和调用结果并列，命令聚合统计与下方调用记录共用一份解析后的日期范围。时区自动取浏览器当前时区，不提供可编辑选项。身份与结果支持多选：每项内部匹配任一所选值，各项之间同时满足；未选择时匹配全部。调用记录先按完整审计数据筛选，再截取最新 200 条；完整聚合报告不受显示条数限制。筛选或日期变化立即清除旧报告和选择，自动防抖查询并取消旧请求，过期响应不能覆盖当前条件。无需单独点击查询，页面顶部「刷新」同时更新统计与调用记录。

报告显示完整命令组和调用明细、使用场景。每组提供单条登记，报告右侧提供勾选批量登记。登记依据当前有效身份配置，失败时使用过用户身份也可登记；已配置机器身份、缺少完整声明、非混合模式、非确认失败及宿主明确限制的命令禁止登记。没有声明的命令可从明细进入命令配置页。

查询结果返回当前策略修订号与报告内容修订号。登记请求只接受查询条件、选中组 ID 和两个预期修订号，服务器重新查询并判断资格，全部通过后经现有 bots.json 文件锁、提交前校验和原子写入一次保存。规则或审计证据在查询后变化时拒绝过期选择；不接受客户端提交的声明、效果或身份规则。批量登记不保留审批账本，不创建重试或投递任务。

登记的最终守卫通过配置写入器的可选 `beforeRenameSync` 与 rename 在同一同步段提交，避免异步 rename 等待期间旧快照覆盖人工修改或使用已更正的审计证据。其他配置写入继续沿用原异步路径。真实组件探针在旧 rename 窗口暂停 1000ms，复现管理员禁用被覆盖及失败更正为成功后仍登记两个 P1 场景；修复后旧窗口不可进入，临时文件写完后的变更分别返回 `config_changed` 与 `report_changed`。另验证半写入失败后重试、已提交但响应丢失后的查询与旧请求重试，以及两个 GDPR resolver 与登记同时等待真实锁、可控时间推进 4000ms 后仅续期一次。移除最终守卫、恢复异步 rename、取消锁内新鲜凭据复用三种变异均触发失败。

后续跨进程探针确认：同步段只能关闭当前进程的事件循环交错，不能阻止独立 writer 在最后扫描后、rename 前发布审计更正。最终方案让宿主 broker 与 CLI 包装器先取 dataDir 级 `.registration/commit.lock`，再取各自 audit root 内的 `records.lock`；登记通过配置写入器的可选 `commitSync`，在同一全局锁内按规范化 root 路径排序持有所选证据 roots，再执行最终守卫与 rename。写者若在取锁前发布，终检返回 `report_changed`；若正在等待，则只能在配置提交后发布。全局锁也覆盖最终扫描期间首次出现的新 session root，避免新证据改变整组资格后仍提交。记录锁沿用沙箱已 bind 的 root，全局锁使用单独私有目录并只给具有该 session 审计 root 的沙箱增加锁目录写权限，不暴露其它会话审计。所有使用方先 realpath dataDir，避免 lexical home alias 分裂锁文件或让非沙箱包装失败。包装器安装时在宿主预建共享目录；runner 发现目录缺失会拒绝执行，不能在沙箱内重建一个同名本地锁。临时配置写入期间不持审计锁，既有延迟写入更正用例继续拒绝过期登记。独立子进程探针验证最后扫描期间更正不可见、append 返回时配置已提交；新增 root 回归验证锁内发布被拒、释放后重试成功；分别移除共享锁、全局锁、broker writer 锁的变异均咬红。

移除 daemon 的定时扫描与飞书投递、旧报告 API、审批运行时和相关 SQLite 操作。历史数据库文件不主动删除。旧 API 返回 410，历史飞书卡片回调只返回功能已停用提示，不能继续写入身份配置。

影响面：Dashboard 报告查询与配置写入、daemon 报告编排、飞书历史报告回调。登记复用 Bot 配置原子写入，按机器人隔离；各 CLI、PTY/Tmux 和普通会话的执行实现不变。查询不依赖 CLI 进程或飞书连接，Linux/macOS 使用相同数据和策略路径。

验证覆盖日期边界、筛选、重复调用、用户身份失败调用登记、参数化声明保留、单条和批量写入、无效选择整批拒绝、配置变化及旧卡片拒绝。浏览器验证桌面与手机、选择切换后的过期响应、单条/批量登记和报告刷新。

实际验证：10 个定向单测文件共 111 项通过；补充新版 CLI 的 API 验证，2 个文件共 5 项通过，其中 1 项新增；Bun 腿 5 个报告文件及额外版本用例均通过；两项浏览器场景通过；`bun run build` 通过。界面示意：[桌面](../assets/bytedcli-failure-reports/query-1280.png)、[手机](../assets/bytedcli-failure-reports/query-390.png)。

对抗探针发现并修复 P1：真实审计的后续结果在 bots.json 临时文件落盘等待窗口中将失败更正为成功，旧实现仍登记机器身份。修复后返回 `report_changed` 并保留原配置；同组两条失败更正一条后也拒绝旧选择。探针控制 1000ms 等待窗口，使用真实审计读取和原子配置写入。另验证中途禁用身份模式、删除目标 Bot、并发重复登记、批量 rename 前后异常和切换机器人后的旧响应。变异复验：去掉混合模式与确认失败守卫各咬红 1 条，去掉提交前检查咬红 2 条，去掉提交时证据检查咬红 1 条。

额外版本探针：将真实临时 registry 的 CLI 兼容元数据改为 0.220.0，在直接/旧入口独立调用报告 API 时，登记写入新版策略后默认 Bot 配置校验曾返回 503。现在默认服务路径在校验 Bot 前读取现有 registry 上下文，登记后的配置读取与报告刷新均为 200。标准 `index-dashboard` 入口原本已初始化此上下文。

统一查询筛选的实际验证：`bun run test -- test/bytedcli-report-filters.test.ts test/bytedcli-audit-filters.test.ts test/bytedcli-failure-report.test.ts test/bytedcli-failure-reports.test.ts test/bytedcli-failure-reports-api.test.ts test/bytedcli-failure-reports-version.test.ts test/bytedcli-invocation-audit.test.ts test/bytedcli-invocation-lifecycle.test.ts test/bytedcli-report-period.test.ts test/test-hygiene.test.ts`，10 个文件 75 项通过；Bun 腿 4 个报告及筛选文件 23 项通过。`bun run test:e2e -- test/dashboard-bytedcli-failure-reports.e2e.ts test/dashboard-bytedcli-audit.e2e.ts`，2 项场景在桌面与手机通过，覆盖当前时区、多选交集、多日期段、无效日期、筛选后的导出与历史会话。`bun run build` 通过。移除日期守卫、将多选并集改成全值匹配、恢复隐藏的失败过滤三种变异均被新增测试拒绝；恢复实现后筛选测试通过。这次仅改变查询与展示，登记资格和原子写入语义不变；CLI 执行与 PTY/Tmux 后端不受影响。

界面优化：五项筛选在同一面板中统一标题、控件高度与间距；桌面并排对齐，手机按两列排列，统计时间范围占首行，自定义日期段与统计期间展开在筛选下方。移除单独查询按钮，统计跟随筛选自动更新。不可登记的命令直接显示独立原因提示；勾选框与置灰按钮通过 aria-describedby 关联该提示，缺少声明或需要修改配置时提供命令配置链接。登记资格与持久写入逻辑未修改，影响范围仅限 Dashboard 展示。`bun run build` 与桌面/手机两项浏览器场景通过，验证控件对齐、完整禁用原因与链接、筛选联动和单条/批量登记；已更新两张截图。

自动查询验证：`bun run test:e2e -- test/dashboard-bytedcli-failure-reports.e2e.ts test/dashboard-bytedcli-audit.e2e.ts` 两项通过；统计场景补验通过，浏览器可控时钟验证连续会话输入只产生一次查询，另外覆盖无效日期、查询失败后顶部刷新恢复、机器人切换后旧响应及查询过程不写身份配置。`bun run test -- test/test-hygiene.test.ts test/bytedcli-failure-reports-api.test.ts test/bytedcli-failure-reports.test.ts` 三个文件 41 项通过。`bun run build` 通过。
