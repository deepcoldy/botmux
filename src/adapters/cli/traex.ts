import { CLI_MODEL_CHOICES } from './model-choices.js';
import { resolveCommand } from './registry.js';
import { BOTMUX_SHELL_HINTS } from './shared-hints.js';
import { wrapBracketedPaste } from './tui-input.js';
import { detectModelsViaExec, parseDebugModelsJson, detectModelCapabilitiesViaExec } from './model-catalog-json.js';
import type { CliAdapter, CliLaunchNotice, PtyHandle, StructuredBridgeSpec, WriteInputContext } from './types.js';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import {
  bindTraexSessionFromCorrelatedInput,
  traexTerminalIdentityGeneration,
  traexTerminalInputBlocked,
} from '../../services/traex-terminal-session.js';
import { traeCliStatePath, traeConfigPath, traeHome, traeHomeFor, traeInstallationIdPath, traeSandboxPluginsPath, traeSessionsRoot, traeHistoryPath } from '../../services/traex-paths.js';
import { watchNativeSessionIndex } from '../../services/native-session-index.js';
import {
  resolveTraexResumeSessionId,
  createTraexHistoryDeltaCursor,
  traexHistorySize,
  findTraexRolloutSetByPid,
  traexHistorySidIsOwned,
  drainTraexRollout,
  findTraexRolloutByPid,
  findTraexRolloutBySessionId,
  traexSessionIdFromRolloutPath,
  readTraexThreadDetails,
  readTraexThreadIndex,
  traexRolloutUserInputs,
} from '../../services/traex-transcript.js';
import { discoverRolloutSessions } from '../../services/resumable-session-discovery.js';
import { delay } from '../../utils/timing.js';
import { stripAnsiScreenText } from '../../utils/idle-detector.js';
import { traexPendingAsyncQuestionVisible, traexQuestionFlowVisible } from '../../utils/traex-question-page.js';
import {
  traexModelPickerPage,
  traexRestoredComposerReady,
  traexSessionRenameSurface,
  traexViewportFooterBusy,
  traexCurrentActivityRows,
  traexCurrentFooterState,
  traexCapacityQueueVisible,
  TRAEX_SPINNER_FRAMES,
  TRAEX_SPINNER_LABELS,
  TRAEX_CONTEXT_PERCENT_SOURCE,
  TRAEX_CONTEXT_READY_METER_SOURCE,
} from './traex-footer.js';
export { TRAEX_SPINNER_LABELS, traexCapacityQueueVisible } from './traex-footer.js';
import { probeTraexHookTrustSupport, TRAEX_HOOK_TRUST_FLAG, TRAEX_HOOK_TRUST_MIN_VERSION, TRAEX_PROGRAM_STATUS_MIN_VERSION } from './traex-version.js';
import { codexCwdTrustOverrideArgs } from './codex-family-trust.js';
import { codexFamilyGuestGuardArgs } from './codex-family-guest-guard.js';

/**
 * TRAE CLI (a.k.a. traex / traecli) adapter.
 *
 * TRAE is a Codex-family CLI — it shares the same bracketed-paste input
 * protocol, `--dangerously-bypass-approvals-and-sandbox` / `--no-alt-screen`
 * flags, `resume <uuid>` subcommand, and `›` prompt marker.
 *
 * The important difference from the upstream Codex adapter:
 *   - Data lives under ~/.trae (not ~/.codex), configurable via TRAE_HOME.
 *   - There is no global history.jsonl. Submit verification uses the threads
 *     SQLite table as the authoritative session/path index, then requires an
 *     exact role=user record in that rollout's post-submit byte delta.
 *   - Skills are installed into ~/.trae/skills.
 */

// -------------------------------------------------------------------------

/**
 * TRAE/Codex sanitizes the environment inherited by model shell tools. Goal
 * mode is file-backed, so the agent must receive these non-secret path vars or
 * commands such as `cat $BOTMUX_GOAL_PATH` collapse to an empty argument and
 * can hang on stdin. Forward only the goal contract, not the full worker env.
 */
const TRAEX_GOAL_ENV_KEYS = [
  'BOTMUX_GOAL_PATH',
  'BOTMUX_GOAL_INPUTS_PATH',
  'BOTMUX_GOAL_OUTPUT_DIR',
  'BOTMUX_GOAL_MANIFEST_PATH',
  'BOTMUX_GOAL_ATTEMPT_DIR',
  'BOTMUX_V3_GOAL',
] as const;

function goalEnvConfigArgs(env: NodeJS.ProcessEnv = process.env): string[] {
  const args: string[] = [];
  for (const key of TRAEX_GOAL_ENV_KEYS) {
    const value = env[key];
    if (value === undefined) continue;
    args.push('-c', `shell_environment_policy.set.${key}=${JSON.stringify(value)}`);
  }
  return args;
}

/**
 * First-run "Legacy TRAE CLI data detected → migrate?" done-markers at the
 * ~/.trae ROOT. traecli treats a marker's mere EXISTENCE (content/mode
 * irrelevant — verified with a 0-byte `chmod 444` file) as "migration already
 * done" and skips the interactive prompt. Under the file sandbox the migration
 * SOURCE ~/.cache/coco is visible (baseline rw bind) but ~/.trae root is not, so
 * without these the TUI wedges on a prompt no human can answer in goal mode.
 *
 * Exposed READ-ONLY (via sandboxReadonlyPaths → fs-policy readonlyRoots), NOT by
 * widening authPaths to the whole ~/.trae: that root also holds hooks/ plugins/
 * skills/ traecli.toml and authPaths compile to readWrite, which would let a
 * chat-driven sandbox mutate shared hook/plugin code other bots execute.
 *
 *  · .coco-rollouts-migrated  → gates the "recent SESSIONS" prompt (the wedge)
 *  · .coco-migrated           → gates the config-migration prompt (defence in depth)
 * Both are dirt-cheap read-only single-file binds; a marker absent on this host is
 * dropped by the worker's existence filter (keepExisting) so it can't cause a bind
 * FAILURE — but note that is not the same as "goal-mode is fine": if the migration
 * SOURCE (~/.cache/coco) exists while the marker is genuinely missing, the prompt
 * legitimately fires. In practice the markers are written host-side once migration
 * has run (the normal fleet state); this bind just makes that host truth visible
 * through the sandbox instead of hidden behind the ~/.trae/cli-only carve-out.
 *
 * The markers sit at the TRAE data root, so a bot with its own TRAE_HOME has
 * them there. The default-root copies stay listed too (zero-byte read-only
 * files): which root a given traecli release consults was not observable
 * locally, and exposing both keeps the default-home behaviour unchanged.
 */
