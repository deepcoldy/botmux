# 共享工作话题实施计划

实现基于 master `672a295ef`。现场背景、备选方案与验收目标见[设计评审 #4614](https://github.com/deepcoldy/botmux/issues/4614)。

1. 新模式使用 `dispatch --shared-thread <请求键>`。来源 App、来源会话、群和请求键决定 run；完整参数摘要阻止键被复用于不同任务。同一 App 只能出现一次。稳定 App 批次与 legacy open_id 批次分别调用。
2. 由来源 daemon 发送唯一工作根，另在群顶层发布任务树。卡片默认受原有功能开关控制，关闭时回执显示 disabled。每个 run 单独加锁，文件签名、原子替换。旧 registry 不参与共享模式。
3. 普通行单独解析与授权，复用已有带身份委托的消息投递与精确接单证明。受管目录行使用独立且确定的 launch ID，唯一输入入口为目标 prepare/start，不再向话题发送第二次简报。legacy 行只记录输送，不接受权威状态回报。
4. 每个报告绑定活动 App、工作根、输入轮次和 worker generation，读隔离使用已有 rotating capability。相同 report ID 的重复请求只读已存结果，同键改内容和终态回退均拒绝。回报默认发布在共享话题；来源 daemon 负责独立投递正文并刷新卡。
5. 投递意图先落盘；已取得回执的行跳过，超时只复核同一 kickoff。使用稳定 provider UUID，并在重试窗口外显式保留未知结果。通过持久文件锁、受控传输和假时钟验证部分失败、并发和重启。
