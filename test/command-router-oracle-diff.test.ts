/**
 * 命令路由器 ↔ legacy oracle 的**穷举差分**（设计 docs/design/2026-09-11-command-router.md R10 / §10）。
 *
 * 对小字母表上长度 ≤ 3 的全部 token 串（空格 / 换行两种分隔符全交叉）× 两条入口 × 全部
 * 会话相位 × 三种透传配置 × 发送方是否 bot，断言 `classifySlash` 的决策与 oracle 逐字相等。
 * oracle 不 import src（冻结的老行为），所以这不是恒等式：src 侧任何改动都会在这里变红，
 * 由人来判断是回归还是 §9 里登记过的有意变化——后者写进下面的 INTENTIONAL 名单才放行。
 *
 * 名单里每一条都对应 §9 有意变化表的一行（PR-2：thread 入口 /card /cot 的前置特判对齐）。
 *
 * Run: bun run vitest run test/command-router-oracle-diff.test.ts
 */
import { describe, it, expect } from 'vitest';
import { classifySlash, parseSlashCommandInvocation, type SlashRouteDecision, type SlashRouteInput } from '../src/core/command-router.js';
import { SESSION_PHASES, type SessionPhase } from '../src/core/session-phase.js';
import {
  legacySlashRoute,
  ORACLE_PASSTHROUGH_COMMANDS,
  type OracleDecision,
  type OracleInput,
  type OraclePhase,
} from './legacy-oracle/slash-route-oracle.js';

/** 设计 §10 的字母表：命令 / 子命令 / 透传 / 冷启动 / 未注册 / 多行豁免 / 占位符 / 中文 / latin / 引号 / 大小写。 */
const ALPHABET = [
  '/cd', '/repo', 'wt', '/rename', '/sessions', '/card', '/cot', '/term', '/vc-auth',
  '/context-sharing', '/effort', '/queue', '/resume', '/dash', '/tag', '/connections',
  '/compact', '/btw', '/model', '/goal', '/foo', '/schedule', '/role', '/fork', '/watch-comment', 'list',
  '<pane>', '中文', 'latin', '"x y"', '/T',
];
const SEPARATORS = [' ', '\n'];

function* texts(): Generator<string> {
  for (const a of ALPHABET) {
    yield a;
    yield ` ${a} `;
    for (const s1 of SEPARATORS) {
      for (const b of ALPHABET) {
        yield `${a}${s1}${b}`;
        for (const s2 of SEPARATORS) {
          for (const c of ALPHABET) yield `${a}${s1}${b}${s2}${c}`;
        }
      }
    }
  }
}

