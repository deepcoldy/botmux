# 替身意图判定插件

Botmux 可以在真人 `@` 替身对象时，请一个已启用的本机插件判断这条消息是否需要处理。权限、话题路由、会话和回复由 Botmux 管理。插件可以使用规则、轻量模型或本机服务。

## Bot 配置

先安装并启动分类插件，再按 Bot 选择它。以下是 `bots.json` 中一个 Bot 的配置片段。

```json
{
  "plugins": ["substitute-example"],
  "substituteMode": {
    "enabled": true,
    "targets": [{ "openId": "ou_example" }]
  },
  "substituteIntentPlugin": "substitute-example",
  "substituteTopicSessions": true
}
```

- `substituteIntentPlugin` 选择一个已启用、声明了分类回调的插件。缺省沿用现有替身路由。
- `substituteTopicSessions` 让普通群中由真人触发的替身问题使用独立话题会话。新问题以触发消息为锚点，已有话题继续使用原会话。缺省沿用原来的群会话策略。该设置可以独立启用。
- 群里引用消息并 `@` 替身对象时，如果目标会话尚未建立，Botmux 会将发送者本次写的纯文本交给分类插件。明确无需处理时跳过，不确定或插件不可用时继续原路由。
- 已有会话继续接收引用和追问，单独发送的无引用致谢可以参与判定。附图消息有文字配文，且仅包含文字、提及和图片节点时，新会话会将标题与配文交给分类插件。插件不会收到被引用的原文、图片数据或图片标识。只有图片或表情、含文件等其他节点、直接 `@` 本 Bot 或命令时沿用原路由。

## 插件协议

在安装包的 `dist/substitute-intent/index.json` 声明回调。分类插件需要提供 Botmux 托管的本机服务。服务通过 `BOTMUX_PLUGIN_SUBSTITUTE_INTENT_ENDPOINT` 获取回调路径，通过 `BOTMUX_PLUGIN_SUBSTITUTE_INTENT_TOKEN` 获取并验证宿主签发的 Bearer token。

```json
{ "schemaVersion": 1, "endpoint": "/classify" }
```

宿主通过 `POST` 发送当前消息的文本，前导 `@` 会先移除，长度上限为 1500 个字符。请求和响应格式如下。

```json
{ "schemaVersion": 1, "text": "Could you check the error rate?" }
```

```json
{ "action": "handle" }
```

`ignore` 跳过会话启动。`handle` 和 `uncertain` 继续原路由。插件未启动、超时或输出不符合协议时继续原路由。单个 daemon 最多同时发起四次判定，每次最多等待 2.5 秒。超过并发上限的消息沿用原路由。

启用此功能相当于允许所选插件读取它接到的消息文本。请按数据范围选择可信插件，并在插件自己的运行环境配置凭证。如果插件调用外部模型，请按该群适用的数据规则配置服务。

## 查看记录

在管理页选择 **Bot 配置 → 会话 → 替身路由记录**，可以查看已启用判定的 Bot 的路由结果、会话和最终回复的送达状态。记录只保存判定与关联标识，详情通过 Bot 的现有飞书权限读取。页面需要主机管理身份。

审计写入遇到临时数据库锁时会有限重试。持续锁定或等待重试时 daemon 退出，可能缺少一条判定或送达记录。
