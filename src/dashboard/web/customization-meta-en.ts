/**
 * English presentation metadata for the customization catalog.
 *
 * The canonical stage / block / fragment labels and injection notes are
 * authored in Chinese in `src/skills/prompt-fragments.ts` (the catalog comment
 * marks `label`/`gateLabel` as zh). The GET /api/customization snapshot serves
 * those canonical strings, so the Dashboard cannot localize them from the
 * dictionary alone. This module provides English render-time overrides keyed by
 * the SAME stable ids the catalog and API already use (`stage.id`,
 * `BLOCK_META` key, `PromptFragmentSpec.key`).
 *
 * Chinese (and any id missing here) falls back to the server-provided value,
 * which keeps the catalog the single source of truth for zh and guarantees a
 * safe fallback when a new fragment is added before its English copy lands.
 *
 * Keep the coverage test (`test/dashboard-schedules-and-customization-i18n.test.ts`)
 * green: it asserts every current catalog id has an English entry.
 */

/** Build a null-prototype lookup map so direct indexing on Object.prototype
 *  keys (`__proto__`, `constructor`, `toString`, `valueOf`, etc.) never hits
 *  inherited properties. */
function nullProtoRecord(entries: Record<string, string>): Record<string, string> {
  return Object.assign(Object.create(null) as Record<string, string>, entries);
}

export const CUSTOMIZATION_BLOCK_LABEL_EN: Record<string, string> = nullProtoRecord({
  routing_system: 'System prompt path · routing rules',
  routing_shell: 'Shell prompt path · prose version of the same rules',
  identity: '<identity> identity and multi-bot ownership',
  available_bots: '<available_bots> collaborator roster',
  attachments: '<attachments> attachment viewing note',
  envelope: 'Plain-text wrapping labels',
  sender_note: '<sender_note> cursor anti-copy note',
  credentials: '<botmux_credentials> credential boundary',
  chat_context: '<chat_context_policy> trusted group-context boundary',
  summary_memory: '<summary_memory> /summary memory file rules',
  group_task: '/g starting a task group',
  whiteboard_block: '<whiteboard> structured whiteboard instructions',
  whiteboard_hints: 'Single-line whiteboard hints',
  followup: '<botmux_reminder> per-turn system reminder',
  xpi_replay: 'Replay note after an XPI suggestion is accepted',
  send_feedback: 'Terminal echo after a successful botmux send',
  wecom_delivery: '<botmux_task> reply delivery method',
  wecom_channel: '<botmux_task> channel and audience',
  wecom_mention: '<botmux_task> bot-to-bot @mentions',
  wecom_attachments: '<botmux_task> attachments',
  wecom_forwarded: '<botmux_task> forwarded group-chat record',
});

export const CUSTOMIZATION_BLOCK_HINT_EN: Record<string, string> = nullProtoRecord({
  routing_system: 'Injected on the first turn via --append-system-prompt for CLIs such as Claude Code / genius / grok (<botmux_routing>)',
  routing_shell: 'Injected with the first-turn prompt for CLIs without a system-prompt flag, such as codex / opencode',
  identity: "The bot's own name / open_id and the in-group collaboration ownership rules",
  available_bots: 'The roster is generated live from group members (read-only); only the copy outside the roster is edited here',
  attachments: 'Shared by the first-turn and per-turn attachment blocks',
  envelope: 'Labels used when attachments/mentions are folded into the body for transcript + solo sessions without an envelope (shared by first and later turns)',
  sender_note: 'Shared by the first turn and every later turn',
  credentials: 'Exclusive to trigger-user CLI auth sessions; first-turn system prompt',
  chat_context: 'Injected with the <chat_context> group name/description block, first turn only',
  summary_memory: 'Shared by the first turn and every later turn',
  group_task: 'First-turn input of a new group session after /g creates a group with a task',
  whiteboard_block: 'Injected on the first turn and every later turn for sessions bound to a whiteboard',
  whiteboard_hints: 'Injected with the first-turn routing hint when whiteboard is on; one each for Shell/system prompt × send/transcript',
  followup: 'One per new message, chosen by delivery channel and mode',
  wecom_delivery: 'Written into the task block by the WeCom gateway each turn; rendered in Chinese by design',
  wecom_channel: 'One per turn, chosen between direct and group chat; rendered in Chinese by design',
  wecom_mention: 'Only in group chats when a mentionable same-machine bot exists locally or the task was relayed by one; rendered in Chinese by design',
  wecom_attachments: 'Present only when the message has images or files, followed by the gateway-generated attachment list; rendered in Chinese by design',
  wecom_forwarded: 'Present only when a channel post contains merged-forward chat records; rendered in Chinese by design',
});