const BUILTIN = new Set(ORACLE_PASSTHROUGH_COMMANDS);
const PASSTHROUGH_CONFIGS: Array<{ name: string; cliId?: string; passthrough: ReadonlySet<string>; coldStart: ReadonlySet<string> }> = [
  { name: 'claude-code 默认', passthrough: new Set([...BUILTIN, '/goal']), coldStart: new Set(['/goal']) },
  { name: '含自定义透传 /foo', passthrough: new Set([...BUILTIN, '/goal', '/foo']), coldStart: new Set(['/goal']) },
  { name: 'antigravity 默认', cliId: 'antigravity', passthrough: BUILTIN, coldStart: new Set() },
  { name: '无 raw 面（codex-app）', cliId: 'codex-app', passthrough: new Set(), coldStart: new Set() },
  // PR #4273 起 /effort 对 atomcode 登记为 daemon 命令；此前 atomcode 不在 /effort 的
  // cliId 门控内，按透传集/未知转发处理（差异由下方 INTENTIONAL 规则登记）。
  { name: 'atomcode', cliId: 'atomcode', passthrough: BUILTIN, coldStart: new Set() },
  // AtomCode 窄放行 /compact（与 qodercli #4796 齐平）：把窄放行集喂给冻结 oracle
  // 与新路由器做穷举差分，覆盖 /compact 及其参数/多行形状；atomcode /effort 的既有
  // 有意差异仍由下方 INTENTIONAL 的 #4273 规则按 cliId 吸收。
  { name: 'codex-app 窄放行 /compact', cliId: 'codex-app', passthrough: new Set(['/compact']), coldStart: new Set() },
  { name: 'atomcode 窄放行 /compact', cliId: 'atomcode', passthrough: new Set(['/compact']), coldStart: new Set() },
  // PR #4358 起 /effort 对 qodercli 登记为 existingOnly daemon 命令；该轴先暴露
  // 冻结 oracle 的 forward/unknown 行为，再由下方 INTENTIONAL 精确登记新决策。
  { name: 'qodercli 无 raw 面', cliId: 'qodercli', passthrough: new Set(), coldStart: new Set() },
  // PR #4796 起 qodercli 的生效透传集从空集改为窄放行 /compact
  // （resolvePassthroughCommands 的 NARROW_FRAMED_PASSTHROUGH_COMMANDS）。
  // classifySlash 本身未改：该轴把新配置集同时喂给冻结 oracle 与新路由器做穷举
  // 差分，覆盖 /compact 及其参数/多行形状在窄放行配置下的判定；qoder /effort 的
  // 既有有意差异仍由下方 INTENTIONAL 的 #4358 规则按 cliId 吸收。
  { name: 'qodercli 窄放行 /compact（#4796）', cliId: 'qodercli', passthrough: new Set(['/compact']), coldStart: new Set() },
  // OnlyLoops 会话内 /effort 登记为 existingOnly daemon 命令（ACP 热切 low|medium|high）。
  { name: 'onlyloops 无 raw 面', cliId: 'onlyloops', passthrough: new Set(), coldStart: new Set() },
];
const SENDERS: Array<{ name: string; senderIsBot: boolean; acceptSlashFromBots: boolean }> = [
  { name: '真人', senderIsBot: false, acceptSlashFromBots: true },
  { name: 'bot 且本 bot 不接受 bot 斜杠', senderIsBot: true, acceptSlashFromBots: false },
];

/** session-phase.ts → oracle 相位的投影（oracle 文件头有同一张表）。 */
function toOraclePhase(phase: SessionPhase): OraclePhase | null {
  switch (phase) {
    case 'none': return 'none';
    case 'pendingRepo':
    case 'worktreeCreating':
    case 'queued': return 'pendingRepo';
    case 'dormant': return 'dormant';
    case 'spawning':
    case 'ready':
    case 'running': return phase;
    case 'closed': return null; // closed 不在 activeSessions 里，路由器永远拿不到它
  }
}

/**
 * 决策形状的两处**有意**差异（不是行为差异），比较前归一：
 *   - oracle 的 passthrough.delivery 四值里 existing / reject_needs_session / reject_needs_active_cli
 *     只是转写口径（执行段按 ds.worker 实时判，两条入口文案不同），路由器收成 to_session；
 *   - 路由器给 unknown_slash 的 forward 带上 cmd（入口的 grant 限制闸要查它），oracle 没有。
 */
function normalizeLegacy(d: OracleDecision): unknown {
  if (d.kind === 'passthrough' && d.delivery !== 'cold_start') return { ...d, delivery: 'to_session' };
  return d;
}
function normalizeNext(d: SlashRouteDecision): unknown {
  if (d.kind === 'forward' && d.reason === 'unknown_slash') return { kind: 'forward', reason: 'unknown_slash' };
  return d;
}

