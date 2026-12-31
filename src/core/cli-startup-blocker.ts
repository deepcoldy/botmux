/**
 * Recognize screens on which a freshly spawned CLI is waiting for a HUMAN
 * before it will open its composer: folder-trust confirmation, sign-in,
 * update/terms acceptance. Botmux cannot answer these from Lark, and a CLI
 * stuck on one never reaches its readyPattern — until now the only visible
 * symptom was a generic "transcript never showed this turn" notice.
 *
 * Pure: the worker passes its authoritative viewport text while the CLI is
 * still in its startup window and has never been input-ready, and turns a hit
 * into a specific thread notice (and holds queued input so it is never typed
 * into the dialog). Each rule needs the dialog's own option / status lines,
 * anchored at the start of a line (see dialogLine), usually together with its
 * question — prose that merely quotes the dialog does not match.
 *
 * Rules are keyed by exact on-screen text of a known build. When a CLI changes
 * its wording the rule simply stops matching and the worker falls back to the
 * generic "never became input-ready" wording — never a wrong specific claim.
 */

import { stripAnsiScreenText } from '../utils/idle-detector.js';

export type CliStartupBlockerKind = 'folder_trust' | 'folder_restricted' | 'login' | 'update' | 'terms' | 'api_key' | 'permission_mode';

export interface CliStartupBlocker {
  kind: CliStartupBlockerKind;
  /** Stable id of the rule that matched (logs / tests). */
  rule: string;
  /** Folder the trust question is about, when the dialog shows one. */
  folder?: string;
}

interface StartupBlockerRule {
  rule: string;
  kind: CliStartupBlockerKind;
  /** Rules with identical wording must be disambiguated by the actual CLI.
   *  When present, a missing or different cliId skips the rule. */
  cliIds?: readonly string[];
  /** Every pattern must match somewhere on the screen. */
  all: readonly RegExp[];
  /** Pattern whose line is followed by the folder path, when shown. */
  folderAfter?: RegExp;
}

/** One of the dialog's OWN lines (an option or status line): the text must
 *  start the line, after at most a box border, a selection marker and a list
 *  number. Prose that quotes the same words mid-sentence does not count. */
function dialogLine(text: string): RegExp {
  // `[ \t]`, never `\s`: the prefix must not run across a line break.
  return new RegExp(String.raw`^[ \t│┃]*(?:[❯›●○◉][ \t]*)?(?:\d+[.)][ \t]*)?` + text, 'm');
}

/**
 * The "Opening will not change saved trust." assurance line. Word gaps are
 * `\s+` (not single spaces) because narrow terminals wrap the sentence:
 * measured on codex 0.177.4 at 80 columns the break is before "trust.", at
 * 40 columns after "Opening". A literal-space match silently failed both the
 * send-authorisation and the blocker card on common narrow viewports.
 */
const CODEX_RESTRICTED_TRUST_ASSURANCE = /Opening\s+will\s+not\s+change\s+saved\s+trust\./;

