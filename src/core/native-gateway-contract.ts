/**
 * HTTP contract between a native IM gateway (src/im/wecom/gateway) and the
 * dedicated core-only daemon it drives: the paths it requests, the header that
 * pins them to one core boot, and the request / response shapes. Declared once
 * here so the core's IPC server and the gateway's client share it; core never
 * imports the gateway (test/wecom-import-boundaries.test.ts).
 *
 * Two kinds of route:
 *  - routes introduced for the gateway (asks, progress, reminder state, source
 *    identity, core profile): the IPC server registers them from
 *    NATIVE_GATEWAY_ROUTE_PATTERNS;
 *  - general daemon routes the gateway also uses (trigger, trigger-result,
 *    interrupt, slash, the session host actions): the Feishu Dashboard and CLI
 *    call them too, so their registrations stay where they are and only the
 *    paths the gateway builds live here.
 * test/native-gateway-contract-routes.test.ts proves every path built here
 * reaches a route the IPC server registered.
 */
import { createHmac } from 'node:crypto';
import type { PendingAsk } from './ask-types.js';
import type { CoreOnlyProgress } from './core-only-progress.js';
import type { CoreOnlyReminderState } from './core-only-reminder-state.js';

/**
 * Pins a request to one boot of a core-only service: a gateway (or its
 * Dashboard) sends the boot id it verified, so a restarted core, or a different
 * daemon now owning the port, can never act on a stale session id. Requests
 * without it pass unchanged.
 */
export const EXPECTED_CORE_BOOT_HEADER = 'x-botmux-expected-core-boot';

/**
 * sourceIdentity response authentication. Unlike the request HMAC (which proves
 * the gateway to the core), this proves that the responding core holds the same
 * dedicated credential. It covers the exact response bytes and the request's
 * one-shot challenge, method, pathname and actual listening port.
 */
export const NATIVE_GATEWAY_CORE_PROOF_HEADER = 'x-botmux-native-gateway-core-proof';

export function signNativeGatewayCoreProof(
  credential: string,
  input: {
    ts: string;
    nonce: string;
    method: string;
    path: string;
    port: number;
    body: string | Uint8Array;
  },
): string {
  const prefix = [
    'native-gateway-core-proof-v1',
    input.ts,
    input.nonce,
    input.method.toUpperCase(),
    input.path,
    String(input.port),
    '',
  ].join('\n');
  return createHmac('sha256', credential)
    .update(prefix, 'utf8')
    .update(typeof input.body === 'string' ? input.body : Buffer.from(input.body))
    .digest('base64url');
}

/** Wire version advertised by sourceIdentity. Version 1 is the contract below. */
export const NATIVE_GATEWAY_PROTOCOL_VERSION = 1 as const;

/** Core surfaces a native gateway may use, advertised by sourceIdentity. */
export type NativeGatewayCapability =
  | 'trigger'
  | 'trigger-result'
  | 'interrupt'
  | 'source-identity'
  | 'asks'
  | 'progress'
  | 'reminder-state'
  | 'sends'
  | 'core-profile'
  | 'slash'
  | 'session-actions'
  | 'terminal-identity';

/** All capabilities implemented by this version of the core contract. */
export const NATIVE_GATEWAY_CAPABILITIES = [
  'trigger',
  'trigger-result',
  'interrupt',
  'source-identity',
  'asks',
  'progress',
  'reminder-state',
  'sends',
  'core-profile',
  'slash',
  'session-actions',
  'terminal-identity',
] as const satisfies readonly NativeGatewayCapability[];

/** Environment variable carrying the JSON launch descriptor to a managed core. */
export const NATIVE_GATEWAY_CORE_LAUNCH_ENV = 'BOTMUX_NATIVE_GATEWAY_CORE_LAUNCH';

/** Direct-execution descriptor: never a shell command line. */
export interface NativeGatewayCoreLaunch {
  schemaVersion: 1;
  command: string;
  args: string[];
}

