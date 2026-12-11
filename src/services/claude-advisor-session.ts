/**
 * Per-session Advisor for Claude Code sessions botmux launches (live-card
 * picker, bots.json `claudeAdvisorButton`).
 *
 * Claude Code's own `/advisor <model>` saves `advisorModel` in the user
 * settings, so every later session on the machine starts with it. The card's
 * choice rides this session's launches only and never touches the settings:
 *  - on  → `--advisor <model>` for that process;
 *  - off → `CLAUDE_CODE_DISABLE_ADVISOR_TOOL=1` in its environment (wins over
 *          the user setting and over the flag);
 *  - no choice → neither, so Claude Code's own default applies.
 * Claude Code reads both at launch only and does not keep them with the
 * conversation, so every launch of the session carries the choice and a change
 * takes effect through an in-place reload (`--resume` keeps the conversation).
 *
 * The flag is in Claude Code's changelog since 2.1.232 and the environment
 * variable since 2.1.300; both were checked on 2.1.331 and 2.1.339. An older or
 * unknown version gets neither: an unknown flag makes the CLI exit at launch.
 */
import { cliVersionAtLeast } from '../core/program-status-gate.js';
import { normalizeClaudeAdvisorButtonModel } from '../im/lark/streaming-card-buttons.js';

export const CLAUDE_ADVISOR_SESSION_MIN_VERSION = '2.1.300';
export const CLAUDE_ADVISOR_DISABLE_ENV_KEY = 'CLAUDE_CODE_DISABLE_ADVISOR_TOOL';

/** What one launch carries. Absent ⇒ Claude Code's own default. */
export type ClaudeAdvisorLaunch = { mode: 'on'; model: string } | { mode: 'off' };

/** The choice saved on the session (`Session.claudeAdvisor`). */
export type ClaudeAdvisorChoice = ClaudeAdvisorLaunch & { setAt: string; setBy?: string };

/** `default`, `off` or `on:<model>`: what a launch carried, comparable across
 *  the saved choice and the worker's report of the process it started. */
export type ClaudeAdvisorLaunchKey = string;

export function claudeAdvisorLaunchKey(launch: ClaudeAdvisorLaunch | undefined): ClaudeAdvisorLaunchKey {
  if (!launch) return 'default';
  return launch.mode === 'off' ? 'off' : `on:${launch.model}`;
}

/** The launch a saved choice asks for; a malformed saved model asks for none. */
export function claudeAdvisorLaunchOf(choice: ClaudeAdvisorChoice | undefined): ClaudeAdvisorLaunch | undefined {
  if (!choice) return undefined;
  if (choice.mode === 'off') return { mode: 'off' };
  const model = normalizeClaudeAdvisorButtonModel(choice.model);
  return model ? { mode: 'on', model } : undefined;
}

export function claudeAdvisorVersionSupported(cliVersion: string | undefined): boolean {
  return cliVersionAtLeast(cliVersion, CLAUDE_ADVISOR_SESSION_MIN_VERSION);
}

/** Exact signatures Claude Code prints when the configured model cannot act
 *  as the Advisor. A bare /advisor/i is deliberately NOT accepted: unrelated
 *  fatal text (e.g. an "advisor subsystem disabled" warning) must not clear the
 *  user's choice. Verified against 2.1.331 / 2.1.339 / 2.1.341. */
const CLAUDE_ADVISOR_REJECTION_PATTERNS = [
  /cannot be used as an advisor/i,
  /does not support the advisor tool/i,
];

export function isExplicitClaudeAdvisorRejection(text: string | undefined | null): boolean {
  if (!text) return false;
  return CLAUDE_ADVISOR_REJECTION_PATTERNS.some(pattern => pattern.test(text));
}

const CLAUDE_ADVISOR_REJECTED_MODEL = /The model\s+"([^"]+)"/i;

/** The rejected model id/alias parsed from an explicit rejection, normalized
 *  the same way a picked model is. Undefined when the wording omits the name. */
export function claudeAdvisorRejectedModel(text: string | undefined | null): string | undefined {
  if (!isExplicitClaudeAdvisorRejection(text)) return undefined;
  const match = text?.match(CLAUDE_ADVISOR_REJECTED_MODEL);
  return match?.[1] ? normalizeClaudeAdvisorButtonModel(match[1]) ?? undefined : undefined;
}

/** The one launch decision: the argv, the CLI environment and the launch
 *  report all come from here, so they cannot disagree. */
export function resolveClaudeAdvisorLaunch(input: {
  launch: ClaudeAdvisorLaunch | undefined;
  adapterId: string | undefined;
  cliVersion: string | undefined;
}): { args: string[]; env: Record<string, string>; key: ClaudeAdvisorLaunchKey } {
  const none = { args: [], env: {}, key: 'default' };
  const launch = input.launch;
  if (!launch || input.adapterId !== 'claude-code' || !claudeAdvisorVersionSupported(input.cliVersion)) return none;
  if (launch.mode === 'off') return { args: [], env: { [CLAUDE_ADVISOR_DISABLE_ENV_KEY]: '1' }, key: 'off' };
  const model = normalizeClaudeAdvisorButtonModel(launch.model);
  return model ? { args: ['--advisor', model], env: {}, key: `on:${model}` } : none;
}