const RULES: readonly StartupBlockerRule[] = [
  {
    // Grok Build ≥1.0.64 (captured on 1.0.67 / 1.0.70):
    //   Do you trust the contents of this directory?
    //   /root/ec-apply-access
    //   Grok Build may run or modify contents in this directory,
    //   posing security risks.
    //   Yes, proceed   y
    //   No, quit       n
    rule: 'grok-folder-trust',
    kind: 'folder_trust',
    all: [
      /Do you trust the contents of this directory\?/,
      dialogLine(String.raw`Yes, proceed\b`),
      dialogLine(String.raw`No, quit\b`),
    ],
    folderAfter: /Do you trust the contents of this directory\?/,
  },
  {
    // Claude Code and its Claude-family forks (Seed / Genius / Relay, all built
    // via createClaudeFamilyAdapter). Newer builds use "Trust this folder?"
    // (including the session-only $HOME form) instead of "Quick safety check".
    // Antigravity shares the newer wording, so rule order is not an identity
    // signal: cliIds (and a missing-id refusal) keeps both attributions exact.
    rule: 'claude-folder-trust',
    kind: 'folder_trust',
    cliIds: ['claude-code', 'seed', 'genius', 'relay'],
    all: [/(?:Quick safety check: Is this a project you created or one you trust\?|Trust this folder\?)/, dialogLine('Yes, I trust this folder')],
  },
  {
    // Antigravity agy 1.4.6 (binary strings).
    rule: 'antigravity-folder-trust',
    kind: 'folder_trust',
    cliIds: ['antigravity'],
    all: [/Trust this folder\?/, dialogLine('Yes, I trust this folder')],
  },
  {
    // Cursor Agent 2026.09 (binary strings; Botmux passes --trust).
    rule: 'cursor-workspace-trust',
    kind: 'folder_trust',
    all: [dialogLine('Workspace Trust Required'), dialogLine('Trust this workspace')],
  },
  {
    // TraeX / CoCo 0.211 and Codex ≥0.156 (binary strings). Same codex_core
    // dialog family; the worker auto-accepts "Yes, continue" / "Trust and continue".
    rule: 'codex-family-folder-trust',
    kind: 'folder_trust',
    all: [/Do you trust the contents of this directory\?/, dialogLine('(?:Yes, continue|Trust and continue)')],
  },
  {
    // Codex ≥0.177 when the active config explicitly denies the cwd/git root
    // (the cwd-trust override is withheld). The default row opens the folder
    // RESTRICTED and never changes saved trust; the worker auto-presses it. This
    // rule is only the backstop card if that deferred Enter is ever dropped.
    rule: 'codex-folder-access-restricted',
    kind: 'folder_restricted',
    all: [
      /^[ \t]*Folder access[ \t]*$/m,
      dialogLine(String.raw`Open restricted`),
      CODEX_RESTRICTED_TRUST_ASSURANCE,
    ],
  },
  {
    // Pi 1.3.0, only when the project carries its own .pi config (binary strings).
    rule: 'pi-project-trust',
    kind: 'folder_trust',
    all: [/Trust project folder\?/, dialogLine('Do not trust')],
  },
  {
    // Grok Build 1.0.70 device sign-in (no auth.json / expired session).
    rule: 'grok-browser-sign-in',
    kind: 'login',
    all: [
      dialogLine(String.raw`Approve in your browser to finish signing in\.`),
      dialogLine('Waiting for approval'),
    ],
  },
  {
    // Claude Code 2.1.310 (binary strings).
    rule: 'claude-login-method',
    kind: 'login',
    all: [dialogLine('Select login method:'), dialogLine('Claude account with subscription')],
  },
  {
    // Antigravity agy 1.6.6 (captured with expired credentials / network
    // failure): the startup sign-in page shares "Select login method:" with
    // Claude, so the CLI id plus agy's own title/options disambiguate it.
    rule: 'antigravity-login',
    kind: 'login',
    cliIds: ['antigravity'],
    all: [
      /(?:Welcome to the Antigravity CLI\.|currently not signed in\.)/,
      dialogLine('Select login method:'),
      /^[ \t│┃]*(?:[❯›●○◉>][ \t]*)?(?:\d+[.)][ \t]*)?(?:Continue with Google|Use enterprise SSO)[ \t]*$/m,
    ],
  },
  {
    // Codex 0.162 (binary strings).
    rule: 'codex-sign-in',
    kind: 'login',
    all: [dialogLine('Sign in with ChatGPT'), dialogLine('Provide your own API key')],
  },
  {
    // TraeX / CoCo 0.211 (binary strings): "Sign in with a Personal Access
    // Token". 0.213.1 (captured): "Sign in to use TRAE CLI" over the options
    // "1. Company Employee" / "2. Enterprise User — Sign in with email, a
    // custom domain, or a PAT" and "Press Enter to continue" — Enter starts a
    // login, so a queued prompt must never be typed into it.
    rule: 'traex-sign-in',
    kind: 'login',
    all: [
      dialogLine('Welcome to TRAE CLI'),
      dialogLine(String.raw`Sign in with (?:a Personal Access Token|email, a custom domain, or a PAT)`),
    ],
  },
  {
    // Cursor Agent: any key starts a browser login, so never type into it.
    rule: 'cursor-press-any-key-login',
    kind: 'login',
    all: [dialogLine(String.raw`Press any key to log in\.\.\.`)],
  },
  {
    // Kimi Code 0.31 pre-TUI update picker; Enter installs and exits.
    rule: 'kimi-update-picker',
    kind: 'update',
    all: [dialogLine('Kimi Code Update Available'), dialogLine('Install update now'), dialogLine('Continue with current version')],
  },
  {
    // Codex / TraeX startup update prompt (binary strings).
    rule: 'codex-family-update-prompt',
    kind: 'update',
    all: [/Update available!/, dialogLine('Skip until next version')],
  },
  {
    // OpenCode 2.5.1 的升级说明会盖在已渲染的输入框上，宽屏下页脚仍可能可见。
    rule: 'opencode2-release-highlights',
    kind: 'update',
    all: [dialogLine(String.raw`What's new in \d+\.\d+\.\d+[ \t]+esc\b`), dialogLine(String.raw`ok[ \t]+enter\b`)],
  },
  {
    // MTR 0.4 (opencode fork) modal update dialog (binary strings).
    rule: 'mtr-update-dialog',
    kind: 'update',
    all: [dialogLine(String.raw`A new release v\S+ is available\.`), /Would you like to update now\?/],
  },
  {
    // Claude Code 2.1.310 (captured): the first start that finds an
    // ANTHROPIC_API_KEY it has neither approved nor rejected asks about it, and
    // runs no SessionStart hook until someone answers. Which key Claude then
    // authenticates with is the user's call, so Botmux never answers it.
    rule: 'claude-custom-api-key',
    kind: 'api_key',
    all: [
      /Detected a custom API key in your environment/,
      /Do you want to use this API key\?/,
      dialogLine(String.raw`No \(recommended\)`),
    ],
  },
  {
    // Claude Code 2.1.310 (captured): offered once per config dir to a session
    // started with bypass permissions — every Botmux spawn. Its default option
    // rewrites the user's default permission mode, so it must never be answered
    // by a queued message's Enter.
    rule: 'claude-auto-mode-default-offer',
    kind: 'permission_mode',
    all: [
      /Make auto mode your default permission mode\?/,
      dialogLine('Yes, set auto mode as my default permission mode'),
      dialogLine('No, keep '),
    ],
  },
  {
    // Claude Code bypass-permissions acceptance (2.1.310 binary strings); the
    // adapter pre-answers it, this reports a build where that stopped working.
    rule: 'claude-bypass-permissions-accept',
    kind: 'terms',
    all: [/Bypass Permissions mode/, dialogLine('Yes, I accept')],
  },
];

