# 默认关闭的值班挂起队列

此功能只保存新进件并发送固定模板，不调用替代模型、不改主会话、不自动恢复或派发。
接入点是 daemon 两条普通入口的 durable turn admission；不把闸门前移到共享 dispatcher。
Dispatcher 只在内存旁表记录已有 durable inbox 的收件时间，不改变普通 RoutingContext 的序列化。

## 带外开关

配置文件为 session dataDir 下的 `takeover.json`，缺省不存在、功能关闭。显式格式：

```json
{"version":1,"enabled":false,"apps":["cli_example"]}
```

仅 `enabled: true` 且接收 app 命中时接受新挂起请求。省略 `apps` 代表本机所有接收 app；
空数组代表无 app。每次进件检查 mtime，最长 60 秒强制重读一次内容（覆盖同 mtime 写入）。
不存在、不可读、JSON 损坏、未知字段或类型错误均关闭新 admission，不修改此文件。
这不是故障自动判断：`FaultDomainSignalProvider` 仅定义故障域、连败、成功水位与新鲜度接口，
本波的 unknown provider 恒返回未知，不读取模型凭据或切换模型。

## 持久责任

- 接收 app、逻辑会话（scope + runtime routing anchor）、原始 message id 组成幂等键。
- SQLite 独立存放在 `takeover/<app ID 的 SHA-256>/queue.sqlite`，目录 0700、文件 0600。
  构造与无历史数据的维护不创建库；只有已开启且已授权的入队创建它。
- 每会话最多 50 条 pending，以首次事务提交次序分配单调序号。重复投递不能改原文、目标、次序或 TTL。
  保存原始 message/sender、必要路由与转发种子，不序列化带回调/能力的 RoutingContext。
- 满队列明确回复“未入队”，并保留拒绝键；同一消息的重投不能在队列腾空后偷偷入队。
- 从首次 durable 接收时间起保留 72 小时，到期清除原文和资源引用、保留幂等墓碑及通知责任。
  到期绝不补跑。关闭开关也不把已挂起消息释放到普通入口；新消息继续原来的默认路径。
- 接收回执和到期通知分别使用固定 UUID 的持久 outbox。provider 明确接受才结清；
  UNKNOWN、异常、超时或 ACK 落盘失败保留责任。provider 的 UUID 去重有效期之外，未知结果重试
  仍有重复通知风险；不宣称网络 exactly-once。调用超时后，旧调用未实际完成前不并发重试同一责任。
- daemon 每 5 秒维护通知与附件；重启或关闭开关后继续旧责任，没有出队/执行接口。
  此处是单机、单接收 daemon 的通知所有权；不提供跨主机共享挂起队列或分布式通知租约。

附件使用独立 queue-owned 私有目录，路径不包含 provider key 或原始文件名，不受普通 Session
附件清理影响。资源引用与原消息一起入库，异步下载不挡回执；失败后重试，不谎报附件已齐。
到期扫描先撤销发布权，并移除已完成和写到一半的具名文件，不等下载承诺结算。下载端晚返回不发布字节。
底层流仍持有的已取消文件描述符由传输端关闭；这里不承诺安全擦盘或停机期间执行到期扫描。
损坏的附件到期元数据会报告分类错误并保留未知数据，不阻止其他到期条目清理。

## 固定模板与隔离

只有无附件/转发负载的 text 消息在剥离显式前导 @ 后与 `/status` 完全相等，才查询值班状态。
尾部空格、换行、参数、其他大小写及 `/queue` 都是待挂起请求，不进入原命令执行路径。
使用当前接收 app 和会话的现有 talk 授权；状态只含模式、该会话队列深度、最老等待时长、
已授权后台状态。无可核对的新鲜后台投影时显示未知，不扫描终端、日志或猜测执行进度。
模板不包含请求正文、路径、账号、凭据、终端链接或控制按钮。

回执通过现有 runtime-purpose 卡片投影排除在 group context 之外，并抑制普通 outbound hook；
不写 Session transcript，不改 cliId/model/token budget，不调用普通 prompt 准备或 worker dispatch。
已提交普通 turn 和已授权 synthetic continuation 不重新解释为新进件。
恢复执行和逐条受理属于后续协议；本功能没有恢复执行按钮或隐式队列 drain。

## 损坏库的显式恢复

`queue.sqlite` 是「某条消息是否已挂起」的唯一权威。正常崩溃不会损坏它（`synchronous=FULL` + `journal_mode=DELETE` + 事务提交）；只有外部写坏、错误属主/权限、磁盘故障或库路径被换成目录/符号链接才会让它不可读。此时 `has()` 无法区分「新消息」与「已挂起消息」，**不能**把读取异常当成「无记录」放行到普通入口——否则关闭开关后重投会把已挂起旧请求释放甚至重复执行。因此 ingress 对不可读库保持 fail-closed：抛错、发可见失败提示、durable claim 重试，普通提交次数为零。

