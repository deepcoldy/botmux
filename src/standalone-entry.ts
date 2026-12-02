const STANDALONE_WORKER_FIRST_IPC_TIMEOUT_MS = 30_000;

if (process.argv[2] === '__worker' && typeof process.send === 'function') {
  const {
    waitForWorkerIpcPreloadMessage,
  } = await import('./worker-ipc-preload.js');
  await waitForWorkerIpcPreloadMessage(
    process,
    STANDALONE_WORKER_FIRST_IPC_TIMEOUT_MS,
  );
}

// statusline 每条 assistant 消息都会被 Claude 调一次：跳过 cli.js 整张模块图的求值，
// 只跑叶子模块（与 Node/Bun 源码态的 statusline-entry.js 同一实现）。
if (process.argv[2] === 'statusline') {
  await (await import('./services/statusline-command.js')).runStatusline();
} else if (process.argv[2] === 'session-ready' && process.env.BOTMUX_RIFF_HOST_TOOLS !== '1') {
  // SessionStart hooks block the composer. Riff host-tool routing stays in
  // the full dispatcher; local and daemon-bound hooks only need this command.
  await (await import('./services/session-ready-command.js')).runSessionReady();
  process.exit(0);
} else if (process.argv[2] === '__sandbox-network-runner') {
  // sandbox-network-runner 在隔离 namespace 内外各启动一次，不需要 cli.js 的完整模块图；
  // 在入口层直连叶子模块，与源码态行为一致，同时让 src/cli.ts 脱离沙盒网络运行时链路。
  await import('./sandbox-network-runner.js');
} else {
  await import('./cli.js');
}
