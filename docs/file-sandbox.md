# 文件沙盒与 Bot 级只读工具

BotMux 有**两种 OS 文件沙盒和一种工具权限模式**，统一为四档：

| 模式 | 目标 | 可读 | 写 | 平台 |
|---|---|---|---|---|
| `off` | — | 全部 | 直达宿主 | 全 |
| `readonly` | **只读工具**：Oncall / 多人共享群的零路径配置默认项 | 勾选的宿主只读工具 + 凭据屏蔽后的代码/Web | CLI 写入、Bash、委派均禁止 | Claude Code 完整支持；Codex App 仅隔离回答 |
| `oncall`（缺省沙盒） | **保密**：分享给半受信任的人 | deny-by-default 白名单 | 白名单内直达宿主、即时落盘 | Linux + macOS |
| `scratch`（2026-09 新增） | **完整可弃**：owner 自己的一次性草稿环境 | 整个真实文件系统 | Linux：全部进 COW upper 宿主永不变；mac：$HOME/项目写进 APFS 克隆副本，系统路径只读 | Linux + macOS |

> scratch **只隔离写入，不隔离凭据**：agent 仍能读到这台机器上的密钥，以及其他人的 token 和登录态（`~/.botmux/data/` 下的 `user-token-*`、`lark-cli-home/` 等），并能经网络外发。它防的是「写污染」：破坏性、试验性的操作不影响真实机器。多人共用的 bot 要隔离凭据，请用白名单隔离（oncall）。
>
> scratch 仍会遮住 botmux 自身的传输凭证（bots.json、dashboard secret、各 bot 的 send-cred 等），也会整目录遮住几个按人存放凭据的目录（`bytedcli-home/`、`meego-home/`、`cli-identity/` 里别的会话、`vc-meeting-daemon-auth/`、`oauth-pending/`），会话期间在里面新建的文件同样读不到。这些只是减少暴露，不构成凭据边界：`user-token-*` 只遮会话启动时已存在的文件，`lark-cli-home/` 不遮（scratch 里按人身份的 lark-cli 依赖它）。`meego-home/` 被遮住后，沙盒会话用不了在本机器人里共用的 Meego 登录：群里的 `bytedcli meego login` 会被拒绝，私聊里仍可在本会话内登录。Dashboard 的按触发人鉴权面板和 worker 日志据此只把白名单隔离算作「token 已受保护」。

## 四模式的配置

- Dashboard 的「文件沙盒」可选关闭、白名单隔离或 scratch 一次性。访客能动用哪些工具由[访客工具权限](./guest-tool-policy.md)单独设置。选择 scratch 时还可以选内存或磁盘存储。
- `bots.json`：`"sandbox": true`（=oncall，向后兼容）、`"sandbox": "readonly"`、`"sandbox": "oncall"`、`"sandbox": "scratch"`、省略/`false`/`"off"`。
- 环境变量：`BOTMUX_SANDBOX=1`（=oncall，向后兼容）、`BOTMUX_SANDBOX=scratch`；未识别取值**报错拒绝启动**（绝不静默关沙盒）。`readonly` 目前只能通过 Dashboard / `bots.json` 按 Bot 配置，`BOTMUX_SANDBOX=readonly` 也属于非法值并拒绝启动。
- 优先级：`BOTMUX_SANDBOX` 为 `1`/`oncall`/`scratch` > 旧字段 `readIsolation: true`（= oncall）> bot 自己的 `sandbox`。未设、空、`0`、`false` 都是「不强制」，按 bot 配置走，**不会关掉 bot 自己开的沙盒**——这个变量只能全局强制开，不能全局关。

「文件沙盒」显示 Bot 保存的偏好。对于在本机运行的 Bot，即使这里选择关闭，只要 `BOTMUX_SANDBOX=oncall` 强制启用了白名单隔离，仍可在「沙盒目录白名单」里编辑路径。反过来，如果 Bot 保存了白名单隔离，但当前强制使用 scratch，也可以提前编辑规则。路径预览包含未保存的改动，保存后的规则供采用白名单隔离的新会话使用。

飞书 Bot 选择动态单卡时，如果文件沙盒会让新会话回退到默认回复方式，「消息卡片」的「当前设置」预览会展示回退结果。手动切换预览示例不会修改偏好。

在「沙盒目录白名单」里，切到文本模式可一次编辑多条路径。每行写一条规则，用空格或制表符分隔权限和路径，例如 `rw ~/work`、`ro ~/docs` 或 `deny ~/work/secrets`。空行和以 `#` 开头的注释会跳过。无法识别的规则会标明行号，修正后才能预览、切回目录树或保存整份策略。

scratch 专属字段（均可选）：

```json
{
  "sandbox": "scratch",
  "scratchStorage": "tmpfs",
  "scratchTmpfsSizeMb": 0,
  "scratchDenyPaths": []
}
```

- `scratchStorage`：`tmpfs`（默认，upper 在内存，关盒/重启即焚）或 `disk`（upper 落盘，daemon 重启可冷恢复续跑，会话结束时删除）。
- `scratchTmpfsSizeMb`：tmpfs 容量上限（0=内核默认 ≈ 半内存）；大构建可调大或用 disk。
- `scratchDenyPaths`：在「读全盘」之上额外遮罩的路径（mode-000 空源，同 oncall deny 编译）。botmux 自身传输凭证（bots.json 及 sidecar、dashboard secret、每会话沙盒树）**固定遮罩不可配开**；`~/.ssh`/`~/.aws` 不遮（git ssh/云 CLI 要用），需要时自行加。

## readonly：Bot 级只读工具

`readonly` 是工具权限模式，**不会**给 CLI 套 bwrap/Seatbelt。它面向无需逐条手配白名单路径的 Oncall / 多人共享群：普通成员使用独立的受限会话；严格 owner 本人发起的会话自动豁免，并落在另一条进程与会话上下文车道，绝不与非 owner 混用。严格 owner 指显式声明且仍在当前应用已解析 allowlist 中的 owner；未声明时，只接受唯一且全部配置项均完整解析为同一人的管理员。owner 证据缺失、多人管理员、解析失败、Bot sender、定时/系统回合默认受限。

六个扁平开关缺省全部开启，可全部关闭；缺省/部分对象按 key 补 `true`，未知 key 或非布尔值会拒绝配置，绝不静默修正：

```json
{
  "sandbox": "readonly",
  "readOnlyTools": {
    "workspaceCode": true,
    "chatHistory": true,
    "larkRead": true,
    "ghRead": true,
    "extensionsRead": true,
    "webRead": true
  }
}
```

| key | 能力 | 关闭后的硬边界 |
|---|---|---|
| `workspaceCode` | 凭据屏蔽后的 `Read/Grep/Glob/NotebookRead` + `botmux_git_read` | CLI 参数和 PreToolUse 同时拒绝文件工具；Git 内置工具从 `tools/list` 与执行层消失 |
| `chatHistory` | 宿主锁定当前群/话题的 `botmux_history`、`botmux_quoted`、`botmux_chat_info` | 三个工具不可见，直接调用也拒绝 |
| `larkRead` | `botmux_lark_read`：以宿主固定 Bot 身份运行只读 lark-cli 文档/Wiki/表格/Base/云盘/搜索/日历/群查询 | 工具移除；未知命令、写操作、raw API、身份/profile 切换、输出路径默认拒绝 |
| `ghRead` | `botmux_gh_read`：白名单 GitHub issue/PR/release/run/repo/search 只读查询 | 工具移除；merge/create/edit/auth/secret/variable/api/JQ/template 等默认拒绝 |
| `extensionsRead` | 管理员审核的插件只读 MCP + 配置驱动的 `botmux_extension_read` | 管理员插件只读项与扩展内置工具全部裁掉 |
| `webRead` | `WebFetch` / `WebSearch`（保留既有内网地址 SSRF 防护） | Claude `--disallowed-tools` 与默认拒绝守卫双层关闭；Codex App 本身不加载浏览器 |

安全边界：

