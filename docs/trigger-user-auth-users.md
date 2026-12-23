# Dashboard 授权人员管理

从 Dashboard「管理 → 授权人员」进入，也可在「Bot 配置 → 权限与安全 → CLI 执行身份」点击入口。地址为 `#/authorizations?bot=<appId>`。

页面按 Bot 查看本机人员记录，支持姓名 / open_id 搜索、bytedcli 状态筛选及手动刷新。列表从本机独立 bytedcli / lark-cli HOME 和当前应用的个人飞书 token 记录合并去重；已有可信应用归属的 open_id 不会出现在其他 Bot 名下。无法确认所属 Bot 的历史记录单独标记，不作为已确认成员。

bytedcli 授权数使用实时 provider 状态；存在目录不等于已授权。飞书设备登录显示「有登录记录」，只证明存在凭据文件，不能确认有效期。过期、待登录及状态未知的记录也保留在列表中。统计不包含中心平台 grant，不代表 Codebase、BITS 等业务系统的资源访问权限。

![桌面授权人员统计](assets/trigger-user-auth-users/desktop.png)

[手机统计](assets/trigger-user-auth-users/mobile.png) · [手机人员列表与撤销按钮](assets/trigger-user-auth-users/mobile-people.png)

## 撤销范围

「撤销本机授权」先显示确认框，明确人员、open_id、当前 Bot 和影响范围。操作复用已有 daemon 撤销接口：清除该 open_id 的本机 bytedcli / lark-cli 登录、当前应用的飞书用户 token 和已发布轮次身份，并按既有逻辑撤回当前 Bot 的 Meego 共享登录许可。CLI HOME 按 open_id 保存，同一 open_id 在本机共享；其它应用的个人 open_id 不会被复制或当成同一对象撤销。

中心平台授权、上游资源 ACL 不会被撤销，本人可以重新登录。远端 logout 失败、本机清理未确认、接口响应丢失或统计刷新失败都会明确提示，页面不会把部分完成显示为全部成功。

![撤销确认与范围](assets/trigger-user-auth-users/revoke-confirm.png)

名单与撤销代理只允许具备 `canManageHost` 的 Dashboard 身份访问；撤销另需同源证明和绑定当前会话的 CSRF 票据。原有聚合 / 单人状态接口不额外披露名单。GET 取消贯穿浏览器、Dashboard、daemon 和 provider 子进程；同一 daemon 的库存查询共享最多 4 个并发 provider 名额。已确认的 DELETE 继续完成原撤销流程。

## 验证

- 收尾回归：15 个测试文件、382 项通过，涵盖名单与撤销代理、IPC 鉴权、已有撤销 / 登录流程、导航和 H5 登录。
- `bun run test test/trigger-user-auth-users.test.ts test/dashboard-trigger-user-auth-api.test.ts test/dashboard-trigger-user-auth-page.test.ts`：14 项通过，覆盖合并统计、管理 / CSRF 门禁、确认取消、切 Bot 和旧查询返回。
- `bun run test test/trigger-user-auth-read-cancel.test.ts test/bytedcli-auth.test.ts test/lark-cli-auth.test.ts test/trigger-user-auth-status.test.ts test/trigger-user-auth-users.test.ts test/dashboard-trigger-user-auth-api.test.ts test/dashboard-trigger-user-auth-page.test.ts`：176 项通过，包含真实 provider 子进程取消及既有登录路径回归。
- 真实 daemon IPC 验证：bytedcli 授权与飞书 token 人数独立，撤销一人后其 HOME 消失、统计减少，另一人的飞书登录保留；接口不返回 provider 凭据内容。
- Chromium 桌面 1440px 与手机 390px：无横向溢出、无页面异常；取消产生 0 次 DELETE，确认只产生 1 次 DELETE，授权人数随读取结果刷新。
- [变异复验结果](assets/trigger-user-auth-users/mutation-results.json)：分别移除整批 epoch 复核、最终应用归属过滤、跨请求并发门限、管理门禁、CSRF 门禁、确认作用域守卫和 provider 取消监听，7 个变异均被行为断言咬红。

异常场景探针发现并修复：某行先查询完、其他行等待期间发生撤销时需在整批返回前复核 epoch；断开页面时应停止 provider 且跨请求共享并发预算；查询期间新确认的其他应用归属需在返回前再次过滤。人工切换 Bot 不会触发原确认的删除；CLI 清理后飞书 token epoch 写入失败时提示未得到成功确认，刷新可看到实际已经完成的清理。
