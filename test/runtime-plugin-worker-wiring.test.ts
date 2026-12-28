import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const worker = readFileSync(new URL('../src/worker.ts', import.meta.url), 'utf8');
const agentRuntime = readFileSync(new URL('../src/core/agent-runtime.ts', import.meta.url), 'utf8');

describe('runtime plugin persistent-pane wiring', () => {
  // 源码结构护栏(K2)：lstat(sessions) 与 open(O_DIRECTORY|O_NOFOLLOW) 之间是同步
  // 两系统调用窗口，黑盒无法确定性地插入 A→B 真实目录替换（行为层只有
  // verifyPinnedDirIdentity 的直接单测 + 多进程 racer 探针）。守住的不变量是：
  // openPinnedSessionsDir 必须在打开后用同一 lstat 快照的 dev/ino 校验生产 fd；
  // 删掉这行调用后，直接 helper 单测仍会全绿，但真实 A→B 替换会让 fd-pin 落到 B。
  it('verifies the pinned directory fd identity against the lstat snapshot in production', () => {
    // The generic pin implementation carries the identity guard; the sessions
    // and tombstone roots both delegate to it.
    const fnStart = agentRuntime.indexOf('function openPinnedDataDir(');
    expect(fnStart).toBeGreaterThan(-1);
    const fnBody = agentRuntime.slice(fnStart, fnStart + 2600);
    expect(fnBody).toMatch(/verifyPinnedDirIdentity\(\s*fd\s*,\s*\{\s*dev:\s*st\.dev\s*,\s*ino:\s*st\.ino\s*\}\s*\)/);
    // A mismatch must close the fd before throwing (no leaked fd / no use of B).
    const guardCall = fnBody.indexOf('verifyPinnedDirIdentity(');
    const afterCall = fnBody.slice(guardCall, guardCall + 400);
    expect(afterCall).toContain('closeSync(fd)');
    // Both roots use the guarded generic pin.
    expect(agentRuntime).toContain("openPinnedDataDir(dataDir, 'sessions', create)");
    expect(agentRuntime).toContain("openPinnedDataDir(dataDir, RUNTIME_PLUGIN_RETIREMENT_DIR,");
  });

  // 源码结构护栏(K2)：指纹冷启动判定本身有行为测试（agent-runtime.test.ts），但「判定为
  // 需冷启动后必须杀掉旧持久窗格并确认退出、再重选 backend」这段在 spawnCliBody 巨型闭包里，
  // 没有可调用 seam。守住的不变量是：指纹/开关不一致时绝不 reattach 一个未被当前插件包装的
  // 存活 tmux 窗格（否则插件执行层被静默绕过）。与 credential-source 闸门共用 retire 闭包。
  it('kills and re-selects a persistent pane when the plugin fingerprint requires a cold start', () => {
    const gate = worker.indexOf('const pluginStampCold = runtimePluginRequiresColdStart(');
    expect(gate).toBeGreaterThan(-1);
    // The stamp is read from the session data dir right next to the predicate.
    const gateBlock = worker.slice(gate, gate + 1900);
    expect(gateBlock).toContain('readRuntimePluginStamp(');
    expect(gateBlock).toContain('runtimePluginFingerprint(');
    // A durable retirement tombstone (outside the sessions root) also forces
    // cold and is cleared only after the target is probed missing.
    expect(gateBlock).toContain('readRuntimePluginRetirementRecord(');
    expect(gateBlock).toContain('retirement?.generation');
    expect(gateBlock).toContain('runtimePluginTargetKey(retirement.generation.target)');
    expect(gateBlock).toContain('retireSelectedPersistentPane(');
    expect(gateBlock).toContain('clearRuntimePluginRetirementTombstone(');
    expect(gateBlock).toContain('generation: retirement?.generation');

    // The shared retire closure must only return after an authoritative missing
    // probe and must guarantee the re-selected backend is not a reattach.
    const helper = worker.indexOf('const retireSelectedPersistentPane = ');
    expect(helper).toBeGreaterThan(-1);
    expect(helper).toBeLessThan(gate);
    const helperBody = worker.slice(helper, gate);
    expect(helperBody).toMatch(/postKillProbe !== 'missing'\)\s*\{\s*throw\b/);
    expect(helperBody).toMatch(/if \(willReattachPersistent\)\s*\{\s*throw\b/);
  });

  // 源码结构护栏(K2)：插件启动在创建窗格前先写 PENDING（启动中途失败/清理失败时，下次即便
  // 插件已关也强制冷启），backend.spawn 成功后才定稿指纹；非插件启动不写该戳、reattach 不动。
  it('marks the stamp pending for every fresh launch and finalizes it only after spawn', () => {
    const pendingCall = 'markRuntimePluginStampPending(config.session.dataDir, cfg.sessionId,';
    const pending = worker.indexOf(pendingCall);
    const resolve = worker.indexOf('resolveAgentRuntime(');
    const spawn = worker.indexOf('backend.spawn(spawnBin, spawnArgs');
    const write = worker.indexOf('writeRuntimePluginStamp(config.session.dataDir, cfg.sessionId, runtimeFingerprint, {');
    expect(pending).toBeGreaterThan(-1);
    // The call stays gated on a fresh (non-reattach) launch and requires
    // provenance precisely when the runtime plugin is configured, so a plugin
    // launch cannot run without a persistable stamp.
    const pendingLineStart = worker.lastIndexOf('if (!willReattachPersistent)', pending);
    expect(pending - pendingLineStart).toBeLessThan(120);
    const pendingBlock = worker.slice(pending, pending + 280);
    expect(pendingBlock).toContain('requireProvenance: runtimePlugin !== undefined');
    expect(pendingBlock).toContain('generation: launchGeneration');
    expect(pendingBlock).toContain('runtimePluginPendingWritten = runtimePlugin !== undefined');
    expect(resolve).toBeGreaterThan(pending);
    expect(spawn).toBeGreaterThan(resolve);
    expect(write).toBeGreaterThan(spawn);
    // The final fingerprint publication is also strict for plugin launches.
    const writeBlock = worker.slice(write, write + 300);
    expect(writeBlock).toContain('requireProvenance: runtimePlugin !== undefined');
    expect(writeBlock).toContain('generation: launchGeneration');
    expect(writeBlock).toContain('runtimePluginFinalized = runtimePlugin !== undefined');
    // The final write sits in the `if (!willReattachPersistent)` publication block.
    const publicationGuard = worker.lastIndexOf('if (!willReattachPersistent) {', write);
    expect(publicationGuard).toBeGreaterThan(-1);
    expect(write - publicationGuard).toBeLessThan(500);
  });

  // 源码结构护栏(K2)：最终指纹定稿失败发生在窗格已创建之后，仅抛错不足以消除暖复用——
  // 必须退休该新鲜持久窗格并权威确认 missing；确认不了要写持久 tombstone 并硬失败。该闭包无
  // 行为 seam（真实 tmux），用源码结构护栏守住调用链。
  it('retires the fresh pane safely and records a tombstone when unconfirmed', () => {
    const helper = worker.indexOf('const retireUnprovenancedFreshPane = (): { confirmed: boolean } =>');
    expect(helper).toBeGreaterThan(-1);
    const capture = worker.indexOf('const launchBackend = backend;');
    expect(capture).toBeGreaterThan(-1);
    expect(capture).toBeLessThan(helper);
    expect(worker.slice(capture, capture + 400)).toContain('const launchPersistentTarget = selectedBackend.persistentBackendTarget;');
    expect(worker.slice(capture, capture + 400)).toContain('const launchPersistentSessionName = persistentSessionName;');
    const helperBody = worker.slice(helper, helper + 2400);
    // Creation-identity retirement first...
    expect(helperBody).toContain('retireSessionCreatedBySpawn');
    // The callable production helper receives a creation hook only when it is
    // genuinely present; its false/throw behavior is covered by fault injection.
    expect(helperBody).toContain('retireRuntimePluginFreshPane({');
    expect(helperBody).toContain("typeof retireCreated === 'function'");
    expect(helperBody).toContain('retireCreated.call(launchBackend)');
    // No creation hook: kill via this attempt's captured backend TARGET (custom
    // socket), not a successor's mutable global backend or the default server.
    expect(helperBody).toContain('killPersistentBackendTarget(launchPersistentTarget, cfg.sessionId)');
    expect(helperBody).toContain('launchPersistentTarget');
    expect(helperBody).toMatch(/else if \(launchPersistentSessionName\)[\s\S]*killPersistentSession\(/);
    expect(helperBody).toContain('probe: () => {');
    expect(helperBody).toContain('probePaneAfterKill(launchPersistentSessionName, launchPersistentTarget)');
    expect(helperBody).toContain('confirmed: result.confirmed');

    // The single post-PENDING/pre-finalize catch uses the result shape, writes
    // a durable generation+target tombstone when unconfirmed, then hard-fails.
    const finalize = worker.indexOf('writeRuntimePluginStamp(config.session.dataDir, cfg.sessionId, runtimeFingerprint, {');
    const catchBlock = worker.slice(finalize, finalize + 3200);
    expect(catchBlock).toContain('runtimePluginPendingWritten && !runtimePluginFinalized');
    expect(catchBlock).toContain('settleRuntimePluginLaunchFailure({');
    expect(catchBlock).toContain('generationCurrent: spawnGeneration === cliSpawnGeneration');
    expect(catchBlock).toContain('retire: retireUnprovenancedFreshPane');
    expect(catchBlock).toMatch(/if \(settlement\.attempted && !settlement\.confirmed\)/);
    expect(catchBlock).toContain('writeRuntimePluginRetirementTombstone(');
    expect(catchBlock).toContain('generation: launchGeneration');
    expect(catchBlock).toContain('a retirement tombstone was recorded outside the sessions root');
  });

  // 源码结构护栏(K2)：钩子只能在「插件启用且不是已验证 reattach」的新鲜本地 hc/tmux 启动上
  // 调用；adopt / 外部 app-server / 非本地后端在 spawnCliBody 入口就拒绝。
  it('invokes the hook only for a fresh local launch and rejects unsupported shapes up front', () => {
    const entryGuard = worker.indexOf("throw new Error('Runtime plugin requires a fresh local tmux or hc launch')");
    const spawnBody = worker.indexOf('async function spawnCliBody(');
    expect(entryGuard).toBeGreaterThan(spawnBody);
    const hookGuard = worker.indexOf('if (runtimePlugin !== undefined && !willReattachPersistent) {');
    expect(hookGuard).toBeGreaterThan(-1);
    // The rpc/backend re-check immediately before the hook remains.
    const hookBlock = worker.slice(hookGuard, hookGuard + 900);
    expect(hookBlock).toContain('codexRpcEngine');
    expect(hookBlock).toContain("effectiveBackendType !== 'tmux' && effectiveBackendType !== 'hc'");
  });

  // 源码结构护栏(K2)：beforeAgentSpawn 在巨型 spawn 闭包内执行，无法直接驱动真实钩子；
  // 叶子发现的行为由 find-launched-cli-pid 的 VM 用例覆盖。这里守住两段无 seam 的接线：
  // 必须保存钩子前的原 cliId/argv，并且只在 argv 真被改写的冷启动启用外部包装器叶子认证。
  // reattach 只有插件指纹、没有本次进程身份，不能仅凭同 comm 换根。
  it('records the pre-hook CLI target and gates leaf attestation on an actual argv rewrite', () => {
    const capture = worker.indexOf('const runtimeHookLaunch = {');
    const rewrite = worker.indexOf('runtimePluginRewrittenLaunch = {');
    expect(capture).toBeGreaterThan(-1);
    expect(rewrite).toBeGreaterThan(capture);
    const captureBlock = worker.slice(capture, rewrite + 420);
    expect(captureBlock).toContain('bin: spawnBin');
    expect(captureBlock).toContain('args: [...spawnArgs]');
    expect(captureBlock).toContain('cliId: effectiveCliId');
    expect(captureBlock).toContain('runtimeHookLaunch.bin !== spawnBin');
    expect(captureBlock).toContain('runtimeHookLaunch.args.some(');

    const leafGate = worker.indexOf('const runtimePluginLeafCliId =');
    expect(leafGate).toBeGreaterThan(rewrite);
    const activeGate = worker.indexOf('const runtimePluginLeafActive =');
    const activeExpression = worker.slice(activeGate, activeGate + 400);
    expect(activeExpression).toContain('!actuallyReattachedPersistent && runtimePluginRewrittenLaunch !== undefined');
    const gateExpression = worker.slice(leafGate, worker.indexOf('const generation =', leafGate));
    expect(gateExpression).toContain('runtimePluginRewrittenLaunch!.cliId');
    expect(worker).toContain('sandboxRequested || credentialOnlyBwrap || runtimePluginLeafCliId');
    expect(worker).toContain('|| runtimePluginLeafActive');
    expect(worker).toContain('rejectAmbiguousMatches: runtimePluginLeaf');
    expect(worker).toContain('expectedCliProcStart: procStart');
    expect(worker).toContain('procStart !== leafProcStart');
  });

  // 源码结构护栏(K2)：钩子 30s 超时拒绝可能与关闭/代次取代交叠；该拒绝必须归一为
  // CliSpawnSupersededError，而不是走致命错误卡片/退出。闭包内分支无行为 seam。
  it('normalizes a hook rejection that races close or a newer generation to superseded', () => {
    const resolve = worker.indexOf('runtime = await resolveAgentRuntime(');
    const after = worker.indexOf('runtimeFingerprint = runtime.fingerprint;', resolve);
    const block = worker.slice(resolve, after);
    expect(block).toMatch(/catch \(err\)/);
    expect(block).toContain('closeRequested || spawnGeneration !== cliSpawnGeneration');
    expect(block).toContain('throw new CliSpawnSupersededError()');
    expect(block).toContain('throw err;');
  });

  // 源码结构护栏(K2)：插件与内置文件沙盒互斥的判定抽成了纯函数（有行为测试），这里钉住 worker
  // 确实调用它，防止重构时把 fail-closed 互斥检查丢掉。
  it('routes the plugin/sandbox mutex through the tested pure predicate', () => {
    expect(worker).toContain('runtimePluginSandboxConflict(runtimePlugin !== undefined, fileSandboxMode)');
    const mutex = worker.indexOf('runtimePluginSandboxConflict(');
    expect(mutex).toBeGreaterThan(-1);
    expect(worker.slice(mutex, mutex + 420)).toContain('Runtime plugin cannot be combined with the built-in sandbox');
  });

  // 源码结构护栏(K2)：credential-only bwrap/Seatbelt 在文件沙盒互斥之后才求值；插件会整体
  // 替换启动命令，可能丢掉强制的凭据掩码。必须在凭据边界确定后、命令包装/钩子之前拒绝该组合。
  it('also refuses the plugin when mandatory credential-only isolation is active', () => {
    const gate = worker.indexOf('const credentialBoundaryActive =');
    expect(gate).toBeGreaterThan(-1);
    const guard = worker.indexOf('Runtime plugin cannot be combined with mandatory credential-only isolation');
    expect(guard).toBeGreaterThan(gate);
    const hook = worker.indexOf('runtime = await resolveAgentRuntime(');
    expect(guard).toBeLessThan(hook);
    expect(worker.slice(gate, guard + 320)).toContain('runtimePlugin !== undefined && credentialBoundaryActive');
  });

  // 源码结构护栏(K2)：deferred Pi 长首提示依赖扩展读 BOTMUX_PI_INITIAL_PROMPT_FILE；
  // allowlist 冻结后该宿主路径键丢失会让扩展只报错、0 条消息。必须在 env 定稿后、spawn 前
  // 用纯判定拒绝，而不是静默发出无法投递的提示。
  it('refuses when the frozen env drops the deferred Pi prompt file channel', () => {
    const plan = worker.indexOf('const spawnEnvPlan = planChildSpawnEnv(');
    expect(plan).toBeGreaterThan(-1);
    const guard = worker.indexOf('deferredPiPromptChannelWithheld({');
    expect(guard).toBeGreaterThan(plan);
    const spawn = worker.indexOf('backend.spawn(spawnBin, spawnArgs');
    expect(guard).toBeLessThan(spawn);
    const block = worker.slice(guard, guard + 420);
    expect(block).toContain('runtimePluginActive: !!runtime');
    expect(block).toContain('hostEnvHasFile: !!childEnv[PI_INITIAL_PROMPT_FILE_ENV]');
    expect(block).toContain('finalEnvHasFile: !!spawnEnvPlan.childEnv[PI_INITIAL_PROMPT_FILE_ENV]');
  });

  // 源码结构护栏(K2)：dsh-tui 的 ready/turn-idle 命令由桥从 env 读取，是闪烁光标 TUI
  // 仅有的生命周期释放边；allowlist 冻结剥除后必须在 spawn 前拒绝。注意必须按
  // cliAdapter.id==='dsh-tui' 收窄——claude-code 也有 injectsReadyHook 但走 hookInstall，
  // 不读该 env，不能被误拒。
  it('guards dsh-tui commands and workflow signal keys after freeze', () => {
    const buildKeys = worker.indexOf('const lifecycleRequiredKeys: string[] = [');
    expect(buildKeys).toBeGreaterThan(-1);
    const guard = worker.indexOf('runtimePluginWithheldEnvKeys({');
    expect(guard).toBeGreaterThan(buildKeys);
    const spawn = worker.indexOf('backend.spawn(spawnBin, spawnArgs');
    expect(guard).toBeLessThan(spawn);
    const block = worker.slice(buildKeys, guard + 520);
    expect(block).toContain("cliAdapter.id === 'dsh-tui'");
    expect(block).toContain("'BOTMUX_READY_COMMAND'");
    expect(block).toContain("'BOTMUX_TURN_IDLE_COMMAND'");
    expect(block).toContain("'BOTMUX_SESSION_READY_SIGNAL_FILE'");
    expect(worker).toContain('Runtime plugin removed required lifecycle/transport env key(s)');
  });

  // 源码结构护栏(K2)：复现命令含宿主权威 env（可能有 allowlist 刻意剥离的凭据）。
  // 抑制必须按 runtimePlugin 是否已配置（fresh 与 verified-reattach 都覆盖），不能只看
  // 新鲜路径才存在的 resolved `runtime` 对象。
  it('suppresses the reproduce command for a configured plugin on reattach too', () => {
    const call = worker.indexOf('shouldCaptureSpawnReproduceCommand({');
    expect(call).toBeGreaterThan(-1);
    const block = worker.slice(call, call + 220);
    expect(block).toContain('runtimePluginConfigured: runtimePlugin !== undefined');
    // The old runtime-only condition is gone.
    expect(worker).not.toMatch(/capturedSpawnCommand = runtime \|\| cfg\.triggerEnv/);
  });

  // 源码结构护栏(K2)：agy 1.5.30 unified 选槽开关必须在 runtime 插件钩子解析其 env
  // 基线之前就盖到 childEnv（否则 pass-through 插件拿到的基线没有该键，最终 env 丢键，
  // Linux 无 Secret Service 主机仍卡登录菜单）；并通过 planChildSpawnEnv 的 requiredEnv
  // 在 freeze 之后再断言一次，allowlist 缩容插件也剥不掉。判定纯函数本身有行为测试。
  it('stamps the agy force-file switch before the runtime hook and re-asserts it via requiredEnv', () => {
    const decide = worker.indexOf('antigravityForceFileToken = shouldForceAntigravityFileTokenStorage(');
    const hook = worker.indexOf('runtime = await resolveAgentRuntime(');
    expect(decide).toBeGreaterThan(-1);
    expect(hook).toBeGreaterThan(-1);
    expect(decide).toBeLessThan(hook);
    const stamp = worker.indexOf("if (antigravityForceFileToken) childEnv[ANTIGRAVITY_FORCE_FILE_TOKEN_ENV] = '1';");
    expect(stamp).toBeGreaterThan(-1);
    expect(stamp).toBeLessThan(hook);
    // The force-file switch is composed into the requiredEnv map (alongside the
    // frozen shared-server HOME) before the planner, and that map is passed as
    // requiredEnv so the freeze re-asserts it after an allowlist runtime plugin.
    const requiredDecl = worker.indexOf('const requiredSpawnEnv = {');
    expect(requiredDecl).toBeGreaterThan(-1);
    const requiredBlock = worker.slice(requiredDecl, requiredDecl + 500);
    expect(requiredBlock).toContain('[ANTIGRAVITY_FORCE_FILE_TOKEN_ENV]: \'1\'');
    const plan = worker.indexOf('const spawnEnvPlan = planChildSpawnEnv(');
    const planBlock = worker.slice(plan, plan + 1400);
    expect(planBlock).toContain('requiredEnv: Object.keys(requiredSpawnEnv)');
  });
});