/**
 * Environment-name prefixes owned by native gateway processes (their
 * credentials and settings). A gateway removes them from the environment of
 * the core it launches, and a core bot profile may neither set nor unset them
 * (core/core-only-bot-profile.ts), so nothing of the gateway's own namespace
 * reaches the core's sessions through configuration.
 */
export const NATIVE_GATEWAY_RESERVED_ENV_PREFIXES = ['WECOM_', 'DINGTALK_'] as const;

/** Whether `key` belongs to a native gateway's own environment namespace. */
export function isNativeGatewayReservedEnvKey(key: string): boolean {
  return NATIVE_GATEWAY_RESERVED_ENV_PREFIXES.some(prefix => key.startsWith(prefix));
}

/** Route patterns (ipcRoute syntax) of the core routes introduced for a native gateway. */
export const NATIVE_GATEWAY_ROUTE_PATTERNS = {
  /** GET: identify an active disposable session after a lost trigger reply. */
  scheduleRegistration: '/api/native-gateway/schedule-registration/:key',
  /** GET: the asks of one live turn (`?triggerId=`). POST: one gateway callback. */
  asks: '/api/sessions/:sessionId/native-gateway-asks',
  /** GET: exact-turn progress (`?triggerId=`). */
  progress: '/api/sessions/:sessionId/native-gateway-progress',
  /** GET: exact-turn recipient reminder state (`?triggerId=`). */
  reminderState: '/api/sessions/:sessionId/native-gateway-reminder-state',
  /** GET: the core's boot and process identity (`?sessionId=` adds that session's terminal). */
  sourceIdentity: '/api/core/source-identity',
  /** POST NativeGatewayCoreProfileRequest: the core settings new sessions use. */
  coreProfile: '/api/native-gateway/core-profile',
  /**
   * GET: the messages the model of one live turn sent with `botmux send` and
   * the gateway has not settled yet (`?triggerId=`). POST NativeGatewaySendSettlement:
   * how the gateway delivered one of them.
   */
  sends: '/api/sessions/:sessionId/native-gateway-sends',
} as const;

/**
 * POST NativeGatewayCliSendRequest: `botmux send` in a native gateway session
 * hands one message to its core. Called by the session's own CLI with the
 * session's rotating turn capability (never the gateway credential), so it is
 * not a gateway-exclusive route.
 */
export const NATIVE_GATEWAY_CLI_SEND_PATTERN = '/api/sessions/:sessionId/native-gateway-send';

/**
 * The routes only the gateway calls (the Dashboard proves a core through
 * `sourceIdentity`, so that one is not among them). A native gateway core that
 * received its gateway's credential (core/native-gateway-credential.ts) admits
 * these with that credential alone.
 */
export const NATIVE_GATEWAY_EXCLUSIVE_ROUTE_PATTERNS: readonly string[] = [
  NATIVE_GATEWAY_ROUTE_PATTERNS.scheduleRegistration,
  NATIVE_GATEWAY_ROUTE_PATTERNS.asks,
  NATIVE_GATEWAY_ROUTE_PATTERNS.progress,
  NATIVE_GATEWAY_ROUTE_PATTERNS.reminderState,
  NATIVE_GATEWAY_ROUTE_PATTERNS.coreProfile,
  NATIVE_GATEWAY_ROUTE_PATTERNS.sends,
  // The general exact-turn interrupt (nativeGatewayInterruptPath): the
  // Dashboard stops a turn of this core through the gateway, never directly.
  '/api/sessions/:sessionId/turns/:triggerId/interrupt',
];

/**
 * The environment keys a core-only service synthesizes its bot's settings from
 * (bot-registry), and the only ones a core profile request may carry. The
 * first four are always sent; a request without BOTMUX_CORE_MODEL clears the
 * model, exactly as a core started without it.
 */
export const NATIVE_GATEWAY_CORE_PROFILE_ENV_KEYS = [
  'BOTMUX_CORE_CLI',
  'BOTMUX_CORE_BACKEND',
  'BOTMUX_CORE_WORKING_DIR',
  'BOTMUX_CORE_BOT_CONFIG',
  'BOTMUX_CORE_MODEL',
] as const;

