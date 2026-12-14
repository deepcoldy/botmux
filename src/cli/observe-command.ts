// `botmux observe` — read-only worker/session runtime observe CLI.
//
// Shape (v1):
//   botmux observe [--session <id>] [--lark-app <appId>] [--include-raw]
//                  [--include-task] [--tail-lines <N>] [--active | --since <duration>]
//
// The command shells out to `fetchObserveSnapshot` / `fetchObserveSession`,
// which reuse the daemon HMAC loopback IPC. It never talks to backends, tmux,
// or persistent stores directly — the daemon has already composed the
// canonical SessionRow that this CLI is a stdout shim over.
//
// Exit codes:
//   0  every probe returned `ok` (or session-level `not_found`, which is a
//      legitimate answer, not an error).
//   1  at least one probe surfaced `unauthorized`/`unreachable`/`daemon_offline`.
//   2  argument parsing failure.

import {
  fetchObserveSession,
  fetchObserveSnapshot,
} from '../services/session-observe-command-fetch.js';
import type { ObserveProbeStatus } from '../services/session-observe.js';
import { OBSERVE_TAIL_MAX_LINES, parseObserveTailLines } from '../services/observe-terminal-tail.js';
import { parseIdleDurationMs } from './idle-suspend-command.js';

const ACTIVE_DEFAULT_WINDOW_MS = 24 * 60 * 60_000;

interface ParsedArgs {
  sessionId?: string;
  larkAppId?: string;
  includeRaw: boolean;
  includeTask: boolean;
  tailLines?: number;
  activeWithinMs?: number;
  help: boolean;
}

function parseArgs(argv: string[]): { ok: true; args: ParsedArgs } | { ok: false; error: string } {
  const args: ParsedArgs = { includeRaw: false, includeTask: false, help: false };
  let since: number | undefined;
  let active = false;
  for (let i = 0; i < argv.length; i++) {
    const raw = argv[i];
    if (raw === '--help' || raw === '-h') { args.help = true; continue; }
    if (raw === '--include-raw') { args.includeRaw = true; continue; }
    if (raw === '--include-task') { args.includeTask = true; continue; }
    if (raw === '--tail-lines' || raw.startsWith('--tail-lines=')) {
      const value = raw === '--tail-lines' ? argv[++i] : raw.slice('--tail-lines='.length);
      const lines = parseObserveTailLines(value);
      if (lines === undefined) {
        return { ok: false, error: `--tail-lines 需要 1 到 ${OBSERVE_TAIL_MAX_LINES} 之间的整数` };
      }
      args.tailLines = lines;
      continue;
    }
    if (raw === '--active') { active = true; continue; }
    if (raw === '--since' || raw?.startsWith('--since=')) {
      const v = raw === '--since' ? argv[++i] : raw.slice('--since='.length);
      if (!v) return { ok: false, error: '--since 需要一个时长，如 6h、30m、2d' };
      const ms = parseIdleDurationMs(v);
      if (ms === undefined) return { ok: false, error: `--since 时长无效：${v}（写成 6h、30m、2d 这样）` };
      since = ms;
      continue;
    }
    if (raw === '--session') {
      const v = argv[++i];
      if (!v) return { ok: false, error: `${raw} 需要一个值` };
      args.sessionId = v;
      continue;
    }
    if (raw?.startsWith('--session=')) { args.sessionId = raw.slice('--session='.length); continue; }
    if (raw === '--lark-app') {
      const v = argv[++i];
      if (!v) return { ok: false, error: `${raw} 需要一个值` };
      args.larkAppId = v;
      continue;
    }
    if (raw?.startsWith('--lark-app=')) { args.larkAppId = raw.slice('--lark-app='.length); continue; }
    return { ok: false, error: `未知参数：${raw}` };
  }
  if (args.tailLines !== undefined && !args.sessionId) {
    return { ok: false, error: '--tail-lines 仅用于 --session <id> 单会话查询' };
  }
  if (active || since !== undefined) {
    if (args.sessionId) return { ok: false, error: '--active / --since 只用于列表，不能和 --session 一起用' };
    args.activeWithinMs = since ?? ACTIVE_DEFAULT_WINDOW_MS;
  }
  return { ok: true, args };
}

