#!/usr/bin/env node
import { isolatedAppConfirmed } from './services/constrained-invocation/isolation.js';
import { boundSteerKey, matchesSteerScope, codexAppRootCanReceiveSteer, codexAppSteerFields } from './utils/codex-app-steerable.js';
import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { Buffer } from 'node:buffer';
import { createConnection, type Socket } from 'node:net';
import { createHash, type KeyObject } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { CodexAppTurnInput } from './types.js';
import { dutyDeliveryInstruction, dutyInputContext, dutySteerBatch, guidanceReceipt, isHistoryInput } from './utils/duty-steering.js';
import {
  buildCodexAppTurnStartParams,
  isCleanInputCapabilityError,
  isCodexAppTurnInput,
  parseCodexVersion,
  supportsClientUserMessageId,
  type CodexVersion,
} from './adapters/cli/codex-app-turn.js';
import { RunnerControlWriter } from './adapters/cli/runner-control-channel.js';
import { BRIDGE_NOTHING_TO_SEND_SENTINEL } from './services/bridge-fallback-gate.js';
import { CODEX_APP_ACTIVE_WRITER_EXIT_CODE } from './services/codex-app-runner-protocol.js';
import { CODEX_RATE_LIMIT_ERROR_CODE, findCodexRolloutBySessionId, readCodexTurnFinal } from './services/codex-transcript.js';
import { codexAppTurnFailureCode } from './services/codex-app-failure.js';
import { captureCodexAppProcessIdentity, type CodexAppProcessIdentity } from './services/codex-app-process-attestation.js';
import {
  CODEX_APP_CONTROL_BOOTSTRAP_ENV,
  CODEX_APP_CONTROL_FINAL_CHUNK_BYTES,
  CODEX_APP_CONTROL_FINAL_MAX_BYTES,
  CodexAppControlEndpointTracker,
  CodexAppControlLineDecoder,
  CodexAppControlRunnerHandshake,
  armCodexAppControlHandshakeTimeout,
  armCodexAppControlStartupTimeout,
  consumeCodexAppControlBootstrap,
  encodeCodexAppControlAuth,
  encodeCodexAppSignedControlMarker,
  parseCodexAppControlWireRecord,
  takeCodexAppControlLocatorEndpoint,
} from './utils/codex-app-control.js';
import { CODEX_APP_NO_PROGRESS_TIMEOUT_MS } from './utils/codex-app-turn-liveness.js';
import { JsonRpcStdioCore } from './utils/jsonrpc-stdio.js';
import { createRunnerTerminal } from './runner-common.js';
import {
  TurnTokenUsageAccumulator,
  parseTokenUsagePair,
} from './services/codex-app-token-usage.js';
import {
  CodexBrowserBroker,
  type DynamicToolCallParams,
} from './services/codex-browser-broker.js';
import { parseBrowserExtensions, type BrowserExtensionConfig, type CodexBrowserFamily } from './core/codex-browser-config.js';
import type { CodexServiceTier } from './services/codex-service-tier.js';
import {
  isCodexReasoningEffort,
  resolveCodexLaunchReasoningEffort,
  type CodexAppPinGateDrop,
} from './services/codex-reasoning-effort.js';
import { loadCodexServiceTierCatalog } from './services/codex-service-tier-catalog.js';
import { CodexAppCotCollector, prepareCodexAppCotMarker, prepareCodexCommentaryMarker } from './services/codex-app-cot.js';
import { CodexAppSideQuestion } from './services/codex-app-side-question.js';

import { bridgeCodexPermissionRequest, bridgeCodexUserInput, postCodexAsk } from './services/codex-user-input.js';
import { parseCodexAsyncQuestions, parseCodexAsyncUserInput, codexAsyncSteerTargetMatches } from './services/codex-async-user-input.js';
import { larkToolPromptFromEnv } from './core/lark-tool-binding.js';
import { registerPromptOverrideResolver } from './skills/effective-builtins.js';
import { t } from './i18n/index.js';
import { isBootstrapDisplayTitle, sessionTitleInput } from './core/session-title-content.js';
import { titleBootstrapDigest } from './core/session-title-digest.js';
import { isDutyTurn } from './utils/duty-turn.js';
import { normalizeCodexAppTitlePrefix } from './utils/codex-app-title-prefix.js';
import { readProcessStartIdentity } from './utils/process-identity.js';
import { CODEX_NO_INTERACTIVE_SHELL_ARGS, codexFamilyGuestGuardArgs, trustGuestGuardHook } from './adapters/cli/codex-family-guest-guard.js';

type JsonObject = Record<string, any>;

interface Args {
  sessionId: string;
  codexBin: string;
  cwd: string;
  controlGeneration: string;
  controlPrivateKey: KeyObject;
  controlSocketPath?: string;
  controlLocatorPath?: string;
  threadId?: string;
  strictResume?: boolean;
  resumePin?: 'model' | 'model-effort';
  /** Worker authoritative gate verdict for a rejected pin effort; used for
   *  notices only, never re-adjudicated by this runner's weaker gate. */
  resumePinGateDrop?: CodexAppPinGateDrop;
  forkThread?: boolean;
  disableCliBypass?: boolean;
  guestGuard?: boolean;
  isolatedSubstitute?: boolean;
  botName?: string;
  groupJoinPrompt?: string;
  groupJoinTitleDigest?: string;
  groupJoinTitleLength?: number;
  titlePrefix?: string;
  botOpenId?: string;
  locale?: string;
  /** Set by the adapter only in a native IM gateway's core (the runner, a CLI
   *  child, never sees that marker): instructions describe the channel gateway. */
  nativeGateway?: boolean;
  model?: string;
  reasoningEffort?: string;
  allowReasoningCatalog: boolean;
  serviceTier?: CodexServiceTier;
  browserFamily?: CodexBrowserFamily;
  browserAutoApproveOrigins?: boolean;
  browserPluginRoot?: string;
  browserExtensions?: BrowserExtensionConfig[];
}

interface ActiveTurn {
  /** Codex app-server's native turn id. This is used only to correlate
   * notifications from the server; botmux routing uses the stable client
   * message id carried alongside the queued input. */
  nativeTurnId?: string;
  /** Immutable Botmux/Lark identity sent through app-server. Mismatched native
   * completions may be adopted only when their full items contain this exact
   * client id. */
  clientUserMessageId?: string;
  epoch: number;
  reconciliation?: Promise<void>;
  identityConflictReported: boolean;
  completed: boolean;
  requestKind: 'start' | 'steer';
  requestAccepted: boolean;
  pendingCompletions: JsonObject[];
  pendingNotifications: JsonObject[];
  serverStarted: boolean;
  startedAtMs: number;
  lastActivityMarkerAtMs: number;
  finalText: string;
  lastNonFinalMessage?: string;
  failureCode?: string;
  userInputFailure?: string;
  itemText: Map<string, string>;
  asyncItemIds: Set<string>;
  knownAgentItemIds: Set<string>;
  permissionFileChanges?: Map<string, JsonObject>;
  done: Promise<void>;
  resolveDone: () => void;
  // ─── Blocking 1 ordered-steer driver (codex decision A/B/C) ──────────────
  // These extend the single-turn model into "one native turn carries an ordered
  // accepted group". They are optional/defaulted so the existing single-input
  // start / Goal-continuation paths behave exactly as before until the driver
  // wires pre-final Lark steer. See drive()/canSteer().
  /** Lifecycle phase of the active native turn. */
  phase?: 'starting' | 'open' | 'closing' | 'fenced';
  /** How the canonical native id was proven (guards premature steer/bind).
   * exact_started / exact_completed are the two exact-client proofs; they are
   * first-proof-wins (a later exact proof with a DIFFERENT id fences). */
  identityProof?: 'exact_started' | 'exact_completed' | 'start_response' | 'goal_snapshot';
  /** Root + only matching-steer-accepted members, in strict inbound order.
   * The last member's reply id owns the real final; earlier members expand to
   * `steer_superseded` finals at native completion. */
  accepted?: Dispatch[];
  dutyGuided?: boolean;
  /** Proven canonical native turn id (distinct from the transient nativeTurnId
   * hint until an exact `turn/started` or start-response binds it). */
  canonicalNativeTurnId?: string;
  /** A request was accepted or may have reached the server. Hold steering
   * until the native turn settles, including while a timed-out stop is retried. */
  interruptRequested?: boolean;
  /** Coalesce a pending request and reuse a confirmed success. */
  interruptRequest?: Promise<boolean>;
  /** A start-response is outstanding. SEPARATE from steerInFlight: per codex, a
   * start-response may overlap with a steer once an exact `turn/started` proved
   * the canonical id. */
  startResponsePending?: boolean;
  /** New steer admission is closed (completion seen or a definite rejection). */
  steeringClosed?: boolean;
  finalAnswerStarted?: true;
  /** A terminal `turn/completed` payload observed while a start/steer response
   * is still in flight. It may be canonical or non-canonical; once that RPC
   * barrier clears, the former settles directly and the latter reconciles from
   * bounded history. */
  terminalCompletion?: JsonObject;
  /** The single in-flight steer RPC (at most one), and the id it targets. */
  steerInFlight?: { dispatch: Dispatch; expectedTurnId: string };
  /** The canonical native `turn/completed` has been observed. Distinct from
   * `completed` (which means the logical group has settled + done resolved): a
   * completion seen while a steer RPC is still in flight is buffered here as a
   * barrier and only settles the group after the steer response resolves. */
  completionSeen?: boolean;
  /** Wall-clock ceiling for a keep-pending reconcile's re-scan loop, stored on
   * the turn so the notification handler can RESET it on forward progress. A
   * fixed deadline would kill a legitimate long-running turn before the 90s
   * liveness window fires; resetting on progress aligns the two: the loop only
   * fail-closes after the same no-progress interval the watchdog projects. */
  keepPendingDeadlineAtMs?: number;
}

/** One admitted input tracked inside an ActiveTurn's ordered accepted group. */
interface Dispatch {
  input: QueuedInput;
  replyTurnId?: string;
  /** The client id actually sent to app-server (legacy inputs may omit it). */
  clientUserMessageId?: string;
  receivedAtMs: number;
}

interface QueuedInput {
  content: string;
  codexAppInput?: CodexAppTurnInput;
  /** Immutable botmux/Lark turn identity for reply routing. Sourced from the
   * runner input's top-level `replyTurnId`, falling back to the structured
   * sidecar's `clientUserMessageId`. Threaded onto the app-server request's
   * clientUserMessageId (when structured is supported) and onto the final
   * marker as both PR's `turnId` and master's `replyTurnId`. */
  replyTurnId?: string;
  /** Explicit positive (from the daemon admission gate, decision A): this
   * authorized human input/answer may `turn/steer` into an already-active Codex
   * App turn. Missing/false ⇒ forced serial (starts its own turn only when the
   * runner is idle). Never inferred here — copied verbatim from the decoded
   * control line's `codexAppSteerable`. */
  codexAppSteerable?: true;
  codexAppReceiveSteer?: true;
  codexAppSubstituteKey?: string;
  upgradeSteerToken?: string;
  /** Wall-clock at which the runner dequeued this control line. Used as the real
   * final's startedAtMs for a multi-member steered group so an early
   * botmux-send marker cannot suppress the true answer. */
  receivedAtMs?: number;
}

const output = new RunnerControlWriter();
const { writeLine, prompt } = createRunnerTerminal(output);
const cotCollector = new CodexAppCotCollector();
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const RECONCILIATION_TIMEOUT_MS = 5_000;
const RECONCILIATION_PAGE_LIMIT = 3;
const RECONCILIATION_PAGE_SIZE = 50;
/** Delay between bounded-history re-scans while a keep-pending reconcile waits
 * for the accepted native turn's own completion. The regular notification
 * handler settles the turn the moment its real completion arrives, so this only
 * paces the fallback scan (a thin completion whose full record is history-only). */
const RECONCILIATION_KEEP_PENDING_RETRY_MS = 200;
/** Fail-closed window for a keep-pending reconcile's re-scan loop, structurally
 * aligned with the worker's Codex App no-progress liveness window by reusing
 * its constant: the loop must never fail-closed while the watchdog still
 * considers the turn alive. The deadline is RESET on every forward-progress
 * notification for the accepted turn (see handleNotification), so a legitimate
 * long tool/model turn that keeps emitting activity is not killed by a stale
 * fixed ceiling. The accepted native turn's own lifecycle normally bounds the
 * wait (its completion settles the turn through the regular notification
 * handler); this window is the fail-closed safety net for a turn that goes
 * silent — without it the loop would poll thread/turns/list (~5Hz) forever.
 * The no-progress watchdog only projects a stalled UI state and never cancels
 * the runner, so it is NOT a safety net for this loop. */
const RECONCILIATION_KEEP_PENDING_TIMEOUT_MS = CODEX_APP_NO_PROGRESS_TIMEOUT_MS;

/** Test-only shrink for the keep-pending ceiling (same convention as the
 * startup timeout override); production always uses the constant above. */
function keepPendingTimeoutMs(): number {
  if (process.env.NODE_ENV === 'test') {
    const override = Number(process.env.BOTMUX_TEST_CODEX_APP_KEEP_PENDING_TIMEOUT_MS);
    if (Number.isFinite(override) && override > 0) return override;
  }
  return RECONCILIATION_KEEP_PENDING_TIMEOUT_MS;
}
/** Consecutive app-server lifecycle notifications may arrive in separate stdout
 * reads. Briefly debounce an idle edge so turn/completed followed immediately
 * by an autonomous turn/started never exposes a false ready boundary. */
const RUNNER_IDLE_SETTLE_MS = 20;

class AppServerRpcError extends Error {
  constructor(
    readonly method: string,
    readonly code: number | undefined,
    readonly data: unknown,
    message: string,
  ) {
    super(`${method}: ${message}`);
    this.name = 'AppServerRpcError';
  }
}

class AppServerRequestTimeoutError extends Error {
  constructor(readonly method: string, readonly timeoutMs: number) {
    super(`${method}: timed out after ${timeoutMs}ms; request acceptance is unknown`);
    this.name = 'AppServerRequestTimeoutError';
  }
}

class CodexAppActiveWriterError extends Error {
  constructor(readonly threadId: string, cause: unknown) {
    super(
      `thread ${threadId} already has an active writer: `
      + `${String((cause as Error)?.message ?? cause)}`,
    );
    this.name = 'CodexAppActiveWriterError';
  }
}

function asError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

function parseArgs(argv: string[]): Args {
  const controlBootstrapPath = process.env[CODEX_APP_CONTROL_BOOTSTRAP_ENV];
  // app-server and every model-launched tool inherit process.env. Remove even
  // the non-secret bootstrap path before either can start; private key material
  // was never present in env/argv/layout.
  delete process.env[CODEX_APP_CONTROL_BOOTSTRAP_ENV];
  const out: Args = {
    sessionId: '',
    codexBin: 'codex',
    cwd: process.cwd(),
    controlGeneration: '',
    controlPrivateKey: undefined as unknown as KeyObject,
    allowReasoningCatalog: true,
  };
  for (let i = 0; i < argv.length; i++) {
    const key = argv[i];
    const val = argv[i + 1];
    if (key === '--session-id' && val !== undefined) { out.sessionId = val; i++; }
    else if (key === '--codex-bin' && val !== undefined) { out.codexBin = val; i++; }
    else if (key === '--cwd' && val !== undefined) { out.cwd = val; i++; }
    else if (key === '--thread-id' && val !== undefined) { out.threadId = val; i++; }
    else if (key === '--fork-thread') out.forkThread = true;
    else if (key === '--resume-pin' && (val === 'model' || val === 'model-effort')) { out.resumePin = val; i++; }
    else if (key === '--resume-pin-gate-drop' && val !== undefined) {
      try {
        const drop = JSON.parse(val) as Partial<CodexAppPinGateDrop>;
        if (drop && typeof drop.effort === 'string' && Array.isArray(drop.supported)
          && typeof drop.catalog === 'boolean') {
          out.resumePinGateDrop = {
            effort: drop.effort,
            supported: drop.supported.filter((x): x is string => typeof x === 'string'),
            catalog: drop.catalog,
            ...(typeof drop.model === 'string' ? { model: drop.model } : {}),
            ...(drop.unconfirmed === true ? { unconfirmed: true } : {}),
          };
        }
      } catch { /* malformed verdict: data stays gated by args.reasoningEffort */ }
      i++;
    }
    else if (key === '--strict-resume') out.strictResume = true;
    else if (key === '--isolated-substitute') out.isolatedSubstitute = true;
    else if (key === '--disable-cli-bypass') out.disableCliBypass = true;
    else if (key === '--guest-guard') out.guestGuard = true;
    else if (key === '--bot-name' && val !== undefined) { out.botName = val; i++; }
    else if (key === '--group-join-prompt' && val !== undefined) { out.groupJoinPrompt = val; i++; }
    else if (key === '--group-join-title-digest' && val !== undefined) { out.groupJoinTitleDigest = val; i++; }
    else if (key === '--group-join-title-length' && val !== undefined) {
      const length = Number(val);
      if (Number.isInteger(length) && length > 0) out.groupJoinTitleLength = length;
      i++;
    }
    else if (key === '--title-prefix' && val !== undefined) { out.titlePrefix = normalizeCodexAppTitlePrefix(val); i++; }
    else if (key === '--bot-open-id' && val !== undefined) { out.botOpenId = val; i++; }
    else if (key === '--locale' && val !== undefined) { out.locale = val; i++; }
    else if (key === '--native-gateway') out.nativeGateway = true;
    else if (key === '--model' && val !== undefined) { out.model = val; i++; }
    else if (key === '--reasoning-effort' && val !== undefined) { out.reasoningEffort = val; i++; }
    else if (key === '--codex-reasoning-catalog' && val !== undefined) {
      if (val !== 'off') throw new Error('--codex-reasoning-catalog accepts only off');
      out.allowReasoningCatalog = false;
      i++;
    }
    else if (key === '--service-tier' && val !== undefined) {
      if (val !== 'default' && val !== 'priority' && val !== 'ultrafast') {
        throw new Error('--service-tier accepts default, priority, or ultrafast');
      }
      out.serviceTier = val;
      i++;
    }
    else if (key === '--browser-family' && (val === 'chrome' || val === 'edge')) { out.browserFamily = val; i++; }
    else if (key === '--browser-extensions' && val !== undefined) { out.browserExtensions = parseBrowserExtensions(JSON.parse(val)); i++; }
    else if (key === '--browser-plugin-root' && val !== undefined) { out.browserPluginRoot = val; i++; }
    else if (key === '--browser-auto-approve-origins') { out.browserAutoApproveOrigins = true; }
  }
  if (!out.sessionId) throw new Error('--session-id is required');
  if (out.forkThread && !out.threadId) throw new Error('--fork-thread requires --thread-id');
  if (out.strictResume && !out.threadId) throw new Error('--strict-resume requires --thread-id');
  if (!controlBootstrapPath) throw new Error(`${CODEX_APP_CONTROL_BOOTSTRAP_ENV} is required`);
  if (out.isolatedSubstitute && (out.threadId || out.forkThread || out.browserFamily || out.strictResume)) {
    throw new Error('Isolated substitutes require a fresh Codex App thread without browser tools');
  }
  const control = consumeCodexAppControlBootstrap(controlBootstrapPath, out.sessionId);
  out.controlGeneration = control.generation;
  out.controlPrivateKey = control.privateKey;
  out.controlSocketPath = control.socketPath;
  out.controlLocatorPath = control.locatorPath;
  return out;
}

function appDeveloperInstructions(args: Args): string {
  const zh = args.locale === 'zh';
  const identity = [
    args.botName ? `Bot name: ${args.botName}` : '',
    args.botOpenId ? `Bot open_id: ${args.botOpenId}` : '',
    `botmux session_id: ${args.sessionId}`,
  ].filter(Boolean).join('\n');

  if (args.nativeGateway) return nativeGatewayDeveloperInstructions(args, identity);

  const locale = zh ? 'zh' : 'en';
  const formattingGuidance = t('ai.followup.feishu_safe_emphasis', undefined, locale);
  // #4068: the conditional `ai.routing.no_local_addresses` developer instruction
  // was removed with the prompt rule; address safety is enforced by deterministic
  // output sanitization (the BOTMUX_HIDE_LOCAL_ADDRESSES snapshot still drives
  // the `botmux send`/card sanitizers in env-only sessions).

  if (zh) {
    return [
      '你正在通过 botmux 接入飞书/Lark，但运行载体是 Codex App 的 app-server 协议，不是 Codex CLI TUI。',
      '普通飞书轮次的最终回答会自动发回原会话。只写给提问者看的答复，不要附带内部操作总结。常规回复不要调用 `botmux send` 或 `botmux report`，忽略旧提示中强制手动发信的要求。',
      // #6276: the dispatch completion convention rides as hidden turn context;
      // without this exception the ban above wins and the result never returns.
      // #6283: legacy `--bot` dispatches and older CLIs' exact-root inline
      // fallback carry the protocol as a visible 「— 完成回报 —」 footer with no
      // hidden marker, so the exception must also recognize that heading and
      // name both report forms. The footer text itself stays byte-stable for
      // cross-version zero-injection stripping (see dispatch.ts).
      '本轮消息带有「派单完成约定」，或带有 botmux 生成的「— 完成回报 —」可见页脚（旧式 `--bot` 派单、旧版 CLI 的 exact-root 内联回退都算）时，派单回报不属于常规回复：仍须按其中的命令运行 `botmux report --dispatch-root …` 或 `botmux report … --legacy-dispatch`，自动转发的最终回答不会送达派单方会话。',
      `若已确认本轮完整答复送达且无需补充，或本轮明确无需回复，最终只输出 ${BRIDGE_NOTHING_TO_SEND_SENTINEL}。只发过进度时仍须给出最终答复。`,
      '后台会话历史的私聊轮次只在值班窗口显示，值班人员可自行点击发布。请在最终回答里提出疑问，不调用任何飞书发信或问答卡片工具。',
      '只有在用户明确要求中途主动推送、发送附件，或需要通过 @ 触发其他机器人接力时，才可以使用 `botmux send`。',
      // #6283: the dispatch completion convention's same-topic archive is a
      // `botmux send --no-mention` the rule above must not suppress. The
      // archive section can ride hidden (marker) or as a visible brief suffix
      // on legacy/old-CLI paths, so recognize both.
      '本轮消息带有「派单完成约定」并要求原话题留档，或简报末尾带有 botmux 生成的「— 原话题留档 —」段落时，完成后还须运行 `botmux send --no-mention "子项目完成 + 产出位置/摘要"` 留一份人可见的最终交付；不要 @ 主 bot，不要新开话题。',
      '需要用户选择时，原生 `request_user_input` 会桥接为飞书问答卡片并等待答复；也可使用 `botmux ask`，但不要自行加 `--no-custom`、`--quick` 或 `--layout row`（`--layout row` 也会自动关闭输入框）——默认保留自定义回复输入框，除非用户明确要求只能点选。不要通过聊天卡片索取密码等秘密。',
      '`botmux history`、`botmux quoted`、`botmux bots` 等 shell helper 仍然可用；需要读取飞书上下文时可以调用。',
      formattingGuidance,
      args.browserFamily
        ? '当 `botmux_browser` 工具存在时，Chrome/Edge 操作必须使用该工具；不要寻找或回退到 `node_repl`、Playwright 服务或其它浏览器控制面。'
        : '',
      larkToolPromptFromEnv('zh'),
      identity ? `<identity>\n${identity}\n</identity>` : '',
    ].filter(Boolean).join('\n\n');
  }

  return [
    'You are connected to Feishu/Lark through botmux, but the runtime is the Codex App app-server protocol rather than the Codex CLI TUI.',
    'Ordinary chat turns automatically forward your final answer to Lark. Write only the answer for the recipient. Omit internal activity summaries. Do not call `botmux send` or `botmux report` for normal replies, even if older prompt text requires it.',
    // #6276: the dispatch completion convention rides as hidden turn context;
    // without this exception the ban above wins and the result never returns.
    // #6283: legacy `--bot` dispatches and older CLIs' exact-root inline
    // fallback carry the protocol as a visible 「— 完成回报 —」 footer with no
    // hidden marker, so the exception must also recognize that heading and
    // name both report forms. The footer text itself stays byte-stable for
    // cross-version zero-injection stripping (see dispatch.ts).
    'When this turn carries the 「派单完成约定」 dispatch completion convention, or a botmux-generated visible 「— 完成回报 —」 footer (including legacy `--bot` dispatches and the exact-root inline fallback from older CLIs), a dispatch report is not a normal reply: still run `botmux report --dispatch-root …` or `botmux report … --legacy-dispatch` as the convention or footer requires, because the auto-forwarded final answer never reaches the dispatcher session.',
    `If the complete answer was confirmed delivered this turn and nothing remains to add, or the turn explicitly requires no reply, output only ${BRIDGE_NOTHING_TO_SEND_SENTINEL}. A progress update alone still requires a final answer.`,
    'Private dashboard history turns return to the operator in that window. The operator can publish a selected answer. On a private turn ask questions in your final text and do not use messaging or ask-card tools.',
    'Use `botmux send` only for explicit mid-turn push updates, attachments, or cross-bot @mentions.',
    // #6283: the dispatch completion convention's same-topic archive is a
    // `botmux send --no-mention` the rule above must not suppress. The archive
    // section can ride hidden (marker) or as a visible brief suffix on
    // legacy/old-CLI paths, so recognize both.
    'When this turn carries the 「派单完成约定」 convention requiring a same-topic archive, or its brief ends with a botmux-generated 「— 原话题留档 —」 section, also run `botmux send --no-mention "子项目完成 + 产出位置/摘要"` to leave a human-visible final delivery in the task topic; do not @ the main bot and do not open a new topic.',
    'Native request_user_input questions are bridged to Lark ask cards and wait for a human answer; botmux ask is also available. When using botmux ask, omit --no-custom, --quick and --layout row by default (--layout row also disables the custom input), so the card keeps its custom reply input unless the user explicitly asks for click-only choices. Do not request secrets through chat cards.',
    '`botmux history`, `botmux quoted`, and `botmux bots` remain available as shell helpers when you need Lark context.',
    formattingGuidance,
    args.browserFamily
      ? 'When the `botmux_browser` tool is present, use it for Chrome/Edge operations. Do not look for or fall back to node_repl, standalone Playwright, or another browser-control surface.'
      : '',
    larkToolPromptFromEnv('en'),
    identity ? `<identity>\n${identity}\n</identity>` : '',
  ].filter(Boolean).join('\n\n');
}

