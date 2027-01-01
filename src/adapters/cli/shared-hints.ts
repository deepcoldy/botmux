/**
 * Shared botmux routing hints injected into non-injectsSessionContext CLIs'
 * initial prompt.
 *
 * CLIs that expose a system-prompt append flag set `injectsSessionContext` and
 * push `buildBotmuxSystemPromptText` via that flag instead:
 *   - Claude Code / genius: `--append-system-prompt`
 *   - Grok: `--rules` (docs: Claude's append alias)
 * This constant is only for CLIs without such a flag (coco / codex /
 * opencode / aiden / mtr / hermes / …).
 *
 * Each array element becomes one line inside the `<botmux_routing>` XML block
 * rendered by `buildNewTopicPrompt` in `session-manager.ts`.
 */
import { t, type Locale } from '../../i18n/index.js';
import { whiteboardEnabled } from '../../services/whiteboard-store.js';
import { isWorkflowFeatureEnabled } from '../../global-config.js';
import { workflowSessionKind, workflowSessionPolicy, type WorkflowSessionKind } from '../../workflows/session-kind.js';
import { config } from '../../config.js';
import { escapeXmlTagLikeTokens, escapeXmlText } from '../../utils/xml.js';
import { effectiveBuiltinSkillContent, resolveConditionalLine } from '../../skills/effective-builtins.js';
import { SEND_SKILL } from '../../skills/definitions.js';
import type { ReplyDelivery } from '../../core/reply-delivery.js';
import { larkUserNative, triggerUserAuthApplies, type TriggerUserAuthConfig } from '../../services/trigger-user-auth.js';
import { larkToolPrompt } from '../../core/lark-tool-binding.js';
import { bytecloudBrokerEnabled } from '../../core/identity-policy.js';
import { isNativeGatewayCoreProcess } from '../../core/runtime-mode.js';
import type { CliId } from './types.js';

/** Explicit values for the Dashboard's read-only prompt preview. Production
 * callers omit the whole object and keep reading the live host configuration. */
export interface PromptHintFeatureOverrides {
  whiteboard?: boolean;
  workflowHint?: boolean;
  noVisibleOutputHint?: boolean;
  crossPrincipalInterruption?: boolean;
}

/** The gated "no visible output is OK" hint reads `config.noVisibleOutputHint`
 *  by default, but a user customization can force it on/off. Keyed by the i18n
 *  key that renders it so the dashboard's conditional-line control lines up. */
function noVisibleOutputHintOn(override?: boolean): boolean {
  return resolveConditionalLine('ai.routing.no_visible_output_ok', override ?? config.noVisibleOutputHint);
}

/** The `--as` guidance only makes sense while cross-principal isolation is
 *  actually enforced. With the experimental switch off (the default) a message
 *  is never staged, so `--as` classifies nothing — telling agents to use it
 *  would be instructions for a feature that is not running. Gated through the
 *  same conditional-line resolver so an operator can still force it either way. */
function xpiAsHintOn(override?: boolean): boolean {
  return resolveConditionalLine('ai.routing.xpi_as_hint', override ?? config.crossPrincipalInterruption);
}

/** The Workflow discovery line as pure text. Migrated to i18n key
 *  `ai.routing.workflow_hint` so it is customizable/overridable like the rest of
 *  the routing copy (byte-identical to the old literal when uncustomized).
 *  Shared by the live gated hint below and the deprecated static array. */
function workflowDiscoveryHintText(locale?: Locale): string {
  return t('ai.routing.workflow_hint', undefined, locale);
}

/** Keep Workflow discoverable even when the full skill catalog is not injected.
 *  Gated by the machine-wide workflow switch (isWorkflowFeatureEnabled) so a
 *  disabled host never advertises `/workflow`; returns undefined when off.
 *  A session executing a workflow node (either kind, workflows/session-kind.ts)
 *  must not be told to offer starting one, so it never gets it. In-worker
 *  callers read the kind from env; daemon-side builders pass the session's. */
function workflowDiscoveryHint(locale?: Locale, opts: { sessionKind?: WorkflowSessionKind; featureEnabled?: boolean } = {}): string | undefined {
  if (!(opts.featureEnabled ?? isWorkflowFeatureEnabled())) return undefined;
  if (!workflowSessionPolicy(opts.sessionKind ?? workflowSessionKind()).discoveryHint) return undefined;
  return workflowDiscoveryHintText(locale);
}

/** Single source of truth for the final-answer feedback hint, shared by the
 *  shell-hints path (non-injectsSessionContext CLIs) and the system-prompt path
 *  (injectsSessionContext CLIs: claude-code / codex-app / grok / genius / …) so
 *  the wording never drifts and BOTH families learn `--response-kind final`.
 *  Reflects the current gate: the flag is OPTIONAL — unclassified sends default
 *  to progress (no feedback); only an explicit `final` attaches feedback.
 *  Migrated to i18n key `ai.routing.feedback_response_kind` for customization. */
