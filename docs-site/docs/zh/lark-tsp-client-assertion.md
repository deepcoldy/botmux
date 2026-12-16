# Lark 机器人使用 TSP / clientAssertion 接入

本文说明 botmux 如何用 ByteDance TSP 方式绑定 Lark / 飞书机器人，替代传统的 `appId + App Secret` 凭据方式。

> 示例里的 PSM 均为占位符，请替换成你自己的服务 PSM，不要直接复制。

## 适用场景

默认接入方式是：

```json
{
  "larkAppId": "cli_xxx",
  "larkAppSecret": "xxx"
}
```

当应用希望关闭 App Secret，或统一使用 TSP 托管凭据时，可以改用 `clientAssertion`：

```json
{
  "larkAppId": "cli_xxx",
  "clientAssertion": {
    "tsp": {
      "psm": "your.service.psm"
    }
  }
}
```

`clientAssertion` 按 bot 独立配置；同一台机器上可以一个 bot 走 TSP，另一个 bot 继续走 App Secret。

## 凭据优先级

- 配置了 `clientAssertion`：优先使用 `clientAssertionProvider`，不使用 `larkAppSecret`。
- 没配置 `clientAssertion`：继续使用原来的 `larkAppSecret`。
- 可以在灰度期同时保留 `larkAppSecret` 和 `clientAssertion`；实际生效的是 `clientAssertion`。
- 要验证关闭 App Secret 后仍可用，可以删除或重置 App Secret 后观察 WS 是否仍为 `connected`。

## Node 运行时配置

如果 botmux 使用 Node/dist 方式运行，可以使用内置 TSP provider：

```json
{
  "larkAppId": "cli_xxx",
  "clientAssertion": {
    "tsp": {
      "psm": "your.service.psm",
      "mode": "in-process",
      "env": "BOE",
      "runtimeEnv": "ByteDance"
    }
  }
}
```

`mode` 不填时等同于 `auto`：Node runtime 默认使用 in-process provider。

## Bun binary 推荐配置

Bun standalone binary 直接加载 TSP/ZTI helper 时，可能触发原生 NAPI / libuv 兼容问题。推荐在 Bun binary 下使用 `external-node` 模式，把 TSP/ZTI helper 隔离到 Node 子进程：

```json
{
  "larkAppId": "cli_xxx",
  "clientAssertion": {
    "tsp": {
      "psm": "your.service.psm",
      "mode": "external-node",
      "env": "BOE",
      "runtimeEnv": "ByteDance",
      "helperCwd": "/path/to/botmux",
      "doas": {
        "env": "boe",
        "type": "zti"
      }
    }
  }
}
```

字段说明：

| 字段 | 说明 |
|------|------|
| `identity` | 身份类型：`workload`（默认，服务 PSM 身份）或 `personal`（个人 ZTI 身份，`psm` 可省，且 `doas` 自动省略 `--psm` 并默认启用 `--no-interaction`） |
| `psm` | 已在 TSP 平台绑定 Lark 应用的服务 PSM；`identity: "personal"` 时可省略（自动从 `SEC_TOKEN_STRING` 的 JWT `sub` 解析），也可显式填用户名 |
| `mode` | `auto` / `in-process` / `external-node`；Bun binary 建议 `external-node` |
| `env` | 传给 TSP SDK 的环境，例如 `CN`、`BOE`、`I18N-TT` |
| `runtimeEnv` | TSP runtime，例如 `ByteDance` |
| `helperCwd` | Node helper 的工作目录，应指向安装了 `@byted/tsp-creds-provider` 的目录 |
| `doas.env` | doas/ZTI 区域，例如 `boe`、`row`、`cn` 等，按实际环境选择 |
| `doas.type` | doas token 类型，通常为 `zti` |
| `doas.noInteraction` | 可选，传给 `doas` 的 `--no-interaction`（`identity: "personal"` 默认 `true`，避免后台进程阻塞等待交互登录） |
| `nodeBin` | 可选，指定 Node 可执行文件；不填时使用 `node` |
| `timeoutMs` | 可选，external helper 超时时间，默认 15 秒 |

### 个人身份（Personal / User-federated）与自定义 OAuth 域名

若应用绑定的是个人 ZTI 身份（无服务 PSM），或需要使用自定义的 OAuth 换票基址，可以在 `clientAssertion` 顶层配置 `oauthBaseUrl` 并将 `tsp.identity` 设为 `"personal"`：