/**
 * Developer instructions in a native IM gateway's core. The final message is
 * posted by the channel gateway into the chat the turn came from; `botmux send`
 * follows the turn's <botmux_task> (as <botmux_http_response_mode> says); a
 * synchronous request_user_input becomes a card in that chat, answerable only
 * within the turn, while an asynchronous one is refused at the core's ask
 * entry (core/native-gateway-ask-dispatch.ts). No Feishu/Lark context helpers
 * and no managed lark-cli exist there (an apiOnly bot gets no binding).
 */
function nativeGatewayDeveloperInstructions(args: Args, identity: string): string {
  const browser = !!args.browserFamily;
  if (args.locale === 'zh') {
    return [
      '你通过 botmux 运行，运行载体是 Codex App 的 app-server 协议，不是 Codex CLI TUI。',
      '你的最终 assistant message 会由通道网关发到当前聊天，聊天里的人会看到它；只输出最终回答。',
      '不要自己发送消息：只有本轮 `<botmux_task>` 明确给出了发送方式时，才严格按它发送，不使用其它形式的 `botmux send`。',
      '需要用户选择时，原生 `request_user_input` 会以卡片发到当前聊天并等待作答（也可使用 `botmux ask`；使用 `botmux ask` 时不要自行加 `--no-custom`、`--quick` 或 `--layout row`（`--layout row` 也会关闭自定义回复），默认保留自定义回复能力，除非用户明确要求只能点选；具体作答入口随频道而定）；提问只在本轮内有效，本轮结束即作废。不等答复就继续运行的异步提问在这里不受支持，会被直接拒绝。不要通过卡片索取密码等秘密。',
      browser
        ? '当 `botmux_browser` 工具存在时，Chrome/Edge 操作必须使用该工具；不要寻找或回退到 `node_repl`、Playwright 服务或其它浏览器控制面。'
        : '',
      identity ? `<identity>\n${identity}\n</identity>` : '',
    ].filter(Boolean).join('\n\n');
  }
  return [
    'You run through botmux on the Codex App app-server protocol rather than the Codex CLI TUI.',
    'Your final assistant message is posted by the channel gateway into the current chat, where people will read it; output only the final answer.',
    'Do not send messages yourself: only when this turn\'s `<botmux_task>` gives you a delivery instruction, use exactly that, and no other form of `botmux send`.',
    'When you need the user to choose, native request_user_input questions are posted as a card in the current chat and wait for an answer (botmux ask works too; when using botmux ask, omit --no-custom, --quick and --layout row by default — --layout row also disables custom replies — to keep custom replies enabled unless the user explicitly asks for click-only choices; the answer entry depends on the channel); a question is valid only within this turn and is void once the turn ends. Asynchronous questions that continue without waiting for the answer are not supported here and are refused. Do not request secrets through chat cards.',
    browser
      ? 'When the `botmux_browser` tool is present, use it for Chrome/Edge operations. Do not look for or fall back to node_repl, standalone Playwright, or another browser-control surface.'
      : '',
    identity ? `<identity>\n${identity}\n</identity>` : '',
  ].filter(Boolean).join('\n\n');
}

class AppServerClient {
  processIdentity?: CodexAppProcessIdentity;
  private child: ChildProcessWithoutNullStreams;
  /** NDJSON framing + pending table. 'microtask' dispatch keeps a response's
   *  awaiting continuation ahead of a notification coalesced behind it. */
  private readonly rpc = new JsonRpcStdioCore({
    dispatch: 'microtask',
    mapRpcError: (method, error) => new AppServerRpcError(
      method,
      typeof error.code === 'number' ? error.code : undefined,
      error.data,
      typeof error.message === 'string' ? error.message : JSON.stringify(error),
    ),
    onMessage: msg => this.dispatch(msg),
  });
  private notificationHandlers: Array<(msg: JsonObject) => void> = [];
  private requestHandlers: Array<(msg: JsonObject) => boolean> = [];
  private lastStderr = '';
  private fatalError?: Error;
  private initialized = false;
  readonly lifetime = new AbortController();

  get hasExited(): boolean {
    // 后代可能继续持有 stdio，进程退出不能等到 close 才识别。
    return this.child.exitCode !== null || this.child.signalCode !== null;
  }

  get executionIdentity(): { pid: number; procStart: string } | undefined {
    if (process.platform !== 'linux' || !this.initialized || this.hasExited || !this.child.pid) return undefined;
    // The npm entry point stays alive as a Node launcher. Its native Codex
    // child owns the persistent tool host and must be the signed engine root;
    // attesting Node instead makes the native child look like an old tool on
    // the next turn. Reuse the kernel/stdio proof captured at initialization.
    const pid = this.processIdentity?.enginePid ?? this.child.pid;
    const procStart = readProcessStartIdentity(pid);
    if (this.processIdentity && procStart !== this.processIdentity.engineProcStart) return undefined;
    return procStart ? { pid, procStart } : undefined;
  }

