# 旧版本人身份代答与只读工具兼容

这两个能力都默认关闭；未修改配置时，Bot 的触发、工具和回复身份保持原行为。

> 新配置请优先使用 Dashboard「全局设置 → AI 分身」的机器级唯一 Bot 入口，它提供跨 Bot 互斥、触发/值守/静默与自定义提示词。详见[个人替身配置](./personal-substitute.md)。下列 per-bot `replyAsOwner` 继续用于兼容尚未迁移的旧配置。若只需团队公共 Bot 或平台不支持 `send_as_user`，请使用单 Bot「Bot 配置 → 群内代答（以 Bot 身份）」，它不需要本人身份发送权限。

需要严格禁止写入时，请在目标 Bot 的「Bot 配置 → 权限与安全 → 访客工具权限」选择「只读工具」。访客工具权限还有「关闭（不限制）」与「按需审批」两档，见[访客工具权限](./guest-tool-policy.md)。旧全局 `readOnlyTools` / `tieredAccessEnabled` 仅在 Bot 的 `guestToolPolicy` 缺失时兼容生效；旧 `tieredAccessEnabled: true` 会 fail-closed 归一化为只读，旧键在下次保存全局配置时移除。显式 Bot 策略优先于旧字段。下文的硬只读边界仅适用于只读模式。

## 配置

以下为兼容旧配置的 per-bot 写法。Dashboard「Bot 配置 → 群内代答（以 Bot 身份）」对遗留 `replyAsOwner: true` 只显示只读迁移提示，不再提供本人代答开关、旧桥接探测、代答签名或旧 `readOnlyTools` 编辑控件。点击迁移链接可前往全局唯一入口清理；正常保存群内代答配置会保留这些遗留字段，不会暗中完成迁移。HTTP 保存入口不采纳旧浏览器携带的陈旧旧字段，存储层在文件锁内保留最新磁盘值，避免迁移完成后被旧页面写回。也可在 `bots.json` 中写：

```json
{
  "substituteMode": {
    "enabled": true,
    "targets": [{ "openId": "ou_owner" }],
    "replyAsOwner": true,
    "ownerSendSignature": "— 由本人授权代答",
    "readOnlyTools": true,
    "replyMode": "thread"
  }
}
```

- `replyAsOwner`：最终答复经当前 Bot 已启用、已就绪且已登录的任一 `im-user-bridge` 插件，以桥接中认证的 owner 身份发送。Botmux 按能力发现插件，不绑定固定插件 ID。`replyMode: thread | quote` 与 `disclosure` 语义保持不变。
- `ownerSendSignature`：可选，最多 500 字。留空沿用 `steward.ownerSendSignature`；填写后作为代答专用签名。正文已有相同末尾签名时不重复追加。
- `readOnlyTools`：单一档硬只读，没有“宽松只读”或提示词-only 降级。新配置请使用目标 Bot 的「权限与安全 → 访客工具权限」，群内代答区块只提供跳转入口。

桥接不可用、未登录或发送失败时，不会把 Bot 回复伪装成 owner。系统记录错误并经过既有重试与未投递保留流程，最后在目标会话发出明确的 Bot 辅助提示。MiniMax / AtomCode / Qoder 的超长回复复用 `reply.md` 脱敏内容，作为 owner 桥接附件发送，不再丢弃文件兜底。

`replyAsOwner` 与回复方式按回合冻结：配置变化只影响新触发；若已冻结的 owner 回合在投递前被关闭，会明确失败而不是换成 Bot 身份。owner 专用会话若因重试/排队/裁剪而失去该回合的策略证据，同样 fail-closed。已有非 owner 会话不能被追溯升级，请新开替身话题/会话。

## 只读工具边界

新替身只读会话固定使用 transcript 最终答复，因为 Bash 被禁后不能再要求模型执行 `botmux send`。

允许（仅 Claude Code；各项仍受会话冻结的六类开关控制）：

- 宿主 `bytedcliBroker.hostReadOnlyMcpTools` 中明确审核的只读 MCP 工具；名单之外不暴露；
- 当前群/话题锁定的 `botmux_history` / `botmux_quoted` / `botmux_chat_info`；
- 白名单宿主只读工具 `botmux_lark_read` / `botmux_gh_read` / `botmux_git_read`，以及管理员显式配置的 `botmux_extension_read`；
- `WebSearch` / `WebFetch`；
- 经宿主机凭据路径与 symlink 检查后的 `Read` / `Grep` / `Glob`。

禁止：文件写工具、`Bash` / shell、写执行和未批准的 MCP。普通 Codex CLI 的执行面无法整体禁用，因此仍拒绝只读替身，请改用「按需审批」。

**Codex App** 使用原生 `isolatedDynamicTools` 临时线程（已验证 Codex 0.180.0）。开启 AI 分身时须保留只读选项。该模式只根据提供的对话和附件作答，不加载内置工具、MCP、浏览器或项目指令，上面的只读工具清单仅适用于 Claude Code。每个普通群新问题独立开话题，重启后新建临时线程，不恢复历史。若 app-server 未明确确认隔离、临时线程和只读无网络沙箱，启动会失败，不会回退到普通会话。

Claude Code 用 `--disallowed-tools` 与仅含 Botmux gateway 的 strict MCP 配置执行；只读会话通过进程级 `--settings` 仅注入审核过的 Botmux hooks，并以 `--setting-sources` 空集排除用户/项目/本地 hooks。供应商 env 由 worker 合并到子进程环境，不写入 argv 或额外配置文件。RPC viewer、远端后端、wrapper/profile、scratch 等无法证明硬约束的组合会拒绝开启或拒绝回合，不会退回全权限。

**已有非受限会话不能被追溯标记成只读。** 它的 CLI argv 和 MCP 快照已经生成；这种组合会收到明确拒绝。请新开替身话题/会话。普通群若希望每个替身问题都有独立受限会话，可同时使用既有 `substituteTopicSessions`。

## 外群自动防外泄

只读回合通过 `im.chat.get` 的 `external` 判断目标会话，结果使用带 TTL 的有界内存缓存：

- `external === false`：使用上述完整只读档；
- 外部群、外部联系人、查询失败或字段未知：按外部处理，裁剪 Lark 桥接及 `open_lark_*` 跨会话读取工具，同时关闭宿主 `larkRead` / `ghRead` / `extensionsRead`，包括私聊、内部文档、通讯录和宿主 GitHub 查询。当前入站消息仍在上下文中，当前群历史、联网只读与经凭据检查的文件/Git 只读保留。

刷新失败不会复用过期的 internal 证明。若一个会话曾按 internal 快照启动，后续变成 external/unknown，该回合会被拒绝，不能继续使用已含内部读取权限的旧快照。按 external/unknown 启动的会话可以在后续保持较小权限集运行。

同一 internal 会话中的普通回合也执行该检查；worker 在长时间排队后的实际 dequeue/write 边界再次复核。冷启动、refork 或恢复时，在生成 MCP manifest 前重新取证：若已为 external/unknown，先把本次启动策略降级为裁剪快照，再启动 gateway，绝不复用磁盘上的旧 internal 证明。
