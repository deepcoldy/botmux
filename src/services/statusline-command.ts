/**
 * statusline-command.ts — `botmux statusline` 的实现（Claude Code `statusLine.command` 客户端）。
 *
 * Claude 在每条 assistant 消息后 / compact 后 / 到达 resets_at / 每 refreshInterval 秒
 * （300ms 防抖）把 JSON（context_window、rate_limits、model …）喂到 stdin。本命令做两件
 * 互不影响的事，各自 try/catch：
 *   1. 落盘：BOTMUX_SESSION_ID 非空且 payload 可解析 ⇒ 写
 *      `<DATA_DIR>/statusline/<sid>/latest.json`（daemon 合并进卡片用量段）。
 *      与盘上快照内容相同且不足 STATUSLINE_DEDUPE_MS ⇒ 跳过这次写（去重）。
 *   2. 转发：BOTMUX_STATUSLINE_CHAIN 非空（worker 找回的、被 --settings 遮蔽的用户
 *      statusLine 命令）⇒ `/bin/sh -c <chain>`，把**原始 stdin 字节**原样喂给它，
 *      stdout/stderr 直接继承（Claude 读的是本进程的 stdout），正常退出透传其退出码；
 *      10s 看门狗 SIGTERM → 1s 后 SIGKILL → exit 0；被信号杀 / spawn 失败 → exit 0。
 *      leader shell 提前退出但同组仍有存活子孙（如后台 trap/忽略 TERM 的进程）时，
 *      同样先 TERM 整组、1s 宽限后 SIGKILL 整组再按 leader 退出码退出，杜绝子孙握着
 *      stdout 管道让宿主读不到 EOF；整组已空（含只剩 zombie）则立即透传，零额外延迟。
 * 无 chain ⇒ stdout 空、exit 0（与用户没配 statusline 时一致：状态栏空）。
 * 诊断只走 stderr（stdout 是状态栏内容）；顶层兜底 exit 0——statusline 失败对 Claude
 * 只是「状态栏空」，绝不能让它挂住或刷错误。
 *
 * 为什么单独成模块、并且有自己的入口（src/statusline-entry.ts）：每个运行中的 Claude
 * 会话都会反复拉起这条命令。走完整 cli.js 时每次要加载整张 CLI 模块图（实测单次约
 * 0.7s 墙钟 / 1.5s CPU / 近百个线程），195 个会话忙起来时同时活着几十份，是整机高负载
 * 的来源之一。本模块**只允许依赖 node:* 与叶子模块**（statusline-snapshot、data-dir、
 * atomic-write），`test/statusline-entry-imports.test.ts` 守着这条边界。
 */
import { spawn } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { resolveBotmuxDataDir } from '../core/data-dir.js';
import {
  parseStatuslinePayload,
  STATUSLINE_WRITE_DEDUPE_MS,
  statuslineFilePath,
  writeStatuslineSnapshot,
  type StatuslineSnapshot,
} from './statusline-snapshot.js';

const STATUSLINE_STDIN_TIMEOUT_MS = 5000;
const STATUSLINE_CHAIN_TIMEOUT_MS = 10_000;
export const STATUSLINE_CHAIN_KILL_GRACE_MS = 1000;
/**
 * 内容不变时的最短重写间隔。Claude 每条 assistant 消息都会调一次，大多数调用与上一份
 * 快照完全相同；跳过重写省掉 mkdir + tmp/fsync/rename。必须远小于读端的
 * STATUSLINE_STALE_MS（10 min），否则空闲会话的快照会被误判陈旧。
 */
export const STATUSLINE_DEDUPE_MS = STATUSLINE_WRITE_DEDUPE_MS;

/**
 * statusline 命令前缀里注入的 Bun/JSC 线程限制（见 hook-command.ts statuslineHookCommand）。
 * 转发给用户自己的 statusline 命令前要删掉——那是用户的进程，不该被我们限线程。
 */
export const STATUSLINE_BUN_THREAD_ENV: Readonly<Record<string, string>> = {
  BUN_JSC_numberOfGCMarkers: '1',
  BUN_JSC_useConcurrentJIT: 'false',
};

function statuslineDiagnostic(message: string): void {
  try { process.stderr.write(`[botmux statusline] ${message}\n`); } catch { /* */ }
}