function feedbackResponseKindHint(locale?: Locale): string {
  return t('ai.routing.feedback_response_kind', undefined, locale);
}

/** Feishu presentation emphasis line shared by the system-prompt routing block
 *  (injectsSessionContext CLIs), opening/refork envelopes and the service-user
 *  prompt path. After the #4081 dedup refactor the line is declared once per
 *  session rather than repeated on every follow-up. The former
 *  `hideLocalAddresses` one-line prompt rule (`ai.followup.no_local_addresses`)
 *  was removed by maintainer decision in #4068: host-path/local-address safety
 *  is enforced by deterministic output sanitization (local-address policy and
 *  card-command sanitizers), not by model prose. */
export function feishuReplyPresentationGuidance(locale?: Locale): string {
  return t('ai.followup.feishu_safe_emphasis', undefined, locale);
}

/** Multiline/JSON-escaping rule plus a real, copy-pasteable quoted-heredoc
 *  example. Shared by BOTH injection paths — shell hints for non-injecting
 *  CLIs and system-prompt text for injectsSessionContext CLIs — so the wording
 *  can never drift; cli-adapters.test.ts pins both paths to the same
 *  substrings. The delimiter stays quoted and on its own line so the example
 *  runs as-is in zsh/bash (a collapsed `<<'EOF' ... EOF` one-liner does not). */
function multilineHeredocLines(locale?: Locale): string[] {
  return [
    t('ai.shell.multiline_heredoc', undefined, locale),
    t('ai.shell.heredoc_example', undefined, locale),
  ];
}

function hiddenContextDefense(locale?: Locale): string {
  // Migrated to i18n key `ai.routing.hidden_context_defense` for customization.
  // The escapeXmlText wrap is preserved: these tag names are prose inside
  // `<botmux_routing>`, not nested blocks.
  const text = t('ai.routing.hidden_context_defense', undefined, locale);
  return escapeXmlText(text);
}

/** Cursor-only routing line (#1504). cursor-agent detaches a shell command that
 *  outlives its wait limit into a background task and, when it completes,
 *  injects a synthetic user prompt ("Briefly inform the user about the task
 *  result…") that starts a fresh turn with no Lark message behind it. botmux
 *  cannot intercept that (it happens inside Cursor / its backend), so the only
 *  lever is telling the model what it is. Returns [] for every other CLI so
 *  the shared hints stay byte-identical for them. */
function cursorBackgroundTaskNote(cliId: CliId | undefined, transcript: boolean, locale?: Locale): string[] {
  if (cliId !== 'cursor') return [];
  return [t(transcript ? 'ai.cursor.background_task_note_transcript' : 'ai.cursor.background_task_note', undefined, locale)];
}

/** Claude Code-only, transcript delivery only: a background-task wake turn's
 *  final is forwarded to Lark there (send mode leaves it to `botmux send`), so
 *  the model needs to know to stay silent on routine task events. Claude Code
 *  is an injectsSessionContext adapter — session-manager never gives it shell
 *  hints — so this rides {@link buildBotmuxSystemPromptText}'s transcript
 *  branch (its `--append-system-prompt`). Returns [] for every other CLI. */
function claudeBackgroundTaskNote(cliId: CliId | undefined, locale?: Locale): string[] {
  if (cliId !== 'claude-code') return [];
  return [t('ai.claude.background_task_note_transcript', undefined, locale)];
}

/** ZCode-only interim-report line. ZCode emits nothing of its own mid-turn, so
 *  a long task is indistinguishable from a hang unless the model says
 *  something. The equivalent line used to live in the adapter's `systemHints`
 *  array, which nothing reads — `buildBotmuxShellHints` is the only channel
 *  that actually reaches the model, so the instruction has to be here.
 *  Deliberately not transcript-only: in `send` mode the model needs `botmux
 *  send` for the update, and in transcript mode the wording still holds. */
function zcodeProgressReportNote(cliId: CliId | undefined, locale?: Locale): string[] {
  if (cliId !== 'zcode') return [];
  return [t('ai.zcode.progress_report', undefined, locale)];
}

/** Whether a transcript-delivery prompt may teach `botmux send` for the cases
 *  the final reply cannot carry (cross-bot @ / hand-back, attachments, other
 *  chats). False only for doubao: its tool commands run in the account-wide
 *  resident `doubao --type=service` process, whose environment and process tree
 *  come from whichever terminal started it first, so a model-run `botmux send`
 *  can be attributed to another session or bot (#2828). Its transcript prompt
 *  therefore keeps the original no-send wording. */
export function transcriptPromptTeachesSend(cliId: string | undefined): boolean {
  return cliId !== 'doubao';
}

