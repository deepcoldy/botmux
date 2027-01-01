import type { CodexAppTurnInput, TrustedCaller } from '../../types.js';
import type { TriggerUserAuthConfig } from '../../services/trigger-user-auth.js';
import type { CodexServiceTier } from '../../services/codex-service-tier.js';
import type { DebugModelCapabilities } from './model-catalog-json.js';
import type { BackgroundTaskSignals, CodexBridgeEvent } from '../../services/codex-transcript.js';
import type { BackendType } from '../backend/types.js';
import type { ProgramStatusEvent } from '../../utils/idle-detector.js';
import type { ScreenRow } from '../../utils/terminal-cells.js';

export interface PtyHandle {
  /** `false` means the backend rejected the write before it could confirm
   * delivery. Callers must not silently promote that result to success. */
  write(data: string): void | boolean;
  /** Send text literally via tmux send-keys -l (tmux mode only).
   *  Returns `false` when the backend could not confirm the write (for example,
   *  send-keys timed out while the pane stayed alive). Delivery may still have
   *  occurred, so callers must treat false as ambiguous rather than proof that
   *  zero bytes landed. `void`/`true` means the write was issued. */
  sendText?(text: string): void | boolean;
  /** Unframed text in one operation, without argv size limits. Only for CLIs
   * with synchronous native text/key parsing. Terminal control keys must be
   * sent separately: newer tmux versions escape control bytes in paste buffers. */
  sendUnbracketedText?(text: string): void | boolean;
  /** Send special keys via tmux send-keys, e.g. 'Enter', 'Escape', 'C-c' (tmux mode only).
   *  Returns `false` on an unconfirmed write (see sendText). */
  sendSpecialKeys?(...keys: string[]): void | boolean;
  /** Paste unframed literal text, then synchronously send one named submit key.
   * Keeps terminal control bytes out of tmux paste buffers. Empty text skips the
   * buffer. `false` means the paste or key was not confirmed; a rejected paste
   * must never be followed by the key. */
  submitUnbracketedText?(text: string, submitKey: string): void | boolean;
  /** Deliver one explicit bracketed-paste frame, preserving embedded newlines.
   * Unlike pasteText, this capability guarantees the boundary markers. */
  sendBracketedPaste?(text: string): void | boolean;
  /** Deliver bracketed paste plus its submit Enter in ONE backend operation. No
   * adapter delay or separate transport call may separate them. false/throw is
   * ambiguous and must never cause an automatic replay. Used by Codex's terminal submit path. */
  submitBracketedPaste?(text: string): void | boolean;
  /** Send multiple lines separated by a special soft-newline key in a single batch (tmux mode only). */
  sendLines?(lines: string[], softNewlineKey: string): void | boolean;
  /**
   * Epoch-ms timestamp of the most recent Ctrl+C the backend may have injected.
   * Snapshot transports record this before an ambiguous send so adapters with
   * double-Ctrl+C exit gestures can keep their own recovery outside the window.
   */
  readonly lastInjectedCancelAt?: number;
  /** Paste text via tmux load-buffer + paste-buffer (auto-brackets if terminal supports it).
   *  `false` means the backend could not confirm the paste: some bytes may
   *  still have landed, so callers must not follow it with a submit key. */
  pasteText?(text: string): void | boolean;
  /** Absolute path to Claude Code's session JSONL; set by worker for claude-code adapter.
   *  Used by writeInput to verify a paste+Enter actually committed (new user-content
   *  line appended) and retry Enter if not — rather than trusting fixed sleep timing. */
  claudeJsonlPath?: string;
  /** PID of the spawned CLI child process; set by worker so the claude-code adapter
   *  can read `~/.claude/sessions/<pid>.json` to follow Claude's authoritative
   *  current session id (which can rotate on resume / mid-session). */
  cliPid?: number;
  /** Authoritative terminal snapshots, when supported by an observe backend. */
  captureCurrentScreen?(): string;
  /** Fresh viewport read without blocking the worker on a cursor query. */
  captureViewportAsync?(): Promise<string>;
  captureInputState?(): {
    viewport: string;
    cursor: { x: number; y: number };
  } | null;
  /** Optional style-bearing cells. Terminal identity probes fetch these only
   * for the ambiguous pending-placeholder state, not on every capture. */
  captureViewportCells?(): readonly ScreenRow[] | null;
  /**
   * An explicitly selected remote Codex App Server thread. When set, Codex
   * history-submit verification accepts only this session id instead of
   * checking rollout ownership through the local `codex --remote` client's
   * PID—the rollout belongs to the external App Server, not the viewer.
   */
  expectedCodexSessionId?: string;
  /** Working directory the CLI was spawned in; cross-checked against the pid file's
   *  cwd field to reject pid reuse / unrelated processes. */
  cliCwd?: string;
}

export type SubmitRecheckResult = boolean | {
  submitted: boolean;
  cliSessionId?: string;
  /** Byte offset in the matched transcript path immediately BEFORE this
   *  submit's bytes were appended. Adapters whose log can contain rebuilt
   *  history (e.g. NCA v1→v2 migration) use this as a deterministic attach
   *  floor so a path switch never replays pre-live turns into the queue. */
  transcriptFloorOffset?: number;
  /** Transcript path and opened-file identity that produced the floor. Pending
   * attachment must not apply the number to a different path or generation. */
  transcriptFloorPath?: string;
  transcriptFloorFileIdentity?: string;
  /** Positive native ownership of the matched record (see the Codex adapter).
   *  Absent means "submitted, but not proven to be THIS pane's conversation". */
  ownershipProven?: boolean;
  /** Session id of a matched record whose ownership could not be proven yet
   *  (see the Codex adapter). A candidate, never a binding: callers may use it
   *  only after independently proving the observed CLI process owns it. */
  unprovenCliSessionId?: string;
  /** See the writeInput result's `proveConsumed` / `settleConsumed`. */
  proveConsumed?: () => { cliSessionId?: string } | undefined;
  settleConsumed?: () => void;
  /** With `submitted: false`: the CLI may still hold this input in its own
   *  queue. Weak evidence, only good for postponing the verdict: it neither
   *  confirms this submit nor says anything about resending it. */
  maybeQueued?: boolean;
  /** Epoch ms when this write's potentially-owned item was observed leaving
   *  the CLI queue with `queue-operation dequeue`. Unlike maybeQueued, this
   *  distinguishes post-dequeue grace from an input still waiting in the queue. */
  queueDequeueAtMs?: number;
};

/** See {@link CliAdapter.sessionRenameSurface}. */
export type SessionRenameSurface = 'settled' | 'unsubmitted' | 'occupied' | 'blocked' | 'unknown';

/** What the adapter can prove about a failed runner-protocol write.
 *
 * Runner adapters write a framed line and then a newline.  `submitted:false`
 * alone is insufficient for recovery: the line may be untouched, may have
 * been flushed as an invalid fragment, or may still be a complete valid frame
 * waiting in the runner's stdin buffer.  Only the first two dispositions are
 * safe to cancel/retry in the same generation. */
export type RunnerSubmissionDisposition =
  | 'submitted'
  | 'untouched'
  | 'flushed_invalid'
  | 'dirty_unknown';

/** Optional per-input correlation metadata. Adapters that do not need it may
 * ignore it; runner-based adapters use the immutable botmux/Lark turn id to
 * keep protocol ids separate from reply-routing ids. */
export interface WriteInputContext {
  /** Original user-visible text only. Never reconstruct from the prompt. */
  displayText?: string;
  turnId?: string;
  /** Commit worker-side turn/write state after the adapter's pre-write input
   * checks, immediately before the actual paste. A pre-write refusal therefore
   * leaves no durable turn, bridge mark, type-ahead or activation side effects.
   * Returning false vetoes the paste when the worker's generation became stale. */
  beforeSubmit?: () => boolean | void;
  onInputPrepared?: (content: string) => void;
  /** Transport acknowledged both paste and submit key; not a native receipt. */
  onPasteAcknowledged?: () => void;
  /** Durable replay identity. Runner adapters may forward this with turnId so
   * late output from an older attempt cannot settle its successor. */
  dispatchAttempt?: number;
  /** Owned Codex input and adopted TRAE input may carry a fresh correlation marker.
   * An exact post-write history match then proves ownership even when the OS
   * sandbox prevents reading the CLI's open rollout file descriptors. */
  correlateTranscript?: true;
  /** Codex: this input's hook delivers the fixed declarations of the named
   *  botmux session. Their record in the rollout proves ownership instead of a
   *  marker typed into the user's message. */
  hookedSessionId?: string;
  trustedCaller?: TrustedCaller;
  /** codex-app only: this turn is authorized to steer into an active turn. */
  codexAppSteerable?: true;
  codexAppReceiveSteer?: true;
  codexAppSubstituteKey?: string;
  /** A recovered busy runner may only steer this input, never start it. */
  upgradeSteerToken?: string;
  /** Optional local image file paths for runner adapters that load and encode
   *  vision attachments directly at the runner boundary (avoiding base64 over tmux). */
  localImages?: readonly string[];
  /** Asked right before each submit key: has the CLI's input surface been
   *  taken over meanwhile — TRAE's question page popping up between the paste
   *  and its Enter — so the key would answer that page instead of submitting?
   *  See TraeX's writeInput for how an adapter honours it. */
  submitGuard?: SubmitGuard;
}

export interface SubmitGuard {
  /** May reject before any paste bytes, after an adapter's awaited setup. */
  beforeWrite?(): void;
  /** A reason (shown to the user) while the surface is taken, else undefined.
   *  `draft` = the message was pasted and its first Enter is pending (it sits
   *  in the composer under the page); `retry` = a resend of an Enter that
   *  may already have submitted. */
  blocked(phase: 'draft' | 'retry'): Promise<string | undefined>;
  /** False once the CLI this write started on is gone: stop waiting. */
  current(): boolean;
  /** How long a pasted draft may wait for the surface to come back. */
  maxWaitMs: number;
  /** Re-check cadence while waiting. */
  pollMs: number;
}

/** A session discovered on disk that botmux can resume (import) into a topic —
 *  surfaced by `/adopt`'s second filter. Unlike an AdoptableSession (a live
 *  tmux/zellij pane botmux *observes*), this is a stored transcript botmux
 *  re-spawns via `<cli> --resume <cliSessionId>` in `cwd`; the original CLI need
 *  not be running. */
export interface ResumableSession {
  /** Daemon-only scan source: null = legacy Codex default, absent = not captured. */
  codexAdoptHistoryHome?: string | null;
  /** CLI-native session id passed to `--resume` (jsonl basename / rollout
   *  session_meta id / antigravity conversationId). */
  cliSessionId: string;
  /** Working directory the session ran in — where botmux re-spawns the CLI. */
  cwd: string;
  /** Human title, truncated: the CLI's native title when the transcript has
   *  one (Claude-family: customTitle > aiTitle), otherwise the first real user
   *  prompt. */
  title: string;
  /** Epoch ms of last activity (transcript mtime / last submit), for sort + display. */
  lastActivityAt: number;
}

export interface SkillDeliveryCapability {
  readonly nativeKind: 'claude-plugin' | 'skill-root';
  readonly supportsScopedSession: boolean;
  readonly supportsExclusive: boolean;
  /** The adapter accepts skillSystemPrompt in buildArgs and delivers it through
   *  its native system-context channel. Absence selects a visible resume fallback. */
  readonly supportsHistoricalCatalogSystemPrompt?: true;
}

export interface McpGatewayInstallSpec {
  /** 默认写入 CLI 全局配置，session-flag 只在启动参数中投递。 */
  readonly delivery?: 'global-config' | 'session-flag';
  /** 全局配置路径。会话投递时仅用于定位待清理的旧条目。 */
  readonly configPath: string;
  readonly format: 'codex-toml' | 'claude-json' | 'antigravity-json' | 'atomcode-json' | 'qoder-json' | 'onlyloops-json';
}

/** UTF-8 budget for a first prompt baked into launch argv.
 *  Sized for the old inline tmux launch, which tmux rejects past 16,364 packed
 *  bytes ("command too long"): 8 KB plus a ~3.5 KB shell wrapper stayed under
 *  it. tmux panes now read their launch argv from a private file
 *  (backend/pane-launch.ts), so that cap no longer binds; the budget stays so
 *  which first prompts are baked vs typed after startup is unchanged.
 *  Grok, which also bakes `--rules`, uses
 *  {@link GROK_TMUX_INITIAL_PROMPT_ARG_BUDGET}. */
export const TMUX_INITIAL_PROMPT_ARG_BUDGET = 8192;

/** Grok bakes `buildBotmuxSystemPromptText` via `--rules` (~4.5 KB, more with
 *  a skill catalog) next to the positional user turn; 4096 kept that inline
 *  sum near 14 KB. Kept as-is for the same reason as
 *  {@link TMUX_INITIAL_PROMPT_ARG_BUDGET}. */
export const GROK_TMUX_INITIAL_PROMPT_ARG_BUDGET = 4096;

/** Result of {@link CliAdapter.ensureWorkspaceTrust}. `folder` is the key the
 *  CLI itself consults (e.g. a git root), not necessarily the working dir. */
export interface WorkspaceTrustOutcome {
  status: 'trusted' | 'already-trusted' | 'explicitly-untrusted' | 'not-needed' | 'skipped';
  folder: string;
  /** The CLI's trust store that was (or would have been) edited. */
  storePath?: string;
  reason?: string;
}

