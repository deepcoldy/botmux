/**
 * Built-in skill injection mode — how botmux's own bridge skills
 * (botmux-send / botmux-schedule / …) reach a CLI that only supports a GLOBAL
 * skills directory (codex/opencode/coco/traex/mtr/
 * kiro-cli/genius/grok — everything with an adapter `skillsDir`, i.e. no per-session
 * injection like Claude Code, Cursor, Pi, or Oh My Pi).
 *
 * Three modes, resolved from per-bot `skillInjection` (bots.json) → machine-wide
 * `skills.builtinInjection` (config.json) → the `prompt` default:
 *
 *   - `global`: install the skill files into the CLI's shared global dir. Full
 *     native discovery, but the user's own standalone `codex`/`opencode` also sees
 *     them and can mis-fire. Right for hosts whose users never run the CLI by hand.
 *   - `prompt` (DEFAULT): don't touch the global dir; inject a compact skill
 *     catalog into the session prompt and let the model pull full instructions on
 *     demand via `botmux skill show <name>`. Session-scoped → no leak.
 *   - `off`: neither files nor catalog — routing hints + `botmux --help` only.
 *
 * The install side (worker-pool `ensureCliSkills`) resolves per skills-DIR
 * (dirs are shared across CLIs — coco/traex → ~/.trae/skills — so the decision
 * is "does ANY bot on this dir want global") and the prompt side resolves per
 * bot (the catalog is genuinely per-session). Both funnel through here so the
 * two channels never disagree.
 */
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { readGlobalConfig } from '../global-config.js';
import { loadBotConfigs } from '../bot-registry.js';
import { createCliAdapterSync } from '../adapters/cli/registry.js';
import { botInjectedEnv, buildSessionChildEnv } from '../core/env-policy.js';
import { resolveSessionEnv } from '../core/session-env-resolve.js';
import type { CliId } from '../adapters/cli/types.js';
import { t, type Locale } from '../i18n/index.js';
import { escapeXmlText } from '../utils/xml.js';
import { isMultiTopicOrchestrationEnabled, isWorkflowFeatureEnabled } from '../global-config.js';
import { workflowSessionKind, workflowSessionPolicy, type WorkflowSessionKind } from '../workflows/session-kind.js';
import {
  BUILTIN_SKILLS,
  MULTI_BOT_DISPATCH_SKILL_NAMES,
  WORKFLOW_FEATURE_SKILLS,
  ASK_SKILL, ASK_SKILL_NAME,
  WHITEBOARD_SKILL, WHITEBOARD_SKILL_NAME,
  DOC_COMMENT_SKILL, DOC_COMMENT_SKILL_NAME,
  CHAT_MANAGER_SKILL, CHAT_MANAGER_SKILL_NAME,
} from './definitions.js';
import {
  effectiveBuiltinSkills,
  effectiveBuiltinSkillContent,
  isBuiltinSkillBodyOverridden,
} from './effective-builtins.js';
import { renderBotmuxSendSkill } from './reply-style-guide.js';
import { isNativeGatewayCoreProcess } from '../core/runtime-mode.js';
import { atomcodeCliDataRedirectedForLaunch } from '../services/atomcode-launch-home.js';
import { qoderCliDataRedirectedForLaunch } from '../services/qoder-launch-home.js';

/**
 * Whether this process offers botmux's built-in skills at all — through any
 * channel: plugin dir, global skills dir, prompt catalog or help pointer.
 *
 * A native IM gateway's dedicated core (and its workers) does not. Every
 * built-in skill drives the Feishu/Lark transport that core has no access to
 * (send, history, schedule, handoff, ask cards, …), and the dirs those skills
 * are materialised into (`~/.botmux/<cli>-plugin`, `~/.codex/skills`, …) are
 * keyed by HOME and shared with the Feishu fleet on the same host: that core
 * re-materialising or pruning them from its own (empty) customization store
 * and bot list would overwrite what the fleet decided. So it neither advertises
 * the skills nor writes or prunes those dirs. Every other process is unchanged.
 */