/**
 * CLIs whose runtime session discovery, per-turn event filtering, or
 * submission correlation relies on `<session_id>{botmuxSessionId}</session_id>`
 * being present on ordinary follow-up turns (not only on the opening turn):
 *
 *  - `kimi`: `kimiSessionPromptOwner` (`services/kimi-transcript.ts`) and
 *    `kimi-cot.ts` read `state.json.lastPrompt` (latest turn only) to bind
 *    sessions and track mid-session `/new` rotations.
 *  - `hermes`: `filterHermesEventsForBotmuxSession`
 *    (`services/hermes-session-filter.ts`) binds/re-binds `sourceSessionId` per
 *    turn in the shared `state.db` (after restart reattach or `/clear`).
 *  - `doubao`: `doubaoContentWithCaptureId` (`adapters/cli/doubao.ts`) gates
 *    per-launch `botmux_input_id` correlation on `<session_id>`, and
 *    `launch.capture` stays armed across follow-ups until capture succeeds.
 *  - `opencode` / `opencode2` / `mimocode`: `latestOpenCodeSessionForBotmuxSession`
 *    queries global SQLite user parts newest-first (tracking `/new` switches
 *    and fallback resume), and `detectNewSubmit` disambiguates concurrent
 *    global-DB writes by exact prompt text.
 *
 * All other CLIs either inject session context via system prompt
 * (`injectsSessionContext: true`) or only need `<session_id>` on opening/refork
 * turns (`codex`, `traex`, `coco`, `cursor`, `antigravity`, `aiden`, `mtr`,
 * `zcode`, `copilot`, `kiro-cli`, `reasonix`, `dsh-tui`, `minimax`, `codem`,
 * `nca`, `atomcode`, `remote-runner`, `ebsd`).
 */
export const FOLLOW_UP_SESSION_ID_MARKER_CLI_IDS: ReadonlySet<CliId> = new Set<CliId>([
  'kimi',
  'hermes',
  'doubao',
  'opencode',
  'opencode2',
  'mimocode',
]);

/** Whether ordinary follow-up turns for `cliId` must keep `<session_id>`. */
export function needsFollowUpSessionIdMarker(cliId: CliId | undefined): boolean {
  return cliId !== undefined && FOLLOW_UP_SESSION_ID_MARKER_CLI_IDS.has(cliId);
}

/**
 * Human-blocker lines shared by the system-prompt and Shell-hints paths.
 *
 * `attentionSendSupported` comes from core/attention-send-capability.ts in all
 * production callers. Skill availability is resolved live through the same
 * customization layer used by catalog/files/skill-show, so a disabled
 * botmux-send cannot leave a dangling pointer. Native-gateway customization
 * scope is inherited from effectiveBuiltinSkillContent.
 */
function humanBlockerHintKeys(opts: {
  replyDelivery?: ReplyDelivery;
  cliId?: CliId;
  attentionSendSupported?: boolean;
  hasNativeSkillChannel?: boolean;
}): string[] {
  if (opts.attentionSendSupported === false) return [];
  if (opts.replyDelivery !== 'transcript') return ['ai.routing.human_blocker'];
  if (!transcriptPromptTeachesSend(opts.cliId)) return [];
  const sendSkillAvailable = effectiveBuiltinSkillContent('botmux-send', SEND_SKILL) !== undefined;
  if (opts.hasNativeSkillChannel === false || !sendSkillAvailable) {
    return ['ai.routing.human_blocker', 'ai.routing.human_blocker_transcript_finish'];
  }
  return ['ai.routing.human_blocker_transcript'];
}