  constructor(codexBin: string, cwd: string) {
    const serverArgs = ['app-server', '--listen', 'stdio://'];
    if (args.isolatedSubstitute) serverArgs.push('--disable', 'hooks', '--disable', 'plugins', '--disable', 'shell_snapshot');
    if (args.guestGuard) serverArgs.push(...codexFamilyGuestGuardArgs(), ...CODEX_NO_INTERACTIVE_SHELL_ARGS);
    this.child = spawn(codexBin, serverArgs, {
      cwd,
      // Capability hint for integrations that otherwise send their own cards.
      // The daemon still applies the live chat/turn display policy per update.
      env: { ...process.env, BOTMUX_CODEX_COMMENTARY_SUPPORTED: '1' },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    this.child.stdout.on('data', chunk => this.rpc.push(chunk.toString('utf8')));
    this.child.stdin.on('error', err => this.failAll(new Error(`Codex app-server stdin error: ${err.message}`)));
    this.child.stderr.on('data', chunk => {
      const text = chunk.toString('utf8');
      this.lastStderr = (this.lastStderr + text).slice(-8000);
      if (process.env.BOTMUX_CODEX_APP_DEBUG === '1') output.error(text);
    });
    this.child.on('error', err => {
      const hint = (err as NodeJS.ErrnoException).code === 'ENOENT'
        ? '\nHint: install the Codex CLI, or set cliPathOverride to the desktop app bundled binary, for example /Applications/ChatGPT.app/Contents/Resources/codex (current) or /Applications/Codex.app/Contents/Resources/codex (legacy).'
        : '';
      this.failAll(new Error(`Failed to start Codex app-server with "${codexBin}": ${err.message}${hint}`));
    });
    this.child.on('exit', (code, signal) => {
      writeLine(`[codex-app] app-server exited (code=${code}, signal=${signal})`);
      const err = this.fatalError ?? new Error(`Codex app-server exited (code=${code}, signal=${signal})${this.lastStderr ? `\n${this.lastStderr}` : ''}`);
      if (this.lastStderr) output.error(`[codex-app-server] exited with code=${code}, signal=${signal}; stderr tail:\n${this.lastStderr}\n`);
      this.failAll(err);
    });
  }

  onNotification(handler: (msg: JsonObject) => void): void {
    this.notificationHandlers.push(handler);
  }

  onRequest(handler: (msg: JsonObject) => boolean): void {
    this.requestHandlers.push(handler);
  }

  async initialize(timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS): Promise<void> {
    await this.request('initialize', {
      clientInfo: { name: 'botmux-codex-app', version: '0.0.0' },
      capabilities: { experimentalApi: true },
    }, { timeoutMs });
    this.notify('initialized');
    this.processIdentity = captureCodexAppProcessIdentity(this.child.pid ?? 0);
    // Idle-state timers can run while a replacement client is initializing.
    // Publish no root until capture finishes, so a live launcher can never be
    // registered first and then mistaken for an unauthorized engine swap.
    this.initialized = true;
  }

  request(
    method: string,
    params: unknown,
    options: { timeoutMs?: number } = {},
  ): Promise<any> {
    const id = this.rpc.nextId();
    const { timeoutMs } = options;
    if (timeoutMs !== undefined && (!Number.isFinite(timeoutMs) || timeoutMs <= 0)) {
      return Promise.reject(new AppServerRequestTimeoutError(method, Math.max(0, timeoutMs)));
    }
    const response = this.rpc.track(id, method, {
      timeoutMs,
      onTimeout: (m, ms) => new AppServerRequestTimeoutError(m, ms),
      unrefTimer: true,
    });
    try {
      this.write({ jsonrpc: '2.0', id, method, params });
    } catch (err) {
      this.rpc.abort(id, asError(err));
    }
    return response;
  }

  respond(id: number | string, result: unknown): void {
    this.write({ jsonrpc: '2.0', id, result });
  }

  respondError(id: number | string, message: string): void {
    this.write({ jsonrpc: '2.0', id, error: { code: -32000, message } });
  }

  notify(method: string, params?: unknown): void {
    const msg: JsonObject = { jsonrpc: '2.0', method };
    if (params !== undefined) msg.params = params;
    this.write(msg);
  }

  close(): void {
    this.lifetime.abort();
    try { this.child.kill(); } catch { /* already gone */ }
  }

  private write(msg: JsonObject): void {
    if (this.fatalError) throw this.fatalError;
    this.child.stdin.write(JSON.stringify(msg) + '\n');
  }

  private failAll(err: Error): void {
    this.lifetime.abort();
    this.fatalError = this.fatalError ?? err;
    this.rpc.failAll(this.fatalError);
  }

  /** Server requests and notifications; responses are settled by the RPC core. */
  private dispatch(msg: JsonObject): void {
    if ((typeof msg.id === 'number' || typeof msg.id === 'string') && typeof msg.method === 'string') {
      for (const handler of this.requestHandlers) {
        if (handler(msg)) return;
      }
      this.respond(msg.id, { decision: 'decline' });
      return;
    }

    if (typeof msg.method === 'string') {
      for (const handler of this.notificationHandlers) handler(msg);
    }
  }
}

let args: Args;
try {
  args = parseArgs(process.argv.slice(2));
} catch (err: any) {
  output.error(`${err?.message ?? err}\n`);
  process.exit(2);
}

let controlSeq = 0;
let controlAckedSeq = 0;
let controlSentThrough = 0;
const controlQueue: Array<{ seq: number; kind: string; payload: JsonObject; onAck?: () => void }> = [];
let controlFatal = false;
let controlSocket: Socket | undefined;
let controlChallenge: string | undefined;
let controlAccepted = false;
let controlSupportsTurnInterrupt = false;
let controlAcceptanceCount = 0;
let controlReconnectTimer: NodeJS.Timeout | undefined;
let resolveControlReady!: () => void;
const controlReady = new Promise<void>(resolve => { resolveControlReady = resolve; });
const CONTROL_QUEUE_MAX_RECORDS = 2_048;
const controlEndpoints = new CodexAppControlEndpointTracker();

function scheduleControlReconnect(): void {
  if (controlFatal || controlReconnectTimer) return;
  controlReconnectTimer = setTimeout(() => {
    controlReconnectTimer = undefined;
    connectControlSocket();
  }, 250);
}

function flushControlQueue(): void {
  const socket = controlSocket;
  const challenge = controlChallenge;
  if (controlFatal || !socket || socket.destroyed || !controlAccepted || !challenge) return;
  try {
    for (const marker of controlQueue) {
      if (marker.seq <= controlSentThrough) continue;
      socket.write(`${encodeCodexAppSignedControlMarker(
        args.controlPrivateKey,
        args.sessionId,
        args.controlGeneration,
        challenge,
        marker.seq,
        marker.kind,
        marker.payload,
      )}\n`);
      controlSentThrough = marker.seq;
    }
  } catch (err: any) {
    controlFatal = true;
    console.error(`Codex App control channel failed closed: ${err?.message ?? err}`);
    process.exit(2);
  }
}

function nextControlEndpoint(): { endpoint: string; epoch?: string } | undefined {
  if (args.controlSocketPath) return { endpoint: args.controlSocketPath };
  if (!args.controlLocatorPath) return undefined;
  return takeCodexAppControlLocatorEndpoint({
    locatorPath: args.controlLocatorPath,
    sessionId: args.sessionId,
    tracker: controlEndpoints,
  });
}

function connectControlSocket(): void {
  if (controlFatal || (controlSocket && !controlSocket.destroyed)) return;
  const target = nextControlEndpoint();
  if (!target) {
    scheduleControlReconnect();
    return;
  }
  // A never-accepted locator endpoint may retry with the existing 250ms
  // reconnect backoff; the protected 256-bit locator epoch is still required
  // before acceptance. Once accepted, its endpoint is permanently burned and
  // only a newly published locator can be used.
  const socket = createConnection(target.endpoint);
  const handshakeTimer = armCodexAppControlHandshakeTimeout(() => {
    socket.destroy(new Error('Codex App control endpoint handshake timed out'));
  });
  handshakeTimer.unref?.();
  const decoder = new CodexAppControlLineDecoder();
  const handshake = new CodexAppControlRunnerHandshake(
    args.sessionId,
    args.controlGeneration,
    target.epoch,
  );
  controlSocket = socket;
  controlChallenge = undefined;
  controlAccepted = false;
  controlSupportsTurnInterrupt = false;
  controlSentThrough = controlAckedSeq;
  socket.setNoDelay(true);
  socket.on('data', chunk => {
    const decoded = decoder.push(chunk);
    if (decoded.droppedMalformed) {
      socket.destroy(new Error('oversized Codex App control response'));
      return;
    }
    for (const line of decoded.lines) {
      if (controlSocket !== socket) {
        socket.destroy(new Error('unexpected Codex App control response'));
        return;
      }
      const action = handshake.handle(parseCodexAppControlWireRecord(line), controlSentThrough);
      if (action.type === 'authenticate') {
        controlChallenge = action.challenge;
        socket.write(`${encodeCodexAppControlAuth(
          args.controlPrivateKey,
          args.sessionId,
          args.controlGeneration,
          action.challenge,
        )}\n`);
      } else if (action.type === 'accepted') {
        // `accepted` is intentionally unsigned. Its authority is the protected
        // locator's independent epoch plus the already-bound random endpoint.
        // Ed25519 still authenticates every runner marker to the worker.
        controlAccepted = true;
        controlSupportsTurnInterrupt = action.turnInterrupt === true;
        clearTimeout(handshakeTimer);
        if (args.controlLocatorPath) controlEndpoints.noteAccepted(target.endpoint);
        controlAcceptanceCount++;
        resolveControlReady();
        // The first acceptance happens before app-server initialization; it is
        // not a ready boundary. Re-authentication can publish the live state
        // only after initialization has completed.
        if (controlAcceptanceCount > 1 && runnerReady) settleRunnerState();
        flushControlQueue();
      } else if (action.type === 'ack' && controlAccepted) {
        if (action.seq > controlAckedSeq) controlAckedSeq = action.seq;
        while (controlQueue[0] && controlQueue[0].seq <= controlAckedSeq) {
          controlQueue.shift()!.onAck?.();
        }
      } else if (action.type === 'guide_queue' && controlSupportsTurnInterrupt) {
        const epoch = activeTurn?.epoch;
        const guide = action.turnEpoch === epoch ? tryAdmitSteer(action.tailId) : Promise.resolve(false);
        void guide.then(ok => emitMarker('interrupt_result', { requestId: action.requestId, status: ok ? 'delivered' : 'stale_turn' }));
      } else if (action.type === 'interrupt' && controlSupportsTurnInterrupt) {
        void interruptTurn(action.requestId, action.turnEpoch);
      } else if (action.type === 'compact' && controlAccepted) {
        void runNativeCompact(action);
      } else if (action.type === 'side-question' && controlAccepted) {
        void runSideQuestion(action);
      } else {
        socket.destroy(new Error('out-of-order Codex App control response'));
        return;
      }
    }
  });
  socket.on('error', () => { /* close schedules a retry */ });
  socket.on('close', () => {
    clearTimeout(handshakeTimer);
    if (controlSocket === socket) {
      controlSocket = undefined;
      controlChallenge = undefined;
      controlAccepted = false;
    }
    scheduleControlReconnect();
  });
}

function emitMarker(kind: string, payload: JsonObject, onAck?: () => void): void {
  if (controlQueue.length >= CONTROL_QUEUE_MAX_RECORDS) {
    controlFatal = true;
    console.error('Codex App control queue exceeded its fail-closed bound');
    process.exit(2);
    return;
  }
  controlQueue.push({ seq: ++controlSeq, kind, payload, onAck });
  flushControlQueue();
}

function emitFinalMarker(
  payload: JsonObject,
  opts: { disposition?: 'steer_superseded'; drainUsage?: boolean } = {},
): void {
  // Usage draining is caller-controlled so an N-final expansion of one native
  // completion does not let the FIRST (superseded) transaction steal the usage:
  // only the LAST real final drains the accumulator. Default (no opts) drains,
  // preserving every existing single-final caller. A `steer_superseded`
  // transaction never carries usage and never drains.
  const superseded = opts.disposition === 'steer_superseded';
  const drainUsage = superseded ? false : (opts.drainUsage ?? true);
  // Attach this turn's token usage (if the accumulator saw coherent totals) and
  // drain its accumulator. Keyed by the codex native turn id; omitted when no
  // usage was observed / a protocol anomaly was detected — never zeros.
  const usageKey = typeof payload.nativeTurnId === 'string' && payload.nativeTurnId.length > 0
    ? payload.nativeTurnId
    : undefined;
  const acc = usageKey && drainUsage ? usageAccumulators.get(usageKey) : undefined;
  const usage = acc?.result() ?? undefined;
  if (acc?.warning && !usage) {
    // Surface a protocol anomaly rather than silently omitting usage — a
    // regression/negative-baseline should be visible in the runner log.
    writeLine(`[codex-app] token usage dropped for turn ${usageKey ?? '?'}: ${acc.warning}`);
  }
  if (usageKey && drainUsage) usageAccumulators.delete(usageKey);

  // Dual-name the turn identity so both protocol vocabularies ride the same
  // signed final transaction:
  //   - PR #597: `turnId` (botmux/Lark id) + `nativeTurnId` (codex app-server id)
  //     — consumed by the worker's serial dispatch FIFO (settleFinal).
  //   - master:  `replyTurnId` (botmux/Lark id) + `appTurnId` (codex id) — the
  //     names the runner-protocol normalizer + steer-ack correlation expect.
  // `appTurnId` is always present: a turn that never bound a native id (e.g. a
  // turn/start rejection) gets a synthetic codex-app-error id, matching master's
  // controller failure-id contract so the worker can still key the completion.
  const replyTurnId = typeof payload.turnId === 'string' && payload.turnId.length > 0
    ? payload.turnId
    : undefined;
  const appTurnId = usageKey ?? `codex-app-error-${Date.now()}-${++finalFailureSequence}`;

  const original = Buffer.from(String(payload.content ?? ''), 'utf8');
  const truncated = original.length > CODEX_APP_CONTROL_FINAL_MAX_BYTES;
  const content = truncated
    ? Buffer.concat([
        original.subarray(0, CODEX_APP_CONTROL_FINAL_MAX_BYTES - 64),
        Buffer.from('\n\n[botmux: final output truncated at control limit]', 'utf8'),
      ])
    : original;
  const id = `${String(payload.turnId ?? 'turn')}:${String(payload.completedAtMs ?? Date.now())}`;
  const total = Math.ceil(content.length / CODEX_APP_CONTROL_FINAL_CHUNK_BYTES);
  const { content: _content, ...metadata } = payload;
  emitMarker('final-start', {
    id,
    total,
    truncated,
    ...metadata,
    appTurnId,
    ...(replyTurnId ? { replyTurnId } : {}),
    ...(usage ? { usage } : {}),
    ...(superseded ? { disposition: 'steer_superseded' } : {}),
  });
  for (let index = 0; index < total; index++) {
    const start = index * CODEX_APP_CONTROL_FINAL_CHUNK_BYTES;
    emitMarker('final-chunk', {
      id,
      index,
      data: content.subarray(start, start + CODEX_APP_CONTROL_FINAL_CHUNK_BYTES).toString('base64'),
    });
  }
  emitMarker('final-end', { id, total });
}

connectControlSocket();

let client!: AppServerClient;
let threadId = args.threadId;
let threadRolloutPath: string | undefined;
let pendingThreadTitle: { threadId: string; name?: string; attempts: number; writing?: boolean } | undefined;
let titleWritesStopped = false;
const browserBroker = args.browserFamily
  ? new CodexBrowserBroker({
      sessionId: args.sessionId,
      family: args.browserFamily,
      extensions: args.browserExtensions,
      autoApproveOrigins: args.browserAutoApproveOrigins === true,
      codexBin: args.codexBin,
      ...(args.browserPluginRoot ? { pluginRoot: args.browserPluginRoot } : {}),
      readConfig: params => client.request('config/read', params, { timeoutMs: DEFAULT_REQUEST_TIMEOUT_MS }),
      readConfigRequirements: () => client.request(
        'configRequirements/read',
        {},
        { timeoutMs: DEFAULT_REQUEST_TIMEOUT_MS },
      ),
    })
  : undefined;
let threadReady = false;
let strictThreadResume = args.strictResume === true || args.forkThread === true;
let forkPending = args.forkThread === true;
let activeTurn: ActiveTurn | null = null;
let activeTurnEpoch = 0;
/** App-server may start a Goal continuation without a Botmux input. Keep that
 * native lifecycle separate from `activeTurn`; otherwise the next Lark input
 * is incorrectly sent with turn/start and its completion can be discarded as
 * belonging to an "unexpected" native turn. */
let nativeActiveTurnId: string | undefined;
let currentModel: string | undefined;
function reportThreadRuntime(id: string, settings: JsonObject): void {
  if (!currentModel || currentModel.length > 256) return;
  const effort = settings.reasoningEffort ?? settings.effort;
  emitMarker('runtime', { threadId: id, model: currentModel,
    ...(typeof effort === 'string' && effort.length <= 32 ? { reasoningEffort: effort } : {}) });
}
let effortUpdateTail: Promise<void> = Promise.resolve();
const queue: QueuedInput[] = [];
// Upgrade follow-ups have no retry attempt. Keep their ids until runner
// replacement so a duplicate cannot emit another final after settlement.
const upgradeSteerReplyIds = new Set<string>();
let inputBuffer = '';
let processing = false;
/** At most one pre-final Lark `turn/steer` admission runs at a time (checkpoint:
 * startResponsePending ≠ steerInFlight — this guards ONLY the steer RPC). */
let steerAdmitting = false;
/** An unknown turn/start|turn/steer outcome fenced the generation. Stops all
 * dequeue / steer / final / idle-state emission until the process is torn down
 * (the worker's authenticated `fatal` lifecycle fails the control generation). */
let generationFenced = false;
let runnerReady = false;
let cleanInputUnsupported = false;
let codexVersionChecked = false;
let codexVersion: CodexVersion | undefined;
let cleanVersionWarningShown = false;
let runnerIdleSettleTimer: NodeJS.Timeout | undefined;

/** Per-turn token accumulators keyed by codex native turn id. Fed by
 *  thread/tokenUsage/updated notifications; drained (and deleted) when the
 *  matching turn's final marker is emitted. Bounded by turn lifetime — a turn
 *  that never finalizes leaves at most one stale entry, cleared on next final. */
const usageAccumulators = new Map<string, TurnTokenUsageAccumulator>();
/** Only one turn is active at a time; a small cap bounds leakage from turns
 *  that never emit a final marker. */
const MAX_USAGE_ACCUMULATORS = 8;
/** Monotonic counter for synthetic appTurnId values on finals that never bound a
 *  codex native turn id (e.g. turn/start rejections). Mirrors master's controller
 *  failure-id contract (`codex-app-error-<now>-<seq>`). */
let finalFailureSequence = 0;

/** Get (or create, with bounded pruning) the usage accumulator for a turn. */
function getOrCreateUsageAccumulator(turnId: string): TurnTokenUsageAccumulator {
  let acc = usageAccumulators.get(turnId);
  if (!acc) {
    // Bounded pruning: a turn that never emits a final marker (crash/interrupt)
    // would otherwise leak its accumulator. Evict the oldest insertion at the cap.
    if (usageAccumulators.size >= MAX_USAGE_ACCUMULATORS) {
      const oldest = usageAccumulators.keys().next().value;
      if (oldest !== undefined) usageAccumulators.delete(oldest);
    }
    acc = new TurnTokenUsageAccumulator();
    usageAccumulators.set(turnId, acc);
  }
  return acc;
}

function replyOwner(turn: ActiveTurn | null | undefined): Dispatch | undefined {
  return turn?.dutyGuided ? turn.accepted?.[0] : turn?.accepted?.at(-1);
}

function privateIntermediateOutput(turn: ActiveTurn | null | undefined): boolean {
  return !!turn?.dutyGuided || isDutyTurn(replyOwner(turn)?.replyTurnId);
}

// Bind the PTY frame to this authenticated connection, native turn and owner.
// Recheck at admission: a delayed frame cannot become a new turn or a Goal steer.
function upgradeSteerToken(turn: ActiveTurn | null): string | undefined {
  const owner = replyOwner(turn);
  if (!controlAccepted || controlAcceptanceCount < 2 || !controlChallenge || !runnerReady
      || !threadId || !turn?.serverStarted || !turn.canonicalNativeTurnId
      || turn.canonicalNativeTurnId !== nativeActiveTurnId || turn.accepted?.length !== 1
      || turn.finalAnswerStarted || turn.completionSeen || turn.reconciliation || turn.pendingCompletions.length > 0
      || !owner?.replyTurnId?.startsWith('om_') || !canSteer(turn, owner.input, 'upgrade-root')) return;
  return createHash('sha256').update(JSON.stringify([
    controlChallenge, threadId, turn.epoch, turn.canonicalNativeTurnId, owner.replyTurnId,
  ])).digest('hex');
}

function emitRunnerState(
  busy = processing || queue.length > 0 || nativeActiveTurnId !== undefined || compactBlocksNativeTurn(),
  tracksTurn = activeTurn !== null,
): void {
  const owner = replyOwner(activeTurn);
  const activeReplyTurnId = owner?.replyTurnId;
  // Match the final marker's clock for a steered group.
  const activeStartedAtMs = (activeTurn?.accepted?.length ?? 0) > 1 ? owner?.receivedAtMs : activeTurn?.startedAtMs;
  const appServerProcess = client?.executionIdentity;
  const token = busy && tracksTurn && queue.length === 0 ? upgradeSteerToken(activeTurn) : undefined;
  emitMarker('state', {
    busy,
    atMs: Date.now(),
    // Input is accepted only after the runner has initialized and emitted this
    // signed state. The worker uses this field as a runtime type-ahead gate;
    // authentication alone never releases a prompt.
    acceptingInput: runnerReady,
    emitsTerminalRateLimit: true,
    ...(token ? { upgradeSteerV1: token, upgradeSteerChallenge: controlChallenge } : {}),
    ...(runnerReady && threadId ? { sideQuestionThreadId: threadId, supportsCompact: !compactUncertain } : {}),
    ...(busy && tracksTurn && activeReplyTurnId ? { activeReplyTurnId, activeStartedAtMs } : {}),
    ...(client?.processIdentity ? { processIdentity: client.processIdentity } : {}),
    // This process owns tool execution. The outer runner owns reply routing;
    // the signed state must attest both sides of that process boundary.
    ...(appServerProcess ? { appServerProcess } : {}),
    ...(busy && !tracksTurn ? { tracksTurn: false } : {}),
  });
  publishInterruptTarget();
}

function publishInterruptTarget(): void {
  if (!controlSupportsTurnInterrupt) return;
  const turn = activeTurn;
  const nativeId = turn?.canonicalNativeTurnId;
  const replyTurnId = replyOwner(turn)?.replyTurnId;
  const tail = queue.at(-1)?.replyTurnId;
  const batch = tail && turn && !turn.steerInFlight && turn.accepted?.every(m =>
    m.replyTurnId?.startsWith('om_') || isHistoryInput(m.replyTurnId)) && dutySteerBatch(turn.accepted[0]?.input, queue, tail, turn.accepted);
  emitMarker('interrupt_target', turn && turn.serverStarted && !turn.completed && nativeId
    && nativeId === nativeActiveTurnId && replyTurnId
    ? { turnEpoch: turn.epoch, replyTurnId, ...(batch ? { queueCount: batch.length, queueTail: tail } : {}) } : {});
}

async function interruptTurn(requestId: string, turnEpoch: number): Promise<void> {
  const turn = activeTurn;
  const nativeId = turn?.canonicalNativeTurnId;
  const tid = threadId;
  if (!runnerReady || generationFenced || !tid || !turn || turn.epoch !== turnEpoch
      || !turn.serverStarted || turn.completed || !nativeId || nativeId !== nativeActiveTurnId) {
    emitMarker('interrupt_result', { requestId, status: 'stale_turn' });
    return;
  }
  // Freeze native coordinates before the RPC. Any queued input stays queued,
  // and the normal turn/completed path owns the final and next-turn admission.
  if (!turn.interruptRequest) {
    const priorInterruptRequested = turn.interruptRequested;
    turn.interruptRequested = true;
    turn.interruptRequest = client.request('turn/interrupt', { threadId: tid, turnId: nativeId }, { timeoutMs: 8_000 })
      .then(() => {
        // A confirmed stop withdraws cards immediately. Do not cancel before the
        // outcome: a definite RPC rejection leaves the original request usable.
        cancelUserInputRequests(nativeId);
        return true;
      }, error => {
        writeLine(`[codex-app] turn interrupt failed: ${asError(error).message}`);
        turn.interruptRequest = undefined;
        if (error instanceof AppServerRpcError) {
          // Definite rejection proves that this stop was not accepted. Keep the
          // pending cards and native requests alive; answers racing the RPC are
          // released by nativeStopSuppressesResponse after this rollback.
          turn.interruptRequested = priorInterruptRequested;
          if (activeTurn === turn && !turn.interruptRequested) void tryAdmitSteer();
        } else {
          // Timeout/transport failure leaves acceptance unknown. Preserve the
          // conservative stopped fence and withdraw every answer consumer.
          cancelUserInputRequests(nativeId);
        }
        return false;
      });
  }
  const delivered = await turn.interruptRequest;
  emitMarker('interrupt_result', { requestId, status: delivered ? 'delivered' : 'delivery_failed' });
}

function cancelRunnerIdleSettle(): void {
  if (!runnerIdleSettleTimer) return;
  clearTimeout(runnerIdleSettleTimer);
  runnerIdleSettleTimer = undefined;
}

/** Publish native-busy immediately, but debounce idle across adjacent app-server
 * lifecycle records. The timer re-reads live state, so queued input or a newly
 * started native turn cannot be overwritten by a stale busy:false callback. */
function settleRunnerState(): void {
  if (generationFenced) return;
  if (compactBlocksNativeTurn() || nativeActiveTurnId !== undefined) {
    cancelRunnerIdleSettle();
    emitRunnerState(true, activeTurn !== null);
    return;
  }
  if (runnerIdleSettleTimer) return;
  runnerIdleSettleTimer = setTimeout(() => {
    runnerIdleSettleTimer = undefined;
    if (generationFenced) return;
    const busy = processing || queue.length > 0 || nativeActiveTurnId !== undefined || compactBlocksNativeTurn();
    emitRunnerState(busy, activeTurn !== null);
    if (!busy) prompt();
  }, RUNNER_IDLE_SETTLE_MS);
  runnerIdleSettleTimer.unref?.();
}

function detectedCodexVersion(): CodexVersion | undefined {
  if (codexVersionChecked) return codexVersion;
  codexVersionChecked = true;
  try {
    const result = spawnSync(args.codexBin, ['--version'], {
      cwd: args.cwd,
      env: process.env,
      encoding: 'utf8',
      timeout: 10_000,
    });
    codexVersion = parseCodexVersion(`${result.stdout ?? ''}\n${result.stderr ?? ''}`);
  } catch {
    codexVersion = undefined;
  }
  return codexVersion;
}

function makeTurn(clientUserMessageId: string | undefined, requestKind: 'start' | 'steer'): ActiveTurn {
  cotCollector.reset();
  let resolveDone!: () => void;
  const done = new Promise<void>(resolve => { resolveDone = resolve; });
  return {
    ...(clientUserMessageId ? { clientUserMessageId } : {}),
    epoch: ++activeTurnEpoch,
    identityConflictReported: false,
    completed: false,
    requestKind,
    requestAccepted: false,
    pendingCompletions: [],
    pendingNotifications: [],
    startedAtMs: Date.now(),
    lastActivityMarkerAtMs: 0,
    serverStarted: false,
    finalText: '',
    itemText: new Map(),
    asyncItemIds: new Set(),
    knownAgentItemIds: new Set(),
    phase: 'starting',
    done,
    resolveDone,
  };
}

const TURN_ACTIVITY_MARKER_MIN_INTERVAL_MS = 5_000;

/**
 * Expose app-server lifecycle activity to the parent worker without polluting
 * the visible terminal. Progress markers are throttled because token-delta
 * notifications can arrive many times per second; submitted/completed edges
 * are always emitted.
 */
function emitTurnActivity(
  turn: ActiveTurn,
  phase: 'submitted' | 'progress' | 'completed',
  force = false,
): void | Promise<void> {
  const atMs = Date.now();
  if (phase === 'progress' && !force && atMs - turn.lastActivityMarkerAtMs < TURN_ACTIVITY_MARKER_MIN_INTERVAL_MS) return;
  turn.lastActivityMarkerAtMs = atMs;
  const replyTurnId = phase === 'completed' ? undefined : replyOwner(turn)?.replyTurnId;
  const payload = {
    phase,
    atMs,
    ...(replyTurnId ? { replyTurnId } : {}),
    ...(turn.nativeTurnId ? { turnId: turn.nativeTurnId } : {}),
  };
  if (phase === 'submitted' && replyTurnId) {
    return new Promise<void>(resolve => emitMarker('activity', payload, resolve));
  }
  emitMarker('activity', payload);
}

function publishTurnThinking(turn: ActiveTurn, method: string, params: JsonObject): void {
  if (privateIntermediateOutput(turn)) return;
  const entries = cotCollector.observe(method, params);
  const replyTurnId = replyOwner(turn)?.replyTurnId;
  if (!replyTurnId) return;
  const commentary = prepareCodexCommentaryMarker(replyTurnId, method, params.item);
  if (commentary) emitMarker('commentary', commentary);
  if (!entries.length) return;
  const marker = prepareCodexAppCotMarker(replyTurnId, entries);
  if (marker) emitMarker('thinking', marker);
}

function flushTurnThinking(turn: ActiveTurn): void {
  const entries = cotCollector.drain();
  if (privateIntermediateOutput(turn)) return;
  const replyTurnId = replyOwner(turn)?.replyTurnId;
  if (!replyTurnId) return;
  // Keep each marker within the wire entry limit even if a malformed stream
  // left many unfinished items. The final reservation is still alive here, so
  // the worker can resolve this exact reply owner before consuming the final.
  for (const entry of entries) {
    const marker = prepareCodexAppCotMarker(replyTurnId, [entry]);
    if (marker) emitMarker('thinking', marker);
  }
}

const userInputRequests = new Map<number | string, { turnId?: string; controller: AbortController }>();
const asyncUserInputRequests = new Map<string, { turnId: string; controller: AbortController }>();
const seenAsyncQuestions = new Set<string>();

function cancelAsyncUserInputRequests(turnId?: string): void {
  for (const [id, pending] of asyncUserInputRequests) {
    if (turnId !== undefined && pending.turnId !== turnId) continue;
    asyncUserInputRequests.delete(id);
    pending.controller.abort();
  }
}

function handleAsyncUserInput(item: JsonObject, nativeTurnId: string, turn: ActiveTurn): void {
  if (privateIntermediateOutput(turn)) return;
  const identity = parseCodexAsyncUserInput({ threadId, itemId: item.id, nativeTurnId });
  if (!identity || generationFenced || seenAsyncQuestions.has(identity.itemId)) return;
  const current = client;
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, current.lifetime.signal]);
  const owner = replyOwner(turn);
  const originTurnId = owner?.replyTurnId ?? owner?.clientUserMessageId ?? turn.clientUserMessageId;
  const context = {
    sessionId: args.sessionId, larkAppId: process.env.BOTMUX_LARK_APP_ID ?? '',
    chatId: process.env.BOTMUX_CHAT_ID ?? '', rootMessageId: process.env.BOTMUX_ROOT_MESSAGE_ID, originTurnId,
  };
  const reportFailure = (reason: 'limit' | 'invalid_questions', questions?: import('./core/ask-types.js').AskQuestion[]) => {
    void postCodexAsk(context, questions ?? [{ prompt: 'Async question could not be displayed', inputMode: 'text',
      multiSelect: false, options: [] }], signal, identity, reason)
      .catch(error => { if (!signal.aborted) writeLine(`[codex-app] async question notice failed: ${asError(error).message}`); });
  };
  try {
    const questions = parseCodexAsyncQuestions(item);
    if (asyncUserInputRequests.size >= 32) {
      reportFailure('limit', questions);
      output.display(String(item.text ?? questions.map(q => q.prompt).join('\n')));
      return;
    }
    if (seenAsyncQuestions.size >= 1024) {
      const oldest = [...seenAsyncQuestions].find(id => !asyncUserInputRequests.has(id));
      if (oldest) seenAsyncQuestions.delete(oldest);
    }
    seenAsyncQuestions.add(identity.itemId);
    asyncUserInputRequests.set(identity.itemId, { turnId: nativeTurnId, controller });
    // Nonblocking: the model continues; the daemon will admit a correlated
    // human answer through its existing worker FIFO, even after this turn ends.
    void postCodexAsk(context, questions, signal, identity).then(result => {
      if (!signal.aborted && result.kind !== 'answered') {
        writeLine(`[codex-app] async question ${identity.itemId} ended: ${result.kind}`);
      }
    }).catch(error => {
      if (!signal.aborted) {
        writeLine(`[codex-app] async question ${identity.itemId} failed: ${asError(error).message}`);
        // Retain the question in ordinary terminal output if no card can be used.
        output.display(String(item.text ?? questions.map(q => q.prompt).join('\n')));
      }
    }).finally(() => {
      if (asyncUserInputRequests.get(identity.itemId)?.controller === controller) {
        asyncUserInputRequests.delete(identity.itemId);
      }
    });
  } catch (error) {
    writeLine(`[codex-app] async question ${identity.itemId} rejected: ${asError(error).message}`);
    reportFailure('invalid_questions');
  }
}

function cancelUserInputRequests(turnId?: string): void {
  for (const [id, pending] of userInputRequests) {
    if (turnId !== undefined && pending.turnId !== turnId) continue;
    userInputRequests.delete(id);
    pending.controller.abort();
  }
}

/** A card answer racing Stop must wait for the stop outcome. A definite RPC
 * rejection rolls the stop back and releases the answer; accepted or ambiguous
 * stops suppress it. The interrupt promise already converts errors to boolean. */
async function nativeStopSuppressesResponse(turn: ActiveTurn): Promise<boolean> {
  const interrupt = turn.interruptRequest;
  if (!interrupt) return turn.interruptRequested === true;
  const delivered = await interrupt;
  return delivered || turn.interruptRequested === true;
}

function handleNativeUserInput(msg: JsonObject): void {
  if (generationFenced || userInputRequests.has(msg.id)) return;
  const current = client;
  const turn = activeTurn;
  const params = msg.params ?? {};
  const rawNativeTurnId = params.turnId ?? params.turn?.id;
  const nativeTurnId = typeof rawNativeTurnId === 'string' && rawNativeTurnId ? rawNativeTurnId : undefined;
  // Synchronous native questions belong to the active running turn. In
  // particular, a request arriving after Stop must never open a fresh card.
  if (!turn || turn.completed || turn.interruptRequested || params.threadId !== threadId
    || !nativeTurnId || (turn.nativeTurnId && nativeTurnId !== turn.nativeTurnId)) {
    current.respondError(msg.id, 'requestUserInput does not belong to the active running turn');
    return;
  }
  if (privateIntermediateOutput(turn)) {
    current.respondError(msg.id, 'Ask in your final answer in this conversation.');
    return;
  }
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, current.lifetime.signal]);
  userInputRequests.set(msg.id, { turnId: nativeTurnId, controller });
  // Waiting for the human answer is not stalled model work, and app-server is
  // silent meanwhile: keep the worker's no-progress window fed until it settles.
  const waitHeartbeat = setInterval(() => {
    if (!signal.aborted && client === current && !generationFenced && activeTurn === turn) {
      emitTurnActivity(turn, 'progress', true);
    }
  }, TURN_ACTIVITY_MARKER_MIN_INTERVAL_MS);
  waitHeartbeat.unref();
  const onClientDead = () => {
    if (client === current && !generationFenced && userInputRequests.get(msg.id)?.controller === controller) {
      fenceUnknown('turn/start', 'transport', turn);
    }
  };
  current.lifetime.signal.addEventListener('abort', onClientDead, { once: true });
  const owner = replyOwner(turn);
  const originTurnId = owner?.replyTurnId ?? owner?.clientUserMessageId ?? turn.clientUserMessageId;
  const isCurrent = () => !signal.aborted && client === current && activeTurn === turn
    && !turn.completed && !turn.interruptRequested && !generationFenced;
  void bridgeCodexUserInput({
    sessionId: args.sessionId, larkAppId: process.env.BOTMUX_LARK_APP_ID ?? '',
    chatId: process.env.BOTMUX_CHAT_ID ?? '', rootMessageId: process.env.BOTMUX_ROOT_MESSAGE_ID,
    originTurnId,
  }, params, signal).then(
    async result => {
      if (await nativeStopSuppressesResponse(turn)) return;
      if (isCurrent()) current.respond(msg.id, result);
    },
    async error => {
      if (await nativeStopSuppressesResponse(turn)) return;
      if (!isCurrent()) return;
      const message = `Codex user input failed: ${asError(error).message}`;
      writeLine(message);
      turn.userInputFailure = message;
      // An empty/error tool reply may be normalized to an unanswered success
      // by app-server. Interrupt instead, preserving the missing-human-answer
      // boundary; malformed coordinates were already rejected above.
      try {
        await current.request('turn/interrupt', { threadId: params.threadId, turnId: nativeTurnId }, { timeoutMs: 10_000 });
      } catch (interruptError) {
        if (!signal.aborted && client === current) {
          writeLine(`Codex user input interrupt failed: ${asError(interruptError).message}`);
          fenceUnknown('turn/start', 'transport', turn);
          current.close();
        }
      }
    },
  ).finally(() => {
    clearInterval(waitHeartbeat);
    current.lifetime.signal.removeEventListener('abort', onClientDead);
    if (userInputRequests.get(msg.id)?.controller === controller) userInputRequests.delete(msg.id);
  }).catch(error => {
    if (!signal.aborted && client === current) {
      writeLine(asError(error).message); fenceUnknown('turn/start', 'transport', turn); current.close();
    }
  });
}

function handleNativePermission(msg: JsonObject): void {
  const current = client;
  const turn = activeTurn;
  const params = msg.params ?? {};
  // A retransmitted request id still belongs to the existing waiter. Never turn
  // it into an early decline while Stop is pending and later answer it again.
  if (userInputRequests.has(msg.id)) return;
  if (generationFenced || !turn || turn.completed || turn.interruptRequested || !turn.nativeTurnId
    || params.threadId !== threadId || params.turnId !== turn.nativeTurnId
    || typeof params.itemId !== 'string' || !params.itemId) {
    current.respond(msg.id, { decision: 'decline' });
    return;
  }
  // The approval request carries no diff: bind it to the exact change set that
  // item/started showed, and refuse if that change set is unknown or moves.
  const fileChange = msg.method === 'item/fileChange/requestApproval'
    ? turn.permissionFileChanges?.get(params.itemId) : undefined;
  if (msg.method === 'item/fileChange/requestApproval' && !fileChange) {
    current.respond(msg.id, { decision: 'decline' });
    return;
  }
  const controller = new AbortController();
  const signal = AbortSignal.any([controller.signal, current.lifetime.signal]);
  userInputRequests.set(msg.id, { turnId: turn.nativeTurnId, controller });
  const waitHeartbeat = setInterval(() => {
    if (!signal.aborted && client === current && activeTurn === turn && !generationFenced) {
      emitTurnActivity(turn, 'progress', true);
    }
  }, TURN_ACTIVITY_MARKER_MIN_INTERVAL_MS);
  waitHeartbeat.unref();
  const owner = replyOwner(turn);
  const isCurrent = () => !signal.aborted && client === current && activeTurn === turn && !turn.completed
    && !turn.interruptRequested && !generationFenced;
  void bridgeCodexPermissionRequest({
    sessionId: args.sessionId, larkAppId: process.env.BOTMUX_LARK_APP_ID ?? '',
    chatId: process.env.BOTMUX_CHAT_ID ?? '', rootMessageId: process.env.BOTMUX_ROOT_MESSAGE_ID,
    originTurnId: owner?.replyTurnId ?? owner?.clientUserMessageId ?? turn.clientUserMessageId,
  }, msg.method, fileChange ? { ...params, proposedChanges: fileChange.changes } : params, signal).then(async result => {
    if (await nativeStopSuppressesResponse(turn)) return;
    if (isCurrent()) {
      current.respond(msg.id, fileChange && turn.permissionFileChanges?.get(params.itemId) !== fileChange
        ? { decision: 'decline' } : result);
    }
  }, async error => {
    if (await nativeStopSuppressesResponse(turn)) return;
    if (isCurrent()) {
      writeLine(`Codex permission declined: ${asError(error).message}`);
      current.respond(msg.id, { decision: 'decline' });
    }
  }).finally(() => {
    clearInterval(waitHeartbeat);
    if (userInputRequests.get(msg.id)?.controller === controller) userInputRequests.delete(msg.id);
  }).catch(error => {
    if (!signal.aborted && client === current) {
      writeLine(asError(error).message); fenceUnknown('turn/start', 'transport', turn); current.close();
    }
  });
}

