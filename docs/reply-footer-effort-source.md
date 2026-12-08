# 推理强度来源后缀

飞书卡片中的 `high（已选）` 表示从 CLI 当前设置读到了 `high`；`high（最近执行）` 表示该档位来自执行记录。两者用于区分当前选择与最近执行，不等同于对下一轮执行档位的保证。

每个 Bot 可独立关闭来源后缀，保留模型名、推理强度及后端规格：

```text
/config set replyFooterEffortSource off
/config set replyFooterEffortSource on
```

也可以在 Dashboard 的 **Bot 配置 → 卡片 → 回复页脚 → 显示推理强度来源** 中设置。悬停或点击旁边的问号可查看开启与关闭的显示示例；键盘聚焦问号后按 Enter 或 Space 也可打开说明。

问号提示中的开启、关闭示例（桌面端）：

![推理强度来源说明弹窗，展示开启与关闭两种示例](assets/effort-source/effort-source-help.png)

开关开启时，配置项位于「回复页脚」分组的模型信息与用量信息之间：

![显示推理强度来源开关开启](assets/effort-source/effort-source-on.png)

关闭后，卡片模型信息只保留模型名与推理强度：

![显示推理强度来源开关关闭](assets/effort-source/effort-source-off.png)

390px 窄屏触屏下，提示弹窗不超出视口，点击问号即可打开，不会误切换开关：

![390px 触屏下的推理强度来源说明弹窗](assets/effort-source/effort-source-help-mobile.png)

配置字段为 `replyFooterEffortSource`，默认开启，只有显式 `false` 才关闭。保存后，后续发送或刷新的最终回复页脚、统一回复卡及传统流式卡使用新设置，无需重启会话。已有历史终态卡片不批量更新；投递重试沿用冻结的展示快照。

关闭只改变展示，原始来源信息、模型选择、推理强度设置及用量统计继续保留。关闭页脚总开关或模型信息后，独立的来源偏好仍会保存。企业微信和钉钉当前没有这类后缀，不提供此开关。
