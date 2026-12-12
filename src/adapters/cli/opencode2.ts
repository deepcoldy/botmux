import { resolveCommand } from './registry.js';
import { BOTMUX_SHELL_HINTS } from './shared-hints.js';
import { wrapBracketedPaste } from './tui-input.js';
import type { CliAdapter, PtyHandle, ResumableSession } from './types.js';
import {
  detectOpenCodeSubmit,
  isOpenCodeSessionBusy,
  isOpenCodeSessionId,
  latestOpenCodeSessionForBotmuxSession,
  listOpenCodeResumableSessions,
  sessionRowExists,
  snapPartBaseline,
  withDb,
} from './opencode.js';

import { stripAnsiScreenText } from '../../utils/idle-detector.js';
import { delay } from '../../utils/timing.js';

/**
 * OpenCode 2.0（opencode2）适配器。OpenCode 2 是 1.x 的下一个主版本（beta，随
 * `@opencode-ai/cli@next` 发布，二进制名 `opencode2`），与 V1 可并行安装。
 *
 * 与 V1 的关键差异（均在 next-17135 实测 / 源码确认）：
 *   - **会话存储是 V2 新表结构**：opencode2 写同一个全局
 *     `~/.local/share/opencode/opencode.db`，但会话/消息落在 `session_v2` /
 *     `session_message` 表（V1 的 session/message/part 表已冻结）。resume 探测、
 *     submit 验证、cliSessionId 捕获、/adopt 导入复用 opencode.ts 导出的 SQLite
 *     实现时统一走 v2 表空间。
 *   - **TUI 顶层命令没有 `--model` 标志**（只有 `run` 子命令有）。传了会被当作
 *     unknown flag 直接打印帮助退出 —— 模型只能通过 opencode 配置/UI 设置，
 *     因此 buildArgs 不注入 model，modelChoices 也留空（setup 跳过模型询问）。
 *   - **`--prompt` 不自动提交**：next-17135 实测把 prompt 填进 composer 后不会
 *     submit（next-17082 上 -s resume 的自动提交行为已回归）。因此首条消息不走
 *     args 注入，改走输入队列 paste+Enter（worker 在 ready 后投递，经 DB 验证），
 *     fresh 与 resume 路径一致 —— 不设 passesInitialPromptViaArgs。
 *   - **插件 API 是全新 V2 契约**（default export `{ id, setup }`，事件走
 *     `ctx.event.subscribe()` 异步迭代流），V1 插件格式不兼容。ask-hook 插件由
 *     hook-installer 的 'opencode2-plugin' 格式写入 `~/.config/opencode/plugins/`
 *     （V2 的全局插件发现目录，复数），回复走新端点
 *     `POST /api/session/{sessionID}/question/{requestID}/reply` + 注册文件发现的
 *     Basic auth + `x-opencode-directory` 头（多 worktree 路由）。
 *   - **TUI 配置迁移到 `~/.config/opencode/cli.json`**（auto 迁移自 tui.json），
 *     skills 仍从 `~/.config/opencode/skills` 全局发现（V2 文档确认）。
 */

const OPENCODE_PASTE_THRESHOLD = 150;

/** OpenCode 2.5.1 的空输入框占位符是 `Ask anything…` 加一条轮换的引号示例
 * （`Ask anything… "Fix broken tests"`）；窄屏会把示例截断到只剩开引号，极窄时
 * 只剩前缀。只有这些「整行就是占位符」的形状算占位符：引号示例闭合后若还有
 * 真人文字（如 `Ask anything… "Fix broken tests" please review this`），是真草稿，
 * 必须拦住，否则 bot 正文会被追加到人工草稿后合并提交。 */
function isOpenCode2ComposerPlaceholder(text: string, fullLine: string, width: number | undefined): boolean {
  const value = text.trim();
  if (value === 'Ask anything…') return true;
  // 完整占位符：前缀 + 唯一一个闭合引号示例，行尾不得再有文字。
  if (/^Ask anything…\s+"[^"]*"$/.test(value)) return true;
  // 未闭合引号本身不可区分窄屏截断与宽屏真人草稿：仅当该行顶到右边界（截断证据）
  // 且已知宽度时才按截断占位豁免；无宽度证据按真草稿处理（fail-closed）。
  if (/^Ask anything…\s+"[^"]*$/.test(value)) {
    if (width === undefined) return false;
    const endCol = [...fullLine.replace(/\s+$/, '')].length;
    return width - endCol <= 1;
  }
  return false;
}

/** 从分隔行向上扫描输入框的 ┃ 内容行；遇到第一个非 ┃ 行即停止。 */
function opencode2DraftRowsHaveText(rows: string[], width: number | undefined): boolean {
  for (const line of rows) {
    const row = /^\s*┃\s*(.*)$/.exec(line);
    if (!row) break;
    if (row[1] && !isOpenCode2ComposerPlaceholder(row[1], line, width)) return true;
  }
  return false;
}

/** 2.5.1 的输入区在底边、模型行和空行上方。关闭弹窗后可能已经有人开始打字。
 * `width` 为终端列数（worker 传缓存的 renderCols）；缺省时用 ╹▀ 底边宽度推断。 */
