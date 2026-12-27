import { normalizeDelegatedSlashCommand } from './delegated-slash.js';
import { isTraeLoginCompleteCommandText } from './trae-login-command.js';
import { resolveCliName } from '../adapters/cli/registry.js';
import { QODER_REASONING_EFFORTS } from '../services/qoder-model-catalog.js';
/**
 * 命令路由器 —— 斜杠命令的**分类层**（设计 docs/design/2026-09-11-command-router.md R1 / §5）。
 *
 * 输入是命令车道文本（今天 daemon 里剥掉前导 @ 之后的 `cmdContent`）加四样上下文：入口
 * （新话题 / thread）、会话相位（session-phase.ts）、按 bot/CLI 算好的透传集、发送方是不是
 * bot。输出是一条**决策**：这条消息归谁认领、以什么会话政策处理。执行仍在 daemon 两条入口
 * 里，路由器只回答"是什么"，不做效果。
 *
 * PR-2 的约定：**决策与今天逐字一致**（零语义变化），差分由 test/legacy-oracle 的冻结 oracle
 * 穷举验证；唯一的有意变化（thread 入口 `/card` `/cot` 收敛为前置特判）登记在差分测试的
 * INTENTIONAL 名单。相位在这里只用两个谓词：有没有会话（sessionPolicy 的 precreate/existing）、
 * 有没有活 worker（级联识别闸）；"透传送不送得进去"由执行段按 `ds.worker` 实时判，不在这里
 * 按相位重复猜——§5 矩阵里 worktreeCreating / queued 两格的"拒"因此**没有**被编码。
 *
 * 纯函数：不读配置、不碰会话表。透传集由调用方按入口口径求值（新话题按 live bot 配置；
 * thread 按冻结的 `cliLaunchSnapshot.cliId`，见 R2）后传入。
 */
import {
  DAEMON_COMMANDS,
  commandSpec,
  commandSpecForCli,
  commandCliIdMatches,
  isBuiltinSlashCommandName,
  MULTILINE_COMMANDS,
  ROUTE_SPECIAL_COMMANDS,
  SESSIONLESS_DAEMON_COMMANDS,
  type CommandSpecialHandler,
} from './command-schema.js';
import { PASSTHROUGH_COMMANDS } from './passthrough-commands.js';
import { docWatchCommandNeedsSession } from './doc-watch-command.js';
import { phaseHasLiveWorker, phaseHasSession, type SessionPhase } from './session-phase.js';

const DEFAULT_EFFORT_HEADER_RE = /^\/effort\s+(?:low|medium|high|xhigh|max|ultra)(?:\s|$)/i;
const QODER_EFFORT_HEADER_RE = new RegExp(`^\\/effort\\s+(?:${QODER_REASONING_EFFORTS.join('|')})(?:\\s|$)`, 'i');

export interface SlashCommandInvocation {
  cmd: string;
  content: string;
}

/** Parse a user-authored slash command after leading @mentions have already
 *  been stripped. Messages that look like command examples or command lists
 *  are intentionally left for the CLI instead of being intercepted by the
 *  daemon; otherwise discussion text such as `/adopt <pane>` can accidentally
 *  trigger real daemon actions. */