/** 自限时读完 stdin（原始字节）；超时 / 读不到 ⇒ 返回已收到的部分，从不抛错。 */
async function readStdinWithTimeout(ms: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  try {
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; try { process.stdin.destroy(); } catch { /* */ } }, ms);
    if (typeof timer.unref === 'function') timer.unref();
    for await (const chunk of process.stdin) {
      if (timedOut) break;
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    clearTimeout(timer);
  } catch { /* stdin 读不到 → 返回已收到的部分 */ }
  return Buffer.concat(chunks);
}

const RELATIVE_RESET_JITTER_MS = 1000;

function contentKey(
  snap: Partial<StatuslineSnapshot>,
  ignoreFiveHourReset = false,
  ignoreSevenDayReset = false,
): string {
  const { ts: _ts, ...rest } = snap;
  if (ignoreFiveHourReset) delete rest.fiveHourResetsAtMs;
  if (ignoreSevenDayReset) delete rest.sevenDayResetsAtMs;
  return JSON.stringify(Object.keys(rest).sort().map(k => [k, (rest as Record<string, unknown>)[k]]));
}

/**
 * 仅由相对 `reset_in_seconds` 派生的 `resetsAtMs` 会在相同原始帧反复解析（平移 +age）
 * 或整数秒倒计时（±1s 抖动）间变化。满足以下条件时视为同一重置窗口，不绕过 30s 去重：
 *  1. 双方均有有限毫秒值；
 *  2. 在 `nextTs` 时刻的过期态一致（防止盘上已过期而新帧仍活跃，或盘上未过期而新帧已到期）；
 *  3. 若双方均未过期，`nextReset` 落在 `[prevReset - 1s, prevReset + age + 1s]` 内。
 */
function relativeResetEquivalent(
  prevReset: unknown,
  nextReset: number | undefined,
  nextTs: number,
  age: number,
): boolean {
  if (typeof prevReset !== 'number' || !Number.isFinite(prevReset) || prevReset <= 0) return false;
  if (typeof nextReset !== 'number' || !Number.isFinite(nextReset) || nextReset <= 0) return false;
  const prevExpiredAtNext = prevReset <= nextTs;
  const nextExpiredAtNext = nextReset <= nextTs;
  if (prevExpiredAtNext !== nextExpiredAtNext) return false;
  if (prevExpiredAtNext && nextExpiredAtNext) return true;
  return nextReset >= prevReset - RELATIVE_RESET_JITTER_MS
    && nextReset <= prevReset + age + RELATIVE_RESET_JITTER_MS;
}

/**
 * 盘上已有快照与新快照内容（除 ts 与相对 reset_in_seconds 的合理时间平移外）一致，
 * 且盘上那份写于 dedupeMs 之内 ⇒ 不必重写。读不到 / 损坏 / 时钟回拨（prev.ts 在未来）⇒ 照写。
 */
export function shouldSkipStatuslineWrite(
  prevRaw: string | undefined,
  next: StatuslineSnapshot,
  dedupeMs: number = STATUSLINE_DEDUPE_MS,
): boolean {
  if (prevRaw === undefined) return false;
  let prev: unknown;
  try { prev = JSON.parse(prevRaw); } catch { return false; }
  if (!prev || typeof prev !== 'object' || Array.isArray(prev)) return false;
  const prevSnap = prev as Partial<StatuslineSnapshot>;
  const prevTs = prevSnap.ts;
  if (typeof prevTs !== 'number' || !Number.isFinite(prevTs)) return false;
  const age = next.ts - prevTs;
  if (age < 0 || age >= dedupeMs) return false;
  const ignoreFiveHourReset = prevSnap.fiveHourResetRelative === true && next.fiveHourResetRelative === true;
  const ignoreSevenDayReset = prevSnap.sevenDayResetRelative === true && next.sevenDayResetRelative === true;
  if (ignoreFiveHourReset && !relativeResetEquivalent(prevSnap.fiveHourResetsAtMs, next.fiveHourResetsAtMs, next.ts, age)) {
    return false;
  }
  if (ignoreSevenDayReset && !relativeResetEquivalent(prevSnap.sevenDayResetsAtMs, next.sevenDayResetsAtMs, next.ts, age)) {
    return false;
  }
  return contentKey(prevSnap, ignoreFiveHourReset, ignoreSevenDayReset)
    === contentKey(next, ignoreFiveHourReset, ignoreSevenDayReset);
}