export type NativeGatewayCoreProfileEnvKey = typeof NATIVE_GATEWAY_CORE_PROFILE_ENV_KEYS[number];

/** The core settings as the environment a core is started with carries them. */
export type NativeGatewayCoreProfile = Partial<Record<NativeGatewayCoreProfileEnvKey, string>>;

/** POST core profile: replace the settings new sessions use (sessions already running keep theirs). */
export interface NativeGatewayCoreProfileRequest {
  env: NativeGatewayCoreProfile;
}

/** POST core profile: 200 body. `changed` is false when the core already ran these settings. */
export interface NativeGatewayCoreProfileResponse {
  ok: true;
  changed: boolean;
}

/** General daemon route the gateway dispatches every turn through. */
export const NATIVE_GATEWAY_TRIGGER_PATH = '/api/trigger';

/** One managed gateway HTTP request, including a scheduled turn's admission. */
export const NATIVE_GATEWAY_CORE_REQUEST_TIMEOUT_MS = 15_000;

export function nativeGatewayScheduleRegistrationPath(key: string): string {
  return NATIVE_GATEWAY_ROUTE_PATTERNS.scheduleRegistration.replace(':key', encodeURIComponent(key));
}

/** Cleanup evidence only. No prompt, output or caller-supplied session id. */
export interface NativeGatewayScheduleRegistration {
  ok: true;
  idempotencyKey: string;
  sessionId: string;
  triggerId: string;
  pending: boolean;
}

function sessionPath(sessionId: string): string {
  return `/api/sessions/${encodeURIComponent(sessionId)}`;
}

function triggerQuery(triggerId: string): string {
  return `?triggerId=${encodeURIComponent(triggerId)}`;
}

function sessionRoute(pattern: string, sessionId: string): string {
  return pattern.replace(':sessionId', () => encodeURIComponent(sessionId));
}

/** GET the final result of one dispatched turn. */
export function nativeGatewayTriggerResultPath(sessionId: string, triggerId: string): string {
  return `${sessionPath(sessionId)}/trigger-result${triggerQuery(triggerId)}`;
}

/** POST (body `{}`): stop exactly this turn. */
export function nativeGatewayInterruptPath(sessionId: string, triggerId: string): string {
  return `${sessionPath(sessionId)}/turns/${encodeURIComponent(triggerId)}/interrupt`;
}

/** POST `{ command }`: run a slash command in the session. */
export function nativeGatewaySlashPath(sessionId: string): string {
  return `${sessionPath(sessionId)}/slash`;
}

/** Session host actions the gateway requests (POST, body `{}`), by route segment. */
export type NativeGatewaySessionAction = 'close' | 'prune' | 'restart' | 'wake' | 'suspend';

/**
 * POST (body `{}`): one session host action. A `close` response can report a
 * residual (`outcome: 'closed_with_residual'`); decode it with
 * parseCloseResidual (test/close-consumer-matrix.test.ts).
 */
export function nativeGatewaySessionActionPath(sessionId: string, action: NativeGatewaySessionAction): string {
  return `${sessionPath(sessionId)}/${action}`;
}

/** GET the asks of one live turn. */
export function nativeGatewayAsksPath(sessionId: string, triggerId: string): string {
  return `${sessionRoute(NATIVE_GATEWAY_ROUTE_PATTERNS.asks, sessionId)}${triggerQuery(triggerId)}`;
}

/** POST one gateway callback for an ask (NativeGatewayAskCallback). */
export function nativeGatewayAskCallbackPath(sessionId: string): string {
  return sessionRoute(NATIVE_GATEWAY_ROUTE_PATTERNS.asks, sessionId);
}

/** GET exact-turn progress. */
export function nativeGatewayProgressPath(sessionId: string, triggerId: string): string {
  return `${sessionRoute(NATIVE_GATEWAY_ROUTE_PATTERNS.progress, sessionId)}${triggerQuery(triggerId)}`;
}

