# Feishu Knowledge Packs（可选插件示例，默认关闭）

把一组允许列表内的飞书/Lark Wiki 文档同步为**只读、脱敏、可选多模态图片理解**的不可变知识包（Knowledge Packs），并按需挂载给不同的 Botmux Bot / Agent Profile 消费。

**默认关闭。** 常规 Botmux 安装与启动不会执行本示例；构建或安装插件不会自动启用或修改现有 Bot 配置，需显式为目标 Bot 启用并挂载。公共入口使用 Node.js 22+，零第三方 npm 依赖。

## 与 `doc-watches` 的区别

| 能力 | Botmux 原生 `doc-watches` | 本示例 `feishu-kb` |
| --- | --- | --- |
| 定位 | 飞书文档评论事件触发器（`DOC_COMMENT_EVENT`） | 飞书文档集合 → 只读知识库快照 → 按 Agent Profile 挂载 |
| 消费方式 | 评论触发一次对话 | Agent 在任意群/话题/headless 排查中按需读 `INDEX.md` 与正文 |
| 多模态 | — | 可选增量下载文档内嵌图片并通过任意 OpenAI-compatible 视觉接口沉淀说明 |

## 安全边界

- **显式白名单**：仅同步配置中声明的 Wiki 节点（支持受控 `expand_children`，最大深度 ≤3），绝不遍历个人云盘或整库。
- **仅允许 `docx`**：自动跳过 `bitable`、`sheet`、`file` 等高敏感结构化表格与附件。
- **写入前脱敏**：同步落盘前自动替换 Bearer Token、API Key、带签名 query 参数、邮箱和手机号。
- **无软链挂载视图**：`mount` 面向 Botmux 只读沙箱（如 `sandbox: "oncall"`）以 `0444` 实文件物化裁剪后的子集目录与专属 `INDEX.md`，不暴露多余知识包。重复挂载只替换本插件生成的视图，拒绝覆盖其它非空目录；显式空 `--packs` 或未知知识包 ID 会直接报错。

## 快速开始

### 1. 初始化与声明知识包（零插件安装也可直接运行）

```bash
node examples/feishu-kb/cli.mjs init \
  --config ~/.botmux/feishu-kb.json \
  --space-id 7000000000000000000 \
  --wiki-base-url https://feishu.cn/wiki \
  --pack product_manual \
  --label "Product Manual" \
  --token YOUR_WIKI_TOKEN

node examples/feishu-kb/cli.mjs add \
  --config ~/.botmux/feishu-kb.json \
  --pack incidents \
  --label "Incident Postmortems" \
  --authority-note "Historical incident patterns only; verify current state against live telemetry." \
  --token YOUR_FOLDER_TOKEN \
  --expand-children
```

如需开启可选的文档截图多模态理解，在 `feishu-kb.json` 中配置任意 OpenAI-compatible 视觉模型接口（支持 `api_style: "responses"` 或 `"chat_completions"`，密钥通过 `api_key_env` 环境变量提供，勿写入配置文件）：

```json
"media_enrichment": {
  "enabled": true,
  "api_style": "responses",
  "api_key_env": "OPENAI_API_KEY",
  "base_url": "https://api.openai.com/v1",
  "model": "gpt-4.1-mini"
}
```

### 2. 同步与按 Profile 挂载

```bash
# 同步到不可变快照目录并原子切换 current 指针（可结合 cron / botmux schedule 定时刷新）
node examples/feishu-kb/cli.mjs sync --config ~/.botmux/feishu-kb.json

# 为告警 Bot 只挂载 incidents 知识包
node examples/feishu-kb/cli.mjs mount \
  --config ~/.botmux/feishu-kb.json \
  --packs incidents \
  --profile alert \
  --target /path/to/alert-workdir/knowledge/feishu

# 为客服 / Oncall Bot 挂载 product_manual + incidents
node examples/feishu-kb/cli.mjs mount \
  --config ~/.botmux/feishu-kb.json \
  --packs product_manual,incidents \
  --profile oncall \
  --target /path/to/oncall-workdir/knowledge/feishu

# 本地有界检索
node examples/feishu-kb/cli.mjs search \
  --dir /path/to/oncall-workdir/knowledge/feishu \
  --query "rate limit"
```

### 3. 构建并作为 Botmux 插件安装（可选）

```bash
node examples/feishu-kb/build-plugin.mjs
botmux plugin install ./examples/feishu-kb/plugin
botmux plugin enable feishu-kb --bot <your-bot-name>
```

启用后，Bot 会获得 `feishu-kb` 技能提示以及 `botmux feishu-kb <init|add|list|sync|mount|search>` 一级命令。若 Bot 运行在 `oncall` 只读沙箱下，只需把挂载目录加入 `sandboxPaths.readOnly`。

## 测试

```bash
node --test examples/feishu-kb/test_feishu_kb.mjs
```