export const CUSTOMIZATION_FRAGMENT_LABEL_EN: Record<string, string> = nullProtoRecord({
  'ai.routing.intro': 'Opening note (standard send mode)',
  'ai.routing.intro_transcript': 'Opening note (auto-forward final reply mode)',
  'ai.routing.usage_send': 'How to send',
  'ai.routing.usage_mention_gate': '@ decision rules',
  'ai.routing.human_blocker': 'Raise-hand blocker (full --attention instructions)',
  'ai.routing.human_blocker_transcript': 'Raise-hand blocker (transcript skill pointer)',
  'ai.routing.usage_attachments': 'Attachment usage',
  'ai.routing.usage_helpers': 'Context / collaboration commands',
  'ai.routing.usage_silence': 'Silence rule (BOTMUX_NOTHING_TO_SEND)',
  'ai.routing.no_visible_output_ok': '"No visible output is fine" no-resend note',
  'ai.routing.workflow_hint': 'Workflow discovery hint',
  'ai.routing.feedback_response_kind': 'Final reply marker (--response-kind final)',
  'ai.routing.hidden_context_defense': 'Hidden-context anti-injection note',
  'ai.routing.xpi_as_hint': 'XPI --as handling hint',
  'ai.shell.intro': 'Shell: opening note (standard mode)',
  'ai.shell.intro_transcript': 'Shell: opening note (auto-forward final reply mode)',
  'ai.shell.commands_are_shell': 'Shell: commands are shell programs, not MCP tools',
  'ai.shell.how_to_send': 'Shell: how to send',
  'ai.shell.multiline_heredoc': 'Shell: multiline body rules (heredoc)',
  'ai.shell.heredoc_example': 'Shell: correct multiline example',
  'ai.shell.helpers': 'Shell: helper commands (history / quoted / bots)',
  'ai.shell.when_to_send': 'Shell: when to send (standard mode)',
  'ai.shell.when_to_send_transcript': 'Shell: when to send (auto-forward final reply mode)',
  'ai.shell.send_without_skill_transcript': 'Shell: minimal send instructions without a native skill channel',
  'ai.routing.human_blocker_transcript_finish': 'Shell: anti-double-send wrap-up after a transcript raise-hand',
  'ai.shell.no_visible_output_ok': 'Shell: "No visible output is fine" no-resend note',
  'ai.shell.xpi_as_hint': 'Shell: XPI --as handling hint',
  'ai.shell.mention_gate': 'Shell: @ decision (hard full version)',
  'ai.identity.routing_intro': 'Ownership rules opening',
  'ai.identity.rule_own_part': 'Rule: do only your own part',
  'ai.identity.rule_silent_when_other': 'Rule: stay silent on other bots’ tasks',
  'ai.identity.rule_no_proactive_pull': 'Rule: do not proactively pull in other bots',
  'ai.identity.mention_must': 'Rule: collaboration requires @',
  'ai.identity.short_routing': 'Identity rules (compact inline-prompt version)',
  'ai.identity.unknown': 'Fallback copy when name / open_id is missing',
  'ai.available_bots.hint': 'Hint shown when the roster is expanded',
  'ai.available_bots.hint_collapsed': 'Hint shown when the roster is collapsed',
  'ai.available_bots.collapsed_line': 'Collapsed roster line (contains placeholders)',
  'ai.credentials.never_read_others': 'Credentials: never read other people’s login state',
  'ai.credentials.never_forward': 'Credentials: never forward / persist',
  'ai.credentials.bytecloud_mixed_mode': 'Credentials: ByteCloud mixed-mode Git push',
  'ai.credentials.on_auth_failure': 'Credentials: Feishu auth-failure handling flow',
  'ai.credentials.on_auth_link': 'Credentials: when stderr already carries an auth link',
  'ai.credentials.turn_speakers': 'Credentials: pick identity per speaker in a multi-speaker turn (BOTMUX_AS)',
  'ai.credentials.on_missing_scope': 'Credentials: missing_scope re-authorization flow',
  'ai.attach.hint': 'View hint on the <attachments> tag',
  'ai.bridge.attachments_label': '“Attachments” label folded into the body',
  'ai.bridge.mentions_label': '“@mentions” label folded into the body',
  'ai.cursor.sender_note': 'cursor: do not copy sender metadata into the reply',
  'ai.chat_context.policy': 'Ungrouped group-name / description claim',
  'ai.summary_memory.intro': 'Memory: path and purpose',
  'ai.summary_memory.read_rule': 'Memory: read first, then reuse conditions',
  'ai.summary_memory.reuse_guard': 'Memory: incomplete conditions are reference only',
  'ai.group_task.intro': 'Kickoff guidance (followed by the user’s original text and source location)',
  'ai.summary_memory.write_guard': 'Memory: do not write files proactively',
  'ai.whiteboard.block_read': 'Whiteboard: read instructions',
  'ai.whiteboard.block_update': 'Whiteboard: update instructions (CAS version)',
  'ai.whiteboard.block_read_lead_only': 'Whiteboard: read instructions (lead-only owner session, no --id)',
  'ai.whiteboard.block_update_lead_only': 'Whiteboard: update instructions (lead-only owner session, no --id)',
  'ai.whiteboard.block_rewrite': 'Whiteboard: merge-rewrite rules',
  'ai.whiteboard.block_cas': 'Whiteboard: CAS conflict handling',
  'ai.whiteboard.block_tail_send': 'Whiteboard: closing safety line (standard send mode)',
  'ai.whiteboard.block_tail_transcript': 'Whiteboard: closing safety line (transcript mode)',
  'ai.whiteboard.block_tail_no_transport': 'Whiteboard: closing safety line (no-transport program session)',
  'ai.whiteboard.hint_send_shell': 'Whiteboard single line: Shell path · send mode',
  'ai.whiteboard.hint_transcript_shell': 'Whiteboard single line: Shell path · transcript mode',
  'ai.whiteboard.hint_send_system': 'Whiteboard single line: system-prompt path · send mode',
  'ai.whiteboard.hint_transcript_system': 'Whiteboard single line: system-prompt path · transcript mode',
  'ai.followup.reminder': 'Per-turn system reminder (default inline version)',
  'ai.followup.feishu_safe_emphasis': 'Feishu-safe emphasis format',
  'ai.followup.reminder_hook': 'Per-turn system reminder (Claude Code Hook injection version)',
  'ai.followup.reminder_no_resend': 'Per-turn system reminder (no-resend version)',
  'ai.followup.reminder_no_transport': 'Per-turn system reminder (no-transport session version)',
  'ai.followup.attention_unsupported': 'Per-turn system reminder (--attention-disabled version)',
  'ai.followup.reminder_runner_auto': 'Per-turn system reminder (runner auto-relay version)',
  'xpi.replay.prompt': 'Prompt to rerun the original task after an XPI suggestion is accepted',
  'ai.send.after_success_hint': 'Echo after the final reply is sent',
  'ai.send.after_success_progress': 'Echo after a progress send (not marked final)',
  'ai.send.after_success_auxiliary': 'Echo after an auxiliary message is sent',
  'ai.send.after_success_unified': 'Unified reply card: progress-updated echo',
  'wecom.task.delivery_auto': 'Reply delivery: automatic gateway reply',
  'wecom.task.delivery_self_send': 'Reply delivery: model sends it itself',
  'wecom.task.channel_private': 'Channel and audience: direct chat',
  'wecom.task.channel_group': 'Channel and audience: group chat',
  'wecom.task.mention_peers': 'Bot-to-bot @: mentionable same-machine bots',
  'wecom.task.mention_relay': 'Bot-to-bot @: mentioned by a same-machine bot',
  'wecom.task.attachments': 'Attachments: images and files',
  'wecom.task.forwarded_chat': 'Channel and audience: forwarded group-chat record',
  'ai.native_gateway.ask_hint': 'Ask hint (native-channel gateway session)',
  'ai.followup.reminder_native_gateway': 'Per-turn system reminder (native gateway version)',
});