const sideQuestion = new CodexAppSideQuestion();

// thread/compact/start returns an empty acknowledgement. Keep business input
// queued until the native turn reports its terminal and a compaction item.
// A timeout releases the caller, never native ownership. Once an outcome is
// ambiguous, forbid further maintenance/Goal steering in this process.
let compactUncertain = false;
interface CompactNativeOwnership {
  nativeId?: string;
  startedNativeIds: Set<string>;
}
let compactPending: { requestId: string; timer: NodeJS.Timeout } & CompactNativeOwnership | undefined;
interface UncertainCompactRecovery extends CompactNativeOwnership {
  threadId: string;
  nativeTerminal: boolean;
  deadlineAtMs: number;
}
let compactRecovery: UncertainCompactRecovery | undefined;

function compactRecoveryTimeoutMs(): number {
  if (process.env.NODE_ENV === 'test') {
    const override = Number(process.env.BOTMUX_TEST_COMPACT_RECOVERY_TIMEOUT_MS);
    if (Number.isFinite(override) && override > 0) return override;
  }
  return CODEX_APP_NO_PROGRESS_TIMEOUT_MS;
}

/** A compact whose terminal notification may be lost still owns the native
 * thread until its exact turn is proved terminal. A history-proven terminal
 * recovery record remains only to consume a duplicate/late notification. */
function compactBlocksNativeTurn(): boolean {
  return compactPending !== undefined || (compactRecovery !== undefined && !compactRecovery.nativeTerminal);
}

function fenceCompactOwnership(reason: string): void {
  if (generationFenced) return;
  generationFenced = true;
  cancelUserInputRequests();
  cancelAsyncUserInputRequests();
  emitLifecycle({ kind: 'fatal', operation: 'runner', category: 'protocol' });
  writeLine(`[codex-app] fenced generation: ${reason}`);
}

/** Never infer compact identity from turn/started arrival order. A second
 * distinct native turn is an ownership conflict even if it later completes. */
function noteCompactNativeStarted(ownership: CompactNativeOwnership, nativeId: string): boolean {
  if ((ownership.startedNativeIds.size > 0 && !ownership.startedNativeIds.has(nativeId))
      || (ownership.nativeId !== undefined && ownership.nativeId !== nativeId)) {
    fenceCompactOwnership(`conflicting native turns during compact (${[...ownership.startedNativeIds, nativeId].join(',')})`);
    return false;
  }
  ownership.startedNativeIds.add(nativeId);
  return true;
}

function noteCompactNativeEvidence(ownership: CompactNativeOwnership, nativeId: string): boolean {
  // Evidence is causal only for a turn started during THIS compact attempt. An
  // old compaction item can arrive while the current turn/started is delayed.
  if (!ownership.startedNativeIds.has(nativeId)
      || (ownership.nativeId !== undefined && ownership.nativeId !== nativeId)) {
    fenceCompactOwnership(`compaction evidence does not match the current native turn (${nativeId})`);
    return false;
  }
  ownership.nativeId = nativeId;
  return true;
}

function finishNativeCompact(requestId: string, ok: boolean): void {
  if (compactPending?.requestId !== requestId) return;
  clearTimeout(compactPending.timer);
  compactPending = undefined;
  emitMarker('compact_result', { requestId, ok });
  settleRunnerState();
  if (queue.length && !nativeActiveTurnId) void drainQueue();
}

function settleUncertainCompact(recovery: UncertainCompactRecovery, nativeTurn: JsonObject): void {
  if (compactRecovery !== recovery || recovery.nativeTerminal || !isProvenTerminalCompactTurn(nativeTurn)) return;
  recovery.nativeTerminal = true;
  if (recovery.nativeId && nativeActiveTurnId === recovery.nativeId) {
    nativeActiveTurnId = undefined;
    publishInterruptTarget();
  }
  settleRunnerState();
  if (queue.length && nativeActiveTurnId === undefined) void drainQueue();
}

function fenceUncertainCompact(recovery: UncertainCompactRecovery): void {
  if (compactRecovery !== recovery || recovery.nativeTerminal || generationFenced) return;
  fenceCompactOwnership(`compact turn ${recovery.nativeId ?? '(not started)'} has no terminal proof`);
}

/** Reconcile only the exact native compact id. An inProgress/missing row keeps
 * the pin; repeated bounded scans end in a signed fatal rather than either a
 * permanent FIFO wedge or a concurrent business turn. */
async function reconcileUncertainCompact(recovery: UncertainCompactRecovery): Promise<void> {
  const owner = client;
  while (compactRecovery === recovery && !recovery.nativeTerminal && !generationFenced
      && client === owner && !owner.hasExited) {
    if (Date.now() >= recovery.deadlineAtMs) {
      fenceUncertainCompact(recovery);
      return;
    }
    const nativeId = recovery.nativeId;
    if (nativeId) {
      const scanDeadlineAtMs = Math.min(Date.now() + RECONCILIATION_TIMEOUT_MS, recovery.deadlineAtMs);
      let cursor: string | null | undefined;
      try {
        for (let page = 0; page < RECONCILIATION_PAGE_LIMIT; page++) {
          const remaining = scanDeadlineAtMs - Date.now();
          if (remaining <= 0) break;
          const result = await owner.request('thread/turns/list', {
            threadId: recovery.threadId,
            ...(cursor ? { cursor } : {}),
            limit: RECONCILIATION_PAGE_SIZE,
            sortDirection: 'desc',
            itemsView: 'full',
          }, { timeoutMs: remaining });
          const terminal = (Array.isArray(result?.data) ? result.data : []).find(
            (candidate: JsonObject) => candidate?.id === nativeId && isProvenTerminalCompactTurn(candidate),
          );
          if (terminal) {
            settleUncertainCompact(recovery, terminal);
            return;
          }
          cursor = typeof result?.nextCursor === 'string' ? result.nextCursor : null;
          if (!cursor) break;
        }
      } catch (error) {
        if (compactRecovery === recovery && !recovery.nativeTerminal && !generationFenced) {
          writeLine(`[codex-app] compact history reconciliation failed: ${asError(error).message}`);
        }
      }
    }
    const remaining = recovery.deadlineAtMs - Date.now();
    if (remaining > 0) await delay(Math.min(RECONCILIATION_KEEP_PENDING_RETRY_MS, remaining));
  }
}

async function runNativeCompact(action: { requestId: string; threadId: string }): Promise<void> {
  const { requestId } = action;
  if (!runnerReady || generationFenced || action.threadId !== threadId || client.hasExited || processing
    || activeTurn || nativeActiveTurnId || queue.length || compactPending || compactUncertain || sideQuestion.running) {
    emitMarker('compact_result', { requestId, ok: false });
    settleRunnerState();
    return;
  }
  const uncertain = () => {
    if (generationFenced) return;
    const pending = compactPending;
    if (pending?.requestId !== requestId) return;
    compactUncertain = true;
    const recovery: UncertainCompactRecovery = {
      threadId: action.threadId,
      nativeId: pending.nativeId,
      startedNativeIds: new Set(pending.startedNativeIds),
      nativeTerminal: false,
      deadlineAtMs: Date.now() + compactRecoveryTimeoutMs(),
    };
    compactRecovery = recovery;
    finishNativeCompact(requestId, false);
    void reconcileUncertainCompact(recovery);
  };
  const timeout = process.env.NODE_ENV === 'test' && Number(process.env.BOTMUX_TEST_COMPACT_MS) > 0
    ? Number(process.env.BOTMUX_TEST_COMPACT_MS) : 120_000;
  const timer = setTimeout(uncertain, timeout);
  timer.unref();
  compactPending = { requestId, startedNativeIds: new Set(), timer };
  cancelRunnerIdleSettle();
  emitRunnerState(true, false);
  try {
    await client.request('thread/compact/start', { threadId }, { timeoutMs: 120_000 });
  } catch (error) {
    if (error instanceof AppServerRpcError) finishNativeCompact(requestId, false);
    else uncertain();
  }
}

async function runSideQuestion(action: { requestId: string; threadId: string; question: string }): Promise<void> {
  const current = client;
  const socket = controlSocket;
  if (!socket) return;
  const owner = new AbortController();
  const onClose = () => owner.abort();
  socket.once('close', onClose);
  try {
    const result = !args.isolatedSubstitute && runnerReady && !generationFenced && action.threadId === threadId && !current.hasExited
      ? await sideQuestion.ask(current, {
        parentId: action.threadId, question: action.question, cwd: args.cwd, model: currentModel, signal: owner.signal,
      })
      : { reason: 'unavailable' };
    if (client === current && controlSocket === socket && controlAccepted && !generationFenced) {
      emitMarker('btw_result', { requestId: action.requestId, ...result });
    }
  } finally {
    socket.off('close', onClose);
  }
}

function handleServerRequest(msg: JsonObject): boolean {
  if (args.isolatedSubstitute) {
    client.respondError(msg.id, 'Tools and approvals are disabled for isolated substitutes');
    return true;
  }
  const method = msg.method;
  const requestThread = msg.params?.threadId ?? msg.params?.conversationId;
  // A side thread cannot acquire the main thread's approvals or browser tool.
  if (sideQuestion.ownsThread(requestThread) || (sideQuestion.running && requestThread == null)) {
    client.respondError(msg.id, 'Tool requests are unavailable in a side question');
    return true;
  }
  if (method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval') {
    if (args.disableCliBypass) handleNativePermission(msg);
    else client.respond(msg.id, { decision: 'acceptForSession' });
    return true;
  }
  if (method === 'item/permissions/requestApproval') {
    client.respond(msg.id, { permissions: {}, scope: 'turn' });
    return true;
  }
  if (method === 'item/tool/requestUserInput') {
    handleNativeUserInput(msg);
    return true;
  }
  if (method === 'mcpServer/elicitation/request') {
    client.respond(msg.id, { action: 'cancel', content: null, _meta: null });
    return true;
  }
  if (method === 'item/tool/call') {
    if (!browserBroker) {
      client.respond(msg.id, { contentItems: [], success: false });
      return true;
    }
    void browserBroker.handleToolCall(msg.params as DynamicToolCallParams).then(
      result => client.respond(msg.id, result),
      error => client.respond(msg.id, {
        contentItems: [{
          type: 'inputText',
          text: `Browser operation failed: ${error instanceof Error ? error.message : String(error)}`,
        }],
        success: false,
      }),
    );
    return true;
  }
  if (method === 'execCommandApproval' || method === 'applyPatchApproval') {
    client.respond(msg.id, { decision: args.disableCliBypass ? 'denied' : 'approved_for_session' });
    return true;
  }
  return false;
}

function exactClientItemIndexes(turn: JsonObject, clientUserMessageId: string): number[] {
  if (turn?.itemsView !== 'full' || !Array.isArray(turn?.items)) return [];
  const indexes: number[] = [];
  for (let index = 0; index < turn.items.length; index++) {
    const item = turn.items[index];
    if (item?.type === 'userMessage' && item.clientId === clientUserMessageId) indexes.push(index);
  }
  return indexes;
}

function isTerminalNativeTurn(turn: JsonObject): boolean {
  return turn?.status === undefined
    || turn.status === 'completed'
    || turn.status === 'failed'
    || turn.status === 'interrupted';
}

/** Compact recovery cannot reuse the legacy business-turn convention that a
 * missing status is terminal. Only an explicit protocol terminal is proof. */
function isProvenTerminalCompactTurn(turn: JsonObject): boolean {
  return turn?.status === 'completed' || turn?.status === 'failed' || turn?.status === 'interrupted';
}

function recordedTurnAnswer(nativeTurnId: string): string | undefined {
  if (!threadId || !nativeTurnId) return undefined;
  const path = threadRolloutPath || findCodexRolloutBySessionId(threadId);
  return path ? readCodexTurnFinal(path, nativeTurnId) : undefined;
}

function isConfirmedAnswer(item: JsonObject, nativeTurnId: string): boolean {
  return item?.type === 'agentMessage' && item.delivery !== 'async' && item.questions == null
    && typeof item.text === 'string' && !!item.text.trim()
    && (item.phase === 'final_answer' || (item.phase == null && item.text === recordedTurnAnswer(nativeTurnId)));
}

/** Rebuild only from content causally after the exact user item. Never reuse
 * streamed text from a different native turn during identity reconciliation. */
function rebuildReconciledFinal(turn: JsonObject, userItemIndex: number): string {
  const following = Array.isArray(turn.items) ? turn.items.slice(userItemIndex + 1) : [];
  const finalAnswers = following.filter(
    (item: JsonObject) => item?.type === 'agentMessage' && item.phase === 'final_answer' && item.delivery !== 'async',
  );
  if (finalAnswers.length > 0) return String(finalAnswers.at(-1)?.text ?? '');
  if (turn?.error?.message) return `Codex App turn failed: ${String(turn.error.message)}`;
  const last = following.at(-1);
  if (turn.status === 'completed' && isConfirmedAnswer(last, turn.id)) return last.text;
  return '';
}

function applyNativeFailure(turn: ActiveTurn, nativeTurn: JsonObject): void {
  turn.failureCode = turn.interruptRequested && nativeTurn.status === 'interrupted'
    ? 'cancelled' : codexAppTurnFailureCode(nativeTurn);
  if (nativeTurn.status !== 'failed') return;
  const error = nativeTurn.error;
  const status = error?.codexErrorInfo?.responseTooManyFailedAttempts?.httpStatusCode
    ?? error?.codex_error_info?.response_too_many_failed_attempts?.http_status_code;
  if (status === 429) {
    turn.failureCode = CODEX_RATE_LIMIT_ERROR_CODE;
    turn.finalText = typeof error.message === 'string' && error.message
      ? `Codex App turn failed: ${error.message}` : 'Codex App turn failed: HTTP 429';
  }
}

/**
 * Apply the durable `task_complete.last_agent_message` when a terminal
 * notification carries no full items to rebuild the answer from. Shared by the
 * single-turn settle and the thin canonical steered-group settle: one ordered
 * steer group is a single native turn whose terminal record is the group's last
 * answer. `provenTurnId` is the identity the caller already matched against the
 * canonical id (the outer `params.turnId` / bound native id). The rollout is
 * read by THAT id, never the unverified inner `nativeTurn.id`; when both are
 * present and disagree the payload is inconsistent and we fail closed (leave any
 * streamed answer, never ship another turn's recorded text). Commentary/async
 * endings are suppressed, and a blank record must not erase a non-empty
 * `final_answer` that already streamed (older Codex builds).
 */
function applyRecordedTurnFinal(turn: ActiveTurn, nativeTurn: JsonObject, provenTurnId?: string): void {
  if (nativeTurn?.error) return;
  if (nativeTurn.status !== undefined && nativeTurn.status !== 'completed') return;
  const innerId = typeof nativeTurn?.id === 'string' ? nativeTurn.id : '';
  const expectedId = typeof provenTurnId === 'string' && provenTurnId
    ? provenTurnId
    : (typeof turn.nativeTurnId === 'string' ? turn.nativeTurnId : '');
  if (innerId && expectedId && innerId !== expectedId) {
    writeLine(`[codex-app] terminal turn id mismatch (canonical ${expectedId}, payload ${innerId}); ignoring recorded final`);
    return;
  }
  const queryId = expectedId || innerId;
  if (!queryId) return;
  const recorded = recordedTurnAnswer(queryId);
  if (recorded === undefined || recorded === turn.lastNonFinalMessage) return;
  if (recorded.trim() !== '' || turn.finalText.trim() === '') turn.finalText = recorded;
}

function completeActiveTurnFromNative(turn: ActiveTurn, nativeTurn: JsonObject, exactIndex?: number): void {
  if (activeTurn !== turn || turn.completed || !isTerminalNativeTurn(nativeTurn)) return;
  if (exactIndex !== undefined) {
    turn.finalText = rebuildReconciledFinal(nativeTurn, exactIndex);
    turn.itemText.clear();
    turn.knownAgentItemIds.clear();
  } else if (nativeTurn?.error?.message && !turn.finalText) {
    turn.finalText = `Codex App turn failed: ${String(nativeTurn.error.message)}`;
  } else if (!nativeTurn.error && (nativeTurn.status === 'completed' || nativeTurn.status === undefined)) {
    applyRecordedTurnFinal(turn, nativeTurn, turn.nativeTurnId);
  }
  applyNativeFailure(turn, nativeTurn);
  if (typeof nativeTurn?.id === 'string') {
    turn.nativeTurnId = nativeTurn.id;
    if (nativeActiveTurnId === nativeTurn.id) nativeActiveTurnId = undefined;
  }
  turn.completed = true;
  emitTurnActivity(turn, 'completed', true);
  turn.resolveDone();
}

function reportIdentityConflict(turn: ActiveTurn, observedNativeTurnId?: string, reason = 'no exact client id match'): void {
  if (activeTurn !== turn || turn.identityConflictReported) return;
  turn.identityConflictReported = true;
  const stableTurnId = turn.clientUserMessageId;
  const message = `Codex App native turn identity conflict (${reason}); refusing to attribute a completion without an exact clientUserMessageId match`;
  writeLine(`[codex-app] ${message}`);
  emitMarker('diagnostic', {
    code: 'native_turn_identity_conflict',
    message,
    ...(stableTurnId ? { turnId: stableTurnId } : {}),
    ...(turn.nativeTurnId ? { expectedNativeTurnId: turn.nativeTurnId } : {}),
    ...(observedNativeTurnId ? { observedNativeTurnId } : {}),
    atMs: Date.now(),
  });
  // Attribution failed closed, but the logical Botmux turn must still settle.
  // Leaving turn.done unresolved permanently poisons the runner FIFO and keeps
  // the session "busy" forever. Emit one explicit error final under the stable
  // client turn id; never reuse untrusted native text.
  turn.finalText = `Codex App turn failed: ${message}`;
  turn.itemText.clear();
  turn.knownAgentItemIds.clear();
  if (turn.nativeTurnId && nativeActiveTurnId === turn.nativeTurnId) {
    nativeActiveTurnId = undefined;
  }
  turn.completed = true;
  emitTurnActivity(turn, 'completed', true);
  turn.resolveDone();
}

async function reconcileCompletedTurn(
  turn: ActiveTurn,
  observedNativeTurnId?: string,
  options: { keepPendingWhileActive?: boolean } = {},
): Promise<void> {
  if (turn.reconciliation || turn.completed) return turn.reconciliation;
  const clientUserMessageId = turn.clientUserMessageId;
  if (!clientUserMessageId || !threadId) {
    reportIdentityConflict(turn, observedNativeTurnId, 'legacy input has no clientUserMessageId');
    return;
  }
  const epoch = turn.epoch;
  const sleep = (ms: number) => new Promise<void>(resolvePromise => setTimeout(resolvePromise, ms));
  // keepPendingWhileActive: wall-clock ceiling for the re-scan loop below.
  // Stored on the turn (not a closure local) so handleNotification can RESET
  // it on every forward-progress notification — a fixed deadline would kill a
  // legitimate long-running turn before the 90s liveness window fires.
  //
  // Gate arming on a bound native id. The progress-reset guard in
  // handleNotification is `notificationTurnId !== turn.nativeTurnId` — when
  // nativeTurnId is unset (a protocol-anomaly start response that returned no
  // id and had no prior exact turn/started proof) that guard falls fully open,
  // so ANY foreign/autonomous turn's progress would keep resetting this
  // deadline while `acceptedTurnWentTerminal` can never fire (it needs the id).
  // The loop would then never terminate. Without a native id we cannot track
  // this turn's own liveness at all, so fail closed immediately (leave the
  // deadline unset → the `?? 0` check below trips on the first scan) rather
  // than hang on unrelated activity.
  if (options.keepPendingWhileActive && turn.nativeTurnId) {
    turn.keepPendingDeadlineAtMs = Date.now() + keepPendingTimeoutMs();
  }
  let conflictReason = 'bounded history lookup found no match';
  turn.reconciliation = (async () => {
    for (;;) {
      // Each scan gets a fresh RPC budget.
      const scanDeadlineAtMs = Date.now() + RECONCILIATION_TIMEOUT_MS;
      const matches: Array<{ turn: JsonObject; itemIndex: number }> = [];
      // Whether THIS turn's own native turn has a terminal record in the
      // scanned history. The GLOBAL nativeActiveTurnId slot flipping to a
      // different id is NOT proof this turn terminated — an autonomous Goal
      // turn/started (or a late edge from another turn) flips it while the
      // accepted turn is still running. Only the accepted turn's own terminal
      // record is, so it is tracked per scan instead of comparing global slots.
      let acceptedTurnWentTerminal = false;
      let cursor: string | null | undefined;
      for (let page = 0; page < RECONCILIATION_PAGE_LIMIT; page++) {
        const remaining = scanDeadlineAtMs - Date.now();
        if (remaining <= 0) break;
        const result = await client.request('thread/turns/list', {
          threadId,
          ...(cursor ? { cursor } : {}),
          limit: RECONCILIATION_PAGE_SIZE,
          sortDirection: 'desc',
          itemsView: 'full',
        }, { timeoutMs: remaining });
        for (const candidate of Array.isArray(result?.data) ? result.data : []) {
          if (!isTerminalNativeTurn(candidate)) continue;
          if (turn.nativeTurnId && candidate?.id === turn.nativeTurnId) {
            acceptedTurnWentTerminal = true;
          }
          const indexes = exactClientItemIndexes(candidate, clientUserMessageId);
          if (indexes.length === 1) matches.push({ turn: candidate, itemIndex: indexes[0] });
          else if (indexes.length > 1) {
            reportIdentityConflict(turn, observedNativeTurnId, 'client id appears more than once in one turn');
            return;
          }
        }
        cursor = typeof result?.nextCursor === 'string' ? result.nextCursor : null;
        if (!cursor) break;
      }
      if (activeTurn !== turn || turn.epoch !== epoch || turn.completed) return;
      if (matches.length === 1) {
        completeActiveTurnFromNative(turn, matches[0].turn, matches[0].itemIndex);
        return;
      }
      if (matches.length > 1) {
        reportIdentityConflict(turn, observedNativeTurnId, 'bounded history lookup found multiple matches');
        return;
      }
      // No terminal turn with an exact client-id match in bounded history.
      //
      // A single foreign-id completion buffered before the start/steer response
      // is not causal proof that the ACCEPTED turn terminated: it can be a late
      // arrival from a previous / autonomous turn while the accepted turn is
      // still running, whose terminal record cannot be in history yet. Failing
      // closed immediately would kill the running turn and discard its real
      // completion when it arrives moments later.
      //
      // keepPendingWhileActive: keep the turn pending and re-scan while the
      // accepted native turn has NOT itself gone terminal in history. The
      // turn's own completion settles it through the regular notification
      // handler (tripping the turn.completed guard above); a thin completion
      // whose full record exists only in history is picked up by a re-scan.
      // Fail closed only when (a) the accepted turn's OWN terminal record is
      // in history with still no exact match — a genuine identity conflict,
      // distinct from another turn merely starting — or (b) the wall-clock
      // ceiling is reached (the turn never completes), so the loop cannot
      // poll thread/turns/list forever.
      if (!options.keepPendingWhileActive) break;
      if (acceptedTurnWentTerminal) {
        conflictReason = 'accepted native turn terminated without an exact client id match';
        break;
      }
      if (Date.now() >= (turn.keepPendingDeadlineAtMs ?? 0)) {
        conflictReason = 'bounded history lookup found no match within the keep-pending deadline';
        break;
      }
      await sleep(RECONCILIATION_KEEP_PENDING_RETRY_MS);
      if (activeTurn !== turn || turn.epoch !== epoch || turn.completed) return;
    }
    reportIdentityConflict(turn, observedNativeTurnId, conflictReason);
  })().catch(err => {
    if (activeTurn === turn && !turn.completed) {
      reportIdentityConflict(turn, observedNativeTurnId, `bounded history lookup failed: ${asError(err).message}`);
    }
  });
  await turn.reconciliation;
}