export function builtinSkillsOffered(): boolean {
  return !isNativeGatewayCoreProcess();
}

/**
 * What a native gateway's core tells a CLI about `botmux ask` in place of the
 * built-in skills it no longer offers. Asks do work there: the gateway posts
 * the card into the current chat and it stays answerable only within the turn
 * that asked (core/native-gateway-ask-dispatch.ts). Rendered where the skill
 * catalog / help pointer / ask skill file used to reach the CLI — the opening
 * turn, or the system prompt for system-prompt CLIs — and only for CLIs that do
 * not take questions through their own hook. Channel-neutral on purpose.
 */
export function nativeGatewayAskHintBlock(locale?: Locale): string {
  return `<botmux_ask>\n${escapeXmlText(t('ai.native_gateway.ask_hint', undefined, locale))}\n</botmux_ask>`;
}

/** Built-ins the model is told about up front (prompt catalog / `botmux skill
 *  list`). The independent multi-topic switch filters `botmux-orchestrate`;
 *  a workflow node session of either kind also loses the multi-bot dispatch
 *  skills (it does its node itself instead of handing it on).
 *
 *  The v3 Workflow family is deliberately NEVER here, even with the workflow
 *  switch ON: a session only needs it once a workflow is actually decided (the
 *  user sent `/workflow`, or agreed to the routing hint's offer), and then it
 *  reads the body on demand via `botmux skill show botmux-workflow`. Keeping
 *  ~770 characters of workflow trigger text out of every session prompt is the
 *  point; see docs/design/2026-11-03-workflow-bot-handoff.md §4. */
function catalogBuiltinSkills(multiTopicEnabled: boolean, kind: WorkflowSessionKind): typeof BUILTIN_SKILLS {
  const builtins = multiTopicEnabled
    ? [...BUILTIN_SKILLS]
    : BUILTIN_SKILLS.filter(skill => skill.name !== 'botmux-orchestrate');
  return workflowSessionPolicy(kind).multiBotDispatchSkills
    ? builtins
    : builtins.filter((skill) => !MULTI_BOT_DISPATCH_SKILL_NAMES.includes(skill.name));
}

const GOAL_ASK_SKILL_NAME = 'botmux-goal-ask';

/** Everything `botmux skill show` may resolve: the catalog plus, while the
 *  machine-wide workflow switch is ON, the on-demand v3 Workflow skills for
 *  this kind of session (workflows/session-kind.ts). A disabled host can't
 *  pull a workflow skill at all.
 *
 *  - Ordinary session (may become a workflow's main bot): the orchestration
 *    skills (`botmux-workflow`, the v2 `botmux-workflow-create` helper), never
 *    the goal-worker ask protocol.
 *  - Legacy node worker (goal worker / Architect): only `botmux-goal-ask`,
 *    the one workflow skill that runtime needs.
 *  - Bot node session: none (it asks in the group). */
function showableBuiltinSkills(
  workflowEnabled: boolean,
  multiTopicEnabled: boolean,
  kind: WorkflowSessionKind,
): typeof BUILTIN_SKILLS {
  const catalog = catalogBuiltinSkills(multiTopicEnabled, kind);
  if (!workflowEnabled) return catalog;
  const wanted = workflowSessionPolicy(kind).workflowSkills;
  const forSession = WORKFLOW_FEATURE_SKILLS.filter((skill) =>
    wanted === 'goalAsk' ? skill.name === GOAL_ASK_SKILL_NAME
      : wanted === 'mainBot' ? skill.name !== GOAL_ASK_SKILL_NAME
        : false);
  return [...catalog, ...forSession];
}

export type SkillInjectionMode = 'global' | 'prompt' | 'off';

/** Machine default when neither the bot nor config.json pins a value. */
export const DEFAULT_BUILTIN_SKILL_INJECTION: SkillInjectionMode = 'prompt';

export function isSkillInjectionMode(v: unknown): v is SkillInjectionMode {
  return v === 'global' || v === 'prompt' || v === 'off';
}