const PATH_LINE = /^\s*((?:~|\/|[A-Za-z]:[\\/])[^\s].*?)\s*$/;

function folderAfter(screen: string, anchor: RegExp): string | undefined {
  const lines = screen.split(/\r?\n/);
  const at = lines.findIndex(line => anchor.test(line));
  if (at < 0) return undefined;
  for (const line of lines.slice(at + 1, at + 4)) {
    if (!line.trim()) continue;
    const m = PATH_LINE.exec(line);
    return m ? m[1] : undefined;
  }
  return undefined;
}

export function detectCliStartupBlocker(rawScreen: string, cliId?: string): CliStartupBlocker | null {
  // The default tmux backend captures with `capture-pane -e`: every line can
  // open with SGR colour codes, which would break the line-start anchors and
  // can split a phrase. Rules see the rendered text only.
  const screen = stripAnsiScreenText(rawScreen ?? '');
  if (!screen) return null;
  for (const rule of RULES) {
    if (rule.cliIds && (!cliId || !rule.cliIds.includes(cliId))) continue;
    if (!rule.all.every(pattern => pattern.test(screen))) continue;
    const folder = rule.folderAfter ? folderAfter(screen, rule.folderAfter) : undefined;
    return { kind: rule.kind, rule: rule.rule, ...(folder ? { folder } : {}) };
  }
  return null;
}

/**
 * Codex ≥0.177 "Folder access" gate shown when the active config has an
 * explicit `trust_level = "untrusted"` for the exact cwd or its git root
 * (captured on standalone codex 0.177.4; the same screen is reachable from
 * the PR's denial guard, which deliberately does not inject a trusted `-c`).
 *
 * Its highlighted default row is `1. Open restricted`, and the screen states
 * "Opening will not change saved trust." Enter therefore opens the folder with
 * project config/hooks/exec policies disabled WITHOUT granting trust — the safe
 * opposite of the older "Trust and continue" dialog, whose Enter persists a
 * grant. Botmux auto-selects this default so an explicit denial still yields a
 * working restricted session instead of stranding the first turn on a modal
 * that no detector recognised.
 *
 * Deliberately keyed on both the title and the unique option line: the older
 * codex-family trust dialog also carries a "Folder access" title (see the
 * traex-0.213 fixture) but offers "Yes, continue", not "Open restricted".
 */