function persistSnapshot(raw: Buffer, sessionId: string): void {
  const snap = parseStatuslinePayload(JSON.parse(raw.toString('utf-8')));
  if (!snap) return;
  const launchGen = process.env.BOTMUX_STATUSLINE_GEN?.trim();
  if (launchGen) snap.launchGen = launchGen;
  const dataDir = resolveBotmuxDataDir();
  let prevRaw: string | undefined;
  try { prevRaw = readFileSync(statuslineFilePath(dataDir, sessionId), 'utf-8'); } catch { /* 首次 / 不可读 */ }
  if (shouldSkipStatuslineWrite(prevRaw, snap)) return;
  writeStatuslineSnapshot(dataDir, sessionId, snap);
}

/** 转发给用户 statusline 命令的 env：去掉我们为本进程注入的 Bun 线程限制。 */
export function chainEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...env };
  for (const key of Object.keys(STATUSLINE_BUN_THREAD_ENV)) delete out[key];
  return out;
}

/**
 * 解析一行 `/proc/<pid>/stat`。comm 可能含空格/括号；最后一个 ')' 之后依次是
 * state、ppid、pgrp …。行畸形时返回 null。
 */
export function parseProcStat(stat: string): { state: string; pgrp: number } | null {
  try {
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    const state = fields[0];
    const pgrp = Number(fields[2]);
    if (!state || !Number.isFinite(pgrp)) return null;
    return { state, pgrp };
  } catch {
    return null;
  }
}

/**
 * 一个线程组（TGID）的全部 `/proc/<tgid>/task/<tid>/stat` 中是否存在非 Z 线程。
 * 必须看全部线程：主线程 `pthread_exit()` 后 leader 可以是 Z，而 worker 线程仍
 * 存活并持有共享的 stdout fd（只看 `/proc/<tgid>/stat` 会把整组误判为空）。
 */
export function tgidHasLiveThread(threadStats: readonly string[]): boolean {
  for (const stat of threadStats) {
    const parsed = parseProcStat(stat);
    if (parsed && parsed.state !== 'Z') return true;
  }
  return false;
}

/**
 * 把一次 `/proc` 扫描结果与扫描后的权威 `kill(-pgid,0)` 复核归一成三态。
 * 抽成纯函数以便钉住「单次快照判空但组仍存在 ⇒ uncertain」的换代漏判窗口。
 */
export type ProcessGroupProbe = 'gone' | 'live' | 'uncertain';

export function classifyGroupProbe(input: {
  startKill: 'esrch' | 'present' | 'other-error';
  foundLiveThread: boolean;
  unreadable: boolean;
  afterKill: 'esrch' | 'present' | 'other-error' | 'not-run';
}): ProcessGroupProbe {
  // 开局即 ESRCH：组内无任何任务，最常见正常 chain 的快路径，且此后不可能再
  // fork 出新成员（没有存活 parent），判定无竞态。
  if (input.startKill === 'esrch') return 'gone';
  if (input.unreadable) return 'uncertain';
  if (input.foundLiveThread) return 'live';
  // 扫描没发现活线程。扫描期间可能有 parent fork 出 child 后立即退出，新 child
  // 不在 readdir 快照里、旧 parent 的 stat 又 ENOENT——单次快照会漏。用扫描后的
  // kill(0) 兜底：ESRCH 说明期间组已清空；仍 present 一律按不确定 fail-closed。
  if (input.afterKill === 'esrch') return 'gone';
  return 'uncertain';
}

/** 宿主终止信号路径上，leader 退出后应采取的动作。 */
export type TerminatingExitAction = 're-raise-signal' | 'kill-group-then-signal' | 'await-kill-timer';
export function decideTerminatingExit(state: ProcessGroupProbe, posix: boolean): TerminatingExitAction {
  // Windows 无整组回收，维持旧的直接按原信号退出。
  if (!posix || state === 'gone') return 're-raise-signal';
  // 探测不确定时不能自我了断（否则随进程消失的 KILL 定时器会留下孤儿）：先 KILL 整组。
  if (state === 'uncertain') return 'kill-group-then-signal';
  return 'await-kill-timer';
}