export function openCode2ComposerHasDraft(viewport: string, width?: number): boolean {
  const lines = stripAnsiScreenText(viewport).split(/\r?\n/).reverse();
  // 不透明主题：底边 ╹▀▀… 是最稳的几何锚点（edge+1 是模型行，edge+2 是空 ┃ 分隔行）。
  const edgeLine = lines.find(line => /^\s*╹▀{8,}/.test(line));
  const edge = edgeLine ? lines.indexOf(edgeLine) : -1;
  const paneWidth = width ?? (edgeLine ? [...edgeLine.trimEnd()].length : undefined);
  if (edge >= 0 && /^\s*┃\s*$/.test(lines[edge + 2])) {
    return opencode2DraftRowsHaveText(lines.slice(edge + 3), paneWidth);
  }
  // 透明主题（内置 lucent-orng 等 promptBg.a===0）按上游 prompt 组件把 ╹/▀ 渲染成
  // 空格，底边整行消失。此时不能按模型名锚定——agent 行是动态的（Build/Plan/Shell/
  // Review/自定义 agent）。改用纯几何：反向找到最靠底的「空 ┃ 分隔行」，且它紧邻的
  // 下一行（屏幕下方）是一条非空 ┃ 的 agent/模型行；分隔行往上即内容行。
  const separator = lines.findIndex((line, i) => i > 0
    && /^\s*┃\s*$/.test(line)
    && /^\s*┃\s+\S/.test(lines[i - 1] ?? ''));
  if (separator >= 0) {
    return opencode2DraftRowsHaveText(lines.slice(separator + 1), paneWidth);
  }
  return false;
}

/** 托管终端默认关闭升级弹窗，保留用户显式设置和其他 CLI 配置。 */
export function openCode2CliConfigContent(content: string | undefined): string {
  if (!content) return '{"highlights":false}';
  let config: unknown;
  try {
    config = JSON.parse(content);
  } catch {
    // 非标准 JSON 交给 OpenCode 自己解析。
    return content;
  }
  if (!config || typeof config !== 'object' || Array.isArray(config) || 'highlights' in config) return content;
  return JSON.stringify({ ...config, highlights: false });
}

// The published next builds from 14598 through 16396 predate the root --auto
// option (upstream 771174b5c3). The daemon retains "2 v" from "opencode2 v…"
// when stripping the executable name. Other channels have independent versions.
function lacksRootAutoFlag(cliVersion: string | undefined): boolean {
  const nightly = /^(?:2 v)?0\.0\.0-next-(\d{5})$/.exec(cliVersion ?? '');
  if (!nightly) return false;
  const build = Number(nightly[1]);
  return build >= 14598 && build <= 16396;
}

/** worker 预检与适配器共用的原生恢复目标解析；合法持久化 ID 优先，其余按 Botmux 标记反查。 */
export function resolveOpenCode2ResumeSessionId(
  botmuxSessionId: string,
  persistedCliSessionId: string | undefined,
): string | undefined {
  if (isOpenCodeSessionId(persistedCliSessionId)) return persistedCliSessionId;
  return latestOpenCodeSessionForBotmuxSession(botmuxSessionId, 'v2');
}