const CODEX_RESTRICTED_GATE_OPTION = dialogLine(String.raw`Open restricted`);

/** The gate's anchored option row alone (any list position / highlight). The
 * PTY stream can split a frame across chunks, so the live auto-accept uses
 * this only as a coarse arming trigger; the actual Enter is authorised later by
 * {@link codexRestrictedGateReadyToConfirm} on the authoritative viewport. */
export function codexRestrictedGateOptionPresent(rawScreen: string): boolean {
  return CODEX_RESTRICTED_GATE_OPTION.test(stripAnsiScreenText(rawScreen ?? ''));
}

export function isCodexRestrictedFolderGateScreen(rawScreen: string): boolean {
  const screen = stripAnsiScreenText(rawScreen ?? '');
  if (!screen) return false;
  return /^[ \t]*Folder access[ \t]*$/m.test(screen)
    && CODEX_RESTRICTED_GATE_OPTION.test(screen);
}

/** The highlighted default row of the real gate: a selection marker followed
 * by option `1. Open restricted`. Matching an unhighlighted `2. Open
 * restricted` is unsafe — Enter would confirm whichever row IS highlighted
 * (e.g. `1. Trust and continue`) and grant trust. */
const CODEX_RESTRICTED_DEFAULT_ROW = /^[ \t│┃]*[❯›●○◉][ \t]*1[.)][ \t]*Open restricted\b/m;

/**
 * Send-time authorisation for the deferred Enter: the authoritative viewport
 * must still show the complete restricted gate with "Open restricted" as the
 * highlighted default and the "does not change saved trust" assurance. This is
 * re-checked immediately before the key is sent so a human who moved off the
 * gate inside the 400 ms window (or a non-gate menu that merely quotes the
 * label) never receives a stray Enter.
 */
export function codexRestrictedGateReadyToConfirm(rawScreen: string): boolean {
  const screen = stripAnsiScreenText(rawScreen ?? '');
  if (!screen) return false;
  return /^[ \t]*Folder access[ \t]*$/m.test(screen)
    && CODEX_RESTRICTED_DEFAULT_ROW.test(screen)
    && CODEX_RESTRICTED_TRUST_ASSURANCE.test(screen);
}

/** Identity of a blocker for "notify once" bookkeeping. */
export function startupBlockerKey(blocker: CliStartupBlocker): string {
  return `${blocker.kind}:${blocker.folder ?? ''}`;
}

/** Sign-in / API-key wording and credential-shaped values, matched anywhere
 *  on the screen. Deliberately broad and OUTBOUND-ONLY: it decides whether a
 *  screen's text may leave the terminal (a stuck card's screen tail, a submit
 *  notice), never whether input is held — a false positive only drops a tail.
 *  Wording from the shipped binaries (strings):
 *   - Claude Code 2.1.318 OAuth: "Browser didn't open? Use the url below to
 *     sign in", "Paste code here if prompted >"
 *   - Codex 0.164.0: "Finish signing in via your browser", "If your browser
 *     did not open, navigate to this URL to authenticate:", "Paste or type
 *     your API key below", device code: "Follow these steps to sign in with
 *     ChatGPT using device code authorization:", "2. Enter this one-time code" */
const CREDENTIAL_SCREEN_TEXT = new RegExp([
  String.raw`Use the url below to sign in`,
  String.raw`Paste code here`,
  String.raw`Finish signing in via your browser`,
  String.raw`navigate to this URL to authenticate`,
  String.raw`one-time code`,
  String.raw`device code`,
  String.raw`Paste or type your API key`,
  // OAuth / PKCE query parameters of a sign-in link.
  String.raw`[?&](?:state|code_challenge|code)=`,
  // Key-shaped values and "api key: …" / "api_key=…" assignments.
  String.raw`\bsk-[A-Za-z0-9_-]{8,}`,
  String.raw`api[_ -]?key\s*[:=]`,
].join('|'), 'i');

/** Whether a screen may show a sign-in link, a device / one-time code or an
 *  API key: a recognised login / API-key startup dialog, or any credential
 *  wording / value (CREDENTIAL_SCREEN_TEXT). Its text must not be forwarded. */
export function screenMayShowCredential(rawScreen: string): boolean {
  const kind = detectCliStartupBlocker(rawScreen)?.kind;
  if (kind === 'login' || kind === 'api_key') return true;
  return CREDENTIAL_SCREEN_TEXT.test(stripAnsiScreenText(rawScreen ?? ''));
}