/** How the most recent buildArgs() adapted to the installed CLI, worth telling
 *  the user once (they can fix it by upgrading). */
export interface CliLaunchNotice {
  kind: 'flag_needs_newer_cli' | 'opencode_auto_needs_newer_cli';
  /** The option left out of the launch. */
  flag: string;
  /** Installed version. */
  version: string;
  /** First version that accepts `flag`. */
  minVersion: string;
}

/** A launch that actually used a previously gated option and can therefore
 * settle older, still-unseen launch notices for that same option. */
export interface CliLaunchResolution {
  kind: 'opencode_auto_needs_newer_cli';
  flag: string;
  version: string;
}

/** Options for {@link CliAdapter.detectModels}. */
export interface CliModelDetectionOptions {
  readonly dshProfile?: string;
  /** Effective process environment after inheritance and configured overlays. */
  env?: NodeJS.ProcessEnv;
  /** Botmux-owned global/Bot overlay promoted through Claude's --settings. */
  settingsEnv?: NodeJS.ProcessEnv;
  /** Claude only: false forbids falling back to the caller's implicit ~/.claude.
   *  An explicit configDir remains allowed. Defaults to true for daemon probes. */
  allowImplicitConfigRoot?: boolean;
  /** `env` belongs to a separately launched core rather than this process:
   *  the probe must run in it and inherit nothing from here. Set by the model
   *  catalog when its caller probes for such a core (the WeCom Dashboard
   *  configuration for its managed core). Adapters whose established probe
   *  runs in this process's own environment switch to `env` only when this
   *  is set; adapters that already use `env` may ignore it. */
  isolatedEnv?: boolean;
  /** Claude Code only: a settings snapshot already read by the catalog cache
   *  layer for this probe generation. When provided, detectClaudeModels uses it
   *  instead of re-reading settings.json, so the cache key identity and the
   *  probed configuration are the same generation (rollback-safe caching). */
  claudeSettingsSnapshot?: import('./claude-model-catalog.js').ClaudeSettingsSnapshot;
}

export interface CliAdapter {
  /** Tools execute in a separate host, outside the worker's isolation boundary. */
  readonly executesOutsideWorker?: boolean;
  /** Authenticated Dashboard navigation to an existing native session. */
  buildSessionWebUrl?(opts: { cliSessionId?: string }): string | null;
  /** A local launcher can delegate execution to an off-host workspace without sharing its cwd. */
  readonly remoteWorkspace?: boolean;
  /** Unique identifier */
  readonly id: string;

  /** Notice for the launch the latest buildArgs() produced; undefined when the
   *  launch is the adapter's normal one. */
  launchNotice?(): CliLaunchNotice | undefined;

  /** Latest buildArgs actually injected a previously gated option. Undefined
   * for unknown versions, disabled bypass and every non-OpenCode adapter. */
  launchResolution?(): CliLaunchResolution | undefined;

  /** Controls whether BotMux uses its routing/session XML envelope or the
   *  non-command service-user envelope. The latter preserves the original
   *  message body but adds a fixed safe prefix so OMP never interprets an
   *  external `/`, `!`, `$ `, `.`, or `c` message as local TUI control input. */
  readonly inputEnvelope?: 'standard' | 'service-user';

  /** Whether the process-wide CLI_EXTRA_ARGS escape hatch may append argv.
   *  Defaults to true. Managed service entrypoints should set false so their
   *  fixed auth/session contract cannot be altered by ambient daemon config. */
  readonly allowExtraArgs?: boolean;

  /** Declarative config target for the process-scoped Botmux MCP Gateway. */
  readonly mcpGateway?: McpGatewayInstallSpec;

  /** Resolved absolute path to the CLI binary */
  readonly resolvedBin: string;

  /** Build spawn arguments (bin comes from resolvedBin).
   *  The backend also spawns the process in `workingDir`; adapters may use the
   *  same value when a CLI needs an explicit workspace-root flag.
   *  When initialPrompt is provided and the adapter supports it, the prompt
   *  is baked into CLI args (e.g. OpenCode's --prompt flag) instead of being written
   *  to stdin after idle detection. */
  buildArgs(opts: {
    sessionId: string;
    resume: boolean;
    workingDir?: string;
    /** CLI-native session id used for resume when it differs from botmux's session id. */
    resumeSessionId?: string;
    /** A default-following session must not restore an older native cwd. */
    resumeInWorkingDir?: boolean;
    /** Report the exact native resume target emitted in this launch's arguments. */
    onResumeTarget?: (sessionId: string) => void;
    /** Maintenance resume with no new input: suppress automatic recap/inference
     *  and require the original thread where the adapter supports strict resume. */
    quietResume?: boolean;
    /** When true, resume the `resumeSessionId` transcript but write forward into a
     *  NEW CLI-native session id instead of the resumed one, leaving the source
     *  transcript untouched — the native "fork/branch a session" primitive
     *  (Claude `--fork-session`, `codex fork`). Only meaningful with resume=true
     *  and a resumeSessionId; adapters whose CLI lacks the primitive ignore it. */
    forkSession?: boolean;
    initialPrompt?: string;
    /** CLI-native display/session title prepared by botmux. Adapters with a
     *  launch-time title flag may consume it; others should ignore it. */
    nativeSessionTitle?: string;
    botName?: string;
    /** Resolved per-bot join bootstrap, frozen for this launch so native-title
     * adapters can distinguish setup instructions from the first real task. */
    groupJoinPrompt?: string;
    /** Persisted normalized bootstrap used to recognize replay after its
     * configured text changes between runner generations. */
    groupJoinTitleBootstrap?: { digest: string; length: number };
    botOpenId?: string;
    /** This bot's larkAppId. Lets injectsSessionContext adapters (genius) resolve
     *  their per-bot built-in skill injection mode for the system-prompt catalog;
     *  inline-prompt CLIs get theirs from session-manager instead. */
    larkAppId?: string;
    /** No-transport session (apiOnly core-only bot OR HTTP virtual chat, i.e.
     *  `!larkTransportEnabled({chatId, apiOnly})`). injectsSessionContext adapters
     *  that build the routing block via `buildBotmuxSystemPromptText`
     *  (claude-code / genius / grok) forward this so the send/@/silence
     *  collaboration block is dropped for a program request/response turn — where
     *  it is both noise and (for usage_silence) a conflict with the per-turn
     *  <botmux_http_response_mode>. Non-injects CLIs get the same gate via
     *  session-manager's buildBotmuxShellHints. Adapters without a routing block
     *  ignore it. */
    noTransport?: boolean;
    /** Whether `botmux send --attention` is valid for this launch's delivery
     *  context (core/attention-send-capability.ts). System-prompt adapters
     *  forward it so unsupported primary / managed-VC / remote-runner /
     *  document-comment sessions do not learn a pre-delivery-rejected command. */
    attentionSendSupported?: boolean;
    /** Trigger-user CLI auth is enabled for this bot. injectsSessionContext
     *  adapters forward it so the credential-boundary block is added to the
     *  system prompt: the governed tools act with ONE person's credentials
     *  while the on-disk store holds everyone else's. A managed lark-cli is
     *  excluded from this claim and described separately by larkToolAppId. */
    triggerUserAuth?: TriggerUserAuthConfig;
    /** Current session's managed lark-cli app id. Injecting adapters use this
     *  to state that lark-cli defaults to the bot even when other tools keep
     *  per-turn initiator credentials. */
    larkToolAppId?: string;
    /** Env the CLI must forward to the SHELL COMMANDS it runs, not merely hold
     *  itself. Codex does not pass its own environment to shell subprocesses,
     *  so the trigger-user wrapper vars (BOTMUX_IDENTITY_BIN / ZDOTDIR /
     *  BASH_ENV / GIT_ASKPASS …) are stripped before `lark-cli` ever runs and
     *  the tool resolves the machine's own login instead. Adapters whose CLI
     *  has such a knob declare these keys; the rest ignore the field, since for
     *  them a plain child inherits the environment anyway. */
    shellSubprocessEnv?: Record<string, string>;
    /** Per-bot `replyDelivery` frozen for this session (core/reply-delivery.ts).
     *  'transcript' → injectsSessionContext adapters reword the routing block:
     *  the final assistant message is auto-forwarded by the daemon, so `botmux
     *  send` is only for mid-turn pushes / attachments / cross-bot @. Omitted or
     *  'send' → today's text byte-for-byte. `noTransport` takes precedence. */
    replyDelivery?: 'send' | 'transcript';
    /** Disable all Botmux-owned prompt and skill injection for this spawn. */
    promptInjection?: 'default' | 'none';
    /** Claude Code only: prompt-cache lifetime written into the process-level
     *  `--settings` as `promptCacheTtl` (global ⊕ bot `promptCache`). */
    promptCacheTtl?: import('../../services/prompt-cache-policy.js').PromptCacheTtl;
    /** 当前受管进程已有可用的 MCP Gateway host。 */
    mcpGatewayActive?: boolean;
    /** Claude Code 的 strict 模式通过 --strict-mcp-config 和 --mcp-config 限制可用 server。 */
    claudeCodeIsolation?: import('../../services/claude-mcp-isolation-policy.js').ClaudeCodeMcpIsolationConfig;
    /** strict MCP 读取白名单定义的实际 .claude.json，包含 BOT_HOME 重定向。 */
    claudeStateJsonPath?: string;
    /** transcript-only: this session is a solo chat (owner + this bot). Drops
     *  the identity routing_rules (no other bot to route to). Ignored for
     *  'send'. */
    solo?: boolean;
    /** Dedicated substitute read-only session. Adapters that cannot hard-enforce
     * the policy reject it at admission; no adapter may silently ignore it. */
    substituteReadOnly?: boolean;
    /** Guarded guest session: install the pre-tool hook, or refuse to start. */
    guestGuard?: boolean;
    /** Frozen six-category manifest for a hard read-only session. */
    readOnlyTools?: import('../../core/read-only-tool-options.js').ReadOnlyToolOptions;
    /** Lead-only chat manager session (claude-code only; ignored by other CLIs): block
     *  file/web/agent tools, mount the dedicated lead-only guard plugin dir, append the lead-only prompt. */
    leadOnly?: boolean;
    /** UI / response language for prompts injected into the CLI (e.g. zh / en). */
    locale?: import('../../i18n/index.js').Locale;
    /** Optional model name from BotConfig.model. Adapters whose CLI accepts a
     *  `--model` flag (or equivalent) inject it here; adapters whose CLI has no
     *  such concept simply ignore the field. Empty / undefined → CLI default. */
    model?: string;
    /** The CJADK Pi launcher resolves --model before native Pi sees it. */
    piLauncher?: 'cjadk';
    /** Process-scoped Codex-compatible provider origin override. Used when the
     *  active model provider shares an origin with a protected business target
     *  and must enter through the session loopback HTTP bridge. */
    modelProviderBaseUrlOverride?: { providerId: string; baseUrl: string };
    /** Optional per-bot turn timeout in milliseconds for runner-based adapters
     *  (dsh / MiniMax). Forwarded as `--turn-timeout-ms`; semantics belong to the runner;
     *  adapters without a runner turn timeout ignore the field. */
    turnTimeoutMs?: number;
    /** Optional per-bot dsh profile name. Forwarded as `--dsh-profile` to the
     *  dsh runner; adapters without a dsh runner ignore the field. */
    dshProfile?: string;
    /** Optional per-turn reasoning effort (codex `model_reasoning_effort`,
     *  traex `model_reasoning_effort`, grok `--reasoning-effort`, claude-code
     *  `--effort`). Only adapters with an explicit reasoning control honor it;
     *  others ignore. Note the accepted set is per-CLI: `ultra` is codex/traex
     *  only — Claude Code rejects it with a warning, so its adapter filters. */
    reasoningEffort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra';
    /** Qoder-only persisted intent; takes precedence over the legacy Codex
     * field only in the qodercli adapter. Other adapters ignore this field. */
    qoderReasoningEffort?: import('../../services/qoder-model-catalog.js').QoderReasoningEffort;
    /** Qoder only: true when an inherited preference may be omitted on an
     * incompatible model; explicit topic pin effort must fail observably. */
    reasoningEffortOptional?: boolean;
    codexAppResumePin?: 'model' | 'model-effort';
    /** Codex App only: the worker's authoritative live-gate verdict for the
     *  rejected pin effort. Serialized to the runner so its fallback gate never
     *  re-adjudicates (and reverses an `unconfirmed` drop) and notices keep the
     *  right reason. */
    codexAppResumePinGateDrop?: {
      effort: string;
      model?: string;
      supported: readonly string[];
      catalog: boolean;
      unconfirmed?: boolean;
    };
    /** Claude Code only: this session's live-card Advisor choice
     *  (services/claude-advisor-session.ts). Other adapters ignore it. */
    claudeAdvisor?: import('../../services/claude-advisor-session.js').ClaudeAdvisorLaunch;
    /** Codex App only: whether its runner may use the bare local
     * `codex debug models` catalogue when a missing-thread resume falls back to
     * a fresh thread/start. False for wrappers, Codex profiles and remote
     * backends, whose actual provider the bare catalogue cannot attest. */
    allowCodexReasoningCatalog?: boolean;
    /** Codex-only thread service tier. Missing inherits the executor's config. */
    codexProfile?: string;
    serviceTier?: CodexServiceTier;
    /** Optional TraeX process-scoped backend variant. Missing means inherit
     * the user's TraeX global configuration; all non-TraeX adapters ignore it. */
    modelBackendVariant?: 'standard' | 'max';
    /** When true, do not add adapter-default flags that bypass CLI approvals or disable sandboxing. */
    disableCliBypass?: boolean;
    /** Qoder CLI only: startup permission mode ('default' | 'acceptEdits' | 'auto' | 'dontAsk' | 'yolo').
     *  Subject to `disableCliBypass` as a hard ceiling (never emits 'yolo' when disableCliBypass is true). */
    qoderPermissionMode?: string;
    /** True when spawning an unattended workflow-node session. Adapters that support
     *  configurable startup permission modes (Qoder) use this to avoid stalling on
     *  interactive Ask cards unless `disableCliBypass` explicitly caps elevation. */
    workflowNodeSession?: boolean;
    /** Version of the CLI binary this spawn will run ("1.17.11", "2.1.4", …), as
     *  last probed by the daemon (`getCurrentCliVersion`). Adapters use it to gate
     *  flags that only newer releases accept — passing an unknown flag makes some
     *  CLIs print help and exit 1, which the daemon amplifies into a crash loop.
     *  Missing or "unknown" means "not probed": adapters must then behave as if the
     *  flag is unsupported (keep the old argv) rather than guess. */
    cliVersion?: string;
    /** True when attaching to an existing process; its version may differ from the installation. */
    reattach?: boolean;
    /** CLI version recorded when the surviving persistent pane was originally launched.
     *  Distinct from `cliVersion` (the currently installed binary on disk), so adapters
     *  can safely keep capabilities proven for the running process across worker reattaches
     *  without assuming an upgraded installation applies to an older surviving pane. */
    reattachCliVersion?: string;
    /** Codex App only: restricted local browser extension bridge. */
    codexBrowser?: import('../../core/codex-browser-config.js').CodexBrowserConfig;
    /** Codex-family only: when true (default from the global `bypassCodexHookTrust`
     *  toggle, still ANDed with `!disableCliBypass` by the worker), pass
     *  `--dangerously-bypass-hook-trust` so a headless plain-TUI launch does not
     *  wedge on Codex 0.14x's interactive "Press t to trust" gate. Undefined ⇒
     *  treated as false by adapters (the worker always sends an explicit boolean
     *  for codex/traex). Does NOT apply to `--remote`/app-server/exec paths. */
    bypassHookTrust?: boolean;
    /** Codex-family (codex/traex/coco): suppress the low-quota model-switch picker per process.
     *  The worker supplies the global default-ON setting; false/absent adds no override. */
    hideRateLimitModelNudge?: boolean;
    /** Optional session-scoped skill plugin/root prepared by botmux. */
    skillPluginDir?: string;
    /** Claude-family native resume: system-level revocation of historical
     * text Skill catalogs, including sessions upgraded without a ledger. */
    skillSystemPrompt?: string;
    /** Claude Code only: latest Compiled Wiki block appended to the system prompt,
     * never to the visible PTY user turn. Recomputed on every spawn/resume. */
    wikiSystemPrompt?: string;
    /** Exact per-session transcript dir the worker re-opened read-write inside
     *  the oncall file sandbox (the shared sessions tree around it is masked).
     *  Set only for adapters declaring `sandboxSessionDir` and only when that
     *  sandbox is on; the adapter must point its CLI at it. */
    sandboxSessionDir?: string;
    /** True when this launch runs inside the throwaway COW scratch sandbox. */
    scratchMode?: boolean;
    /** True when this session runs under per-bot read isolation (the worker
     *  wraps the whole CLI process in a Seatbelt sandbox). Adapters use it for
     *  isolation-specific spawn tweaks only (e.g. Codex forwards its env to
     *  shell subprocesses so `botmux send` finds its cred file) — the isolation
     *  itself is enforced worker-side, not via CLI args. */
    readIsolation?: boolean;
    /** Hybrid Codex input mode. When set, the codex adapter launches the TUI as
     *  a client of an external app-server (`--remote <ws>`) and resumes the
     *  botmux-owned thread, so user input is delivered via JSON-RPC (turn/start)
     *  instead of a drop-prone tmux paste. Both are set together or neither. */
    remoteWsUrl?: string;
    remoteThreadId?: string;
    sharedThreadDefaults?: { model?: string; reasoningEffort?: string };
    /** TraeCode only: process-scoped PreToolUse command for native spawn_agent.
     *  The worker supplies this for every managed model-owning Trae process. */
    nativeSubagentRuntimeHookCommand?: string;
    /** This bot's own `env` from bots.json (already sanitized by the worker).
     *  The same vars always reach the CLI as process env (pane injectEnv), but
     *  for CLIs whose SETTINGS-file `env` map is applied ON TOP of inherited
     *  process env (claude family: the user's ~/.claude/settings.json env
     *  overwrites pane env at startup), that delivery loses to whatever the
     *  user's global settings say — a bot configured with its own
     *  ANTHROPIC_BASE_URL/AUTH_TOKEN/MODEL silently runs on the user's default
     *  provider instead. Adapters with such a settings source SHOULD promote
     *  these vars into their highest-precedence one (claude: `--settings`).
     *  Other adapters ignore the field. */
    settingsEnv?: Record<string, string>;
    /** Host path where the adapter may persist a settings FILE carrying
     *  settingsEnv (secrets like ANTHROPIC_AUTH_TOKEN must never travel via
     *  inline `--settings <json>` — argv is world-readable through `ps`). The
     *  worker only supplies a path whose location the CLI can read in every
     *  mode (redirected/sandboxed → inside the effective CLI data dir; plain →
     *  per-bot BOT_HOME). Absent ⇒ the adapter must NOT inline secrets into
     *  argv; it falls back to process-env-only delivery (the old behavior). */
    settingsFilePath?: string;
    /** Policy-filtered base environment before `envUnset` and `env` overlay
     *  (e.g. `buildSessionChildEnv` under `envPolicy: strict`). Defaults to
     *  `process.env` when omitted. */
    baseEnv?: NodeJS.ProcessEnv;
    /** Effective environment for the CLI process (including sanitized per-bot env
     *  from bots.json). Passed so adapters discovering configuration or system
     *  prompt files can inspect the effective environment without mutating
     *  the worker process.env. */
    env?: NodeJS.ProcessEnv;
    /** Composed session removals applied to the inherited environment BEFORE
     *  `env` is overlaid. Adapters that resolve a config/data home while building
     *  argv must apply the same ordering as the eventual CLI child environment. */
    envUnset?: readonly string[];
    /** Extra arguments passed to the CLI via CLI_EXTRA_ARGS or configuration. */
    extraArgs?: string[];
    /** Additional workspace directories explicitly allowed for this session
     *  (e.g. validated directory entries from `sandboxPaths.readWrite` /
     *  `readOnly`). Adapters whose CLI supports multi-directory workspace flags
     *  (such as Qoder CLI `--add-dir`) forward sanitized entries; others ignore it. */
    additionalDirs?: readonly string[];
    /** Explicit project trust override passed down to adapters with trust policies. */
    trustOverride?: boolean;
    /** Project trust state from session context if resolved. */
    projectTrusted?: boolean;
    /** Antigravity terminal only: relative `--app_data_dir` name under `~/.gemini`
     *  for per-topic state isolation on fresh/cold spawns. */
    antigravityStateName?: string;
    /** Antigravity terminal only: resolved host path to the topic's authoritative
     *  state root (isolated topic dir when prepared, else shared `~/.gemini/antigravity-cli`). */
    antigravityStateDir?: string;
    /** Antigravity terminal only: attach as a thin `--server` client to an
     *  already-running shared CLI server (`agy server` / `agy remote-control`). */
    antigravitySharedServer?: boolean;
  }): string[];