- **Claude Code 完整支持**：进程级 `--setting-sources ''`、严格托管 MCP、默认拒绝 PreToolUse 插件和 `--disallowed-tools` 同时生效；不继承用户 hooks/Skills。`~/.botmux`（当前会话受控附件目录除外）、`~/.ssh`、`~/.aws`、`~/.gnupg`、`~/.kube`、`~/.docker`、`~/.config/gh`、`~/.config/glab-cli`、`~/.lark-cli*`、lark-cli 的 Linux/macOS 数据存储、bytedcli/Meego 凭据目录、`~/.claude*`、`~/.codex`、常见 rc/凭据文件，以及任意位置的 `.env*`、`.envrc`、`*.pem`、`*.key`、`credentials.json` 等均由词法 + `realpath` 检查；`/proc`、`/sys` 整体拒绝，避免经进程 environ/argv/fd/mem 读取 provider 凭据。宽 Grep/Glob 会预检可能命中的条目；遇到受保护条目会要求缩小路径或使用明确的源码 glob，不凭 prompt 自觉。
- **Codex App 部分能力**：仅使用原生 `isolatedDynamicTools` 临时线程，不加载内置工具、MCP、浏览器或项目指令；六类开关不表示逐项开放宿主读取。普通 Codex CLI 的 `read-only` 仍允许 shell 读取凭据，且 `mcp_servers={}` 会与宿主配置 deep-merge，不能形成隔离边界，因此普通 Codex 不支持受限会话；非 owner 的 readonly 准入失败，owner 的 unrestricted 车道不受影响。
- **其它 CLI**：无法证明只读约束时准入失败，不会静默放行。wrapper、RPC remote、共享 server、adopt、dispatch-launch 等无法证明边界或缺少受限出生事务的组合同样拒绝。
- 所有宿主命令均使用 `execFile` 参数数组（`shell:false`）、白名单参数、canonical 路径、超时和输出字节上限；Git 禁止 `-c`、外部 diff/textconv、输出文件和写/远程操作，敏感文件 patch 整体拦截。lark-cli / gh 未安装时返回明确的不可用信息，输出先脱敏再截断。

管理员可额外声明只读扩展。可执行文件必须是绝对路径（拒绝 shell/通用解释器），operation 只映射固定 argv prefix；模型只能追加少量位置 ID，不能传 flag、可执行文件或工作目录。管理员必须逐条核实这些 operation 确实无写副作用：

```json
{
  "readOnlyExtensions": [
    {
      "name": "example-reader",
      "executable": "/opt/example/bin/read",
      "commands": {
        "lookup": ["lookup", "--read-only"]
      }
    }
  ]
}
```

模式与六项配置通过同一个 Dashboard PUT 原子落盘；切离 `readonly` 保留六项选择。Session 创建时冻结权限车道、六项与扩展快照，之后才允许 worker/Gateway 启动；后续编辑只影响新会话。

### macOS 实现（APFS clonefile 软链农场 + Seatbelt，与 Linux 的语义差异）

macOS 没有 per-process 挂载命名空间、Seatbelt 也没有「写重定向」原语。最初尝试整份克隆 \$HOME，在真机（日常 319 万文件账号）上被否：TCC 保护树（Containers/Application Support/CloudDocs）让 `cp` 确定非零退出，`clonefileat(2)` 在 iCloud 在线占位文件上无限挂起。最终用**软链农场 + 选择性 clonefile**：

- 克隆 HOME 里每个顶层条目默认是一条指向真实文件的**符号链接**（读取原生、零拷贝；TCC/iCloud 树永不遍历，挂死/权限问题从根上消失）。
- 克隆采用**策展制 + 主动降级**（真机 145 万文件点目录实测后定的，避免一个 ~/.gitlog 100 万文件拖 20 分钟）：
  - **核心 CLI 状态目录必需克隆**（失败 fail-closed）：`.claude`/`.codex`/`.trae`/`.trae-cn`/`.claude-runtime` + 顶层 dotfile（含每次更新的 `.claude.json`）+ 工作项目本身；
  - 仅 `.config`/`.local` 两个用户配置目录做**短超时（20s）尽力克隆**，超时/TCC 失败同样降级软链+write-deny；
  - **其它点目录（`.npm`/`.bun`/`.cache`/`.cargo`/`.gradle`/`.konan`/大体积历史目录如 `.gitlog` 等）默认直接软链 + write-seal**（读原生、写 EPERM，CLI 多会自愈重下/重建），不克隆——真机实测这些是几十万文件级、克隆它们就是分钟级 spawn 的主体；需要让某个缓存目录也即焚可后续加配置；
  - 非点目录（Desktop/Documents/Library/Containers…）与 `.Trash` 一律软链 + write 封口；
  - 凭证根（\$HOME/.botmux、自定义 BOTMUX_HOME、HOME 下的 data 父目录、用户 deny 命中的顶层目录）**永不克隆**，保持软链。
- 封口用**三段规则序**（Seatbelt 最后匹配生效，真机 9/9 验证）：① 凭证根先 read+write 广封；② 再重开本会话克隆树/tmp/outbox/shim 的 read+write（所以 dataDir 在 ~/.botmux/data 下也能工作）；③ 文件级凭证（bots.json、sidecar、dashboard secret）read+write 与降级子树/`~/Library/Caches/claude-cli-nodejs` 的 write-deny 放最后。symlink 写操作按解析后真实路径匹配（11 种 symlink/hardlink 变体 + 子进程现造链接真机全拦，硬链接也被 clonefile 切断）。
- 不再用 statfs 空闲块差值做「是否真 COW」校验（忙主机上正常磁盘活动会误报）：同卷 dev 比对 + `cp` 非零退出已足够，同卷 regular file 上 clonefile 不存在静默字节拷贝。
- cleanup/teardown 先 `chflags nouchg,noschg` + `chmod -RN`（去 flags/ACL）+ **`chmod -R u+w`**（克隆保留源 555 目录的只读位，不加写位 rm 会 EACCES 留残根）再删。
- 项目在 \$HOME 外时单独 clonefile 项目目录；跨 APFS 卷 fail-closed（dev 比对，绝不退化成字节拷贝）；每次 `cp` 有 5 分钟超时（云占位挂死不拖垮 worker）+ 按子树逻辑大小校验真 COW（异常大量占盘判失败）。
- 子进程 `HOME` 指克隆农场，`TMPDIR` 指每会话私有临时；Seatbelt 先全局 `(deny file-write*)`，放行克隆树/私有 tmp/真实 outbox，再放行 Foundation/cfprefsd 无视 HOME 硬写的主机缓存（/private/tmp、/private/var/tmp、/private/var/folders、~/Library/{Caches,Application Support,Logs}），**凭证 read+write deny 放最后保证最终匹配生效**。
- **与 Linux 的语义差**：① 系统位置（/etc、brew）写直接 EPERM 不进副本；② `~/Library` 与 /private/var/folders 这类经系统守护进程（cfprefsd/Foundation，走 mach 不经文件策略）落盘的缓存/日志/偏好**可能出现在真机**——不属于即焚保证，其中 claude CLI 的 per-project MCP 流量日志（~/Library/Caches/claude-cli-nodejs，含 sessionId/cwd）已专门加最终 write-deny（claude 对该 EPERM 无感知，真机验证不崩）；需要更强保密用 oncall。
- cleanup 先 `chflags nouchg` + `chmod -RN` 去 flags/ACL 再删（克隆不复制 ACL/flags，残根基本只含软链）；chdirInSandbox 持久化进 meta，reattach 不退化。
- `scratchStorage` 在 mac 上接受但忽略（APFS COW 本身只占改动量）。真机验收：`node scripts/scratch-sandbox-darwin-probe.mjs`（建议再跑一次真 claude E2E）。

## scratch 工作原理（已在 live 机实测）

```
host 侧（spawn 前，root 用内核 mount；非 root 用 fuse-overlayfs）:
  tmpfs 模式: mount -t tmpfs <slot>                          # 独立超级块
              mount -t overlay lowerdir=/ upper=<slot>/upper work=<slot>/work <dataDir>/sandboxes/<sid>/root
  disk  模式: mount -t overlay lowerdir=/ upper=<sRoot>/upper work=<sRoot>/work <…>/root
bwrap:
  --bind <merged> /            # 容器根 = 全根 COW 视图
  新鲜 /proc /dev /tmp /run /var/tmp /dev/shm
  deny masks（固定凭证集 + scratchDenyPaths）
  outbox /run/sbxbin shim / MCP socket 等穿透 bind（与 oncall 同一套）
  -- <cli>
```

关键事实：

1. **子挂载点递归 overlay**：`lowerdir=/` 时 overlayfs **不递归**挂载点（独立数据盘如 `/data00`、bind mount 在 merged 里会变空目录）。scratch 会枚举所有相关子挂载、各挂一层自己的 overlay 再 bind 进主 merged；无法 overlay 的子挂载只读透传，workingDir 落在其上时**硬失败**（绝不把真实项目读写穿透给宿主）。
2. **宿主零写入**：容器内写任何路径（含 `/etc`、`$HOME`、项目）都 copy-up；host 侧只在 `<merged>/…` 可见，真实路径逐项无变化。探针：`node scripts/scratch-sandbox-probe.mjs [--disk]`，真 CLI 端到端：`node scripts/scratch-real-cli-probe.mjs [--codex]`。
3. **daemon 侧读改写**：CLI 在容器里写的 transcript/rollout/events，宿主真实路径看不到，daemon/worker 统一从 `<merged>/<绝对路径>` 读（`scratchHostView`；transcript-resolver 按会话冻结的 scratch 状态自动 remap，unmount 时自然 ENOENT，**不回退读宿主真实路径**）。worker 是每会话进程，CODEX_HOME/TRAE_HOME 在进程内重指 merged、对容器子进程经 `--setenv/--unsetenv` 强制保持原生路径。
4. **resume**：活 pane（tmux 等）跨 daemon 重启 / 话题转移时整棵会话树（overlay、上层、outbox）保留，reattach 只重接 outbox watcher，绝不重挂；disk 模式重启后用同一 upper/work 重挂可冷恢复（实测数据完整）；tmpfs 模式机器重启后 upper 消亡，会话标记不可恢复，提示开新会话（不伪造新 upper）。
5. **生命周期**：正常关闭/sweep 按「子 bind → 子 overlay → 主 overlay → tmpfs 槽」逆序卸载并删目录；daemon 启动与周期 reconciler 调 `sweepOrphanScratchSandboxes`，/proc cmdline 活进程守卫 + 60s grace（沿用 oncall sweep 的事故教训）。
6. 非 root：写时复制层走 `fuse-overlayfs`；**tmpfs 存储不可用**（宿主命名空间里挂 tmpfs 需要 root），不会自动改成 disk，选了 tmpfs 的会话直接失败并提示改 disk。依赖缺失时 root 会尝试自动安装，装不上则**报错不裸跑**。前置条件见下一节。