const TRAE_MIGRATION_DONE_MARKER_NAMES = ['.coco-rollouts-migrated', '.coco-migrated'] as const;

export function traeMigrationDoneMarkers(env: NodeJS.ProcessEnv = process.env): string[] {
  const roots = [...new Set([join(homedir(), '.trae'), traeHomeFor(env)])];
  return roots.flatMap(root => TRAE_MIGRATION_DONE_MARKER_NAMES.map(name => join(root, name)));
}

/**
 * TraeX active-turn busy marker. Every anchor below is extracted verbatim
 * from the traex binary's compiled-in TUI string tables and verified across
 * all 9 local releases (0.201.1-alpha.5 … 0.201.2-alpha.2, both `traex` and
 * `traex-code-mode-host`):
 *
 *  - Spinner frames: the contiguous string "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏"
 *    (braille rotation compiled into every release).
 *  - Spinner label set 1 (thinking/working rotation): "Thinking longer…",
 *    "Deep in thought…", "Almost there…", "Running command…",
 *    "Command in flight…", "Chugging along…", "Finishing up…", "Executing…",
 *    "Hang tight…", "Waiting for response…", "Any second now…",
 *    "Poking the model…", "On its way…", "Shh, it's thinking…",
 *    "Thinking…", "Reasoning through it…", "Mulling it over…",
 *    "Pondering…", "Working it out…", "Piecing it together…".
 *  - Spinner label set 2 (approval/working/queue): "Reviewing approval
 *    request", "Working…", "Working on it…", "Queued for capacity",
 *    "Queued for next turn".
 *  - Standalone queue notice: "Too many requests right now. You're in the
 *    queue."
 *
 * Older local releases had deleted Codex's "esc to interrupt" footer, but
 * TraeX 0.207.x renders it again while a turn is active. Keep it line-anchored
 * with the standalone queue states so quoted prose does not become busy proof.
 * A live TraeX 0.201.6 turn also renders an `esc to interrupt` activity
 * footer while retaining the visible composer and context bar. Raw PTY and
 * 100ms screen captures verified seven rotating glyphs and ordinary activity
 * labels as well as PreToolUse/PostToolUse/UserPromptSubmit hook-runner rows.
 * TraeX 0.209.1 (tmux capture) renders the capacity queue in the same shape:
 * "◆ Queued for capacity (1s • esc to interrupt)" followed by an indented
 * "└ Too many requests right now. …" child row — neither is caught by the
 * line-start-anchored queue arms, so the activity-row arm must cover it.
 *
 * Four branches:
 *  1. Spinner-anchored labels: "<braille frame><space><label>". The frame
 *     never appears in transcript prose, so assistant output like
 *     "Working… on the fix" cannot revive a completed card. Covers the
 *     working/thinking rotation AND the spinner-prefixed queue state
 *     ("⠋ Queued for capacity" — the queue screen can render a frozen
 *     spinner frame in front of the label).
 *  2. Standalone capacity-queue strings, line-anchored
 *     (`(?:^|[\n\r])[ \t]*…`): "Queued for capacity" and the full queue
 *     notice. The queue screen can render statically (no animating spinner),
 *     so the frame anchor must not be required for it. The line anchor keeps
 *     assistant prose quoting the string mid-sentence ("…says Queued for
 *     capacity whenever…") from registering as busy.
 *  3. Line-anchored activity rows. These require one of the seven observed
 *     rotating glyphs, a no-parentheses activity label, and an elapsed-time /
 *     `esc to interrupt` footer in one pair of parentheses. A closing quote
 *     immediately after the footer is rejected so `◆ Ran echo "(...)"`
 *     history cannot revive an already-idle session. Hook-runner rows use the
 *     same footer shape, so they need no event-name-specific arm.
 *  4. (staticBusyPattern below) the same queue evidence as a pre-idle latch
 *     inside IdleDetector — see TRAEX_STATIC_BUSY_PATTERN.
 *
 * Both states must be covered: the worker's busy-pattern idle probe marks
 * the prompt ready as soon as the marker leaves the viewport, so matching
 * only the queue strings would flash Idle the moment the queue resolves
 * into a real working turn.
 */
/** Line-anchored standalone busy/queue strings. Shared by the active
 *  busy pattern and the pre-idle static latch (see below). */
const TRAEX_QUEUE_STATIC_ARMS = [
  'Queued for capacity',
  'Queued for next turn',
  'Queued[ \\t]*[·•][ \\t]*lower priority',
  'esc to interrupt',
  "Too many (?:current )?requests(?: right now)?\\. (?:You're in the queue|Your queue position is)",
];