export function buildBotmuxShellHints(
  locale?: Locale,
  noTransport?: boolean,
  replyDelivery?: ReplyDelivery,
  cliId?: CliId,
  opts: {
    sessionKind?: WorkflowSessionKind;
    hasNativeSkillChannel?: boolean;
    /** See core/attention-send-capability.ts. Undefined preserves the legacy
     *  standalone-builder behavior; every production caller supplies it. */
    attentionSendSupported?: boolean;
    featureOverrides?: PromptHintFeatureOverrides;
  } = {},
): string[] {
  // No-transport session (apiOnly core-only bot OR HTTP virtual chat): drop the
  // whole send/@/helpers/silence collaboration block — same rationale as the
  // system-prompt path in buildBotmuxSystemPromptText. `ai.shell.when_to_send`
  // is the shell-path twin of `ai.routing.usage_silence` and carries the same
  // BOTMUX_NOTHING_TO_SEND sentence, which conflicts with the per-turn
  // <botmux_http_response_mode>; the sentinel semantics live solely there now.
  // Only the hidden-context defense survives (untrusted event data still rides
  // in the same prompt). Whiteboard collaboration is likewise dropped.
  if (noTransport) {
    return [hiddenContextDefense(locale)].map(escapeXmlTagLikeTokens);
  }
  // replyDelivery=transcript（自动转发最终回复，core/reply-delivery.ts）：最终回复由
  // daemon 从会话记录自动转发，这里的普通回复只留 intro /
  // helpers / when_to_send 的改口版，以及按能力选择的硬阻碍技能索引或完整兜底、
  // XPI（开时）、workflow 与防注入；围绕普通 send 的
  // commands_are_shell / how_to_send / heredoc / mention_gate / attachments /
  // feedback / 反重发提示全部不注入（附件、卡片、跨群等用法留在内置 botmux-send
  // skill 按需查阅；多 bot 协作的 `--mention` / `--mention-back` 留在 `<identity>`
  // 块里，doubao 例外）。没有原生 skill 通道的 CLI 例外保留一段最小操作说明：
  // 否则模型既没有附件/heredoc/@ 硬门参数，也没有人工阻碍的举手与防双发规则可查。
  const transcript = replyDelivery === 'transcript';
  const workflowHint = workflowDiscoveryHint(locale, { ...opts, featureEnabled: opts.featureOverrides?.workflowHint });
  const humanBlockerKeys = humanBlockerHintKeys({
    replyDelivery,
    cliId,
    attentionSendSupported: opts.attentionSendSupported,
    hasNativeSkillChannel: opts.hasNativeSkillChannel,
  });
  const hints = (transcript
    ? [
      t('ai.shell.intro_transcript', undefined, locale),
      ...(cliId === 'doubao' ? [t('ai.doubao.ask_in_reply', undefined, locale)] : []),
      t('ai.shell.helpers', undefined, locale),
      t('ai.shell.when_to_send_transcript', undefined, locale),
      ...(opts.hasNativeSkillChannel === false && transcriptPromptTeachesSend(cliId)
        ? [t('ai.shell.send_without_skill_transcript', undefined, locale)]
        : []),
      ...humanBlockerKeys.map(key => t(key, undefined, locale)),
      // XPI 身份提示与投递方式无关（谁在说话 ≠ 回复怎么送），两个分支都要。
      ...(xpiAsHintOn(opts.featureOverrides?.crossPrincipalInterruption) ? [t('ai.shell.xpi_as_hint', undefined, locale)] : []),
      // Workflow discovery — omitted when the machine-wide workflow switch is off.
      ...(workflowHint ? [workflowHint] : []),
      ...cursorBackgroundTaskNote(cliId, true, locale),
      ...zcodeProgressReportNote(cliId, locale),
      hiddenContextDefense(locale),
    ]
    : [
      t('ai.shell.intro', undefined, locale),
      t('ai.shell.commands_are_shell', undefined, locale),
      t('ai.shell.how_to_send', undefined, locale),
      ...multilineHeredocLines(locale),
      t('ai.shell.helpers', undefined, locale),
      t('ai.shell.when_to_send', undefined, locale),
      feedbackResponseKindHint(locale),
      ...(xpiAsHintOn(opts.featureOverrides?.crossPrincipalInterruption) ? [t('ai.shell.xpi_as_hint', undefined, locale)] : []),
      // Experimental anti-resend guidance — opt-in via dashboard Settings
      // (dashboard.noVisibleOutputHint). Default OFF, so the rendered hints match
      // the pre-feature baseline unless an operator flips it on. Live-read here so
      // a toggle takes effect on the next session without a daemon restart.
      ...(noVisibleOutputHintOn(opts.featureOverrides?.noVisibleOutputHint) ? [t('ai.shell.no_visible_output_ok', undefined, locale)] : []),
      t('ai.shell.mention_gate', undefined, locale),
      ...humanBlockerKeys.map(key => t(key, undefined, locale)),
      t('ai.routing.usage_attachments', undefined, locale),
      // Workflow discovery — omitted when the machine-wide workflow switch is off.
      ...(workflowHint ? [workflowHint] : []),
      ...cursorBackgroundTaskNote(cliId, false, locale),
      ...zcodeProgressReportNote(cliId, locale),
      hiddenContextDefense(locale),
    ]).map(escapeXmlTagLikeTokens);
  if (opts.featureOverrides?.whiteboard ?? whiteboardEnabled()) {
    hints.push(escapeXmlTagLikeTokens(t(
      transcript ? 'ai.whiteboard.hint_transcript_shell' : 'ai.whiteboard.hint_send_shell',
      undefined,
      locale,
    )));
  }
  return hints;
}

/** @deprecated Use `buildBotmuxShellHints(locale)` instead. Kept for any external callers.
 *  Static legacy value must not read runtime config at module import time — so the
 *  experimental `no_visible_output_ok` line (gated on config.noVisibleOutputHint) is
 *  intentionally absent here, and the Workflow line uses the static text helper
 *  (NOT the workflow-switch-gated `workflowDiscoveryHint`, which reads config);
 *  only the live `buildBotmuxShellHints` path applies the workflow kill-switch. */
export const BOTMUX_SHELL_HINTS: string[] = [
  t('ai.shell.intro'),
  t('ai.shell.commands_are_shell'),
  t('ai.shell.how_to_send'),
  ...multilineHeredocLines(),
  t('ai.shell.helpers'),
  t('ai.shell.when_to_send'),
  t('ai.shell.mention_gate'),
  t('ai.routing.human_blocker'),
  workflowDiscoveryHintText(),
  hiddenContextDefense(),
].map(escapeXmlTagLikeTokens);