### scratch 前置条件（Linux）

Dashboard 选中 scratch 时会显示 daemon 对本机的只读预检结果（不挂载、不起沙盒）：「这台机器不能用 scratch」或「这台机器只能用 disk」，以及缺什么、怎么装。预检只是提示，不阻止保存；第一个会话才是真正的验证。

| 运行身份 | tmpfs 存储（默认） | disk 存储 |
|---|---|---|
| root | `bwrap`；内核支持 overlay（`/proc/filesystems` 里有 `overlay`）。tmpfs 模式的主 overlay 没有 FUSE 回退 | `bwrap`；内核 overlay，挂载失败时回退 `fuse-overlayfs`（此时需要 `/dev/fuse`） |
| 非 root | **不可用**，提示改 disk | `bwrap` + 允许非特权 user namespace（`user.max_user_namespaces` > 0；有 `kernel.unprivileged_userns_clone` 的发行版须为 1）；`fuse-overlayfs`；`/dev/fuse` 存在（由 setuid 的 `fusermount3` 以 root 身份打开，所以本用户打不开时预检只标「无法确定」）；setuid 的 `fusermount3`（fuse3 包）；daemon 不能带 NoNewPrivileges（systemd `NoNewPrivileges=yes` 会让 fusermount3 失去权限）。根文件系统以外的挂载盘（如 `/data00`）在沙盒里只读，工作目录不能放在上面 |
| root + `BOTMUX_SANDBOX_FUSE=1` | 同上表 root，但 overlay 一律走 `fuse-overlayfs`，需要 `/dev/fuse` | 同左 |

没有 `/dev/fuse` 的机器（部分 devbox / 容器）：非 root 时 tmpfs 和 disk 都起不来；root 时 tmpfs 可用，disk 依赖内核 overlay 接受 upper 在 `/` 之下（部分加固内核会拒绝，需回退 FUSE）。Ubuntu 23.10+ 开着 `kernel.apparmor_restrict_unprivileged_userns=1` 时，非 root 能否建 user namespace 取决于 bwrap 是否有对应 AppArmor profile，预检标「无法确定」。

会话起不来时，飞书里会直接给出原因和修法；daemon / worker 日志里对应的 `[scratch-sandbox]` 行：

| 日志 | 原因 | 修法 |
|---|---|---|
| `missing deps (…); auto-install unavailable — <命令>` | 缺 bubblewrap / fuse-overlayfs，自动安装失败（非 root 无免密 sudo，或没有包管理器） | 执行日志里给出的安装命令后重试 |
| `tmpfs upper slot mount failed (non-root host? …)` | 非 root：不能挂 tmpfs；root：`/var/tmp` 不可写或内存不足 | 非 root 把 scratch 存储改成「磁盘」；root 检查 `/var/tmp` 与内存，或改「磁盘」 |
| `kernel overlay mount failed: …` | root + tmpfs，内核 overlay 挂不上 | `modprobe overlay`，或改「磁盘」（disk 会回退 fuse-overlayfs） |
| `overlay mount failed (kernel/fuse): …` | fuse-overlayfs 挂不上 | 装 fuse-overlayfs，确认 `/dev/fuse` 可读写；非 root 还要 setuid `fusermount3` 且无 NoNewPrivileges |
| `tmpfs upper for recorded session … is gone (machine reboot wiped it)` | 机器重启，内存里的写时复制层已丢 | 新开会话（唯一需要新开会话的情况） |
| `on-disk scratch meta (X) conflicts with requested Y` | 会话建立后改了 scratch 存储 | 改回 X；新设置只对之后新建的会话生效 |
| `another live process is preparing this sandbox` | 同一会话的另一次准备还在进行 | 稍后重试 |
| `cannot record the prepare in progress` / `setup failed at meta-write: …` | 数据目录写不进去 | 检查数据目录所在磁盘是否已满、是否可写 |
| `<merged> already mounted but meta missing/mismatch` | 上次残留的挂载，缺少对应记录 | `umount -R <merged>` 后重试 |
| `working dir … sits on a submount that cannot be overlaid` | 工作目录所在挂载做不了写时复制（非 root 时根文件系统以外的挂载都是这样） | 把工作目录放到根文件系统，或以 root 运行 daemon |
| `working dir … is not writable inside the COW view` | 工作目录不存在或无权限 | 检查目录与 daemon 用户权限 |
| `cwd COW probe leaked to the real host` | 自检发现写入穿透到真实目录，已拒绝启动 | 把这几行日志反馈给维护者 |
| `setup failed at mcp-socket-…` | MCP 网关 socket 不可用 | 重试；仍失败看 MCP gateway 日志 |
| `N host submounts exceed the overlay limit …` | 子挂载超过单会话上限，超出部分只读（会话照常启动） | 多半是残留挂载，清理宿主后新开会话 |
| `reclaiming a half-prepared tree …` / `its mounted view does not match its marker — re-mounting …` / `skipped N mount(s) inside other scratch session trees` | 自动修复 / 正常跳过，仅记录 | 无需处理 |
| `setup failed at <位置> — aborting spawn` | 汇总行，具体原因看它前面一行 | 按前一行处理 |

scratch 与 oncall 共用：`botmux send` outbox 中转（凭证不进沙盒）、seccomp nice 隔离判据、owner env 冻结、proxy/CA env、shim/trusted 命令穿透 bind。互斥项与 oncall 相同（riff 远端、forge-traex、codexBrowser、existingAppServer、Codex instance routing、codexAuthSync: isolated、legacy readIsolation）。

---

# oncall 模式（fs-policy 白名单）详述

把某个 bot 的 CLI 会话关进一个**按会话隔离的文件沙盒**，让你能把机器人放心分享给半受信任的人（oncall）：对方只能操作 agent + 白名单内的项目/数据，**碰不到你磁盘上的真实密钥、别的会话数据**。

> 调研与威胁模型见 [`sandbox-oncall-research-20260605.md`](./sandbox-oncall-research-20260605.md)。
> 当前 scope = **只隔离文件**（Linux）。网络**不**隔离（`npm install` / `git fetch` 照常）；不防内核级容器逃逸——面向半受信任用户，不是面向恶意攻击者。

## 启用

- **dashboard（推荐）**：bot 默认设置面板（「默认进入 oncall 模式」那块）里的「**文件沙盒**」开关，一键开关、即时落 `bots.json`、下个新会话生效。配 oncall bot 时顺手勾上。
- per-bot 手动：`bots.json` 里给该 bot 加 `"sandbox": true`
- 临时/测试：环境变量 `BOTMUX_SANDBOX=1`（对该 daemon 的所有会话强制开）

Linux 依赖 bubblewrap（bwrap），macOS 用同一份 policy 经 Seatbelt（`sandbox-exec`）落地；两平台统一走 fs-policy 三档白名单。除 riff 外的本地后端（pty/tmux/zellij…）都会包裹。

> ⚠️ **前置条件：这台机器要先做过「lark-cli 按 bot 拆配置」** —— 见 [lark-cli 按 bot 隔离配置](./lark-cli-per-bot.md)。
> 白名单 deny 掉了共享的 `~/.lark-cli`，只放行本 bot 的 `~/.lark-cli-bots/<自己appId>`；没配过的机器上，沙盒内所有 `lark-cli` 命令会以 `not configured` / `operation not permitted` 失败。
> lark-cli 的密钥并**不**在 per-bot 目录里（那里只有 `config.json`），而在各平台共享的 keystore；两平台都是「整目录 deny + 只放行本 bot 自己的 master key 与 `appsecret_<自己>.enc`」，落点和文件名不同，见那篇的「平台差异」一节。

## Codex 的 per-bot 登录态

`codexAuthSync` 控制 Codex 使用全局登录态还是该 bot 的独立登录态：

```json
{
  "cliId": "codex",
  "sandbox": true,
  "codexAuthSync": "isolated"
}
```