export const CUSTOMIZATION_GATE_NOTE_EN: Record<string, string> = nullProtoRecord({
  'ai.routing.intro_transcript': 'Replaces the standard version above only when replyDelivery=transcript (auto-forward final reply)',
  'ai.routing.human_blocker': 'Injected only when the current session supports attention-send; serves as the full fallback under transcript when there is no native skill channel or botmux-send body is unavailable. The same key also applies to the Shell path',
  'ai.routing.human_blocker_transcript': 'Injected only when replyDelivery=transcript, attention-send is supported, and the botmux-send body is available; Doubao does not teach send',
  'ai.routing.no_visible_output_ok': 'Experimental switch: “No visible output” no-resend note (off by default); use the dropdown on the right to force on/off',
  'ai.routing.workflow_hint': 'Injected only when the machine-level Workflow feature switch is on',
  'ai.routing.xpi_as_hint': 'Experimental switch: cross-principal XPI interruption (off by default); forcing on/off also applies to the Shell path',
  'ai.shell.intro_transcript': 'Replaces the standard version above only when replyDelivery=transcript (auto-forward final reply)',
  'ai.shell.when_to_send_transcript': 'Replaces the standard version above only when replyDelivery=transcript (auto-forward final reply)',
  'ai.shell.send_without_skill_transcript': 'Injected only when replyDelivery=transcript and the adapter has no skillsDir/pluginDir (currently Hermes/NCA); Doubao does not teach send',
  'ai.routing.human_blocker_transcript_finish': 'Injected only when replyDelivery=transcript, attention-send is supported, and the full raise-hand instructions are used (no native skill channel or botmux-send body unavailable); the same key also backs the system-prompt skill-disabled fallback',
  'ai.shell.no_visible_output_ok': 'Whether it is injected is controlled by the same-named conditional line on the system-prompt path; this text applies only to the Shell path',
  'ai.shell.xpi_as_hint': 'Whether it is injected is controlled by the XPI conditional line on the system-prompt path; this text applies only to the Shell path',
  'ai.identity.short_routing': 'First-turn identity block for non-system-prompt-path CLIs only; not injected for no-transport, solo, or Doubao auto-forward sessions',
  'ai.available_bots.hint_collapsed': 'When collaborator bots exceed the inline threshold and the roster is collapsed to one line',
  'ai.available_bots.collapsed_line': 'When collaborator bots exceed the inline threshold',
  'ai.credentials.never_read_others': 'Trigger-user auth sessions only',
  'ai.credentials.never_forward': 'Trigger-user auth sessions only',
  'ai.credentials.bytecloud_mixed_mode': 'ByteCloud mixed-mode sessions only',
  'ai.credentials.on_auth_failure': 'Injected only when lark-cli is in triggerUserAuth.tools and the session has no managed Feishu binding',
  'ai.credentials.on_auth_link': 'Injected only when lark-cli is in triggerUserAuth.tools and the session has no managed Feishu binding',
  'ai.credentials.turn_speakers': 'Trigger-user auth sessions only and the turn has multiple speakers',
  'ai.credentials.on_missing_scope': 'Injected only when lark-cli is in triggerUserAuth.tools and the session has no managed Feishu binding',
  'ai.attach.hint': 'Only when the turn has attachments; the same copy is shared by the first turn and later turns',
  'ai.bridge.attachments_label': 'Transcript + solo plain-text mode only (attachments folded into the body); shared by the first and later turns',
  'ai.bridge.mentions_label': 'Transcript + solo plain-text mode only (mentions folded into the body); shared by the first and later turns',
  'ai.cursor.sender_note': 'cursor adapter only and a <sender> tag is present in the turn; shared by the first and later turns',
  'ai.chat_context.policy': 'Injected with <chat_context_policy> only when the session has group name/description context (first turn)',
  'ai.summary_memory.intro': 'Only when the bot has summaryMemory (/summary memory) enabled; shared by the first and later turns',
  'ai.summary_memory.read_rule': 'Only when summaryMemory is enabled',
  'ai.summary_memory.reuse_guard': 'Only when summaryMemory is enabled',
  'ai.group_task.intro': 'First turn of a new group session after /g creates a group with a task',
  'ai.summary_memory.write_guard': 'Only when summaryMemory is enabled',
  'ai.whiteboard.block_read': 'When the whiteboard feature is on and the session is bound to one; shared by the first and later turns',
  'ai.whiteboard.block_update': 'When whiteboard is on and the session is bound to one',
  'ai.whiteboard.block_read_lead_only': 'When whiteboard is on, bound, and this is a lead-only owner session (replaces the generic read instructions)',
  'ai.whiteboard.block_update_lead_only': 'When whiteboard is on, bound, and this is a lead-only owner session (replaces the generic update instructions)',
  'ai.whiteboard.block_rewrite': 'When whiteboard is on and the session is bound to one',
  'ai.whiteboard.block_cas': 'When whiteboard is on and the session is bound to one',
  'ai.whiteboard.block_tail_send': 'When whiteboard is on and the session is bound to one',
  'ai.whiteboard.block_tail_transcript': 'When whiteboard is on, bound, and replyDelivery=transcript',
  'ai.whiteboard.block_tail_no_transport': 'When whiteboard is on, bound, and the session has no transport (HTTP/apiOnly)',
  'ai.whiteboard.hint_send_shell': 'Injected with the first-turn Shell hint when whiteboard is on',
  'ai.whiteboard.hint_transcript_shell': 'Whiteboard on + transcript; first-turn Shell hint',
  'ai.whiteboard.hint_send_system': 'Injected with the first-turn system-prompt hint when whiteboard is on',
  'ai.whiteboard.hint_transcript_system': 'Whiteboard on + transcript; first-turn system-prompt hint',
  'ai.followup.reminder_hook': 'Hook mode only: the reminder is delivered out-of-band via system-reminder and uses descriptive wording',
  'ai.followup.reminder_no_resend': 'Replaces the default version when the “no visible output resend guard” experiment is on; the dropdown can also force on/off',
  'ai.followup.reminder_no_transport': 'No-transport sessions only (HTTP virtual sessions / apiOnly bots)',
  'ai.followup.attention_unsupported': 'Injected only when the current turn does not support attention-send; overrides the earlier always-on raise-hand guidance; no-transport uses the dedicated reminder above',
  'ai.followup.reminder_runner_auto': 'For sessions where the dsh official JSON-RPC runner captures and relays the final reply automatically: keep the unrelated-message silence sentinel and drop the mandatory botmux send',
  'xpi.replay.prompt': 'When the initiator confirms an XPI suggestion and the original task is re-executed',
  'ai.send.after_success_unified': 'Only when the turn uses the unified reply card and the send kind is progress',
  'wecom.task.delivery_auto': 'Present every turn when the final-reply delivery is transcript: the gateway replies automatically',
  'wecom.task.delivery_self_send': 'Present every turn when the final-reply delivery is send (default except Doubao): the model sends progress and final replies via botmux send',
  'wecom.task.channel_private': 'Direct-chat message',
  'wecom.task.channel_group': 'Group-chat message; replies go back to the group',
  'wecom.task.mention_peers': 'When the group has mentionable same-machine bots locally; the gateway writes their names up front',
  'wecom.task.mention_relay': 'When a same-machine bot @-mentions this bot in the group and relays the task; the gateway writes who @-mentioned it up front',
  'wecom.task.attachments': 'When the message has images or files (direct send, or inline/mixed in a group, or quoted), followed by the attachment list',
  'wecom.task.forwarded_chat': 'When a channel post contains merged-forward chat records; the body is wrapped in <forwarded_chat_record>',
  'ai.native_gateway.ask_hint': 'Only for the dedicated core of a native IM channel gateway and when the CLI does not take over asking via a hook: system-prompt CLIs get it in the system prompt, other CLIs in the first-turn prompt',
  'ai.followup.reminder_native_gateway': 'Only for the dedicated core of a native IM channel gateway: replaces the no-transport session reminder',
});

