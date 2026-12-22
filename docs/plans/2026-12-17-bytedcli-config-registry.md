# bytedcli 全量命令配置化实现计划

本计划实现会话中已确认的方案：业务命令路径、参数、分类、执行方式和身份规则由宿主落盘配置决定，取消运行时静态业务目录；旧默认只用于首次迁移，不覆盖修改后的配置。本机一次切换，其他安装自动等价迁移。

## 不变量

- 保留 operation ID、旧身份规则、授权关系、会话与审计历史；未开启的 Bot 不自动开启。
- 未登记调用沿用 unknown/actor；命中声明而参数非法不得退回未登记调用。
- 宿主 deny/actor 优先于 Bot machine；配置更新不借用下一轮的身份或自动重试业务。
- 配置没有 JavaScript、shell、模块导入、动态执行或凭据；使用有预算的通用校验和模板解释器。
- 三类声明全部覆盖：legacy grammar、业务精确签名、managed Skill API；SQL/int64/JSON/时间窗与文件快照等语义等价迁移。
- 配置先完整验证和编译，再原子激活；故障保留旧版本和候选文件。迁移幂等，支持比较、导出、恢复。
- Bun 1.4.4；不 install；临时探针必须 fenced-run；测试遵守仓库 HOME/tmux/systemd 围栏。
- 修改完集中 build、必需部署验收、daemon:restart；不 push/tag。

## 接口与所有权

统一资产 `botmux.bytedcli-command-registry.v3` 含 cliVersion、catalogVersion、grammar、business、apis、unmatched。完整资产首次从迁移种子物化到宿主私有目录；进程读取已激活版本。旧 v1/v2 policy 作为身份层兼容，不再限制新声明的路径。

### Task 1: 通用校验与业务配置

- [x] 提供纯通用 schema 校验、模板/条件解释器（不 eval），明确输入和节点预算。
- [x] 转换所有 business 精确签名为 JSON 数据；按旧测试与固定对照样本验证等价。
- [x] business wrapper 编译传入数据，SQL 与无损整数仅通过通用算子使用。
- [x] 保留旧导出作为兼容入口，生产 parser 使用当前配置快照。

### Task 2: 受管 API 配置

- [x] 转换所有 managed Skill API 为 JSON schema、约束和请求模板。
- [x] 宿主地址、headers、body、effect、realm、Duty 格式来自配置；Agent 只提交校验过的输入。
- [x] 旧 API 导出编译配置，通用模板不执行任意代码，按现有 API 测试验证。

### Task 3: 迁移存储与执行集成

- [x] 建立完整 registry parser、私有文件安全读取、版本候选/指针/备份及原子迁移。
- [x] broker/authority/executor 使用同一冻结快照，检查当前 revision；help/status/命令发现读取动态目录。
- [x] 旧 grammar 编译改为输入数据；默认读取迁移种子只发生在首次物化，后续配置删除/损坏明确失败。
- [x] 新命令允许与旧目录路径编辑，不留下静态目录在身份解析和 Dashboard 中拦截。
- [x] CLI 提供 inspect/export/validate/apply/rollback；确认迁移差分与配置激活不会重复执行业务。

### Task 4: Dashboard 配置

- [x] 提供管理员 registry 查看、导入、编辑、校验、差异、保存和回滚入口。
- [x] 命令策略列表读取宿主目录；页面显示声明来源、最终身份和当前版本。
- [x] 保留旧 API 兼容；旧客户端保存不丢新声明；身份面板继续保留所有 Bot 规则。
- [x] 行为浏览器验证与截图，schema/参数文案无需暴露内部实现。

### Task 5: 本机切换、对抗复核与部署

- [x] 全量导入当前宿主和 Bot policy；等价报告核验，Slardar ev-type 放开单独作为配置 diff。
- [x] 两个现有混合 Bot 保留规则，未开启 Bot 保持关闭。
- [x] 对配置半写、人工干预、长调用交叠、迁移重入与回滚做真实组件+可控时钟的独立复核和变异复验。
- [ ] 定向测试、构建、全量必要回归及部署验收；SelfDo 继续采用本会话明确授权的排除，配置和测试 Bot 完成后恢复。
- [ ] 汇总实际验证结果与边界；不完成所有清单不宣称全量完成。

## 当前进度

2026-12-17：开始实现，基线 e9f282c31，工作区 clean，分支 feat/bytedcli-session-audit。所有实现和迁移均已获用户授权。

实现进展：54 个业务声明、22 个受管 API、18 个旧 grammar 声明的数据转换已落地。业务转换执行了 895 组旧/新组件对照，API 转换执行了 770 组对照；各自定向行为测试通过。Dashboard 统一配置页及动态身份列表的浏览器行为验证通过。