/** GET exact-turn recipient reminder state. */
export function nativeGatewayReminderStatePath(sessionId: string, triggerId: string): string {
  return `${sessionRoute(NATIVE_GATEWAY_ROUTE_PATTERNS.reminderState, sessionId)}${triggerQuery(triggerId)}`;
}

/** GET the unsettled model messages of one live turn. */
export function nativeGatewaySendsPath(sessionId: string, triggerId: string): string {
  return `${sessionRoute(NATIVE_GATEWAY_ROUTE_PATTERNS.sends, sessionId)}${triggerQuery(triggerId)}`;
}

/** POST NativeGatewaySendSettlement. */
export function nativeGatewaySendSettlePath(sessionId: string): string {
  return sessionRoute(NATIVE_GATEWAY_ROUTE_PATTERNS.sends, sessionId);
}

/** POST NativeGatewayCliSendRequest (the session's CLI). */
export function nativeGatewayCliSendPath(sessionId: string): string {
  return sessionRoute(NATIVE_GATEWAY_CLI_SEND_PATTERN, sessionId);
}

/** POST NativeGatewayCoreProfileRequest. */
export function nativeGatewayCoreProfilePath(): string {
  return NATIVE_GATEWAY_ROUTE_PATTERNS.coreProfile;
}

/** GET the core's identity, optionally with one session's live terminal. */
export function nativeGatewaySourceIdentityPath(sessionId?: string): string {
  const query = sessionId === undefined ? '' : `?sessionId=${encodeURIComponent(sessionId)}`;
  return `${NATIVE_GATEWAY_ROUTE_PATTERNS.sourceIdentity}${query}`;
}

/** The exact turn execution a native gateway acts for: one HTTP turn of one session. */
export interface NativeGatewayAskOrigin {
  sessionId: string;
  turnId: string;
  workerGeneration: number;
  dispatchAttempt?: number;
}

/** One unsettled ask the gateway may show for that execution. */
export interface NativeGatewayAskSnapshot {
  ask: PendingAsk;
  origin: NativeGatewayAskOrigin;
}

/** GET asks: 200 body. Empty when the turn is not the session's live execution. */
export interface NativeGatewayAsksResponse {
  ok: true;
  asks: NativeGatewayAskSnapshot[];
}

/**
 * What a person can do to an ask through the gateway. `toggle` and `submit`
 * build the answer in the ask's shared draft and then submit the draft;
 * `choose` submits a whole answer (`selections`) at once, whatever the draft
 * holds, so two people answering together cannot mix their choices.
 */
export type NativeGatewayAnswerAction = 'toggle' | 'submit' | 'choose' | 'text';

/** POST asks: one gateway callback, for exactly the execution in `origin`.
 *  A type alias (not an interface) so it stays assignable to the
 *  `Record<string, unknown>` the server validates it as. */
export type NativeGatewayAskCallback = {
  origin: NativeGatewayAskOrigin;
  askId: string;
  nonce: string;
  /** `delivered` confirms the card was shown; the rest answer the ask. */
  action: NativeGatewayAnswerAction | 'delivered';
  /** `delivered`: the gateway's id for the shown card. */
  messageId?: string;
  /** Answers: the platform user id of the person answering. */
  by?: string;
  /** `toggle`: which option of which question. */
  questionIndex?: number;
  key?: string;
  /** `text`: the reply (JSON for a form ask). */
  text?: string;
  /** `choose`: the option keys chosen for each question, in question order. */
  selections?: string[][];
  /** `submit` / `choose`: confirm an empty answer. */
  confirmEmpty?: boolean;
};

/**
 * POST asks: 200 body. `outcome` is the broker's click outcome, or `stale`,
 * `already_settled` (a repeat of an answer already given) or `unauthorized`.
 */
export interface NativeGatewayAskCallbackResponse {
  ok: true;
  outcome: string;
  /** `accepted` answer: the answer the ask was settled with (a `submit` takes the shared draft, which the gateway cannot see at that moment). */
  answers?: string[][];
}