/** Machine-wide default (`skills.builtinInjection`, fallback `prompt`). */
export function globalBuiltinSkillInjectionDefault(): SkillInjectionMode {
  const v = readGlobalConfig().skills?.builtinInjection;
  return isSkillInjectionMode(v) ? v : DEFAULT_BUILTIN_SKILL_INJECTION;
}

/** Per-bot override (bots.json `skillInjection`) → machine default. */
export function resolveSkillInjectionMode(botOverride?: string): SkillInjectionMode {
  return isSkillInjectionMode(botOverride) ? botOverride : globalBuiltinSkillInjectionDefault();
}

/** Prompt-side resolution for the effective session launch. */
export function resolveSkillInjectionModeForApp(
  larkAppId?: string,
  launch?: { cliId?: string; backendType?: string; wrapperCli?: string | null; redirected?: boolean },
): SkillInjectionMode {
  if (larkAppId) {
    try {
      const bot = loadBotConfigs().find((b) => b.larkAppId === larkAppId);
      if (bot) {
        const mode = resolveSkillInjectionMode(bot.skillInjection);
        // A redirected AtomCode or Qoder CLI reads only BOT_HOME/{atomcode,qoder}.
        // Its global host skills directory is neither visible nor a valid delivery
        // target, so preserve skill availability through the session-scoped prompt
        // instead. Explicit off stays off; non-redirected/other-CLI launches are
        // unchanged.
        if (mode === 'global') {
          // The worker knows whether THIS spawn redirected CLI data. That result is
          // authoritative: session-frozen sandbox/wrapper facts may deliberately
          // differ from the live bot config, and the selected CLI may differ from
          // the bot's default. Only launches without that fact use the predicates.
          if (launch?.redirected === true) return 'prompt';
          if (launch?.redirected === false) return mode;
          const redirectInput = {
            cliId: launch?.cliId ?? bot.cliId,
            backendType: launch?.backendType ?? bot.backendType ?? 'tmux',
            mojoConfig: bot.mojo,
            sandbox: bot.sandbox,
            readIsolation: bot.readIsolation,
            assistantMode: bot.assistantMode,
            wrapperCli: launch?.wrapperCli === null ? undefined : launch?.wrapperCli ?? bot.wrapperCli,
            sessionDataDir: process.env.SESSION_DATA_DIR,
          };
          if (atomcodeCliDataRedirectedForLaunch(redirectInput) || qoderCliDataRedirectedForLaunch(redirectInput)) {
            return 'prompt';
          }
        }
        return mode;
      }
    } catch { /* fall through to machine default */ }
  }
  return globalBuiltinSkillInjectionDefault();
}

/** Per-bot 群负责人开关（bots.json `chatManagerEnabled`，默认关）。 */
export function chatManagerEnabledForApp(larkAppId?: string): boolean {
  if (!larkAppId) return false;
  try {
    return loadBotConfigs().find((b) => b.larkAppId === larkAppId)?.chatManagerEnabled === true;
  } catch { return false; }
}

function expandHome(p: string): string {
  if (p === '~') return homedir();
  if (p.startsWith('~/')) return join(homedir(), p.slice(2));
  return p;
}

/** Canonicalize a skills directory path by resolving the deepest existing prefix
 *  through symlinks so symlinked `$HOME` or per-bot config dirs match canonical
 *  adapter paths (e.g. `resolveQoderSkillsDir`) even before leaf dirs exist. */
function canonicalizeSkillsDir(p: string): string {
  const expanded = resolve(expandHome(p));
  let cur = expanded;
  const tail: string[] = [];
  for (;;) {
    try {
      const real = realpathSync(cur);
      return tail.length ? join(real, ...tail.reverse()) : real;
    } catch {
      const parent = dirname(cur);
      if (parent === cur) return expanded;
      tail.push(basename(cur));
      cur = parent;
    }
  }
}

/**
 * Install-side decision for a shared global skills dir: return true iff SOME
 * configured bot whose adapter writes to `skillsDir` resolves to `global`. Keyed
 * by the resolved dir (not cliId) because several CLIs share one dir, so a
 * `global` traex bot must keep the files a `prompt` coco bot would otherwise
 * sweep from the same ~/.trae/skills. Union semantics → deterministic across the
 * per-bot daemons that each independently call this.
 */
