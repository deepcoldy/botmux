const STANDALONE_WORKER_FIRST_IPC_TIMEOUT_MS = 30_000;

const directCoreOnly = process.argv[2] === '__core-only'
  || (process.argv[2] === '--no-env-file'
    && (process.argv[3] === '--config' || process.argv[3]?.startsWith('--config='))
    && process.argv[process.argv[3] === '--config' ? 5 : 4] === '__core-only');

if (directCoreOnly) {
  // Managed native-core settings and the per-launch credential must reach the
  // dedicated entry before the full CLI/config graph can freeze them.
  await import('./index-core-only.js');
} else if (process.argv[2] === '__worker' && typeof process.send === 'function') {
  const {
    waitForWorkerIpcPreloadMessage,
  } = await import('./worker-ipc-preload.js');
  await waitForWorkerIpcPreloadMessage(
    process,
    STANDALONE_WORKER_FIRST_IPC_TIMEOUT_MS,
  );
  // The source worker is also entered directly by its parent. Once the
  // preload owns the first IPC message, the command-line dispatcher has
  // no work to do for this worker.
  await import('./worker.js');
} else if (process.argv[2] === 'statusline') {
  // statusline 每条 assistant 消息都会被 Claude 调一次：跳过 cli.js 整张模块图的求值，
  // 只跑叶子模块（与 Node/Bun 源码态的 statusline-entry.js 同一实现）。
  await (await import('./services/statusline-command.js')).runStatusline();
} else if (process.argv[2] === 'guest-guard') {
  // Runs before every tool call of a guarded session: load only the policy.
  await (await import('./services/guest-guard-command.js')).runGuestGuardCommand(process.argv.slice(3));
} else if (
  process.argv[2] === 'hook'
  && (
    process.argv[3] === 'board-sync'
    || (process.argv[4] === 'board-sync' && typeof process.argv[3] === 'string' && process.argv[3].length > 0)
  )
) {
  const cliId = process.argv[3] === 'board-sync' ? undefined : process.argv[3];
  await (await import('./services/steward-board-sync-command.js')).runStewardBoardSyncCommand(cliId);
} else if (process.argv[2] === 'session-ready' && process.env.BOTMUX_RIFF_HOST_TOOLS !== '1') {
  // SessionStart hooks block the composer. Riff host-tool routing stays in
  // the full dispatcher; local and daemon-bound hooks only need this command.
  await (await import('./services/session-ready-command.js')).runSessionReady();
  process.exit(0);
} else if (process.argv[2] === '__sandbox-network-runner') {
  // sandbox-network-runner 在隔离 namespace 内外各启动一次，不需要 cli.js 的完整模块图；
  // 在入口层直连叶子模块，与源码态行为一致，同时让 src/cli.ts 脱离沙盒网络运行时链路。
  await import('./sandbox-network-runner.js');
} else if (process.argv[2] === '__program-status-relay') {
  // Each Claude tmux pane keeps this relay for its lifetime. Enter it just as
  // the Node launcher does, without retaining the command dispatch graph.
  await import('./program-status-relay.js');
} else if (process.argv[2] === '__plugin-supervisor-swap') {
  // The old updater's install probe cannot wait for slow plugin shutdown. This
  // detached leaf owns the complete handoff without loading the full CLI graph.
  await import('./index-plugin-supervisor-swap.js');
} else if (process.argv[2] === '__external-service') {
  const { runAotExternalServiceEntry } = await import('./core/plugins/external-service-entry.js');
  await runAotExternalServiceEntry(process.argv.slice(3));
} else if (process.argv[2] === '__tmux-pipe-relay') {
  // AOT has no Bun CLI for `-e`; keep this tiny streaming entry out of cli.js.
  process.stdin.pipe(process.stdout);
} else if (process.argv[2] === 'user-prompt-hook' && process.env.BOTMUX_RIFF_HOST_TOOLS !== '1') {
  // Claude waits for the context claim on each prompt. Riff keeps its host
  // dispatch in the full CLI, and this local hook owns its stdout flush.
  await (await import('./services/user-prompt-hook-command.js')).runUserPromptHook();
} else if (
  process.argv[2] === 'mcp'
  && process.argv[3] === 'serve'
  && process.argv.length === 4
  && process.env.BOTMUX_RIFF_HOST_TOOLS !== '1'
) {
  // mcp serve is spawned by CLI runtimes (Codex, Antigravity, etc.) as a stdio
  // relay process. Enter the leaf gateway module directly instead of evaluating
  // the full cli.js command dispatch graph. Riff host-tool routing stays on the
  // full dispatcher, matching session-ready and user-prompt-hook above.
  if (!process.env.SESSION_DATA_DIR?.trim()) {
    const { resolveBotmuxDataDir } = await import('./core/data-dir.js');
    process.env.SESSION_DATA_DIR = resolveBotmuxDataDir();
  }
  const { runMcpGateway } = await import('./core/plugins/mcp/gateway.js');
  await runMcpGateway();
} else {
  await import('./cli.js');
}
