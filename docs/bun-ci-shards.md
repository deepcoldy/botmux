# Bun CI 分片与文件耗时

CI 将 Bun 单元测试分到十二个独立 runner。需要进程隔离的有状态测试仍然每个文件启动一个
Bun 进程，避免模块 mock、HOME 与进程状态在测试文件之间泄漏；经 selector 判定可安全
批处理的小文件则共享进程，且同时受单批文件数与记录时长上限约束。批内失败会隔离重试，
不能把 batch-only 失败当作通过。模块注册语义不兼容 Bun 的文件继续由原有 selector 留给
Node/Vitest；分片只发生在 selector 计算出的完整 Bun 文件集合上。

分片复用 `scripts/duration-shards.mjs` 的按耗时分配算法，同时先启动片内的长文件。
必须等其它并行文件完成后才执行的 serial-after 文件，在规划阶段按「实测时长 × 文件并发数」
计入，给串行尾部预留关键路径；这只是调度权重，表中的实测值和执行时的串行约束均不变。
存在 `test/bun-shard-timings.json` 时使用 Bun 自己的测量，否则用已提交的 Node
`test/shard-timings.json` 作首次估计。表里没有的新文件按同类文件耗时的中位数估计：
`.integration.` 文件与普通文件分开算，两类的中位数相差几十倍，混在一起会把真实 worker
用例当成小文件，让所在分片超时。
耗时数据只决定分配，不决定是否执行；表缺失、过期或存在已删除文件不会漏掉测试。

## 片内并发

片内固定同时跑 4 个文件（核数更多的机器最多 8 个），这是 CI 的默认行为。

`BOTMUX_BUN_TEST_EXTRA_LANES=1` 可再开最多 6 条额外通道，**默认关闭，CI 不要打开**：默认开启时，
对时间敏感的用例在每 slot 8 核和 16 核的自建机上都更容易失败（#7032、#7056）。它只用于调优实验。
额外通道由 `scripts/bun-test-lanes.mjs` 按实测空闲率开关：连续一个窗口（3 秒）空闲率达到开启线才多开一条，低于关闭线就收回一条，
收回的通道跑完手上的文件后不再取新文件。机器跑满时不会开额外通道，行为与固定并发相同。
只统计本进程可用的 CPU，所以绑核的 self-hosted runner 也按自己的核判断。Linux 还会读取 cgroup
v1/v2 当前及父级的 CPU quota，宿主上的其它空闲核不会冒充容器内的余量；quota 无法确定时不开
额外通道。

serial-after 文件仍在并行阶段全部结束后才开始，默认一次一个；开启额外通道后，机器大半空闲时才允许最多
3 个重叠，门槛高于并行阶段。显式设置 `BOTMUX_BUN_TEST_CONCURRENCY` 时按该数字执行，不开
额外通道，排查偶发失败时可用它固定并发。

## 同一次运行内共用的编译结果

每个测试进程的 HOME 和 TMPDIR 仍然各自独立，只有编译结果在同一次运行内共用：runner 新建一个
私有目录，存放 Bun、Node、tsx 的转译缓存，worker 夹具编译一次后共用的只读产物，以及函数
harness 从 `worker.ts`、`daemon.ts` 等切出并转译的函数（`test/helpers/source-slices.ts`），运行
结束即删除。这些缓存按源码内容取用、不含测试状态，也不会跨运行复用。

测试给子进程手写 `env` 时通常只带一个新 HOME，会丢掉这些缓存，使每次启动 CLI 都重新转译整个
`src`。`test/helpers/ts-runner.ts` 的 spawn 函数会补上缺少的缓存变量，测试自己设置的值优先；
直接调用 `spawn` 的用例需要自行传递。

本地完整命令仍为 `bun run test:bun`，不加分片参数时保留原文件集合与顺序。
单片复现以及可选的耗时输出：

```bash
bun run test:bun -- --shard=1/12 --timings-output=artifacts/bun-shard-1.json
```

`--shard` 和 `--timings-output` 由 runner 消费，不传给 `bun test`。
`test:bun:self-check` 保持独立，不接受分片或耗时输出，避免将自检误作完整测试证据。
本地报告供诊断使用；汇总仅接受带 GitHub CI 运行与提交标识的报告，避免把不同源码
版本的本地结果混成通过的证据。每次启动先把指定输出标记为不完整，启动失败不会
保留上次成功的报告。

每个完成的文件记录从进程准备、启动到清理的墙钟秒数，以及成功/失败和可选退出信号。
每次完成后原子更新 JSON；取消、超时或 worker 异常留下明确标记为不完整的 checkpoint。
失败文件的耗时同样保留，所有分片都用 `if: always()` 上传各自的
`bun-test-timings-1` … `bun-test-timings-12` artifact。

稳定的必需检查名仍为 `bun-test`。它首先要求所有分片成功，然后校验各分片报告属于
同一运行、同一提交和同一完整文件集合，核对文件没有遗漏或重复、全部实际执行且成功。
缺报告、报告不完整、零测试文件或任一失败都不能形成通过的汇总。
通过后上传合并 artifact `bun-test-timings`，并在 Actions summary 展示最慢十个文件。

用一次全绿 CI 产生的 Bun 实测数据校准下一次分配：

```bash
gh run download <run-id> --name bun-test-timings --dir /tmp/bun-ci-timings
cp /tmp/bun-ci-timings/bun-shard-timings.json test/bun-shard-timings.json
git add test/bun-shard-timings.json
```

该表需通过普通代码评审提交；CI 只上传 artifact，不自动写分支。
也可下载所有分片的原始 artifact，重新验证并生成同一格式的表：

```bash
gh run download <run-id> --pattern 'bun-test-timings-*' --dir /tmp/bun-ci-shards
node scripts/merge-bun-test-timings.mjs /tmp/bun-ci-shards --shards=12 --output=test/bun-shard-timings.json
```

调整分片数时同步修改矩阵、分片命令、展示名称和汇总脚本的 `--shards`；
`test/bun-ci-shards.test.ts` 核对这些配置的一致性。