export function shouldInstallGlobalSkills(skillsDir: string): boolean {
  const target = canonicalizeSkillsDir(skillsDir);
  try {
    for (const b of loadBotConfigs()) {
      if (b.promptInjection === 'none') continue;
      if (resolveSkillInjectionMode(b.skillInjection) !== 'global') continue;
      let sd: string | undefined;
      try {
        const adapter = createCliAdapterSync(b.cliId, b.cliPathOverride);
        // Compose the same global `sessionEnv` → bot env/envUnset overlay the
        // launch path resolves through resolveSessionEnv (the worker receives
        // the composed result as cfg.env/cfg.envUnset). Using the raw bot
        // fields here would miss the machine-wide layer and resolve a different
        // ATOMCODE_HOME/QODER_CONFIG_DIR than the CLI child actually uses, so
        // the install gate could write botmux skills into another bot's (e.g.
        // zero-injection) real skills dir and fail that bot's preflight.
        const resolvedEnv = resolveSessionEnv({
          bot: b,
          backendType: b.backendType ?? 'tmux',
        });
        sd = adapter.resolveSkillsDir?.({
          baseEnv: buildSessionChildEnv(process.env, b.envPolicy, resolvedEnv.envUnset),
          env: botInjectedEnv(resolvedEnv.env, b.envPolicy),
          envUnset: resolvedEnv.envUnset,
        }) ?? adapter.skillsDir;
      } catch { continue; }
      if (sd && canonicalizeSkillsDir(sd) === target) return true;
    }
  } catch { /* fall through */ }
  return false;
}

/**
 * How a CLI delivers botmux skills, for the dashboard control (and any other
 * consumer that must branch on skill-delivery capability):
 *  - 'dynamic': per-session injection — the claude-family (`--plugin-dir`,
 *    claude-code / seed / relay / oh-my-pi), cursor (`--plugin-dir`), and pi (`--skill`), which set `pluginDir`.
 *    Not configurable: they always inject dynamically, no global leak.
 *    The mode knobs don't apply.
 *  - 'global': a shared global skills dir (`skillsDir`) — codex/opencode/
 *    coco/traex/mtr/kiro-cli/genius/grok — where
 *    global|prompt|off applies.
 *  - 'none': neither — the CLI has no skill mechanism (antigravity/aiden/hermes/
 *    mir/mira/codex-app), so there's nothing to configure.
 * Capability-based (not a hardcoded id list) so claude-family forks like relay
 * are classified correctly without per-fork upkeep.
 */
export type SkillInjectionSupport = 'dynamic' | 'global' | 'none';
export function resolveSkillInjectionSupport(cliId: CliId, cliPathOverride?: string): SkillInjectionSupport {
  let ad;
  try { ad = createCliAdapterSync(cliId, cliPathOverride); } catch { return 'none'; }
  return ad.pluginDir ? 'dynamic' : ad.skillsDir ? 'global' : 'none';
}

// ─── Built-in skill catalog (prompt mode) ────────────────────────────────────

export interface BuiltinSkillEntry { name: string; description: string; content: string; }

/** Skills fully covered operationally by the always-present `<botmux_routing>`
 *  block. `botmux-send` intentionally stays discoverable: routing teaches the
 *  basic command, while its full skill owns complex delivery and safety rules. */
const FULLY_ROUTING_COVERED_SKILLS = new Set(['botmux-history', 'botmux-quoted', 'botmux-bots']);