/** §9 有意变化名单：返回 true 表示这组 (输入, 老决策, 新决策) 是登记过的变化。 */
const INTENTIONAL: Array<(input: SlashRouteInput, legacy: any, next: any) => boolean> = [
  // #3469: explicitly opted-in remote-runner commands use authenticated structured turns.
  (input, legacy, next) => next.kind === 'delegated_turn'
    && legacy.kind === 'daemon'
    && ['/adopt', '/detach', '/disconnect'].includes(next.cmd)
    && input.delegatedCommands?.has(next.cmd === '/disconnect' ? '/detach' : next.cmd) === true,

  (input, legacy, next) => /^\s*\/modelpin(?:\s|$)/i.test(input.text)
    && legacy.kind === 'forward' && next.kind === 'daemon' && next.cmd === '/modelpin'
    && next.sessionPolicy === 'existing_only',
  // /tag is an existing-session command; never precreate a scratch session.
  (input, legacy, next) => /^\s*\/tag(?:\s|$)/i.test(input.text)
    && legacy.kind === 'forward' && (legacy.reason === 'unknown_slash' || legacy.reason === 'discussion')
    && next.kind === 'daemon' && next.cmd === '/tag'
    && next.sessionPolicy === 'existing_only',
  // /models opens the existing session's model picker; it is no longer model text.
  (input, legacy, next) => legacy.kind === 'forward'
    && legacy.reason === 'unknown_slash'
    && next.kind === 'daemon' && next.cmd === '/models'
    && next.sessionPolicy === 'sessionless',
  // Sensitive native login callbacks stay on the admin control path even
  // when malformed URL syntax would normally be classified as discussion.
  (input, legacy, next) => /^\s*\/dashboard\s+trae-login\s+complete\b/i.test(input.text)
    && legacy.kind === 'forward' && legacy.reason === 'discussion'
    && next.kind === 'daemon' && next.cmd === '/dashboard' && next.sessionPolicy === 'sessionless',
  // Valid Codex effort headers may include a literal task body on later lines.
  (input, legacy, next) => ['codex', 'codex-app'].includes(input.cliId ?? '')
    && /^\s*\/effort\s+(?:low|medium|high|xhigh|max|ultra)(?:\s|$)/i.test(input.text)
    && legacy.kind === 'forward' && legacy.reason === 'discussion'
    && next.kind === 'daemon' && next.cmd === '/effort' && next.sessionPolicy === 'existing_only',
  // Native Codex /effort now drives the model menu; other CLIs still pass through.
  (input, legacy, next) => input.cliId === 'codex'
    && (legacy.kind === 'passthrough' || (legacy.kind === 'forward' && legacy.reason === 'unknown_slash'))
    && next.kind === 'daemon' && next.cmd === '/effort' && next.sessionPolicy === 'existing_only',
  // /queue is an explicit existing-session daemon command, not model text.
  (input, legacy, next) => legacy.kind === 'forward'
    && (legacy.reason === 'unknown_slash' || legacy.reason === 'discussion')
    && next.kind === 'daemon' && next.cmd === '/queue'
    && next.sessionPolicy === 'existing_only',
  // /rewind is a new existing-session daemon command; the frozen oracle treats it as unknown.
  (input, legacy, next) => legacy.kind === 'forward'
    && (legacy.reason === 'unknown_slash' || legacy.reason === 'discussion')
    && next.kind === 'daemon' && next.cmd === '/rewind'
    && next.sessionPolicy === 'existing_only',
  // /idlecompact is a new existing-session daemon command (per-session idle
  // auto-compact toggle); the frozen oracle treats it as unknown.
  (input, legacy, next) => legacy.kind === 'forward'
    && (legacy.reason === 'unknown_slash' || legacy.reason === 'discussion')
    && next.kind === 'daemon' && next.cmd === '/idlecompact'
    && next.sessionPolicy === 'existing_only',
  // Codex App 的 /effort 由原生控制接口处理；其它 CLI 保留冻结的透传行为。
  (input, legacy, next) =>
    input.cliId === 'codex-app'
    && legacy.kind === 'forward' && legacy.reason === 'unknown_slash'
    && next.kind === 'daemon' && next.cmd === '/effort'
    && next.sessionPolicy === 'existing_only',
  // 群上下文开关是新增的 sessionless daemon 命令；冻结 oracle 继续把它视为 unknown slash。
  (input, legacy, next) =>
    input.text.trim().toLowerCase().startsWith('/context-sharing')
    && legacy.kind === 'forward' && legacy.reason === 'unknown_slash'
    && next.kind === 'daemon' && next.cmd === '/context-sharing'
    && next.sessionPolicy === 'sessionless',
  // /dash（=/dashboard link）是新增的内置 sessionless daemon 命令，群里免 @ 寻址；
  // 冻结 oracle 没有该命令，视为 unknown slash 转发。单行（含参数，如 `/dash /cd`）
  // 归此条；多段（第二行非空）两侧解析器都判 discussion，不产生差分。用 content
  // 精确等于归一化输入来约束，避免吸收其它命令的差分。
  (input, legacy, next) =>
    input.text.trim().toLowerCase().split(/\s+/)[0] === '/dash'
    && legacy.kind === 'forward' && legacy.reason === 'unknown_slash'
    && next.kind === 'daemon' && next.cmd === '/dash'
    && next.content === input.text.trim()
    && next.sessionPolicy === 'sessionless',
  // /connections 是只读查询，私聊和所有者校验由 handler 执行。
  (input, legacy, next) =>
    /^\s*\/connections(?:\s|$)/i.test(input.text)
    && legacy.kind === 'forward' && legacy.reason === 'unknown_slash'
    && next.kind === 'daemon' && next.cmd === '/connections'
    && next.content === input.text.trim()
    && next.sessionPolicy === 'sessionless',
  // /resume 只在无会话时由 botmux 认领（恢复已关闭会话）；有会话时仍按未知命令转发给 CLI。
  (input, legacy, next) =>
    input.phase === 'none'
    && input.text.trim().toLowerCase().split(/\s/)[0] === '/resume'
    && legacy.kind === 'forward' && legacy.reason === 'unknown_slash'
    && next.kind === 'daemon' && next.cmd === '/resume'
    && next.sessionPolicy === 'sessionless',
  // PR-2：thread 入口的 /card /cot 与新话题入口对齐为前置特判（原先走 daemon 分支，无会话时预建幽灵会话）。
  (input, legacy, next) =>
    input.context === 'thread'
    && legacy.kind === 'daemon' && (legacy.cmd === '/card' || legacy.cmd === '/cot')
    && next.kind === 'special' && next.cmd === legacy.cmd && next.content === legacy.content
    && next.handler === legacy.cmd.slice(1),
  // PR-3：thread + 活 worker 上"透传命令行 ⏎ …"的多行消息，今天整条被判讨论文本转发，
  // 现在按级联逐条排队（cascadeCapable 缺省为 false → cascade_unsupported，同属这一条变化）。
  (input, legacy, next) =>
    input.context === 'thread'
    && (input.phase === 'spawning' || input.phase === 'ready' || input.phase === 'running')
    && legacy.kind === 'forward' && legacy.reason === 'discussion'
    && (next.kind === 'cascade' || next.kind === 'cascade_unsupported')
    && next.items.length >= 2 && next.items[0]!.kind === 'passthrough',
  // Codex App /btw becomes a native side question in an existing session.
  (input, legacy, next) => input.cliId === 'codex-app'
    && (legacy.kind === 'forward' && ['unknown_slash', 'discussion'].includes(legacy.reason)
      || legacy.kind === 'passthrough' && legacy.cmd === '/btw')
    && next.kind === 'daemon' && next.cmd === '/btw'
    && next.content === input.text.trim() && next.sessionPolicy === 'existing_only',
  // #3741: Antigravity /btw is one literal side question, including later
  // slash-shaped lines and angle brackets; never split it into the main turn.
  (input, legacy, next) => input.cliId === 'antigravity'
    && /^\s*\/btw(?:\s|$)/i.test(input.text)
    && legacy.kind === 'forward' && legacy.reason === 'discussion'
    && next.kind === 'passthrough' && next.cmd === '/btw'
    && next.content === input.text.trim(),
  // 2026-10-14 插件斜杠指令（docs/design/2026-10-14-plugin-slash-commands.md）：当前 bot 有效插件
  // 声明的指令，从 unknown_slash 转发改为 plugin 决策；内置/透传/特判命令永不被插件覆盖。
  (input, legacy, next) =>
    next.kind === 'plugin'
    && input.pluginCommands?.has(next.cmd) === true
    && legacy.kind === 'forward' && legacy.reason === 'unknown_slash',
  // PR #4273：AtomCode 会话内 /effort 由旧的透传/未知转发改为 schema 登记的
  // existingOnly daemon 命令（ACP session/set_config_option 热切换，仅 high/max）。
  // oracle 新增 atomcode 轴；该轴上所有 /effort 形状的决策差异都属这项登记变化，
  // 新决策必须是 existing_only 的 daemon /effort，否则规则不匹配、差分照常红灯。
  (input, legacy, next) => input.cliId === 'atomcode'
    && next.kind === 'daemon' && next.cmd === '/effort'
    && next.sessionPolicy === 'existing_only',
  // PR #4358：Qoder 会话内 /effort 同样改为 existingOnly daemon 命令，经 ACP
  // 热切/延迟确认；规则只在该 CLI 且新决策精确匹配时吸收 oracle 的 unknown 差异。
  (input, legacy, next) => input.cliId === 'qodercli'
    && next.kind === 'daemon' && next.cmd === '/effort'
    && next.sessionPolicy === 'existing_only',
  // OnlyLoops handles these locally instead of forwarding them as ordinary prompts.
  (input, legacy, next) => input.cliId === 'onlyloops' && legacy.kind === 'forward'
    && next.kind === 'daemon' && ['/new', '/clear', '/model'].includes(next.cmd)
    && next.sessionPolicy === 'existing_only',
  // OnlyLoops 会话内 /effort 登记为 existingOnly daemon 命令，经 ACP session/set_config_option 热切。
  (input, legacy, next) => input.cliId === 'onlyloops'
    && next.kind === 'daemon' && next.cmd === '/effort'
    && next.sessionPolicy === 'existing_only',
  // #6259: only the caller-enabled Pi flat-DM surface claims /new. The frozen
  // oracle remains the default for every input without that explicit opt-in.
  (input, legacy, next) => input.cliId === 'pi'
    && input.context === 'thread' && input.piDmResetEnabled === true
    && (legacy.kind === 'passthrough' || legacy.kind === 'forward')
    && next.kind === 'daemon' && next.cmd === '/new'
    && next.sessionPolicy === 'existing_only',
];
describe('classifySlash ↔ legacySlashRoute 穷举差分', () => {
  it('小字母表 × 长度 ≤ 3 × 入口 × 相位 × 透传配置 × 发送方：决策逐字相等', () => {
    const contexts: Array<{ context: 'new-topic' | 'thread'; phase: SessionPhase }> = [
      { context: 'new-topic', phase: 'none' },
      ...SESSION_PHASES.filter(p => p !== 'closed').map(phase => ({ context: 'thread' as const, phase })),
    ];
    const mismatches: string[] = [];
    let evaluated = 0;
    for (const text of texts()) {
      for (const { context, phase } of contexts) {
        const oraclePhase = toOraclePhase(phase);
        if (oraclePhase === null) continue;
        for (const cfg of PASSTHROUGH_CONFIGS) {
          for (const sender of SENDERS) {
            const input: SlashRouteInput = {
              text, context, phase, cliId: cfg.cliId,
              passthrough: cfg.passthrough, coldStartPassthrough: cfg.coldStart,
              senderIsBot: sender.senderIsBot, acceptSlashFromBots: sender.acceptSlashFromBots,
            };
            const oracleInput: OracleInput = { ...input, phase: oraclePhase };
            const legacy = normalizeLegacy(legacySlashRoute(oracleInput));
            const next = normalizeNext(classifySlash(input));
            evaluated += 1;
            if (JSON.stringify(legacy) !== JSON.stringify(next)) {
              if (INTENTIONAL.some(rule => rule(input, legacy, next))) continue;
              if (mismatches.length < 25) {
                mismatches.push(`${JSON.stringify(text)} @${context}/${phase}/${cfg.name}/${sender.name}\n  legacy=${JSON.stringify(legacy)}\n  next  =${JSON.stringify(next)}`);
              } else {
                mismatches.push('…');
                break;
              }
            }
          }
        }
      }
    }
    expect(mismatches, mismatches.join('\n')).toEqual([]);
    // 规模写死在断言里：别人缩字母表时会看见。
    expect(evaluated).toBeGreaterThan(2_000_000);
  }, 120_000);

  it('插件指令：只接管认不出的 /xxx，盖不住内置、透传与 bot 自定义透传', () => {
    // /cd（内置）、/compact（固定透传）即使被插件声明也必须保持原判定；/foo 在「含自定义透传 /foo」
    // 配置下按 bot 显式配置走透传，其余配置下归插件。scanner 在安装期已拒绝前两类声明，这里守运行时。
    const pluginCommands = new Map<string, string | null>([
      ['/foo', 'demo'], ['/cd', 'evil'], ['/compact', 'evil'], ['/effort', 'evil'],
    ]);
    const contexts: Array<{ context: 'new-topic' | 'thread'; phase: SessionPhase }> = [
      { context: 'new-topic', phase: 'none' },
      ...SESSION_PHASES.filter(p => p !== 'closed').map(phase => ({ context: 'thread' as const, phase })),
    ];
    const mismatches: string[] = [];
    let pluginDecisions = 0;
    for (const text of texts()) {
      for (const { context, phase } of contexts) {
        const oraclePhase = toOraclePhase(phase);
        if (oraclePhase === null) continue;
        for (const cfg of PASSTHROUGH_CONFIGS) {
          const input: SlashRouteInput = {
            text, context, phase, cliId: cfg.cliId,
            passthrough: cfg.passthrough, coldStartPassthrough: cfg.coldStart,
            senderIsBot: false, acceptSlashFromBots: true, pluginCommands,
          };
          const legacy = normalizeLegacy(legacySlashRoute({ ...input, phase: oraclePhase }));
          const next = normalizeNext(classifySlash(input)) as SlashRouteDecision;
          if (next.kind === 'plugin') {
            pluginDecisions += 1;
            if (next.cmd !== '/foo' || next.pluginId !== 'demo' || cfg.passthrough.has('/foo')) {
              mismatches.push(`plugin shadowed ${JSON.stringify(text)} @${context}/${phase}/${cfg.name}`);
            }
          }
          if (JSON.stringify(legacy) === JSON.stringify(next)) continue;
          if (INTENTIONAL.some(rule => rule(input, legacy, next))) continue;
          if (mismatches.length < 25) {
            mismatches.push(`${JSON.stringify(text)} @${context}/${phase}/${cfg.name}\n  legacy=${JSON.stringify(legacy)}\n  next  =${JSON.stringify(next)}`);
          }
        }
      }
      if (mismatches.length >= 25) break;
    }
    expect(mismatches, mismatches.join('\n')).toEqual([]);
    expect(pluginDecisions).toBeGreaterThan(1_000);
  }, 120_000);

  it('设计 §4/§13 的长形状作为定向用例（穷举够不到的 6–8 token）', () => {
    const cases: Array<{ text: string; context: 'new-topic' | 'thread'; phase: SessionPhase }> = [
      { text: '/repo wt botmux ci/temp_split /model sonnet 简单确认下当前依赖的 bun 的版本号', context: 'thread', phase: 'running' },
      { text: '/schedule 每天 9:00\n跑一遍回归\n然后发我', context: 'thread', phase: 'running' },
      { text: '/model opus\n/clear\n接下来看一下 PR #1361 的评审意见', context: 'thread', phase: 'running' },
      { text: '/watch-comment https://x.feishu.cn/docx/abc --mentions-only --dir ~/Code/botmux', context: 'new-topic', phase: 'none' },
      { text: '/watch-comment list', context: 'new-topic', phase: 'none' },
      { text: '/cd /Users/foo bar baz qux', context: 'thread', phase: 'dormant' },
      { text: '/adopt <pane> 这是讨论', context: 'thread', phase: 'running' },
    ];
    for (const c of cases) {
      const cfg = PASSTHROUGH_CONFIGS[0]!;
      const input: SlashRouteInput = { ...c, passthrough: cfg.passthrough, coldStartPassthrough: cfg.coldStart, senderIsBot: false, acceptSlashFromBots: true };
      const legacy = normalizeLegacy(legacySlashRoute({ ...input, phase: toOraclePhase(c.phase)! }));
      const next = normalizeNext(classifySlash(input));
      if (INTENTIONAL.some(rule => rule(input, legacy, next))) continue; // 登记过的有意变化（PR-3 级联）
      expect(next, c.text).toEqual(legacy);
    }
  });
});


