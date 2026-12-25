# CLI 适配器

每种 CLI 一个文件，实现 `types.ts` 里的 `CliAdapter` 接口。

## 添加新 CLI 适配器

1. 本目录下创建新文件，实现 `CliAdapter` 接口
2. `types.ts` 的 `CliId` 联合类型中添加新 ID
3. `registry.ts` 添加 import、switch case、export
4. `registry.ts` 的 `CLI_SHORT_ALIASES` 写上 `/cli` 认的简写（没有就写空数组；`RAW_CLI_EXECUTABLES` 里的程序名自动算别名，不用重复）。简写或程序名和别的 CLI 的简写、程序名重名会变成歧义，两边都不再直接选中（新 CLI 的程序名撞上已有简写，老用户在用的那个简写也随之失效）；和某个 cliId 重名则被完整 ID 盖住、永远选不中。加之前先用 `resolveCliName` 看一眼
5. `display-names.ts` 的 `CLI_DISPLAY_NAMES` 添加显示名（飞书卡片、worker 提示、setup / dashboard 下拉共用这一份；键类型是完整的 `CliId`，漏加会编译失败）
6. `src/setup/bot-config-editor.ts` 的 `CLI_ID_CHOICES`（序号映射，**新 CLI 一律追加到尾部**——历史序号是脚本化 setup 的稳定接口，插位会让老脚本静默选错）。setup 级联菜单、dashboard 下拉与 sessions 页 CLI 过滤器均从 `CLI_OPTIONS` 派生，自动跟随，无需另改
7. `README.md`、`README.en.md` 更新 CLI 列表

## 文件沙盒（`sandbox: true`）适配三项必查

新 CLI 若要支持文件沙盒，务必逐项核对（经验来自 #356/#357…，即 codex/opencode/mtr/traex/coco 的踩坑）。当前沙盒模型是 **fresh tmpfs 根 + 按 policy 逐条 `--bind`**（`fs-policy.ts` 编译 bwrap：`--tmpfs /` 起底，只把 allow 规则的真实宿主路径直接 bind 进来，deny 用 mode-000 空 tmpfs 遮罩）——**不再是** overlayfs/upper 模型。`authPaths` 列出的路径以真实可写 `--bind` 暴露：

1. **CLI 是否在 `$HOME` 下放 SQLite/DB / 会话 / 登录态？** tmpfs 根下若不 bind 该目录，CLI 能在 tmpfs 里创建并 fcntl 锁自己的 DB（实测 fresh tmpfs **支持** SQLite 字节范围锁与 sibling 创建，别沿用旧 overlay「tmpfs 不能锁」的结论），但这些文件落在**短命 tmpfs**：沙盒销毁即丢（不持久化），daemon 的 transcript bridge/恢复也在真实宿主路径上看不到它们。→ 把整个状态目录（而非单个 `auth.json`）加进 `authPaths`，让它真实 `--bind` 到宿主——保证登录/history/state **跨会话持久** 且 worker bridge/resume 在同一真实路径可见。
2. **daemon 的 transcript bridge 是否按真实路径读该 CLI 的会话/事件文件？** 窄 carve-out 下该目录未被 bind，bridge 在真实路径读不到 → 回复桥断链。claude 系有 `sandboxedClaudeDataDir`/BOT_HOME 重定向兜底，其它 CLI 没有。→ 让 bridge 读的目录也真实 `--bind`（如 coco 的 `~/.cache/coco`）。
3. **`authPaths` 是目录级还是单文件？** 单文件 carve-out 在该文件尚不存在时会被存在性过滤整段跳过（bwrap 无法 bind 不存在的源，沙盒内首次登录写进短命 tmpfs、随沙盒销毁丢失），也覆盖不到同目录的 sibling 状态（sibling 能建但同样只在 tmpfs 里、不持久/桥不可见）。→ 优先目录级 bind。

⚠️ 注意与「读隔离/重定向」的交互：claude 家族 + codex + atomcode + qodercli 若 `supportsReadIsolation`，沙盒开启时 CLI 数据会被重定向到 BOT_HOME（`CLAUDE_CONFIG_DIR`/`CODEX_HOME`/`ATOMCODE_HOME`/`QODER_CONFIG_DIR`，qodercli 指向 `<BOT_HOME>/qoder`），此时 worker 会把落在**宿主原数据根之内**的 `authPaths` 丢弃（见 `authPathsSurvivingCliDataRedirect`）——避免把 CLI 根本不读的宿主目录（如整个 `~/.codex`、`~/.atomcode` 或 `~/.qoder` 的 history/sessions）暴露进沙盒；落在数据根之外的登录源（如 Seed/Relay 的 `~/.local/share/bytedcli`）才保留。qodercli 另有一个二进制 carve-out 特例：qodercli 常装在宿主 `~/.qoder/bin/qodercli/<version>` 下（`~/.local/bin/qodercli` 是指向它的 symlink），读隔离遮罩 `~/.qoder` 后 `execvp` 会失败，worker 会把 canonical 的 `<hostQoder>/bin` 以只读 `--ro-bind` 单独放回沙盒（见 `resolveQoderBinCarveOutPath`，仅当二进制确实在该 `bin` 树内且 `bin` 是真实目录），而 `.auth/`、`projects/`、`settings.json` 仍完全遮罩。新增声明 `authPaths` 的 claude 家族适配器需想清这条。

验证手段：用 `prepareDirectSandbox` 生成真实 bwrap argv，再由 Bun.Terminal 拉起真 CLI 跑 ≥90s，观察是否崩、并核对写入是否落到真实目录（见 `test/sandbox.test.ts` 的 symlink 回归用例）。