/** English titles for the preview channels produced by
 *  `src/dashboard/customization-preview.ts`. Keyed by the canonical zh title
 *  because one stable channel id can carry variant titles (`system-prompt`
 *  differs by CLI, `opening-pty`/`followup-pty` differ by hookMode). */
export const CUSTOMIZATION_CHANNEL_TITLE_EN: Record<string, string> = nullProtoRecord({
  'botmux send · 成功后的终端提示': 'botmux send · terminal echo after success',
  '--append-system-prompt · 系统规则': '--append-system-prompt · system rules',
  'CLI 系统提示参数 · 系统规则': 'CLI system-prompt flag · system rules',
  'MojoBackend.decorate · 每轮前置提示': 'MojoBackend.decorate · per-turn preamble',
  '企业微信网关 · <botmux_task> 可信说明': 'WeCom gateway · trusted <botmux_task> note',
  'UserPromptSubmit Hook · additionalContext（终端不可见）': 'UserPromptSubmit Hook · additionalContext (invisible in terminal)',
  'PTY · 用户原文与稳定上下文': 'PTY · user text and stable context',
  'PTY · 首轮完整内联输入': 'PTY · first-turn full inline input',
  'PTY · 本轮完整内联输入': 'PTY · this-turn full inline input',
});

/** WeCom-specific stage blurbs (the stage labels are identical to Feishu). */
export const CUSTOMIZATION_WECOM_STAGE_BLURB_EN: Record<string, string> = nullProtoRecord({
  new: 'First turn of a WeCom session: the note the gateway writes into <botmux_task>, plus the system prompt / first-turn fragments injected by the dedicated core.',
  followup: 'Each later message in a WeCom session: the per-turn note attached by the gateway, plus core-injected Per-Turn reminders, whiteboard, and more.',
});