/** Discovery triggers only; full/native metadata stays in definitions.ts. */
const COMPACT_CATALOG_DESCRIPTIONS: Record<string, { zh: string; en: string }> = {
  'botmux-chat-rename': {
    zh: '修改当前群名；用户要求或群目标、阶段明显变化时使用。',
    en: 'Rename this chat when requested or its goal/stage changes.',
  },
  'botmux-session-rename': {
    zh: '修改当前任务的 Dashboard 会话标题；用户要求，或任务进入新阶段/标题已不准确时主动规范命名；不改群名或飞书话题名。',
    en: 'Rename this task in Dashboard when asked, or proactively at a new stage or when the title is stale; not the Lark chat or topic.',
  },
  'botmux-schedule': {
    zh: '创建、查询、修改、暂停或取消飞书持久定时提醒（每天/每周/每月/明天/N 分钟后，recurring/crontab/reminder）；云端 remote agent 用 superpowers:schedule，当前会话循环跑 prompt 用 /loop。',
    en: 'Create/manage persistent Lark reminders (daily/weekly/monthly/tomorrow/in N minutes, recurring/crontab/reminder); cloud agents use superpowers:schedule, in-session prompt loops use /loop.',
  },
  'botmux-handoff': {
    zh: '将下一步或单个专项交给一个 bot；默认留在当前话题，不新建子项目。',
    en: 'Hand the next step or one subtask to a bot; stay in this topic by default.',
  },
  'botmux-orchestrate': {
    zh: '多 bot 分工、持续多话题协调并汇总验收的长期项目；单次 DAG 用 workflow，单 bot 接力用 handoff。',
    en: 'Long-running multi-bot/multi-topic coordination and acceptance; use workflow for a bounded DAG, handoff for one bot.',
  },
  'botmux-ask': {
    zh: '向用户发选择题或输入表单并等待机器可解析的回答；默认选择题带跳过和选填输入，支持多题、预选和整卡提交。',
    en: 'Ask choices or an input form and wait for a structured answer; offer skip and optional text for choices, with multiple questions and defaults.',
  },
  'botmux-whiteboard': {
    zh: '读写本地项目白板，保存摘要、决策、阻塞和交接上下文。',
    en: 'Read/write the local project whiteboard for decisions, blockers and handoff context.',
  },
  'botmux-chat-manager': {
    zh: '设置、取消或查看当前普通群的负责人、默认接话人。',
    en: 'Set, clear or view this ordinary chat\'s manager/default speaker.',
  },
};

/** Keep the prompt-mode discovery cost bounded. The native/global skill keeps
 *  its full frontmatter description; the one-line session catalog only needs a
 *  short triggers for capabilities that routing does not fully cover. */
function promptCatalogDescription(
  entry: BuiltinSkillEntry,
  locale?: Locale,
  opts: { remoteRunner?: boolean } = {},
): string {
  const custom = isBuiltinSkillBodyOverridden(entry.name);
  const description = custom ? entry.description
    : COMPACT_CATALOG_DESCRIPTIONS[entry.name]?.[locale === 'en' ? 'en' : 'zh'] ?? entry.description;
  if (entry.name === 'botmux-schedule' && opts.remoteRunner) {
    const boundary = locale === 'en'
      ? 'This session runs in a temporary Remote Runner environment. For any reminder or scheduled task that must run in the future, you MUST use the persistent `botmux schedule`; never use container cron, session-only `cron_create` / `CronCreate`, or `/loop`. If this turn is itself a fired schedule, execute it instead of creating another one.'
      : '当前会话运行在可能被回收的 Remote Runner 临时环境中。凡需在未来触发的提醒或定时任务，必须使用持久化的 `botmux schedule`；不得使用容器内 cron、仅随 Session 存续的 `cron_create` / `CronCreate` 或 `/loop`。当前回合本身是已触发的定时任务时，应直接执行，不要再次创建。';
    return `${boundary} ${description}`;
  }
  if (entry.name !== 'botmux-send' || custom) return description;
  return locale === 'en'
    ? 'Read once before the first complex Lark send: multi-line/structured Markdown (tables or code blocks), attachments/cards/@mentions, cross-chat/top-level publishing, or --attention. Follow the full heredoc/--content-file guidance; never pass JSON.stringify/JSON-escaped \\n as literal text.'
    : '首次复杂飞书发送前读取：多行/结构化 Markdown（表格或代码块）、附件/卡片/@mention、跨群/顶层发布或 --attention。按完整说明使用 heredoc/--content-file，不要把 JSON.stringify/JSON 转义产生的 \\n 当字面量发送。';
}