  /** Re-derive launch-dependent capabilities after the backend's ACTUAL spawn
   *  outcome is known. buildArgs() runs before the backend spawn and decides
   *  from the predicted reattach flag; a backend may downgrade a predicted
   *  reattach to a fresh spawn (e.g. a missing Zellij session), in which case
   *  the live process runs the on-disk CLI version rather than the persisted
   *  launch version. The worker calls this with the real `isReattach` result
   *  before any input is written. Adapters without launch-capability caching
   *  omit it. */
  applySpawnOutcome?(outcome: {
    reattach: boolean;
    /** Currently installed/probed CLI version of the freshly spawned process. */
    cliVersion?: string;
    /** Persisted version of the originally launched surviving pane (reattach). */
    reattachCliVersion?: string;
  }): void;

  /** Adapter-specific chance to rewrite the first prompt before buildArgs sees
   *  it. Used for CLIs that support file positional args for long prompts: the
   *  worker can still treat the prompt as args-baked and skip stdin fallback. */
  prepareInitialPromptArg?(opts: {
    initialPrompt: string;
    sessionId: string;
    sessionDataDir?: string;
  }): {
    initialPrompt: string;
    readonlyRoots?: string[];
    cleanupPaths?: string[];
    cleanupDirs?: string[];
    /** Safe, short TUI input used only when worker policy must defer this
     * prepared argv prompt (startup commands, durable cold-start, etc.). */
    deferredInput?: {
      content: string;
      additionalArgs?: string[];
      env?: Record<string, string>;
    };
  };

  /** When true, the adapter passes the initial prompt via CLI args (e.g. -i).
   *  The worker skips queuing the prompt for stdin write unless another
   *  defer condition routes it through the post-start input queue. */
  readonly passesInitialPromptViaArgs?: boolean;

  /** Only meaningful with passesInitialPromptViaArgs. If set, prompts whose
   *  UTF-8 byte length is GREATER than this adapter-specific limit are not
   *  baked into launch args; the worker defers them to the normal post-start
   *  input queue. The budget dates from the old inline tmux launch, whose
   *  command string tmux capped far below OS ARG_MAX; panes now read the full
   *  launch argv from a private pane-launch file, so that cap no longer binds
   *  and the number is retained only to keep the args-baked vs queued split
   *  unchanged. */
  readonly maxInitialPromptArgBytes?: number;

  /** Only meaningful with passesInitialPromptViaArgs. When true, the CLI
   *  silently drops its initial-prompt launch flag on a RESUME spawn (e.g.
   *  OpenCode applies `--prompt` to new sessions only and ignores it with
   *  `-s <id>`), so the worker routes the initial prompt through the normal
   *  input queue instead of baking it into args — otherwise the message that
   *  triggered the resume would be lost. */
  readonly initialPromptArgsIgnoredOnResume?: boolean;

  readonly durableInitialPromptViaArgs?: boolean;
  captureInitialPromptArgSubmission?(): number | null;
  confirmInitialPromptArgSubmission?(
    baseline: number | null,
    content: string,
  ): Promise<{
    submitted: boolean;
    cliSessionId?: string;
    recheck?: () => SubmitRecheckResult | Promise<SubmitRecheckResult>;
  }>;
  findInitialPromptArgSubmission?(baseline: number, content: string): {
    submitted: boolean;
    cliSessionId?: string;
    /** The store could not be read this time (gone, unopenable, query
     *  failed): `submitted: false` is then no evidence the prompt is absent. */
    unreadable?: true;
  };
  isInitialPromptComplete?(baseline: number, cliSessionId: string): boolean;

  readonly rawCommandInputMode?: 'paste-line';
  readonly rawCommandSettleMs?: number;

  /**
   * True when the CLI runs behind a long-lived stdin bridge that only accepts
   * its OWN framed line protocol (e.g. MiniMax Code's `minimax-runner`:
   * `<prefix><base64><CR>`). When set, EVERY input path — ordinary turns AND
   * raw passthrough (typed slash commands, v3 goal-mode's first dispatch,
   * startup command lines) — must go through {@link writeInput}, which owns
   * the runner's pre-flush / chunking / submit-retry / ambiguous-disposition
   * protocol. Typing a literal line via the generic raw writer would be
   * rejected by the runner ("ignoring non-frame input"), and a half-written
   * frame could merge with the next line into one dropped blob that a plain
   * writer would still report as accepted.
   */
  readonly runnerFramedInput?: boolean;

  /** Build a shell command string the user can paste into a terminal to
   *  resume this CLI session locally — independent of botmux. Used by the
   *  "session closed" card so users have an obvious way to keep the
   *  conversation outside the bot.
   *
   *  Returns `null` when the CLI doesn't support precise per-session resume
   *  from CLI args (e.g. a "latest only" mode), or when the CLI-native
   *  session id can't be resolved (e.g. codex history file is missing).
   *  The card falls back to a static note in those cases.
   *
   *  Implementations should print the *default* binary name (`claude`,
   *  `codex`, etc.) rather than `cliPathOverride` — the override is a
   *  server-side setting and users running the command on their own
   *  laptop usually have the default binary on PATH. */
  buildResumeCommand?(opts: {
    sessionId: string;
    /** CLI-native session id from session.cliSessionId, when available. */
    cliSessionId?: string;
  }): string | null;

