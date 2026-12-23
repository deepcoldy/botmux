import {
  PLUGIN_MICRO_FEEDBACK_PREFIX,
  PLUGIN_MICRO_FEEDBACK_VERDICTS,
  type PluginMicroFeedbackVerdict,
} from './cognition/types.js';

export {
  PLUGIN_MICRO_FEEDBACK_PREFIX,
  PLUGIN_MICRO_FEEDBACK_VERDICTS,
  type PluginMicroFeedbackVerdict,
};

const VALID_MICRO_FEEDBACK_VERDICTS = new Set<string>(PLUGIN_MICRO_FEEDBACK_VERDICTS);

/**
 * Card-action selectors owned by Botmux itself.
 *
 * Plugins are install-time trusted code, but their cards share the same Lark
 * callback channel as Botmux's own operational controls.  Keeping the core
 * namespace explicit prevents a plugin declaration from shadowing an existing
 * close/restart/repository/dashboard action before the built-in handler sees it.
 *
 * New built-in action families must be added here.  Prefixes intentionally
 * reserve the whole family so a later action in that family is protected too.
 */
const BOTMUX_CARD_ACTION_EXACT = new Set([
  'add',
  'close',
  'disconnect',
  'grant',
  'help',
  'park',
  'restart',
  'resume',
  'stop',
  'takeover',
]);

const BOTMUX_CARD_ACTION_PREFIXES = [
  'adopt_',
  'ask_',
  'board_card_',
  'clean_',
  'cli_runtime_upgrade_',
  'close_',
  'codex_',
  'compact_',
  'completion_',
  'config_',
  'dash_',
  'export_',
  'feedback_',
  'get_',
  'grant_',
  // /g 建群卡片的 dir/mode/submit：会建群、拉机器人、转 owner，必须整族留给内置。
  'group_create_',
  'issue_',
  'open_',
  'overload_',
  'refresh_',
  'relay_',
  'repo_',
  'retry_',
  'set_',
  'session_tag_',
  'skill_',
  'skip_',
  'stop_',
  'suspend_',
  'term_',
  'tmux_',
  'toggle_',
  'tui_',
  'v3_',
  'vc_',
  'voice_',
  'wf_',
  'worktree_',
] as const;

export function isBotmuxCardAction(action: string): boolean {
  return BOTMUX_CARD_ACTION_EXACT.has(action)
    || BOTMUX_CARD_ACTION_PREFIXES.some(prefix => action.startsWith(prefix));
}

/**
 * True for any action under the host-reserved micro-feedback namespace
 * (`botmux.micro_feedback.*`). Kept distinct from `isBotmuxCardAction` so
 * micro-feedback actions are routed strictly via card provenance (fail-closed)
 * and never fall back to Botmux's built-in handler.
 */
export function isPluginMicroFeedbackAction(action: string): boolean {
  return action.startsWith(PLUGIN_MICRO_FEEDBACK_PREFIX);
}

/**
 * Parse a `botmux.micro_feedback.<verdict>` action name into one of the four
 * canonical verdicts. Returns `undefined` for any other action name.
 */
export function parsePluginMicroFeedbackVerdict(action: string): PluginMicroFeedbackVerdict | undefined {
  if (!action.startsWith(PLUGIN_MICRO_FEEDBACK_PREFIX)) return undefined;
  const suffix = action.slice(PLUGIN_MICRO_FEEDBACK_PREFIX.length);
  return VALID_MICRO_FEEDBACK_VERDICTS.has(suffix)
    ? suffix as PluginMicroFeedbackVerdict
    : undefined;
}

/** Reject a plugin prefix whenever its matching set intersects a core or reserved selector. */
export function pluginCardActionSelectorOverlapsBotmux(
  selector: string,
  kind: 'action' | 'prefix',
): boolean {
  if (kind === 'action') return isBotmuxCardAction(selector) || isPluginMicroFeedbackAction(selector);
  if (PLUGIN_MICRO_FEEDBACK_PREFIX.startsWith(selector) || selector.startsWith(PLUGIN_MICRO_FEEDBACK_PREFIX)) {
    return true;
  }
  for (const action of BOTMUX_CARD_ACTION_EXACT) {
    // An exact action overlaps a plugin prefix only when that exact value
    // starts with the prefix. `close.plugin.` does not match exact `close`.
    if (action.startsWith(selector)) return true;
  }
  return BOTMUX_CARD_ACTION_PREFIXES.some(prefix => (
    prefix.startsWith(selector) || selector.startsWith(prefix)
  ));
}