/** First `description:` value from a SKILL.md YAML frontmatter (single line). */
export function frontmatterDescription(content: string): string {
  const fm = content.match(/^---\n([\s\S]*?)\n---/)?.[1] ?? '';
  const line = fm.split('\n').find((l) => l.startsWith('description:'));
  return line ? line.slice('description:'.length).trim() : '';
}

/**
 * The built-in skills the model should be told about in `prompt` mode. Mirrors
 * exactly what `global` mode would install: the unconditional BUILTIN_SKILLS,
 * plus the ask fallback when the CLI has no hook takeover, plus the whiteboard
 * skill when the feature is on.
 */
export function builtinSkillEntries(opts: {
  asksViaHook?: boolean;
  whiteboardEnabled?: boolean;
  /** Drop comms skills fully covered by `<botmux_routing>` (history/quoted/bots).
   *  Send remains as an on-demand complex-delivery skill. Set for the prompt-mode
   *  catalog; leave off for `botmux skill list`, which surfaces everything. */
  excludeRoutingCovered?: boolean;
  /** Machine-wide multi-topic orchestration switch. Explicit for tests. */
  multiTopicEnabled?: boolean;
  /** Which kind of session the catalog is for (workflows/session-kind.ts).
   *  Defaults to this process's env (in-worker callers); the daemon passes
   *  the session row's kind explicitly. */
  sessionKind?: WorkflowSessionKind;
  /** Per-bot 群负责人开关（默认关）。开启时才在 prompt 目录里暴露该技能。 */
  chatManagerEnabled?: boolean;
}): BuiltinSkillEntry[] {
  const multiTopicEnabled = opts.multiTopicEnabled ?? isMultiTopicOrchestrationEnabled();
  let defs = catalogBuiltinSkills(multiTopicEnabled, opts.sessionKind ?? workflowSessionKind());
  if (!opts.asksViaHook) defs.push({ name: ASK_SKILL_NAME, content: ASK_SKILL });
  if (opts.whiteboardEnabled) defs.push({ name: WHITEBOARD_SKILL_NAME, content: WHITEBOARD_SKILL });
  if (opts.chatManagerEnabled === true) defs.push({ name: CHAT_MANAGER_SKILL_NAME, content: CHAT_MANAGER_SKILL });
  if (opts.excludeRoutingCovered) defs = defs.filter((d) => !FULLY_ROUTING_COVERED_SKILLS.has(d.name));
  // Apply user overrides last: replaces bodies + drops user-disabled skills.
  // Byte-identical to the pre-feature list when nothing is customized.
  defs = effectiveBuiltinSkills(defs);
  return defs.map((d) => ({ name: d.name, description: frontmatterDescription(d.content), content: d.content }));
}

/** A built-in that exists for ordinary sessions but is withheld from this
 *  node session (`botmux skill show` refuses it with a reason instead of
 *  "not found"): the multi-bot dispatch skills, and the workflow skills its
 *  kind does not get. */
export function isWithheldFromWorkflowNodeSession(
  name: string,
  env: Record<string, string | undefined> = process.env,
): boolean {
  const kind = workflowSessionKind(env);
  if (kind === 'ordinary') return false;
  if (MULTI_BOT_DISPATCH_SKILL_NAMES.includes(name)) return true;
  if (!WORKFLOW_FEATURE_SKILLS.some((skill) => skill.name === name)) return false;
  return !showableBuiltinSkills(true, true, kind).some((skill) => skill.name === name);
}

/** Full SKILL.md body for a built-in skill name — backs `botmux skill show`
 *  on-demand reads in `prompt` mode (independent of the per-CLI toggles above,
 *  so a name that made it into the catalog always resolves). The v3 Workflow
 *  family resolves only while the feature is enabled, so a disabled host can't
 *  pull a skill it never advertised. Honors a user override body; returns
 *  undefined for a user-disabled skill. */