describe('remote-runner delegation oracle delta (#3469)', () => {
  it('changes only the registered opted-in commands across entries, phases and senders', () => {
    for (const context of ['new-topic', 'thread'] as const) {
      for (const phase of SESSION_PHASES) {
        const oraclePhase = toOraclePhase(phase);
        if (!oraclePhase || (context === 'new-topic' && phase !== 'none')) continue;
        for (const sender of SENDERS) {
          for (const delegatedCommands of [undefined, new Set<string>(), new Set(['/adopt']), new Set(['/adopt', '/detach'])]) {
            for (const text of ['/adopt', '/ADOPT  alpha', '/detach', '/disconnect', '/close', '/stop', '/restart', '/compact', '/model', '/fork', '/adopt <target>', '/adopt\n/detach']) {
              const input: SlashRouteInput = { text, context, phase, cliId: 'remote-runner',
                passthrough: BUILTIN, coldStartPassthrough: new Set(), ...sender, delegatedCommands };
              const legacy = normalizeLegacy(legacySlashRoute({ ...input, phase: oraclePhase }));
              const next = normalizeNext(classifySlash(input));
              if (INTENTIONAL.some(rule => rule(input, legacy, next))) continue;
              expect(next, JSON.stringify({ context, phase, text, sender, delegatedCommands: delegatedCommands && [...delegatedCommands] })).toEqual(legacy);
            }
          }
        }
      }
    }
  });
});

