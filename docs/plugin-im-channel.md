# IM 通道插件：最小 Core 契约

本页描述通用宿主能力。它用于把 IM transport、平台 ACL、外部会话映射和投递状态放到受信插件中；Agent Session、Worker 和 Turn 仍由 dedicated core-only 进程负责。现有内置飞书、企微行为不因这些新增字段改变；DingTalk 已由 `@botmux-ai/plugin-dingtalk` 通过本扩展点提供，存量迁移见 [钉钉通道迁移](dingtalk-migration.md)。

## 1. 包结构与 manifest

沿用现有固定目录约定：

```text
dist/
  service/index.js          # Service definition
  service/runner.js         # 实际常驻控制器
  cli/index.js
  cli/commands.json
  dashboard/index.js        # 完整 React 页面（可选）
  dashboard/summary.json    # 只读总览摘要（可选）
```

一个需要受管 native Core 的私有 IM 通道声明：

```json
{
  "schemaVersion": 1,
  "id": "dingtalk",
  "service": {
    "mode": "auto",
    "hostAdminOnly": true,
    "maxBodyBytes": 65536,
    "nativeGateway": 1
  },
  "dashboard": { "summary": 1 }
}
```

- `hostAdminOnly`：Service proxy 只接受 legacy Dashboard 宿主管理员；平台协管者和 Workbench 身份不能调用。缺省保持原有 `canManageHost` 语义。
- `maxBodyBytes`：收窄该插件的上传上限，同时作用于 Content-Length 预检和 chunked 流式上传。不能超过宿主上限，也不能把宿主配置的小上限重新放大。
- `nativeGateway: 1`：选择版本 1 的 Core 启动描述。未声明插件不会收到这项能力。
- `dashboard.summary: 1`：显式选择宿主摘要契约，并要求第 5 节的固定声明文件。未声明插件的 `dashboard/summary.json` 仍只是既有页面静态资产，不参与扫描或校验。
- `auto` 的现有含义不变：已安装的 auto Service 可随宿主启动；`plugin disable` 不是连接停止开关。停止通道使用插件自己的 stop 命令或 Service stop。

## 2. 多连接进程模型

每个 pluginId 仍只有一个宿主 Service。插件控制器在该 Service 的 runner 内管理多条连接，每条连接使用独立 gateway 子进程和独立 dedicated Core：

```text
Core plugin supervisor
  └─ channel controller Service
      ├─ gateway A ── dedicated Core A
      └─ gateway B ── dedicated Core B
```

这样保留每连接的配置锁、状态文件、端口、故障隔离和崩溃回收。不要把所有平台连接放进同一 gateway 进程，也不要为了多实例新增第二套 Fleet 注册协议。

Service definition 的 factory 会在宿主 CLI/Dashboard 进程中求值，因此它只能返回进程规格；读取凭据、启动 gateway、连接平台等副作用只能出现在 runner 中。

## 3. Core 直接启动描述

声明 `nativeGateway: 1` 后：

- Service/CLI 的 `api.nativeGateway` 提供 `protocolVersion` 和 `coreLaunch`。
- Service runner 另收到 `BOTMUX_NATIVE_GATEWAY_CORE_LAUNCH`，其 JSON 内容与 `coreLaunch` 相同。
- `coreLaunch` 为 `{ "schemaVersion": 1, "command": "/absolute/path", "args": ["..."] }`。

描述由当前宿主生成：Node 编译态指向当前 checkout 的 `dist/index-core-only.js`，Bun 单文件二进制 re-exec 当前可执行文件，源码态使用当前源码入口。插件不要从自己的 `__dirname` 推导 Core 路径，也不要经公共 `serve` 命令额外引入一层 launcher PID；dedicated Core 的 PID 必须与 source identity 的证明一致。源码 Bun 启动附带 `--no-env-file --config=<空配置>`，standalone 直接加载 core-only 快路径；编译二进制在构建时仅设置 `autoloadBunfig: false`，防止项目 preload 在 Core 环境清洗前读取凭据。dotenv 自动加载仍为插件 supervisor 保留；managed Core 由每次启动的 `--no-env-file --config=<空配置>` 单独隔离，且显式环境变量优先于 `.env`。

该描述不含 Dashboard token、插件 loopback token 或 native Core credential。原生 Core credential 规范位于 `NATIVE_GATEWAY_CORE_CREDENTIAL_ENV`，由网关每次启动独立生成，Core 入口读入内存后立即从环境删除。三种凭据不得混用。

