# 受管 Skill 最终 API

原迁移目录版本 `2026-11-27.2`，原生 CLI 审核版本 `0.199.0`。严格模式的 `bytedcli --json skill-api <operationId去掉skill-api.前缀> --request '<JSON>'` 进入原有 broker/executor；目标、方法、headers、effect 和 credential realm 来自当前宿主配置，调用方不能传 URL、JWT、cookie、账号或执行身份。配置与迁移见 [命令配置](bytedcli-command-registry.md)。

大请求使用 `--body-file <Agent文件>` 或 `--body-file -`。现有 CLI client 在 Agent 内快照文件/标准输入，host 只消费有界字节，不读取调用方提供的宿主路径。总输入上限 2 MiB（附件 base64 和 JSON 合计），小请求 argv 上限 64 KiB；提供的 helper 自动写入私有临时 JSON 并清理。host 重解析输入，复用 lease、authority/current 检查、写前 intent、输出限额、脱敏、重复请求缓存和写入结果未知语义；未知结果不自动重试。

## 失败诊断

托管 HTTP 失败的响应和结果审计可携带 `upstream`，仅包含经过长度、字符和凭据检查的 `httpStatus`、`businessCode`、`logId`。业务错误码优先取 `error.code`，兼容顶层 `code` / `error_code`；日志标识取 `x-tt-logid` 或 `x-request-id`。HTTP 200 的业务失败仍然是失败。非 JSON 响应也保留已收到的状态码和日志标识，响应正文、错误消息和任意 headers 不进入这些字段。

派发后的写操作失败继续返回 `write_outcome_unknown`，并用 `failureCode` 保留转换前的 Broker 错误。CLI 保持原有错误行和退出码，另输出诊断行，例如：

```text
bytedcli: write_outcome_unknown (requestId=local-request)
bytedcli: failureCode=upstream_failed httpStatus=200 businessCode=RESOURCE_FORBIDDEN logId=upstream-request
```

这些字段解释失败原因，不证明写入未发生，也不授权自动重试。旧宿主响应可省略这些字段；历史审计中已丢弃的上游详情无法补回。

## 插件权限模板

业务权限模板通过外部插件的 `dist/bytedcli/operation-presets.json` 注入。Botmux 负责严格校验、按当前机器人启用的插件发现模板，并提供通用 Dashboard 应用入口；插件启用不会自动授权。配置格式、版本检查和安装更新语义见 [插件 ByteCLI 权限预设](plugin-bytedcli-operation-presets.md)。

Skill 名称仅作来源归档，不能声明权限；同一规范命令被多个 Skill 使用时共享一条规则。机器身份规则可指定已审核写操作；宿主显式 actor/deny 始终优先，未登记命令仍使用触发者身份。业务选择与覆盖台账由各插件维护。

## Realm 与宿主前提

- BITS、Argos、SelfDo、MindAI 使用被选择的 ByteCloud lease。release GET、关联研发单 POST list 和 PUT approvers 分别计为 read/read/write。SelfDo `GET /quest/draft/creation/<jobId>` 会推进建单，计为 write。MindAI create/resume/upload 为 write，auth/events 为 read；events 每次最多收集 15 秒完整 SSE 帧，helper 通过 Last-Event-ID 继续监听，原 watch 总超时仍生效。
- Picko ES 的固定 psm/index/lf/GET DSL 进入 GDPR realm：实际 HTTP POST 是 Kibana console proxy 携带只读搜索 DSL。宿主启动前显式设置 `BOTMUX_BYTEDCLI_GDPR_MACHINE_FILE` 指向已有平台登录缓存中的纯 GDPR JWT；文件须为当前用户持有、私有权限、普通文件、单 hardlink、无 symlink，且有效期超过 60 秒。凭据续期由通用 GDPR resolver 处理，配置与失败语义见下节；不扫描默认凭据路径。指纹绑定 GDPR realm、受保护文件和凭据，不把 JWT 自述 subject 伪装为已核验 ByteCloud 账号。actor GDPR 尚无已验证个人来源，直接拒绝，绝不借用 machine cookie。
- Oncall retrieval 需要启动时显式设置 `BOTMUX_BYTEDCLI_MCP_PROXY_ROOT` 指向已安装的 `@byted/mcp-proxy@1.3.21`。固定 Node/包树完整性，bwrap 最小环境只注入被选 lease 的 `USER_JWT_TOKEN`；固定 PSM、CN、retrieval 工具、space 12、目录 69/71。代理自身可在启动时发现该固定服务的工具，caller 不能改服务器或工具。没有 npx 下载、Agent JWT 导出或继承宿主 secrets。
- HTTP 只使用冻结的启动网络环境与 CA 内容，强制 TLS 校验，不跟随 redirect，不回传上游日志正文。`SSL_CERT_DIR` 暂不支持且 HTTP fail closed；不影响原生操作。`SSL_CERT_FILE`/`NODE_EXTRA_CA_CERTS` 支持。没有使用 live 认证或业务网络证明实际账号权限。

## 源码与安装交付