function handleNotification(msg: JsonObject, replayedAfterResponse = false): void {
  const params = msg.params ?? {};
  if (params.threadId !== threadId) {
    sideQuestion.observe(msg.method, params);
    return;
  }
  if (msg.method === 'serverRequest/resolved') {
    // app-server settled this request itself (e.g. interrupted); its card can no longer answer it.
    const pending = userInputRequests.get(params.requestId);
    if (pending) {
      userInputRequests.delete(params.requestId);
      pending.controller.abort();
    }
    return;
  }
  if (msg.method === 'thread/settings/updated') {
    if (threadId && params.threadId === threadId && params.threadSettings) {
      if (typeof params.threadSettings.model === 'string') currentModel = params.threadSettings.model;
      reportThreadRuntime(threadId, params.threadSettings);
    }
    return;
  }
  const notificationTurnId = params.turnId ?? params.turn?.id;
  const compactOwnership = compactPending
    ?? (compactRecovery && !compactRecovery.nativeTerminal ? compactRecovery : undefined);
  if (compactOwnership && typeof notificationTurnId === 'string') {
    if (msg.method === 'turn/started' && !noteCompactNativeStarted(compactOwnership, notificationTurnId)) return;
    if ((msg.method === 'thread/compacted'
        || (msg.method === 'item/completed' && params.item?.type === 'contextCompaction'))
      && !noteCompactNativeEvidence(compactOwnership, notificationTurnId)) return;
  }
  if (args.disableCliBypass && activeTurn && activeTurn.nativeTurnId && activeTurn.nativeTurnId === notificationTurnId
    && !activeTurn.completed && !activeTurn.interruptRequested && !generationFenced) {
    const item = params.item;
    if (msg.method === 'item/started' && item?.type === 'fileChange' && typeof item.id === 'string') {
      (activeTurn.permissionFileChanges ??= new Map()).set(item.id, item);
    } else if (msg.method === 'item/completed' && typeof item?.id === 'string') {
      activeTurn.permissionFileChanges?.delete(item.id);
    }
  }

  // Per-turn token usage rides on thread/tokenUsage/updated (NOT turn/completed).
  // Feed the accumulator for the matching native turn id; it is drained onto the
  // final marker under the same id when the turn's final transaction is emitted.
  if (msg.method === 'thread/tokenUsage/updated') {
    const usageTurnId = typeof notificationTurnId === 'string' && notificationTurnId.length > 0
      ? notificationTurnId
      : undefined;
    if (usageTurnId) {
      const usage = (params.tokenUsage ?? {}) as JsonObject;
      const parsed = parseTokenUsagePair(usage.total, usage.last);
      const acc = getOrCreateUsageAccumulator(usageTurnId);
      if (parsed) {
        acc.update(parsed.total, parsed.last);
      } else {
        // Malformed usage for a KNOWN turn: poison it (sticky). Silently skipping
        // would let a later valid notification rebuild a fresh baseline and report
        // only the last completion — a plausible-looking undercount. This also
        // covers asymmetric cacheWrite presence (total has it, last omits it or
        // vice-versa), where a 0-default would misattribute cache-create tokens.
        acc.poison('malformed tokenUsage notification');
      }
    } else {
      // No turnId to attribute usage to — can't fold it into any turn. Surface a
      // protocol warning rather than dropping it entirely silently.
      writeLine('[codex-app] tokenUsage notification without turnId (ignored)');
    }
    return;
  }

  if (msg.method === 'turn/started') {
    const startedId = typeof notificationTurnId === 'string' ? notificationTurnId : undefined;
    if (startedId && (!replayedAfterResponse
        || nativeActiveTurnId === undefined
        || nativeActiveTurnId === startedId)) nativeActiveTurnId = startedId;
    const turn = activeTurn;
    if (turn && startedId) {
      const exact = turn.clientUserMessageId
        ? exactClientItemIndexes(params.turn, turn.clientUserMessageId)
        : [];
      // B1/R4-B2: an exact-client `turn/started` proves the canonical native id
      // even before the turn/start response returns. First-proof-wins: bind only
      // if canonical is unset OR already this id; a different already-proven
      // canonical fences (contradiction). Same id opens the group + kicks.
      if (exact.length === 1) {
        if (!proveCanonicalExact(turn, startedId, 'exact_started')) return;
        if (!turn.nativeTurnId) turn.nativeTurnId = startedId;
        if (turn.phase === undefined || turn.phase === 'starting') turn.phase = 'open';
      }
      if (turn.nativeTurnId === startedId) {
        turn.serverStarted = true;
        publishInterruptTarget();
        emitTurnActivity(turn, 'progress', true);
        // Kick only when the canonical id is proven exact (not a bare id echo)
        // so a follow-up steers into the proven turn during a pending response.
        if ((turn.identityProof === 'exact_started' || turn.identityProof === 'exact_completed')
            && !turn.completed) void tryAdmitSteer();
        return;
      }
      // app-server is allowed to publish turn/started before replying to
      // turn/start. Without the response we do not yet know whether this is
      // our native turn, but dropping it also loses the first (and sometimes
      // only) progress edge. Replay it after the RPC binds nativeTurnId.
      if (!turn.requestAccepted && turn.requestKind === 'start') {
        const alreadyBufferedStart = turn.pendingNotifications.some(
          notification => notification.method === 'turn/started'
            && (notification.params?.turnId ?? notification.params?.turn?.id) === startedId,
        );
        if (!alreadyBufferedStart) turn.pendingNotifications.push(msg);
        return;
      }
    }
    // A Goal continuation is native work, not a Botmux turn. Keep the worker
    // busy while explicitly advertising that the initialized runner can accept
    // a Lark follow-up through turn/steer.
    if (runnerReady) {
      cancelRunnerIdleSettle();
      emitRunnerState(true, false);
    }
    return;
  }

  if (msg.method === 'turn/completed') {
    const nativeTurn = params.turn ?? {};
    const completedId = typeof notificationTurnId === 'string' ? notificationTurnId : undefined;
    if (completedId) cancelUserInputRequests(completedId);
    if (completedId && nativeTurn.status !== 'completed') cancelAsyncUserInputRequests(completedId);
    if (completedId && browserBroker) {
      void browserBroker.handleTurnEnded(completedId).catch(error => {
        writeLine(`[codex-app] browser turn-ended hook failed: ${asError(error).message}`);
      });
    }
    if (completedId && nativeActiveTurnId === completedId) {
      nativeActiveTurnId = undefined;
      publishInterruptTarget();
    }
    if (compactPending && completedId && compactPending.nativeId === completedId) {
      finishNativeCompact(compactPending.requestId, nativeTurn.status === 'completed');
      return;
    }
    if (compactRecovery && completedId && compactRecovery.nativeId === completedId) {
      // A late/duplicate compact completion is never evidence about a business
      // turn that may already have started after history proved this terminal.
      settleUncertainCompact(compactRecovery, nativeTurn);
      return;
    }
    const turn = activeTurn;
    if (!turn) {
      // An autonomous Goal turn finished with no tracked Botmux turn. If a
      // false-flag head was parked behind it (B3 gate), nativeActiveTurnId is
      // now cleared (line above) so re-kick the drain to start it as its own
      // turn — otherwise it would sleep forever. drainQueue no-ops when idle.
      if (runnerReady) settleRunnerState();
      if (queue.length > 0 && nativeActiveTurnId === undefined) void drainQueue();
      return;
    }
    // Group mode (R3): a steerable root that actually began ordered-steer work
    // routes EVERY completion through group-aware settlement — never the
    // single-turn completeActiveTurnFromNative / single-root reconcile, which
    // finalizeAcceptedGroup would then wrongly expand into N finals from a turn
    // that does not contain the whole group.
    if (inGroupMode(turn)) {
      turn.completionSeen = true;
      turn.steeringClosed = true;
      // Preserve every completion across an outstanding RPC response. Prefer a
      // canonical candidate if several terminal notifications cross the same
      // barrier; a later foreign completion must not overwrite proven content.
      const bufferedId = typeof turn.terminalCompletion?.id === 'string'
        ? turn.terminalCompletion.id
        : undefined;
      if (!turn.terminalCompletion
          || completedId === turn.canonicalNativeTurnId
          || bufferedId !== turn.canonicalNativeTurnId) {
        turn.terminalCompletion = nativeTurn;
      }
      // A steer RPC racing this completion, or a still-pending root start
      // response, is a barrier: buffer and let that continuation settle the group
      // once it appends its member / binds canonical. (canonical-only barrier.)
      const isCanonical = turn.canonicalNativeTurnId !== undefined
        && completedId === turn.canonicalNativeTurnId;
      if (isCanonical) {
        if (turn.steerInFlight || turn.startResponsePending) {
          emitLifecycle({ kind: 'completion_race', appTurnId: completedId, category: 'steer_in_flight' });
          return;
        }
        settleSteeredCompletion(turn, nativeTurn);
        return;
      }
      // A NON-canonical completion cannot itself close the group. If a steer is
      // still racing / the start response is pending, wait for that continuation
      // (it may prove the canonical id). Otherwise scan bounded history for the
      // one terminal turn that contains the full ordered group; fail closed
      // (identity error, no foreign text) on 0 / multiple / partial matches.
      if (turn.steerInFlight || turn.startResponsePending) {
        emitLifecycle({ kind: 'completion_race', appTurnId: completedId ?? '', category: 'steer_in_flight' });
        return;
      }
      void reconcileSteeredGroupFromHistory(turn, completedId);
      return;
    }
    if (turn.nativeTurnId && completedId === turn.nativeTurnId) {
      const exact = turn.clientUserMessageId
        ? exactClientItemIndexes(nativeTurn, turn.clientUserMessageId)
        : [];
      // R3-B2: an exact-client completion arriving BEFORE the start response is
      // upgraded to canonical identity proof — atomically bind the canonical id,
      // set an independent proof, and require a late start response to match it.
      // Until that atomic upgrade, the completion is only a candidate (buffered);
      // it must never single-turn-settle here in a way a late response could then
      // silently overwrite. Only a steerable root can upgrade (Goal steer / plain
      // legacy keep the original single-turn behavior below).
      if (exact.length === 1
          && !turn.requestAccepted
          && turn.startResponsePending
          && codexAppRootCanReceiveSteer(turn.accepted?.[0]?.input)
          && typeof completedId === 'string') {
        // R4-B2 first-proof-wins: a prior exact proof for a DIFFERENT id fences;
        // same id is idempotent. Never overwrite an already-proven canonical.
        if (!proveCanonicalExact(turn, completedId, 'exact_completed')) return;
        turn.completionSeen = true;
        turn.steeringClosed = true;
        turn.terminalCompletion = nativeTurn;
        emitLifecycle({ kind: 'completion_race', appTurnId: completedId, category: 'steer_in_flight' });
        return;
      }
      if (exact.length === 1) {
        completeActiveTurnFromNative(turn, nativeTurn, exact[0]);
        return;
      }
      if (!turn.requestAccepted) {
        turn.pendingCompletions.push(nativeTurn);
        return;
      }
      if (turn.requestKind === 'steer') {
        void reconcileCompletedTurn(turn, completedId);
        return;
      }
      completeActiveTurnFromNative(turn, nativeTurn);
      return;
    }
    const exact = turn.clientUserMessageId
      ? exactClientItemIndexes(nativeTurn, turn.clientUserMessageId)
      : [];
    // R3-B2: an exact-client full-items completion arriving BEFORE the start
    // response binds nativeTurnId is upgraded to canonical identity proof for a
    // steerable root (atomic: bind canonical id + independent proof + buffer as
    // candidate + require the late response to match). It must NOT single-turn
    // settle here — a late response with a different id would otherwise be unable
    // to correct an already-settled wrong attribution. The response path fences
    // on id mismatch and settles the buffered candidate on match.
    if (exact.length === 1
        && !turn.requestAccepted
        && turn.startResponsePending
        && codexAppRootCanReceiveSteer(turn.accepted?.[0]?.input)
        && typeof completedId === 'string') {
      // R4-B2 first-proof-wins: a prior exact proof for a DIFFERENT id fences;
      // same id is idempotent. Never overwrite an already-proven canonical.
      if (!proveCanonicalExact(turn, completedId, 'exact_completed')) return;
      turn.completionSeen = true;
      turn.steeringClosed = true;
      turn.terminalCompletion = nativeTurn;
      emitLifecycle({ kind: 'completion_race', appTurnId: completedId, category: 'steer_in_flight' });
      return;
    }
    if (exact.length === 1) {
      completeActiveTurnFromNative(turn, nativeTurn, exact[0]);
      return;
    }
    if (!turn.requestAccepted) {
      turn.pendingCompletions.push(nativeTurn);
      return;
    }
    void reconcileCompletedTurn(turn, completedId);
    return;
  }

  const turn = activeTurn;
  if (!turn) return;
  if (!turn.requestAccepted) {
    // turn/start notifications may beat their response. Buffer only that
    // request's candidate native events and replay after the response chooses
    // the authoritative id. For turn/steer, pre-response events can be old
    // autonomous output and are deliberately never promoted into the final.
    if (turn.requestKind === 'start' && typeof notificationTurnId === 'string') {
      turn.pendingNotifications.push(msg);
    }
    return;
  }
  if (turn.nativeTurnId && notificationTurnId && notificationTurnId !== turn.nativeTurnId) return;

  // Every notification for the active app-server turn is evidence of forward
  // progress, including reasoning/status events that do not render text.
  emitTurnActivity(turn, 'progress');
  // Reset the keep-pending reconcile ceiling on progress: a turn that is still
  // emitting activity must not be killed by a stale fixed deadline while the
  // 90s liveness window is being refreshed by the same progress markers.
  if (turn.keepPendingDeadlineAtMs !== undefined) {
    turn.keepPendingDeadlineAtMs = Date.now() + keepPendingTimeoutMs();
  }

  const item = params.item;
  if (msg.method === 'item/completed' && item?.type === 'agentMessage') {
    // Codex can record an explicit commentary-only ending as last_agent_message.
    turn.lastNonFinalMessage = item.phase === 'commentary' || item.delivery === 'async' ? item.text : undefined;
  }
  if (msg.method === 'item/completed' && item?.type === 'agentMessage' && item.delivery === 'async') {
    const id = String(item.id);
    turn.asyncItemIds.add(id);
    turn.itemText.delete(id);
    // Plain async notices and async questions share the same delivery tag.
    // Only an item with a question payload belongs to the ask broker.
    if (item.questions != null) {
      if (typeof notificationTurnId === 'string') handleAsyncUserInput(item, notificationTurnId, turn);
    } else if (!turn.knownAgentItemIds.has(id)) {
      turn.knownAgentItemIds.add(id);
      // A plain notice carries no promise of a trailing newline; without one
      // it fuses with the next terminal line. Keep the thinking marker on the
      // raw text — only the PTY display gets the boundary.
      if (typeof item.text === 'string' && item.text.trim()) {
        output.display(item.text.endsWith('\n') ? item.text : `${item.text}\n`);
      }
      publishTurnThinking(turn, msg.method, params);
    }
    return;
  }

  if ((msg.method === 'item/started' || msg.method === 'item/completed')
      && item?.type === 'agentMessage' && item.phase === 'final_answer' && item.delivery !== 'async') {
    turn.finalAnswerStarted = true;
  }
  publishTurnThinking(turn, msg.method, params);

  if (msg.method === 'item/started') {
    if (item?.type === 'agentMessage') {
      if (item.delivery === 'async') turn.asyncItemIds.add(String(item.id));
      else {
        turn.knownAgentItemIds.add(String(item.id));
        const buffered = turn.itemText.get(String(item.id));
        if (buffered) output.display(buffered);
      }
    }
    if (item?.type === 'commandExecution') {
      writeLine(`\n$ ${item.command}`);
    } else if (item?.type === 'fileChange') {
      writeLine('\n[files changed]');
    }
    return;
  }

  if (msg.method === 'item/agentMessage/delta') {
    const delta = String(params.delta ?? '');
    const itemId = String(params.itemId ?? '');
    if (turn.asyncItemIds.has(itemId)) return;
    turn.itemText.set(itemId, (turn.itemText.get(itemId) ?? '') + delta);
    // If started is missing, wait for completed to identify delivery before
    // displaying it. An async question must never leak through a delta first.
    if (turn.knownAgentItemIds.has(itemId)) output.display(delta);
    return;
  }

  if (msg.method === 'item/commandExecution/outputDelta' || msg.method === 'item/fileChange/outputDelta') {
    output.display(String(params.delta ?? ''));
    return;
  }

  if (msg.method === 'item/completed') {
    if (item?.type === 'agentMessage') {
      const id = String(item.id);
      if (!turn.knownAgentItemIds.has(id)) output.display(String(turn.itemText.get(id) ?? item.text ?? ''));
      turn.knownAgentItemIds.add(id);
      if (item.phase === 'final_answer') turn.finalText = String(item.text ?? '');
    }
    return;
  }
}

function startupRequestTimeout(deadlineAtMs: number | undefined, method: string): number {
  if (deadlineAtMs === undefined) return DEFAULT_REQUEST_TIMEOUT_MS;
  const remaining = deadlineAtMs - Date.now();
  if (remaining <= 0) throw new AppServerRequestTimeoutError(method, 0);
  return remaining;
}

function isExplicitMissingThread(error: unknown): boolean {
  if (!(error instanceof AppServerRpcError)) return false;
  return /(thread|rollout|conversation).*(not found|does not exist|missing|unknown)|not found.*(thread|rollout|conversation)/i
    .test(error.message);
}

function isActiveWriterConflict(error: unknown): boolean {
  if (!(error instanceof AppServerRpcError)) return false;
  let dataText = '';
  try { dataText = JSON.stringify(error.data ?? '').toLowerCase(); } catch { /* untrusted data */ }
  const detail = `${error.message} ${dataText}`.toLowerCase();
  return /thread.*already has an active writer|thread-store conflict.*active writer/.test(detail);
}

function isExplicitExpectedTurnInactive(error: unknown): boolean {
  return error instanceof AppServerRpcError
    && /(expected|active).*(turn).*(not active|no longer active|mismatch|does not match)|(turn).*(not active|no longer active).*(expected)/i
      .test(error.message);
}

/**
 * Whether an RPC error definitively proves the operation was NOT accepted — safe
 * to treat as a clean rejection (no fence, no in-doubt final). Mirrors the
 * controller's isDefiniteSteerRejection (nit): JSON-RPC parse/method/params
 * errors (-32600/-32601/-32602) prove non-acceptance, plus the app-server's
 * explicit "not steerable / expected turn" rejection phrases. Anything else
 * (transport, timeout, generic -32000, protocol anomaly) is an UNKNOWN outcome
 * that must fence rather than guess a disposition.
 */
function isDefiniteRpcRejection(error: unknown): boolean {
  if (!(error instanceof AppServerRpcError)) return false;
  if (error.code === -32600 || error.code === -32601 || error.code === -32602) return true;
  let dataText = '';
  try { dataText = JSON.stringify(error.data ?? '').toLowerCase(); } catch { /* untrusted data */ }
  const detail = `${error.message} ${dataText}`.toLowerCase();
  return detail.includes('no active turn to steer')
    || detail.includes('activeturnnotsteerable')
    || detail.includes('active turn not steerable')
    || detail.includes('expectedturnid')
    || detail.includes('expected turn id')
    || detail.includes('cannot steer a review turn')
    || detail.includes('cannot steer a compact turn')
    || detail.includes('input must not be empty')
    || isExplicitExpectedTurnInactive(error);
}

/** A normal fresh launch was judged by the worker before argv was built. This
 * gate is ONLY for the exceptional path where an unjudged resume attempt finds
 * the thread missing and must fall back to a fresh thread/start. A successful
 * thread/resume never reaches here, so it neither probes nor notifies. */
async function gateMissingThreadFallbackReasoningEffort(): Promise<void> {
  const effort = args.reasoningEffort;
  // Preserve the runner's existing pass-through for values outside BotMux's
  // vocabulary; the worker only supplies valid levels.
  if (!effort || !isCodexReasoningEffort(effort)) return;
  const decision = await resolveCodexLaunchReasoningEffort({
    cliId: 'codex-app',
    model: args.model,
    effort,
    loadCatalog: args.allowReasoningCatalog
      ? () => loadCodexServiceTierCatalog({ cliBin: args.codexBin, env: process.env })
      : null,
  });
  if (!decision.dropped) return;
  args.reasoningEffort = undefined;
  emitMarker('launch_reasoning_dropped', {
    model: args.model ?? '',
    effort: decision.dropped.effort,
    supported: [...decision.dropped.supported],
    catalog: decision.dropped.catalog,
  });
}