export function builtinSkillContent(
  name: string,
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  const all = [
    ...showableBuiltinSkills(isWorkflowFeatureEnabled(), isMultiTopicOrchestrationEnabled(env), workflowSessionKind(env)),
    { name: ASK_SKILL_NAME, content: ASK_SKILL },
    { name: WHITEBOARD_SKILL_NAME, content: WHITEBOARD_SKILL },
    { name: DOC_COMMENT_SKILL_NAME, content: DOC_COMMENT_SKILL },
    { name: CHAT_MANAGER_SKILL_NAME, content: CHAT_MANAGER_SKILL },
  ];
  const shipped = all.find((d) => d.name === name)?.content;
  if (shipped === undefined) return undefined;
  const effective = effectiveBuiltinSkillContent(name, shipped);
  if (effective === undefined) return undefined;
  // Explicit user bodies are authoritative. Only the shipped botmux-send guide
  // is session-rendered from BOTMUX_REPLY_STYLE.
  if (name === 'botmux-send' && !isBuiltinSkillBodyOverridden(name)) {
    return renderBotmuxSendSkill(env);
  }
  return effective;
}

/**
 * The `<botmux_builtin_skills>` prompt block for `prompt` mode: a one-line-per-skill
 * catalog (name + trigger description) plus the instruction to read the full
 * body on demand. Deliberately compact (descriptions only) — full instructions
 * are pulled via `botmux skill show <name>`, mirroring native progressive
 * disclosure without the per-session token cost of inlining every SKILL.md.
 *
 * Contract: only the outer wrapper is structural. The intro and catalog lines
 * are prose (including dynamic skill descriptions), so escape them here.
 */
export function buildBuiltinSkillCatalogBlock(
  entries: BuiltinSkillEntry[],
  locale?: Locale,
  opts: { hasRoutingBlock?: boolean; remoteRunner?: boolean } = {},
): string {
  if (entries.length === 0) return '';
  const en = locale === 'en';
  // Without a routing block the catalog must NOT claim one exists, and it is the
  // only place the agent learns about send/history/quoted/bots at all.
  const hasRouting = opts.hasRoutingBlock !== false;
  const intro = hasRouting
    ? (en
      ? 'Basic communication: <botmux_routing>. Match a skill below and read `botmux skill show <name>` before acting; do not guess commands.'
      : '基础通信见 <botmux_routing>。按描述选择技能，执行前用 `botmux skill show <name>` 读取完整说明，不猜命令。')
    : (en
      ? 'These are this session\'s botmux skill entrypoints. Match a description and read `botmux skill show <name>` before acting; do not guess commands.'
      : '当前会话的 botmux 技能入口如下。按描述选择，执行前用 `botmux skill show <name>` 读取完整说明，不猜命令。');
  const lines = entries.map((e) => escapeXmlText(`- ${e.name}: ${promptCatalogDescription(e, locale, opts)}`));
  // Distinct tag from the user-registered skill catalog (`<botmux_skills
  // mode=...>`, injected only in the worker via prepareSessionSkillPrompt) so
  // the two never collide and can co-exist in one prompt.
  return ['<botmux_builtin_skills>', escapeXmlText(intro), ...lines, '</botmux_builtin_skills>'].join('\n');
}

/** `off` mode nudge: no catalog, just point the model at the CLI's own help.
 *  Returned as an XML block (same `<botmux_builtin_skills>` tag as the catalog)
 *  so it's consistently wrapped rather than a bare line in the prompt. Its
 *  inner help line follows the same text-only contract as the catalog body. */