  /** Non-secret environment required by the local/copy-paste resume command.
   * Callers apply it AFTER executable/wrapper decoration, so the string returned
   * by buildResumeCommand keeps its existing grammar. `env` is the same per-bot
   * overlay supplied to buildArgs, not a request to serialize the whole process
   * environment. Implementations must allowlist individual location variables
   * (never credentials/tokens) and return only those needed for resume. */
  buildResumeCommandEnv?(opts: {
    env?: NodeJS.ProcessEnv;
    /** Removals applied to inherited values before the explicit `env` overlay,
     *  matching buildArgs and the native child environment. */
    envUnset?: readonly string[];
  }): Readonly<Record<string, string>> | undefined;

  /** Adapter-allowlisted variables that the copied/local resume shell must
   *  actually unset, not merely leave without an assignment. */
  buildResumeCommandEnvUnset?(opts: {
    env?: NodeJS.ProcessEnv;
    envUnset?: readonly string[];
  }): readonly string[] | undefined;

  /** True when this adapter's `buildArgs` can only resume a PRECISE
   *  `resumeSessionId` — a resume without one silently starts a FRESH session
   *  (no `--continue` / "latest" fallback, which would risk loading a SIBLING
   *  botmux session's conversation). The worker treats resume-without-id as a
   *  fresh-demotion (drops resume, emits the existing "历史会话无法恢复" notice
   *  once) so upper layers never describe a fresh launch as "history restored".
   *  Adapters that can always resume (botmux sessionId IS the CLI session id,
   *  e.g. claude-code/grok) or that ignore resume entirely leave this unset. */
  readonly resumeRequiresCliSessionId?: boolean;

  /** Native CLIs with an interactive fork command run it before the worker
   * publishes prompt_ready or admits input. Return only the independently
   * confirmed child id; a stale generation must never publish a result. */
  forkSessionAfterReady?(opts: {
    sourceSessionId: string;
    sendCommand: (command: string) => Promise<void>;
    captureScreen: () => string;
    isCurrent: () => boolean;
  }): Promise<string>;

  /** Exact active identity for a CLI which can rotate its native session in one
   * process (Antigravity /fork; CodeBuddy /clear and /new). Prefer over the
   * generic first-FD probe. Implementations must apply their own ownership /
   * ambiguity gates rather than guessing the newest transcript. */
  resolveActiveSessionId?(pty: Pick<PtyHandle, 'cliPid' | 'cliCwd'>): string | undefined;

  /** Atomic identity + provenance when the adapter has both an authoritative
   * native stream log and weaker process/fd discovery. Cold-resume policy must
   * fence only the latter without rejecting a later native-log `/new`. */
  resolveActiveSessionIdObservation?(pty: Pick<PtyHandle, 'cliPid' | 'cliCwd'>): {
    sessionId: string;
    source: 'native-log' | 'process-discovery';
  } | undefined;

  /** True when this adapter finds the native session to resume by itself
   *  from the botmux session id (Kimi: its index + wire logs; the
   *  session it was started under), so no `cliSessionId` is needed. Whether a
   *  resume restores history is then exactly what `checkResumeTargetExists`
   *  answers; upper layers (resume receipt, closed card) ask it instead of
   *  assuming either way. */
  readonly resumeFindsOwnSession?: boolean;

  /** This adapter performs asynchronous input-surface prechecks and invokes
   * `context.beforeSubmit` only after they pass. The worker must therefore not
   * also commit normal-write state through the transaction's early beforeWrite
   * hook. Adapters without this capability retain the legacy beforeWrite path. */
  readonly writeInputDefersPreparation?: true;

  /** Immediate submit evidence may come from a history shared by sibling
   *  conversations. Workers must require positive native ownership before using
   *  it as durable prompt-catalog delivery proof. Transports with their own
   *  direct/RPC acknowledgement leave this marker unset. */
  readonly sharedHistorySubmitEvidence?: true;

  /** Write user input to PTY. May fire writes asynchronously (e.g. Aiden delayed Enter).
   *  Resolves when all writes are complete.
   *
   *  Return value is optional: adapters that can verify the submit (e.g. Claude
   *  Code via session JSONL) return `{ submitted: false }` when all retries
   *  failed, so the worker can surface that to the user. `void` / undefined
   *  means "no verification performed, assume OK".
   *
   *  When `submitted === false`, adapters may attach a `recheck` closure that
   *  re-scans the transcript on demand. The worker calls it after a delay so
   *  slow-path submits (cold-start, slow UserPromptSubmit hooks, busy disk)
   *  that landed *after* the in-band retry budget exhausted are recognised
   *  and the user_notify warning is suppressed. The closure must be cheap
   *  and idempotent — worker may invoke it multiple times. */
  writeInput(
    pty: PtyHandle,
    content: string,
    context?: WriteInputContext,
  ): Promise<void | {
    submitted: boolean;
    cliSessionId?: string;
    /** Byte offset in the matched transcript immediately before this submit's
     *  bytes; lets a rebuilt-log path switch skip pre-live history. See
     *  SubmitRecheckResult.transcriptFloorOffset. */
    transcriptFloorOffset?: number;
    transcriptFloorPath?: string;
    transcriptFloorFileIdentity?: string;
    /** Positive native ownership of the submit evidence; see SubmitRecheckResult. */
    ownershipProven?: boolean;
    /** Not-yet-owned session id candidate; see SubmitRecheckResult. */
    unprovenCliSessionId?: string;
    submissionDisposition?: RunnerSubmissionDisposition;
    /** Non-transient reason when the adapter knows submission is impossible
     *  without waiting for transcript confirmation (for example an unsupported
     *  terminal keybinding). Worker surfaces this immediately. */
    failureReason?: string;
    recheck?: () => SubmitRecheckResult | Promise<SubmitRecheckResult>;
    /** The paste itself may have been partial. Keep receipt checks read-only
     *  even if the composer later appears to contain the intended draft. */
    pasteUnconfirmed?: true;
    /** The input may have landed but consumption is not proven yet: a read-only probe the worker
     *  may poll later (without blocking the write path) for the same proof
     *  `ownershipProven` would have carried. Returns the owned native session
     *  once proven. Never re-sends input. */
    proveConsumed?: () => { cliSessionId?: string } | undefined;
    /** The probed input's turn reached its terminal unproven: release it so
     *  it can no longer claim a record. */
    settleConsumed?: () => void;
  }>;

  /** Prepare a literal native command line before raw passthrough. The returned
   *  line is what the backend writes. Adapters can attach process-unique proof
   *  to native session resets (CodeBuddy /clear and /new) so the replacement
   *  transcript can be identified without guessing from a shared cwd. */
  prepareRawCommand?(command: string): string;

  /** Press the composer's SUBMIT key once for a draft already parked in the
   *  input box (the cold-start late-SessionStart re-submit path). Must use the
   *  same key resolution as {@link writeInput}: users can remap submit
   *  (keybindings.json / CLAUDE_CODE_SUBMIT_KEY) and bind plain Enter to
   *  chat:newline, in which case sending Enter would merely insert a newline.
   *  Returns false when no terminal-sendable submit key is configured or the
   *  backend could not confirm the send (ambiguous — callers must not retry on
   *  a guess). Adapters without this method get a plain Enter. */
  pressComposerSubmit?(pty: PtyHandle): boolean;

  /** Optional deterministic evidence that a slash-command LINE typed into the
   *  TUI (a bot startup command such as `/effort xhigh`) was executed, e.g.
   *  Claude Code's transcript `<command-name>/effort</command-name>` record.
   *  Called right before the line is typed so the adapter can take its
   *  baseline; the returned probe is polled afterwards and must be cheap.
   *  Returns undefined when no such evidence is available — the worker then
   *  falls back to PTY evidence (output after the submit key, then the prompt). */
  commandExecutionProbe?(pty: PtyHandle, commandLine: string): (() => boolean) | undefined;

  /** Wait for the first startup command to be accepted by a newly drawn TUI. */
  readonly waitForStartupCommandInput?: (pty: PtyHandle, isCurrent: () => boolean) => Promise<void>;

  /** Optional: a confirmation dialog the CLI raised for a startup-command LINE
   *  botmux typed itself (e.g. Claude Code's "Change effort level?" prompt-cache
   *  warning after `/effort max` in a resumed conversation). The worker passes
   *  its authoritative screen while that command is still unconfirmed.
   *  `accept: true` — the line's own argument already answers the dialog and
   *  Enter on the focused option accepts it (the worker presses Enter);
   *  `accept: false` — such a dialog is up but must stay for a person (the
   *  queue stays held behind the command). null when no dialog for this line
   *  is on screen. Pure and cheap: called at most once a second. */
  startupCommandConfirmation?(screen: string, commandLine: string): { accept: boolean; detail: string } | null;

  /** Optional structured input path for adapters whose protocol can keep
   * application context out of the visible user message. The worker calls this
   * only when a typed sidecar is present; every other adapter continues through
   * writeInput with byte-for-byte legacy content. */
  writeStructuredInput?(
    pty: PtyHandle,
    content: string,
    codexAppInput: CodexAppTurnInput,
    context?: WriteInputContext,
  ): Promise<void | {
    submitted: boolean;
    cliSessionId?: string;
    submissionDisposition?: RunnerSubmissionDisposition;
    failureReason?: string;
    recheck?: () => SubmitRecheckResult | Promise<SubmitRecheckResult>;
  }>;

  /** Optional: absolute path (with ~ expansion handled by caller) to the CLI's
   *  skill directory.  When set, `ensureSkills` will write/refresh skill files
   *  into `{skillsDir}/<skillName>/SKILL.md`.  Undefined = this CLI does not
   *  support skills (or has a non-standard layout not yet integrated). */
  readonly skillsDir?: string;

  /** Optional: resolve the effective global skills directory for a spawn's
   *  child env override (e.g. per-bot `ATOMCODE_HOME`/`QODER_CONFIG_DIR`/`HOME` or `envUnset`).
   *  Used by zero-prompt preflight so an isolated home is neither falsely
   *  rejected nor skipped when contaminated. */
  resolveSkillsDir?(opts: { baseEnv?: NodeJS.ProcessEnv; env?: NodeJS.ProcessEnv; envUnset?: readonly string[] }): string | undefined;

  /** Optional: absolute path (with ~ expansion handled by caller) to a Claude
   *  Code *plugin* root. When set, built-in skills are written into
   *  `{pluginDir}/skills/<name>/SKILL.md` alongside a `.claude-plugin/plugin.json`
   *  manifest, and the adapter passes `--plugin-dir {pluginDir}` at spawn so the
   *  skills are scoped to botmux-spawned sessions only — they never land in the
   *  user's global `~/.claude/skills`, so a standalone `claude` won't surface
   *  (and mis-fire) them. NOT mutually exclusive with `skillsDir`: an adapter
   *  may set both — pluginDir delivers botmux's built-ins per-session while
   *  skillsDir stays the discovery root for the user's OWN standalone-CLI
   *  skills (pi / oh-my-pi / cursor set both). When both are present,
   *  buildNewTopicBlocks skips the prompt-side built-in catalog so the skills
   *  are delivered exactly once (native plugin, no inline catalog). */
  readonly pluginDir?: string;

  /** Optional native skill delivery support for user/team custom skills.
   *  This is separate from `skillsDir`/`pluginDir`, which are still used by
   *  botmux-owned built-in bridge skills. */
  readonly skillDelivery?: SkillDeliveryCapability;

  /** hook 安装描述：spawn 时写入各 CLI 的 hook 配置，使 askUserQuestion 事件转发到
   *  `botmux hook <cliId>`。undefined = 不通过 hook 接管 askUserQuestion。 */
  readonly hookInstall?: {
    /** 待写入的配置文件路径（~ 由 installer 展开）。 */
    readonly configPath: string;
    /** 写入格式：决定 installer 如何合并进既有配置。 */
    readonly format: 'claude-settings' | 'codex-hooks' | 'opencode-plugin' | 'opencode2-plugin' | 'grok-hooks' | 'zcode-hooks' | 'antigravity-hooks';
    /** 可选：SessionStart「真就绪」hook 命令。
     *  - claude-settings：写进全局 settings.json（兼进程级 --settings）
     *  - grok-hooks：写进 `~/.grok/hooks/*.json` 的 SessionStart
     *  命令缺 BOTMUX_* env 时静默 exit 0，不扰独立 CLI。 */
    readonly sessionStartCommand?: string;
    /** 原生 Claude PreCompact 维护事件，不触发 prompt-ready。 */
    readonly preCompactCommand?: string;
    /** 可选：UserPromptSubmit per-turn 上下文 hook 命令（#794）。
     *  - claude-settings：写进全局 settings.json 的 hooks.UserPromptSubmit
     *  hook 子进程按 stdin 的 prompt 内容指纹读回 daemon 预写的 sidecar，
     *  以 additionalContext 注入为该轮 system-reminder；缺 env/未命中时
     *  空输出 exit 0（fail-open）。 */
    readonly userPromptSubmitCommand?: string;
    /** 可选：StopFailure hook 命令。
     *  - claude-settings：写进全局 settings.json 的 hooks.StopFailure
     *  Claude 只在回合因 API 错误结束时跑它（不跑 Stop），worker 据此兜底
     *  transcript 没收口的失败回合；缺 env 时静默 exit 0。 */
    readonly stopFailureCommand?: string;
  };

  /** true = 该 CLI 的 Hook 已接管 askUserQuestion（不再装 botmux-ask
   *  skill 兜底）。注入机制由各 adapter 自行决定（Claude 走 --settings、
   *  OpenCode 走插件、CoCo 走 ensureAskHook）。 */
  readonly asksViaHook?: boolean;