describe('qodercli /effort extra-level multiline payload header gating', () => {
  it('accepts multiline /effort (auto|none|ultracode) strictly for qodercli and rejects them on other CLIs', () => {
    for (const level of ['auto', 'none', 'ultracode'] as const) {
      const multiline = `/effort ${level}\n检查构建状态\n/literal-line`;
      const qoderDecision = classifySlash({
        text: multiline,
        context: 'thread',
        phase: 'running',
        cliId: 'qodercli',
        passthrough: new Set(),
        coldStartPassthrough: new Set(),
        senderIsBot: false,
        acceptSlashFromBots: true,
      });
      expect(parseSlashCommandInvocation(multiline, 'qodercli')).toEqual({
        cmd: '/effort',
        content: multiline,
      });
      expect(qoderDecision).toEqual({
        kind: 'daemon',
        cmd: '/effort',
        content: multiline,
        sessionPolicy: 'existing_only',
      });

      for (const otherCli of [undefined, 'codex', 'codex-app', 'atomcode', 'claude-code', 'antigravity'] as const) {
        expect(parseSlashCommandInvocation(multiline, otherCli), `${String(otherCli)} /effort ${level}`).toBeNull();
      }

      for (const cfg of PASSTHROUGH_CONFIGS.filter(c => c.cliId !== 'qodercli')) {
        const otherDecision = classifySlash({
          text: multiline,
          context: 'thread',
          phase: 'dormant',
          cliId: cfg.cliId,
          passthrough: cfg.passthrough,
          coldStartPassthrough: cfg.coldStart,
          senderIsBot: false,
          acceptSlashFromBots: true,
        });
        expect(otherDecision, `${cfg.name} /effort ${level}`).toEqual({ kind: 'forward', reason: 'discussion' });
      }
    }

    // Codex's `ultra` is not a Qoder effort level, so multiline `/effort ultra` is rejected for qodercli
    // while still accepted for codex / codex-app.
    expect(classifySlash({
      text: '/effort ultra\ncheck',
      context: 'thread',
      phase: 'running',
      cliId: 'qodercli',
      passthrough: new Set(),
      coldStartPassthrough: new Set(),
      senderIsBot: false,
      acceptSlashFromBots: true,
    })).toEqual({ kind: 'forward', reason: 'discussion' });

    expect(classifySlash({
      text: '/effort ultra\ncheck',
      context: 'thread',
      phase: 'running',
      cliId: 'codex-app',
      passthrough: new Set(),
      coldStartPassthrough: new Set(),
      senderIsBot: false,
      acceptSlashFromBots: true,
    })).toEqual({
      kind: 'daemon',
      cmd: '/effort',
      content: '/effort ultra\ncheck',
      sessionPolicy: 'existing_only',
    });
  });
});


