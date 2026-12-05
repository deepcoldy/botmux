# Dashboard 消息状态表情设置

## 行为

在飞书 Bot 配置的「消息卡片 → 任务卡片」中，为消息状态标记增加「已收到表情」和「已完成表情」。用户直接输入 `EmojiType`（API 字段 `emoji_type`），页面提供飞书官方表情说明快捷跳转链接。支持按字段保存和成对恢复默认，不提供表情下拉列表或图示预览。已有编码继续回显，保存其他设置时不覆盖。

「显示独立状态卡」开启时，隐藏整块消息状态标记设置。关闭独立状态卡后，显示原有开关和 EmojiType 配置。重新开启只改变设置的可见性，已保存的编码会在再次关闭时回显。关闭消息状态标记时禁用编辑并保留配置。

从命令面板进入被隐藏的表情设置时，定位到「显示独立状态卡」开关并提示关闭后可编辑。旧 daemon 不回传 EmojiType 时，页面显示重启提示，原有消息状态标记开关仍可使用。

复用 `receivedReactionEmoji` / `doneReactionEmoji`，缺省分别回落 `GoGoGo` / `DONE`。允许两个阶段使用相同编码。保存即时同步 daemon 内存，用于后续表情操作；已经发出的表情不追溯更新，处理中修改完成表情会用于该轮收尾。

## 保存协议

- 缺字段：保留已有值。
- 字符串：trim 首尾空白、保留大小写，写入编码。
- `null`：删除对应配置键，回落默认。
- 新输入须以英文字母开头，最多 128 个字符，允许字母、数字、下划线及连字符。格式校验不保证飞书支持该编码。
- 一次恢复两个默认值走同一笔带锁读改写和原子 rename；字段验证在写入前完成。持久化失败不会先更新 daemon 内存。
- 点击保存或按 Enter 提交。留空保存可恢复该字段的默认值。整组恢复得到确认后清空两个输入框的草稿，等待期间禁止编辑。
- Bot 配置页按 Bot 管理 EmojiType 的保存状态。切换机器人后，写入与读回继续进行，回到该 Bot 时可看到它的等待状态或保存结果。等待期间只锁定该 Bot 的表情编辑。
- 手动和自动刷新可以独立完成。普通保存成功只更新提交的字段。保存与名单刷新发生交叠时，等最新名单加载完毕后读取该 Bot 的两个 EmojiType。读回期间又发起新一轮名单刷新时，丢弃旧读回并在刷新后重新核对。
- 网络错误、请求超时或服务端错误可能发生在落盘之后，沿用配置读回。读回值与提交值一致时显示已确认生效，无法确认时提示刷新核对。

## 影响面

改动涉及卡片偏好存储、Dashboard IPC、在线及离线 Bot 数据、前端平台能力表、命令面板、设置控件与消息示例。控件仅对有飞书消息传输能力的 Bot 展示，企业微信、钉钉和 core-only Bot 不展示。

运行时接收/完成表情的触发条件与回合结算逻辑保持原样。各 CLI、PTY/Tmux、话题/群会话、adopt/restore、沙盒以及 workflow 的适用条件沿用已有逻辑。新增模块可用于浏览器，不引入平台相关路径或进程依赖。

## 验证

- 配置测试：默认值、trim 与大小写、自定义值在线/离线回显、重载、单 Bot 隔离、缺字段保留、同值双阶段、无效成对输入、原子写失败与重试、并发分字段写入、真实 HTTP 读取写回协议。
- 浏览器测试：独立状态卡切换时显示或隐藏整个区域、重新展开后保留已保存编码、文本输入与校验、保存和 Enter 提交、失败回滚、成对恢复默认及单字段留空恢复、等待期间禁用、静默开关保留配置、其他平台隐藏、官方说明新页跳转、中英文与 375px 窄屏。
- 运行时回归：处理中修改完成表情，只在收尾时使用新值；现有 card-off、静默、批量消息、后台等待和 CLI 结算测试继续运行。

### 异常时序与修复

- P2：接收表情保存等待期间，其他写入将完成表情从 `DONE` 改为 `THANKS`，随后当前请求失败；整组回滚会覆盖新值。改为只回滚提交字段，并保留请求期间收到的新服务端值。回归覆盖同字段、另字段及成对恢复默认三种场景。
- P2：`prepared CAS → bots.json rename → committed CAS` 最后一步失败时，磁盘已是新表情而内存仍旧；下一次无关配置写入也无法修复。改为在 `rmwBotEntry.onCommitted` 中发布锁内实际表情值，并读取当前 Bot，避免等待中的 registry reload 或旧请求返回覆盖较新配置。
- 已攻击原子 rename 前失败后重试、延迟 rename 与另一字段写入交叠、registry reload，以及双 coordinator 中长达 10 分钟 CAS 等待/租约到期。最后一种场景中另一写入提交 `FISTBUMP` 后，旧写入最终失败仍保留新值。
- Dashboard 回归从卡片页触发保存，在原子落盘后注入协调记录写入失败，验证页面读回的显示值、状态提示和实际生效值一致。浏览器回归覆盖已有一个字段使用默认值时，整组恢复失败保留草稿，成功后清空两项草稿。