  /** The CLI's own native question page that the worker bridges to a Lark
   *  question card on the terminal path (no RPC input): `traex` = TRAE CLI's
   *  `AskUserQuestion` "Questions" panel (utils/traex-question-page.ts). While
   *  it is on screen queued input is held off it, the quiet screen does not
   *  end the turn, and the card's answer is entered as verified keys
   *  (core/traex-question-bridge.ts). Undefined = no such page. */
  readonly nativeQuestionPage?: 'traex';

  /** 命令式 hook 安装钩子：适用于无法靠纯写文件完成、需要 spawn CLI 子命令的场景
   *  （CoCo 需要 `coco plugin install`）。声明式写文件的 CLI 用 `hookInstall`；本方法
   *  与 `hookInstall` 互斥。每个 daemon 生命周期由 ensureCliSkills 调用一次。
   *  实现内部自行 try/catch，失败只 warn 不抛。 */
  ensureAskHook?(): void;

  /** Completion marker regex (beyond generic quiescence). undefined = quiescence only. */
  readonly completionPattern?: RegExp;

  /** Busy marker regex — matches when the CLI is explicitly rendering a
   *  still-running state. Used for re-attached persistent sessions where there
   *  may be no new PTY output: if the current screen does NOT match this marker,
   *  the worker may safely let quiescence mark the session idle. */
  readonly busyPattern?: RegExp;

  /**
   * Optional runtime session busy check against the CLI's native state store
   * (e.g. OpenCode SQLite db). When true, suppresses premature idle detection
   * even if PTY output has quiesced.
   */
  readonly isSessionBusy?: (opts: {
    sessionId: string;
    cliSessionId?: string;
    /** Only supplied for an authoritative current viewport. Adapters may use
     * explicit terminal interruption evidence when native state omits it. */
    getCurrentScreen?: () => string;
    /** 该会话对应的 CLI 进程是否存活（worker 持有 pane 子进程 pid）：
     *  - true：进程存活。native state 里存在「回合未闭合」结构信号时应判忙，
     *    即使状态库长时间无写入——前台长工具期间落库可能静默数分钟
     *    （实测 opencode2 sleep 150：149s 零行更新，progress 为 ephemeral）；
     *  - false：进程已退出，未闭合结构按崩溃 / 孤儿 fail-open；
     *  - undefined：拿不到 pid（如无 pid 的 adopt），适配器回退到自身的
     *    状态库时效窗口。 */
    isCliProcessAlive?: () => boolean | undefined;
  }) => boolean;

  /** Opt-in positive marker for an idle→working edge observed in PTY output.
   *  Kept separate from busyPattern because transcript/full-screen redraws may
   *  contain old busy text; existing adapters remain opt-out by default. */
  readonly idleToBusyPattern?: RegExp;

  /** Opt-in PRE-idle busy latch for static busy screens that emit no further
   *  PTY bytes after the initial render (e.g. a capacity-queue notice drawn
   *  alongside a readyPattern status bar). Unlike busyPattern — a viewport
   *  probe that only runs on backends whose screen cache is authoritative for
   *  mutation — this consumes raw PTY evidence inside IdleDetector, so it also
   *  holds on backends where screen capture must not mutate state (ZMX):
   *  while latched, screen-derived idle is suppressed until a PTY chunk with
   *  explicit composer evidence (staticBusyClearPattern) redraws AFTER the
   *  last queue marker. The latch is set from the rolling outputTail (queue
   *  markers can be split across chunks); clear is decided by the LAST
   *  static/clear evidence position within the current chunk. reset() rebases
   *  it. External structured completion (fireIdle) bypasses the latch — it is
   *  authoritative independently of the screen observer. */
  readonly staticBusyPattern?: RegExp;

  /** Opt-in CLEAR pattern for the pre-idle static-busy latch. Matches the
   *  real composer prompt (e.g. line-start ›/❯) so the latch can clear when
   *  the queue screen redraws into the composer. Must NOT match the status
   *  bar (e.g. `\d+% left`) — the queue screen itself carries a status bar,
   *  so the broad readyPattern can never clear the latch. Only tested against
   *  the CURRENT chunk (fresh composer evidence), not the rolling tail. */
  readonly staticBusyClearPattern?: RegExp;

  /** Ready marker regex — matches when the CLI's input prompt is rendered and
   *  functional.  When set, the idle detector suppresses quiescence-based idle
   *  until this pattern appears in the PTY output.  Checked every cycle (reset
   *  after each prompt), so it gates EVERY idle detection, not just startup.
   *
   *  Examples: CoCo `⏵⏵` status bar, Codex `›` prompt indicator. */
  readonly readyPattern?: RegExp;

  /** Stricter sibling of `readyPattern` that recognizes ONLY evidence the CLI
   *  already emitted before a weak rule-joined arm was added to readyPattern.
   *  When a ready match fails this pattern too, the IdleDetector tags the
   *  evidence as weak (`isReadyEvidenceWeak()`): a cursor-addressed repaint
   *  whose prompt is joined to a horizontal rule in the stripped byte stream
   *  can be a loading cell or an unsent draft rather than an initialized
   *  composer. The worker consults the rendered viewport predicate before
   *  acting on weak evidence during the first prompt. Undefined means the
   *  adapter has no weak arm and all matches are strong. */
  readonly readyPatternStrong?: RegExp;

  /** Optional first-start screen gate. Some CLIs draw their composer before
   * initialization finishes. A pending marker holds screen idle and queued
   * input until startupReadyPattern or an authoritative transcript idle.
   * It survives per-turn resets and is retired once per IdleDetector/spawn. */
  readonly startupPendingPattern?: RegExp;
  readonly startupReadyPattern?: RegExp;
  /** Resume can replace the loading banner with restored history. After this
   * marker, a quiet authoritative viewport may prove initialization instead. */
  readonly startupResume?: {
    historyPattern: RegExp;
    isReady: (screen: string) => boolean;
  };
  /** Optional positive initialization evidence from a complete backend history
   * snapshot. Must reject stale prompts, loading, dialogs, and unsent drafts.
   * This only releases startup type-ahead; it never proves an idle/turn boundary. */
  readonly startupReadyFromHistory?: (history: string) => boolean;
  /** Positive evidence, judged on the backend's own cells and cursor, that the
   * input box is empty and accepts a write now: the verdict the adapter's
   * writeInput enforces. When defined and the backend reports its input state,
   * a fresh spawn's first write waits for it instead of readyPattern, and the
   * first-prompt soft timeout releases on it. */
  readonly inputBoxReady?: (state: { viewport: string; cursor: { x: number; y: number } }) => boolean;
  /** The pre-write input-box check writeInput starts with, run on a spawn's
   * opening input before it leaves the worker's queue: a refusal (the reason)
   * keeps it queued until inputBoxReady holds again instead of failing it. */
  readonly settleInputBox?: (pty: PtyHandle) => Promise<string | undefined>;

  /**
   * Longer PTY-silence window used ONLY before this CLI process's FIRST idle
   * (per IdleDetector instance; per-turn reset() does not restore it). Intended
   * for adapters with readyPattern===undefined whose Bubble Tea style TUI can
   * still be booting after the default 2s quiet window (OpenCode): the first
   * queued message then waits this long before being pasted; every later cycle
   * uses the normal quiescence. Ignored for adapters that define readyPattern
   * (their prompt anchor gates quiescence already). The worker's first-prompt
   * soft/hard timeouts remain the outer bound.
   */
  readonly firstPromptQuiescenceMs?: number;

  /** When true, the adapter injects a `SessionStart` hook that calls
   *  `botmux session-ready` once the CLI's input box is genuinely rendered —
   *  Claude-family via its effective settings.json, Grok via its global
   *  `hooks/*.json` (see `hookInstall`). The worker arms
   *  a ready-gate on this flag and holds the FIRST prompt until the signal
   *  arrives (or a fallback timeout), so a startup launcher's selector `❯` —
   *  which falsely matches `readyPattern` — can't trip an early flush that
   *  the selector eats. undefined/false → no gate (every other CLI behaves
   *  exactly as before). */
  readonly injectsReadyHook?: boolean;

  /** When true, the adapter injects `BOTMUX_TURN_IDLE_COMMAND`
   *  (`botmux __turn-idle-v2`) so an integration running INSIDE the CLI process can
   *  report a structured end-of-turn idle edge (dsh-tui: its cordis wrapper
   *  plugin listens to `agent/status === 'idle'`). The worker forwards such a
   *  report to `idleDetector.fireIdle()` only when it names the worker's own
   *  current turn — a PTY-quiescence-free completion path for TUIs that
   *  repaint while idle, and never a bypass of the turn fence.
   *  undefined/false → no env, no channel (every other CLI is unchanged). */
  readonly injectsTurnIdleHook?: boolean;

  /** Explicit opt-in for `injectsReadyHook` adapters whose ready-gate fallback
   *  must not pre-empt their own first-prompt hard cap: the fallback is aligned
   *  with FIRST_PROMPT_HARD_TIMEOUT_MS instead of the shared 45s (see
   *  `resolveReadySignalTimeoutMs`). Only dsh-tui sets it — it defers the first
   *  prompt to a readyPattern that a type-ahead write would otherwise bypass at
   *  ~45-51s, into a composer that may not be mounted yet.
   *
   *  Deliberately NOT derived from `deferFirstPromptTimeoutUntilReady` +
   *  readyPattern: the other adapters carrying both of those (Hermes, Grok)
   *  do not arm the gate at all. undefined/false → the shared 45s fallback, unchanged. */
  readonly readyGateFallbackAlignedWithHardCap?: boolean;

  /** CLI-specific system hints injected into the initial prompt.
   *  e.g. "use Read tool for attachments", "don't use PlanMode" */
  readonly systemHints: string[];

  /** When true, the adapter injects Lark session context (instructions +
   *  session ID) via CLI flags (Claude/genius: --append-system-prompt;
   *  Grok: --rules).  The session manager skips the inline <botmux_routing>
   *  / <identity> / <session_id> envelope on user messages. */
  readonly injectsSessionContext?: boolean;

  /** When true, the CLI accepts input while busy (type-ahead). Worker writes
   *  queued messages immediately instead of waiting for idle detection, so a
   *  type-ahead write can JOIN the running turn. Inputs that must start a turn
   *  of their own (`queueAfterActiveTurn`: group serial input, schedules,
   *  bot→bot messages without `@steer`) are never typed ahead
   *  (`pendingInputAllowsTypeAhead`).
   *  Only set for CLIs whose input handling is known to tolerate this —
   *  Claude Code (2.1+) either runs it as the next turn or absorbs it into the
   *  running turn ("The user sent a new message while you were working"; see
   *  `isMidTurnAbsorbedQueuedCommand`); CoCo (0.120.32+) parks it in its TUI queue and writes the transcript
   *  user event only at dequeue time (transcript stays interleaved); Codex
   *  (0.134.0+) parks it too but STEERS it into the active turn — a tool-running
   *  turn can merge the queued input into one final (rollout: user1 → user2 →
   *  assistant_final). CodexBridgeQueue's HOL-block-drop keeps attribution
   *  correct for both shapes. Antigravity (`agy`) records the Enter in
   *  `history.jsonl` immediately while busy: `queue` holds it until the turn
   *  ends (`Auto-flushing` at turn end, strictly interleaved), whereas
   *  `send-immediately` forwards it into the active conversation without
   *  cancelling the in-flight tool (a merged turn's final is attributed to the
   *  later message). Requires approval bypass on `agy`; `resolvePtyInputPolicy`
   *  suppresses type-ahead when `disableCliBypass` is enabled because Enter
   *  approves `agy`'s blocking permission dialog. */
  readonly supportsTypeAhead?: boolean;

  /** Terminal key that interrupts the CLI's CURRENT turn without exiting it.
   *  Defaults to `ctrlc`. Override only where Ctrl+C is an exit gesture:
   *  ZCode quits the whole CLI on a single Ctrl+C even mid-turn (verified on
   *  0.16.9), while Escape is its documented interrupt key — the busy footer
   *  literally reads `esc to interrupt`. Without this, the card's Stop button
   *  kills the session instead of cancelling the turn. */
  readonly interruptKey?: 'ctrlc' | 'esc';

  /** When true, a NEW user message arriving while this CLI is busy preempts the
   *  running turn: the adapter's `interruptKey` is delivered first, the
   *  superseded turn is settled as `cancelled`, and only then does the new
   *  message run.
   *
   *  Opt in only for CLIs whose busy state has NO usable steer channel. ZCode
   *  parks a mid-turn submit in its own queue panel and never drains it — the
   *  user's instruction is silently dropped — so waiting for the turn to end is
   *  not merely slow, it is a lost message. This flag is the opposite trade-off
   *  from `supportsTypeAhead`: interrupt-and-replace instead of park-and-merge.
   *
   *  The worker only applies it to genuine user IM turns (never to internal
   *  notifications, replays, or `queueAfterActiveTurn` inputs) and only when the
   *  CLI is positively observed busy. */
  readonly preemptsOnNewMessage?: boolean;