export function builtinSkillHelpPointer(
  locale?: Locale,
  opts: { hasRoutingBlock?: boolean; workflowEnabled?: boolean; sessionKind?: WorkflowSessionKind } = {},
): string {
  const en = locale === 'en';
  const hasRouting = opts.hasRoutingBlock !== false;
  // Same audience as the routing discovery hint: a node session is not
  // pointed at `botmux workflow`.
  const workflowEnabled = opts.workflowEnabled ?? (isWorkflowFeatureEnabled()
    && workflowSessionPolicy(opts.sessionKind ?? workflowSessionKind()).discoveryHint);
  // Only list `workflow` among the discoverable capabilities when the feature is
  // on — a disabled host must not point the model at a subcommand that refuses.
  const wf = (zh: string, enText: string) => (workflowEnabled ? (en ? enText : zh) : '');
  const inner = hasRouting
    ? (en
      ? `Beyond the commands in <botmux_routing>, more botmux capabilities (ask / schedule${wf(' / workflow', ' / workflow')} / …) are shell subcommands — run \`botmux --help\`, and \`botmux <cmd> --help\` for a specific one, to discover them.`
      : `除了 <botmux_routing> 里的命令，botmux 还有更多能力（ask / schedule${wf(' / workflow', '')} 等），都是 shell 子命令——用 \`botmux --help\` 查全部，\`botmux <子命令> --help\` 查单个用法。`)
    : (en
      ? `botmux capabilities (send / history / quoted / bots / ask / schedule${wf(' / workflow', ' / workflow')} / …) are shell subcommands — run \`botmux --help\`, and \`botmux <cmd> --help\` for a specific one, to discover them.`
      : `botmux 的能力（send / history / quoted / bots / ask / schedule${wf(' / workflow', '')} 等）都是 shell 子命令——用 \`botmux --help\` 查全部，\`botmux <子命令> --help\` 查单个用法。`);
  return `<botmux_builtin_skills>\n${escapeXmlText(inner)}\n</botmux_builtin_skills>`;
}

/**
 * Skill catalog / help block for `injectsSessionContext` CLIs that only have a
 * global `skillsDir` (genius / grok). Session-manager omits the per-message
 * skill envelope for these CLIs, so the catalog must ride on the system-prompt
 * append flag (`--append-system-prompt` / `--rules`). Claude-family uses
 * `--plugin-dir` instead and does not call this.
 *
 * Resolves per-bot / machine `skillInjection` mode:
 *   - `prompt` → compact catalog (on-demand `botmux skill show`)
 *   - `off`    → help pointer only
 *   - `global` → empty (files already on disk via ensureCliSkills)
 *
 * `hasRoutingBlock` (default true) states whether the caller ALSO emits a
 * `<botmux_routing>` block. genius/grok do, via buildBotmuxSystemPromptText.
 * mojo does not — it is `injectsSessionContext` yet builds its own prompt with no
 * routing at all — and passing `false` matters twice:
 *   - history/quoted/bots must stay IN the catalog. They are filtered out only
 *     because routing is assumed to teach them; with no routing they would be
 *     documented nowhere.
 *   - the prose must not reference a `<botmux_routing>` block that isn't there.
 */
export function builtinSkillBlockForInjectsSessionContext(
  larkAppId: string | undefined,
  locale: Locale | undefined,
  opts: {
    asksViaHook?: boolean;
    whiteboardEnabled?: boolean;
    hasRoutingBlock?: boolean;
    launch?: { cliId?: string; backendType?: string; wrapperCli?: string | null; redirected?: boolean };
  } = {},
): string {
  if (!builtinSkillsOffered()) return opts.asksViaHook ? '' : nativeGatewayAskHintBlock(locale);
  const mode = resolveSkillInjectionModeForApp(larkAppId, opts.launch);
  const hasRoutingBlock = opts.hasRoutingBlock !== false;
  if (mode === 'prompt') {
    return buildBuiltinSkillCatalogBlock(
      builtinSkillEntries({
        asksViaHook: opts.asksViaHook === true,
        whiteboardEnabled: opts.whiteboardEnabled === true,
        chatManagerEnabled: larkAppId ? chatManagerEnabledForApp(larkAppId) : false,
        // Only safe to drop the routing-covered skills when routing is present.
        excludeRoutingCovered: hasRoutingBlock,
      }),
      locale,
      { hasRoutingBlock },
    );
  }
  if (mode === 'off') return builtinSkillHelpPointer(locale, { hasRoutingBlock });
  return '';
}