## 4. native-gateway SDK

公开包：`@botmux-ai/native-gateway-sdk`，提供 root、`protocol`、`client`、`managed-core` 子路径。协议继续复用 `src/core/native-gateway-contract.ts` 的 trigger/result/interrupt 和可选 asks/progress/sends 等现有路由。

- `sourceIdentity` 增加 `protocolVersion` 与 `capabilities`。capabilities 描述 Core 能提供的协议面，不授予插件权限，也不表示每个通道都启用了相应交互。
- Client 只接受 `http://127.0.0.1:<port>`，要求专用 credential；`prove()` 同时认证 Core 身份和实际 keep-alive 连接，后续业务请求携带 expected-core-boot 且只能复用该已认证连接。
- 真实 Core 对源身份和业务响应都使用同一专用 credential，对请求的一次性 challenge、实际监听端口和精确响应字节生成持有证明。连接关闭、proof 失败或响应不合形都会清除 boot；重连后必须在发送业务 body 前重新 `prove()`，SDK 不自动重放。
- `sourceIdentity` 响应由真实 Core 使用同一专用 credential 签名；伪造 Core 仅自报 PID、botId 或 boot 不足以通过证明。
- 新会话与续聊沿用现有 `TriggerRequest`、双幂等键和 `target.sessionId`。外部 route → sessionId 的映射、冻结请求和投递不确定态归插件持久化。
- 不允许回退到 Dashboard secret，不把 loopback 连通性当作身份，也不经环境代理发送本机 IPC。
- 当前独立类型门面不导出 `NativeGatewayAskSnapshot`、`NativeGatewayAsksResponse`、`NativeGatewayProgressResponse`、`NativeGatewayReminderStateResponse` 四个依赖完整 daemon 会话模型的 response shell；对应路由仍可用。企微二期若需要这些类型，先把可移植叶子模型抽入 SDK，不能反向引入 daemon。

## 5. Dashboard 只读摘要

`dashboard/summary.json` 的内容为：

```json
{ "schemaVersion": 1 }
```

只有 manifest 显式声明 `"dashboard": { "summary": 1 }` 时，宿主才读取 `dashboard/summary.json`。声明后该文件、Dashboard 和带固定 loopback port 的 Service 都是必需的；未声明时同名文件保持为普通静态资产。插件在 Service 内实现固定 endpoint：

```text
GET /botmux/dashboard-summary
```

该路径位于保留的 `/botmux/*` 命名空间，浏览器经 `/api/plugins/:id/service/*` 不能访问。宿主通过已核验的进程、端口、配置代次和插件 loopback token 读取它，再把脱敏后的 DTO 聚合到：

```text
GET /api/plugins/dashboard-summaries
```

此聚合路由只接受 legacy host-admin 的 GET。单个插件响应的 JSON 为：

```json
{
  "schemaVersion": 1,
  "items": [
    {
      "id": "connection-stable-id",
      "label": "Primary connection",
      "status": "online",
      "detail": "connected",
      "count": 2
    }
  ]
}
```

约束：

- `status` 只能是 `online | offline | degraded | unknown`；`count` 是非负安全整数。
- 每个插件最多 256 个 item，响应最多 64 KiB；item ID 在同一个插件内唯一。
- 宿主提供 pluginId、displayName 和 dashboard route。插件不能下发任意 URL、HTML、Session 或 provider capability。
- 超时、端口/代次不匹配、schema 错误或超限只把该插件标为 `unavailable`，不影响其它插件。
- 摘要轮询和 roster 由 SPA 全局持有，页面切换/卸载不清空；登出、401/403 或失去宿主权限时立即清空摘要和 roster，停止代次内旧响应不能重新写回。
- 摘要不把插件 Session 合入 Lark 会话列表。企微完整会话、终端和 onboarding 聚合属于后续阶段。

## 6. 分阶段边界

Phase 1 只增加通用接口、公开 SDK、回归测试和发布接线，当时没有改变内置钉钉、weixin-bridge 或既有插件字段。Phase 2 在独立插件仓迁移具体平台代码；Phase 3 已移除主仓内置钉钉运行时与专用 Dashboard 管理面，保留只读迁移 shim，并要求旧配置由官方插件原位接管。上述通用契约保持不变。