export function createOpenCode2Adapter(pathOverride?: string): CliAdapter {
  const rawBin = pathOverride ?? 'opencode2';
  let cachedBin: string | undefined;
  return {
    id: 'opencode2',
    // 与 opencode 共用同一数据根：opencode2 的全局 SQLite 库（opencode.db, WAL）
    // 就在这个目录。沙盒 deny-by-default 下必须整目录真实 bind，否则 DB 不存在、
    // SQLite fcntl 锁拿不到（与 codex/opencode 同款失败模式）。
    authPaths: ['~/.local/share/opencode'],
    // ask-hook 插件文件在全局插件发现目录；沙盒里按只读 bind 暴露，让服务端能加载
    // （botmux 在 spawn 前已把文件写到真实宿主路径）。
    sandboxReadonlyPaths: () => ['~/.config/opencode/plugins'],
    get resolvedBin(): string { return (cachedBin ??= resolveCommand(rawBin)); },

    buildArgs({ sessionId, resume, resumeSessionId, disableCliBypass, cliVersion }) {
      const args: string[] = [];
      // 权限确认放行：V2 的 base policy 里 `read *.env` 默认是 ask，托管态下
      // 没人看得见 TUI 弹窗，turn 会静默卡死。`--auto` 只放行「本来要 ask」的
      // 动作，配置里显式 deny 仍然生效；与 copilot `--allow-all-tools`、
      // claude `--dangerously-skip-permissions` 同一约定，`disableCliBypass`
      // 显式打开时不注入。
      if (!disableCliBypass && !lacksRootAutoFlag(cliVersion)) {
        args.push('--auto');
      }
      // 注意：没有 --model —— V2 TUI 顶层不接受该标志（传了直接打帮助退出）。
      const openCodeSessionId = resume
        ? resolveOpenCode2ResumeSessionId(sessionId, resumeSessionId)
        : undefined;
      if (openCodeSessionId) {
        args.push('--session', openCodeSessionId);
      }
      // 不注入 --prompt：next-17135 实测 --prompt 只填 composer 不自动提交（不建
      // 会话不写消息）。首条消息由 worker 走输入队列经 writeInput paste+Enter
      // 投递（passesInitialPromptViaArgs 不置位），fresh 与 resume 路径一致。
      return args;
    },

    // 首条消息走输入队列（ready 后 flush + DB 验证），不依赖 CLI 的 args 自动提交。
    passesInitialPromptViaArgs: false,

    buildResumeCommand({ sessionId, cliSessionId }) {
      const sid = resolveOpenCode2ResumeSessionId(sessionId, cliSessionId);
      if (!sid) return null;
      return `opencode2 -s ${sid}`;
    },

    resumeFindsOwnSession: true,

    /** Resume 目标预检：id 不在 session_v2 表 → false
     *  （worker 落回全新会话并提示），避免 `Session not found` exit 1 被放大成
     *  daemon 自动重启 crash-loop。DB 读不了 → undefined，交给 worker 二级护栏。 */
    checkResumeTargetExists({ sessionId, cliSessionId }) {
      const sid = resolveOpenCode2ResumeSessionId(sessionId, cliSessionId);
      if (!sid) {
        return withDb(() => true) === null ? undefined : false;
      }
      const exists = sessionRowExists(sid, 'v2');
      return exists === null ? undefined : exists;
    },

    /** Import path（/adopt 第二过滤器）：复用 opencode 的全局会话查询（V2 表空间）。 */
    listResumableSessions(opts: { limit: number; exclude?: ReadonlySet<string> }): Promise<ResumableSession[]> {
      return Promise.resolve(listOpenCodeResumableSessions(opts, 'v2'));
    },

    async writeInput(pty: PtyHandle, content: string) {
      const isSlashCommand = content.startsWith('/');
      const needsPaste = !isSlashCommand && (content.length > OPENCODE_PASTE_THRESHOLD || content.includes('\n'));
      const baseline = isSlashCommand ? null : snapPartBaseline('v2');

      try {
        if (pty.sendText && pty.sendSpecialKeys) {
          if (needsPaste && pty.pasteText) {
            pty.pasteText(content);
          } else {
            pty.sendText(content);
          }
          await delay(200);
          pty.sendSpecialKeys('Enter');
        } else {
          // Raw PTY has no tmux paste-buffer to add these markers. Without
          // them, long or multiline prompts may be split into key events.
          pty.write(needsPaste ? wrapBracketedPaste(content) : content);
          await delay(1000);
          pty.write('\r');
        }
      } catch {
        return { submitted: false };
      }

      if (baseline === null) return undefined;

      const result = await detectOpenCodeSubmit(pty, baseline, content, delay, 'v2');
      if (result.submitted) {
        return result.cliSessionId
          ? { submitted: true, cliSessionId: result.cliSessionId }
          : { submitted: true };
      }
      return { submitted: false, recheck: result.recheck };
    },

    completionPattern: undefined,
    readyPattern: /ctrl\+p\s+commands/i,
    deferFirstPromptTimeoutUntilReady: true,
    // 软超时后仍等待 Composer 页脚，就绪后还需满足首次输入的静默窗口。
    firstPromptQuiescenceMs: 4_000,
    busyPattern: undefined,
    isSessionBusy({ sessionId, cliSessionId, isCliProcessAlive }) {
      const sid = isOpenCodeSessionId(cliSessionId)
        ? cliSessionId
        : latestOpenCodeSessionForBotmuxSession(sessionId, 'v2');
      if (!sid) return false;
      return isOpenCodeSessionBusy(sid, 'v2', undefined, undefined, isCliProcessAlive);
    },
    systemHints: BOTMUX_SHELL_HINTS,
    altScreen: true,                // V2 TUI 仍渲染在 alternate screen buffer（实测 \x1b[?1049h）
    readOnlyRemoteScroll: true,
    skillsDir: '~/.config/opencode/skills',
    // botmux ask-hook：V2 插件（新插件 API），写入 V2 全局插件发现目录。
    // ⚠️ beta 已知上游问题（next-17082）：HOME 是符号链接（如 /home→/data00/home）的
    // 主机上，V2 服务端无法 import 全局插件目录里"新写入"的插件文件（loader 的
    // freshSpecifier 把 realpath+?mtime 拼成普通路径 specifier 后 Bun 解析失败；
    // 项目级 .opencode/plugins/ 不受影响）。表现为日志 "Cannot find module ...?mtime=..."，
    // 该主机上 ask 走原生 picker 兜底（web 终端仍可作答），其余能力不受影响。
    hookInstall: {
      configPath: '~/.config/opencode/plugins/botmux-ask.js',
      format: 'opencode2-plugin',
    },
    asksViaHook: true,
    // V2 TUI 顶层无 --model，模型由 opencode 配置/UI 决定 —— modelChoices 留空，
    // setup 为此 CLI 跳过模型询问（与「模型走配置文件管理」的 CLI 同一语义）。
  };
}