async function ensureThread(startupDeadlineAtMs?: number): Promise<string> {
  if (client.hasExited && !activeTurn && nativeActiveTurnId === undefined && !generationFenced) {
    // 只恢复尚未投递的新输入；已发送轮次的未知结果仍由 fenceUnknown 保护。
    writeLine('[codex-app] app-server exited while idle; reconnecting the existing thread');
    threadReady = false;
    strictThreadResume = true;
    startupDeadlineAtMs ??= Date.now() + DEFAULT_REQUEST_TIMEOUT_MS;
    await initializeAppServer(startupDeadlineAtMs);
    // No native turn has been submitted to the replacement engine yet. Publish
    // its proof before thread/resume or turn/start can emit activity/tools.
    // The queued input is still work: never publish prompt-ready at this edge.
    emitMarker('state', {
      busy: true, tracksTurn: false, acceptingInput: runnerReady, atMs: Date.now(),
      ...(client.processIdentity ? { processIdentity: client.processIdentity } : {}),
      ...(client.executionIdentity ? { appServerProcess: client.executionIdentity } : {}),
      processIdentityBoundary: 'idle_restart',
    });
  }
  if (threadReady && threadId) return threadId;

  // No resume/fork, browser, inherited instructions, MCP or native tools. Old
  // servers may ignore unknown fields: require positive isolation evidence
  // before publishing readiness or sending any user input, even on reconnect.
  if (args.isolatedSubstitute) {
    const started = await client.request('thread/start', {
      isolatedDynamicTools: true, ephemeral: true, environments: [], dynamicTools: [],
      sandbox: 'read-only', approvalPolicy: 'never',
      ...(args.model?.trim() ? { model: args.model.trim() } : {}),
      ...(args.serviceTier ? { serviceTier: args.serviceTier } : {}),
      baseInstructions: 'You are a read-only AI assistant. Answer only from the supplied conversation.',
      developerInstructions: 'Return the final reply as text in the language of the question. Botmux handles delivery and signature. Do not attempt actions or claim to have checked external data.',
    }, { timeoutMs: startupRequestTimeout(startupDeadlineAtMs, 'thread/start') });
    if (!isolatedAppConfirmed(started)) {
      throw new Error('Codex App did not confirm isolated substitute mode');
    }
    const id: string = started.thread.id;
    threadId = id;
    currentModel = started.model;
    threadReady = true;
    emitMarker('thread', { threadId: id });
    reportThreadRuntime(id, started);
    return id;
  }

  if (threadId) {
    try {
      const method = forkPending ? 'thread/fork' : 'thread/resume';
      const resumed = await client.request(method, {
        ...(forkPending ? { ephemeral: false } : {}),
        threadId,
        cwd: args.cwd,
        approvalPolicy: args.disableCliBypass ? 'on-request' : 'never',
        sandbox: 'danger-full-access',
        // Intentionally NO model / model_reasoning_effort here: on resume the
        // app-server restores the thread's persisted {model, provider, effort}
        // triple, and sending any single override would short-circuit that
        // restoration (drifting model/provider to the current default). Per-turn
        // overrides are applied on the fresh thread/start below only. Mirrors the
        // RPC engine's resume contract (see codex-rpc-engine.resumeThread).
        config: { shell_environment_policy: { inherit: 'all' }, ...guestGuardConfig },
        developerInstructions: appDeveloperInstructions(args),
        excludeTurns: true,
        // Keep Codex App's rich history in sync with turns created by this
        // external runner so the desktop UI can render follow-up messages.
        ...(!forkPending ? { persistExtendedHistory: true } : {}),
        ...(args.serviceTier ? { serviceTier: args.serviceTier } : {}),
        ...(!forkPending && browserBroker ? { dynamicTools: [browserBroker.dynamicTool] } : {}),
      }, { timeoutMs: startupRequestTimeout(startupDeadlineAtMs, method) });
      const resumedThreadId = resumed.thread?.id;
      if (typeof resumedThreadId !== 'string' || !resumedThreadId.trim()) throw new Error('Missing thread identity');
      if (forkPending) {
        if (resumedThreadId === threadId || resumed.thread.forkedFromId !== threadId || resumed.thread.ephemeral !== false) {
          throw new Error('Unverified Codex App fork identity');
        }
        forkPending = false;
      } else if ((strictThreadResume || args.resumePin) && resumedThreadId !== threadId) {
        throw new Error(`Strict resume expected thread ${threadId}, received ${resumedThreadId}`);
      }
      threadId = resumedThreadId;
      threadRolloutPath = resumed.thread.path;
      currentModel = resumed.model;
      // Resume restores the original provider. Only an explicit session pin
      // may replace its settings, before the first turn can be dispatched.
      const pinnedModel = method === 'thread/resume' && args.resumePin ? args.model?.trim() : undefined;
      const effort = args.resumePin === 'model-effort' ? args.reasoningEffort : undefined;
      if (pinnedModel && (pinnedModel !== resumed.model || (effort && effort !== resumed.reasoningEffort))) {
        try {
          await client.request('thread/settings/update', {
            threadId: resumedThreadId, model: pinnedModel, ...(effort ? { effort } : {}),
          }, { timeoutMs: startupRequestTimeout(startupDeadlineAtMs, 'thread/settings/update') });
        } catch (error) {
          // Preserve the active-writer classification: the outer handler maps
          // CodexAppActiveWriterError to exit 75 so the daemon parks and keeps
          // the thread. Wrapping it as a plain Error would degrade to exit 1
          // and a generic crash restart that can lose the thread protection.
          if (isActiveWriterConflict(error)) {
            throw new CodexAppActiveWriterError(resumedThreadId, error);
          }
          // Keep the startup-timeout type: main maps it to exit 2. Wrapping it
          // in a plain Error makes the exit depend on the watchdog/timer order,
          // which under Bun occasionally loses the race and exits 1. A timeout
          // is not a missing thread, so it still never triggers fresh fallback.
          if (error instanceof AppServerRequestTimeoutError) throw error;
          // A settings failure must never be treated as a missing thread.
          throw new Error('Could not apply Codex App session model pin', { cause: error });
        }
        currentModel = pinnedModel;
      }
      // An idle app-server reconnect must preserve newer interactive edits.
      args.resumePin = undefined;
      threadReady = true;
      // A bootstrap-only opening deliberately persists no title. Its daemon-side
      // awaiting-content marker re-arms naming on the next runner generation;
      // ordinary/legacy resume has no groupJoinPrompt and remains untouched.
      if (args.groupJoinPrompt) pendingThreadTitle = { threadId: resumedThreadId, attempts: 0 };
      emitMarker('thread', { threadId: resumedThreadId });
      reportThreadRuntime(resumedThreadId, pinnedModel && effort ? { reasoningEffort: effort } : resumed);
      // The worker live gate rejected the pinned effort. Report only after a
      // successful resume so a failed resume cannot produce a false notice;
      // include the thread's actual preserved level and the gate reason.
      // One-shot (cleared for idle reconnects).
      if (pinnedModel && args.resumePinGateDrop) {
        const drop = args.resumePinGateDrop;
        emitMarker('pin_effort_downgraded', {
          threadId: resumedThreadId,
          wanted: drop.effort,
          // resumed.model predates the successful settings/update above.
          model: pinnedModel,
          ...(typeof resumed.reasoningEffort === 'string' ? { actual: resumed.reasoningEffort } : {}),
          ...(drop.unconfirmed ? { unconfirmed: true } : {}),
        });
        args.resumePinGateDrop = undefined;
      }
      return resumedThreadId;
    } catch (err: any) {
      // A transport error or timeout is an ambiguous acceptance boundary. It
      // must never fork history by silently creating a fresh thread. Only an
      // explicit app-server "missing thread" rejection permits normal fallback;
      // maintenance resumes must preserve the original thread in every case.
      if (isActiveWriterConflict(err)) throw new CodexAppActiveWriterError(threadId, err);
      if (strictThreadResume || !isExplicitMissingThread(err)) throw err;
      writeLine(`[codex-app] resume failed, starting a fresh thread: ${err?.message ?? err}`);
      threadId = undefined;
      threadReady = false;
      // Judge any level still present in argv through the fallback gate. The
      // resume-pin drop verdict (args.resumePinGateDrop) is NOT re-fed here:
      // the worker's authoritative gate already rejected it, and this
      // runner's differently-configured gate must not reverse an `unconfirmed`
      // drop. The descriptor notice is emitted after thread/start commits.
      await gateMissingThreadFallbackReasoningEffort();
    }
  }

  const started = await client.request('thread/start', {
    cwd: args.cwd,
    approvalPolicy: args.disableCliBypass ? 'on-request' : 'never',
    sandbox: 'danger-full-access',
    config: {
      shell_environment_policy: { inherit: 'all' },
      ...guestGuardConfig,
      // Per-turn reasoning effort → codex config key (ThreadStartParams accepts an
      // arbitrary config map). Codex 0.146.1 accepts
      // low/medium/high/xhigh/max/ultra, so pass it through unchanged (no downgrade).
      ...(args.reasoningEffort ? { model_reasoning_effort: args.reasoningEffort } : {}),
    },
    // Per-turn model override → ThreadStartParams top-level model. Only set on a
    // fresh thread/start, so a fold-in (existing thread) keeps its frozen model —
    // matching the API's fresh-spawn-only override semantics.
    ...(args.model && args.model.trim() ? { model: args.model.trim() } : {}),
    ...(args.serviceTier ? { serviceTier: args.serviceTier } : {}),
    serviceName: 'botmux',
    developerInstructions: appDeveloperInstructions(args),
    ephemeral: false,
    experimentalRawEvents: false,
    // Keep Codex App's rich history in sync with turns created by this
    // external runner so the desktop UI can render follow-up messages.
    persistExtendedHistory: true,
    ...(browserBroker ? { dynamicTools: [browserBroker.dynamicTool] } : {}),
  }, { timeoutMs: startupRequestTimeout(startupDeadlineAtMs, 'thread/start') });
  const startedThreadId = String(started.thread.id);
  threadId = startedThreadId;
  threadRolloutPath = started.thread.path;
  currentModel = started.model;
  args.resumePin = undefined;
  threadReady = true;
  pendingThreadTitle = { threadId: startedThreadId, attempts: 0 };
  emitMarker('thread', { threadId: startedThreadId });
  reportThreadRuntime(startedThreadId, started);
  // A worker gate verdict for a resume-pin effort survived the missing-thread
  // fallback. Emit the fresh-thread notice only after thread/start committed,
  // using the FIRST gate's reason (including unconfirmed) — never re-adjudicate
  // through this runner's weaker gate. One-shot.
  if (args.resumePinGateDrop) {
    const drop = args.resumePinGateDrop;
    emitMarker('launch_reasoning_dropped', {
      model: drop.model ?? args.model ?? '',
      effort: drop.effort,
      supported: [...drop.supported],
      catalog: drop.catalog,
      ...(drop.unconfirmed ? { unconfirmed: true } : {}),
    });
    args.resumePinGateDrop = undefined;
  }
  return startedThreadId;
}

function queueThreadTitle(targetThreadId: string, accepted: readonly Dispatch[]): void {
  const pending = pendingThreadTitle;
  if (titleWritesStopped || pending?.threadId !== targetThreadId || pending.writing || pending.attempts >= 2) return;
  const mentions = args.botName ? [{ name: args.botName }] : undefined;
  if (!pending.name) {
    const previous = args.groupJoinTitleDigest && args.groupJoinTitleLength !== undefined
      ? { digest: args.groupJoinTitleDigest, length: args.groupJoinTitleLength } : undefined;
    for (const { input } of accepted) {
      const raw = input.codexAppInput?.text ?? input.content;
      const body = raw.match(/<user_message>\s*([\s\S]*?)\s*<\/user_message>/)?.[1] ?? raw;
      const task = body.trimStart().startsWith('<botmux_headless_session trusted="true">')
        ? body.match(/<botmux_task trusted="true">([\s\S]*?)<\/botmux_task>/)?.[1] ?? ''
        : body;
      const { text } = sessionTitleInput(task, mentions, args.groupJoinPrompt ? [args.groupJoinPrompt] : [], previous, titleBootstrapDigest);
      if (!text || isBootstrapDisplayTitle(text)) continue;
      const prefix = args.titlePrefix ?? '';
      const normalizedPrefix = prefix.trimStart().replace(/\s+/g, ' ');
      const title = `${prefix}${text.startsWith(normalizedPrefix) ? text.slice(normalizedPrefix.length) : text}`;
      const chars = Array.from(title);
      pending.name = chars.length > 48 ? `${chars.slice(0, 47).join('').trimEnd()}…` : title;
      break;
    }
  }
  if (!pending.name) return;
  pending.writing = true;
  pending.attempts += 1;
  void writeNewThreadTitle(client, targetThreadId, pending.name).then(settled => {
    if (settled && pendingThreadTitle === pending) pendingThreadTitle = undefined;
  }).catch(() => {}).finally(() => { pending.writing = false; });
}

async function writeNewThreadTitle(server: AppServerClient, targetThreadId: string, name: string): Promise<boolean> {
  const signal = server.lifetime.signal;
  const isCurrent = () => client === server && threadId === targetThreadId && !generationFenced && !signal.aborted && !titleWritesStopped;
  const deadline = Date.now() + 5_000;
  const rpcOptions = () => ({ timeoutMs: Math.min(deadline - Date.now(), 2_000) });
  let writes = 0;
  while (isCurrent() && Date.now() < deadline) {
    try {
      const { thread: metadata } = await server.request('thread/read', {
        threadId: targetThreadId, includeTurns: false,
      }, rpcOptions());
      if (!isCurrent()) return false;
      if (metadata?.id === targetThreadId) {
        if (metadata.name) return true;
        if (metadata.preview && Date.now() < deadline) {
          if (writes >= 2) return false;
          writes += 1;
          await server.request('thread/name/set', { threadId: targetThreadId, name }, rpcOptions());
        }
      }
    } catch (error) {
      if (error instanceof AppServerRpcError && error.code === -32601) return true;
      if (!(error instanceof AppServerRpcError || error instanceof AppServerRequestTimeoutError)) return false;
    }
    if (isCurrent() && Date.now() < deadline) await delay(100, undefined, { signal });
  }
  return false;
}

/** Emit a signed lifecycle marker (steer_attempt / steer_accepted / completion_race
 *  / unknown_outcome / fatal ...). The worker relays steer_accepted back to the
 *  daemon as a "收到,引导成功" edge and treats fatal as a control-generation kill. */
function emitLifecycle(event: JsonObject): void {
  emitMarker('lifecycle', { atMs: Date.now(), ...event });
}

/**
 * Fence the runner generation on an UNKNOWN turn/start|turn/steer outcome
 * (transport / rpc / protocol — never a definite rejection). This is a
 * control-plane action, not a log line: it emits a signed unknown_outcome + a
 * signed fatal so the worker calls failCodexAppControlGeneration, and it stops
 * every subsequent dequeue / steer / final / idle emission. It NEVER emits a
 * failure final — guessing a final would advance the worker FIFO past a turn
 * whose true disposition is unknown.
 */
interface SteerLifecycleTarget {
  appTurnId: string;
  replyTurnId?: string;
}

function fenceUnknown(
  operation: 'turn/start' | 'turn/steer',
  category: 'transport' | 'rpc' | 'protocol',
  turn: ActiveTurn | null,
  steer: readonly SteerLifecycleTarget[] = [],
): void {
  if (generationFenced) return;
  generationFenced = true;
  cancelUserInputRequests();
  cancelAsyncUserInputRequests();
  if (turn) turn.phase = 'fenced';
  for (const target of steer.length ? steer : [undefined]) {
    emitLifecycle({ kind: 'unknown_outcome', operation, category, ...target });
  }
  emitLifecycle({ kind: 'fatal', operation, category });
  writeLine(`[codex-app] fenced generation on unknown ${operation} outcome (${category})`);
}

/**
 * First-proof-wins canonical binding for an exact-client proof (R4-B2). The
 * FIRST exact `turn/started` or exact `turn/completed` to prove the canonical
 * native id wins; any LATER exact proof carrying a DIFFERENT id is a protocol
 * anomaly (the app-server contradicted itself) → fence. The same id is
 * idempotent. Returns true if the caller may proceed (proof accepted / already
 * bound to same id), false if it fenced (caller must stop).
 */
function proveCanonicalExact(
  turn: ActiveTurn,
  id: string,
  proof: 'exact_started' | 'exact_completed',
): boolean {
  if (turn.canonicalNativeTurnId === undefined) {
    turn.canonicalNativeTurnId = id;
    turn.identityProof = proof;
    return true;
  }
  if (turn.canonicalNativeTurnId === id) return true; // idempotent, same proof id
  // A different exact id after canonical was already proven: contradiction.
  fenceUnknown('turn/start', 'protocol', turn);
  if (!turn.completed) { turn.completed = true; turn.resolveDone(); }
  return false;
}

/**
 * Whether this turn is in "group mode": a steerable root that has actually begun
 * ordered-steer work (grew past its root, has a steer RPC in flight, or already
 * closed steering with an accepted member). In group mode EVERY completion and
 * failure path must be group-aware — a single-turn settle (completeActiveTurnFromNative
 * / single-root reconcile) followed by finalizeAcceptedGroup's N-final expansion
 * would mis-map a foreign/partial turn's content onto the last follower. A bare
 * steerable root that never steered is NOT in group mode (stays single-turn).
 */
function inGroupMode(turn: ActiveTurn): boolean {
  return (turn.dutyGuided || codexAppRootCanReceiveSteer(turn.accepted?.[0]?.input))
    && (turn.steerInFlight !== undefined || (turn.accepted?.length ?? 0) > 1);
}

/**
 * Whether the runner may steer `head` into the active native turn right now.
 * Mirrors codex's canSteer contract (Blocking 1): the group must be open, its
 * canonical native id proven, no steer in flight, and BOTH the root and the
 * follow-up head explicitly authorized by the daemon admission gate. A Goal
 * root additionally requires its own matching steer to have been accepted.
 */
function canSteerInputToNativeTurn(
  head: QueuedInput,
  nativeTurnId: string | undefined,
  privateTurn = false,
  authorized = head.codexAppSteerable === true,
): boolean {
  // A signed card click starts its own task. It can receive follow-ups once
  // active, but must never be folded into an earlier task.
  if (head.replyTurnId?.startsWith('cct_')) return false;
  // Autonomous Goal turns have no private owner. A merged turn shares one answer.
  return !compactUncertain && !compactBlocksNativeTurn() && isDutyTurn(head.replyTurnId) === privateTurn
    && authorized
    && codexAsyncSteerTargetMatches(head.replyTurnId, head.codexAppInput, nativeTurnId)
    && (!head.codexAppInput?.steerTargetTurnId
      || (!cleanInputUnsupported && supportsClientUserMessageId(detectedCodexVersion())));
}

function canSteer(turn: ActiveTurn, head: QueuedInput, mode?: 'operator-batch' | 'upgrade-root'): boolean {
  return !generationFenced
    && !turn.completed
    && turn.phase !== 'fenced'
    && turn.phase !== 'closing'
    && !turn.steeringClosed
    && !turn.interruptRequested
    && !turn.steerInFlight
    && !steerAdmitting
    && turn.canonicalNativeTurnId !== undefined
    && turn.accepted !== undefined
    && turn.accepted.length > 0
    && matchesSteerScope(boundSteerKey(turn.accepted), head.codexAppSubstituteKey)
    && (mode === 'operator-batch' || (codexAppRootCanReceiveSteer(turn.accepted[0].input)
      && canSteerInputToNativeTurn(head, turn.canonicalNativeTurnId, isDutyTurn(turn.accepted[0].replyTurnId),
        mode === 'upgrade-root' || head.codexAppSteerable === true || !!head.codexAppSubstituteKey)))
    && (!head.codexAppInput?.steerTargetTurnId || !!turn.accepted[0].clientUserMessageId);
}

/**
 * Verify a candidate terminal turn contains the full ordered steered-group
 * subsequence: EVERY member that actually sent a clientUserMessageId appears
 * exactly once, and those user-item indexes are strictly increasing in accepted
 * order. Returns the LAST member's item index on success (to rebuild the real
 * answer from it), or a reason string on failure. When no member sent a
 * clientId, or the turn has no full items, returns { lastIndex: -1 } (caller
 * trusts streamed text — matches the single-turn contract).
 */
function verifyGroupSubsequence(
  turn: ActiveTurn,
  nativeTurn: JsonObject,
): { lastIndex: number } | { reason: string } {
  const sentIdMembers = (turn.accepted ?? []).filter(m => m.clientUserMessageId);
  if (nativeTurn?.itemsView !== 'full' || sentIdMembers.length === 0) return { lastIndex: -1 };
  let previousIndex = -1;
  for (const member of sentIdMembers) {
    const indexes = exactClientItemIndexes(nativeTurn, member.clientUserMessageId!);
    if (indexes.length !== 1 || indexes[0] <= previousIndex) {
      return {
        reason: indexes.length === 0
          ? 'steered group member missing from terminal turn items'
          : indexes.length > 1
            ? 'steered group member appears more than once in terminal turn'
            : 'steered group members are out of order in terminal turn',
      };
    }
    previousIndex = indexes[0];
  }
  return { lastIndex: previousIndex };
}

/**
 * Settle a steered group against a terminal turn already proven to be its
 * canonical completion (completedId === canonicalNativeTurnId). Resolves
 * `turn.done` exactly once; runTurn then expands the group into N finals.
 *
 * B5 group-aware identity defense: EVERY member that sent a clientUserMessageId
 * must appear exactly once in strictly-increasing order (verifyGroupSubsequence);
 * the real answer is rebuilt from the LAST member's user item so a prior
 * member's agent text is never mistaken for the final reply. Any violation fails
 * closed via reportIdentityConflict — the settled final then carries an explicit
 * identity error, never foreign model text.
 */
function settleSteeredCompletion(turn: ActiveTurn, nativeTurn: JsonObject): void {
  if (activeTurn !== turn || turn.completed) return;
  const verdict = verifyGroupSubsequence(turn, nativeTurn);
  if ('reason' in verdict) {
    reportIdentityConflict(
      turn,
      typeof nativeTurn?.id === 'string' ? nativeTurn.id : undefined,
      verdict.reason,
    );
    return;
  }
  if (verdict.lastIndex >= 0) {
    // Rebuild the real answer from the LAST accepted member's user item.
    turn.finalText = rebuildReconciledFinal(nativeTurn, verdict.lastIndex);
    turn.itemText.clear();
    turn.knownAgentItemIds.clear();
  } else {
    // Thin canonical completion without full items (verifyGroupSubsequence
    // returns lastIndex -1). The canonical id is already proven by the caller;
    // recover the group's last answer from the durable task_complete record so
    // an unphased terminal message is not lost now that the all-agent-text
    // concatenation fallback is gone. Pass the proven canonical id (not the
    // inner payload id) so an inner/outer id mismatch fails closed.
    applyRecordedTurnFinal(turn, nativeTurn, turn.canonicalNativeTurnId ?? turn.nativeTurnId);
  }
  turn.terminalCompletion = nativeTurn;
  applyNativeFailure(turn, nativeTurn);
  if (typeof nativeTurn?.id === 'string' && nativeActiveTurnId === nativeTurn.id) {
    nativeActiveTurnId = undefined;
  }
  turn.completed = true;
  turn.phase = 'closing';
  emitTurnActivity(turn, 'completed', true);
  turn.resolveDone();
}

/**
 * Group-aware bounded-history reconcile (codex R3 boundary): a group-mode turn
 * received a completion whose native id is NOT its canonical id. A non-canonical
 * completion cannot itself close the group — instead scan bounded history for the
 * ONE terminal turn that contains the full ordered group subsequence. Only a
 * unique complete match settles (rebuilding the real answer from its last
 * member). Zero / multiple / partial (root-only) matches fail closed with an
 * explicit identity error that carries NO foreign model text — never expand a
 * follower final from a turn that does not contain the whole group.
 */
async function reconcileSteeredGroupFromHistory(
  turn: ActiveTurn,
  observedNativeTurnId?: string,
): Promise<void> {
  if (turn.reconciliation || turn.completed) return turn.reconciliation;
  if (!threadId) {
    reportIdentityConflict(turn, observedNativeTurnId, 'steered group reconcile has no thread');
    return;
  }
  const epoch = turn.epoch;
  const deadlineAtMs = Date.now() + RECONCILIATION_TIMEOUT_MS;
  turn.reconciliation = (async () => {
    const matches: Array<{ turn: JsonObject; lastIndex: number }> = [];
    let cursor: string | null | undefined;
    for (let page = 0; page < RECONCILIATION_PAGE_LIMIT; page++) {
      const remaining = deadlineAtMs - Date.now();
      if (remaining <= 0) break;
      const result = await client.request('thread/turns/list', {
        threadId,
        ...(cursor ? { cursor } : {}),
        limit: RECONCILIATION_PAGE_SIZE,
        sortDirection: 'desc',
        itemsView: 'full',
      }, { timeoutMs: remaining });
      for (const candidate of Array.isArray(result?.data) ? result.data : []) {
        if (!isTerminalNativeTurn(candidate)) continue;
        const verdict = verifyGroupSubsequence(turn, candidate);
        // Only a turn containing the FULL ordered group counts. A root-only turn
        // yields a 'reason' (later members missing) and is skipped, never matched.
        if ('lastIndex' in verdict && verdict.lastIndex >= 0) {
          matches.push({ turn: candidate, lastIndex: verdict.lastIndex });
        }
      }
      cursor = typeof result?.nextCursor === 'string' ? result.nextCursor : null;
      if (!cursor) break;
    }
    if (activeTurn !== turn || turn.epoch !== epoch || turn.completed) return;
    if (matches.length === 1) {
      const { turn: matched, lastIndex } = matches[0];
      turn.finalText = rebuildReconciledFinal(matched, lastIndex);
      turn.itemText.clear();
      turn.knownAgentItemIds.clear();
      turn.terminalCompletion = matched;
      applyNativeFailure(turn, matched);
      // R4-B3: the matched turn is now the authoritative native identity for this
      // group — the final marker, native id, and usage drain must all key off
      // matched.id, not the stale pre-history canonical. Compare-and-clear the OLD
      // canonical from the global native-busy slot ONLY if it is still the head
      // there; if a newer autonomous Goal C has since claimed nativeActiveTurnId,
      // leave C untouched (never clear/overwrite a newer lifecycle).
      if (typeof matched?.id === 'string') {
        const priorCanonical = turn.canonicalNativeTurnId;
        if (priorCanonical !== undefined && nativeActiveTurnId === priorCanonical) {
          nativeActiveTurnId = undefined;
        }
        turn.nativeTurnId = matched.id;
        turn.canonicalNativeTurnId = matched.id;
        if (nativeActiveTurnId === matched.id) nativeActiveTurnId = undefined;
      }
      turn.completed = true;
      turn.phase = 'closing';
      emitTurnActivity(turn, 'completed', true);
      turn.resolveDone();
      return;
    }
    reportIdentityConflict(
      turn,
      observedNativeTurnId,
      matches.length === 0
        ? 'steered group: no terminal turn contains the full ordered group'
        : 'steered group: multiple terminal turns match the full group',
    );
  })().catch(err => {
    if (activeTurn === turn && !turn.completed) {
      reportIdentityConflict(turn, observedNativeTurnId, `steered group history lookup failed: ${asError(err).message}`);
    }
  });
  await turn.reconciliation;
}