/** leader 非信号提前退出时，按组状态与已有定时器决定的回收动作。 */
export type EarlyExitAction = 'finish' | 'keep-kill-timer' | 'kill-group-and-finish' | 'term-then-arm';
export function decideEarlyExit(
  state: ProcessGroupProbe,
  posix: boolean,
  hasKillTimer: boolean,
): EarlyExitAction {
  if (!posix || state === 'gone') return 'finish';
  // 看门狗已布防 KILL：保留它收口，只对齐退出码。
  if (hasKillTimer) return 'keep-kill-timer';
  // 快照无法排除残留（zombie / fork 换代漏扫）：直接整组 KILL 兜底。
  if (state === 'uncertain') return 'kill-group-and-finish';
  return 'term-then-arm';
}

/**
 * 探测进程组状态，供 leader 退出分支决定「立即透传退出码」还是「整组回收」。
 *
 * - `gone`：权威 `kill(-pgid,0)` 为 ESRCH，组已空（含已回收的 zombie）。
 * - `live`：扫描 `/proc/<tgid>/task/*` 发现非 zombie 线程。
 * - `uncertain`：kill(0) 说组还在，但无法证实活成员（只剩 zombie、/proc 读取
 *   异常，或快照漏掉 fork 换代）。调用方必须整组 KILL，不能直接 finish。
 *
 * zombie 的 fd 已关闭、不再持有管道，因此只剩 zombie 时不必等 SIGKILL 宽限；
 * 但「kill(0) 仍成功 + 扫描判空」不能当作确定空组（fork/exit 换代窗口）。
 * 非 Linux 退回 kill(0)：zombie 也让组 present，按 live 处理（只多等宽限）。
 */
export function probeProcessGroup(pgid: number | undefined): ProcessGroupProbe {
  if (!pgid) return 'gone';
  if (process.platform !== 'linux') {
    try {
      process.kill(-pgid, 0);
      return 'live';
    } catch (error) {
      return (error as NodeJS.ErrnoException).code === 'ESRCH' ? 'gone' : 'uncertain';
    }
  }
  const killZero = (): NodeJS.ErrnoException | null => {
    try {
      process.kill(-pgid, 0);
      return null;
    } catch (error) {
      return error as NodeJS.ErrnoException;
    }
  };
  const startError = killZero();
  const startKill = startError === null ? 'present'
    : startError.code === 'ESRCH' ? 'esrch'
    : 'other-error';
  if (startKill === 'esrch') return 'gone';
  // EPERM 等：继续扫 /proc（stat 全局可读），任何不确定都 fail-closed。
  let entries: string[];
  try {
    entries = readdirSync('/proc');
  } catch {
    return 'uncertain';
  }
  let unreadable = false;
  let foundLiveThread = false;
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    let leaderStat: string;
    try {
      leaderStat = readFileSync(`/proc/${entry}/stat`, 'utf-8');
    } catch (error) {
      // 扫描间消失（ENOENT/ESRCH）可跳过；其它错误无法判定 ⇒ fail-closed。
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ESRCH') unreadable = true;
      continue;
    }
    const leader = parseProcStat(leaderStat);
    if (!leader || leader.pgrp !== pgid) continue;
    // 该 TGID 属于目标组：检查它的全部线程，而不只是 leader。
    let tasks: string[];
    try {
      tasks = readdirSync(`/proc/${entry}/task`);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ESRCH') continue;
      unreadable = true;
      continue;
    }
    const threadStats: string[] = [];
    for (const tid of tasks) {
      try {
        threadStats.push(readFileSync(`/proc/${entry}/task/${tid}/stat`, 'utf-8'));
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'ENOENT' && code !== 'ESRCH') unreadable = true;
      }
    }
    if (threadStats.length === 0) {
      unreadable = true; // 一个线程都没读到，无法确认
      continue;
    }
    if (tgidHasLiveThread(threadStats)) foundLiveThread = true;
  }
  const afterError = killZero();
  const afterKill = afterError === null ? 'present'
    : afterError.code === 'ESRCH' ? 'esrch'
    : 'other-error';
  return classifyGroupProbe({ startKill, foundLiveThread, unreadable, afterKill });
}