- 缺省或 `shared`：保持旧版行为。非沙箱直接使用全局 `~/.codex`；沙箱把
  `CODEX_HOME` 指向 per-bot 目录，并在每次冷启动用全局 `~/.codex/auth.json`
  刷新其中的 auth 副本。全局重新登录后，下次冷启动自动同步。
- `isolated`：无论是否启用沙箱，都把 `CODEX_HOME` 指向
  `<BOTMUX_HOME>/bots/<larkAppId>/codex`，且从不读取或复制全局 auth。首次启动前执行
  `CODEX_HOME=<BOTMUX_HOME>/bots/<larkAppId>/codex codex login --with-api-key`。
  缺少凭证时 worker 只记录路径、策略和明确登录指引，不记录 key/token/auth 内容。

`isolated` 是显式迁移项，不会自动启用；升级后未配置的 bot 继续使用 `shared`。
私有 `auth.json` 在 daemon 重启、会话休眠/恢复和其它冷启动中保持不变。凭证文件
始终为 `0600`，符号链接或逃出 BOT_HOME 的 Codex 目录会被拒绝。

注意：`sandbox: false` 只表示不启用 OS 文件访问隔离。缺省的 `shared` 仍使用
全局 `~/.codex`；显式设置 `codexAuthSync: "isolated"` 则仍会使用独立
`CODEX_HOME`，但不会阻止该 CLI 读取其它宿主文件。

`bots.json` 的 per-bot `env` 在 Linux bwrap 中会随该 pane 的进程环境传入 CLI
（PTY 与 tmux 均覆盖），不会写进共享 tmux server 环境。它可以为自定义 provider
提供 endpoint/key，但不能替代 `requires_openai_auth = true` 时 Codex 选择的登录凭证。

## Claude 的 per-bot 账号（`credentialsSourceDir`）

默认所有 bot 共用本机登录的同一个 Claude 账号：沙盒 bot 每次冷启动把全局凭证写进
`<BOTMUX_HOME>/bots/<larkAppId>/claude`，非沙盒 bot 直接用全局 `~/.claude`。要让不同 bot 用不同账号，给 bot 配一个
凭证来源目录，目录下按 CLI 分子目录：

```json
{
  "cliId": "claude-code",
  "sandbox": true,
  "credentialsSourceDir": "~/accounts/acct-b"
}
```

```
~/accounts/acct-b/
  claude/.credentials.json   # 必需：OAuth 凭证（claudeAiOauth.accessToken）
  claude/.claude.json        # 可选：提供 oauthAccount（账号展示信息）
```

- 每次冷启动：把 `.credentials.json` 以 `0600` 原子写入 per-bot 目录；per-bot
  `.claude.json` 的 `oauthAccount` 取自来源（来源没有则删除），`primaryApiKey` 一律删除，
  其余内容（projects / mcpServers 等）保留。来源模式下不继承全局 settings 里的认证 env。
- **fail-closed**：以下任一情况拒绝启动，绝不回退到共享登录——来源文件缺失/不是普通文件/
  是符号链接/不是 OAuth 凭证；沙盒已请求但 CLI 数据目录没有重定向（设了 `wrapperCli`、
  adapter 不支持重定向、缺 `SESSION_DATA_DIR`，报错会点名是哪一种）；CLI 不在支持清单
  （目前仅 `claude-code`）；bot 的 `env`、任一层 settings（per-bot / 项目
  `.claude/settings(.local).json` / managed）或 worker 环境里存在
  `ANTHROPIC_API_KEY`、`ANTHROPIC_AUTH_TOKEN`、`CLAUDE_CODE_OAUTH_TOKEN`、
  Bedrock/Vertex/Foundry 开关或 `apiKeyHelper`；与 `codexAuthSync: "isolated"` 同配。
- 持久后端（tmux 等）的存活 pane 若是用别的来源启动的，会被杀掉并冷启动，不会复用。
- 没开沙盒的 `claude-code` bot 也生效：配了该字段就和 Codex `codexAuthSync: "isolated"`
  一样，把 CLI 数据目录重定向到 `<BOTMUX_HOME>/bots/<larkAppId>/claude`（只换数据目录，
  不加任何文件读写限制），再按上面的规则复制凭证；无法重定向（设了 `wrapperCli`、缺
  `SESSION_DATA_DIR`）时拒绝启动，与沙盒 bot 一致。CLI 不在支持清单时仍只打 WARN、继续用
  全局登录。未配置该字段的 bot 行为不变。
- 一直用全局 `~/.claude` 的非沙盒 bot 切过来时要注意，per-bot 目录与沙盒 bot 的规则相同，
  **不是**全局目录的副本：
  - 已有会话的转写/记忆不会迁移，续接旧会话会退化为新会话（需要的话先把
    `~/.claude/projects/<cwd 对应目录>` 拷到新目录再切）；
  - `settings.json` 只继承 `env`，顶层 `permissions`、`hooks`、`enabledPlugins`、`model`、
    `statusLine` 等都不继承；
  - `~/.claude` 下的 `CLAUDE.md`、`skills`、`agents`、`commands`、`plugins` 不会带过去；
  - `.claude.json` 按「全局减去 `projects`」seed 一次；
  - 和沙盒 bot 一样，turn recap 默认关闭（显式 `replyCardRecap: true` 仍可开启，保留旧版 opt-in 语义）；`/g` 一次性标题也不会用全局登录去跑，保留占位名。
- **token 刷新不归 botmux 管**：外部脚本负责刷新来源目录里的凭证（必须赶在 CLI 自己
  刷新之前），并 suspend 使用该账号的 bot 让其冷启动取新凭证。
- 修改某个 bot 的 `credentialsSourceDir`（或换掉它背后的账号）前，先 suspend 该 bot 的
  全部会话：运行中的旧 CLI 进程可能把旧账号状态写回 per-bot 目录。

## 工作原理

```
worker spawnCli
  └─ buildFsPolicy(cliId)                   adapters/cli/fs-policy.ts（单一真源，Linux+macOS 共用）
       ├─ baseline 预设（平台）+ 适配器声明的 authPaths/execPaths + botmux 内部注入 + 用户 sandboxPaths
       └─ 产出 deny-by-default 三档白名单：readWrite / readOnly / deny
  └─ prepareDirectSandbox(policy)           adapters/backend/sandbox.ts
       ├─ compileToBwrap()                  白名单编译成 bwrap argv
       ├─ 每会话目录 <dataDir>/sandboxes/<sid>/{outbox,shimbin,empties,empty}
       ├─ 写 botmux shim → /run/sbxbin（PATH 头，让沙盒内 botmux 走本 build 的 relay）
       └─ 预建 deny-mask 挂载点 + 持久化 cleanup manifest（fail-closed）
  └─ bwrap … -- <cli> <原 args>             把 CLI 关进沙盒
  └─ startOutboxWatcher()                   daemon 侧代投递（持凭证）
```

**沙盒模型**（2026-07-16「文件沙盒重构」，取代旧的 overlayfs+landing 模型）：

- 沙盒根是**全新 tmpfs**（`--tmpfs /`），`/tmp` `/run` `/var/tmp` `/dev/shm` 同为全新 tmpfs，`/dev` `/proc` 走 bwrap 原语——**不再把 `$HOME` 整体 overlay 挂回**。
- 只有白名单里的规则路径被 bind 进来：`readWrite` → `--bind`（真实读写直达宿主），`readOnly` → `--ro-bind`。白名单**之外**的一切在沙盒里不存在。
- CLI **直接写宿主真实路径**（在 readWrite 区内），没有 upper changeset、不需要 landing、没有 bridge 重定向——CLI 的 data dir 就是真实宿主路径。
- `deny` 规则用 mode-000 空源 `--ro-bind` 遮罩（真实内容不可读、只读）；outbox 这类「deny 内部的更深 readWrite carve-out」用一层每会话 `--tmpfs` 遮罩承接嵌套 `--bind` 再 `--remount-ro` 收口（tmpfs 写在内存、绝不落宿主）。
- `--unshare-user/pid/ipc/uts`，默认保留网络。

**per-CLI authPaths**：每个适配器用 `authPaths` 声明自己的认证/登录状态目录，沙盒把它们真实 `--bind` 进来，token refresh / login 直接持久化到宿主。默认窄（仅 auth）；CLI 若在 `$HOME` 下放 SQLite DB（codex 系），把整个状态目录加进 `authPaths`（否则该路径不在白名单 → 沙盒里不存在 → DB 打不开或拿不到 fcntl 锁）。macOS 用同一份 policy 经 Seatbelt（`compileToSeatbelt`）落地。