受管 Skill 应使用已有 broker CLI/API，不向 Agent 注入 JWT、cookie 或业务上游 URL。Skill 包维护者负责在发布物中适配受管入口，保留已有 dry-run 与业务确认语义；Lark、ByteCloud 和 GDPR 属于不同凭据域。

未找到 MindAI 与 Picko ES 的源码仓，提供 [版本绑定安装产物](artifacts/bytedcli-managed-skills/)。对目标副本先执行：

```sh
python3 docs/artifacts/bytedcli-managed-skills/install.py mindai --root /absolute/path/to/mindai-chart-generation
python3 docs/artifacts/bytedcli-managed-skills/install.py picko --root /absolute/path/to/picko-es-tag-distribution
```

默认只校验；确认目标版本后在相同命令追加 `--apply`。所有 input/output SHA-256 都在 manifest，原版本不匹配即拒绝，所有检查先完成再逐文件原子替换，已安装可重复校验。恢复时使用原 source/release 副本；不要把源码提交或安装产物视为已部署版本。安装产物仅适配指定版本，部署状态由本机维护记录单独保存。

## 宿主 GDPR 凭据续期

GDPR realm 只接收宿主配置的 machine 凭据。`BOTMUX_BYTEDCLI_GDPR_MACHINE_FILE` 指向纯 JWT 文件，父目录须私有且无 symlink，文件须当前用户持有、0600、普通文件、单 hardlink。读取 fresh 缓存和续期都核验父目录，lease 复核时也拒绝目录换代或变公开。配置使用解析后的绝对路径；macOS 的 `/var`、`/tmp` 等系统 symlink 也须解析成真实路径。actor realm 没有已验证个人来源时仍拒绝，不能借用 machine 凭据。

宿主冻结已安装的 `~/.local/bin/doas`、`/usr/local/bin/doas` 或 `/usr/bin/doas`；也可用绝对路径 `BOTMUX_BYTEDCLI_GDPR_DOAS_BIN` 明确选定。`BOTMUX_BYTEDCLI_GDPR_DOAS_TMPDIR` 固定 DoAs 临时根目录，默认是 JWT 文件的父目录；GDPR 登录缓存位于其中的 `doas-<uid>`。`BOTMUX_BYTEDCLI_GDPR_DOAS_IDENTITY_DIR` 固定 identity directory，默认与该缓存目录相同。DoAs GDPR 的登录缓存独立于 `--identity-dir`，因此两处均被冻结并对会话隐藏；复用 `/tmp/doas-<uid>` 的既有授权时显式设置 TMPDIR 为 `/tmp`。首次登录也使用相同 TMPDIR。凭据、续期临时文件及锁均对会话隐藏。首次授权由管理员在宿主完成，不能在 Agent 会话中登录、安装 DoAs 或导出 token。

文件缺失或有效期不足 60 秒时，resolver 使用跨进程锁，重新读取缓存后以固定 `--login-type deviceflow --type gdpr --env cn --no-interaction --identity-dir <目录> --print-env --write <临时文件>` 获取新凭据。只接受安全且足够新鲜的 JWT；文件 fsync 后原子替换并刷新目录，不清理共享 DoAs 缓存。续期期间管理员修改/删除文件时拒绝覆盖。正常查询不触发凭据命令；旧 lease 在换代后失效，结果缓存不能绕过凭据复核。

DoAs 最长执行 30 秒，输出最多 64 KiB，锁等待最多 35 秒；调用者原有 deadline 仍约束整个请求。取消或权限撤销后不发布新缓存、不开始业务请求。非交互登录失败（包括退出码 0 却没有 token 文件）返回 `gdpr_login_required`，客户端提示管理员在同一 identity directory 下重新登录；命令原始 stdout/stderr 不进入响应或审计。续期后查询仅执行一次，不自动重放上游请求。

### 续期异常验证

新增 22 项真实文件、锁、子进程与可控时钟探针，覆盖人工删除/同 token 替换/symlink 替换、撤权和取消、慢续期与并发等待、锁等待取消和超时、原子发布后读取 EIO、旧 lease 的安全窗口及 DoAs 配置冻结。

发现的 P2：fresh 缓存绕过父目录检查，0755 或 symlink 父目录也能得到 lease。修复后读取、lease 复核和续期期间的目录换代全部拒绝。发布成功后读取失败的下一轮复用已发布凭据，不重复续期。

移除私有目录检查、管理员文件变更守卫、完成后的取消检查、新输出 fresh 检查、锁内凭据复用、lease 安全窗口、锁等待取消或 DoAs 配置冻结，共 8 类变异均触发失败；使用 fenced-run 的临时源码副本执行。

实际验证：`bun run test -- test/bytedcli-gdpr-renewal-adversarial.test.ts test/bytedcli-gdpr-renewal.test.ts test/bytedcli-gdpr-lease.test.ts test/test-hygiene.test.ts`，4 文件 75 项通过；Bun 运行时原续期与 lease 测试 25 项通过；部署验收的 Picko ES 真实 resolver/executor/HTTP adapter 续期用例通过。运行平台为 Linux，macOS 夹具采用解析后的临时目录以符合目录边界。