/** 把原始 payload 转发给用户自己的 statusline 命令；本函数负责最终 process.exit。 */
function forwardStatuslineChain(chain: string, raw: Buffer): void {
  let child: ReturnType<typeof spawn>;
  const killGroup = (signal: NodeJS.Signals) => {
    if (child.pid) {
      try { process.kill(-child.pid, signal); return; } catch { /* 组已不在 → 退回单进程 */ }
    }
    try { child.kill(signal); } catch { /* */ }
  };
  let killTimer: NodeJS.Timeout | undefined;
  const cleanupSignals: NodeJS.Signals[] = ['SIGTERM', 'SIGINT', 'SIGHUP'];
  let terminating = false;
  let parentSignal: NodeJS.Signals | undefined;
  // 残留进程组被 SIGKILL 收口后要透传的 leader 退出码；undefined 表示看门狗超时路径
  // （leader 仍存活到宽限结束），按既有契约 exit 0。
  let pendingExitCode: number | undefined;
  // detached 进程组 + kill(-pgid) 是 POSIX 语义；Windows 上没有等价整组回收，保持
  // 旧的「leader 退出即返回」行为，不引入额外宽限延迟。
  const posixProcessGroups = process.platform !== 'win32';
  const detachParentSignals = () => {
    for (const sig of cleanupSignals) process.off(sig, onParentSignal);
  };
  const cleanup = () => {
    clearTimeout(watchdog);
    if (killTimer) clearTimeout(killTimer);
    detachParentSignals();
  };
  const reRaiseParentSignal = () => {
    try {
      process.kill(process.pid, parentSignal ?? 'SIGTERM');
    } catch {
      process.exit(0);
    }
  };
  // 必须先摘除本函数的监听再自杀：否则 self-signal 会重入 onParentSignal。
  const finishWithParentSignal = () => {
    detachParentSignals();
    reRaiseParentSignal();
  };
  // TERM 宽限后升级 SIGKILL：看门狗路径据此 exit 0；leader 提前退出的残留回收路径
  // 据此透传 leader 退出码；宿主信号路径在 KILL 后按原信号自杀，保留宿主看到的信号
  // 退出语义。codeAfterKill 仅在新布防的回收路径上设置。
  const armKillEscalation = (codeAfterKill?: number) => {
    if (killTimer) clearTimeout(killTimer);
    if (codeAfterKill !== undefined) pendingExitCode = codeAfterKill;
    killTimer = setTimeout(() => {
      killGroup('SIGKILL');
      if (terminating) finishWithParentSignal();
      else finish(pendingExitCode ?? 0);
    }, STATUSLINE_CHAIN_KILL_GRACE_MS);
  };
  const onParentSignal = (sig: NodeJS.Signals) => {
    if (terminating) {
      // 宽限期内的第二次终止信号：不能在此之前摘监听让它走默认处置——否则父进程会
      // 在 SIGKILL 升级定时器触发前被第二个信号杀死，定时器随进程消失，抗信号 chain
      // 仍成孤儿并握着 stdout。改为立即 KILL 整组，再按首个信号退出。
      killGroup('SIGKILL');
      if (killTimer) clearTimeout(killTimer);
      finishWithParentSignal();
      return;
    }
    terminating = true;
    parentSignal = sig;
    // statuslineHookCommand() 在 POSIX 下通过 `exec` 顶替外层 sh，宿主取消时的
    // SIGTERM/SIGHUP/SIGINT 会直达本进程。先向 detached 的 chain 进程组发同一信号；
    // 合作型 chain 退出后在 child exit 里立即按原信号自杀。对忽略/捕获信号的 chain，
    // 保留 SIGKILL 升级定时器；监听也保留到真正自杀前，使宽限期内的重复信号走上面
    // 的强杀分支而不是 Node 默认终止。
    clearTimeout(watchdog);
    killGroup(sig);
    armKillEscalation();
  };
  // 子进程可能在 spawn 返回之前就发布 PID。先接管宿主信号，避免此时父进程
  // 按默认动作退出而留下整个进程组。信号回调在本轮同步初始化结束后执行。
  for (const sig of cleanupSignals) process.on(sig, onParentSignal);
  try {
    // detached：让 sh 及其子进程独占一个进程组，看门狗按组杀——用户脚本常是
    // `bash ~/.claude/statusline.sh`（内部再 spawn jq / git），只杀 sh 会留下握着
    // stdout 管道的孤儿，Claude 读不到 EOF 会一直等。
    child = spawn('/bin/sh', ['-c', chain], {
      stdio: ['pipe', 'inherit', 'inherit'],
      detached: true,
      env: chainEnv(),
    });
  } catch (error) {
    detachParentSignals();
    statuslineDiagnostic(`chain spawn failed: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(0);
  }
  const watchdog = setTimeout(() => {
    killGroup('SIGTERM');
    armKillEscalation();
  }, STATUSLINE_CHAIN_TIMEOUT_MS);
  const finish = (code: number) => {
    cleanup();
    process.exit(code);
  };
  child.once('error', (error) => {
    statuslineDiagnostic(`chain failed: ${error instanceof Error ? error.message : String(error)}`);
    finish(0);
  });
  // leader（chain sh，exec 后即被替换的命令进程）退出。
  // 正常结束透传退出码；被信号杀（含看门狗）⇒ 0。
  child.once('exit', (code, signal) => {
    const leaderExitCode = signal ? 0 : (code ?? 0);
    if (terminating) {
      // 宿主信号路径：动作策略见 decideTerminatingExit。
      const action = decideTerminatingExit(probeProcessGroup(child.pid), posixProcessGroups);
      if (action === 're-raise-signal') { finishWithParentSignal(); return; }
      if (action === 'kill-group-then-signal') {
        killGroup('SIGKILL');
        if (killTimer) clearTimeout(killTimer);
        finishWithParentSignal();
        return;
      }
      // live：保留已布防的 SIGKILL 升级，由它整组 KILL 后按原信号自杀。
      return;
    }
    // 非信号路径：动作策略见 decideEarlyExit。
    const action = decideEarlyExit(probeProcessGroup(child.pid), posixProcessGroups, Boolean(killTimer));
    if (action === 'finish') {
      // 整组已空（权威 ESRCH）或 Windows：立即透传 leader 退出码，零额外延迟。
      finish(leaderExitCode);
      return;
    }
    if (action === 'keep-kill-timer') {
      // 看门狗已经发出 TERM 并布防了 1s SIGKILL 升级：绝不能 finish() 清掉定时器；
      // 保留它完成整组 KILL，只把最终退出码对齐 leader 结局（看门狗 TERM 杀 leader
      // 时 leaderExitCode 为 0，与既有契约一致）。
      pendingExitCode = leaderExitCode;
      return;
    }
    clearTimeout(watchdog);
    if (action === 'kill-group-and-finish') {
      // kill(0) 仍确认组存在，但快照没找到活线程：可能只剩 zombie，也可能漏掉了换代
      // child。zombie 对 SIGKILL 无害，直接整组 KILL 兜底后按 leader 码退出，不等宽限。
      killGroup('SIGKILL');
      finish(leaderExitCode);
      return;
    }
    // term-then-arm（state === 'live'）：先 TERM 给合作子孙清理机会，宽限后 SIGKILL
    // 整组并透传 leader 退出码。
    killGroup('SIGTERM');
    armKillEscalation(leaderExitCode);
  });
  // 用户命令可能不读 stdin 就退出 → EPIPE，吞掉即可。
  child.stdin?.on('error', () => { /* */ });
  child.stdin?.end(raw);
}

export async function runStatusline(): Promise<void> {
  try {
    const raw = await readStdinWithTimeout(STATUSLINE_STDIN_TIMEOUT_MS);
    const sessionId = process.env.BOTMUX_SESSION_ID;
    // env 缺失 ⇒ 非 botmux 会话（用户手跑 / adopt），不落盘，只做转发。
    if (sessionId) {
      try {
        persistSnapshot(raw, sessionId);
      } catch (error) {
        statuslineDiagnostic(`snapshot not written: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    const chain = process.env.BOTMUX_STATUSLINE_CHAIN;
    if (!chain) process.exit(0);
    forwardStatuslineChain(chain, raw);
  } catch {
    process.exit(0);
  }
}