export function parseSlashCommandInvocation(
  content: string,
  cliId?: string,
  /** Commands that accept a multi-line body for this message only (see
   *  `SlashRouteInput.multilineCommands`); on top of MULTILINE_COMMANDS. */
  multilineCommands?: ReadonlySet<string>,
  /** Opt-in CLI variants participate only when their caller-enabled route is active. */
  piDmResetEnabled = false,
): SlashCommandInvocation | null {
  // trim BOTH ends: a trailing newline/space rides into the returned `content`
  // and, for a passthrough command relayed verbatim to the CLI (raw_input), gets
  // typed as a literal trailing newline — which breaks the CLI's slash-command
  // detection (it sees a multi-line message, not a `/cmd`). Internal newlines for
  // MULTILINE_COMMANDS are preserved (trim only touches the ends).
  const trimmed = content.trim();
  if (!trimmed.startsWith('/')) return null;

  const lines = trimmed.split(/\r?\n/);
  const firstLine = (lines[0] ?? '').trimEnd();
  const [cmdRaw] = firstLine.split(/\s+/);
  const cmd = cmdRaw?.toLowerCase();
  if (!cmd) return null;
  // Callback control input can contain malformed URLs/angle brackets or
  // pasted newlines. Keep it on the administrator path for validation; it
  // must never become a model prompt merely because the syntax is invalid.
  if (cmd === '/dashboard' && isTraeLoginCompleteCommandText(trimmed)) {
    return { cmd, content: trimmed };
  }

  // Explicit payload commands keep their entire body, including examples.
  const cliSpec = commandSpecForCli(cmd, cliId);
  const spec = cliSpec?.routingOptIn === 'piDmReset' && !piDmResetEnabled ? commandSpec(cmd) : cliSpec;
  const effortHeaderMatches = cliId === 'qodercli'
    ? QODER_EFFORT_HEADER_RE.test(trimmed)
    : DEFAULT_EFFORT_HEADER_RE.test(trimmed);
  const cliPayload = !!spec?.cliId && commandCliIdMatches(spec.cliId, cliId) && spec.multiline === true
    && (spec.name !== '/effort' || effortHeaderMatches);
  // Antigravity sends the entire side question to a separate native
  // conversation. Splitting later lines into a cascade would send that part
  // of the question into the main conversation instead.
  const antigravityBtw = cliId === 'antigravity' && cmd === '/btw';
  const literalBody = antigravityBtw || (spec?.literalBody === true && (!spec.cliId || cliPayload));
  // Treat angle-bracket placeholders as documentation, not an invocation.
  const effortPayload = cliPayload && spec?.name === '/effort';
  const invocationPrefix = effortPayload ? firstLine.split(/\s+/).slice(0, 2).join(' ') : firstLine;
  if ((!literalBody || effortPayload) && /<[^>\r\n]+>/.test(invocationPrefix)) return null;

  const restNonBlank = lines.slice(1).map(l => l.trim()).filter(Boolean);
  if (restNonBlank.length > 0) {
    // A list of slash commands is almost certainly discussion / planning text.
    if (!literalBody && restNonBlank.some(l => l.startsWith('/'))) return null;
    if (!MULTILINE_COMMANDS.has(cmd) && !multilineCommands?.has(cmd) && !cliPayload && !antigravityBtw) return null;
  }

  return { cmd, content: trimmed };
}

/**
 * `/watch-comment <doc>` 是会话型操作：即使命令族的 list/off/pending 可以无会话
 * 运行，真正开始监听时也要创建/复用当前话题 session 并立即预热 CLI。
 */
export function isSessionlessCommandInvocation(cmd: string, content: string): boolean {
  if (!SESSIONLESS_DAEMON_COMMANDS.has(cmd)) return false;
  if (cmd !== '/watch-comment') return true;
  return !docWatchCommandNeedsSession(content);
}

/**
 * `/cli <唯一可解析 CLI>` is the only `/cli` shape whose handler replaces the
 * entry snapshot (and even that replacement can still be rejected by Riff /
 * bot-env / security checks). The routing gate therefore does NOT skip entry
 * resolution for `/cli`; call sites use {@link isExplicitCliSelectionText} to
 * make a dead entry template non-fatal for that explicit-override shape, while
 * a successfully resolved entry snapshot stays attached if the handler rejects.
 * The resolution check mirrors `command-handler`'s `/cli` branch via the same
 * `resolveCliName`.
 */
function isExplicitCliSelection(cmd: string, fullText: string): boolean {
  if (cmd !== '/cli') return false;
  // parseSlashCommandInvocation returns the whole invocation as `content`;
  // strip the command prefix to get the argument list, mirroring the handler.
  const args = fullText.replace(/^\/cli(?:\s+|$)/i, '').trim().split(/\s+/u).filter(Boolean);
  if (args.length !== 1) return false;
  return resolveCliName(args[0]!)?.kind === 'cli';
}

/** Text-level form of {@link isExplicitCliSelection} for call sites that only
 * have the raw slash text (e.g. the daemon snapshot-resolution boundary). */
export function isExplicitCliSelectionText(text: string, multilineCommands?: ReadonlySet<string>): boolean {
  const invocation = parseSlashCommandInvocation(text, undefined, multilineCommands);
  if (!invocation) return false;
  return isExplicitCliSelection(invocation.cmd, invocation.content);
}

/** Commands that a fresh topic can handle before selecting an Agent. CLI-specific
 * commands still need the prospective CLI to decide between handling and passthrough.
 * `entryAgentIndependent` commands (`/adopt`) never consume the entry snapshot.
 * `/cli` is intentionally NOT gated here: bare/unknown/rejected shapes must keep
 * the entry Agent, and the explicit-selection dead-template tolerance is handled
 * at the snapshot-resolution call sites via {@link isExplicitCliSelectionText}. */