  /** True when this CLI supports a UserPromptSubmit hook whose additionalContext
   *  is injected outside the visible user prompt. Enabled by default on local
   *  loopback-capable backends when the version/config/trust gates pass and the
   *  hook is installed: the daemon moves per-turn metadata blocks out of user
   *  turn text into a sidecar that `botmux user-prompt-hook` claims via IPC.
   *  Only set for CLIs verified end-to-end (currently Claude Code and Codex). */
  readonly supportsInvisiblePromptHook?: boolean;

  /** The adapter exposes a transcript-backed end-of-turn boundary that the
   *  worker can report independently of whether fallback output is visible.
   *  Durable meeting delivery is fail-closed for adapters without this
   *  capability; `queued` and `final_output` are not completion receipts. */
  readonly reliableTurnTerminal?: boolean;

  /** Whether the CLI supports the Program Status Protocol (OSC 7501).
   *  When true, the worker mounts a ProgramStatusFramingStream on the PTY stream
   *  to handle the \x1b]7501;?\x1b\ handshake probe, strip 7501 control codes,
   *  and observe authoritative program status events in IdleDetector. */
  readonly supportsProgramStatus?: boolean;

  /** After a botmux submit, an OSC 7501 terminal report (`idle` / `done` /
   *  `error`) completes the turn only once a busy report (`working` /
   *  `blocked`) has been seen since that submit. For CLIs that can re-report a
   *  terminal state while picking up new input — Kimi Code's session-runtime
   *  reset sends `clear` + `idle` on the first prompt of a fresh process,
   *  before `working`. If no busy report arrives within
   *  PROGRAM_STATUS_FALLBACK_MS of the submit, the detector leaves authority
   *  and the screen decides, as it does without OSC 7501. */
  readonly programStatusSubmitAwaitsBusy?: boolean;

  /** The CLI reports an OSC 7501 terminal state (idle) before its composer
   *  accepts input: omp 18.10 reports `idle` from `InteractiveMode.init()`
   *  before its `session_start` hooks run, and a paste + Enter in that window
   *  is dropped while writeInput still reports success. When true, IdleDetector
   *  ignores idle/done/error reports until this process has published a first
   *  idle from other evidence (screen quiescence / transcript) or reported
   *  `working`/`blocked`; startup readiness stays on the screen heuristics, as
   *  with program status off. Later reports are authoritative as usual. */
  readonly programStatusStartupIdleUntrusted?: boolean;

  /** Lowest CLI release whose OSC 7501 reports were verified for this adapter.
   *  The worker parses reports only for a spawn whose probed version
   *  (`SpawnContext.cliVersion`) is at least this. An older, unknown or
   *  unparsable version, an adopted pane (its process version is not the
   *  probed install) and an RPC viewer keep the screen heuristics, exactly as
   *  without OSC 7501. Undefined = no version gate. */
  readonly programStatusMinVersion?: string;

  /** OSC 7501 reports describe this CLI's input cycles, not its composer:
   *  - before the first botmux write cycle (`IdleDetector.reset({ inputCycle })`)
   *    every report is ignored and startup readiness stays on the adapter's
   *    screen gates (only the latest root report is remembered, see
   *    `IdleDetector.lastProgramStatusReport`);
   *  - after each write cycle the screen decides idle until the CLI reports
   *    busy (`working` / `blocked`); terminal reports in between are ignored;
   *  - from that busy report on the reports are authoritative as usual.
   *  A cycle re-armed while a busy report is held keeps authority. For CLIs
   *  that acknowledge a retained `done` with `idle` on the first keystroke,
   *  report nothing for commands that start no work (`/status`, `/clear`),
   *  and whose startup reports do not track composer readiness. Do not
   *  combine with `programStatusSubmitAwaitsBusy`. */
  readonly programStatusFollowsInputCycle?: boolean;

  /** Every input this CLI accepts reports OSC 7501 `working` (or `blocked`)
   *  within moments, so once the CLI has reported program status this spawn,
   *  a write followed by no busy report was not taken. The submit-failure
   *  chain then stops reading plain PTY output (status line refreshes, idle
   *  repaints, OSC reports themselves) as evidence that the input is still
   *  being processed. Only set for CLIs verified not to defer the busy report
   *  past the deferred recheck window (e.g. a cold bootstrap that queues input
   *  before reporting anything). */
  readonly programStatusProvesSubmitStart?: boolean;

  /** While OSC 7501 reports `blocked` (an approval dialog owns the input),
   *  queued input is not typed ahead into the running turn: Enter would pick
   *  the dialog's default answer. It goes in after the turn's terminal report,
   *  like any input queued while not type-ahead capable. A `kind=question`
   *  block is not held here: the next message is its answer (an adapter whose
   *  question page would only take it as a note declares `nativeQuestionPage`
   *  instead). */
  readonly programStatusBlockedHoldsInput?: boolean;

  /** The transcript's own turn terminal (`assistant_final`, fed through
   *  `IdleDetector.fireIdle`) ends the turn even while OSC 7501 still holds
   *  `working`; authority is dropped and the screen decides until the next
   *  report. `blocked` still vetoes it. For CLIs whose `working` also covers
   *  work beyond the botmux turn (Codex keeps active goals and pending
   *  follow-ups `working`) and that have an exact transcript terminal. */
  readonly programStatusYieldsToTranscriptTerminal?: boolean;

  /** Optional adapter-level normalization applied to an incoming OSC 7501
   *  status event before `IdleDetector.observeProgramStatus` consumes it.
   *  Translates CLI-specific protocol quirks (such as a non-modal footer hint
   *  emitted as `blocked`) into canonical botmux program-status semantics
   *  without leaking CLI-private phrasing into `IdleDetector` or downstream
   *  worker gates. Returning `{ action: 'clear-root' }` retracts only the root
   *  record (preserving any active child/subtask records and `evictedBusyIds`);
   *  returning `null` ignores the event. */
  normalizeProgramStatusEvent?(
    event: ProgramStatusEvent,
    ctx?: { getCurrentScreen?: () => string },
  ): ProgramStatusEvent | { readonly action: 'clear-root'; readonly app?: string } | null;

  /** A structured terminal closes the business turn but does not by itself
   *  prove the PTY composer is writable. On an authoritative local screen,
   *  require fresh composer evidence (`staticBusyClearPattern`, falling back
   *  to `readyPattern`) before publishing prompt-ready or flushing successors.
   *  Snapshot-only/non-authoritative backends retain the structured-terminal
   *  behavior because their scrollback cannot safely prove current PTY state. */
  readonly postTerminalPromptFence?: boolean;

  /** A `{ submitted:false }` result has unknown side effects for this CLI.
   *  Quarantine the current backend generation until exact transcript/receipt
   *  evidence confirms that turn or a restart installs a fresh generation.
   *  The ambiguous item is never replayed by this fence; only later queued
   *  inputs survive for explicit recovery. */
  readonly quarantineUnconfirmedSubmits?: boolean;

  /** The authoritative viewport proves the CLI still holds input it has
   *  already taken and will start by itself: it is busy with earlier work, or
   *  its own send queue is drawn (Doubao parks an Enter pressed during a turn
   *  and writes the native user record only when that turn ends). While this
   *  holds, unstarted structured heads keep their pre-start lease (bounded
   *  from each mark), instead of being reported uncollected 20s after the
   *  write. Undefined = no such evidence; leases run on their normal clock.
   *  Contract: the CLI sends held input in submit order. A head the screen
   *  showed NOT held after its write settled is not covered by a later busy
   *  screen, and a receipt for a later input expires every earlier unstarted
   *  head at once. */
  screenHoldsSubmittedInput?(screen: string): boolean;

  /** The authoritative viewport proves the CLI holds no pending input at all:
   *  its composer is empty and it is neither busy nor showing queued input.
   *  For an adapter that quarantines unconfirmed submits, two consecutive
   *  receipt rechecks seeing this (receipt still missing) mean the parked
   *  draft was cleared or replaced by hand; the quarantine and the turn's
   *  attribution are released so later input is no longer held. */
  screenShowsNoPendingInput?(screen: string): boolean;

  /** Which blocking pages this CLI renders, as recognised by
   *  `classifyStuckPage(screen, family)` (utils/stuck-detector.ts):
   *  `codex-family` = the codex_core hook-review / migration / session-lock
   *  pages; `kimi` = Kimi Code's cache-expiry menu. Opts the session into the
   *  "CLI is stuck" card: queued input is held off any of those pages and the
   *  card offers the page's safe keys (core/stuck-page-catalog.ts). Pages are
   *  read as this family's only. Undefined = only the legacy hook-review input
   *  hold, never a card. */
  readonly stuckPageFamily?: import('../../utils/stuck-detector.js').StuckPageFamily;

  /** The CLI's own prediction of the user's next input, read from the
   *  rendered input box of an idle screen (cells, so dim/inverse attributes
   *  survive). Undefined = none on screen or not recognised; adapters without
   *  it never offer a next-step suggestion. */
  readonly promptSuggestion?: (rows: readonly import('../../utils/terminal-cells.js').ScreenRow[]) => string | undefined;

  /** The adapter PUBLISHES a structured `limited` screen_update from a machine
   *  rate-limit signal in its transcript (not from scraping screen text). When
   *  true, `isStructuredRateLimitAuthoritative` treats it as the sole rate-limit
   *  authority and suppresses the screen-scan `rate` heuristic — otherwise the
   *  model's own output or a dev editing rate-limit code puts "429" / "exceeded
   *  retry limit" on screen and the scraper false-positives (it cannot tell a
   *  printed "429" from a request that actually returned 429). The Claude family
   *  is authoritative via `claudeDataDir` regardless of this flag; Codex sets it
   *  because the worker's `maybeEmitCodexStructuredRateLimit` reads the rollout's
   *  `codex_rate_limited` terminal and emits `limited`. Do NOT set it for a
   *  codexBridgeQueue CLI that has no such emit (grok / traex / pi / hermes /
   *  mtr / cursor) — suppressing their screen scan would silently drop the real
   *  429 backoff + Dashboard「需要你」signal. */
  readonly emitsStructuredRateLimit?: boolean;

  /** True when this adapter supports running under per-bot read isolation (its
   *  data root is redirectable into BOT_HOME — CLAUDE_CONFIG_DIR / CODEX_HOME —
   *  and it runs correctly under the worker's whole-process Seatbelt wrapper,
   *  with its own built-in sandbox bypassed so nested sandboxing can't hang).
   *  The worker gates on this: a bot with `readIsolation` on but an adapter
   *  that does NOT support it is fail-closed (refuse to start) rather than run
   *  silently unisolated. */
  readonly supportsReadIsolation?: boolean;

  /** CLI 支持会话内移动工作目录（如 Claude Code ≥2.1.205 的 /cd）。
   *  ⚠️ 历史能力位，**已从角色切换路由退场**：`botmux role switch` 现统一走「杀 CLI +
   *  `--resume` 在新 cwd respawn」（适配器无关，见 dashboard-ipc-server 的 cd 路由与
   *  worker 的 restart case），不再按本字段分流 idle 注入 vs 冷启动。字段保留仅供未来
   *  可能的会话内移动复用，当前无生产读取点。 */
  readonly supportsSessionCwdMove?: boolean;

  /** When true, the worker's soft first-prompt timeout keeps queued input held
   *  until this adapter's `readyPattern` appears. Use only for CLIs whose startup
   *  screens can accept and swallow stdin before the real composer exists; the
   *  worker still enforces a longer hard timeout so the first prompt cannot hang
   *  forever if the ready marker changes or the CLI stalls. */
  readonly deferFirstPromptTimeoutUntilReady?: boolean;

  /** When true, worker may squash additional queued Lark messages into the
   *  pending tail instead of preserving one botmux turn per queued message.
   *  Keep this opt-in: most adapters rely on distinct turnId / card routing. */
  readonly mergeQueuedInput?: boolean;

  /** Whether CLI uses alternate screen buffer */
  readonly altScreen: boolean;

  /** Whether read-only Web Terminal viewers may forward SGR wheel events.
   *  This is narrower than write access: the worker accepts only validated
   *  mouse-wheel escape sequences, for TUIs whose transcript can only scroll
   *  inside the alternate-screen app viewport. */
  readonly readOnlyRemoteScroll?: boolean;

  /** Curated model candidates surfaced in `botmux setup`. When undefined the
   *  setup flow skips the model prompt for this CLI entirely (e.g. CLIs whose
   *  model is fixed or set via a config file we don't manage). The order is
   *  presented as-is; the setup prompt always appends an "Other / custom"
   *  free-text option, so this list is curation, not a hard whitelist. */
  readonly modelChoices?: readonly string[];

  /** Optional live model discovery: enumerate configured model candidates,
   *  not a guarantee of successful API access (e.g. `traex debug models` prints its full catalogue as
   *  JSON). The dashboard model picker invokes it on demand for the SELECTED
   *  CLI only — never in a scan over all adapters — and merges the result with
   *  `modelChoices`. Contract:
   *  - MUST be fail-soft: return null on any error, timeout, or unparseable
   *    output, never throw (the caller falls back to `modelChoices`);
   *  - MUST be self-contained: one short-lived subprocess, a pure file read, or
   *    a short-timeout (≤10s) request to an endpoint the CLI itself is already
   *    configured for, with a tight timeout and a capped output buffer —
   *    catalogue JSON can be hundreds of KB;
   *  - absent = the CLI cannot enumerate its models; the picker shows
   *    `modelChoices` only. */
  readonly detectModels?: (options?: CliModelDetectionOptions) => Promise<readonly string[] | null>;