**botmux 数据根**：`~/.botmux`（及自定义 `SESSION_DATA_DIR` 所在的根）对有飞书通道的会话也是 mandatory 整根 deny，再在更深路径开回本会话需要的面（自己的 BOT_HOME、`bin`、插件目录、本会话的 session-store/attachments/turn-sends 等）。所以 `workingDir=~` 或更上层时，沙盒里看到的 `~/.botmux` 与项目工作目录时一样：`bots.json`、`.dashboard-secret`、兄弟 bot 目录都不可读写。实际加载的 bots 配置另按精确路径 deny（`BOTS_CONFIG` 可能在根外）。`workingDir` 落在数据根内部（自己的 BOT_HOME 除外）时 `buildFsPolicy` 抛 `working-dir-in-botmux-home`，拒绝启动。`dirname(SESSION_DATA_DIR)` 不是真正的 botmux 根时（`SESSION_DATA_DIR=$HOME/data`、`/data` 这类，按 `plausibleConfiguredBotmuxHome` 判；或数据目录在安装目录里，`<checkout>/data`），不整根 deny 这个父目录，只 deny 其中的 `bots/` 和数据目录本身（默认 `~/.botmux` 仍整根 deny），工作目录拒绝启动的判断也只看这两处。

**安装根**：botmux 安装目录只读挂入。它是 git checkout 时，worker 用 `git ls-files --others [--ignored] --directory` 列出未跟踪/忽略项（`dist`/`dist-bin`/`node_modules` 路径段、`.example` 模板、软链除外）加上 `.git`，作为 mandatory deny（`adapters/cli/install-root-masks.ts`）；git 不可用时退回固定名单。只有 `workingDir` 本身在安装目录内时，才不遮工作目录下面的部分（bot 就是在改这个仓库）；`sandboxPaths` 授予安装目录或其祖先、`workingDir` 是安装目录的祖先，都不解除遮罩。

**角色库子树**：开沙盒的 bot 还会拿到 `<角色库根>/<自己 appId>/` 的 `readWrite`。`workingDir` 只覆盖**当前**角色目录，而角色系统要越过它：「有哪些角色 / 切换角色」枚举兄弟角色目录并读各自 `.botmux-dir.json`，「新建角色」写 `users/<openId>/<slug>/` 并复制库根的 `_role-protocol.md`，切换后「沉淀知识」写的是**新**角色目录下的 `knowledge/`。给 `readWrite` 而非 `readOnly` 正是因为最后一条——只读的话枚举和切换都正常，等到写知识才 EPERM。按 appId 限定（不是整个角色库根）：别的 bot 的角色目录、以及其中别的用户的私有角色，仍在白名单外。两道收口：① `botmux-roles` 与 `<appId>` 这**最后两段各自必须是真目录**，任一段是符号链接就不产生规则——否则被预先摆成指向 `~/.ssh` 或别的 bot 角色库的链接时，跟随解析会把链接目标当成本 bot 的子树授 rw（更上层如 `$HOME` 允许是链接，且必须 realpath，否则 canonical 匹配会 fail-open）；② 任何 deny（baseline / 机主 `sandboxPaths.deny` / mandatory）覆盖该子树时这条规则**整条不产生**——source rank 只裁同路径冲突，否则更深的 internal rw 会在被 deny 的库根上重新开个洞。

两件明确不在射程内、也不该只为这条规则加固的：**TOCTOU**（校验后到 spawn/bind 前把目录换成链接）与**挂载点**（末段是 bind/FUSE 挂载点仍算真目录）。两者都需要宿主级写权限，而拿到宿主级写权限的人本来就能改 `bots.json` 关掉沙盒；且策略里每条路径规则（`workingDir`、`botHome`、`cliDataPaths`…）都在同一时点做一次性检查，同样成立。

**TRAE plugins 缓存是单独加强的例外**：traex/coco 经 `sandboxPinnedReadonlyPath` 声明 `<TRAE_HOME>/plugins`，worker 用 bigint dev/inode 比较 `lstat → realpath → stat` 的目录身份，且不再把结果交给第二次 realpath。Linux 的最终 `/bin/sh` 启动器（PTY 与 tmux/HC 的 args-file 形态相同）调用 Botmux 自身的隐藏 helper，以 `O_RDONLY|O_DIRECTORY|O_NOFOLLOW|O_NONBLOCK` 打开目录、fstat 复核身份，再把该 fd 作为 bwrap 的 fd 6 执行 `--ro-bind-fd`；helper 等待 bwrap 并转发终止信号，不引入 Python/Perl 依赖。prepare 后到 exec 前换成外部 symlink 或 FIFO 都会有界拒绝启动，mount source 仍是已打开的目录。macOS Seatbelt 只有路径规则、没有 fd mount 等价物：生成策略前会拒绝 canonicalization 期间的身份变化，但**生成后到实际 spawn 之间仍存在同用户写入者可利用的替换窗口**；默认沙盒内 agent 对 TRAE 根没有写权限，不能自行换链，而同用户宿主进程本来就能读这些文件。这一残余边界不宣称已闭合，也不改变上一段对其它通用路径规则的说明。

## botmux send 中转（关键）

`botmux send` 原本**直连飞书**（读 `bots.json` 拿密钥）。沙盒里没有 `bots.json`，所以：

1. 沙盒内 `botmux send` 检测到 `BOTMUX_SEND_RELAY`，把请求（argv + 内容文件 + 附件）写进 `outbox`，**不直连飞书**
2. daemon 侧 `startOutboxWatcher` 拾取请求，在**沙盒外**用真实凭证重跑 `send` 投递，结果写回
3. 附件被拷进 `outbox`（共享路径）后路径改写，host 侧才读得到

→ send 这条路不需要沙盒里有飞书密钥。但白名单隔离默认仍授 BOT_HOME 读写，其中的
`send-cred.json` 是明文 App Secret，`history` / `quoted` 等命令就靠它直连飞书。

**`sandboxWithholdBotSecret`（会话创建时冻结进 `session.sandboxWithholdBotSecret`）**：

- fs-policy 对 `<BOT_HOME>/send-cred.json` 加 mandatory deny（`ctx.withholdSendCredential`），
  BOT_HOME 其余部分照旧读写。worker 仍会写这个文件，给宿主侧重执行用。
- macOS 白名单隔离也建 `<数据目录>/sandboxes/<会话>/outbox`、授读写、起 outbox watcher、发布
  relay capability。Seatbelt 没有 `--setenv`、tmux pane 只透传白名单里的 `BOTMUX_*`，所以
  `BOTMUX_SEND_RELAY` 放在命令里传：`sandbox-exec -f <sb> /usr/bin/env BOTMUX_SEND_RELAY=<outbox> <cli>`。
  热重连时 outbox 不在就拒绝启动。孤儿目录清扫依赖 `/proc`，macOS 上不会扫到这类目录，
  会话正常关闭时由 worker 删除。
- `cmdSend`：macOS 的 Seatbelt pane 看得到宿主的进程标记，所以「有活标记」不能当成「不在沙盒」；
  有 `BOTMUX_SEND_RELAY` 且内核探针被拒时，和 Linux 一样只认 outbox 里的 capability。
- `history` / `quoted`：沙盒内读不到 send-cred 且有中转目录时，写一条
  `{command:'session-tool', tool:<RemoteRunnerSessionToolRequest>, originCapability}`。watcher 用
  remote-runner 同一份校验（`normalizeRemoteRunnerSessionToolRequest`，只放行 history / quoted），
  经 `authorize` 拿到本轮 turn，再走 `runRemoteRunnerSessionTool` 在宿主执行：session-id 由宿主
  指定，`quoted` 带 `--remote-runner-session-tool`（消息不在本会话的群里就拒绝）。宿主执行 `quoted`
  时把 `BOTMUX_ATTACHMENTS_ROOT` 指到 `sandboxes/<会话>/relay-attachments`（沙盒不可达），下载不进
  沙盒可写的共享附件桶；打包时按已校验的 inode 读（O_NOFOLLOW）。附件以 base64 随 `res.json` 返回
  （上限 32MB），沙盒侧用 O_EXCL 写进 outbox 下的子目录并替换占位路径。
- 只有服务 session tool 的 watcher 才在 outbox 写 `.botmux-session-tools` 标记；沙盒侧见到标记才走
  中转，仅凭据隔离的会话与未开开关的 bot 保持原路径。
- 其余凭证通道一并关闭：本 bot 的 lark-cli 密钥库（appsecret 密文 + master key）不再放行；
  `/api/sessions/<sid>/lark-tool-identity` 对 `mode: 'bot'` 返回 403（`--as user` 不受影响）。
- outbox 与附件桶对沙盒可写，宿主往里写都不跟随软链：`res.json` 用 `followTargetSymlink: false`，
  附件下载写临时文件后 rename，并在 rename 前复核目录 inode 未被换成软链。
- 开关随会话冻结，fork / 干净恢复、多人分道（principal lane）、v3 工作流 bot 快照都带着它；
  `BOTMUX_SANDBOX=1` 强制开 oncall 的会话也带。
- macOS 宿主 worker 进程 env 里有 `LARK_APP_SECRET`，同用户进程可用 `sysctl(KERN_PROCARGS2)` 读回
  （实测 `(allow default)` 下可读）。开关打开时 Seatbelt 多发两条：`(deny process-info* (target others))`
  与 `(deny sysctl-read (sysctl-name-prefix "kern.procargs"))`——实测必须两条同时才拦得住，单独任一条仍可读；
  不能 deny 对自身的 process-info（会让运行时直接崩）。Linux 靠 PID namespace。