export function isCliIndependentNoSessionCommand(text: string, multilineCommands?: ReadonlySet<string>): boolean {
  const invocation = parseSlashCommandInvocation(text, undefined, multilineCommands);
  if (!invocation) return false;
  const spec = commandSpec(invocation.cmd);
  if (!spec || spec.cliId) return false;
  return !!spec.special || !!spec.claimWithoutSessionOnly || spec.sessionPolicy === 'existingOnly'
    || !!spec.entryAgentIndependent
    || isSessionlessCommandInvocation(invocation.cmd, invocation.content);
}

export type RouteContext = 'new-topic' | 'thread';

export interface SlashRouteInput {
  /** Effective, session-frozen CLI for native app-server commands. */
  cliId?: string;
  /** Caller-computed eligible Pi DM reset surface; never inferred from message text. */
  piDmResetEnabled?: boolean;
  /** 命令车道文本：已剥前导 @（今天的 `cmdContent`）。 */
  text: string;
  context: RouteContext;
  /** 新话题入口恒为 `none`（那条路径不查 activeSessions）；thread 入口按 `deriveSessionPhase(existingDs)`。 */
  phase: SessionPhase;
  /** `resolvePassthroughCommands(...)` 的结果，按入口口径求值（R2）。 */
  passthrough: ReadonlySet<string>;
  /** adapter `defaultPassthroughCommands`——无会话时允许冷启动的透传命令（`/goal`）。 */
  coldStartPassthrough: ReadonlySet<string>;
  senderIsBot: boolean;
  acceptSlashFromBots: boolean;
  /** 这个会话能不能跑 runtime 级联（§6）：非 riff/mojo 后端、非 adopt 会话。缺省 = 不能。 */
  cascadeCapable?: boolean;
  /** 消息带附件时不切级联（附件跟正文走一条路），整条按今天转发。 */
  hasAttachments?: boolean;
  /** 现有会话只是命令预建的空壳（见 worker-pool 的 isResumeRecoveryPlaceholder：只认持久化的
   *  对话历史与已接纳工作，刻意忽略 `cliId` / `cliLaunchSnapshot` 这类「选择而非启动」的标记，
   *  与 isDisposableCommandScratch 不同）。只影响「仅无会话时认领」的命令（`/resume`）：空壳不算
   *  会话。缺省 = 不是空壳。 */
  sessionIsCommandScratch?: boolean;
  /** A persisted backend runtime is real session evidence even before the first conversation turn. */
  sessionHasBackendState?: boolean;
  /** Precomputed opt-in set, empty unless the effective backend is remote-runner. */
  delegatedCommands?: ReadonlySet<string>;
  /** 当前 bot 有效插件声明的飞书指令：指令名 → pluginId（两个插件同名时为 null，执行段 fail closed）。
   *  缺省 = 无插件指令，判定与改造前逐字一致。 */
  pluginCommands?: ReadonlyMap<string, string | null>;
  /** 本条消息额外接受多行正文的命令（按 bot 配置 + 本条正文由入口算好）。今天只有
   *  `/g` 带任务开工时（首行 `--start`，或 `groupCreation.autoStart: true` 且无
   *  `--no-start`）才放进来；缺省 = 判定与改造前逐字一致。 */
  multilineCommands?: ReadonlySet<string>;
}

/** runtime 级联的一项：透传命令行，或最后的正文。 */
export type CascadeItem =
  | { kind: 'passthrough'; cmd: string; content: string }
  | { kind: 'body'; text: string };