迁移存储和执行集成正在完成：registry-store 使用现有 withFileLockSync；bootstrap journal 解决首次迁移半写并在已提交后消费；FD 再验证权限/链接数/所有者/inode，持锁后重复目录身份检查。独立实证复核覆盖人工干预、两进程 CAS/ABA、部分落盘、长调用与配置更新交叠，发现问题已逐项修复，仍需对最新修法做最终复验。

旧配置兼容采用 legacyCustomSources + legacyCustomBaseline 做逐路径差量合并：未改旧字段不复活 registry 删除项；旧客户端单项身份编辑不覆盖后来新增的 registry 声明。API 控制版本同时包括活跃 registry 与旧 policy 变化；写入候选前验证原有 operation ID 引用。

当前已完成实现、构建、浏览器验证与本机配置迁移。原配置等价版本为 267e605d151e887d1c7362525172c2f3dcd35348da47c58d5537c674e5207541，Slardar 扩展后的版本为 1deab1982cc2e300717ebb48bb3fa8ddc02a2354978e2d7550ddec992f9c3073。唯一配置差异是 slardar.web.data.list.mix-profile 的事件类型及对应匹配条件；bots.json 字节未改，两套 89 条身份规则、各 15 条登记命令以及未开启 Bot 的状态均保留。

验证：74 文件首轮 1479 用例通过；旧审计断言与编译夹具修正后六文件 155 用例通过。最终 76 文件 1564 用例通过，剩余旧 Bun wrapper 对静态客户端提前拒绝的断言已更新为宿主分类语义并定向复验。三个浏览器文件通过（新页面两文件、旧布局一文件），完整 HTTP Slardar 三种事件类型无个人授权、机器凭据、成功与配置版本审计通过。bun run build 通过，包括域名与编译资源检查。部署验收采用本会话明确授权的 SelfDo 排除。首轮遇飞书 HTTP 502 导致一项失败、两项未执行；第二轮 21 项全部通过、daemon 重启成功，原部署配置精确恢复、专用测试 Bot 恢复。Git 参数名单收窄的最后补充校验需要构建与最终部署验收。

## 独立异常场景与修复证据

- P2，首次迁移版本落盘后活动指针失败：真实组件重启探针复现迁移被卡住；bootstrap journal 支持恢复，已提交后消费旧 journal，避免后续配置被重置。
- P2，私有路径或文件在读取/持锁期间被替换：真实组件替换权限、inode、目录与双进程锁探针；FD 再验证与持锁目录身份校验拒绝替换，采用现有 withFileLockSync。状态测试 20 用例及九种守卫变异均符合预期。
- P2，旧客户端在预览后、存储锁前改身份：真实控制 API 与确定性交叠探针复现草稿声明被旧规则吞掉；apply/rollback 在锁内激活前复核旧策略，冲突时指针不变。移除各守卫的探针均失败。
- P2，HTTP 请求体未读完时切换配置：真实 HTTP/Broker/Authority 探针及回归用例确认 policy_changed，身份查询与凭据 provider 调用为零；执行、身份与审计绑定同一快照。
- P2，Git 配置路径改名、别名长度不同：首次解析后对 canonical argv 重解析拒绝；改为配置主路径与动态输入索引，解析两次相等，旧路径移除后拒绝。
- P2，新路径与基础目录冲突：配置校验原未纳入 grammar/adapters；补齐四类声明的路径检查，重叠声明保存前拒绝。
- P2，客户端静态目录否决配置新增 ID/读写变更：客户端改为通用 wire 验证，宿主唯一分类；真实 HTTP 新增/删除声明验证成功，错 requestId、缺 effect、业务 none、auth machine 与响应丢失全部抑制输出，调用一次且不重试。
- P2，活动指针丢失时可信宿主 CLI 回落默认：启动检查 registry 目录后交给 store 处理，明确 registry_pointer_missing；恢复旧检查的变异探针失败。
- P2，插件机器写入例外遗漏新 ID：由当前动态目录生成，新写 ID、改只读、删旧 ID、作用域恢复均由真实插件安装与发现测试覆盖。
- P2，配置允许长 operation ID 但执行协议拒绝：声明 ID 限定为协议的 128 字符，超长派生 help ID 使用稳定哈希；配置 129 字符拒绝、128 字符声明与长路径帮助响应的真实协议回归通过。

最终补充验证：五文件 76 用例通过（Bun wrapper、状态/控制、可信运行时、测试卫生）；客户端/协议/Git/登记命令四文件 130 用例通过。新增 apply/rollback CAS 测试摘掉各激活前守卫后咬红；HTTP body 快照测试摘掉快照传递后咬红；客户端摘掉 requestId 守卫后咬红。变异均在隔离副本和仓库围栏内执行。

最后补充：独立真实组件探针发现 Git allowedFlags 从配置删除 --body-file 后，主路径和别名仍接受 bundle 输入；解析器现按配置核验固定 matcher 的 canonical flags。行为测试覆盖原配置接受、收窄后拒绝与无 bundle 输入接受，不执行 Git 写入。