  /** Optional richer form of {@link detectModels}. Adapters that already parse
   *  a model catalogue should implement this and derive detectModels from it,
   *  so one probe can serve both slug enumeration and per-model capabilities. */
  readonly detectModelCapabilities?: (options?: { env?: NodeJS.ProcessEnv })
    => Promise<readonly DebugModelCapabilities[] | null>;

  /** Claude-family CLIs only (claude-code, seed). The data root holding
   *  `projects/<hash>/<id>.jsonl`, `sessions/<pid>.json`, `tasks/`,
   *  `keybindings.json` and `settings.json`. When set, the worker drives the
   *  JSONL submit-confirmation, bridge fallback and pid resolution against this
   *  dir (instead of hardcoding `~/.claude`). undefined → not Claude-family. */
  readonly claudeDataDir?: string;

  /** Claude-family CLIs only. Path to the `.claude.json` folder-trust / state
   *  file (pre-accepted at spawn so a fresh workingDir doesn't block on the
   *  interactive trust dialog). `~/.claude.json` for Claude Code; inside the
   *  data root for forks that set CLAUDE_CONFIG_DIR. */
  readonly claudeStateJsonPath?: string;

  /** Pre-answer the CLI's OWN startup folder-trust question for `workingDir`
   *  before a Botmux-owned fresh/resume spawn (never adopt, never a warm
   *  reattach, never a remote backend). Claude-family trust is seeded from
   *  `claudeStateJsonPath` and Codex trust rides on its argv; this hook is for
   *  CLIs whose trust lives in a store the worker must edit (Grok). Must never
   *  throw: failures come back as `skipped` and the spawn proceeds — the
   *  startup-blocker probe then reports the dialog if it does appear. */
  readonly ensureWorkspaceTrust?: (workingDir: string) => Promise<WorkspaceTrustOutcome>;

  /** Paths (files or dirs) holding THIS CLI's auth / login state that must stay
   *  REAL + writable inside the file sandbox. The sandbox isolates the filesystem
   *  to a deny-by-default whitelist (so the agent only sees the rule paths), but a
   *  CLI's token refresh / login must PERSIST to the real auth — otherwise the
   *  sandboxed CLI loses its login (see seed's `bytecloud-auth`). The sandbox binds
   *  each existing path rw (real host path) so auth reads/refreshes/logins hit the
   *  real files. `~` is expanded. Default to NARROW (auth only) so session history
   *  stays out of the sandbox — but widen to the CLI's whole state dir when it keeps
   *  SQLite DBs there (e.g. codex): only whitelisted paths exist in the sandbox, so
   *  a narrow carve-out leaves the DB dir absent and the CLI unable to start.
   *  undefined / empty → no carve-out. */
  readonly authPaths?: readonly string[];

  /** Absolute paths of ADDITIONAL executables this adapter spawns as a SECOND
   *  stage INSIDE the file sandbox, beyond `resolvedBin` (the bwrap target). The
   *  sandbox masks `/run` with a fresh tmpfs; any such binary living under
   *  `/run/...` (fnm/nvm/volta bin symlink farms) would then vanish and crash-loop
   *  the CLI, so the sandbox re-exposes their containing dirs read-only.
   *
   *  Most adapters omit this — their `resolvedBin` IS the binary that runs. It is
   *  for adapters whose `resolvedBin` is a launcher: codex-app's `resolvedBin` is
   *  node running the runner, while the REAL `codex` (spawned later for the
   *  app-server) is the one that must survive `--tmpfs /run`.
   *
   *  Return ONLY executable paths — never plain path args like the working dir,
   *  whose parent dir re-bind would shadow the project bind and widen exposure.
   *  Resolved lazily / read AFTER buildArgs() (so a lazily-resolved bin is cached).
   *  Missing/empty → no extra re-expose. */
  sandboxExtraExecPaths?(): readonly string[];

  /** Exact per-session transcript dir for the oncall file sandbox, when the
   *  CLI's session store is otherwise shared across sessions inside a state
   *  dir that `authPaths` grants read-write. The worker creates it, masks its
   *  grandparent (the shared sessions root) as a mandatory deny, re-opens this
   *  dir read-write, and hands it back through `buildArgs({ sandboxSessionDir })`.
   *  Must return `<sessionsRoot>/botmux/<sessionId>`. Not consulted when the
   *  sandbox is off, so the unsandboxed layout never changes. */
  sandboxSessionDir?(sessionId: string): string;

  /** Absolute paths (files or dirs) this adapter needs visible READ-ONLY inside
   *  the file sandbox — distinct from `authPaths`, which are bound READ-WRITE.
   *  Use this for host state the CLI only READS (e.g. traex/coco's first-run
   *  migration done-markers at the TRAE root): exposing them read-only lets
   *  the CLI see them without widening the writable surface to sibling
   *  hook/plugin/skill code. Wired into the fs-policy `readonlyRoots` channel
   *  (→ readOnly rule). `~`-expanded + existence-filtered by the worker, so
   *  listing a path absent on this host is a no-op. Missing/empty → nothing extra
   *  exposed. Return ONLY paths safe to reveal read-only (never credentials). */
  sandboxReadonlyPaths?(env?: NodeJS.ProcessEnv): readonly string[];


  /** One read-only DIRECTORY whose canonical identity must be revalidated after
   *  realpath. Linux additionally opens that exact identity in the final launch
   *  helper with O_DIRECTORY/O_NOFOLLOW/O_NONBLOCK and gives bwrap `--ro-bind-fd`, closing the check→exec replacement
   *  window for PTY and persistent backends alike. macOS Seatbelt remains a
   *  path policy: generation-side identity checks reject replacement during
   *  canonicalization, but a same-user writer can still race the later spawn.
   *  Missing → no grant; symlinks/non-directories and identity changes fail
   *  closed. Keep this out of the ordinary realpath-based readonlyRoots channel. */
  sandboxPinnedReadonlyPath?(env?: NodeJS.ProcessEnv): string | undefined;

  /** Single FILES (never directories) the CLI must be able to open read-write
   *  inside the oncall file sandbox even though their parent dir stays hidden
   *  or read-only — e.g. TRAE's `<TRAE_HOME>/installation_id`, which the
   *  embedded app server opens O_RDWR|O_CREAT on every cold start and aborts
   *  on EROFS. Bound readWrite like `authPaths`, but the worker pre-creates a
   *  missing one as an EMPTY regular file (authPaths' pre-create would mkdir a
   *  directory in its place) and binds only regular files. Not consulted when
   *  the sandbox is off or in scratch mode. Missing/empty → nothing extra. */
  sandboxWritableFiles?(env?: NodeJS.ProcessEnv): readonly string[];

  /** Credential files a trusted service CLI must read inside the sandbox.
   *  This is deliberately separate from ordinary readonlyRoots so adapters
   *  cannot expose secrets accidentally. The worker validates exact regular
   *  files and fs-policy emits them mandatory read-only, except that a
   *  no-transport turn suppresses entries inside Feishu authority roots. Use
   *  only when the CLI's model-facing tool surface has no general file/shell
   *  escape, and return exact files rather than parent directories. */
  sandboxSecretReadonlyPaths?(env?: NodeJS.ProcessEnv): readonly string[];

  /** Extra env merged into the spawned child's environment. Used by Claude-family
   *  forks to point the CLI at its data root (e.g. Seed's `CLAUDE_CONFIG_DIR`).
   *  Keys placed here are also forwarded through the tmux backend (see
   *  BOTMUX_INJECTED_ENV_KEYS). undefined → inherit the worker env unchanged. */
  readonly spawnEnv?: Readonly<Record<string, string>>;

  /** Optional: pre-flight check for resume targets.
   *
   *  Called with `resume=true` before spawn so a missing conversation JSONL /
   *  rollout / DB entry does not produce a CLI-level "No conversation found"
   *  exit code 1 — which would otherwise be amplified into an auto-restart
   *  crash loop by the daemon's claude_exit handler.
   *
   *  Return `true` = resume target looks present (spawn normally with --resume).
   *  Return `false` = target is provably missing → worker will fall back to a
   *  FRESH session (resume=false, drop cliSessionId, log + user_notify once).
   *  Return `undefined` / omit = adapter cannot tell cheaply → rely on the
   *  worker's SECONDARY guard (2nd restart forces fresh) so unknown-shape CLIs
   *  still degrade without crash-looping.
   *
   *  Must be synchronous, cheap, and conservative. An adapter that can verify
   *  the resume target without spawning a subprocess implements this; others
   *  simply leave it undefined (the secondary guard is always active). */
  checkResumeTargetExists?(opts: {
    sessionId: string;
    /** CLI-native session id from session.cliSessionId, when available. */
    cliSessionId?: string;
    /** Working directory the CLI will spawn in. Used by Claude-family to
     *  locate <projects>/<cwdHash>/<id>.jsonl. */
    workingDir?: string;
    /** Claude-family data dir (~/.claude, ~/.claude-runtime, …) so the probe
     *  targets the SAME root the adapter will actually write into. */
    dataDir?: string;
    /** Optional CLI-specific resume store path resolved by the worker after
     *  applying per-bot env/profile settings (for example Hermes state.db). */
    stateDbPath?: string;
    /** The env the CLI will run with (worker env + per-bot env), for adapters
     *  whose session store moves with it (KIMI_CODE_HOME). */
    env?: NodeJS.ProcessEnv;
    /** True when the session runs inside a full-root COW scratch overlay whose
     *  transcripts live inside the overlay rather than the host data root. */
    scratchMode?: boolean;
  }): boolean | undefined;

  /** Optional: discover sessions resumable from this CLI's on-disk transcript
   *  store (powers `/adopt`'s second filter — paseo-style import). Daemon-side,
   *  pure filesystem (no PTY / subprocess), most-recent first, capped to `limit`.
   *  undefined = this CLI has no discoverable per-session store (resume only via
   *  botmux's own id, an opaque store, or no per-session resume at all). */
  listResumableSessions?(opts: {
    limit: number;
    /** CLI-native session ids to skip (sessions botmux already runs live). Applied
     *  BEFORE truncating to `limit` — and, where the id is the on-disk filename
     *  (claude-family), before parsing — so a host with many live sessions still
     *  surfaces `limit` resumable ones instead of being starved by exclusion. */
    exclude?: ReadonlySet<string>;
    /** Effective bot env (when the adapter's session store relocates with per-bot
     *  env such as `ATOMCODE_HOME`). Omitted by legacy callers → `process.env`. */
    env?: NodeJS.ProcessEnv;
    /** Exact id from a direct `/adopt <id>` invocation (`acp-<native>` wire id
     *  or the CLI's bare native id). When set, adapters that can narrow their
     *  store scan return only that session and are not bounded by the display
     *  `limit`; the display-cap listing calls omit it. */
    targetId?: string;
    /** Optional working directory filter for adapters whose store is keyed by project. */
    workingDir?: string;
    /** Optional explicit config/data directory override (takes precedence over `env`). */
    configDir?: string;
  }): Promise<ResumableSession[]>;

  /** Optional CLI version command override. Defaults to `[resolvedBin, '--version']`. */
  versionCommand?(): { bin: string; args: string[] };

  /** Slash commands this CLI natively supports and botmux should pass through
   *  by default for this adapter. Unlike the global passthrough allowlist, these
   *  are scoped to the current CLI so unsupported commands do not leak to other
   *  adapters. */
  readonly defaultPassthroughCommands?: readonly string[];

  /** Global passthrough commands excluded by default for this adapter because
   *  they unconditionally open a blocking interactive TUI modal (requiring `Esc`
   *  to close and never returning output to IM). Excluded commands are removed
   *  from the effective default passthrough set and intercepted with a friendly
   *  IM notice instead of reaching the CLI. A bot may still explicitly re-allow
   *  an entry via `customPassthroughCommands` unless it is also listed in
   *  `disabledPassthroughCommands`. */
  readonly excludedPassthroughCommands?: readonly string[];

  /** Passthrough commands that open a blocking interactive TUI modal when sent
   *  WITHOUT arguments, while executing safely inline when given arguments (e.g.
   *  Antigravity's `/model`, `/effort`, `/plugin`). They stay in the effective
   *  passthrough set so parameterized invocations keep working, while bare
   *  invocations are intercepted with a friendly IM notice before reaching the
   *  CLI. */
  readonly passthroughCommandsRequiringArgs?: readonly string[];

  /** Build the CLI-native command that renames the current interactive session.
   *  The title has already been normalized to one control-character-free line
   *  by the daemon. Undefined means this adapter has no proven native rename
   *  command and must never receive a best-guess slash command. */
  buildSessionRenameCommand?(title: string): string;
  /** Runner control frame (including delimiter). Never type as a TUI command. */
  buildSessionRenameFrame?(title: string, sessionId: string, requestId: string): string;

  /** Where the native rename typed by `buildSessionRenameCommand` stands, read
   *  from the backend's current viewport (and cursor when the backend reports
   *  it) after its Enter: `settled` — the composer is an empty native input
   *  again; `unsubmitted` — the composer still holds exactly `command` (the
   *  Enter became a newline or never arrived), so one more Enter submits it;
   *  `occupied` — an ordinary busy turn owns input; `blocked` — a dialog,
   *  confirmation, non-empty draft or paste chip owns the input focus and must
   *  never be released by the timeout; `unknown` — the viewport cannot be
   *  classified. Undefined keeps the historical bounded fail-open for
   *  CLIs/backends without this capability. */
  sessionRenameSurface?(
    evidence: {
      viewport: string;
      cursor?: { x: number; y: number };
      /** Optional style-bearing cells, captured lazily by the worker only after
       * the plain surface looks settled and the adapter can use the evidence. */
      cells?: readonly ScreenRow[] | null;
    },
    command: string,
  ): SessionRenameSurface;