/**
 * Build the `<botmux_routing>` (+ optional `<identity>`) text injected via a
 * CLI's system-prompt flag (`--append-system-prompt`) for adapters that set
 * `injectsSessionContext`. Single source of truth shared by claude-code and
 * `injectsSessionContext` adapters — keeps the routing/identity wording from
 * drifting between them. The session-manager omits these blocks from the
 * per-message envelope for such adapters, so this is the only place the model
 * learns the routing rules.
 *
 * Real envelope tags stay structural, while complete `<...>` tokens inside
 * prose are escaped selectively so they cannot look like child elements.
 * Shell heredoc operators remain copyable, and bot fields are still rendered
 * from trusted bot config without changing their historical handling.
 */
/**
 * The credential-boundary block for a trigger-user-auth session.
 *
 * ONE definition for both prompt paths — claude-family adapters
 * (`buildBotmuxSystemPromptText`) and the inline-prompt CLIs that go through
 * session-manager. A second copy would drift, and the copy that drifted would
 * be the one nobody notices is missing.
 *
 * This is a behavioral rule, not a security control: nothing in the OS stops a
 * curious agent from reading another person's token file today. It exists
 * because the likeliest path to that happening is an agent grepping the data
 * directory to debug an auth failure — which a clear instruction does prevent —
 * and it does NOT survive a determined user or a prompt injection.
 *
 * Authorization itself is not taught here: a refused command's own output
 * says what happened, and botmux sends any link to the person directly.
 * `larkAuthFlow` is the exception, for a lark-cli session without the managed
 * binding: it gets no `<botmux_lark_tool>`, so nothing else tells it to add
 * Feishu scopes through `botmux auth request --scope` instead of the
 * `lark-cli auth login --scope` that lark-cli's own hints suggest, which
 * prints a device link to the agent.
 */
function turnSpeakersLines(speakers: ReadonlyArray<{ openId: string; name?: string }> | undefined, locale?: Locale): string[] {
  return speakers && speakers.length > 1
    ? [`  ${escapeXmlTagLikeTokens(t('ai.credentials.turn_speakers', {
      speakers: speakers.map(s => s.name ? `${s.name} (${s.openId})` : s.openId).join(', '),
    }, locale))}`]
    : [];
}

/** The credentials block of a follow-up message: only what changed for this turn, its speakers. */
export function buildTurnSpeakersBlock(
  speakers: ReadonlyArray<{ openId: string; name?: string }> | undefined, locale?: Locale,
): string {
  const lines = turnSpeakersLines(speakers, locale);
  return lines.length ? ['<botmux_credentials>', ...lines, '</botmux_credentials>'].join('\n') : '';
}

export function buildCredentialBoundaryBlock(
  policy: TriggerUserAuthConfig | undefined,
  locale?: Locale,
  larkAuthFlow = false,
  /** The people who spoke in the running turn; listed only when there are several. */
  speakers?: ReadonlyArray<{ openId: string; name?: string }>,
): string {
  if (!policy?.enabled || policy.tools.length === 0) return '';
  const line = (key: string, vars?: Record<string, string>): string => `  ${escapeXmlTagLikeTokens(t(key, vars, locale))}`;
  const lark = larkAuthFlow && triggerUserAuthApplies(policy, 'lark-cli');
  return [
    '<botmux_credentials>',
    line('ai.credentials.never_read_others'),
    line('ai.credentials.never_forward'),
    ...(bytecloudBrokerEnabled(policy) ? [line('ai.credentials.bytecloud_mixed_mode')] : []),
    ...turnSpeakersLines(speakers, locale),
    ...(lark ? [
      line('ai.credentials.on_auth_failure'),
      line('ai.credentials.on_auth_link'),
      line('ai.credentials.on_missing_scope'),
    ] : []),
    '</botmux_credentials>',
  ].join('\n');
}

/** Build the identity guidance that must match the managed lark-cli wrapper.
 *
 * A bound session no longer publishes lark-cli through the legacy per-turn
 * trigger-user wrapper: it defaults to the receiving bot and switches to the
 * current user only with an explicit `--as user`. Keep that statement beside
 * the credential block so both system-prompt and inline-prompt paths use the
 * same wording. */
export function buildManagedLarkToolPromptBlocks(
  policy: TriggerUserAuthConfig | undefined,
  larkToolAppId: string | undefined,
  locale?: Locale,
  /** Only takes effect with larkToolAppId set; the only transport-less
   *  sessions that get a managed binding are verified headless sessions. */
  headlessNoUserChannel = false,
  /** The people of the running turn, when it has several. */
  speakers?: ReadonlyArray<{ openId: string; name?: string }>,
): string {
  const credentialBoundary = buildCredentialBoundaryBlock(policy, locale, !larkToolAppId, speakers);
  const larkToolBoundary = larkToolAppId
    ? [
      '<botmux_lark_tool>',
      `  ${escapeXmlTagLikeTokens(larkToolPrompt(larkToolAppId, locale, headlessNoUserChannel, larkUserNative(policy)))}`,
      '</botmux_lark_tool>',
    ].join('\n')
    : '';
  return [credentialBoundary, larkToolBoundary].filter(Boolean).join('\n\n');
}