移走损坏库会让墓碑失效（等价于放弃「这些消息仍挂起」的权威），所以恢复是**显式人工动作**，且只做「隔离并重新挂起」，不提供「隔离后安全回到普通路径」的自助步骤。关键前提：隔离后必须以 `enabled:true` 重启，让仍在 durable 重试窗口内的旧 claim 重新入新库；若以 `enabled:false` 重启，无库时 `open(false)` 不会建库，旧重投 `has()=false` 会直接进入普通 Inner（已用真实 SQLite + 两条入口复现 ordinary=1）。

安全隔离步骤（`set -euo pipefail`，唯一目录、fail-fast、覆盖 dangling symlink）。先停掉该 app 的 daemon（避免它持有旧 inode 继续写），再执行：

```sh
set -euo pipefail
d=<session dataDir>/takeover/<sha256(appId)>
q=$(mktemp -d "$d/quarantine.XXXXXXXX")   # 0700 唯一目录，不依赖秒级时间戳
for f in queue.sqlite queue.sqlite-journal queue.sqlite-wal queue.sqlite-shm; do
  p="$d/$f"
  if [ -e "$p" ] || [ -L "$p" ]; then     # -e 漏掉 dangling symlink，需并查 -L
    mv -- "$p" "$q/$f"                     # -- 防文件名以 - 开头
  fi
done
echo "quarantined to $q"                    # 保留目录供人工核对，不要删除
```

随后：

1. 确认 `<dataDir>/takeover.json` 对**当前接收 app** 真正生效：`enabled` 必须为 `true`，且 `apps` 省略（表示所有 app）或包含当前 appId（明文 app id，不是 `takeover/<sha256(appId)>/` 目录里的哈希）。仅写裸 `"enabled":true` 但 `apps:["cli_other"]` 时，该 app 仍按关闭处理，隔离后重投会进入普通入口。确认后再启动 daemon。
2. 保持开启，直到所有「隔离前已存在」的 durable claim 都已重新入队（在新 `queue.sqlite` 中可见对应行、daemon 主消费者对这些事件不再 retry）或被明确终结（重试耗尽会走失败通知并 complete claim）。durable coordination 可能由外部 provider 支撑，没有本仓内统一的一行结清查询；这一步必须人工核对，不能只凭「重启成功」。
3. 在上述结清得到确认前，**不得把开关切回 false**。即使结清，飞书 provider/历史回放若以新 event 重投旧消息，仍可能在无墓碑时进入普通路径。

因此，在「独立于 queue.sqlite 的可信幂等记录 / 可核对的 claim 结清协议」落地前，**损坏库后的「回到普通处理」是试点启用前的恢复阻断项**：本波只保证 fail-closed 不释放旧件，以及上面的「隔离 + 保持开启重新挂起」止血；不要把 quarantine 当作关闭开关恢复普通流量的手段。独立幂等账本是试点启用前的加固 follow-up，不在本波。

## 时间与验证边界

E1 的 5 秒从 durable inbox 的接收时间到外部发送适配器调用发起；不是飞书可见时间承诺。
记录 `receivedAtMs`、`sendStartedAtMs`、`sendCompletedAtMs`、两段相对收件的延迟与分类结果。
日志只含随机责任 UUID 和计时，不含正文、路由身份或原始异常。
首次写入回执先持久化再尝试发送；消息入口不等待飞书完成，以免占住同一会话的串行入口。
每个接收 app 有独立的首次发送在途上限（1024，含超时未结算）；历史回执、到期通知和 `/status`
共享另一个有界发送额度（默认 64），不能占住首次回执额度。首次额度耗尽时记录 `deferred/overloaded`，
回执仍由持久 outbox 维护，不把未发起记成发起。限流、过载、超时属于降级，不声称 5 秒内完成或抵达。
健康发送路径验证发起延迟 ≤5 秒，即使前一条同会话回执仍未完成。
真实飞书端到端分布仍需单独授权的试点测量，离线 fake transport 结果不能代替它。

专项测试为 `test/takeover-*.test.ts`：真实 SQLite/文件、进程退出与重开、并发容量、重复与 FIFO、
热开关、精确状态匹配、模板投影、两条实际 daemon 函数的组合执行和冻结旧入口 off 对照。
单测隔离外部发送/下载及授权端口，不启动生产 daemon；保留原始主会话字段并验证普通 first-await 顺序。
需要执行仓库 build、unit 和 Bun 全套门禁，并分别报告基线失败、候选失败及未执行覆盖。
任何测试或 PR 均不授权启用、重启、合并或部署。