export type SlashRouteDecision =
  /** 交给 CLI 当普通消息：没有命令 token / 讨论文本 / bot 发送方被门掉 / 认不出的 `/xxx`
   *  （后者带上 `cmd`：入口的 grant 限制闸对认不出的斜杠命令同样要查，与改造前一致）。 */
  | { kind: 'forward'; reason: 'no_slash' | 'discussion' | 'bot_gated' }
  | { kind: 'forward'; reason: 'unknown_slash'; cmd: string }
  /** 路由入口的前置特判处理器，不进 handleCommand、不建会话。 */
  | { kind: 'special'; cmd: string; content: string; handler: CommandSpecialHandler }
  /** 透传给 CLI：`cold_start` = 无会话但允许冷启动拉起会话；`to_session` = 交给执行段——有活 worker 就
   *  送 raw_input，否则回"需要活跃 CLI"（执行段按 `ds.worker` 实时判，路由器不重复按相位猜）。 */
  | { kind: 'passthrough'; cmd: string; content: string; delivery: 'cold_start' | 'to_session' }
  /** botmux 自己的命令，带无会话时的会话政策。 */
  | { kind: 'daemon'; cmd: string; content: string; sessionPolicy: 'sessionless' | 'existing_only' | 'precreate' | 'existing' }
  /** Remote Runner 显式下放的会话绑定命令：入口授权后带原文走普通结构化 turn。
   *  unbound = 无会话的 detach，直接回复无绑定，不建会话、不启动 provider。 */
  | { kind: 'delegated_turn'; cmd: string; content: string; sessionPolicy: 'precreate' | 'existing' | 'unbound' }
  /** 插件声明的飞书指令：不建会话、不进 CLI，由入口转给插件服务。pluginId 为 null = 同名冲突。 */
  | { kind: 'plugin'; cmd: string; content: string; pluginId: string | null }
  /** runtime 级联（PR-3）：≥1 条透传命令行 + 可选正文，按书写顺序逐条等 CLI 空闲后送出（§6）。 */
  | { kind: 'cascade'; items: CascadeItem[] }
  /** 级联形状成立，但该会话跑不了（riff / mojo / adopt）：fail closed，回一句"请分条发送"。 */
  | { kind: 'cascade_unsupported'; items: CascadeItem[] };

/**
 * runtime 级联的形状（R3 / §4 会话内文法）：连续的前缀块里每一行都是一条透传命令行
 * （单行形态能过 parseSlashCommandInvocation、且 cmd 在透传集里），从第一条不以命令
 * 开头的行起是正文；正文**不能**以 `/` 开头（那是一条 daemon / 未知命令行，不是正文），
 * 空行只在前缀块内跳过。至少 1 条透传 + 至少 2 项才算级联（单条透传走今天的路径）。
 * 返回 null 表示不是级联，调用方按今天的 forward 处理。
 */
export function parseRuntimeCascade(text: string, passthrough: ReadonlySet<string>): CascadeItem[] | null {
  const lines = text.trim().split(/\r?\n/);
  const items: CascadeItem[] = [];
  let i = 0;
  for (; i < lines.length; i += 1) {
    const line = lines[i]!.trim();
    if (line === '') continue;
    if (!line.startsWith('/')) break;
    const single = parseSlashCommandInvocation(line);
    if (!single || !passthrough.has(single.cmd)) {
      // 前缀块里出现非透传的命令行（daemon 命令 / 未知 / 占位符）→ 不是级联。
      return null;
    }
    items.push({ kind: 'passthrough', cmd: single.cmd, content: single.content });
  }
  if (items.length === 0) return null;
  if (i < lines.length) {
    const body = lines.slice(i).join('\n').trim();
    if (body.startsWith('/')) return null;
    if (body) items.push({ kind: 'body', text: body });
  }
  return items.length >= 2 ? items : null;
}

/** 带 cmd/content 的三类决策（special / passthrough / daemon）——入口里按命令执行的那一段只认这三类。 */
export type SlashCommandDecision = Extract<SlashRouteDecision, { cmd: string; content: string }>;

export function isCommandDecision(decision: SlashRouteDecision): decision is SlashCommandDecision {
  return decision.kind === 'special' || decision.kind === 'passthrough' || decision.kind === 'daemon' || decision.kind === 'delegated_turn';
}