- send-cred 两个写入点（worker 启动、feedback 配置改动）统一走 `writeSendCredFile`：**原地写、不换
  inode、内容没变不写**。Linux 对该路径的 mask 挂在目录项上，temp+rename 会换成新 inode 让运行中的
  pane 读到未遮罩的新文件；同级临时文件也会在 BOT_HOME 里短暂可读。跨进程写入与 feedback 的读改写用
  同一把文件锁串行化，写满全部字节并在失败时尽力恢复旧内容；CLI 读取只对撕裂 JSON 做有界重试，明确
  EPERM/EACCES 不重试。锁目标放在 `<数据目录>/send-cred-locks/` 的宿主私有目录，不使用 BOT_HOME
  同级锁文件，避免 Linux deny mask 把不存在的锁路径预建成目录后让后续更新 EISDIR。
- 附件文件名只取 basename，`..`/空名退回 file_key；Range 下载在 rename 前复核目录 inode；
  下载还要求目录 realpath 落在附件根下（`withinRoot`），防 `attachments/<appId>` 这一层被换成软链。
- macOS 可写目录能被整个 rename 走（子文件从未被打开，文件级 deny 不触发），再从可写位置读回；
  或换成软链让宿主写穿。开关打开时对 BOT_HOME 与 outbox 发 `(deny file-write-unlink (literal …))`
  （实测拦住 mv/rmdir、目录内 mkdir/touch/rename 不受影响）；watcher 另记住启动时 outbox 的 inode，
  被换掉就不写 `res.json`。Linux 上这两处是 bind mount，本就不能 rename。
- 判「这个 bot 的会话要不要扣密钥」统一走 `sandboxWithholdsBotSecret(botCfg)`（按 `resolveSandboxMode`
  含 env 强制后的实际沙盒档判），冻结、会议接收、工作流快照都用它。
- 附件下载的目录校验在 mkdir **之前**做（否则 mkdir -p 会顺着被换的祖先建到外面），校验通过的目录
  identity（dev/ino + 根内）一路带到最终 rename 前再核一次——等待网络那段是攻击窗口。宿主直接下载默认落在
  独立的 `host-attachments/<appId>`，两个平台都对沙盒**强制只读**，用户 `sandboxPaths` 的更深可写授权也不能重新打开；
  原 `attachments/<appId>` 只保留给沙盒内 `quoted` 等确实需要自己写桶的流程。宿主不再往这个可写桶下载，因而
  「校验→open/rename」之间换目录的跨进程竞态在结构上不成立；relay 覆盖仍让两个根指向同一个宿主私有目录。
  Linux direct sandbox 统一传入 `--cap-drop ALL`，移除包括 `CAP_SYS_ADMIN` 在内的全部能力，防止把只读挂载改为可写。
  支持 `--disable-userns` 的 bwrap 通过该选项限制嵌套 user namespace 配额。旧版 bwrap 在普通 direct sandbox 中
  通过 `--seccomp 3` 封堵创建入口：`unshare` 和 `clone` 携带 `CLONE_NEWUSER` 时返回 `EPERM`，
  `clone3` 一律返回 `ENOSYS`。直接调用 `clone3` 且没有回退到 `clone` 的程序会收到这个错误。
  启用网络策略的会话仍要求 bwrap 原生支持 `--disable-userns` 和 `--add-seccomp-fd`。
  `sandboxWithholdBotSecret` 打开时共享桶也保持只读。Range 下载的暂存文件在校验后同步打开、暂存名与目标文件名无关
  （避免 NAME_MAX）。

**沙盒目录的生命周期**（oncall / scratch / 仅凭据隔离一致，`<数据目录>/sandboxes/<会话>`）：

- 持久后端（tmux 等）的 worker 退出但不结束 CLI 时——daemon 重启 / 父进程退出 / 看门狗、
  话题转移、worker 崩溃——pane 仍在运行（Linux 上 outbox 以 inode bind 进 pane，scratch
  的 COW 根也在这棵树里），目录**保留**，由后继 worker 热重连、重启 outbox watcher 并重新
  发布 relay capability；只有真正关闭会话才删除。PTY 后端的 CLI 随 worker 一起结束，目录
  照旧清理（转移除外：替代 worker 会在同一棵树上冷启）。
- 热重连**绝不重建** outbox：新建的目录是 pane 看不到的另一个 inode。Linux 上原目录已丢失
  （例如由未含此修复的旧版本在重启时删掉）时不重连，改为 kill + 冷启；macOS scratch 仍按
  原逻辑原样重连。
- 全新启动在 pane 建立前失败时回滚目录；pane 一旦建立就立即标记保留，之后的任何失败出口（spawn 内
  FIFO / pipe-pane 失败、provenance 提交失败、Codex App 代际确认失败）只有在证实 pane 已消失后才回滚：
  tmux 由同一条服务端命令（`if-shell -F` 同时比较 server pid、会话 id、创建时间）终止本次新建的会话，
  无法确认终止则保留。
- 沙盒形态切换（开/关、oncall ↔ scratch ↔ credential-only）跨重启时收敛在一处：读出旧目录记录的形态
  （`scratch.json` / 挂载 → scratch，shim 与遮罩脚手架 → oncall，仅 outbox → credential-only），旧 pane
  不会以新形态热重连；证实旧 pane 已消失后先按旧形态拆除（scratch 先卸载），拆不干净则拒绝启动，
  然后才按新形态准备。同形态（冷启 / 转移）照旧复用。
- worker 已不在（崩溃后未重连）就关闭会话时，daemon 杀掉 backing pane 并确认消失后，按形态拆除目录：
  scratch 先卸载（子 bind → 子 overlay → 主 overlay → tmpfs 槽）再删除。
- daemon 的孤儿目录清扫只回收「会话已不活跃、且没有活进程引用」的目录，被保留的目录属于
  仍活跃的会话，不会被误删。通用清扫跳过 scratch 树（`scratch.json`，由 scratch 清扫先卸载再删），
  且任何删除路径遇到目录内（含自身）仍有挂载点一律跳过，绝不递归进挂载点——递归删除不会停在
  文件系统边界（实测 Bun 的 `rmSync` 会删进挂载点；Node 22 在挂载点 `rmdir` 先得 EBUSY 而止步），
  对仍挂载的 scratch 树等于遍历整个宿主文件系统。`scratch.json` 以临时文件 + rename 原子写入；
  旧版本留下的截断标记仍按 scratch 树处理：scratch 清扫在会话不活跃、无活进程引用、超过宽限期后
  按默认布局先卸载再删除，仍有挂载就保留。
- 全新启动认领 tmux 会话只认 `new-session -P -F` 在创建时原子打印的身份；重试时撞上的同名会话
  （`duplicate session`）无法证明归属，一律不认领、不终止。

### Linux 隔离判据

环境变量只是路由提示，不是安全边界。完整 bwrap 和仅凭据隔离 bwrap 在启动 CLI
前都会安装 seccomp 过滤器。对已支持的 ABI，默认过滤器只拒绝 `getpriority(PRIO_PROCESS, 1)`。
当普通 direct sandbox 使用缺少 `--disable-userns` 的 bwrap 时，同一份过滤器还会叠加上述嵌套 user namespace 阻断规则。内核会把规则传给 fork / exec 的后代；清空环境、
替换 HOME / 数据目录或再创建 namespace 都不能移除它。

CLI 通过 `os.getPriority(1)` 查询这个判据，只把成功且位于合法 nice 范围
`[-20, 19]` 的结果视为普通宿主。不能只匹配 EPERM：后代可以叠加 seccomp 规则
替换 errno，但不能恢复真实调用；即使伪造 errno 0，libc 返回的 nice 20 仍会被拒绝。
规则通过匿名管道传给 bwrap，不落可修改的配置文件，也不占用交互终端的 stdin。

确认处于隔离中的 `send` 不能因缺失 capability 或伪造进程标记降级为宿主直发；
daemon 不可达时，`delete` 等命令也不能退回离线写会话库。正常宿主 relay 不安装此
规则，普通宿主命令不依赖 HOME 中是否存在探针文件。

兼容边界：支持 Linux x64 / arm64 及其 i386 / ARM EABI / x32 调用约定；未知 ABI
或无法安装 seccomp 时拒绝启动，不静默关闭保护。查询 PID 1 的 nice 值会被拒绝，
查询当前进程优先级、调整优先级不受此规则影响。如果外层容器策略本来就禁止这个
查询，宿主命令也会按隔离处理，需要先核对外层策略，不能靠环境变量绕过。
隔离 pane 标记版本升至 15，旧 pane 必须冷启动一次才能获得新规则。

