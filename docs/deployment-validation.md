# 部署前业务验证

Botmux 提供宿主门禁，业务仓库维护测试。机器级 `~/.botmux/config.json` 可注册多个外部测试入口，Botmux 通过 argv 和 stdin 调用，不在进程内加载业务代码。

```json
{
  "deploymentValidation": {
    "providers": [{
      "id": "business",
      "suiteFile": "/path/business/e2e/botmux-predeploy.e2e.mjs",
      "runner": ["/absolute/path/to/node"],
      "cwd": "/path/business",
      "required": true,
      "timeoutMs": 900000,
      "inputFiles": ["/private/path/fixtures.json"],
      "parameters": {"fixtureFile": "/private/path/fixtures.json"}
    }]
  }
}
```

`inputFiles` 声明测试依赖的私有配置、辅助脚本等文件。测试群、业务 URL、账号及凭据留在机器上，不能进入公共仓库。测试程序属于机器管理员配置的可信代码，拥有启动它的宿主权限。

持续在线的机器人可能在验收期间按 `defaultOncall` 正常绑定新群。需要允许这种变化时，provider 使用 `botConfigInputs` 声明 Bot 配置文件，例如 `[{"path":"/private/bots.json","primaryAppId":"cli_primary","testAppId":"cli_test"}]`，并从 `inputFiles` 移除该文件。两种声明不能重叠。

这项校验只允许主 Bot 新增匹配原默认工作目录的群绑定，并同时新增对应的 `defaultOncallAutoboundChats` 记录；已有绑定、默认配置、身份、权限、测试 Bot 和其他 Bot 配置保持一致。文件格式化和原子写入不会误报，路径解析发生变化则拒绝。主 Bot 与测试 Bot 的完整初始配置仍绑定认领结果；变化后的下一次验收不能复用旧认领。

`botmux deployment identity --json` 返回当前构建身份。`botmux deployment verify --json` 独立验证当前候选版本。`bun run use:here` 在写全局 wrapper 前验证；显式 `start`、`restart` 在修改 fleet 前验证，并在实际修改的锁内再次检查配置和文件快照。`build`、普通自启动和 watchdog 崩溃恢复不运行长测试。未注册 provider 时保持原有行为。直接启动内部 daemon、包管理器安装和外部部署工具需要自行接入门禁。

默认每次操作都完整执行测试。机器配置、候选程序、编译模块清单、测试入口或声明的输入发生变化时，本次许可失效。必选测试缺失、超时、退出非零、空报告、身份不匹配、failed 或 blocked 都阻止操作。可选 provider 的失败仍记录在报告里。取消及超时会终止测试进程组；测试程序需要负责自己创建的独立进程和资源。

## 紧接认领的重启复用

当全部 provider 的 `claim` 检查也能覆盖紧接着的 `start` / `restart` 时，可在 `deploymentValidation` 下显式设置 `"reuseClaimForMs": 120000`。默认关闭，最长 300000 毫秒。完整成功的认领结果只供一次激活使用；显式 `deployment verify`、再次认领、失败、过期或输入漂移都会重新验收，不会续期。

部署进程也可通过 `BOTMUX_DEPLOYMENT_REUSE_CLAIM_MS=120000` 临时指定窗口（0 关闭，覆盖配置），在旧 daemon 尚不认识新配置字段时先部署新版本。认领和重启需继承相同值；环境变化同样使结果失效。

交接绑定全局配置文件的生成版本、候选 argv 和构建、所有 dist 文件的清单与内容、测试入口、runner、工作目录解析、声明的 `inputFiles` 及运行环境。Bun/npm 的生命周期标签和当前会话身份不传给 provider。重启仍重新计算全部指纹，并在实际激活的锁内检查；复用结果如果等待到过期，或被后续验收失效，也会拒绝激活。不能仅凭相同 build ID 复用。

交接文件与配置文件相邻，权限为 0600，只存输入摘要、报告和完成时间；文件锁及生成版本防止并发重复消费或旧认领覆盖新验收。报告中的 `reusedFromRunId` 指向原始认领；`durationMs` 记录本次验证和各 provider 耗时。

只有接受这个短期有效窗口、且不会根据 `phase` 执行不同必需检查的 provider 才能开启。外部平台状态不属于本机文件指纹；需要每次重新查询平台授权或配置的场景应保持关闭，或者在业务入口增加独立的新鲜检查。

## 测试入口协议

stdin 是一个 JSON 对象：

```json
{"schemaVersion":1,"runId":"unique-run","phase":"restart","candidate":{"command":["/path/bun","/candidate/dist/cli.js"],"buildId":"64 lowercase hex characters","root":"/candidate"},"parameters":{}}
```

stdout 只输出一个 JSON 报告，日志输出到 stderr 或本机私有文件：

```json
{"schemaVersion":1,"runId":"unique-run","candidateBuildId":"same build ID","status":"passed","cases":[{"id":"duty-preview","status":"passed"}]}
```

`phase` 为 `claim`、`start`、`restart` 或 `verify`。case ID 必须唯一。只有退出码 0、run/build 身份一致、非空且全部 passed 的报告能放行必选 provider。编译版候选 `command` 只有真实二进制路径，没有 `root` 或虚拟 `/$bunfs` 地址；依赖 dist 的组件探针需要配套的同构建产物，否则应返回 blocked。

## 候选版本与运行环境

在独立 checkout 中构建；源码态 `use:here`、`start` 和 `restart` 会先将完整运行产物及依赖物化到 `~/.botmux/releases/`，再对实际运行的副本验收并激活。相同源文件清单复用同一副本，清单或依赖变化产生新目录。复制失败或构建漂移发生在修改 wrapper 与 fleet 之前。单文件二进制保持现有部署方式。

不要在发布目录中重新编译或安装依赖，也不要在仍有进程、hook 或延迟子进程引用时清理旧副本。开发 checkout 可以正常归档，发布副本不会随之删除。

测试机器人保留自己的 appSecret，owner 使用目标应用验证过的完整邮箱/手机号/union_id。跨应用不能复制 `ou_`。模型、CLI、后端、沙箱、插件、环境和授权策略需比较；测试群路由和监听器映射需显式声明。daemon discovery 的 `runtimeBuildId` 可验证正在执行的进程来自候选产物。仅对比配置文件或看到模型回复“成功”，无法证明实际执行完成。

定向验证覆盖 provider 协议、失败关闭、文件和全局配置漂移、进程清理及源码/二进制 wrapper。业务仓库分别报告固定回归、真实组件集成和带认证的 live 验收，缺少真实输入时返回 blocked。
