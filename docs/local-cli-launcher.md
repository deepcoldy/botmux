# 从 Dashboard 配置本地 CLI 启动器

在机器人配置的 **Agent 配置** 中选择已有 CLI 协议，再填写 **本地启动命令（可选）**，保存即可。命令写入机器人自身的 `wrapperCli` 配置，Botmux 包升级后仍保留，不需要修改内置 CLI 下拉列表。

例如，已经在本机安装并登录 LLMBox 的用户可以选择 Codex，然后填写：

```text
codex-w -c model_provider=llmgw -c model=gateway-model
```

将 `gateway-model` 换成实际可用的模型 ID。机器人页面里的显式模型设置仍按所选 CLI 自身的参数优先级生效。启动器负责自身的登录和鉴权，密钥不应写入启动命令。

另一个 CLI 的兼容启动器也使用相同入口，例如选择 Claude 后填写 `claude-w`。启动器必须接受所选 CLI 的参数、转发其输入输出，并保留退出状态。一个使用不同会话或输出协议的新 CLI 仍需要对应适配器；填写路径不会自动生成协议适配。

## 参数与路径

启动命令按参数执行，Botmux 不运行 shell，也不展开 `$VAR`、`~`、管道或命令替换。可以填写可执行文件的绝对路径或宿主 PATH 中的命令名。路径或单个参数包含空格时，为整个值加引号：

```text
"/opt/My Tools/launcher" --account "work profile"
```

原有内嵌 TOML 引号保持字面值，例如 `-c model_provider="llmgw"`。若一个 TOML 参数本身包含空格，使用单引号包住整个参数：

```text
launcher -c 'some_setting="value with spaces"'
```

## 保存与兼容

- 留空并保存会清除启动器，直接运行所选 CLI。
- 修改模型等其它设置时，未编辑的启动命令不会随请求重写。旧 Dashboard 客户端省略 `wrapperCli` 时同样保留已保存配置。
- 保存会检查宿主上的启动文件。检测期间配置发生变化，旧保存返回冲突；重新读取后再保存即可。
- 配置保存后重新打开页面会显示实际启动命令。启动路径改变时，已有不匹配会话沿用现有关闭与恢复规则，下一次启动使用新命令。
- 新页面只对声明支持此字段的 daemon 展示编辑入口，避免旧 daemon 忽略新字段却显示保存成功。

API/App 连接形态（Mira、Riff、Codex App）和 Antigravity ACP 不接受此本地命令。专用启动模式与自定义启动器互斥；兼容发行版、独立鉴权和读隔离的既有冲突校验也继续适用。选择另一个 CLI 时会使用该选项的默认启动器，切换前请先保存需要保留的修改。

![Dashboard 本地启动器配置](images/local-cli-launcher.png)