这是受信 CLI 的隔离分类防线，不代替文件和凭据隔离，也不承诺阻止修改 CLI 代码、
持有真实凭据后自行调用 API 或内核逃逸。规则继承与叠加语义见
[Linux seccomp 文档](https://docs.kernel.org/userspace-api/seccomp_filter.html)。

### 仅凭据隔离（credential-only）的发送通道与威胁模型

设备已注册、但 Bot 没开完整文件沙盒时，Linux 用仅凭据隔离 bwrap：`/` 整体可读写，
只把设备凭据目录、`.dashboard-secret*` 等宿主权威文件遮掉。这种形态下 pane 内的
`botmux send` 走与完整沙盒**同一条 relay**：

- 每个会话有自己的 outbox（`<数据目录>/sandboxes/<会话>/outbox`），以读写 bind
  挂进 pane；`BOTMUX_SEND_RELAY` 由 bwrap 的 `--setenv` 注入（tmux 后端不会把
  `BOTMUX*` 变量送进 pane，只靠 worker 的环境变量送不到）。
- `<数据目录>/sandboxes` 整体被 tmpfs 遮住，只重新挂上本会话的 outbox：每个 outbox
  里都有该会话的 relay capability，不能让一个 pane 读到兄弟会话的。
- daemon 重启 / 父进程退出、话题转移、挂起时，持久 pane 仍在运行，outbox 保留；
  只有真正关闭会话才删除。热重连复用原 outbox 目录并重新发布 capability；原目录
  已丢失时不重连，改为 kill + 冷启。
- bwrap 同时注入 `BOTMUX_SEND_RELAY_SCOPE=send`，标明这是 credential-only 的 relay。
  `botmux send` 总是走 relay；`botmux dispatch` 按形态分流：
  - `--bot-app` 形态（含 `--into`、`--chat-id`、`--delegate`）继续走 relay：宿主侧
    持有 `.dashboard-secret`，负责建立 talk-only chat grant（pane 内该文件被遮住）；
    relay 下的 `--into <om_根消息>` 由宿主侧投递路由核对该根消息确实在目标群里
    （`dispatch_chat_mismatch`）。
  - relay 不接受的 `--bot`、`--repo`、`--standby`、`--model`、`--reasoning-effort`
    走直连：该形态下 `bots.json` 与 managed-origin capability 可读，直连全流程不依赖被
    遮住的 secret。
  - `--bot-app` 与上述直连选项混用时直接拒绝（两条路径都无法完成）。
  - 直连同样受 Codex App 输出 sink 约束：daemon 的种子注册 / 投递路由对 capability 鉴权
    的调用方（隔离 pane）复用 `/api/send` 的同一判定，本轮输出被限定到 `http_wait` /
    `http_async` / `suppressed` 时拒绝（`origin_not_sendable`），与 relay 侧一致。
  - 完整沙盒不注入该标记，dispatch 仍只走 relay。
- 隔离 pane 标记版本因此升至 17（16 引入 outbox，17 引入 scope 标记），旧 pane 冷启动一次。

**威胁模型 / 已知边界**：设备凭据隔离（包括 credential-only）防的是 agent **无意中
读到**设备凭据，不是对抗恶意 agent 的代码完整性边界。credential-only pane 对 `/` 可写，
因此可以改动本机 botmux 的构建产物（如 `dist/cli.js`）及其依赖；宿主侧 outbox watcher
会在 pane 外以同一份 CLI 重新执行请求，daemon 之后启动 worker / CLI 时同样会执行这些
文件。也就是说，被篡改的构建产物会在宿主执行——这在引入 relay 之前就成立，relay 没有
增加新能力。需要防恶意代码时请开启完整文件沙盒（只读挂载 botmux 安装目录），或使用
远端执行后端。

## no-transport 会话（apiOnly / HTTP virtual）跟随本地配置

no-transport 会话（core-only `apiOnly` bot、或 `http_async_*`/`http_wait_*` HTTP virtual 会话）**不被自动强制文件隔离**。它们的磁盘可读写范围和普通聊天会话一样，只由 bot 自己的 `sandbox`/`readIsolation` 配置决定：没配 → 不隔离（以同一 OS 用户身份对宿主文件有完整**读写**权，能读宿主 `bots.json`、也能改写宿主配置）；配了 → 照常隔离。

> 早先版本曾把「会话没有飞书 transport 通道」当作强制隔离条件（no-transport ⇒ 一律关进沙盒）。现已去掉这条写死的强制，改为跟随 owner 自己的配置——单 bot 部署 / 载荷可信时不再被无谓束缚。**多 bot 同机**、且担心某个半受信任的 no-transport 会话横向读到**兄弟 bot 的凭证**（`bots.json` 里各 bot 的 app secret）时，需 owner **显式**给该 bot 开 `sandbox`（或 `readIsolation` / 全局 `BOTMUX_SANDBOX=1`）。不开沙盒时 agent 拿到的是同一 OS 用户的宿主读写能力：不仅能读出各 bot secret，还能据此直接调 Lark API、或改写宿主上的任意配置——这正是「载荷可信」这一前提要承担的信任面。

两条与文件沙盒正交、不受此放宽影响的边界仍在：① **本 bot 自己的 transport secret 不进 CLI 进程 env**（gated on transport 能力）——这只关闭 **Botmux 内建的 transport 调用链**（本 bot 的 send 路径），**不构成恶意代码下的凭证隔离**：不开沙盒时 agent 仍能从磁盘 `bots.json` 读出 secret 自行调 Lark；② enrolled 设备上的 **device-credential 强制隔离**独立生效，与本开关无关。

## 落盘（改动去向）

fs-policy 模型下 agent 在 **readWrite 白名单区（含 workingDir）直接写宿主真实文件**——改动即时落盘，不再是「副本 + 补丁交回」。沙盒的作用是把可写面收敛到白名单：项目目录可写、认证目录可写，白名单之外（别的项目、别的会话、`~/.ssh`/`~/.aws`、`bots.json`、各类密钥）一律读不到写不了。

## 已验证（本机实测）

- 文件隔离：白名单之外的宿主密钥/家目录读不到，未授权路径不存在
- authPaths：codex `~/.codex`（含 SQLite DB）真实 `--bind` 进得去、能起；未授权的兄弟会话/项目进不去
- send 中转：沙盒内 `botmux send`（含文件附件）→ outbox → daemon 代投 → 真实到达飞书，全程零凭证入沙盒
- 真实 worker：codex 经 worker spawn 钩子在 bwrap 内正常启动运行
- macOS：同一份 policy 经 Seatbelt（`sandbox-exec -f <profile>`）落地，deny 路径被挡、正常路径可跑

## 开源 CLI 兼容性（白名单隔离，Linux）

每格都是真实 worker（`dist/worker.js`，`sandbox: "oncall"`）+ 真实 CLI，tmux / pty 两个后端各跑一遍。CLI 用假 key 指向本机回环上的脚本化模型，由它让 CLI 调一次 shell 工具。检查项：

- 启动：worker 报 ready，CLI 没有退出
- 首轮收发：消息送到模型，并且一轮跑完
- shell 工具：工具调用在沙盒里真的执行了
- 工作目录读写：写入的文件在宿主上能看到
- 联网：沙盒内 HTTPS 访问公网模型 API，返回任意状态码即算通
- botmux send：沙盒内的 send 经 outbox 到了宿主
- 宿主凭证不可读：家目录下的探针文件读不到
- /restart 恢复：重启后接回同一段对话（模型在第二轮的历史里看到第一轮）

脚本在 `scripts/oncall-cli-matrix/`，必须在 isolate-run 里跑，详见 `lab.sh` 开头的注释。

实测时间 2026-10-30（Antigravity 行 2026-11-01 复测），宿主 Linux 5.15（root daemon），CLI 版本：Claude Code 2.1.312、Codex 0.164.0、Antigravity（agy）1.4.12、OpenCode 1.19.3、Kimi 0.31.0、Pi 1.3.0、Oh My Pi 18.10.1、Grok 1.0.70。Antigravity、Kimi 的「/restart 恢复」一列是接上会话恢复之后复测的结果（开沙盒、不开沙盒都通过）。Gemini CLI 停维，矩阵行 2026-11-01 起被 Antigravity 取代，适配器已移除。

| CLI | 后端 | 启动 | 首轮收发 | shell 工具 | 工作目录读写 | 联网 | botmux send | 宿主凭证不可读 | /restart 恢复 |
|---|---|---|---|---|---|---|---|---|---|
| Claude Code | tmux | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| Claude Code | pty | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| Codex | tmux | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| Codex | pty | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| Codex App | tmux | ⛔ 按设计拒绝启动（见下）| — | — | — | — | — | — | — |
| Codex App | pty | ⛔ 按设计拒绝启动（见下）| — | — | — | — | — | — | — |
| Antigravity（agy） | tmux | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| Antigravity（agy） | pty | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| OpenCode | tmux | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| OpenCode | pty | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| Kimi | tmux | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| Kimi | pty | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| Pi | tmux | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| Pi | pty | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| Oh My Pi | tmux | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| Oh My Pi | pty | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| Grok | tmux | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| Grok | pty | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| OpenCode（配置写在 `~/.config/opencode/opencode.json`） | tmux | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| OpenCode（配置写在 `~/.config/opencode/opencode.json`） | pty | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |


**不在表里的 CLI**

- 闭源 / 公司内部（本次不在范围）：Seed、Relay、Aiden、CoCo、TRAE（traex）、MTR、Mira、Mir CLI、Genius、ebsd、Riff、Mojo、Remote Runner。Riff、Remote Runner 和全远端的 Mojo 不在本机执行，本地沙盒不包裹；在本机执行的 Mojo 开沙盒会拒绝启动。
- Codex App：Linux 文件沙盒下按设计拒绝启动（runner 的控制 socket 与 bootstrap 文件在沙盒里不可见），开了白名单隔离的 bot 请改用 Codex。
- 本机没能配通假模型、未验证：OpenCode 2（不开沙盒时假模型配置也不生效）、Hermes（本机有宿主侧的命令拦截，不开沙盒也起不来）。
- 只能用官方账号调模型、未验证模型调用：Cursor、Copilot、Kiro。（Antigravity 2026-11-01 起已用 `modelProvider: "gemini"` + 假模型按上表实测，不再在此列。）
- 本机未安装、未验证：DeepSeek Harness（dsh / dsh-tui）、MiniMax Code、Reasonix、MiMoCode、CodeM、ZCode。

**本次为白名单隔离补的路径**（每项都只放行该 CLI 自己的目录）

这些目录是读写放行的，里面也有 CLI 会自动加载并执行的内容：Pi 的 `extensions/`、Antigravity 的 `config/hooks.json`、OpenCode 的 `plugin/`。所以沙盒里的 agent 写进去的东西，之后同机不开沙盒的同一个 CLI 也会加载。这与 Codex（`config.toml`）、Oh My Pi、MiMoCode 原有的整目录读写是同一类问题，属于跨适配器的收紧项，这次没有改。

- Antigravity：`~/.gemini` 整个目录读写放行（原有的放行，本次没有改）。
  - 已知边界：这包括 `antigravity-cli/` 下的 OAuth token、`history.jsonl`、`brain/` 和 `config/hooks.json`；同机其它 Antigravity 会话的记录在沙盒里也能读到。
- Pi：`~/.pi/agent` 整个目录，但把共享的 `sessions/` 遮掉，只重新放行本会话的 `sessions/botmux/<会话 id>`，并给 Pi 传 `--session-dir`（与 Oh My Pi / ebsd 同一做法；scratch 不传，那里整盘都是一次性副本）。会话文件的位置跟着会话走：开沙盒恢复一个原来不开沙盒的会话时，先把按工作目录分组的子目录里的旧文件复制进来；一个会话一旦在自己的目录下有了文件，之后不开沙盒重启、关闭态卡片和本地终端给出的恢复命令都继续用它，桥接也只读它；会话 `/cd` 到新目录后再恢复时，新目录的旧记录同样先复制进来。原来看不到 `models.json` / `settings.json`，Pi 退回内置 provider，请求根本没发给配置的模型；会话文件也只写在沙盒的临时 tmpfs 里，宿主侧的桥接读不到。不开沙盒的 Pi 会话布局不变。
- OpenCode：加放行 `~/.config/opencode`（读写）。原来看不到这里的 `opencode.json`，按配置文件配的 provider 失效，退回 OpenCode 自带的托管模型；botmux 的 ask 插件也加载不了。OpenCode 每次启动都会往这里装插件依赖，只读挂载会让它直接退出。
- Kimi：放行整个 `~/.kimi-code`（`bin/` 只读）。原来只放行 `credentials/` 和 `oauth/`，会话记录和 `session_index.jsonl` 都写在沙盒的临时 tmpfs 里，恢复必然新开会话。
  - 已知边界：同机其它 Kimi 会话的记录在沙盒里也能读到，与 Antigravity 相同。
- 所有 CLI（只限白名单隔离；scratch 与仅凭据隔离不设）：daemon 以 root 运行时，沙盒内设 `TAR_OPTIONS=--no-same-owner`。`--unshare-user` 只映射当前 uid，GNU tar 以 root 身份解包别人的归档时 chown 失败。Pi 每次启动都会重新下载 fd / rg，启动期间会吞掉送进来的第一条输入。

## 个人助理模式（`assistantMode`）：按主人收窄的沙盒

用户文档见 docs-site `assistant-mode.md`，设计见 `docs/design/2026-11-20-assistant-mode.md`。这里只记沙盒与凭证层的事实。

- 只在 `sandbox: true`（oncall 白名单）下工作；`off` / `scratch` 一律拒绝 spawn（worker 侧 fail-closed，不退回共享目录）。worker-pool 每次 fork 前还会重新核对归属表：会话没有 owner、或归属已变（管理员换人 / 主人退群）→ 拒绝。
- fs-policy 的 `botHome` 传的是主人的 `USER_HOME = <BOT_HOME>/users/<open_id>`，所以真 `BOT_HOME`（含 bot 级 `claude/` 与别人的 `users/*`）留在 botmux 根的 deny 里；`roleLibrarySubtree` 为空（不授角色库）；新增 ctx `attachmentsBucket`，把整 bot 的 `attachments/<appId>` readWrite 换成 `attachments/<appId>/u/<open_id>`；宿主下载另走 `hostAttachmentsBucket` 对应的 `host-attachments/<appId>/u/<open_id>`，该 owner 只读区与其它 owner 隔离且不能由用户路径重新打开写入。`session-stores/<appId>` **不授**（sessions.db 里存着每个会话最近一条用户输入，不是纯元数据）；CLI 经 `dashboard-daemons` 发现 daemon、走 IPC 解析会话，`botmux list` 在助理沙盒里为空；真 BOT_HOME（含明文 app secret 的 `send-cred.json`）与 lark-cli 自己的 `appsecret_<appId>.enc` + 主密钥都不给——拿到任一个就能自己换 tenant token，绕过下面的 IPC 闸。助理模式隐含 `sandboxWithholdBotSecret`（`sandboxWithholdsBotSecret()` 与 bot-registry 规范化两处都认 `assistantMode`）：`botmux send` / `history` / `quoted` 经 outbox 由宿主代执行（见上文 session-tool 中转），`quoted` 的附件在宿主上落 `relay-attachments/<appId>/u/<open_id>/…` 再回传；`botmux list` 要读会话库，仍不可用。
- CLI 数据目录（`CLAUDE_CONFIG_DIR`）= `<USER_HOME>/claude`。凭证副本经 `stripRefreshToken()`：`claudeAiOauth.refreshToken` 替换成 `botmux-assistant-mode-no-refresh`。会话只拿 AT 干活；AT 过期时它自己刷新失败、只伤自己这份副本，永远碰不到共享账号的 RT。**中央刷新分发脚本要把 glob 扩到 `bots/*/users/*/claude/.credentials.json`**（本机是 `~/.cred-keeper/hooks/on-refreshed-default.sh`），否则主人副本在 AT 到期后全部失效。
- `assistantTemplateDir`（缺省 = bot 默认工作目录）在每次 spawn 前覆盖同步进 `work/`：模板有的覆盖、模板没有的保留；源端符号链接跳过，**目标端**任何一层是链接先删再写（owner 可写 work/，能把文件链到别人目录，worker 在宿主上跑不受沙盒约束），文件经 O_EXCL 临时名 + rename 落盘；模板目录不存在 → 拒绝 spawn。同理，冷启动前清掉 `USER_HOME/claude`、`USER_HOME/codex` 顶层的符号链接，凭证副本以 O_NOFOLLOW 原子写——否则 owner 把 `.credentials.json` / `settings.json` 链到共享 `~/.claude/` 就能让宿主替他改写全机共享登录或 hooks。
- 宿主侧闸：`lark-tool-identity` IPC 的 `mode=bot` 对助理模式会话回 403；角色切换 IPC 回 403；`/cd` `/repo` 回「目录固定」；`botmux history --session-id` / `quoted` 只接受同一主人的会话、`quoted` 只接受本群消息；`botmux list` 只列同一主人。
- 归属表：`<dataDir>/assistant-owners/<appId>.json`（0600），记录 `chatId → {openId, since, how, left?}`；`how ∈ p2p|session-group|bot-added|claimed|admin`。判定顺序：私聊 = 发消息人；群 = **表优先**（`left` 记录 = 待认领，`/group` 会话群的建群人退群也停服），无记录时 `/group` 会话群归建群人。归属变更（claim / admin 改绑 / 退群）与 `/botconfig assistantMode on` 都会停掉该群（或整 bot）的活 worker；worker-pool 每次 fork 前重核归属，不匹配的会话直接退役，下一条消息按当前归属重建。

## 后续

- 沙盒目录 GC / 生命周期
- 出口网络管控（升级到「不止隔离文件」时）