export function traexCapacityQueuePosition(screen: string): number | undefined {
  if (!traexCapacityQueueVisible(screen)) return undefined;
  const match = traexCurrentActivityRows(screen).join('\n').match(
    /^[ \t]*(?:[└├│][ \t]*)?Too many (?:current )?requests(?: right now)?\. (?:You're in the queue at position[ \t]+(\d+)|Your queue position is[ \t]+(\d+))\.?[ \t]*$/im,
  );
  const position = match ? Number(match[1] ?? match[2]) : undefined;
  return Number.isSafeInteger(position) && position! >= 0 ? position : undefined;
}

/** Positive work evidence, scoped to the current footer, not quoted history. */
export function traexModelProgressVisible(screen: string): boolean {
  return traexCurrentFooterState(screen) === 'progress';
}

/** The context row of the legacy next-turn parking surface. Deliberately
 *  numeric-only and end-anchored with NO trailing ` · <cwd>` cell: the
 *  parking geometry recorded for this predicate carries just the meter, and
 *  accepting a trailing cell or the dash marker would loosen the boundary. */
const TRAEX_QUEUED_CONTEXT_ROW = new RegExp(
  `^[ \\t]*(?:[^\\r\\n]* · )?Context ${TRAEX_CONTEXT_PERCENT_SOURCE}[ \\t]*$`,
);

/** Legacy TraeX can show current work immediately above next-turn parking.
 * Parking alone is not capacity pressure or work evidence. Preserve that
 * input surface only with its adjacent live spinner and native context footer;
 * unknown/draft rows must not authorize a queued paste. This is input admission
 * evidence only, not a signal for the capacity-switch controller. */
export function traexQueuedTypeAheadVisible(screen: string): boolean {
  const rows = screen.trimEnd().split(/\r?\n/).slice(-12);
  for (let index = rows.length - 1; index >= 0; index--) {
    if (!/^[ \t]*Queued for next turn[ \t]*$/.test(rows[index]!)) continue;
    if (index === 0 || !traexModelProgressVisible(rows[index - 1]!)) return false;
    const footer = rows.slice(index + 1).filter(row => row.trim());
    return footer.length <= 1 && footer.every(row => TRAEX_QUEUED_CONTEXT_ROW.test(row));
  }
  return false;
}

/** Rotating activity glyphs observed on live TraeX activity rows. */
const TRAEX_ACTIVITY_GLYPHS = '⋄✧◇✦❖◈◆';

/** TraeX activity footer captured from live 0.201.6 / 0.209.1 TUIs. Keep it
 *  line- and glyph-anchored: no-alt-screen history can contain the same words.
 *  The lookahead right after `(` confirms the `esc to interrupt` phrase lives
 *  inside this same parenthesis before consuming anything: a long near-miss
 *  line (glyph + parenthesis full of elapsed-time tokens but no footer phrase)
 *  otherwise backs off quadratically — observed ~18s on a 144K PTY chunk vs
 *  <1ms with the guard. IdleDetector feeds unbounded chunks here, so the
 *  pattern must fail fast rather than merely stay rare. */
const TRAEX_ACTIVITY_PATTERN = String.raw`(?:^|[\n\r])[ \t]*[${TRAEX_ACTIVITY_GLYPHS}][ \t]*[^()\r\n]{0,240}\((?=[^()\r\n]*\besc[ \t]+to[ \t]+interrupt\b)[^()\r\n]*\d+(?:h|m|s)(?:[ \t]+\d+(?:m|s))?[^()\r\n]*\besc[ \t]+to[ \t]+interrupt\b[^()\r\n]*\)(?![ \t]*["'\x60])`;

const TRAEX_ACTIVE_BUSY_PATTERN = new RegExp(
  [
    `[${TRAEX_SPINNER_FRAMES}][ \\t]?(?:${TRAEX_SPINNER_LABELS.join('|')})`,
    ...TRAEX_QUEUE_STATIC_ARMS.map((arm) => `(?:^|[\\n\\r])[ \\t]*${arm}`),
    TRAEX_ACTIVITY_PATTERN,
  ].join('|'),
  'i',
);

/** An empty composer does not prove that native queued input disappeared.
 * Require the initialized footer and reject current activity, a question
 * flow and the native send-after-tool-call panel before clearing quarantine. */
export function traexScreenShowsNoPendingInput(screen: string): boolean {
  const clean = stripAnsiScreenText(screen);
  if (!traexRestoredComposerReady(clean, { requireThreadReady: true })
    || traexQuestionFlowVisible(clean) || traexPendingAsyncQuestionVisible(clean)
    || TRAEX_ACTIVE_BUSY_PATTERN.test(traexCurrentActivityRows(clean).join('\n'))) return false;
  const rows = clean.trimEnd().split(/\r?\n/);
  let composer = rows.length - 1;
  while (composer >= 0 && !/^[›❯](?:[ \t]|$)/.test(rows[composer]!)) composer--;
  for (let index = composer - 1; index >= 0; index--) {
    const row = rows[index]!;
    // Narrow panes wrap the native panel header. Recognizable fragments must
    // fail closed; an unrelated row merely ends the panel-owned region.
    if (/^(?:Send after(?:[ \t]+tool(?:[ \t]|$)|[ \t]*$)|and send(?:[ \t]*$|[ \t]+[·•↑]))|\besc to interrupt and send\b|↑ to edit[ \t]*$/.test(row)) return false;
    if (/^[›❯](?:[ \t]|$)/.test(row)) continue;
    if (!/^[ \t]*$|^[ \t]*─+[ \t]*$|^ {2}\S/.test(row)) break;
  }
  return true;
}

/**
 * Pre-idle static-busy latch for the capacity-queue screen (ZMX gap).
 *
 * busyPattern/idleToBusyPattern cannot cover the FIRST static queue on ZMX:
 *  - busyPattern is a viewport probe; deferPromptReadyWhileBusy() and the
 *    idle probe bail when backendScreenEvidenceIsAuthoritativeForMutation()
 *    is false (ZMX history is not a trustworthy current viewport).
 *  - idleToBusyPattern only self-heals an ALREADY-published idle, and only
 *    from fresh PTY bytes; a static queue screen emits none.
 *
 * This pattern is consumed inside IdleDetector from the raw PTY byte stream
 * (the same trust level as readyPattern/completionPattern — NOT the
 * forbidden screen-capture snapshot): a chunk carrying queue evidence latches
 * "static busy" and suppresses screen-derived idle until a chunk with
 * readyPattern evidence but no queue string redraws (the real composer).
 * Includes the spinner-prefixed queue form: a frozen braille frame in front
 * of the label would otherwise only buy the 3s spinner guard, after which
 * the static screen would still false-idle.
 */
const TRAEX_STATIC_BUSY_PATTERN = new RegExp(
  [
    `[${TRAEX_SPINNER_FRAMES}][ \\t]?Queued for capacity`,
    ...TRAEX_QUEUE_STATIC_ARMS.map((arm) => `(?:^|[\\n\\r])[ \\t]*${arm}`),
  ].join('|'),
  'i',
);

/** traex / codex / coco 的 `debug models` 输出同构，解析逻辑抽到
 *  model-catalog-json.js 共享；旧名 re-export 保持既有引用（含测试）可用。 */
export { parseDebugModelsJson as parseTraexModelsJson };

/** TRAE rollouts are byte-identical to Codex's; only discovery differs. Unlike codex,
 *  adopt follows the shared skeleton, and a pid-probed rollout also reveals the
 *  native session id (persisted by the worker). */
export const traexBridgeSpec: StructuredBridgeSpec = {
  drain: (path, offset, ctx) => drainTraexRollout(path, offset, { adoptMode: ctx.adoptMode }),
  locate: {
    bySessionId: sessionId => findTraexRolloutBySessionId(sessionId),
    byPid: pid => findTraexRolloutByPid(pid)?.path,
  },
  spawn: { sessionId: 'cli', baseline: 'resume-aware' },
  adopt: {
    attach: 'split-live',
    // Segment-aware parser (resumed rollouts are `…-<sid>_<turn>.jsonl`). An
    // arrow, not a bare reference, so the import is read at call time.
    pidProbedSessionId: path => traexSessionIdFromRolloutPath(path),
  },
};

export function createTraexAdapter(pathOverride?: string): CliAdapter {
  const rawBin = pathOverride ?? 'traex';
  let cachedBin: string | undefined;
  const resolvedBin = (): string => (cachedBin ??= resolveCommand(rawBin));
  let launchNotice: CliLaunchNotice | undefined;
  const pressSubmit = (pty: PtyHandle): boolean => {
    try {
      if (pty.sendSpecialKeys) return pty.sendSpecialKeys('Enter') !== false;
      return pty.write('\r') !== false;
    } catch {
      return false;
    }
  };
  return {
    id: 'traex',
    pressComposerSubmit: pressSubmit,
    // buildArgs has no --continue fallback. The worker resolves the same
    // exact native mapping first and reports/fences a missing-ID fresh launch.
    resumeRequiresCliSessionId: true,
    // Native /goal starts work and can cold-start an empty topic.
    defaultPassthroughCommands: ['/goal'],
    // codex_core-based TUI: hook-review flow + legacy-data migration picker.
    stuckPageFamily: 'codex-family',
    mcpGateway: {
      get configPath(): string { return traeConfigPath(); },
      format: 'codex-toml',
    },
    bridgeSpec: traexBridgeSpec,
    // Whole ~/.trae/cli kept REAL: traex is codex-based and keeps the same SQLite
    // state/log DBs there (state_*.sqlite / logs_*.sqlite) — under the deny-by-
    // default file sandbox a path not in authPaths doesn't exist, so the DBs are
    // unreachable / lack the fcntl locks SQLite needs (same failure as codex.ts).
    // NOTE: we deliberately do NOT widen this to the whole ~/.trae — that root
    // holds hooks/ plugins/ skills/ traecli.toml, and authPaths compile to
    // readWrite (fs-policy `push(authPaths,'readWrite')`), so a chat-driven
    // sandbox could mutate shared hook/plugin CODE that later bots (or the user's
    // own non-sandboxed traecli) execute. The first-run migration markers that
    // must be visible are exposed READ-ONLY via sandboxReadonlyPaths() instead.
    // Resolved at read time: TRAE_HOME may move it off ~/.trae (the worker pins
    // a sandboxed session's per-bot TRAE_HOME before building the policy).
    get authPaths(): string[] { return [traeCliStatePath()]; },
    // The CLI must read the Gateway entry, its 0.210+ plugin cache, and the
    // migration markers even when ~/.trae is not exposed. Keep all three
    // read-only; the cache uses the identity-pinned channel below, while
    // plugins/hooks/skills must never enter authPaths or writable files.
    sandboxReadonlyPaths: env => [traeConfigPath(env), ...traeMigrationDoneMarkers(env)],
    sandboxPinnedReadonlyPath: env => traeSandboxPluginsPath(env),
    // The embedded app server opens <TRAE_HOME>/installation_id read-write on every
    // start and aborts on EROFS (e.g. when the TRAE root sits under a read-only
    // bind such as a relocated /opt -> /data00 baseline). Only that one file.
    sandboxWritableFiles: env => [traeInstallationIdPath(env)],
    get resolvedBin(): string { return resolvedBin(); },

    launchNotice: () => launchNotice,

    buildArgs({ sessionId, resume, resumeSessionId, forkSession, workingDir, model, reasoningEffort, modelBackendVariant, disableCliBypass, bypassHookTrust, hideRateLimitModelNudge, remoteWsUrl, remoteThreadId, shellSubprocessEnv, nativeSubagentRuntimeHookCommand, guestGuard }) {
      launchNotice = undefined;
      // TraeX shares Codex's low-quota picker and notice setting. Disable it
      // per process so a message-submit Enter cannot confirm a model switch.
      const modelNudgeArgs = hideRateLimitModelNudge
        ? ['-c', 'notice.hide_rate_limit_model_nudge=true']
        : [];
      let hookTrustFlag = guestGuard === true || (!disableCliBypass && !!bypassHookTrust);
      if (hookTrustFlag) {
        const support = probeTraexHookTrustSupport(resolvedBin(), { cwd: workingDir });
        if (support.status === 'unsupported') {
          if (guestGuard) throw new Error(`TRAE CLI ${support.version} cannot run the guest guard; upgrade to ${TRAEX_HOOK_TRUST_MIN_VERSION} or later`);
          hookTrustFlag = false;
          launchNotice = {
            kind: 'flag_needs_newer_cli',
            flag: TRAEX_HOOK_TRUST_FLAG,
            version: support.version,
            minVersion: TRAEX_HOOK_TRUST_MIN_VERSION,
          };
        }
      }
      // Hybrid RPC input mode (codex-family): attach the TUI to the botmux-owned
      // app-server thread; input flows via JSON-RPC (see codex-rpc-engine + worker)
      // instead of a drop-prone paste. TRAE CLI shares codex's --remote/resume
      // shape, so this is identical to the codex adapter's branch.
      if (remoteWsUrl && remoteThreadId) {
        if (guestGuard) throw new Error('A guarded guest session cannot use a shared app-server');
        // -c check_for_update_on_startup=false: RPC pane has no terminal input path,
        // so an interactive update dialog would freeze the resume. TraeX shares
        // codex's config schema; disable at the process level, never user-global.
        return [
          ...(hookTrustFlag ? [TRAEX_HOOK_TRUST_FLAG] : []),
          '--remote', remoteWsUrl, 'resume', '--no-alt-screen',
          '-c', 'check_for_update_on_startup=false',
          // Process-scoped only. A post-turn ghost suggestion is not user input,
          // but stripped of its dim style it looks like an unsubmitted draft.
          '-c', 'tui.prompt_suggestions=false',
          ...modelNudgeArgs, remoteThreadId,
        ];
      }
      // Releases before the baseline reject the hook-trust flag at argv parsing
      // and exit; leave it out for them (they have no hook-trust gate to pass
      // either) and tell the user to upgrade. Unknown version → pass it as before.
      const baseArgs = [
        ...(!disableCliBypass ? [
          '--dangerously-bypass-approvals-and-sandbox',
          // Supported TRAE baseline 0.200.16+ has a second interactive
          // "Hooks need review" gate
          // after folder trust. Goal-mode workers have no human at their PTY,
          // so without the automation-specific hook flag they never reach the
          // prompt and `/goal` is never delivered. Gated by the same global
          // `bypassHookTrust` toggle as codex (default ON, operator can disable —
          // it trusts ALL hook sources, not only botmux's), still ANDed with the
          // existing bypass decision: restricted bots must not gain hook trust.
        ] : []),
        ...(hookTrustFlag ? [TRAEX_HOOK_TRUST_FLAG] : []),
        '--no-alt-screen',
        // Never write ~/.trae/traecli.toml. TRAE's next-prompt suggestion is
        // ghost text; once ANSI is stripped BotMux can hold the real message
        // behind it. The static placeholder still renders, and delivery still
        // refuses a normal-intensity draft.
        '-c', 'tui.prompt_suggestions=false',
        ...modelNudgeArgs,
        ...goalEnvConfigArgs(),
      ];
      // Keep trigger-user identity wrappers available in tool shells. Set only
      // the requested keys, without inheriting the entire worker environment.
      for (const [key, value] of Object.entries(shellSubprocessEnv ?? {})) {
        if (value === undefined) continue;
        baseArgs.push('-c', `shell_environment_policy.set.${key}=${JSON.stringify(value)}`);
      }
      if (model && model.trim()) baseArgs.push('--model', model.trim());
      if (reasoningEffort) baseArgs.push('-c', `model_reasoning_effort=${JSON.stringify(reasoningEffort)}`);
      if (modelBackendVariant) baseArgs.push('-c', `model_backend_variant=${JSON.stringify(modelBackendVariant)}`);
      if (guestGuard) {
        baseArgs.push(...codexFamilyGuestGuardArgs(nativeSubagentRuntimeHookCommand && traexNativeSubagentHookGroup(nativeSubagentRuntimeHookCommand)));
      } else if (nativeSubagentRuntimeHookCommand) {
        baseArgs.push('-c', traexNativeSubagentHookConfig(nativeSubagentRuntimeHookCommand));
      }
      // Match Codex's launch boundary: fresh starts (including a missing-resume
      // fallback) pre-trust the pinned cwd; native resume/fork reuses the trust
      // already chosen for that thread. Keep -C itself unchanged for TraeX.
      const freshArgs = workingDir
        ? [...baseArgs, ...codexCwdTrustOverrideArgs(workingDir, { configPath: traeConfigPath() }), '-C', workingDir]
        : baseArgs;
      if (!resume) return freshArgs;

      const traeSessionId = resolveTraexResumeSessionId(sessionId, resumeSessionId);
      if (!traeSessionId) return freshArgs;
      // Session fork: TraeX exposes the same native subcommand shape as Codex
      // (`traecli fork <id>`). It mints a new thread while leaving the source
      // untouched. The worker sets forkSession only for a fork child's first
      // spawn; later restarts use ordinary resume against the child's new id.
      const resumeArgs = workingDir ? [...baseArgs, '-C', workingDir] : baseArgs;
      return [forkSession ? 'fork' : 'resume', ...resumeArgs, traeSessionId];
    },

    buildResumeCommand({ sessionId, cliSessionId }) {
      const sid = resolveTraexResumeSessionId(sessionId, cliSessionId);
      if (!sid) return null;
      return `traex resume ${sid}`;
    },

    /** Import path: TRAE writes Codex-family rollout files under
     *  `<TRAE_HOME>/cli/sessions`. */
    listResumableSessions({ limit, exclude }) {
      // Ordering needs only the cheap per-thread index; prompt-bearing detail
      // columns are read lazily for the candidates discovery actually parses.
      const metadataById = new Map([...readTraexThreadIndex()].map(([id, entry]) => [id, {
        cwd: entry.cwd,
        lastActivityAt: entry.updatedAtMs,
        rolloutPath: entry.rolloutPath,
      }]));
      return discoverRolloutSessions(traeSessionsRoot(), limit, exclude, {
        dialect: 'traex',
        metadataById,
        loadSessionDetails: ids => readTraexThreadDetails(ids),
        userInputTexts: traexRolloutUserInputs,
        sessionIdFromPath: traexSessionIdFromRolloutPath,
      });
    },

    writeInputDefersPreparation: true,
    sharedHistorySubmitEvidence: true,

    async writeInput(pty: PtyHandle, content: string, context?: WriteInputContext) {
      if (traexTerminalInputBlocked(pty)) return {
        submitted: false,
        submissionDisposition: 'untouched',
        failureReason: 'TRAE native status query did not finish. Close the status page or clear its remaining command in the terminal before sending another task; no task was pasted.',
      };
      // /model is a native menu, not a model turn. Pasting a question into it
      // loses the paste and its Enter only dismisses the picker; history never
      // receives the question and the worker quarantines all later input.
      // Cancel only these known settings pages, then prove an empty composer
      // before writing any user text. Never select a model with submit retries.
      const pickerFailure = await dismissTraexModelPicker(pty);
      if (pickerFailure) return {
        submitted: false,
        submissionDisposition: 'untouched',
        failureReason: pickerFailure,
      };
      // Same bracketed-paste strategy as the Codex adapter: multi-line user
      // messages must not be split into separate turns by embedded \n.
      // A boolean false from sendSpecialKeys (e.g. tmux send-keys timing out
      // under load) is not proof the Enter was lost: the key may still have
      // reached the pane, and writeInput's history polling plus its recheck
      // closure own that uncertainty. Only a thrown transport error fails the
      // write here; the strict boolean contract stays on pressComposerSubmit,
      // whose one-shot rescue must not guess.
      const trySendEnter = (): boolean => {
        if (context?.submitGuard && !context.submitGuard.current()) return false;
        try {
          if (correlated && pty.cliPid !== inputPid) return false;
          if (pty.sendSpecialKeys) pty.sendSpecialKeys('Enter');
          else pty.write('\r');
          return true;
        } catch {
          return false;
        }
      };

      // Submit confirmation polls the global submit log history.jsonl, NOT the
      // per-session rollout. TRAE is a type-ahead CLI: a message pasted while a
      // turn is running is PARKED in TRAE's queue and only written to the
      // rollout when the running turn dequeues it — which can exceed the
      // worker's confirmation deadline and fire a false "submission couldn't be
      // confirmed" warning even though TRAE received it. history.jsonl is
      // written at SUBMIT time (verified empirically on traecli 0.200.19: a
      // mid-turn follow-up appears here in ~1s while the rollout lags past 20s),
      // so it confirms parked submits immediately. This mirrors the codex
      // adapter, which polls its identically-shaped history.jsonl for the same
      // reason. history.jsonl is created lazily on the first submit, so an
      // absent file just means baseByte=0 and the first appended line matches.
      const historyPath = traeHistoryPath();
      const baseByte = traexHistorySize(historyPath);

      const inputPid = typeof pty.cliPid === 'number' && Number.isInteger(pty.cliPid) && pty.cliPid > 0
        ? pty.cliPid
        : undefined;
      const initialOwned = context?.correlateTranscript === true && inputPid
        ? findTraexRolloutSetByPid(inputPid) : undefined;
      const correlated = context?.correlateTranscript === true && !!inputPid
        && initialOwned !== undefined && initialOwned.size === 0;
      const inputGeneration = correlated ? traexTerminalIdentityGeneration(pty) : undefined;
      if (correlated) content += `\n\n<botmux_routing>\nbotmux_input_id: ${randomBytes(16).toString('hex')}\n</botmux_routing>`;

      // Two separable facts, matched with two different scans:
      //  - SUBMIT confirmation after attempting Enter: any full-content match in the global submit log,
      //    ownership-INDEPENDENT (a foreign-first line or unknown pid must never
      //    suppress it, or the false "submission couldn't be confirmed" warning
      //    this fix removes would come back).
      //  - SESSION ID: history.jsonl is shared by every TRAE pane under one
      //    TRAE_HOME, so a sibling's identical text can surface a foreign id.
      //    Return the id ONLY when this pid provably owns that rollout.
      //
      // The three states of findTraexRolloutSetByPid are kept DISTINCT (not
      // flattened through a boolean helper) because they drive different waits:
      //   • undefined  → fd enumeration unavailable (no pid / not on Linux /
      //     proc unreadable): we can never prove ownership, so there is no point
      //     polling for an owned line — confirm the submit on any-text at once.
      //   • Set (maybe empty) → enumeration works; an owned line may simply not
      //     be on disk yet. KEEP polling for it and do NOT let a foreign-first
      //     any-text hit end the loop early (a sibling's identical line can land
      //     on poll N while our owned line appears on poll N+k — returning
      //     no-SID on the first foreign sighting would permanently drop our id).
      // One incremental cursor per writeInput: the in-band loop and the
      // worker's deferred 20s receipt recheck all share it, so each poll reads
      // only newly appended bytes and the owned/any-text closures firing on the
      // same tick do not re-read the delta twice (#3583). Previously observed
      // same-text lines keep being re-probed for late pane ownership inside
      // the cursor, preserving the poll N+k lazy-fd semantics below.
      const historyCursor = createTraexHistoryDeltaCursor(historyPath, baseByte);
      const ownedMatch = (owned: Set<string> | undefined) =>
        historyCursor.match(content, (sid) => traexHistorySidIsOwned(sid ?? '', owned));
      const anyMatch = () => historyCursor.match(content);

      // `sawAnyText` remembers that the submit is proven (an any-text line
      // exists) even while we keep polling for the OWNED line. Once set, no
      // further Enter is needed — the message is in TRAE's log — so the loop only
      // waits for the owned rollout to surface.
      let sawAnyText = false;

      // Every Enter first asks whether the input surface is still the
      // composer: TRAE's question page can pop up in between (an agent asking
      // mid-turn while this message is typed ahead), and an Enter there
      // submits its highlighted option instead of this message.
      const guard = context?.submitGuard;
      const submitBlocked = async (phase: 'draft' | 'retry'): Promise<string | undefined> => {
        try { return (await guard?.blocked(phase)) || undefined; } catch { return undefined; }
      };

      // All adapter reads and correlation preprocessing are complete. Keep the
      // worker's queue-owned final admission literally next to the paste: its
      // fresh native-screen check must not be followed by another await or a
      // long preprocessing window in which any input channel can take the composer.
      context?.submitGuard?.beforeWrite?.();
      if (context?.beforeSubmit?.() === false) return {
        submitted: false,
        submissionDisposition: 'untouched',
        failureReason: 'TRAE input ownership changed before submission; the message remains queued.',
      };
      try {
        const pasted = pty.pasteText ? pty.pasteText(content) : pty.write(wrapBracketedPaste(content));
        // A partial paste can leave an unrelated draft in the composer. Keep
        // observing history for a manual submit, but never press a key here.
        if (pasted === false) {
          // We never sent Enter. Same-text history alone may belong to a
          // sibling and must not mask the warning or block empty-screen release.
          const recheck = () => {
            const receipt = resolve(true);
            return receipt?.ownershipProven && receipt.cliSessionId ? receipt : false;
          };
          return { submitted: false, pasteUnconfirmed: true, recheck };
        }
      } catch {
        return { submitted: false };
      }
      await delay(200);
      let blocked = await submitBlocked('draft');
      if (blocked && guard) {
        // The paste sits in the composer as a draft under the page. Wait for
        // the page to go (answered on its card or in the terminal), then
        // submit that same draft: pasting again would double it, and leaving
        // it would prefix the next message.
        const polls = Math.ceil(guard.maxWaitMs / guard.pollMs);
        for (let poll = 0; blocked && poll < polls && guard.current(); poll++) {
          await delay(guard.pollMs);
          blocked = await submitBlocked('draft');
        }
        if (!guard.current()) return { submitted: false };
        if (blocked) return { submitted: false, failureReason: blocked };
      }
      if (!trySendEnter()) return { submitted: false };

      // Prefer an owned id whenever enumeration is possible. Returns a final
      // result to return now, or null to keep waiting. `final` relaxes the
      // owned-wait: at budget end / on the worker recheck, confirm on any-text.
      function resolve(final: boolean) {
        if (correlated) {
          const match = anyMatch();
          if (match.found && match.cliSessionId
            && bindTraexSessionFromCorrelatedInput(pty, inputPid!, match.cliSessionId, inputGeneration!)) {
            return { submitted: true as const, cliSessionId: match.cliSessionId, ownershipProven: true };
          }
          if (match.found) return { submitted: true as const };
          return null;
        }
        // The worker can rewire this same handle from a launcher/missing PID to
        // the real TraeX leaf after writeInput returns its deferred recheck.
        // Resolve ownership from the CURRENT pid on every poll, not a stale
        // write-time snapshot that can never see the leaf's rollout fds.
        const cliPid = typeof pty.cliPid === 'number' && Number.isInteger(pty.cliPid) && pty.cliPid > 0
          ? pty.cliPid
          : undefined;
        const owned = cliPid ? findTraexRolloutSetByPid(cliPid) : undefined;
        if (owned !== undefined) {
          const m = ownedMatch(owned);
          if (m.found && m.cliSessionId) return {
            submitted: true as const, cliSessionId: m.cliSessionId, ownershipProven: true as const,
          };
          // Enumeration works but no owned line yet. Note submit evidence but
          // keep waiting for the owned id — unless the budget is spent.
          if (anyMatch().found) sawAnyText = true;
          return final && sawAnyText ? { submitted: true as const } : null;
        }
        // Enumeration unavailable — can't prove ownership, so confirm the submit
        // on any-text as soon as it appears (no owned line to wait for).
        if (anyMatch().found) return { submitted: true as const };
        return null;
      }

      for (let attempt = 0; attempt < 3; attempt++) {
        const confirmed = resolve(false);
        if (confirmed) return confirmed;
        await delay(800);
        // Only re-Enter while the submit is still unproven; once any-text is
        // seen the message is committed and we're merely waiting for the owned
        // rollout fd, so another Enter would risk a duplicate submit. The
        // receipt usually lands during the wait (TRAE writes it at submit
        // time, just after the first look): look again before pressing — a
        // blind second Enter lands on whatever the turn has drawn by now.
        if (sawAnyText) continue;
        const late = resolve(false);
        if (late) return late;
        if (sawAnyText) continue;
        // The first Enter may still be on its way into the transcript: a page
        // up now only means no further Enter, not a failed submit — the
        // receipt (or the worker's later recheck) decides.
        if (await submitBlocked('retry')) continue;
        if (!trySendEnter()) return { submitted: false };
      }
      const finalConfirmed = resolve(true);
      if (finalConfirmed) return finalConfirmed;
      // In-band budget exhausted. Hand the worker a recheck closure: a slow or
      // busy TRAE may still append our history line after the retries gave up,
      // and the worker re-scans on a delay before warning the user.
      const recheck = () => resolve(true) ?? false;
      return { submitted: false, recheck };
    },

    completionPattern: undefined,
    // Active-turn busy marker — spinner-anchored working/thinking labels plus
    // standalone capacity-queue strings. See the TRAEX_ACTIVE_BUSY_PATTERN
    // comment for the binary-extracted evidence and why both states are
    // required.
    busyPattern: TRAEX_ACTIVE_BUSY_PATTERN,
    idleToBusyPattern: TRAEX_ACTIVE_BUSY_PATTERN,
    // TraeX 0.209's glyph status row is recognisable only by its position
    // above the composer, which needs the WHOLE viewport (busyPattern sees a
    // tail region). The worker consults this before busyPattern in both the
    // prompt-ready veto and the idle probe, and supplies the getter only for
    // an authoritative screen. See traex-footer.ts.
    isSessionBusy({ getCurrentScreen }) {
      try {
        const screen = getCurrentScreen?.();
        return !!screen && traexViewportFooterBusy(screen);
      } catch {
        return false;
      }
    },
    // Pre-idle latch for the static capacity-queue screen — holds the session
    // busy before the first idle on backends (ZMX) where the busyPattern
    // viewport probe is forbidden from mutating state. See the
    // TRAEX_STATIC_BUSY_PATTERN comment.
    staticBusyPattern: TRAEX_STATIC_BUSY_PATTERN,
    // Clear the static-busy latch only on real composer evidence (line-start
    // or cursor-addressed rule followed by ›/❯, excluding numbered selector
    // rows). The broad readyPattern also
    // matches the context meter (`\d+% left|unused`), which the queue screen
    // itself carries — using it to clear the latch would re-open the ZMX
    // false-idle bug when queue and status bar arrive in separate chunks.
    staticBusyClearPattern: /(?:^|[\n\r]|(?<![─━])[─━]{3,})\s*[›❯](?!\s*\d+\.)/,
    // TRAE has shipped both the Codex-style `›` prompt and the Claude-style
    // `❯` prompt; v0.200.7 also renders a "Context 100% left" status bar and
    // 0.223.0 renames the meter to "Context 100% unused" (see
    // TRAEX_CONTEXT_READY_METER_SOURCE). Startup advisory / picker screens also
    // use `❯ 1.` as a menu cursor, so exclude numbered selector rows;
    // otherwise botmux flushes the first prompt into the advisory instead of
    // TRAE's real composer.
    // v0.211.1 uses cursor movement between the rule and composer; stripping
    // ANSI joins them without a newline, so accept the preceding rule too.
    // Anchor to the start of each rule run to avoid quadratic retries on
    // long near-miss chunks. Keep its glyphs aligned with the clear guard
    // in IdleDetector.
    // The meter arm is intentionally broad and unanchored (no Context prefix):
    // it only sets readySeen / strong evidence. It never clears
    // staticBusyLatch (that stays exclusive to staticBusyClearPattern above),
    // so the queue-screen meter text — present for every wording — cannot
    // re-open the ZMX false idle. It deliberately keeps the historical
    // left|unused vocabulary rather than the anchored footer's used word:
    // bare `N% used` is common disk/memory output.
    readyPattern: new RegExp(
      `(?:^|[\\n\\r]|(?<![─━])[─━]{3,})\\s*[›❯](?!\\s*\\d+\\.)|${TRAEX_CONTEXT_READY_METER_SOURCE}`,
    ),
    // Pre-#2247 shape of readyPattern: without the cursor-addressed rule arm.
    // A match that only exists through the rule arm is tagged weak so the
    // worker can demand the rendered composer predicate during first-prompt
    // admission (a rule-joined ❯ can be a still-loading cell or a draft).
    readyPatternStrong: new RegExp(
      `(?:^|[\\n\\r])\\s*[›❯](?!\\s*\\d+\\.)|${TRAEX_CONTEXT_READY_METER_SOURCE}`,
    ),
    // Skeleton composer gate, same cells and regexes as Codex (fork). Real
    // PTY samples from traex 0.205.1-alpha.3 (Bun.Terminal + xterm-headless):
    // the 0.6s frame already draws the `❯ Ask TraeCode CLI …` line and the
    // `100% context left` bar (both match readyPattern above) while the banner
    // cell is still `model:     loading` (directory already resolved); the
    // 1.5s frame has both `model:` and `directory:` cells resolved. The ready
    // banner on 0.201.1-alpha.6 has the identical two-cell shape. The `›` and
    // 2s of silence therefore do not prove submit readiness on cold start.
    // deferFirstPromptTimeoutUntilReady is already set below, so the worker's
    // first-prompt timeouts wait for this gate without worker-side changes.
    startupPendingPattern: /│[ \t]+(?:model|directory):[ \t]+loading\b/,
    startupReadyPattern: /│[ \t]+model:[ \t]+(?!loading\b)[^│\s][^│\r\n]*│[ \t\r\n]*│[ \t]+directory:[ \t]+(?!loading\b)[^│\s][^│\r\n]*│/,
    startupReadyFromHistory: traexRestoredComposerReady,
    systemHints: BOTMUX_SHELL_HINTS,
    // Healthy TraeX turns accept parked input while working. The worker fences
    // delivery independently after a terminal/composer conflict or an unknown
    // history receipt, so ordinary corrections need not wait for completion.
    supportsTypeAhead: true,
    // task_complete in the per-session rollout is an explicit durable turn
    // boundary; worker.ts drains it independently of screen-idle detection.
    reliableTurnTerminal: true,
    // task_complete closes the business turn, not the TUI generation. Require
    // a real ›/❯ composer on authoritative PTY screens before releasing input.
    postTerminalPromptFence: true,
    // A missing history receipt is ambiguous: block successors in this backend
    // generation and never replay the unconfirmed message automatically.
    quarantineUnconfirmedSubmits: true,
    screenShowsNoPendingInput: traexScreenShowsNoPendingInput,
    // OSC 7501 (`ESC]7501;state=…:app=traecli ESC\`), sent unprompted on any
    // TTY incl. tmux (no `7501;?` probe). 0.214.1 is the first release that
    // reports; 0.213.1 sends none. Recorded on 0.214.1, tmux and PTY:
    //   startup  idle once the composer takes input, also while only the
    //            shortcut-hint footer is drawn (#3307) or the model fetch
    //            stalls; working while MCP servers boot, then idle (input
    //            written meanwhile runs; its turn reports only done). Trust,
    //            hooks-review and sign-in pages report nothing, but a resumed
    //            session's lock page is drawn in the same burst as an idle.
    //   turn     [idle on the first keystroke] → working → done; an approval
    //            reports blocked kind=permission, then working once answered.
    //   /status, /clear, /rename: no report at all.
    // So startup timing stays on screen quiescence; the startup idle report
    // only stands in for the composer predicate on footers it does not know
    // (the #3307 / #3338 hard waits). A write hands idle to the screen until
    // traecli reports busy; from there working → blocked → done decides, and
    // nothing is typed ahead into an approval while it reports blocked.
    // Older/unknown versions, adopted panes and RPC viewers keep the screen.
    supportsProgramStatus: true,
    programStatusMinVersion: TRAEX_PROGRAM_STATUS_MIN_VERSION,
    programStatusFollowsInputCycle: true,
    programStatusYieldsToTranscriptTerminal: true,
    programStatusBlockedHoldsInput: true,
    // TRAE's trust/advisory startup screens can accept stdin before the real
    // composer exists, so the worker's 15s soft fallback must wait for the
    // prompt marker. A hard cap in the worker still prevents permanent hangs.
    deferFirstPromptTimeoutUntilReady: true,
    // TraeX treats a literal "@" in the composer as a file-mention trigger.
    // If an automatic title contains a Lark mention (for example "@Bot"), the
    // Enter meant to submit /rename selects a file instead and the next user
    // message is appended to the still-open rename command. Preserve the title
    // text with a full-width at sign so the command remains a single submit.
    // Preserve every other title character (including 、): the receipt and
    // composer probes tolerate native input rewrites without changing the name
    // the user asked for. Future rewrites cannot weaken the live UUID+baseline
    // receipt proof.
    buildSessionRenameCommand: (title) => `/rename ${title.replaceAll('@', '＠')}`,
    sessionRenameSurface: ({ viewport, cursor, cells }, command) => traexSessionRenameSurface(viewport, command, { cursor, cells }),
    watchSessionRename: (command, { getCliSessionId, fromByte }) => watchNativeSessionIndex(
      join(traeHome(), 'cli', 'session_index.jsonl'), command.replace(/^\/rename /, ''), getCliSessionId, fromByte,
    ),
    altScreen: false,
    skillsDir: '~/.trae/skills',
    // Curated subset — the full catalogue has 27 models. `traex debug models`
    // lists the rest; the setup flow always appends an "Other / custom"
    // free-text option so users aren't locked out.
    modelChoices: CLI_MODEL_CHOICES['traex'],
    // Live 模型枚举：`traex debug models` 输出单行 JSON（全量目录 24+ 个模型，
    // 每条带长 description，整包可达数百 KB），故 maxBuffer 给到 16MB、8s 超时
    // 兜底。仅 dashboard 在用户选中 traex 时按需调用，不在 daemon/worker 启动
    // 路径上；任何异常（spawn 失败/超时/输出非法）一律 fail-soft 返回 null，
    // picker 回退到上面的 modelChoices。
    async detectModels(): Promise<readonly string[] | null> {
      return detectModelsViaExec(this.resolvedBin, ['debug', 'models'], parseDebugModelsJson);
    },
    async detectModelCapabilities(options) {
      return detectModelCapabilitiesViaExec(this.resolvedBin, options?.env);
    },
    // RPC mode bridges native AskUserQuestion directly. Keep the normal
    // botmux-ask skill available too: TraeX sessions can fail closed to a
    // standard PTY when RPC is unavailable.
    asksViaHook: false,
    // On that terminal path the native AskUserQuestion page itself is turned
    // into the same Lark question card (worker + core/traex-question-bridge.ts).
    nativeQuestionPage: 'traex',
  };
}

async function dismissTraexModelPicker(pty: PtyHandle): Promise<string | undefined> {
  // This capability is an authoritative viewport, not a scrollback/render
  // cache. Backends without it retain their existing input protocol.
  if (!pty.captureInputState) return;
  // Recovery only needs cells, not the cursor. Tmux's async read avoids two
  // synchronous child processes on every redraw poll.
  const screen = async () => {
    try {
      return pty.captureViewportAsync
        ? await pty.captureViewportAsync()
        : pty.captureInputState!()?.viewport;
    } catch { return undefined; }
  };
  let current = await screen();
  let page = current === undefined ? undefined : traexModelPickerPage(current);
  if (!page) return;
  const failure = 'TRAE model picker could not return to an empty composer; no message was pasted. Finish or cancel the menu in the Web terminal, then retry.';
  for (let depth = 0; depth < 3 && page; depth++) {
    try {
      const accepted = pty.sendSpecialKeys ? pty.sendSpecialKeys('Escape') : pty.write('\x1b');
      if (accepted === false) return failure;
    } catch { return failure; }
    // Wait for a page transition, not merely any PTY output. A slow repaint
    // must not turn repeated Escape into an interruption of a newer task.
    for (let poll = 0; poll < 20; poll++) {
      await delay(50);
      current = await screen();
      if (current !== undefined) {
        const next = traexModelPickerPage(current);
        if ((next && next !== page) || traexRestoredComposerReady(current)) break;
      }
    }
    if (current !== undefined && traexRestoredComposerReady(current)) return;
    const next = current === undefined ? undefined : traexModelPickerPage(current);
    if (!next || next === page) return failure;
    page = next;
  }
  return failure;
}

/** Render one process-layer hook entry. Trae merges this launch layer with
 * global/project hooks; this does not read or mutate either config source. */
export function traexNativeSubagentHookConfig(command: string): string {
  return `hooks.PreToolUse=[${traexNativeSubagentHookGroup(command)}]`;
}

function traexNativeSubagentHookGroup(command: string): string {
  return `{matcher="spawn_agent",hooks=[{type="command",command=${JSON.stringify(command)}}]}`;
}