  /** Armed right before `command` is typed; the live probe turns true once the
   *  CLI appends a non-empty title for `cliSessionId` (Codex/TRAE
   *  `session_index.jsonl`). The exact thread id and pre-write byte baseline are
   *  the execution receipt; terminal input may rewrite the title. An explicit
   *  `fromByte: 0` historical recovery scan still requires a normalized title.
   *  Missing native identity must disable either probe. A matching receipt can
   *  settle an empty or unrecognised composer, never an occupied one or an exact
   *  command still waiting in the composer. */
  watchSessionRename?(
    command: string,
    context: {
      /** Resolve at every poll: persistent reattach may prove native identity
       * only after the rename was typed. The original byte baseline is kept. */
      getCliSessionId: () => string | undefined;
      /** Optional byte offset for a receipt watcher. Omitted means the current
       * index size when armed. Recovery arms BEFORE reading the input surface
       * and reuses that one probe across unknown retries, so a receipt in any
       * intervening window counts; historical same-title receipts never prove
       * that a surviving draft executed. */
      fromByte?: number;
    },
  ): () => boolean;

  /** CLI-native command that makes the CLI name the current interactive
   *  session itself (Claude Code: a bare `/rename` derives a name from the
   *  conversation). Botmux types it verbatim when `/rename` arrives without a
   *  title. Undefined means a bare `/rename` keeps botmux's usage reply. */
  readonly sessionAutoRenameCommand?: string;

  /** Structured-transcript bridge capability (see {@link StructuredBridgeSpec}).
   *  Declared by CLIs whose final answer can be harvested from an append-only
   *  transcript file when the model forgets `botmux send`. Absent = no
   *  path-addressed transcript bridge for this adapter (hermes / mtr read a
   *  SQLite store and keep dedicated worker paths). The worker reaches this
   *  through `bridgeSpecFor(cliId)` (registry.ts) so it never has to construct
   *  an adapter just to ask. */
  readonly bridgeSpec?: StructuredBridgeSpec;
}

// ─── Structured transcript bridge ───────────────────────────────────────────

/** How `codexBridgeAttach` positions its cursor on an existing transcript. */
export type StructuredBridgeAttachMode =
  | 'baseline-existing'
  | 'baseline-existing-skip-tail'
  | 'fresh-empty'
  | 'split-live';

/** One incremental drain of a path-addressed transcript. */
export interface StructuredBridgeDrainResult {
  latestGoal?: import('../../services/native-goal-state.js').NativeGoalState | null;
  events: CodexBridgeEvent[];
  /** Byte offset of the last fully parsed line; hand it back as the next `offset`. */
  newOffset: number;
  pendingTail: string;
  /** Cursor preamble result; `skip` means no real rollout read occurred
   *  (missing/unreadable/shrunk). Used by fail-closed stale recovery. */
  readKind?: 'read' | 'idle' | 'skip';
  /** Driver-owned incremental state. The worker hands it back verbatim as
   *  {@link StructuredBridgeDrainContext.state} and never looks inside. */
  state?: unknown;
  /** Driver re-anchored into a new byte coordinate system (Antigravity).
   *  Recovery must discard old-generation byte-floor comparisons. */
  reanchored?: boolean;
  /** Background tasks started / stopped in this byte range (Grok). */
  backgroundTasks?: BackgroundTaskSignals;
}

export interface StructuredBridgeDrainContext {
  /** Terminal `/adopt`: the drainer must post transcript text verbatim (no
   *  synthesised bare-sentinel). */
  adoptMode: boolean;
  /** Antigravity shared Server: multiple external writers require exact input
   *  matching, native user-turn identity, and fail-closed overlap handling. */
  sharedServerMode?: boolean;
  /** Optional lower timestamp bound (ms) for arming shared-server overlap
   *  blocking during `split-live` history replay. */
  sharedTurnOverlapSinceMs?: number;
  /** Effective backend used to submit the session's input. */
  backendType?: BackendType;
  /** The worker may have tagged managed raw-PTY Cursor inputs. */
  cursorInputMarkers?: boolean;
  cursorTranscriptIdentity?: import('../../services/cursor-transcript.js').CursorTranscriptIdentity;
  /** `state` returned by the previous drain; undefined right after attach/detach. */
  state: unknown;
  /** Release a provisionally held trailing final (drivers that hold one). */
  flushTrailingFinal?: boolean;
  /** Candidate observed by a quiet viewport probe (Antigravity only). */
  expectedTrailingFinal?: { uuid: string; offset: number };
  /** Known CLI-native scheduled daemon task IDs restored from the durable
   *  anchor store or observed earlier in this session, so a restarted worker
   *  still recognizes their wakeups even after baselining to EOF. */
  knownScheduledTaskIds?: ReadonlySet<string>;
  /** Number of turns the ATTRIBUTION QUEUE currently holds as started with no
   *  terminal yet, measured by the worker immediately before the drain.
   *  Drivers whose user and final records live in SEPARATE files (doubao:
   *  assignment.md appends at submit, trajectory.jsonl at completion) use this
   *  to decide how many finals in the window close previously-started turns
   *  versus pairing with prompts inside the window. Cursor uses it to tell
   *  whether an error footer can still end a turn. A driver must NOT derive
   *  this balance from its own file increments: a turn can be retired without
   *  any transcript record (Esc interrupt), which a file-derived counter can
   *  never observe and would then over-count forever. */
  openTurns?: number;
  /** Whether a native user record with this text would start a turn the
   *  attribution queue is waiting for (non-adopt; complete normalised input
   *  containment, not merely the shared envelope-prefix fingerprint). Lets a
   *  two-file driver tell botmux's request row, whose prompt record has not
   *  been read yet, from an old retry or any other user row. */
  ownsNativeInput?: (text: string) => boolean;
  /** Legacy ownership fallback for journal-restored marks whose full input was
   *  deliberately not persisted. The driver additionally applies the original
   *  same-text retry digest guard before using this weaker proof. */
  ownsNativeInputByFingerprint?: (text: string) => boolean;
  /** Exact queue owner of a native request row. The driver persists only this
   *  identity with its parked offset, so later receipt/prune operations do not
   *  assume that the first unstarted queue head owns the row. */
  nativeInputOwner?: (text: string, requireCompleteInput: boolean) =>
    { turnId: string; dispatchAttempt?: number } | undefined;
}

/**
 * What the worker needs to bridge one CLI's transcript, declared by the adapter.
 *
 * Every field is data or a pure function of (path, offset, ids): anything that
 * needs live worker state (pid ownership gates, session rotation, CoT readers,
 * RPC lifecycle) stays in the worker, keyed off these declarations.
 */
export interface StructuredBridgeSpec {
  /** Incrementally read the transcript at `path` from `offset`. */
  drain(path: string, offset: number, ctx: StructuredBridgeDrainContext): StructuredBridgeDrainResult;
  /** Current native cursor for resume/recovery when the source is not a byte
   *  addressed JSONL file. Undefined means the path uses the ordinary baseline. */
  baselineExisting?(path: string): { newOffset: number; pendingTail: string } | undefined;
  /** Pure view of the driver state: the driver is waiting at a native record
   *  of the NEXT pending input whose prompt record has not been read yet
   *  (Doubao: a request row ahead of its assignment section). The worker keeps
   *  that head's pre-start lease alive meanwhile. */
  awaitsPendingInput?(state: unknown): boolean;
  /** Queue identity of the native row on which awaitsPendingInput is parked.
   *  Undefined for legacy driver state that predates explicit ownership. */
  pendingInputOwner?(state: unknown): { turnId: string; dispatchAttempt?: number } | undefined;
  /**
   * When the worker commits `result.state` back into its single state slot:
   *  - `'drain'`: on every drain, including the one-off attach-time drains
   *    (codex / omp / ebsd);
   *  - `'ingest'`: only on the steady-state ingest tick (antigravity — its
   *    attach-time restore drain deliberately does not retain state);
   *  - absent: the driver is stateless.
   */
  readonly stateCommit?: 'drain' | 'ingest';
  /** A fresh attach of this path contains rebuilt history and therefore needs
   *  a positive, admission-proven byte floor. Workers must leave it pending
   *  rather than defaulting to zero when no such proof is available. */
  readonly requiresPositiveFreshAttachFloor?: (path: string) => boolean;
  /** Transcript discovery. Lookups by session id are tried before pid. */
  readonly locate: {
    bySessionId(sessionId: string, cwd?: string, nativeSessionDir?: string, adapterSessionId?: string): string | undefined;
    /** Absent for drivers addressed only by id (oh-my-pi, ebsd). */
    byPid?(pid: number, nativeSessionDir?: string): string | undefined;
    /** Optional workspace-aware variant for hosts whose shared agent process
     *  holds multiple sessions. Existing byPid call shapes stay unchanged. */
    byPidInWorkspace?(pid: number, cwd?: string): string | undefined;
  };
  /** Spawn-time attach policy (botmux-spawned session). Absent = this CLI keeps
   *  a dedicated spawn branch in the worker (coco: deterministic path + stale-dir
   *  handling). */
  readonly spawn?: {
    /** `'cli'`: pin only an already-known native session id. `'cli-or-adapter'`:
     *  also fall back to the botmux-controlled adapter session id (CLIs that
     *  accept `--session-id`). */
    readonly sessionId: 'cli' | 'cli-or-adapter';
    /** `'resume-aware'`: resume spawn → `baseline-existing` (history already
     *  delivered), fresh spawn → `fresh-empty` (the argv/first-write turn must be
     *  attributable). `'birth-aware'`: as resume-aware, but a transcript born
     *  after the spawn is the live turn, never history (lazily created files). */
    readonly baseline: 'resume-aware' | 'birth-aware';
    /** codex: an existing App Server share attaches `split-live` and forwards
     *  App-side turns from the attach boundary. */
    readonly appServerShare?: boolean;
  };
  /** Terminal `/adopt` attach policy for CLIs that follow the shared skeleton
   *  (sid → pid → attach | pending). Absent = dedicated adopt branch in the
   *  worker (codex: terminal-session refresh; coco: stale-dir notice; mtr: SQLite). */
  readonly adopt?: {
    /** `'split-live'`: timestamp-cutoff split of history vs live events.
     *  `'baseline-skip-tail'`: the transcript carries no per-event timestamps
     *  (cursor), so history is baselined by byte offset instead. */
    readonly attach: 'split-live' | 'baseline-skip-tail';
    /** A rollout found through the pid probe also tells us the native session
     *  id: parse it with the CLI's OWN path parser and persist it (traex —
     *  its segmented rollout names need traexSessionIdFromRolloutPath; the
     *  codex parser would mis-read them). Absent = do not persist. */
    readonly pidProbedSessionId?: (path: string) => string | undefined;
  };
}

export type CliId = 'claude-code' | 'seed' | 'relay' | 'aiden' | 'coco' | 'codex' | 'codex-app' | 'cursor' | 'genius' | 'opencode' | 'opencode2' | 'mimocode' | 'antigravity' | 'mtr' | 'hermes' | 'mira' | 'mir' | 'traex' | 'pi' | 'copilot' | 'oh-my-pi' | 'ebsd' | 'kimi' | 'grok' | 'kiro-cli' | 'riff' | 'reasonix' | 'dsh' | 'dsh-tui' | 'dsh-web' | 'mojo' | 'minimax' | 'remote-runner' | 'codem' | 'zcode' | 'doubao' | 'nca' | 'atomcode' | 'codebuddy' | 'qodercli' | 'onlyloops' | 'linbo' | 'arkloop';

/**
 * "这个 CLI 是不是 Codex App" 的唯一字面量出口（CliId 级判定）。
 *
 * 只回答「给定一个已经解出来的 cliId 是不是 codex-app」，不决定 cliId 从哪来：
 * daemon 侧按会话解析 cliId 用 worker-pool 的 `sessionCliId(ds, botCfg)`
 * （cliLaunchSnapshot → session.cliId → bot），worker 侧用 `lastInitConfig.cliId`。
 * 各调用点的取值优先级不必一致，但判定本身必须走这里。
 */
export function isCodexAppCliId(cliId: string | null | undefined): cliId is 'codex-app' {
  return cliId === 'codex-app';
}
/** Codex 家族（官方 codex TUI 与 Codex App runner 共用同一份 rollout / CODEX_HOME / service tier 语义）。 */
export function isCodexFamilyCliId(cliId: string | null | undefined): cliId is 'codex' | 'codex-app' {
  return cliId === 'codex' || cliId === 'codex-app';
}
/** Claude Code 家族（claude-code 及其共用 Claude JSONL / claudeDataDir 桥的变体）。 */
export function isClaudeFamilyCliId(cliId: string | null | undefined): cliId is 'claude-code' | 'seed' | 'relay' | 'genius' {
  return cliId === 'claude-code' || cliId === 'seed' || cliId === 'relay' || cliId === 'genius';
}