/** English display descriptions for the nine built-in skills. The canonical
 *  descriptions live in each SKILL.md frontmatter (Chinese) and are served via
 *  `frontmatterDescription`; the editable body is never translated here. */
export const CUSTOMIZATION_SKILL_DESCRIPTION_EN: Record<string, string> = nullProtoRecord({
  'botmux-chat-rename': 'Rename the current Feishu/Lark group during the conversation. Triggered when the user explicitly asks to rename the group, or when the AI judges the group goal/key phase has clearly changed and the name should sync. Only renames the group of the current session; the renaming bot must be in the group.',
  'botmux-session-rename': 'Rename the current task/botmux session when the user explicitly asks, or when the task enters a new phase and the existing title is no longer accurate. Changes the botmux/Dashboard session title, not the Feishu group or topic name.',
  'botmux-schedule': 'Create and manage scheduled reminders in the current Feishu/Lark topic (botmux schedule: add/list/pause/resume/remove). Handles “every day at X”, “weekly on <day>” (also “every Monday”), “monthly on the Nth”, “in N minutes/hours”, “tomorrow at X”, “remind me”, “recurring”, “reminder”, “crontab”. At due time the daemon resumes per the task’s execution location; regular reports default to group top-level; --until-done follow-ups created in the current topic keep the topic. For remote agents in the cloud use superpowers:schedule; for a loop in the current session use loop.',
  'botmux-history': 'When the current task lacks context, look back on the current Agent session’s Feishu and available Dashboard records. Topic scope is the current topic; ordinary group chat-scope sessions cover the whole group. Use --scope ambient for group context outside a thread. session-id is inferred inside the CLI.',
  'botmux-quoted': 'When the prompt starts with `[用户引用了消息 用 botmux quoted om_xxx 查看]`, read the quoted message on demand. Use for any message id (e.g. from botmux history cards/images): fetch full text, download attachments, --raw for the original card JSON.',
  'botmux-send': 'Send messages, attachments and cards to Feishu, including cross-group sends and @mentions; use --diff after editing a doc to show changes. Raise a hand with --attention when a hard blocker needs a human.',
  'botmux-bots': 'List collaborator bots (the roster). Defaults to bots in the current Feishu group (capability tags, team role, reliable @-ability); --scope team lists same-team opted-in agents across machines for expertise discovery; create-group --team and bots invite --bot can add them. Use when naming a collaborator, handing off, or when the user asks to “pull a group/bots in”.',
  'botmux-handoff': 'Hand the current task to another bot on the team for multi-bot relay. Triggered after you finish your part and another bot should take the next step, or the user says “give to X / let X take over / @bot continue / next step”. A single-goal handoff stays in the current topic by default (no new topic); use botmux-bots first to pick the target, then send the structured handoff.',
  'botmux-orchestrate': 'Long-running multi-bot project orchestration. Only when the task needs multiple bots dividing work + a persistent goal group/multi-topic coordination and progress board + a main bot summarizing and accepting (e.g. parallel coder/reviewer groups). For a bounded DAG that runs once and yields one deliverable use botmux-workflow; handing one next step to one bot must use botmux-handoff in the current topic. Also triggered by explicit botmux orchestrate / goal supervise / dispatch.',
});

/** Return the English override for `id`, or `zh` when the UI is not English
 *  or no own-property override exists. */
export function customizationMetaText(
  map: Record<string, string>,
  id: string,
  zh: string,
  locale: string,
): string {
  if (locale !== 'en') return zh;
  return Object.hasOwn(map, id) ? (map[id] ?? zh) : zh;
}