export function classifySlash(input: SlashRouteInput): SlashRouteDecision {
  // ① bot 门：在 parse 之前——被门掉的 bot 消息连"是不是命令"都不判。
  if (input.senderIsBot && !input.acceptSlashFromBots) {
    return { kind: 'forward', reason: 'bot_gated' };
  }

  // ② parse：不以 `/` 开头是"没有命令"；占位符/多行是"讨论文本"。
  const piDmResetRoute = input.context === 'thread' && phaseHasSession(input.phase) && input.piDmResetEnabled === true;
  const invocation = parseSlashCommandInvocation(input.text, input.cliId, input.multilineCommands, piDmResetRoute);
  if (!invocation) {
    if (!input.text.trim().startsWith('/')) return { kind: 'forward', reason: 'no_slash' };
    // 多行被今天的解析器判成"讨论文本"的，只在「thread + 活 worker + 无附件」下再试一次
    // 级联形状（PR-3 唯一的语义变化，§9）；其它相位/入口维持今天的整条转发。
    if (input.context === 'thread' && phaseHasLiveWorker(input.phase) && !input.hasAttachments) {
      const items = parseRuntimeCascade(input.text, input.passthrough);
      if (items) return input.cascadeCapable ? { kind: 'cascade', items } : { kind: 'cascade_unsupported', items };
    }
    return { kind: 'forward', reason: 'discussion' };
  }
  const { cmd, content } = invocation;
  // ③ 前置特判（不进 handleCommand、不建会话）。在透传闸之前判，与透传集恒不相交，
  //    所以先后顺序不可观测。
  const special = ROUTE_SPECIAL_COMMANDS.get(cmd);
  if (special) return { kind: 'special', cmd, content, handler: special };

  const delegated = normalizeDelegatedSlashCommand(cmd);
  if (delegated && input.delegatedCommands?.has(delegated)) {
    const hasSession = phaseHasSession(input.phase) && input.phase !== 'closed' && (!input.sessionIsCommandScratch || input.sessionHasBackendState === true);
    return { kind: 'delegated_turn', cmd, content,
      sessionPolicy: hasSession ? 'existing' : delegated === '/adopt' ? 'precreate' : 'unbound' };
  }

  const cliSpec = commandSpecForCli(cmd, input.cliId);
  const spec = cliSpec?.routingOptIn === 'piDmReset' && !piDmResetRoute ? commandSpec(cmd) : cliSpec;
  const cliCommand = spec?.cliId !== undefined && commandCliIdMatches(spec.cliId, input.cliId);
  // 「仅无会话时认领」的命令（`/resume`）：无会话（或只有命令空壳，如关闭后发过 /help）
  // → 先于透传闸认领（没有 CLI 可透传）；
  // 有会话 → 落到下面的透传闸 / 未知命令转发，与改造前逐字一致（它不在 DAEMON_COMMANDS 里）。
  if (spec?.claimWithoutSessionOnly && (input.phase === 'none' || input.phase === 'closed' || input.sessionIsCommandScratch)) {
    return { kind: 'daemon', cmd, content, sessionPolicy: 'sessionless' };
  }

  // ④ 透传闸（先于 DAEMON_COMMANDS；两集合恒不相交，顺序因此不可观测）。
  if (!cliCommand && input.passthrough.has(cmd)) {
    const hasSession = phaseHasSession(input.phase);
    if (!hasSession && input.coldStartPassthrough.has(cmd)) {
      return { kind: 'passthrough', cmd, content, delivery: 'cold_start' };
    }
    return { kind: 'passthrough', cmd, content, delivery: 'to_session' };
  }

  // ⑤ 全局 daemon 命令，以及 schema 中匹配当前 CLI 的命令。
  if (cliCommand || DAEMON_COMMANDS.has(cmd)) {
    if (isSessionlessCommandInvocation(cmd, content)) {
      return { kind: 'daemon', cmd, content, sessionPolicy: 'sessionless' };
    }
    if (spec?.sessionPolicy === 'existingOnly') {
      return { kind: 'daemon', cmd, content, sessionPolicy: 'existing_only' };
    }
    return { kind: 'daemon', cmd, content, sessionPolicy: phaseHasSession(input.phase) ? 'existing' : 'precreate' };
  }

  // ⑤½ 插件声明的指令。排在内置与透传之后：插件永远盖不住 botmux 自己的命令，
  //    bot 显式配置的 customPassthroughCommands 同名时也以透传为准。
  //    运行时栅栏同安装期 scanner：内置名与固定透传名即使出现在（旧版/被篡改的）registry 里也不归插件——
  //    codex-app 这类无 raw 面的 CLI 透传集为空，没有这道栅栏 `/compact` 会落到插件手里。
  const pluginId = isBuiltinSlashCommandName(cmd) || PASSTHROUGH_COMMANDS.has(cmd)
    ? undefined
    : input.pluginCommands?.get(cmd);
  if (pluginId !== undefined) return { kind: 'plugin', cmd, content, pluginId };

  // ⑥ 认出是 `/xxx` 但不属于任何集合 → 当普通消息转发（cmd 留给入口的 grant 限制闸）。
  return { kind: 'forward', reason: 'unknown_slash', cmd };
}
