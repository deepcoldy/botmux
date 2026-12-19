# 宿主 API 的域名代理分流

宿主专用 CONNECT 代理有独立的并发额度。将它写入全局 `HTTPS_PROXY` 会使飞书长连接和其它 API 请求共用额度；即使代理最终直连其它目标，连接仍占用代理名额。

宿主管理员可在私有 `.env` 配置 `BOTMUX_BYTEDCLI_API_PROXY_ROUTES`，值为 JSON 数组，例如 `[{"hostname":"service.example","proxy":"http://127.0.0.1:9476"}]`。规则只允许精确域名，不接受通配符；代理只允许 HTTP(S) CONNECT 地址。认证信息只能保存在宿主私有配置，不能写入 Bot 配置或命令声明。

daemon 启动时解析并冻结规则。托管 HTTP API 请求先按 URL 的域名选择专用代理，未匹配时沿用冻结的 HTTP(S)_PROXY 和 NO_PROXY。专用规则优先于 NO_PROXY，以免原有内网例外导致专用服务误走直连。规则不会改变凭据获取、原生 CLI、MCP、Git 或飞书的出口。无规则时保留现有行为；无效规则使 broker 不可用，错误信息不包含配置值。

本机真实 SelfDo 域名由安装器提供，公开测试使用 `service.example.test`。代理安装器保留原通用出口与例外规则，将专用代理从全局 HTTPS_PROXY 改为上述宿主规则；旧安装用私有快照恢复通用出口，保留当前 Bot 配置及其他宿主设置。安装器仍阻止任务继承代理认证信息。修改网络配置后按现有验收流程重启 daemon。

影响面：所有 CLI/后端共享的托管 API 请求路径，但仅匹配已配置域名时改变出口；普通机器人、原生执行和未匹配的托管 API 保持原有行为。URL 与环境解析使用跨平台标准 API，Linux 实测，macOS 由构建和行为测试覆盖。

验证需证明精确匹配、相似域名拒绝、原出口及 NO_PROXY 保留、规则冻结与凭据不进入任务；通过真实请求组件及本地假代理复现专用代理满额时其他目标仍正常发送。部署后检查三个 daemon 不再把 9476 用作全局代理，并用不携带 JWT 的 SelfDo 只读网络探测验证路由。

## 按域名固定直连地址族

部分服务的 IPv4 能建立 TCP 连接，但 TLS 握手不可用，此时 TCP 的双栈回退不会自动切换到 IPv6。宿主可配置 `BOTMUX_BYTEDCLI_API_DIRECT_ROUTES`，例如 `[{"hostname":"service.example.test","family":6}]`，明确让该域名直接使用 IPv6；`family` 仅接受数值 4 或 6。配置同样在 host layout 和 transport 创建时冻结，不读取任务的环境。

该配置只影响精确匹配的托管 HTTP API，使用正常 DNS 与原有 TLS 证书校验；其它域名仍走专用代理、通用代理或原有 NO_PROXY 规则。一个域名同时登记专用代理和直连规则时拒绝启动 broker，不静默决定优先级。无效、重复、通配域名和额外字段都拒绝。该变量在 CLI 子进程环境中被移除，不成为任务侧网络出口。

影响面仍是所有 CLI/后端共用的宿主 HTTP API transport。行为测试用 IPv4 TCP 已连通但 TLS 不响应、IPv6 HTTPS 正常的双栈夹具证明实际地址族选择，且不可信证书仍被拒绝。业务服务的具体域名和验收规则由业务仓库维护。