/**
 * The bot's human display name, as a native IM gateway's dedicated core may show
 * it. That core runs a synthetic apiOnly bot: its id (`local_<slug>`) and the
 * open_id seeded from it (`bot_local_<slug>`) are internal and mean nothing to
 * the people in the chat, and the core's bot name falls back to that id when no
 * display name was configured. Returns undefined for any of those, and when the
 * caller cannot name the bot id to compare against.
 */
export function nativeGatewayDisplayName(botName: string | undefined, larkAppId: string | undefined): string | undefined {
  const name = botName?.trim();
  if (!name || !larkAppId) return undefined;
  if (name === larkAppId || name === `bot_${larkAppId}` || /^(?:bot_)?local_/.test(name)) return undefined;
  return name;
}

/**
 * `--bot-name` / `--bot-open-id` for a runner CLI (codex-app, dsh),
 * whose runner renders them into its own instructions. A native gateway's core
 * passes only a human display name (nativeGatewayDisplayName) and never an
 * open_id; every other process passes both, as each adapter always did.
 */
export function runnerIdentityArgs(botName: string | undefined, botOpenId: string | undefined, larkAppId: string | undefined): string[] {
  if (isNativeGatewayCoreProcess()) {
    const name = nativeGatewayDisplayName(botName, larkAppId);
    return name ? ['--bot-name', name] : [];
  }
  return [...(botName ? ['--bot-name', botName] : []), ...(botOpenId ? ['--bot-open-id', botOpenId] : [])];
}

/** `<identity>` lines for a native gateway's core: the display name only (no
 *  open_id, no routing rules), or nothing when no display name is known. */
export function nativeGatewayIdentityBlock(botName: string | undefined, larkAppId: string | undefined): string[] {
  const name = nativeGatewayDisplayName(botName, larkAppId);
  return name ? ['<identity>', `  <name>${escapeXmlText(name)}</name>`, '</identity>'] : [];
}