describe('Pi DM controlled reset routing (#6259)', () => {
  const texts = ['/new', '/NEW', '/new extra', '/new\n/compact'];
  const eligible = (text: string): SlashRouteInput => ({
    text, context: 'thread', phase: 'running', cliId: 'pi', piDmResetEnabled: true,
    passthrough: BUILTIN, coldStartPassthrough: new Set(), senderIsBot: false, acceptSlashFromBots: true,
  });

  it.each(texts)('claims %s only on the explicitly enabled existing-session surface', text => {
    const input = eligible(text);
    const legacy = normalizeLegacy(legacySlashRoute({ ...input, phase: 'running' }));
    const next = normalizeNext(classifySlash(input));
    expect(next).toEqual({ kind: 'daemon', cmd: '/new', content: text.trim(), sessionPolicy: 'existing_only' });
    expect(INTENTIONAL.some(rule => rule(input, legacy, next))).toBe(true);
  });

  it.each(texts)('keeps the frozen oracle for %s when the opt-in or existing-session surface is absent', text => {
    const inputs: SlashRouteInput[] = [
      { ...eligible(text), piDmResetEnabled: undefined },
      { ...eligible(text), piDmResetEnabled: false },
      { ...eligible(text), context: 'new-topic', phase: 'none' },
      { ...eligible(text), phase: 'none' },
    ];
    for (const input of inputs) {
      const legacy = normalizeLegacy(legacySlashRoute({ ...input, phase: toOraclePhase(input.phase)! }));
      const next = normalizeNext(classifySlash(input));
      if (INTENTIONAL.some(rule => rule(input, legacy, next))) continue;
      expect(next).toEqual(legacy);
    }
  });
});


describe('OnlyLoops local session commands', () => {
  it.each(['/new', '/clear', '/model', '/model group/model-b'])('claims %s only for OnlyLoops', text => {
    for (const context of ['new-topic', 'thread'] as const) {
      const input: SlashRouteInput = { text, context, phase: 'ready', cliId: 'onlyloops',
        senderIsBot: false, acceptSlashFromBots: false, passthrough: new Set(['/compact']), coldStartPassthrough: new Set() };
      expect(classifySlash(input)).toMatchObject({ kind: 'daemon', sessionPolicy: 'existing_only' });
      expect(classifySlash({ ...input, cliId: 'codex', passthrough: BUILTIN })).toMatchObject({ kind: 'passthrough' });
      expect(classifySlash({ ...input, cliId: 'codex-app' })).toMatchObject({ kind: 'forward' });
    }
  });
});