const HELP_TEXT = `botmux observe — 读取 daemon 实时 SessionRow 投影（v1，只读）

用法：
  botmux observe                       # 列出所有在线 daemon 的所有会话
  botmux observe --session <id>        # 单个会话
  botmux observe --lark-app <appId>    # 仅指定 daemon
  botmux observe --include-raw         # 附加原始 SessionRow 供诊断
  botmux observe --include-task        # 每个会话附加 task（任务状态，见下）
  botmux observe --session <id> --tail-lines <N>  # 只读尾屏，N 为 1–${OBSERVE_TAIL_MAX_LINES}
  botmux observe --active              # 只列没关闭、且在跑或 24 小时内有消息的会话
  botmux observe --since 6h            # 同 --active，窗口改成 6 小时（支持 ms/s/m/h/d/w）

字段（v1 canonical）：
  identity/cli/backend, liveness (alive|not_running|closed|unknown),
  turn (working|idle|starting|analyzing|limited|stalled|interrupted|unknown),
  phase (仅 'unknown'), queued/parkedOrSuspended/closed (boolean|'unknown'),
  queue: 每会话排队状态 { status: 'known', pendingCount, oldestEnqueuedAt|null } 或 { status: 'unknown', pendingCount: 'unknown', oldestEnqueuedAt: 'unknown' }（按排队条目计数而非原始消息数；不可用时报 unknown，不填 0）。
  inputPending: live worker 尚有未被 CLI 接受的输入（可选 true）；waiting: 当前等待原因与时长。
  executionActivity: 已验证阶段(tool|model_queue|unknown)、来源、运行时长与最后活动；缺少时长时不填 0。
  backgroundTaskCount, pendingRepo, queuedActivationPending, queuedActivationTailCount, lastActivityAt, workingDirectory, rawStatus, context, credits.
  probe.status: ok|unauthorized|unreachable|not_found|daemon_offline|not_hosted_here。
  not_hosted_here：指定的 Bot 不在本机（在别的机器上），本机看不到，不代表离线。

context（上下文占用，仅 --session 单会话查询；Claude Code / Codex / AtomCode / Qoder CLI / MiniMax / Kimi / Pi / TraeX）：
  { usedTokens, windowTokens|null, percentUsed?, compactions|null, measuredAt, source }
  usedTokens    最近一次请求的提示大小（不是累计 token）；仅当 CLI 原生只报占用比例
                （如 Qoder 托管模型）时为 0 并附带 percentUsed。
  windowTokens  CLI 自己报的上下文窗口；Claude 取 statusline 快照（超过 10 分钟即
                null），Codex / TraeX 取 rollout、AtomCode 取 .index、Qoder CLI 取 JSONL、
                MiniMax 取 SQLite、Kimi 取 config.toml、Pi 取 models.json；从不按模型名猜。
  percentUsed   原生上下文占用百分比（0–100，仅在 CLI 原生提供比例且无 token 计数时出现）。
  compactions   上下文被压缩的次数；无法可靠统计时为 null（不是 0）。
  measuredAt    原生测量时间；没有逐条时间戳时取文件 mtime 上界（epoch ms）。
  source        claude-transcript | codex-rollout | atomcode-index | qoder-jsonl | minimax-sqlite | kimi-wire | pi-jsonl | traex-jsonl。
  credits       累计 provider credit 消耗（如 Qoder 托管订阅模型，仅 > 0 时出现在会话顶层）。
  拿不到（别的 CLI、无 transcript、尚无用量、transcript 过大）时整块缺省——
  不会填 0 或猜测值。列表模式为避免批量扫 transcript 不带 context，要读请用 --session。

task（任务状态，仅 --include-task；与 Dashboard 看板 / 决策看板同一套推导）：
  { kind, reason?, detail?, at?, busySinceAt?, summary?, remaining? }
  kind          needs_you | working | delivered | unfinished | idle | closed。
  reason        仅 needs_you：attention | tui_prompt | pending_repo | limited | stalled | interrupted。
  detail        仅 needs_you：举手原因、中断诊断或错误码（有才给）。
  at            needs_you：举手 / 中断时刻；delivered：本轮结果时刻；closed：关闭时刻（epoch ms）。
  busySinceAt   仅 working：这一段忙碌的开始时刻（有才给）。
  summary       仅 delivered：最终回复第一行（有才给）。
  remaining     仅 unfinished：还剩几项 TODO。
  daemon 没给出已知运行态时不带 task；读不到本轮结果的会话按空闲 / 没做完给，不推成已交付。

terminalTail（仅 --session <id> --tail-lines <N> 且找到了会话时）：
  { status: "ok", lines: string[] } 或 { status: "unavailable" }。只读 tmux / Herdr
  最近的纯文本行，可能少于 N；凭证或敏感行会被遮蔽。未显式请求时不读取终端。

--active / --since 只作用于列表：保留没关闭、并且在跑（liveness=alive）或
  lastActivityAt 落在窗口内的会话；不传时输出与以前一致。

Probe 失败不回退旧缓存；phase 目前只报 unknown。
`;

function isFailureProbe(status: ObserveProbeStatus): boolean {
  return status === 'unauthorized' || status === 'unreachable' || status === 'daemon_offline' || status === 'not_hosted_here';
}

export async function runObserveCommand(argv: string[]): Promise<number> {
  const parsed = parseArgs(argv);
  if (!parsed.ok) {
    process.stderr.write(`${parsed.error}\n\n${HELP_TEXT}`);
    return 2;
  }
  if (parsed.args.help) {
    process.stdout.write(HELP_TEXT);
    return 0;
  }
  const { sessionId, larkAppId, includeRaw, includeTask, activeWithinMs, tailLines } = parsed.args;
  try {
    if (sessionId) {
      const session = await fetchObserveSession(sessionId, { larkAppId, includeRaw, includeTask, tailLines });
      process.stdout.write(`${JSON.stringify(session, null, 2)}\n`);
      return isFailureProbe(session.probe.status) ? 1 : 0;
    }
    const snapshot = await fetchObserveSnapshot({ larkAppId, includeRaw, includeTask, activeWithinMs });
    process.stdout.write(`${JSON.stringify(snapshot, null, 2)}\n`);
    const anyFailure = snapshot.daemons.some(d => isFailureProbe(d.probe.status));
    return anyFailure ? 1 : 0;
  } catch (err) {
    process.stderr.write(`observe 失败：${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }
}