/**
 * GET progress: 200 body. `progress` is null unless the turn is the live one.
 * `progress.usage`, when present, is copied from the daemon's card usage
 * snapshot (see CoreOnlyProgressUsage for its shape).
 */
export interface NativeGatewayProgressResponse {
  ok: true;
  progress: CoreOnlyProgress | null;
}

/** GET reminder state: 200 body. `reminder` is null unless the turn is the latest one. */
export interface NativeGatewayReminderStateResponse {
  ok: true;
  reminder: CoreOnlyReminderState | null;
}

/** GET source identity: 200 body (a core-only service with an apiOnly bot only). */
export interface NativeGatewaySourceIdentity {
  ok: true;
  coreOnly: true;
  coreBotId: string;
  bootInstanceId: string;
  pid: number;
  processStart: string | undefined;
  protocolVersion: typeof NATIVE_GATEWAY_PROTOCOL_VERSION;
  capabilities: NativeGatewayCapability[];
  /** Present for `?sessionId=` when that session of this bot has a live worker. */
  terminal?: {
    sessionId: string;
    workerPid: number;
    workerProcessStart: string | undefined;
    proxyPort: number;
  };
}

/**
 * `botmux send --response-kind`, as in Feishu: `progress` (the default) for
 * intermediate reports, `final` for the turn's answer (once), `auxiliary` for
 * an addition after it.
 */
/**
 * Kinds of a model send. `topic_post` is a WeCom channel post (a new task
 * container), not a message in the current chat: the gateway answers with the
 * new post's id instead of a delivery.
 */
export type NativeGatewaySendKind = 'progress' | 'final' | 'auxiliary' | 'topic_post';

/** One message the model of a live turn sent, as the gateway is to deliver it. */
export interface NativeGatewaySendSnapshot {
  id: string;
  kind: NativeGatewaySendKind;
  text: string;
  /** `topic_post` only: the post's title line. */
  title?: string;
}

/** GET sends: 200 body. Empty when the turn is not the session's live execution. */
export interface NativeGatewaySendsResponse {
  ok: true;
  sends: NativeGatewaySendSnapshot[];
}

/**
 * How the gateway settled one message. `delivered`: in the turn's stream card
 * (`card`) or as a message of its own (`message`). `rejected`: not sent, for a
 * reason the model can act on. `uncertain`: the platform may or may not have
 * taken it; it is never sent again.
 */
export type NativeGatewaySendOutcome =
  | { status: 'delivered'; via: 'card' | 'message' }
  /** `topic_post` 已发出：`postId` 是新帖子的会话键。 */
  | { status: 'delivered'; via: 'topic_post'; postId: string }
  | { status: 'rejected'; reason: 'rate_limited' | 'send_failed' | 'not_allowed' | 'topic_unavailable' }
  | { status: 'uncertain' };

/** POST sends: one settlement, for a message of the live turn `triggerId`. */
export type NativeGatewaySendSettlement = {
  triggerId: string;
  id: string;
  outcome: NativeGatewaySendOutcome;
};

/** POST sends: 200 body. `settled` is false for a message the core does not hold (any more). */
export interface NativeGatewaySendSettleResponse {
  ok: true;
  settled: boolean;
}

/** POST CLI send: what the session's `botmux send` hands its core. */
export type NativeGatewayCliSendRequest = {
  text: string;
  responseKind?: NativeGatewaySendKind;
  originCapability?: string;
  originTurnId?: string;
  originDispatchAttempt?: number;
};

/**
 * POST CLI send: 200 body. `timeout`: the gateway did not settle the message
 * in time; it may still be sent while the turn runs.
 */
export interface NativeGatewayCliSendResponse {
  ok: true;
  id: string;
  outcome: NativeGatewaySendOutcome | { status: 'timeout' };
  /** `topic_post` 成功时新帖子的 ID（渠道帖子的会话键）。 */
  postId?: string;
}