/** Resume group settlement after an outstanding start/steer RPC has cleared.
 * app-server responses and notifications can share one stdout read, so the
 * notification handler may run before the awaiting RPC continuation. Preserve
 * both canonical and non-canonical completions across that boundary. */
function resumeBufferedGroupCompletion(turn: ActiveTurn): boolean {
  if (activeTurn !== turn
      || turn.completed
      || !inGroupMode(turn)
      || !turn.completionSeen
      || !turn.terminalCompletion
      || turn.steerInFlight
      || turn.startResponsePending) return false;
  const completedId = typeof turn.terminalCompletion.id === 'string'
    ? turn.terminalCompletion.id
    : undefined;
  if (completedId !== undefined && completedId === turn.canonicalNativeTurnId) {
    settleSteeredCompletion(turn, turn.terminalCompletion);
  } else {
    void reconcileSteeredGroupFromHistory(turn, completedId);
  }
  return true;
}


/**
 * Opportunistically admit the queue head as a pre-final `turn/steer` into the
 * active steerable group (Blocking 1). Kicked from enqueueLine, from runTurn
 * once the root's canonical id is proven, and re-kicked after each success to
 * chain successive follow-ups. At most one steer RPC runs at a time
 * (steerAdmitting + steerInFlight). The queue head is shifted ONLY after the
 * steer is accepted; a definite rejection closes steering; an unknown outcome
 * fences the generation (never falls back to a fresh start that would reorder).
 */
let approvedFallback: QueuedInput[] | undefined;
function guidanceLegacyInput(input: QueuedInput): string {
  const text = input.codexAppInput?.text ?? input.content;
  const attachmentBlock = input.codexAppInput?.additionalContext?.botmux_attachments;
  if (attachmentBlock) return [text, attachmentBlock.value].join('\n');
  const paths = input.codexAppInput?.localImages?.map(image => image.path) ?? [];
  return [text, ...paths].join('\n');
}

async function tryAdmitSteer(tailId?: string): Promise<boolean> {
  const turn = activeTurn;
  if (!turn) return false;
  const group = turn.accepted;
  const batch = tailId !== undefined && group?.every(member => member.replyTurnId?.startsWith('om_') || isHistoryInput(member.replyTurnId))
    ? dutySteerBatch(group[0]?.input, queue, tailId, group) : undefined;
  if (tailId !== undefined && !batch) return false;
  const head = batch?.at(-1) ?? queue[0];
  if (!head || (!batch && isHistoryInput(head.replyTurnId)) || (turn.dutyGuided && !batch && !head.replyTurnId?.startsWith('om_'))
    || !canSteer(turn, head, batch ? 'operator-batch' : undefined)) return false;
  if (head.upgradeSteerToken && (batch || !head.replyTurnId?.startsWith('om_')
      || head.upgradeSteerToken !== upgradeSteerToken(turn))) return false;
  steerAdmitting = true;
  const expectedTurnId = turn.canonicalNativeTurnId!;
  const replyTurnId = head.replyTurnId;
  const version = (head.codexAppInput || isDutyTurn(replyTurnId)) ? detectedCodexVersion() : undefined;
  const requestClientId = head.codexAppInput
    && !cleanInputUnsupported
    && supportsClientUserMessageId(version)
    && replyTurnId
    ? replyTurnId
    : head.codexAppInput?.clientUserMessageId;
  const dispatch: Dispatch = {
    input: head,
    ...(replyTurnId ? { replyTurnId } : {}),
    ...(requestClientId ? { clientUserMessageId: requestClientId } : {}),
    receivedAtMs: head.receivedAtMs ?? Date.now(),
  };
  turn.steerInFlight = { dispatch, expectedTurnId };
  const built = buildCodexAppTurnStartParams({
    threadId: threadId!,
    cwd: args.cwd,
    replyTurnId,
    legacyContent: head.content,
    codexAppInput: head.codexAppInput,
    codexVersion: version,
    structuredDisabled: cleanInputUnsupported,
  });
  const previouslyGuided = turn.dutyGuided;
  if (batch) {
    // Keep each user's text and images in order; one native RPC accepts the whole prefix.
    built.params.input = batch.flatMap(item => buildCodexAppTurnStartParams({
      threadId: threadId!, cwd: args.cwd, legacyContent: guidanceLegacyInput(item),
      codexAppInput: item.codexAppInput, codexVersion: version, structuredDisabled: cleanInputUnsupported,
    }).params.input);
    built.params.input.push({ type: 'text', text_elements: [], text: dutyDeliveryInstruction(group![0].replyTurnId, batch) });
    if (built.structured) built.params.additionalContext = dutyInputContext(batch);
    turn.dutyGuided = true;
  }
  if (built.structured && requestClientId) built.params.clientUserMessageId = requestClientId;
  // Every batch member gets an exact lifecycle identity. The last member keeps
  // the legacy chat acknowledgement; earlier members use deliveryOnly below.
  const steerTargets: SteerLifecycleTarget[] = (batch ?? [head]).flatMap(input =>
    input.replyTurnId ? [{ appTurnId: expectedTurnId, replyTurnId: input.replyTurnId }] : []);
  const lifecycleTargets: readonly SteerLifecycleTarget[] = steerTargets.length
    ? steerTargets : [{ appTurnId: expectedTurnId }];
  const outcomeTargets: readonly SteerLifecycleTarget[] = !batch && head.upgradeSteerToken
    ? [{ appTurnId: expectedTurnId }] : lifecycleTargets;
  for (const target of lifecycleTargets) emitLifecycle({ kind: 'steer_attempt', ...target });
  let result: any;
  try {
    const { input, clientUserMessageId, additionalContext } = built.params;
    result = await client.request('turn/steer', {
      threadId: threadId!,
      input,
      expectedTurnId,
      ...(clientUserMessageId ? { clientUserMessageId } : {}),
      ...(additionalContext ? { additionalContext } : {}),
    });
  } catch (err) {
    turn.steerInFlight = undefined;
    steerAdmitting = false;
    if (isDefiniteRpcRejection(err)) {
      turn.dutyGuided = previouslyGuided;
      if (tailId && batch) approvedFallback = batch;
      // Definite rejection (nit: full controller rejection vocabulary, incl.
      // -32600/-32601/-32602 and the explicit "not steerable / expected turn"
      // phrases): the head did NOT land. Do not shift/append. Close steering;
      // once this native turn completes the head starts its own turn.
      turn.steeringClosed = true;
      for (const target of outcomeTargets) {
        emitLifecycle({ kind: 'steer_rejected_fallback', ...target, category: 'definite_rejection' });
      }
      // A completion buffered while this steer was in flight must settle now.
      // terminalCompletion may be non-canonical (PR broadened it), so route by
      // identity exactly like resumeBufferedGroupCompletion — but WITHOUT its
      // inGroupMode guard: this rejected steer never appended, so accepted.length
      // is still 1 and inGroupMode is false here. Blindly calling
      // settleSteeredCompletion would trust a foreign turn's items (wrong
      // attribution); the helper would instead no-op and strand the completion
      // (hang). Canonical → settle directly; non-canonical → bounded reconcile.
      // When the start response is still pending, item notifications (including
      // commentary) are buffered and only replayed in the response continuation;
      // settling the CANONICAL completion here would bypass that replay and miss
      // the lastNonFinalMessage guard, so defer it to the continuation. The
      // non-canonical / missing-id branch must still run bounded-history reconcile
      // immediately (the continuation's resume path no-ops once the rejected
      // steer leaves accepted.length === 1), otherwise the turn hangs with the
      // completion stranded in terminalCompletion.
      if (turn.completionSeen && turn.terminalCompletion) {
        const bufferedId = typeof turn.terminalCompletion.id === 'string'
          ? turn.terminalCompletion.id
          : undefined;
        if (bufferedId !== undefined && bufferedId === turn.canonicalNativeTurnId) {
          if (!turn.startResponsePending) settleSteeredCompletion(turn, turn.terminalCompletion);
        } else {
          void reconcileSteeredGroupFromHistory(turn, bufferedId);
        }
      }
      return !!tailId && !!batch;
    }
    // Unknown outcome (transport/timeout/generic rpc/protocol): fence — never
    // guess a final for a turn whose acceptance is in doubt.
    const category = err instanceof AppServerRpcError ? 'rpc' : 'transport';
    fenceUnknown('turn/steer', category, turn, outcomeTargets);
    if (!turn.completed) { turn.completed = true; turn.resolveDone(); }
    return false;
  }
  // Only `result.turnId === expectedTurnId` proves acceptance into this group.
  if (result?.turnId !== expectedTurnId) {
    turn.steerInFlight = undefined;
    steerAdmitting = false;
    fenceUnknown('turn/steer', 'protocol', turn, outcomeTargets);
    if (!turn.completed) { turn.completed = true; turn.resolveDone(); }
    return false;
  }
  // The accepted steer must correspond to the exact queue head we sent (nit): a
  // divergence means an out-of-band mutation reordered the FIFO under us, so the
  // append below would attribute this acceptance to the wrong input. Fence
  // rather than silently append a mismatched member.
  if (batch ? batch.some((item, index) => queue[index] !== item) : queue[0] !== head) {
    turn.steerInFlight = undefined;
    steerAdmitting = false;
    fenceUnknown('turn/steer', 'protocol', turn, outcomeTargets);
    if (!turn.completed) { turn.completed = true; turn.resolveDone(); }
    return false;
  }
  if (batch) {
    queue.splice(0, batch.length);
    for (const input of batch.slice(0, -1)) {
      turn.accepted!.push({ input, replyTurnId: input.replyTurnId, receivedAtMs: input.receivedAtMs ?? Date.now() });
    }
  } else queue.shift();
  turn.accepted!.push(dispatch);
  queueThreadTitle(built.params.threadId, turn.accepted!);
  publishInterruptTarget();
  turn.steerInFlight = undefined;
  steerAdmitting = false;
  for (const target of lifecycleTargets) {
    emitLifecycle({
      kind: 'steer_accepted',
      ...target,
      ...(batch && target.replyTurnId !== replyTurnId ? { deliveryOnly: true as const } : {}),
    });
  }
  // A completion may have arrived while this steer was in flight (barrier): settle
  // now that the group is final. Otherwise chain the next queued follow-up.
  if (!resumeBufferedGroupCompletion(turn)) void tryAdmitSteer();
  return true;
}

/**
 * Emit the final transaction(s) for a completed native turn, expanding the
 * ordered `accepted` group into N signed finals (Blocking 1, decision A/B/C).
 *
 * - N === 1 (every existing path: single start, Goal-steer root, legacy): emits
 *   exactly one final, byte-identical to the pre-driver single-final contract.
 * - N > 1 (a plain-Lark root that absorbed pre-final `turn/steer` follow-ups):
 *   the FIRST N−1 members get an empty `steer_superseded` final (no content, no
 *   usage, not delivered — only advances the worker FIFO); the LAST member owns
 *   the real model answer + usage. The real final's startedAtMs is the last
 *   accepted dispatch's receivedAtMs so an early botmux-send marker from before
 *   the follow-up arrived cannot suppress the true answer.
 *
 * A fenced turn (unknown outcome) emits ZERO finals — the signed fatal lifecycle
 * already tore the generation down; guessing a final would advance the FIFO.
 */
function finalizeAcceptedGroup(turn: ActiveTurn): void {
  if (turn.phase === 'fenced') return;
  // All ordinary/group/reconcile settlements converge here before their first
  // final. Drain deferred public text while the old reply reservation still
  // exists; a late item/completed in the preceding notification batch has
  // already settled its stream, so it cannot be emitted twice.
  flushTurnThinking(turn);
  const group = turn.accepted && turn.accepted.length > 0
    ? turn.accepted
    : [{ input: { content: '' }, receivedAtMs: turn.startedAtMs } as Dispatch];
  for (const [id, text] of turn.itemText) {
    if (!turn.knownAgentItemIds.has(id) && !turn.asyncItemIds.has(id)) output.display(text);
  }
  const cancelled = turn.failureCode === 'cancelled';
  const finalText = cancelled ? '' : (turn.userInputFailure || turn.finalText).trim();
  const completedAtMs = Date.now();
  const lastIndex = group.length - 1;
  for (let index = 0; index < group.length; index++) {
    const dispatch = group[index];
    const isReal = turn.dutyGuided ? index === 0 : index === lastIndex;
    const replyTurnId = dispatch.replyTurnId;
    emitFinalMarker({
      ...(replyTurnId ? { turnId: replyTurnId } : {}),
      ...(turn.nativeTurnId ? { nativeTurnId: turn.nativeTurnId } : {}),
      content: isReal ? finalText : turn.dutyGuided && isHistoryInput(replyTurnId) ? guidanceReceipt(replyTurnId!) : '',
      ...(turn.failureCode && (turn.dutyGuided || isReal || cancelled) ? {
        errorCode: !isReal && turn.failureCode === CODEX_RATE_LIMIT_ERROR_CODE ? 'codex_app_turn_failed' : turn.failureCode,
      } : {}),
      // The real answer's clock starts at the LAST accepted dispatch so a
      // botmux-send marker emitted before the follow-up landed cannot race
      // ahead and suppress it. A single-member group keeps the turn's own
      // startedAtMs (byte-identical to the pre-driver contract).
      startedAtMs: isReal
        ? (group.length > 1 ? dispatch.receivedAtMs : turn.startedAtMs)
        : turn.startedAtMs,
      completedAtMs,
    }, isReal ? {} : turn.dutyGuided ? { drainUsage: false } : { disposition: 'steer_superseded' });
  }
}

/** History is evidence only. Never resend a prompt or infer a result from a neighbouring turn. */
async function recoverNativeAnswer(tid: string, turn: ActiveTurn, stalled: boolean): Promise<void> {
  const owner = client;
  const progress = turn.lastActivityMarkerAtMs;
  const eligible = () => activeTurn === turn && owner === client && !generationFenced
    && !turn.failureCode && !turn.userInputFailure && (stalled || !turn.finalText.trim()) && turn.nativeTurnId
    && turn.accepted?.length === 1 && turn.requestKind === 'start' && !turn.identityConflictReported
    && !turn.interruptRequested && !turn.dutyGuided && !turn.steerInFlight && !turn.reconciliation
    && turn.completed !== stalled && (!stalled || (turn.clientUserMessageId && !userInputRequests.size
      && !asyncUserInputRequests.size && nativeActiveTurnId === turn.nativeTurnId && progress === turn.lastActivityMarkerAtMs));
  if (!eligible()) return;
  const result = await readNativeAnswer(tid, turn).catch(() => undefined);
  if (!result || !eligible() || (turn.finalText.trim() && turn.finalText !== result.text)) return;
  turn.finalText = result.text;
  if (stalled) completeActiveTurnFromNative(turn, result.row);
}

async function readNativeAnswer(tid: string, turn: ActiveTurn) {
  const page = await client.request('thread/turns/list', {
    threadId: tid, limit: 4, sortDirection: 'desc', itemsView: 'full',
  }, { timeoutMs: 3000 });
  const matches = Array.isArray(page?.data) ? page.data.filter((row: JsonObject) => row?.id === turn.nativeTurnId) : [];
  const row = matches.length === 1 ? matches[0] : undefined;
  if (row?.status === 'completed' && !row.error && row.itemsView === 'full' && Array.isArray(row.items)) {
    const users = row.items.filter((item: JsonObject) => item?.type === 'userMessage');
    const last = row.items.at(-1);
    if (users.length === 1 && (!turn.clientUserMessageId || users[0].clientId === turn.clientUserMessageId)
      && isConfirmedAnswer(last, row.id)) {
      return { row, text: last.text };
    }
  }
}

async function waitForNativeTurn(tid: string, turn: ActiveTurn): Promise<void> {
  const delay = process.env.NODE_ENV === 'test' && Number(process.env.BOTMUX_TEST_STALL_MS) > 0
    ? Number(process.env.BOTMUX_TEST_STALL_MS) : CODEX_APP_NO_PROGRESS_TIMEOUT_MS;
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  const schedule = (ms: number) => {
    timer = setTimeout(async () => {
      const remaining = delay - (Date.now() - turn.lastActivityMarkerAtMs);
      if (remaining <= 0) await recoverNativeAnswer(tid, turn, true);
      if (!stopped && !turn.completed) schedule(remaining > 0 ? remaining : delay);
    }, ms);
    timer.unref();
  };
  schedule(delay);
  try { await turn.done; } finally { stopped = true; clearTimeout(timer); }
  await recoverNativeAnswer(tid, turn, false);
}