```json
{
  "larkAppId": "cli_xxx",
  "clientAssertion": {
    "oauthBaseUrl": "https://oauth.example.com",
    "tsp": {
      "identity": "personal",
      "mode": "external-node",
      "env": "CN",
      "runtimeEnv": "ByteDance",
      "helperCwd": "/path/to/tsp-deps",
      "doas": {
        "env": "cn",
        "type": "zti"
      }
    }
  }
}
```

`clientAssertion` 内置按 `(appId, aud)` 的断言缓存与到期前主动续期（结合并发请求 single-flight 去重），`Lark.Client`（OAuth 换票）与 `Lark.WSClient`（长连接发现）各自独立缓存并自动续期。

## 运行前提

使用 TSP 前，请确认：

1. TSP 平台已创建身份并绑定 Lark 应用。
2. PSM 与 Lark App ID 对应关系正确。
3. doas/ZTI 能为该 PSM 生成有效 token。
4. `doas.env` 与服务运行环境匹配。
5. `env` / `runtimeEnv` 与 TSP 平台环境匹配。
6. 如果使用 `external-node`，机器上有可用的 Node，并且 `helperCwd` 下能解析到 `@byted/tsp-creds-provider`。
7. botmux 公共包不会内置 `@byted/tsp-creds-provider`；使用 TSP 的内部部署方需要在 botmux 运行目录或 `helperCwd` 目录自行安装该 SDK 及其内部依赖。

可以先验证 doas：

```bash
doas \
  --psm your.service.psm \
  --type zti \
  --env boe \
  --print-env SEC_TOKEN_STRING \
  env | grep SEC_TOKEN_STRING
```

如果这个命令拿不到 token，botmux 也无法通过 TSP 鉴权。

## 安装 TSP SDK

`@byted/tsp-creds-provider` 是内部 TSP SDK，不属于 botmux 公共 npm 依赖。使用 TSP 的部署环境需要自行安装，例如在 botmux 运行目录或 `helperCwd` 指向的目录安装：

```bash
bun add @byted/tsp-creds-provider@1.2.3 --registry <internal-registry>
# 或使用 npm/pnpm/yarn，在内部 registry 下安装同一 SDK
```

不使用 TSP、仍走 App Secret 的 bot 不需要安装这个 SDK。

## 验证方式

修改 `~/.botmux/bots.json` 后重启：

```bash
botmux restart --with-plugin
botmux status
```

状态中对应 bot 的 `LARK WS` 应该为 `connected`。

如果 App Secret 已经重置或关闭，但 WS 仍能重连成功，并且机器人可以正常收发消息，说明当前机器人已经通过 TSP/clientAssertion 工作。

在 `external-node` 模式下，TSP SDK 的成功日志来自 helper 子进程；botmux 默认只把失败摘要写入主日志，不保证能在 botmux 日志中看到 TSP SDK 的成功字符串。

## 常见问题

### `no valid jwt-svid token exist`

doas/ZTI 没有为当前 PSM 产出可用 token。检查 doas 登录态、PSM 权限、`doas.env`、ZTI service registration。

### `workload id in token does not match psm`

ZTI token 里的 workload identity 与配置的 `psm` 不一致。需要使用和 TSP 绑定一致的 PSM。

### `endpoint discovery failed`

WS 端点发现失败，可能是 client assertion 获取失败、TSP 环境不匹配、doas token 不可用或网络问题。先看前面的 client assertion 日志。

### Bun binary 出现 `unsupported uv function: uv_poll_init`

说明 Bun 主进程直接加载了 ZTI helper 的 NAPI 模块。改用 `mode: "external-node"`，让 TSP/ZTI helper 在 Node 子进程里运行。

### external helper 找不到依赖

确认 `helperCwd` 指向 botmux 项目或安装目录，且该目录下存在依赖。例如：

```json
"helperCwd": "/path/to/botmux"
```

## 回滚到 App Secret

删除 `clientAssertion`，保留或恢复 `larkAppSecret`，然后重启：

```json
{
  "larkAppId": "cli_xxx",
  "larkAppSecret": "xxx"
}
```

```bash
botmux restart --with-plugin
```

未配置 `clientAssertion` 的 bot 不会启动 TSP helper，也不会调用 doas。