export function buildBotmuxSystemPromptText(opts: {
  locale?: Locale;
  botName?: string;
  botOpenId?: string;
  /** The bot id. Read only in a native gateway's core, to tell a configured
   *  display name from the id-shaped fallback (nativeGatewayDisplayName);
   *  without it that core shows no identity at all. */
  larkAppId?: string;
  /** Optional built-in skill catalog / help pointer for injectsSessionContext
   *  CLIs that have a global `skillsDir` (genius/grok) running in `prompt` / `off`
   *  mode — appended after the routing/identity blocks. Claude Code delivers
   *  skills via --plugin-dir and passes nothing here. */
  builtinSkillBlock?: string;
  /** No-transport session (apiOnly core-only bot OR HTTP virtual chat): the whole
   *  send/@/helpers/silence collaboration block is dropped — a program
   *  request/response turn has no Feishu channel and no other bots to coordinate
   *  with, so those rules are noise, and `usage_silence` in particular CONFLICTS
   *  with the per-turn <botmux_http_response_mode> ("output only the final answer").
   *  Inside <botmux_routing> only the prompt-injection defense survives (still
   *  relevant: untrusted event data rides in the same prompt); <identity> keeps
   *  its name/open_id and drops only its routing_rules. The nothing-to-send
   *  sentinel semantics live
   *  SOLELY in <botmux_http_response_mode> now (see trigger-session.ts) — do NOT
   *  reintroduce a sentinel line here. Computed daemon-side as
   *  `!larkTransportEnabled({chatId, apiOnly})` and threaded through buildArgs. */
  noTransport?: boolean;
  /** See core/attention-send-capability.ts. Suppresses every human_blocker*
   *  variant without changing the session's ordinary blocker reply path. */
  attentionSendSupported?: boolean;
  /**
   * Trigger-user CLI auth is on for this session: add the credential boundary
   * block for tools that still use per-turn initiator identity. Managed
   * lark-cli guidance is emitted independently through larkToolAppId.
   */
  triggerUserAuth?: TriggerUserAuthConfig;
  /** App id of this session's managed lark-cli binding. When present, lark-cli
   *  is removed from the legacy per-turn identity claim and receives its own
   *  bot-default / explicit-user guidance instead. */
  larkToolAppId?: string;
  /** Per-bot replyDelivery frozen for this session (core/reply-delivery.ts).
   *  'transcript' (auto-forward final reply): the daemon forwards the final
   *  assistant message from the CLI session record, so `<botmux_routing>` does
   *  not inject extra `botmux send` prompts — only intro_transcript, helpers,
   *  ask_wait, the BOTMUX_NOTHING_TO_SEND silence sentinel, capability-gated
   *  human-blocker guidance (a skill reference or the complete fallback),
   *  XPI (when enabled and non-solo), workflow, hidden-context defense and whiteboard survive;
   *  usage_send / heredoc / mention gate / attachments / feedback / anti-resend
   *  are dropped (attachments, cards, cross-chat stay on-demand in the built-in
   *  `botmux-send` skill). `<identity>` keeps its collaboration routing_rules
   *  (including `mention_must` for replying to / @-mentioning other bots) unless
   *  the session is solo or `transcriptPromptTeachesSend(cliId)` is false.
   *  `noTransport` wins over it. Omitted/'send' = default send wording. */
  replyDelivery?: ReplyDelivery;
  /** transcript-only: solo chat (owner + this bot). The identity block keeps
   *  name/open_id but drops routing_rules — there is no other bot to route to. */
  solo?: boolean;
  /** Lead-only chat manager: append the lead-only role block. */
  leadOnly?: boolean;
  /** The adapter building this prompt. Required (not optional) so every
   *  producer states it: CLI-specific lines key off it, and a producer that
   *  left it out would silently lose them. Today only `claude-code` adds one
   *  (the transcript-mode background-task note); every other id renders the
   *  same text as before the field existed. */
  cliId: CliId | undefined;
  /** Dashboard preview only; omitted by every live adapter call. */
  featureOverrides?: PromptHintFeatureOverrides;
}): string {
  const { locale, botName, botOpenId, larkAppId, builtinSkillBlock, noTransport, attentionSendSupported, triggerUserAuth, larkToolAppId, replyDelivery, solo, leadOnly, cliId, featureOverrides } = opts;
  const transcript = !noTransport && replyDelivery === 'transcript';
  const humanBlockerKeys = humanBlockerHintKeys({
    replyDelivery: transcript ? 'transcript' : 'send',
    cliId,
    attentionSendSupported,
    // Every current system-prompt adapter has a native plugin/skills channel.
    // Availability of botmux-send itself is checked inside the shared helper.
    hasNativeSkillChannel: true,
  });
  const unknown = () => t('ai.identity.unknown', undefined, locale);
  const workflowHint = noTransport ? undefined : workflowDiscoveryHint(locale, { featureEnabled: featureOverrides?.workflowHint });
  const prose = (key: string): string =>
    escapeXmlTagLikeTokens(t(key, undefined, locale));
  // identity carries the bot's name/open_id PLUS routing_rules that are the same
  // @/collaboration/silence semantics gated out of routingInner above. For a
  // no-transport session these routing_rules are noise and `rule_silent_when_other`
  // has slight tension with http_response_mode — so drop the rules but KEEP the
  // name/open_id (a program task may legitimately reference who it is; those are
  // harmless facts, not collaboration directives). NOTE: `botName`/`botOpenId` are
  // passed unconditionally from cfg (worker.ts) even for a NORMAL bot serving an
  // HTTP task (R1) — so this block IS injected there; gating only routingInner
  // would leave the same @-rules leaking via identity. Mirrors the session-manager
  // non-injects path (short_routing) which is gated the same way.
  // transcript + solo（只有 owner 和本 bot）同样只留 name/open_id：多 bot 归属规则
  // 在 solo 会话里没有对象。transcript 非 solo 保留全部归属规则，含 mention_must：
  // 自动转发的最终回复卡不会 @ 触发本轮的 bot，回复或 @ 别的 bot 协作仍要靠
  // `botmux send --mention` / `--mention-back`（doubao 例外，不教 send）。
  // A native gateway's core (and its workers) shows only a human display name —
  // see nativeGatewayIdentityBlock; every other process is unchanged.
  const nativeIdentity = isNativeGatewayCoreProcess() ? nativeGatewayIdentityBlock(botName, larkAppId) : undefined;
  const identityBlock = nativeIdentity
    ? (nativeIdentity.length > 0 ? ['', ...nativeIdentity] : [])
    : botName || botOpenId
      ? [
        '',
        '<identity>',
        `  <name>${botName ?? unknown()}</name>`,
        `  <open_id>${botOpenId ?? unknown()}</open_id>`,
        ...(noTransport || (transcript && solo === true)
          ? []
          : [
            '  <routing_rules>',
            `    ${prose('ai.identity.routing_intro')}`,
            `    ${prose('ai.identity.rule_own_part')}`,
            `    ${prose('ai.identity.rule_silent_when_other')}`,
            `    ${prose('ai.identity.rule_no_proactive_pull')}`,
            ...(transcript && !transcriptPromptTeachesSend(cliId) ? [] : [`    ${prose('ai.identity.mention_must')}`]),
            '  </routing_rules>',
          ]),
        '</identity>',
      ]
      : [];
  const whiteboardRouting = (featureOverrides?.whiteboard ?? whiteboardEnabled())
    ? [
      '',
      escapeXmlTagLikeTokens(t(
        transcript ? 'ai.whiteboard.hint_transcript_system' : 'ai.whiteboard.hint_send_system',
        undefined,
        locale,
      )),
    ]
    : [];
  // The multiline rule reads as a peer bullet of usage_send here (the
  // system-prompt path bullets its usage lines); the fenced example that
  // follows stays flush so it renders as that bullet's example. The shared
  // i18n key stays bullet-free so the paragraph-style shell-hints path is
  // unaffected — the `- ` prefix lives only at this composition site.
  // Resolve it only in the send branch: transcript/no-transport never uses it,
  // and the preview's key recorder must not observe speculative text lookups.
  // No-transport: collapse the routing block to just the hidden-context defense.
  // The identity block's routing_rules carry the same @/collaboration semantics
  // and are gated on the SAME flag — see identityBlock above, which keeps the
  // harmless name/open_id and drops only the rules.
  // transcript（自动转发最终回复，三分支中优先级低于 noTransport）：普通回复不再
  // 追加额外的 `botmux send` 命令提示；硬阻碍按 attention 能力与 botmux-send 正文
  // 可用性注入技能指针或完整命令+哨兵兜底。保留 intro、helpers、
  // ask_wait、usage_silence 哨兵、后台任务说明、XPI（非 solo 且开启时）、workflow、防注入与白板。多 bot 协作
  // 怎么用 `botmux send --mention` / `--mention-back` 留在上面的 `<identity>` 块里，
  // 附件、卡片、跨群等用法留在内置 `botmux-send` skill 按需查阅。
  const routingInner = noTransport
    ? [hiddenContextDefense(locale)]
    : transcript
    ? [
      prose('ai.routing.intro_transcript'),
      '',
      prose('ai.routing.usage_helpers'),
      prose('ai.routing.ask_wait'),
      prose('ai.routing.usage_silence'),
      ...humanBlockerKeys.map(key => `- ${prose(key)}`),
      // Follows the sentinel line it relies on (BOTMUX_NOTHING_TO_SEND).
      ...claudeBackgroundTaskNote(cliId, locale).map(escapeXmlTagLikeTokens),
      // XPI governs sends to other bots, which non-solo sessions still make.
      ...(xpiAsHintOn(featureOverrides?.crossPrincipalInterruption) && solo !== true ? [prose('ai.routing.xpi_as_hint')] : []),
      ...(workflowHint ? [escapeXmlTagLikeTokens(workflowHint)] : []),
      hiddenContextDefense(locale),
      ...whiteboardRouting,
    ]
    : [
      prose('ai.routing.intro'),
      '',
      prose('ai.routing.usage_send'),
      ...(() => {
        const [heredocRule, heredocExample] = multilineHeredocLines(locale).map(escapeXmlTagLikeTokens);
        return [`- ${heredocRule}`, heredocExample];
      })(),
      prose('ai.routing.usage_mention_gate'),
      ...humanBlockerKeys.map(key => `- ${prose(key)}`),
      prose('ai.routing.usage_attachments'),
      prose('ai.routing.usage_helpers'),
      prose('ai.routing.ask_wait'),
      prose('ai.routing.usage_silence'),
      escapeXmlTagLikeTokens(feedbackResponseKindHint(locale)),
      ...(xpiAsHintOn(featureOverrides?.crossPrincipalInterruption) ? [prose('ai.routing.xpi_as_hint')] : []),
      // Experimental anti-resend guidance — opt-in via dashboard Settings
      // (dashboard.noVisibleOutputHint). Default OFF ⇒ this block is byte-for-byte
      // the pre-feature baseline. Live-read so a toggle applies to the next session.
      ...(noVisibleOutputHintOn(featureOverrides?.noVisibleOutputHint) ? [prose('ai.routing.no_visible_output_ok')] : []),
      // Workflow discovery — omitted when the machine-wide workflow switch is off.
      ...(workflowHint ? [escapeXmlTagLikeTokens(workflowHint)] : []),
      hiddenContextDefense(locale),
      ...whiteboardRouting,
    ];
  // #4081: the Feishu emphasis line is declared once in the session system
  // prompt for injectsSessionContext CLIs. The former gated
  // `ai.routing.no_local_addresses` line was removed by #4068 (address safety
  // lives in deterministic sanitization now).
  if (!noTransport) {
    routingInner.push(escapeXmlTagLikeTokens(feishuReplyPresentationGuidance(locale)));
  }
  // Trigger-user auth: this session acts with ONE person's credentials, and the
  // token store on disk holds everyone else's. Nothing in the OS stops a curious
  // agent from reading those files today, so the boundary is stated here.
  //
  // This is a behavioral rule, not a security control — it does not survive a
  // determined user or a prompt injection. It exists because the likeliest way
  // these files get read is an agent troubleshooting an auth failure and
  // grepping the data directory, which a clear instruction does prevent.
  const credentialBoundaryBlock = buildManagedLarkToolPromptBlocks(triggerUserAuth, larkToolAppId, locale, noTransport);
  return [
    '<botmux_routing>',
    ...routingInner,
    '</botmux_routing>',
    ...identityBlock,
    ...(credentialBoundaryBlock ? ['', credentialBoundaryBlock] : []),
    ...(leadOnly ? ['', '<lead_only_manager>', escapeXmlTagLikeTokens(t('ai.lead_only.rules', undefined, locale)), '</lead_only_manager>'] : []),
    ...(builtinSkillBlock ? ['', builtinSkillBlock] : []),
  ].join('\n');
}