async function runTurn(message: QueuedInput): Promise<void> {
  const tid = await ensureThread();
  // Native work can change while ensureThread awaits. A late answer must never
  // turn into a steer of a different Goal/native turn at this boundary.
  if (nativeActiveTurnId !== undefined && !canSteerInputToNativeTurn(message, nativeActiveTurnId)) {
    queue.unshift(message);
    return;
  }
  // The botmux/Lark reply identity is the top-level replyTurnId (which already
  // fell back to the sidecar clientUserMessageId at decode time). This is the id
  // exposed on the final marker for reply routing; the app-server's native turn
  // id is tracked separately as nativeTurnId.
  const replyTurnId = message.replyTurnId;
  const version = (message.codexAppInput || isDutyTurn(replyTurnId)) ? detectedCodexVersion() : undefined;
  // When structured input is supported, thread the reply id through as the
  // request's clientUserMessageId so app-server echoes it as item.clientId
  // (used for exact native-turn attribution). Mirrors master's prepareControllerInput.
  const requestClientId = message.codexAppInput
    && !cleanInputUnsupported
    && supportsClientUserMessageId(version)
    && replyTurnId
    ? replyTurnId
    : message.codexAppInput?.clientUserMessageId;
  let expectedSteerTurnId = nativeActiveTurnId;
  const turn = makeTurn(requestClientId, expectedSteerTurnId ? 'steer' : 'start');
  // The root dispatch is accepted[0]. Follow-up Lark inputs that win a pre-final
  // turn/steer are appended by the steer-admission path; at native completion
  // finalizeAcceptedGroup expands the group into N signed finals.
  turn.accepted = [{
    input: message,
    ...(replyTurnId ? { replyTurnId } : {}),
    ...(requestClientId ? { clientUserMessageId: requestClientId } : {}),
    receivedAtMs: message.receivedAtMs ?? turn.startedAtMs,
  }];
  // The preceding turn may have finished while the operator was guiding it. Fold
  // the waiting prefix into the new root before turn/start, even on a fast model.
  const waiting = expectedSteerTurnId === undefined && approvedFallback?.[0] === message
    && approvedFallback.slice(1).every((item, i) => item === queue[i]) ? approvedFallback.slice(1) : undefined;
  approvedFallback = undefined;
  if (waiting?.length) {
    const inputs = [message, ...waiting];
    const text = [...inputs.map(input => input.codexAppInput?.text ?? input.content),
      dutyDeliveryInstruction(replyTurnId, inputs)].join('\n\n');
    const localImages = inputs.flatMap(input => input.codexAppInput?.localImages ?? []);
    const legacyText = [...inputs.map(guidanceLegacyInput), dutyDeliveryInstruction(replyTurnId, inputs)].join('\n\n');
    message = { ...message, content: legacyText, codexAppInput: { ...message.codexAppInput, text, localImages,
      additionalContext: { ...message.codexAppInput?.additionalContext, ...dutyInputContext(waiting) } } };
    turn.dutyGuided = true;
    for (const input of queue.splice(0, waiting.length)) {
      turn.accepted.push({ input, replyTurnId: input.replyTurnId, receivedAtMs: input.receivedAtMs ?? turn.startedAtMs });
    }
  }
  if (expectedSteerTurnId) {
    turn.nativeTurnId = expectedSteerTurnId;
    turn.serverStarted = true;
  } else {
    // B1: a plain start request is outstanding. startResponsePending is SEPARATE
    // from steerInFlight — an exact `turn/started` can prove the canonical id and
    // open pre-final steering while this start response is still pending, and a
    // late start response must still bind/verify the same canonical id.
    turn.startResponsePending = true;
  }
  activeTurn = turn;
  // The worker processes signed records in order, including the previous
  // final. Tools can run as soon as turn/start is sent, so wait for the
  // worker to publish this dispatch's identity before crossing that boundary.
  await emitTurnActivity(turn, 'submitted');
  let built = buildCodexAppTurnStartParams({
    threadId: tid,
    cwd: args.cwd,
    replyTurnId,
    legacyContent: message.content,
    codexAppInput: message.codexAppInput,
    codexVersion: version,
    structuredDisabled: cleanInputUnsupported,
  });
  // Override the built clientUserMessageId with the reply id when the sidecar
  // omitted one (e.g. a top-level replyTurnId with no clientUserMessageId).
  if (built.structured && requestClientId) {
    built.params.clientUserMessageId = requestClientId;
  }
  if (message.codexAppInput && !built.structured && !cleanInputUnsupported && !cleanVersionWarningShown) {
    cleanVersionWarningShown = true;
    const found = version ? `${version.major}.${version.minor}.${version.patch}` : 'unknown';
    writeLine(`[codex-app] clean input requires codex >= 0.135.0 (found ${found}); using legacy prompt`);
  }
  for (const path of built.skippedImages) {
    writeLine(`[codex-app] skipped unreadable local image: ${path}`);
  }
  writeLine();
  writeLine('[user]');
  writeLine(built.structured && message.codexAppInput ? message.codexAppInput.text : message.content);
  writeLine();

  const requestBuiltTurn = (candidate: typeof built): Promise<any> => {
    if (args.isolatedSubstitute && !expectedSteerTurnId) {
      // Allowlist input fields on both first try and clean-input fallback.
      // The ordinary builder includes a dangerFullAccess override.
      const { threadId, input, clientUserMessageId, additionalContext } = candidate.params;
      return client.request('turn/start', {
        threadId, input, clientUserMessageId, additionalContext,
        ...(args.reasoningEffort ? { effort: args.reasoningEffort } : {}),
      });
    }
    // turn/start's approvalPolicy overrides the thread's for this and later turns.
    if (!expectedSteerTurnId) return client.request('turn/start', args.disableCliBypass
      ? { ...candidate.params, approvalPolicy: 'on-request' } : candidate.params);
    const { threadId, input, clientUserMessageId, additionalContext } = candidate.params;
    return client.request('turn/steer', {
      threadId,
      input,
      expectedTurnId: expectedSteerTurnId,
      ...(clientUserMessageId ? { clientUserMessageId } : {}),
      ...(additionalContext ? { additionalContext } : {}),
    });
  };

  let result: any;
  let capabilityRetried = false;
  let inactiveSteerFallback = false;
  for (;;) {
    try {
      result = await requestBuiltTurn(built);
      break;
    } catch (err) {
      if (expectedSteerTurnId
          && !inactiveSteerFallback
          && nativeActiveTurnId === undefined
          && isExplicitExpectedTurnInactive(err)) {
        // turn/steer was explicitly rejected before acceptance and the signed
        // native completion already proved the captured Goal turn is gone.
        // Starting the same client-id input is safe; timeout/transport/generic
        // errors never enter this branch.
        inactiveSteerFallback = true;
        expectedSteerTurnId = undefined;
        turn.requestKind = 'start';
        turn.nativeTurnId = undefined;
        turn.serverStarted = false;
        turn.pendingCompletions.length = 0;
        turn.pendingNotifications.length = 0;
        turn.finalText = '';
        turn.lastNonFinalMessage = undefined;
        turn.itemText.clear();
        turn.knownAgentItemIds.clear();
        writeLine('[codex-app] captured native turn completed before steer acceptance; starting the same client-id input as a new turn');
        continue;
      }
      if (capabilityRetried
          || !built.structured
          || (!expectedSteerTurnId && turn.serverStarted)
          || !isCleanInputCapabilityError(err)) {
        // Nit: the fenced RPC's operation reflects what we actually sent — a Goal
        // root steers (expectedSteerTurnId set), a plain root starts — so the
        // signed unknown_outcome/fatal diagnostic is accurate.
        const fenceOperation: 'turn/start' | 'turn/steer' = expectedSteerTurnId ? 'turn/steer' : 'turn/start';
        // R3-B1 fail-closed on positive evidence: once ANY evidence exists that
        // this native turn may have started or grown — an exact `turn/started`
        // proof, a server-started edge, or an already-accepted follow-up (group
        // grew past its root) — a start-RPC failure of ANY kind (even an explicit
        // RPC error) must FENCE, never synthesize a failure final. Synthesizing a
        // single root failure would (a) misreport an actually-started turn and
        // (b) if a follow-up was already steer-accepted and shifted, settle only
        // the root and strand the follow-up in the worker FIFO (poison). The
        // durable recovery contract has no authoritative response record proving
        // this generation can safely continue, so we tear it down.
        const positiveEvidence = turn.serverStarted
          || turn.identityProof !== undefined
          || turn.canonicalNativeTurnId !== undefined
          || (turn.accepted?.length ?? 0) > 1;
        if (positiveEvidence) {
          fenceUnknown(fenceOperation, err instanceof AppServerRpcError ? 'rpc' : 'transport', turn);
          if (!turn.completed) { turn.completed = true; turn.resolveDone(); }
          return;
        }
        // No positive evidence yet. A non-RPC failure (timeout / transport drop)
        // leaves acceptance genuinely UNKNOWN → fence. An explicit server error
        // response (any AppServerRpcError, e.g. -32000 "model overloaded")
        // definitively proves the turn did NOT run → stays on the
        // throw→failure-final path (a clean, safely-attributed failure).
        if (!(err instanceof AppServerRpcError)) {
          fenceUnknown(fenceOperation, 'transport', turn);
          if (!turn.completed) { turn.completed = true; turn.resolveDone(); }
          return;
        }
        throw err;
      }
      // The app-server explicitly rejected the experimental field before a turn
      // started. Disable structured input for this runner lifetime and retry the
      // preserved legacy prompt exactly once.
      capabilityRetried = true;
      cleanInputUnsupported = true;
      writeLine('[codex-app] clean input unsupported by app-server; retrying this turn with the legacy prompt');
      built = buildCodexAppTurnStartParams({
        threadId: tid,
        cwd: args.cwd,
        legacyContent: message.content,
        codexAppInput: message.codexAppInput,
        codexVersion: version,
        structuredDisabled: true,
      });
    }
  }
  const responseNativeId = result.turn?.id ?? result.turnId ?? turn.nativeTurnId;
  // B1/R4-B2 late start response: if an exact proof (turn/started OR completed)
  // already bound a canonical id, the start response MUST match it — a divergent
  // id is a protocol anomaly whose true turn is unknown → fence, never bind a
  // second id. Otherwise the start response is what proves canonical.
  if ((turn.identityProof === 'exact_started' || turn.identityProof === 'exact_completed')
      && turn.canonicalNativeTurnId
      && responseNativeId
      && responseNativeId !== turn.canonicalNativeTurnId) {
    turn.startResponsePending = false;
    fenceUnknown('turn/start', 'protocol', turn);
    if (!turn.completed) { turn.completed = true; turn.resolveDone(); }
    return;
  }
  turn.nativeTurnId = responseNativeId;
  turn.requestAccepted = true;
  turn.startResponsePending = false;
  if (responseNativeId) queueThreadTitle(tid, turn.accepted);
  // The root request is accepted → its native id is now canonical for the group,
  // so pre-final follow-up steers may bind against it (canSteer). A plain start
  // is proven by its start-response; a Goal-continuation root is proven by the
  // accepted matching steer (identityProof left as the Goal snapshot). An exact
  // `turn/started` may already have upgraded identityProof to 'exact_started'.
  if (!turn.completed && turn.nativeTurnId) {
    turn.canonicalNativeTurnId = turn.nativeTurnId;
    if (!turn.identityProof) {
      turn.identityProof = turn.requestKind === 'steer' ? 'goal_snapshot' : 'start_response';
    }
    if (turn.phase === undefined || turn.phase === 'starting') turn.phase = 'open';
  }
  // A response may arrive after its turn completed or after a Goal
  // continuation B already started. Never resurrect the completed lifecycle,
  // and never let late response A overwrite the newer global lifecycle. If A
  // is still pending and no newer turn exists, temporarily restoring A is safe
  // because the buffered A completion below clears it immediately.
  if (!turn.completed
      && turn.nativeTurnId
      && (nativeActiveTurnId === undefined || nativeActiveTurnId === turn.nativeTurnId)) {
    nativeActiveTurnId = turn.nativeTurnId;
  }
  // B4: replay buffered notifications/completions BEFORE any steer kick. A
  // completion buffered during the RPC (completion-before-response) must set
  // completionSeen / close steering here so the kick below sees a closed group
  // and refuses — otherwise we would steer into an already-completed turn.
  // B1+B4 / R3-B2: if a completion was buffered as a barrier while this start
  // response was pending — either a grown steered group (completion_race), or a
  // single steerable root whose exact-completion was upgraded to canonical proof
  // before the response — settle it now that the response resolved and matched
  // the canonical id. settleSteeredCompletion verifies the ordered group
  // subsequence (1-member is a valid group) and fails closed on any mismatch, so
  // a foreign/partial buffered completion can never expand a wrong final.
  // R4-B2 defense-in-depth: the buffered terminal's id MUST equal the proven
  // canonical id before we settle from it — a first-proof-wins violation upstream
  // would otherwise let terminal A's content ship under a different native id.
  // A MISSING id must NOT settle directly: it routes through bounded-history
  // reconcile (the same rule resumeBufferedGroupCompletion applies), so a
  // malformed payload can never bypass attribution by omitting its id.
  const bufferedTerminalMatchesCanonical = turn.terminalCompletion !== undefined
    && typeof turn.terminalCompletion.id === 'string'
    && turn.terminalCompletion.id === turn.canonicalNativeTurnId;
  const settleBufferedCanonical = !turn.completed
    && turn.completionSeen
    && turn.terminalCompletion
    && !turn.steerInFlight
    && bufferedTerminalMatchesCanonical
    && codexAppRootCanReceiveSteer(turn.accepted?.[0]?.input)
    && ((turn.accepted?.length ?? 0) > 1
      || turn.identityProof === 'exact_started'
      || turn.identityProof === 'exact_completed');
  // Replay buffered item/progress notifications BEFORE settling the buffered
  // completion. A commentary item (and its lastNonFinalMessage guard) or a
  // streamed final_answer may have arrived while the start/steer response was
  // pending and been held in pendingNotifications; settling first would read
  // the recorded terminal without that state and could wrongly ship a
  // commentary-only ending. pendingNotifications never contains turn/completed
  // (that branch buffers into terminalCompletion/pendingCompletions), so replay
  // cannot settle twice.
  const pendingNotifications = turn.pendingNotifications.splice(0);
  for (const notification of pendingNotifications) {
    const notificationTurnId = notification.params?.turnId ?? notification.params?.turn?.id;
    if (notificationTurnId === turn.nativeTurnId) handleNotification(notification, true);
  }
  // A group may have received a non-canonical completion in the same stdout
  // read as its start/steer response. With both RPC barriers clear, reconcile
  // it before the single-root compatibility path below.
  resumeBufferedGroupCompletion(turn);
  if (settleBufferedCanonical) {
    settleSteeredCompletion(turn, turn.terminalCompletion!);
  }
  const pendingCompletions = turn.pendingCompletions.splice(0);
  if (pendingCompletions.length > 0 && !turn.completed) {
    const attributionClientId = turn.clientUserMessageId;
    const exactMatches = attributionClientId
      ? pendingCompletions.flatMap(completion => {
          const indexes = exactClientItemIndexes(completion, attributionClientId);
          return indexes.length === 1 ? [{ completion, itemIndex: indexes[0] }] : [];
        })
      : [];
    const nativeMatches = pendingCompletions.filter(
      completion => completion?.id === turn.nativeTurnId,
    );
    if (exactMatches.length === 1) {
      completeActiveTurnFromNative(turn, exactMatches[0].completion, exactMatches[0].itemIndex);
    } else if (exactMatches.length > 1 || nativeMatches.length > 1) {
      reportIdentityConflict(turn, turn.nativeTurnId, 'multiple pre-response completions matched one request');
    } else if (turn.requestKind === 'steer' && nativeMatches.length === 1) {
      void reconcileCompletedTurn(turn, turn.nativeTurnId);
    } else if (turn.requestKind === 'start' && nativeMatches.length === 1) {
      completeActiveTurnFromNative(turn, nativeMatches[0]);
    } else if (pendingCompletions.length > 0) {
      // A mismatched completion can share one stdout read with turn/start's
      // response. It was buffered while requestAccepted was false; replay the
      // regular reconciliation path instead of silently dropping it.
      //
      // keepPendingWhileActive: this single foreign-id completion is not proof
      // the accepted turn terminated — it may be a late arrival from a previous
      // / autonomous turn while the accepted turn is still running (its terminal
      // record cannot be in history yet). Keep the turn pending until its own
      // completion settles it; fail closed only if the native turn is no longer
      // active with no exact match in bounded history.
      const observedId = pendingCompletions.slice().reverse().find(
        (completion: JsonObject) => typeof completion?.id === 'string',
      )?.id;
      void reconcileCompletedTurn(turn, observedId, { keepPendingWhileActive: true });
    }
  }
  // B4: only NOW, after buffered completions were replayed, admit a follow-up.
  // A follow-up that arrived during the RPC (before canonical was proven) steers
  // here; if the group already closed (completion-before-response), canSteer
  // refuses and it stays serial. Never kick before the replay above.
  // Reconciliation owns settlement once started. Do not admit a follow-up into
  // a turn whose non-canonical terminal identity is still being resolved.
  publishInterruptTarget();
  if (!turn.completed && !turn.reconciliation) void tryAdmitSteer();
  await waitForNativeTurn(tid, turn);

  // Expand the ordered accepted group into N signed finals (N===1 for every
  // pre-driver path — single start, Goal-steer root, legacy — byte-identical to
  // the old single-final contract). clientUserMessageId is the daemon-frozen
  // botmux/Lark turn identity; the app-server generates a different native id
  // for the same logical turn, exposing which as `turnId` would break daemon
  // wait maps / VC suppression / reply routing. When no structured sidecar
  // exists, turnId is omitted so the worker resolves it from its own FIFO head.
  finalizeAcceptedGroup(turn);
  writeLine();
  activeTurn = null;
}

async function drainQueue(): Promise<void> {
  if (processing || compactBlocksNativeTurn()) return;
  processing = true;
  try {
    while (queue.length > 0) {
      // A fenced generation must not consume any more input: an unknown
      // turn/start|turn/steer outcome left a head whose disposition is unknown,
      // and starting the next queued input would submit against a poisoned FIFO.
      // The signed fatal already tore the generation down; stop draining.
      if (generationFenced) break;
      // A stale target or a definite rejection must settle behind its owner.
      // Ambiguous outcomes are fenced above and must never synthesize a final.
      if (queue[0].upgradeSteerToken) {
        const rejected = queue.shift()!;
        const now = Date.now();
        emitFinalMarker({
          turnId: rejected.replyTurnId,
          content: t('codex.upgrade_steer_rejected', undefined, args.locale === 'zh' ? 'zh' : 'en'),
          errorCode: 'codex_app_turn_failed', startedAtMs: rejected.receivedAtMs ?? now, completedAtMs: now,
        });
        if (!queue.length) settleRunnerState();
        continue;
      }
      // Goal gate (B3): while an autonomous Goal continuation is native-busy,
      // only a daemon-authorized steerable head may enter it (as a Goal-steer
      // root). A missing/false-flag head must stay serial — leave it in the
      // queue and wait for the Goal to complete, at which point turn/completed's
      // no-active-turn branch re-kicks drainQueue so the head starts its own
      // turn. Without this a special-sink / non-interactive input would be
      // silently merged into the Goal turn and its output mis-delivered.
      if (nativeActiveTurnId !== undefined && !canSteerInputToNativeTurn(queue[0], nativeActiveTurnId)) {
        break;
      }
      const next = queue.shift()!;
      try {
        await runTurn(next);
      } catch (err: any) {
        // A fenced generation already emitted the signed unknown_outcome+fatal;
        // never synthesize a failure final on top (it would advance the worker
        // FIFO past a turn whose true disposition is unknown).
        if (generationFenced) { activeTurn = null; break; }
        const message = `Codex App runner error: ${err?.message ?? err}`;
        const completedAtMs = Date.now();
        const replyTurnId = next.replyTurnId;
        const nativeTurnId = activeTurn?.nativeTurnId;
        writeLine(message);
        emitFinalMarker({
          ...(replyTurnId ? { turnId: replyTurnId } : {}),
          ...(nativeTurnId ? { nativeTurnId } : {}),
          content: message,
          errorCode: codexAppTurnFailureCode({ status: 'failed', error: err }),
          startedAtMs: activeTurn?.startedAtMs ?? completedAtMs,
          completedAtMs,
        });
        activeTurn = null;
      }
      // Do not publish a transient idle boundary between inputs already queued
      // in the serial runner. Once the queue is truly empty, append signed
      // busy:false only AFTER completed + every final fragment. The worker can
      // therefore become ready even if the terminal prompt is lost, while its
      // IPC order remains final_output before prompt_ready.
      //
      // A queue that is non-empty only because its head is a false-flag input
      // parked behind an active Goal (the B3 gate above) is NOT drainable now:
      // treat it like an empty queue so the runner still advertises native-busy
      // and never wedges without an idle/ready edge.
      const parkedBehindGoal = queue.length > 0
        && nativeActiveTurnId !== undefined
        && !canSteerInputToNativeTurn(queue[0], nativeActiveTurnId);
      if (queue.length === 0 || parkedBehindGoal) {
        settleRunnerState();
      }
    }
  } finally {
    processing = false;
  }
}

async function updateReasoningEffort(
  requestId: string, effort: string, tid: string | undefined, targetTurnId: string | undefined, deadline: number,
): Promise<void> {
  const current = client;
  const modelId = currentModel;
  let saved = false;
  try {
    if (!runnerReady || !threadReady || !tid || tid !== threadId || !modelId
      || generationFenced || current.hasExited || Date.now() >= deadline) {
      emitMarker('effort_result', { requestId, status: 'unavailable' });
      return;
    }
    let cursor: string | undefined;
    let model: JsonObject | undefined;
    do {
      const page = await current.request('model/list', { limit: 100, includeHidden: true, ...(cursor ? { cursor } : {}) }, {
        timeoutMs: Math.min(10_000, deadline - Date.now()),
      });
      model = page.data?.find((entry: JsonObject) => entry.model === modelId || entry.id === modelId);
      cursor = page.nextCursor ?? undefined;
    } while (!model && cursor);
    if (!model) throw new Error('current model not advertised');
    const choices = model.supportedReasoningEfforts?.map((entry: JsonObject) => entry.reasoningEffort) ?? [];
    if (!choices.includes(effort)) {
      emitMarker('effort_result', { requestId, status: 'invalid', choices });
      return;
    }
    if (client !== current || threadId !== tid || currentModel !== modelId || generationFenced) throw new Error('runner changed');
    await current.request('thread/settings/update', { threadId: tid, effort }, {
      timeoutMs: Math.min(10_000, deadline - Date.now()),
    });
    saved = true;
    let status = 'future_only';
    let reason: import('./types.js').CodexAppEffortResult['reason'];
    // Capture the native id on command arrival. Never retarget a later turn
    // when the original completes while model/list or settings/update waits.
    if (targetTurnId) {
      const result = await current.request('turn/settings/update', { threadId: tid, turnId: targetTurnId, effort }, {
        timeoutMs: Math.min(10_000, deadline - Date.now()),
      });
      if (result.status === 'applied') status = 'applied';
      else if (result.status === 'targetUnavailable') reason = 'target_unavailable';
      else throw new Error('unknown settings status');
    }
    emitMarker('effort_result', { requestId, status, ...(reason ? { reason } : {}) });
  } catch (error) {
    // Only the specific turn-settings gate proves the feature is disabled.
    const featureDisabled = saved && error instanceof AppServerRpcError
      && error.method === 'turn/settings/update' && error.code === -32600
      && error.message.includes('turn settings updates require the step_model_switching feature');
    // An ambiguous settings response never cancels/replays the business turn.
    emitMarker('effort_result', {
      requestId, status: saved ? 'future_only' : 'error',
      ...(featureDisabled ? { reason: 'step_model_switching_disabled' } : {}),
    });
  }
}

function enqueueLine(line: string): void {
  const trimmed = line.trim();
  if (!trimmed) return;
  if (trimmed.startsWith('::botmux-codex-app:')) {
    const encoded = trimmed.slice('::botmux-codex-app:'.length);
    try {
      const decoded = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8'));
      if (decoded?.type === 'effort' && typeof decoded.requestId === 'string'
        && decoded.requestId.length > 0 && decoded.requestId.length <= 128
        && typeof decoded.effort === 'string' && /^(low|medium|high|xhigh|max|ultra)$/.test(decoded.effort)) {
        const targetTurnId = activeTurn?.nativeTurnId ?? nativeActiveTurnId;
        const targetThreadId = threadId;
        const deadline = Date.now() + 30_000;
        effortUpdateTail = effortUpdateTail.then(() => updateReasoningEffort(decoded.requestId, decoded.effort, targetThreadId, targetTurnId, deadline));
        return;
      }
      const targeted = decoded?.type === 'upgrade_steer';
      if (targeted && (typeof decoded.upgradeSteerToken !== 'string' || !/^[a-f0-9]{64}$/.test(decoded.upgradeSteerToken))) return;
      if ((decoded?.type === 'message' || targeted) && typeof decoded.content === 'string') {
        const codexAppInput = isCodexAppTurnInput(decoded.codexAppInput)
          ? decoded.codexAppInput
          : undefined;
        if (decoded.codexAppInput !== undefined && !codexAppInput) {
          writeLine('[codex-app] ignored invalid structured input sidecar');
        }
        // Reply routing identity: prefer the top-level replyTurnId, else fall
        // back to the structured sidecar's clientUserMessageId (mirrors the
        // shared decodeCodexAppRunnerInput contract).
        const replyTurnId = typeof decoded.replyTurnId === 'string' && decoded.replyTurnId.length > 0
          ? decoded.replyTurnId
          : codexAppInput?.clientUserMessageId;
        const steerPolicy = codexAppSteerFields(decoded);
        if (targeted && replyTurnId?.startsWith('om_')) {
          if (upgradeSteerReplyIds.has(replyTurnId)) return;
          upgradeSteerReplyIds.add(replyTurnId);
        }
        queue.push({
          content: decoded.content,
          codexAppInput,
          ...(replyTurnId ? { replyTurnId } : {}),
          ...steerPolicy,
          ...(targeted ? { upgradeSteerToken: decoded.upgradeSteerToken } : {}),
          receivedAtMs: Date.now(),
        });
        // If a steerable group is active, opportunistically steer this head into
        // it (pre-final). Otherwise fall through to the serial drain, which
        // starts it as its own turn once the runner is idle. drainQueue's
        // `await runTurn(root)` keeps the root active until its group settles, so
        // a head consumed by tryAdmitSteer is never double-processed by drain.
        void tryAdmitSteer();
        publishInterruptTarget();
        void drainQueue();
      }
    } catch (err: any) {
      writeLine(`[codex-app] bad botmux input: ${err?.message ?? err}`);
    }
    return;
  }
  queue.push({ content: line });
  void drainQueue();
}

function handleInput(data: Buffer): void {
  const text = data.toString('utf8');
  for (const ch of text) {
    if (ch === '\u0003') {
      process.exit(130);
    } else if (ch === '\r' || ch === '\n') {
      const line = inputBuffer;
      inputBuffer = '';
      enqueueLine(line);
    } else if (ch === '\u007f' || ch === '\b') {
      inputBuffer = inputBuffer.slice(0, -1);
    } else {
      inputBuffer += ch;
    }
  }
}

/** Thread config that lets the guest guard hook of the current server run. */
let guestGuardConfig: Record<string, unknown> = {};

async function initializeAppServer(deadlineAtMs: number): Promise<void> {
  const current = new AppServerClient(args.codexBin, args.cwd);
  client = current;
  // 旧代请求直接消费，不能落入默认回复并再次写入已退出的进程。
  current.onRequest(message => client !== current || handleServerRequest(message));
  current.onNotification(message => {
    if (client === current) handleNotification(message);
  });
  try {
    await current.initialize(startupRequestTimeout(deadlineAtMs, 'initialize'));
    if (args.guestGuard) {
      guestGuardConfig = await trustGuestGuardHook((method, params) => current.request(method, params,
        { timeoutMs: startupRequestTimeout(deadlineAtMs, method) }), args.cwd);
    }
  } catch (err) {
    current.close();
    throw err;
  }
}

async function main(): Promise<void> {
  registerPromptOverrideResolver();
  const testTimeout = process.env.NODE_ENV === 'test'
    ? Number(process.env.BOTMUX_TEST_CODEX_APP_STARTUP_TIMEOUT_MS)
    : Number.NaN;
  const startupTimeoutMs = Number.isFinite(testTimeout) && testTimeout > 0
    ? testTimeout
    : 90_000;
  const startupDeadlineAtMs = Date.now() + startupTimeoutMs;
  const authTimeout = armCodexAppControlStartupTimeout(() => {
    console.error('Codex App startup timed out before the first signed runner state');
    process.exit(2);
  }, startupTimeoutMs);
  await controlReady;
  await initializeAppServer(startupDeadlineAtMs);
  await ensureThread(startupDeadlineAtMs);
  writeLine('Codex App connected.');
  runnerReady = true;
  // Initial readiness is signed too; never rely on terminal rendering as the
  // only path that releases the worker's first-prompt gate.
  emitRunnerState(false);
  // Authentication is deliberately insufficient. Keep the absolute startup
  // timer armed through initialize + resume/start and the first signed state.
  clearTimeout(authTimeout);
  if (process.stdin.isTTY) process.stdin.setRawMode(true);
  process.stdin.resume();
  process.stdin.on('data', handleInput);
  prompt();
}

async function shutdown(code: number): Promise<void> {
  titleWritesStopped = true;
  cancelUserInputRequests();
  cancelAsyncUserInputRequests();
  cancelRunnerIdleSettle();
  if (controlReconnectTimer) clearTimeout(controlReconnectTimer);
  controlSocket?.destroy();
  await browserBroker?.close().catch(error => {
    console.error(`[codex-app] browser cleanup was not confirmed during shutdown: ${asError(error).message}`);
  });
  client?.close();
  process.exit(code);
}

process.on('SIGTERM', () => { void shutdown(0); });
process.on('SIGINT', () => { void shutdown(130); });

main().catch(err => {
  if (err instanceof CodexAppActiveWriterError) {
    output.error(
      `Codex App thread ${err.threadId} is currently owned by another app-server writer; `
      + 'preserving the existing thread and waiting for that writer to release it.\n',
    );
    process.exit(CODEX_APP_ACTIVE_WRITER_EXIT_CODE);
  }
  if (!runnerReady && err instanceof AppServerRequestTimeoutError) {
    output.error('Codex App startup timed out before the first signed runner state\n');
    process.exit(2);
  }
  output.error(`${err?.stack ?? err?.message ?? err}\n`);
  process.exit(1);
});