### 已执行验证

```bash
bun run test test/dashboard-reaction-emoji-config.test.ts \
  test/dashboard-reaction-emoji-interleaving.test.ts test/dashboard-bot-payload.test.ts \
  test/card-prefs-switches.test.ts test/dashboard-command-palette-index.test.ts \
  test/dashboard-native-cot.test.ts test/dashboard-bot-defaults-controls.test.ts \
  test/turn-reactions.test.ts test/dashboard-provider-registry.test.ts \
  test/dashboard-browser-import-boundary.test.ts test/test-hygiene.test.ts
# 11 个文件，244 条通过。

bun run test:e2e test/dashboard-reaction-emoji.e2e.ts test/dashboard-card-examples.e2e.ts
# 2 个文件，10 条通过；最终输入空白归一化补充验证：5 条通过。

reaction_test_list=$(mktemp)
printf '%s\n' test/dashboard-reaction-emoji-config.test.ts \
  test/dashboard-reaction-emoji-interleaving.test.ts test/card-prefs-switches.test.ts \
  test/dashboard-bot-payload.test.ts > "$reaction_test_list"
bun run test:bun --files-from "$reaction_test_list" --timeout=30000
rm -f "$reaction_test_list"
```

时序测试控制 `Date.now`，保留真实文件锁重试 timer，兼容 Bun 与 Node。截图由真实 Chromium 渲染，包含[中文设置](../assets/dashboard-reaction-emoji/settings-zh.png)、[英文设置](../assets/dashboard-reaction-emoji/settings-en.png)及[窄屏布局](../assets/dashboard-reaction-emoji/settings-mobile.png)。

保存读回与草稿修复通过 17 个定向单测文件共 429 条、表情设置和卡片示例浏览器测试 11 条，以及 4 个 Bun 定向测试文件。关闭失败读回或去掉草稿重置后，对应测试均能复现问题。

恢复独立状态卡开关的原有显隐逻辑后，存量断言原样通过，17 个定向单测文件共 429 条通过，浏览器测试共 12 条通过。浏览器实际切换状态卡、保存编码并再次展开。去掉显隐条件后，浏览器测试会在状态卡开启时检测到错误展开。完整构建与 daemon 重启通过。

`bun run switch:here && bun run daemon:restart` 已通过：完整构建、类型检查、Dashboard 打包和产物审计均成功。当前 checkout 已部署，本机 supervisor、Dashboard、topic-index 和 Bot daemon 均在线，飞书 WebSocket 已连接。飞书真人消息的具体表情显示仍待手动验证。

补齐过期读回、隐藏配置的命令面板跳转及旧 daemon 兼容后，17 个定向单测文件共 432 条、2 个浏览器测试文件共 13 条、4 个 Bun 定向测试文件全部通过。`bun run build` 和 `bun run daemon:restart` 已通过，`bun run daemon:status` 确认 Dashboard、Bot daemon 在线，飞书 WebSocket 已重新连接。

晚到的成功响应回归覆盖新快照取值变化、恢复为原值，以及响应携带其他卡片偏好三种场景。三个用例修复前均失败，修复后随 21 个定向单测文件共 556 条通过。13 条浏览器测试、4 个 Bun 定向测试文件、`bun run build` 和 `bun run daemon:restart` 均通过，Dashboard 和 Bot daemon 已上线，飞书 WebSocket 已重连。

完整配置页回归覆盖保存中刷新、刷新请求已发出时的两种响应顺序，以及另一处稍后保存新值。去掉写入跟踪后四条用例均失败。31 个定向单测文件共 679 条、13 条浏览器测试、4 个 Bun 定向测试文件和完整构建均通过。本机 daemon 已重启，Dashboard 和飞书 WebSocket 已恢复。

双 Bot 回归覆盖一个 Bot 的请求挂起时手动和自动刷新、另一个 Bot 独立保存、响应前后切回原 Bot、防止重复提交，以及落盘后响应失败的补读。保留两种响应顺序和过期读回的用例。32 个定向单测文件共 696 条、13 条浏览器测试、4 个 Bun 定向测试文件及完整构建均通过。
