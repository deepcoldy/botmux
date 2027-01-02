import type { TurnSpeaker } from './core/turn-speakers.js';
import type { BackendType, HerdrBackendConfig, PersistentBackendTarget } from './adapters/backend/types.js';
import type { BotSkillPolicy } from './core/skills/types.js';
import type { CompiledWikiConfig } from './core/wiki/index.js';
// The IPC carries the USER-facing MojoConfig. EffectiveMojoConfig exists only
// AFTER buildEffectiveMojoConfig() runs in the worker, so declaring it here
// misrepresented the boundary — and structural typing let the subset assignment
// through without complaint.
import type { MojoConfig, MojoLivePatch, MojoSessionIdentity } from './adapters/backend/mojo-types.js';
import type { RiffBackendConfig } from './adapters/backend/riff-backend.js';
import type { RemoteRunnerConfig } from './adapters/backend/remote-runner-config.js';
import type {
  RemoteRunnerBackendState,
  RemoteRunnerUsageReport,
} from './adapters/backend/remote-runner-protocol.js';
import type { AntigravityTranscriptWriteBoundary, CliUsageLimitState } from './utils/cli-usage-limit.js';
import type { VcMeetingActivityType } from './vc-agent/types.js';
import type { CodexServiceTier, CodexServiceTierPreference, CodexServiceTierSnapshot } from './services/codex-service-tier.js';
import type { CliId } from './adapters/cli/types.js';
import type { SessionTagState } from './services/session-tag-config.js';
import type { CliRuntimeSnapshot } from './adapters/cli/runtime.js';
import type { CliLaunchMode } from './core/cli-launch-mode.js';
import type { TurnTerminalCarrierKind } from './core/types.js';
import type { TypeAheadDeliveryReceipt } from './core/session-wait-state.js';
import type { LinkRefTurnEnvelope } from './services/link-ref-types.js';
import type { TurnSendKind } from './services/turn-send-ledger.js';
import type { IdentityStorageModel } from './core/lark-tool-binding.js';
import type { NativeStatusRelayImageIdentity } from './core/native-program-status-relay.js';

/** Managed meeting sinks supported by the first multi-consumer slice. */
export type VcMeetingConsumerManagedSink = 'meeting_text' | 'meeting_voice';

export type VcMeetingConsumerResponseMode = 'silent' | 'listener_thread';

/** How an automatic listener-visible consumer reply is placed inside the
 * listener chat. `auto` preserves the historical session routing behavior. */
export type VcMeetingListenerOutputPlacement = 'auto' | 'chat' | 'topic';

export interface VcMeetingListenerDeliveryConfig {
  placement: VcMeetingListenerOutputPlacement;
}

/** Host-derived authority for one explicit Lark message routed into a
 * dedicated meeting receiver. Entries are keyed by `larkMessageId` on the
 * persisted session so queued human turns cannot overwrite each other's
 * authority before the worker actually dequeues them. */
export interface VcMeetingImTurnOrigin {
  /** Frozen only from an exact, standalone human sharing command. Not inherited across turns. */
  summaryShareTargetChatId?: string;
  listenerAppId: string;
  meetingId: string;
  memberId: string;
  memberEpoch: number;
  agentAppId: string;
  ownerBootId: string;
  ownerEpoch: number;
  membershipGeneration: number;
  sinkOwnerGeneration: number;
  receiverSessionId: string;
  larkMessageId: string;
  /** Agent-app-scoped sender used only for this turn's reply footer. */
  replyTargetSenderOpenId?: string;
}

export interface SessionTokenUsageSnapshot {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreateTokens: number;
  model: string;
  turns: number;
  in: number;
  out: number;
}

export interface TrustedDaemonOperateContext {
  /** Exact bot/operate narrowing made by the ingress route. New-topic and
   * thread deliberately differ for a user-stamped cross-ref peer. */
  botSender: boolean;
  /** Bot-locked union accepted by that route; undefined is authoritative and
   * must not be replenished from the raw sender union. */
  trustUnionId?: string;
}

export interface TrustedCaller {
  /** Host-observed listener input; its sender cannot replace a missing task binding. */
  observedByListener?: true;
  /** Original bot message for a host-verified automatic continuation only. */
  listenerSourceMessageId?: string;
  requestUserOpenId?: string;
  requestUserUnionId?: string;
  /** Host-verified enterprise email for the exact human sender that opened this
   * turn. Never inferred from message text, session ownership, a bot owner, or
   * an unverified cache. Credential consumers must still require
   * `senderType === 'user'`. */
  verifiedEmail?: string;
  requestLarkAppId?: string;
  /** Where this identity came from. Absent = the ordinary IM path (the sender of
   *  the inbound message that opened this turn). `'schedule_creator'` = a
   *  daemon-fired scheduled turn running as the task's run-as identity (its
   *  creator, or the person who claimed it from the claim card); `taskId` names
   *  the task. `'failed_turn_recovery'` = automatic recovery of a recorded
   *  failed turn; it does not prove a new human action. Consumers that must
   *  distinguish "a human asked just now" from
   *  "someone's scheduled task is running" (audit trails, approval gates) read
   *  this instead of inferring it. */
  source?: 'schedule_creator' | 'failed_turn_recovery';
  /** Native capacity replay's original IM source, for local domain checks only. */
  failedTurnOrigin?: { messageId: string; chatId: string };
  /** Scheduled task id — set only alongside `source: 'schedule_creator'`. */
  taskId?: string;
  /** Type of the sender whose message opened this turn. Absent when no inbound
   *  message opened it (a daemon-fired scheduled turn — `source` says what that
   *  is instead), when the host cannot tell what opened it (platform
   *  `sender_type` missing or an unrecognised value AND the sender is not a
   *  known peer), and for turns minted before this field existed. Absent is
   *  therefore "unknown", never "human" — treat only `'user'` as a person.
   *
   *  A consumer cannot infer this from the identity itself: a bot's turn carries
   *  a perfectly valid `requestUserUnionId` (its own), so "someone asked" and
   *  "a bot triggered itself" are indistinguishable without it. Anything that
   *  maps the caller onto a real person's access — database accounts, approval
   *  gates, audit attribution — needs to tell those apart, otherwise a bot that
   *  happens to hold such a mapping becomes a way for anyone who can make it
   *  speak to borrow that access, with the audit trail pointing at the bot. */
  senderType?: 'user' | 'bot';
  /** Feishu-stamped app_id of a bot sender, used with requestUserUnionId for
   * external-roster authorization. Present only for a positively identified
   * bot whose signed event carried this evidence. Never substitute the
   * receiver's requestLarkAppId or infer it from cross-ref / bot configuration. */
  senderAppId?: string;
  /** Exact daemon-command operate narrowing frozen by the ingress. Presence is
   * authoritative, including botSender=false; absence marks a legacy record and
   * must never be reconstructed by treating every cross-ref peer as an operator. */
  daemonCommandOperate?: TrustedDaemonOperateContext;
  /**
   * Host-attested developer for an inbound peer-bot turn. This is deliberately
   * separate from requestUser*: the immediate caller remains the bot for
   * routing, allowlists and audit, while a remote runner may explicitly opt in
   * to the bot owner's human credentials (for example, developer_default).
   *
   * The value is present only when the sender was positively identified as a
   * bot, both sender ids matched the receiving Bot's deployment-owned binding,
   * and the configured owner union/email were re-read through the receiving
   * Lark app. Message text, session ownership and last-human state never
   * populate it.
   */
  botOwner?: {
    openId: string;
    unionId: string;
    email: string;
    source: 'bot_config';
  };
  /** Human principal of the exact source turn for a followed cross-chat bot
   * reply. The immediate caller remains the bot above; credential consumers
   * must opt in to this bounded continuation instead of rewriting senderType. */
  taskContinuation?: {
    appId: string;
    openId: string;
    unionId?: string;
    sourceSessionId: string;
    sourceTurnId: string;
  };
}

export interface VcMeetingConsumerProfileFilter {
  /** The first slice supports activity-type filtering only. */
  activityTypes?: VcMeetingActivityType[];
}

/** A selectable role/profile for one meeting-consumer agent. */
export interface VcMeetingConsumerProfileConfig {
  /** Stable config identity. Runtime membership ids are derived from this id. */
  id: string;
  /** Target bot app id that owns the dedicated receiver session. */
  agentAppId: string;
  label?: string;
  role: string;
  /** Trusted operator-authored role instructions, snapshotted per meeting member epoch. */
  instructions?: string;
  filter?: VcMeetingConsumerProfileFilter;
  responseMode: VcMeetingConsumerResponseMode;
  /** Presentation policy for automatic listener-visible output. This is
   * orthogonal to responseMode: silent consumers never auto-post regardless
   * of placement. Omitted means the backward-compatible `auto` behavior. */
  listenerDelivery?: VcMeetingListenerDeliveryConfig;
  /** Capability names are snapshotted onto runtime membership. */
  capabilities: string[];
  /** Only managed meeting text/voice sinks are accepted in MA-P1 slice 1A. */
  ownedSinks?: VcMeetingConsumerManagedSink[];
}

/** Legacy single-agent card candidate. */
export interface VcMeetingConsumerAgentConfig {
  /** Target bot app id to receive meeting chunks through daemon-side injection. */
  larkAppId: string;
  /** Human-readable card label. Falls back to bot registry name / app id. */
  label?: string;
}

/** Provenance for the one-time recommended default profile generated by
 * botmux. The fingerprint covers only generator-owned default fields. A
 * Dashboard/CLI profile save clears this marker, so future automatic repairs
 * can require both provenance and an unchanged fingerprint. */
export interface VcMeetingConsumerDefaultProfileBootstrap {
  generatorVersion: number;
  profileId: string;
  configHash: string;
}

export interface VcMeetingConsumerConfig {
  /** When false, listener groups only sync meeting messages and do not show the agent-selection card. */
  enabled?: boolean;
  /** `agent` is the legacy single-agent default; `agents` selects profile ids. */
  defaultMode?: 'listenOnly' | 'agent' | 'agents';
  /** Legacy single-agent default. Ignored whenever consumerProfiles is present. */
  defaultAgentAppId?: string;
  /** Default profile ids used by defaultMode=agents. */
  defaultConsumerIds?: string[];
  /**
   * Per-bot default role picked from the fleet-shared consumer catalog. When a
   * bot inherits the shared catalog (no own `consumerProfiles`), this single id
   * overrides the catalog's global default for THIS bot — "not chosen = follow
   * the global default". Unlike `defaultConsumerIds`, this field is independent
   * of `consumerProfiles` (the bot doesn't own profiles; it inherits them), so
   * it is normalized unconditionally and never triggers the legacy
   * "consumerProfiles required" resolver gate.
   */
  catalogDefaultConsumerId?: string;
  /** Presence of this property opts into profile mode, including an explicit empty array. */
  consumerProfiles?: VcMeetingConsumerProfileConfig[];
  /** Generator provenance; never grants runtime authority. */
  defaultProfileBootstrap?: VcMeetingConsumerDefaultProfileBootstrap;
  /** Card selection timeout. Defaults in daemon; should normally be < flushIntervalMs. */
  selectionTimeoutMs?: number;
  /** Agent injection cadence, independent from listener-group flush interval. */
  injectIntervalMs?: number;
  /** Minimum rendered meeting delta characters before injecting to the agent. Defaults in daemon. */
  minBatchChars?: number;
  /** Minimum meeting delta item count before injecting to the agent. Defaults in daemon. */
  minBatchItems?: number;
  /** Maximum time to hold a non-empty meeting delta before injecting to the agent. Defaults in daemon. */
  maxInjectIntervalMs?: number;
  /**
   * In-meeting TEXT output policy for the selected agent. `allow` sends managed
   * text into the meeting without per-message human approval; `approval` (the
   * pre-2026-08 behavior) requires the operator to approve each send via card;
   * `deny` blocks it. Defaults to `allow` when unset. Voice stays gated on
   * realtimeVoice regardless of this field.
   */
  textOutputPolicy?: 'deny' | 'approval' | 'allow';
  /**
   * In-meeting VOICE output policy. Only takes effect when realtime voice is
   * enabled — and realtime voice is now ON BY DEFAULT (unset ⇒ enabled; only an
   * explicit `realtimeVoice.enabled: false` disables it). `allow` (the default
   * when unset) speaks WITHOUT per-utterance approval; `approval` reviews each
   * utterance via card; `deny` blocks voice even while realtime voice is on.
   *
   * ⚠ Combined default: realtime-voice-on + voice policy defaulting to `allow`
   * means a bot pulled into a meeting can, by default, speak aloud without the
   * operator approving each utterance. Tighten per-bot to `approval`/`deny` via
   * meetingConsumer.voiceOutputPolicy (dashboard-editable) when that is not
   * wanted. (Voice is still gated behind the managed request-output/action gate
   * + capability + realtime-voice enablement; `allow` only removes the per-send
   * human approval step, not the authorization path.)
   */
  voiceOutputPolicy?: 'deny' | 'approval' | 'allow';
  /** Legacy allowlist. Omitted or [] dynamically shows usable online bots. */
  agentCandidates?: VcMeetingConsumerAgentConfig[];
}

/** Runtime status the worker derives from screen content. */
export type ScreenStatus = 'working' | 'idle' | 'analyzing' | 'limited' | 'stalled';
/** Status shown on a streaming card — adds the pre-spawn 'starting' phase. */
// 'interrupted' 是纯卡片侧 transient 状态：card-handler 在「停止当前轮」按钮点击后传入，
// worker-pool 仅在晚到的 starting 发布需要恢复已接受的 cancelled terminal 时传入。
// worker 的 screen_update IPC 仍只发 ScreenStatus（不含 'interrupted'），普通状态帧会按真实状态重绘。
export type StreamStatus = ScreenStatus | 'starting' | 'interrupted';

/** One human/bot who took part in a turn's window — the union of every folded
 *  message's sender and @-mentions (type-ahead follow-ups included), excluding
 *  the answering bot itself. Drives `botmux send --mention-back`'s ambiguity
 *  gate: 2+ distinct counterparts → block --mention-back and list these as
 *  explicit --mention candidates. A participant WITHOUT `openId` (an app_id /
 *  user_id / union_id-form @ that could not be reduced to a receiver-scoped
 *  open_id) still counts toward the distinct-counterpart tally, but marks the
 *  window incomplete (no id to hand back as a --mention candidate).
 *  `isBot` labels each candidate: true = bot, false = human, undefined = unknown
 *  (NOT provably a human — e.g. a third-party bot not in the peer cross-ref). */
export interface TurnParticipant {
  /** Receiver-scoped open_id when available; absent for app_id-form mentions. */
  openId?: string;
  name?: string;
  isBot?: boolean;
}

/** Display-only source context frozen with a personal-substitute turn. It never
 * selects a recipient: owner identity remains in `personalOwner`. */
export interface PersonalSubstituteOwnerDmCardContext {
  chatType: 'group' | 'p2p';
  chatName?: string;
  senderName?: string;
  /** Sanitized first-line question summary, bounded at admission. */
  questionSummary?: string;
}

/** Reply context bound to one exact inbound turn. `rootMessageId` is absent
 * for thread-scope and rootless chat turns, which still need an immutable
 * sender for `--mention-back`. `senderOpenId` is per-turn sender attribution
 * (written in any scope); `participants` is the turn-window counterpart set
 * (sender + mentions across folded/type-ahead messages) for the --mention-back
 * ambiguity gate; `rootMessageId`/`quoteOnly`/`substitute` are chat-scope-only
 * routing metadata. `substituteOwnerDelivery` is scope-independent and never
 * participates in card suppression or footer addressing. */
export interface SubstituteOwnerTurnPolicy {
  ownerBang?: true;
  /** True only for the machine-wide personal-substitute path. */
  personal: boolean;
  /** Frozen substitute signature; personal undefined means the fixed AI Twin
   * default, legacy undefined may inherit the steward signature. */
  ownerSendSignature?: string;
  /** Explicit rendering is frozen at admission; an eligible missing value uses the Markdown-post default. */
  replyFormat?: import('./core/personal-substitute-config.js').PersonalSubstituteReplyFormat;
  /** Exact owner-answer channel selected at admission. Old turns without this
   * field remain on the legacy plugin channel and cannot change mid-turn. */
  transport?: import('./core/personal-substitute-config.js').PersonalSubstituteOwnerTransport;
  /** Authenticated owner identity frozen for a platform/private-Bot credential. */
  personalOwner?: { appId?: string; openId?: string; userId?: string; unionId?: string };
  /** Complete immutable admission evidence for live-policy revalidation when a
   * queued or restored turn finally starts. Missing evidence fails closed. */
  personalEvidence?: PersonalSubstituteTurnEvidence;
  /** Native P2P/group: absent disables the receipt; present is the frozen processing emoji. */
  privateBotReactionEmoji?: string;
  /** Native P2P/group: frozen done reaction emoji; explicit empty string disables the done reaction. */
  privateBotDoneReactionEmoji?: string;
  /** Frozen personal-substitute status reaction config captured at admission
   * across native and plugin-inbound scenes. */
  personalReaction?: import('./core/personal-substitute-config.js').ResolvedPersonalSubstituteReactionConfig;
  /** Source label and bounded question summary for the owner-only live card. */
  ownerDmCard?: PersonalSubstituteOwnerDmCardContext;
  /** Provider/open chat aliases persisted for owner-echo evidence. */
  personalBridge?: {
    providerChatId: string;
    openChatId?: string;
    /** Frozen at admission. Never reinterpret a delayed DM as a group reply. */
    source?: {
      chatType: 'group' | 'p2p'; messageId: string; rootMessageId?: string; ownerSelfChat?: true; internal?: true;
      external?: boolean;
      chatId?: string;
      chatMode?: 'group' | 'topic' | 'direct';
      parentMessageId?: string;
      threadId?: string;
      /** Internal native-poller proof for a first-seen topic root. */
      nativeTopicRoot?: true;
      /** Polling generation frozen for this turn; recovery never reads a newer global epoch. */
      nativeP2pEpoch?: number;
      senderOpenId?: string;
      p2pPeer?: import('./core/plugins/im-user-bridge/protocol.js').ImUserBridgeInboundMessage['p2pPeer'];
      replyTarget?: FrozenSessionReplyTarget;
      /** Only directly authored, authenticated questions with a configured prefix. */
      prefixedRequest?: true;
      /** External bridge-group prefix evidence; valid only with live allowExternal. */
      externalPrefixedRequest?: true;
      /** Authenticated plugin request explicitly permitted without a prefix. */
      unprefixedRequest?: true;
      /** Native private-Bot intake remains independent from the owner-send transport. */
      nativeP2p?: true;
      /** Direct user-token group intake; the Bot is not a chat member. */
      nativeGroup?: true;
      /** Exact bridge that authenticated a status-eligible original question. */
      reactionPluginId?: string;
    };
  };
}

/** Structured form of {@link Session.replyTargetsPrunedThrough}. */
export interface ReplyTargetsPrunedRecord {
  /** Newest evicted `updatedAt` (ISO) — the historical high-water mark. */
  through: string;
  /** Exact admission time (`updatedAt`, ISO) of pruned turns, turnId -> time.
   *  Bounded to the most recent evicted turns; lets a late terminal receipt
   *  recover its own admission after its `replyTargets` entry was evicted. */
  evictedAt?: Record<string, string>;
}

export type SharedTopicTitleSource = 'manual' | 'cli' | 'ai' | 'request';

export interface SharedTopicTitleEntry {
  title: string;
  source: SharedTopicTitleSource;
  /** Native CLI episode that produced a `cli` title; ignored after /clear, /resume, or fork. */
  nativeSessionId?: string;
  updatedAt: string;
}

export interface ReplyTargetEntry {
  rootMessageId?: string;
  updatedAt: string;
  quoteOnly?: boolean;
  substitute?: boolean;
  /** Exact per-turn owner-send choice, frozen at admission in any scope. */
  substituteOwnerDelivery?: boolean;
  /** Frozen replyMode=quote for this owner-delivery turn, including thread scope. */
  substituteOwnerQuote?: boolean;
  /** Owner identity and signature authority captured for this exact turn. */
  substituteOwnerPolicy?: SubstituteOwnerTurnPolicy;
  senderOpenId?: string;
  /** Actual owner-DM publication for this exact turn. Retained after a newer
   * card becomes live so a late owner-send outcome can still close this card. */
  ownerDmCardPublication?: {
    messageId: string;
    ownerOpenId: string;
    nonce?: string;
    /** The card is already withdrawn or no longer editable; do not leave a
     * permanently pending settlement for a result nobody can display. */
    withdrawn?: true;
  };
  /** Authoritative owner-authored final outcome for an existing owner-DM card.
   * Used only to close that exact card, never to authorize a new recipient. */
  ownerDmCardSettlement?: {
    status: 'delivered' | 'failed';
    reason?: string;
    cardId: string;
    cardNonce?: string;
    ownerOpenId: string;
    /** Every bounded update of the card failed, so it cannot be relied on to
     * tell the owner. */
    exhausted?: true;
  };
  /** Turn-window counterparts (sender + @-mentions, self bot excluded, deduped
   *  by open_id) accumulated across every message folded into this turn,
   *  type-ahead follow-ups included. `botmux send` reads it to decide whether
   *  --mention-back is unambiguous (≤1 counterpart → allow) or must be replaced
   *  by an explicit --mention (≥2 → block + offer these as candidates). */
  participants?: TurnParticipant[];
  /** True when this turn's counterpart set may be UNDER-counted — an @ arrived
   *  in a non-open_id form (app_id / user_id / union_id) that we could not
   *  reduce to a usable open_id, or a window-relevant sibling record was pruned.
   *  `botmux send` treats an incomplete window as ambiguous → forces an explicit
   *  --mention decision rather than risk auto-@-ing the wrong single counterpart. */
  participantsIncomplete?: boolean;
  /** When this turn arrived from a cross-chat followed thread in another group. */
  crossChatOrigin?: {
    sourceChatId: string;
    followedChatId: string;
    followedRootMessageId: string;
  };
}

/** Record of the most recent failed/interrupted turn, persisted so `/retry`
 *  can re-inject its exact CLI input. Written in the onTurnTerminal callback
 *  (failed/ambiguous only); not cleared by new turn injection — only replaced
 *  by a newer failed turn. */
export interface FailedTurnRecord {
  /** Host-frozen credential domain and launch revision; never supplied by a recovery client. */
  authentication?: { domain: string; revision: number };
  turnId: string;
  userPrompt: string;
  cliInput: string;
  /** Provenance of the slim follow-up, retained so a cold retry can restore
   *  its once-per-process declarations. Absent on openings/legacy records. */
  isFollowUp?: true;
  /** Per-turn hook envelope stripped from `cliInput` in hook mode, retained for lossless replay. */
  hookEnvelope?: string;
  codexAppInput?: CodexAppTurnInput;
  /** Daemon-retained attachments paired with the exact CLI input, for replay and quota handoff. */
  attachments?: LarkAttachment[];
  /** Qoder native-vision paths paired with the exact CLI input; retained for
   *  /retry when the turn carried localImages without attachment records. */
  localImages?: string[];
  failedAt: string;        // ISO
  errorCode?: string;
  status: 'failed' | 'ambiguous';
  retryCount: number;
  lastRetryAt?: string;    // ISO
  /** Daemon-frozen principal, never supplied by a recovery client. */
  trustedCaller?: TrustedCaller;
  /** Exact route of an ordinary recoverable turn, even when it had no user principal. */
  capacityReplay?: {
    larkAppId: string;
    chatId: string;
    rootMessageId: string;
    replyTarget: FrozenSessionReplyTarget;
  };
  /** A current-generation completion or cancellation retired this capacity failure. */
  capacityReplayRetired?: true;
  /** A followed-chat failure never authenticates the external sender for
   * recovery, even after both per-turn indexes have been pruned. */
  crossChatOrigin?: {
    sourceChatId: string;
    followedChatId: string;
    followedRootMessageId: string;
  };
  originalTurnId?: string;
  silent?: boolean;
  /** Provisional native quota observation, not a failed terminal. Unclaimed
   * snapshots expire when the CLI leaves limited or completes this turn. */
  limitedSnapshot?: true;
  /** The worker saw this turn end on API errors alone (turn_terminal
   *  `directFailure`): the next input may cut it out and re-send its input. */
  directFailure?: true;
  traexPromptCheckpoint?: import("./services/traex-prompt-checkpoint.js").TraexPromptCheckpoint;
  /** Current-turn transcript boundary backing an Antigravity limited snapshot's
   *  directFailure proof. Missing legacy boundaries fail closed for auto-replay. */
  antigravityWriteBoundary?: AntigravityTranscriptWriteBoundary;
  /** The terminal's `retryable`, kept for the rewind decision. */
  retryable?: boolean;
  /** Frozen at the failure: this turn's answer was meant for the chat (not an
   *  HTTP wait/async result, a suppressed or silent run, a document comment).
   *  Only such a failed input may be folded into another chat turn. */
  answersInChat?: true;
  /** True when the failure settled an orphaned/recovered provider-owned remote turn. */
  recoveredRemoteTurn?: true;
  recovery?: {
    /** Metadata-only result archive, owned by the host recovery primitive. */
    resultId?: string;
    requestId: string;
    mode: 'retry' | 'fresh';
    turnId: string;
    sessionId: string;
    state: 'attempting' | 'accepted' | 'cancelled' | 'dispatch_unknown';
  };
}

/** Daemon → worker, on a `message`: the transcript's last turn is a turn that
 *  failed without any output (see services/failed-turn-rewind.ts). Cut it out
 *  first — the way /rewind does — and write {@link content} instead of the
 *  message's own content, so failures do not pile up as turns. When the worker
 *  cannot cut it (busy, the transcript shows something else, a restart is
 *  running…) the message goes in unchanged, exactly as without a directive. */
export interface FailedTurnRewindDirective {
  failedTurnId: string;
  /** The failed turn's exact input: the transcript's last turn must be it. */
  failedInput: string;
  /** `resend`: the failed input again (retry button / automatic continuation).
   *  `merge`: the failed input followed by this message's input. */
  mode: 'resend' | 'merge' | 'edit';
  requireRewind?: true;
  traexPromptCheckpoint?: import('./services/traex-prompt-checkpoint.js').TraexPromptCheckpoint;
  /** What the CLI gets once the turn is cut. */
  content: string;
  /** The final content already carries every hook envelope inline. The worker
   * must retire (not rekey) this turn's sidecar only after the rewritten input
   * is accepted; a failed respawn keeps the original sidecar for rollback. */
  inlineEnvelope?: true;
  /** Envelope expected to remain in this turn's sidecar for a resend. Kept so
   * the worker can inline it after a rekey failure or restore it on rollback. */
  hookEnvelope?: string;
}

/** Stable human/bot identity used only for principal-lane routing.  The
 * serialized `principalKey` is derived from this value; it is never accepted
 * from model output or persisted caller claims. */
export type HumanLanePrincipal =
  | {
      senderType: 'user';
      kind: 'union';
      unionId: string;
    }
  | {
      senderType: 'user';
      kind: 'app_open';
      larkAppId: string;
      openId: string;
    };

/** Trusted inbound identity is broader than durable lane identity. Bot
 * principals may be recognised for the explicit --as protocol, but can never
 * be persisted as principal lanes. */
export type InboundPrincipal = HumanLanePrincipal
  | {
      senderType: 'bot';
      kind: 'union';
      unionId: string;
    }
  | {
      senderType: 'bot';
      kind: 'app_open';
      larkAppId: string;
      openId: string;
    };

/** Backward-compatible name for the durable, human-only lane principal. */
export type LanePrincipal = HumanLanePrincipal;

/** Identity evidence reconstructed from one trusted human inbound event.
 * unionId is canonical when present; the same-event app/openId is retained as
 * a source-scoped alias so a later identity upgrade cannot duplicate a lane. */
export interface HumanLaneIdentityEvidence {
  larkAppId: string;
  unionId?: string;
  openId?: string;
}

/** Visible Lark surface is deliberately independent from the daemon routing
 * anchor. Multiple principal lanes may render into one chat/topic while each
 * keeps an isolated worker/session key. */
export type PrincipalLaneDisplayTarget =
  | { scope: 'chat'; larkAppId: string; chatId: string }
  | { scope: 'thread'; larkAppId: string; chatId: string; rootMessageId: string };

export type PrincipalLanePhase =
  | 'creating'
  | 'active'
  | 'dormant'
  | 'closing'
  | 'closed'
  | 'quarantined';

/** Durable binding carried by a source (lane 0) or one shadow lane. */
export interface PrincipalLaneBinding {
  version: 1;
  laneId: string;
  sourceSessionId: string;
  principalKey: string;
  principal: LanePrincipal;
  routingAnchor: string;
  displayTarget: PrincipalLaneDisplayTarget;
  workspaceEpoch: number;
  phase: PrincipalLanePhase;
  revision: number;
  createdAt: string;
  updatedAt: string;
  quarantineReason?: string;
}

/**
 * One exact turn admitted behind an already-running turn in the same principal
 * lane. The final CLI payload is persisted so daemon-side FIFO does not depend
 * on re-parsing a Lark event after the transport has acknowledged it.
 * `attempting` is a commit-unknown fence: a restart must never replay a turn
 * that may already have crossed the worker IPC boundary. A legacy cross-chat
 * callerless turn keeps `caller` absent; no owner/session identity is invented.
 */
export interface PrincipalLaneQueuedTurn {
  version: 1;
  turnId: string;
  caller?: TrustedCaller;
  userPrompt: string;
  title: string;
  cliInput: CliTurnPayload;
  createdAt: string;
  resume: boolean;
  codexAppSteerable?: true;
  /** Queue this input while retaining eligibility to receive steer as a root. */
  codexAppReceiveSteer?: true;
  codexAppSubstituteKey?: string;
  dispatchState?: 'queued' | 'attempting';
  /** Durable per-turn notification state for a retryable execution-capacity
   * refusal. Retained after delivery so retries and daemon restarts never post
   * the same turn's notice again. */
  capacityRejectionNotice?: {
    version: 1;
    reason: string;
    detectedAt: string;
    noticePending: boolean;
  };
}

/** Durable owner-visible terminal notice for a principal-lane turn refused by
 * execution capacity before worker dispatch. The exact attempting head is
 * removed in the same transaction; only this notice is retried after restart. */
export interface PrincipalLaneCapacityRejectionNotice {
  version: 1;
  id: string;
  turnId: string;
  caller?: TrustedCaller;
  reason: string;
  detectedAt: string;
  noticePending: true;
}

/** Durable owner-visible terminal notice for a principal-lane turn that
 * crossed the dispatch barrier before its outcome became unknowable. The
 * original turn is removed from the runnable FIFO in the same transaction;
 * only this notice is retried after restart. */
export interface PrincipalLaneDispatchUnknownNotice {
  version: 1;
  id: string;
  turnId: string;
  caller?: TrustedCaller;
  detectedAt: string;
  noticePending: true;
}

/** Durable proof that one shadow lane runs in its own linked git worktree.
 * The source checkout remains the workspace identity; `workingDir` preserves
 * the source session's repo-relative subdirectory inside the linked worktree.
 * Source lane 0 deliberately has no such proof. */
export interface PrincipalLaneWorktreeProof {
  version: 1;
  materializationId: string;
  sourceSessionId: string;
  laneId: string;
  sessionId: string;
  principalKey: string;
  workspaceEpoch: number;
  sourceCanonicalCwd: string;
  sourceRepoRoot: string;
  sourceGitCommonDir: string;
  sourceRelativeCwd: string;
  worktreeRoot: string;
  worktreeGitCommonDir: string;
  workingDir: string;
  branch: string;
  baseRef: string;
  phase: 'ready';
  revision: number;
  createdAt: string;
  updatedAt: string;
}

/** Source-owned lane/workspace epoch. `sourcePrincipalKey` is lane 0 and must
 * be proven from the original owner identity; it is never first-speaker-wins. */
export interface PrincipalLaneSourceState {
  version: 1;
  sourcePrincipalKey: string;
  displayTarget: PrincipalLaneDisplayTarget;
  canonicalCwd: string;
  workspaceEpoch: number;
  workspaceGroupId: string;
  /** Missing only on a provable legacy v1 group id. New shared workspace
   * groups always persist version 2 explicitly. */
  workspaceGroupKeyVersion?: 2;
  phase: PrincipalLanePhase;
  revision: number;
  updatedAt: string;
  leaseOwner?: string;
  leaseGeneration?: number;
  principalLaneDisabledReason?: string;
  migrationAudit?: {
    evidence: 'owner_union_id' | 'same_app_owner_open_id';
    migratedAt: string;
    larkAppId: string;
  };
}

/** Unique durable owner of quote/reply authority. A successful outbound send
 * is trusted only after this record commits; missing/untrusted records are
 * never reconstructed from text, timestamps, or replyTargets. */
export interface MessageProvenance {
  messageId: string;
  larkAppId: string;
  chatId: string;
  displayRootId?: string;
  sourceSessionId: string;
  laneId: string;
  sessionId: string;
  turnId: string;
  principalKey: string;
  workerGeneration: number;
  direction: 'inbound' | 'outbound';
  trustState: 'trusted' | 'untrusted';
  createdAt: string;
  updatedAt: string;
}

/** See {@link Session.workflowNode}. */
export interface WorkflowNodeSessionMarker {
  runId: string;
  nodeId: string;
  instanceId?: string;
  attemptId: string;
  /** The handoff message (`--dispatch-root`). */
  handoffMessageId: string;
  /** The handoff's binding nonce (carried in the card). */
  nonce: string;
  /** Node topic root the handoff lives under. */
  publishRoot: string;
  /** The orchestrating main bot. */
  orchestratorAppId: string;
  /** When this session registered the handoff (= the node was accepted, §5.5). */
  registeredAt: string;
  /** Set once the orchestrator accepted a submission for this handoff. */
  submittedAt?: string;
  /** Turns committed to the CLI after this handoff was registered (bounded).
   *  Any of them ending without a submission shows the node as stopped; a
   *  turn already in flight before registration never does. */
  turnIds?: string[];
  /** Main-topic placement (design §5.5): the handoff went into this bot's
   *  ordinary session in the run's main topic, which outlives the attempt.
   *  Such a marker never makes the session a node session (its kind, skills
   *  and plugin dir stay those of an ordinary session) and counts only while
   *  its attempt is in progress — see `workflowNodeMarkerActive`. */
  placement?: 'main';
  /** Main-topic placement: the attempt ended without this session handing
   *  in work (stopped, revoked, reported blocked). */
  closedAt?: string;
  /** Main-topic placement: the handoff's own turn reached the CLI. Persisted
   *  so a stop after a restart still knows the node's turn may be running. */
  handoffStartedAt?: string;
  /** Main-topic placement: the CLI turn the handoff started in (with any
   *  messages folded into it) went idle again. */
  handoffSettledAt?: string;
  /** Main-topic placement: the worker generation the handoff turn started
   *  in. Another generation (daemon restart, respawned worker) means that
   *  CLI turn is over, whatever idle signal was missed. */
  handoffWorkerGeneration?: number;
  /** Main-topic placement: the latest turn that started in the session
   *  while the attempt was in progress, and when the session next went idle
   *  — persisted so a stop after a restart still finds the node's later
   *  turn (a CLI kept by a persistent backend may still be running it). */
  lastTurn?: { turnId: string; settledAt?: string };
}

/** Checkpoint for one managed Linux tmux pane. A worker has to revalidate the
 * exact route and image before using this observation to unwrap a live relay. */
export interface NativeStatusRelayWitness {
  version: 1;
  larkAppId: string;
  sessionId: string;
  bootId: string;
  route: {
    socketPath: string;
    sessionName: string;
    sessionId: string;
    paneId: string;
    serverPid: number;
    serverStartTicks: string;
  };
  relay: NativeStatusRelayImageIdentity;
}

/** Creation-time attribution for an entry rule that selected this session's Agent. */
export type SessionEntryAgentHit = (
  | { source: 'feishu-mention'; connectorId?: never }
  | { source: 'webhook'; connectorId: string }
) & {
  groupChatId?: string;
  entryAlias?: string;
  agent: import('./core/entry-agent.js').EntryAgentChoice;
  cliId: CliId;
  /** Requested opening model; null leaves selection to the CLI. */
  model: string | null;
};

export interface DeliveredPromptCatalog {
  cliId: import('./adapters/cli/types.js').CliId;
  cliSessionId: string;
  skillCatalogFingerprint?: string;
  wikiIndexFingerprint?: string;
}

export interface Session {
  /** Pins the environment overrides across continuation and daemon restarts. */
  triggerEnvDigest?: string;
  /** Canonical directory assigned to this Oncall session. */
  oncallTraceDir?: string;
  /** Canonical Oncall root at allocation, independent of subsequent bot edits. */
  oncallTraceRoot?: string;
  /** Terminal screenshots may retain operator input after a private turn finishes. */
  dutyPrivateTranscript?: boolean;
  /** Host-sticky strict launch fence; a policy edit never reopens credential exports. */
  bytecloudBrokerStrict?: true;
  /** Persisted only before the first, credential-free managed generation. */
  bytecloudBrokerColdStart?: true;
  /** Last settled fixed context for one TraeX native thread. */
  traexNativeContextReceipt?: import('./core/traex-native-context.js').TraexNativeContextReceipt;
  /** Native compaction count at opt-in or the last submitted role. The epoch
   * advances when a same-thread transcript counter resets; missing means 0.
   * boundary is a trusted native uuid/id/timestamp used to prove continuity. */
  compactRoleReceipt?: { cliId: string; nativeId?: string; count: number; epoch?: number; boundary?: string };
  nativeGoalStatusCard?: import('./core/goal-status-card.js').GoalStatusCardRecord;
  nativeGoalCardOrigin?: import('./core/goal-status-card.js').GoalStatusCardOrigin;
  sessionLifecycle?: import('./services/session-contract.js').SessionLifecycle;
  sessionContractRevision?: number;
  sessionRuntimeContract?: import('./services/session-contract-store.js').SessionContractSnapshot;
  /** 已在来源话题直投的项目结果；下次输入携带引用，不额外启动模型。 */
  reportReplyReferences?: import('./core/report-source-reply.js').ReportReplyReference[];
  /** 最近一次真人输入/停止，用于使旧委托的自动直投失效。 */
  reportReplyInputId?: string;
  /** Model-specific topic preference; does not modify the bot or native CLI defaults. */
  topicReasoningEffort?: { model: string; effort: import('./services/codex-reasoning-effort.js').CodexReasoningEffort };
  /** Backing scratch root pinned when the custom-root feature is first used.
   * Undefined on legacy/default-only rows, preserving their persisted bytes. */
  sessionTmpRoot?: string;
  sessionId: string;
  /** Rotated on every successful close and retained on resume. Cross-chat
   * follow bindings from an older lifecycle must never become active again. */
  followThreadEpoch?: string;
  /** Frozen opt-in at birth; ordinary sessions never inherit listener cleanup. */
  messageListenerAutoClose?: boolean;
  /** Frozen origin of an isolated silent listener task; never a human reply route. */
  messageListenerRun?: import('./core/message-listener-silence.js').SilentMessageListenerRun;
  /** Compatibility slot; authorization reads the binding for the exact turn below. */
  messageListenerExecution?: import('./services/message-listener-identity.js').MessageListenerExecution;
  /** Bindings for executing and queued listener inputs must coexist. */
  messageListenerExecutions?: Record<string, import('./services/message-listener-identity.js').MessageListenerExecution>;
  /** Internal target-side owner for an idempotent dispatch-launch session. */
  dispatchLaunchId?: string;
  /** Immutable model/effort selected by the public topic dispatch seam. */
  dispatchLaunchSpec?: {
    version: 1;
    targetLarkAppId: string;
    chatId: string;
    rootMessageId: string;
    requested: { model?: string; reasoningEffort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra' };
    effective: { model: string; reasoningEffort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra' };
    createdAt: string;
    expiresAt: string;
    effectiveRuntime?: {
      model: string;
      reasoningEffort?: string;
      workerGeneration: number;
      observedAt: string;
    };
  };
  /** Build fingerprint of the last fresh owned Codex App runner that became ready. */
  runnerBuildId?: string;
  chatId: string;
  chatType?: 'group' | 'p2p';
  /** Thread-scope: an actual root message id under which all replies thread.
   *  Chat-scope: the message id of the first message that started the
   *  session — kept for traceability, NOT used as the routing anchor. */
  rootMessageId: string;
  /** Conversation unit. 'thread' (default for legacy) routes by rootMessageId
   *  and replies via reply_in_thread=true. 'chat' routes by chatId and posts
   *  replies as plain chat messages. Sessions in 话题群 are normally 'thread';
   *  a webhook whose topic seed is explicitly disabled is the one topicless
   *  exception and keeps its automation session chat-scoped. */
  scope?: 'thread' | 'chat';
  /** This chat-scoped automation deliberately has no topic seed. Prevents the
   *  chat-mode conversion guard from treating chatId as a replyable message id. */
  externalTriggerTopicless?: boolean;
  /** Session created by `botmux headless`: no Lark chat is bound until an
   *  explicit publish/bind command provides one. The synthetic chat/root ids
   *  keep the existing session store and worker lifecycle reusable while every
   *  Lark-facing path can fail closed through larkTransportEnabled(). */
  headless?: {
    id: string;
    createdAt: string;
    source: 'cli';
    latestTriggerId?: string;
    lastRunAt?: string;
    /** Provenance of the latest dispatch into this headless session: the
     *  session it was dispatched from, that turn and the person behind it.
     *  Daemon-resolved from the calling process, audit-only — never part of
     *  any authorization decision, and absent when it cannot be resolved. */
    originSessionId?: string;
    originTurnId?: string;
    originOpenId?: string;
    lastPublishedAt?: string;
    lastPublishedMessageId?: string;
    boundAt?: string;
    boundChatId?: string;
    boundRootMessageId?: string;
    boundScope?: 'thread' | 'chat';
    /** A Dashboard workflow draft's clarify session: its failed turns carry
     *  the provider's error text and the screen's tail to the draft's failure
     *  panel (the only reader), until it is bound into its topic. Every other
     *  session's terminal stays as it was — no screen capture, no extra fields. */
    failureDiagnostics?: true;
  };
  /** A silent `executionPosition='new-topic'` schedule starts without a Lark
   *  root message. `routingAnchor` is the durable daemon-internal identity for
   *  that one run; the first successful `botmux send` materializes a real root
   *  and records it in the deferred-topic binding sidecar. Keeping the virtual
   *  anchor after materialization prevents this isolated session from
   *  collapsing into the ordinary chat-scope slot. */
  deferredScheduleRun?: {
    taskId: string;
    turnId: string;
    routingAnchor: string;
    topicTitle?: string;
    createdAt: string;
    /** The scheduler run this session executes; its execution-log record is
     *  rewritten if the prompt never reached the CLI. */
    runId?: string;
  };
  /** Host-written execution-ledger link; silent policy is frozen at admission. */
  scheduledRun?: {
    taskId: string;
    runId: string;
    turnId: string;
    requesterSubjectId?: string;
    silent?: boolean;
    /** App-scoped output recipients frozen by the host for this exact run. */
    resultDelivery?: import('./core/schedule-result-targets.js').ScheduleResultDelivery;
    /** Missing on pre-trigger-ledger rows; dispatch backfills it from the host execution log. */
    trigger?: 'scheduler' | 'dashboard' | 'message';
    /** Authority definition and credential grants frozen at scheduled admission. */
    replayAuthorityKey?: string;
    /** Host proof that this is an ordinary-recovery continuation, not another automatic tick. */
    recoveryOfTurnId?: string;
  };
  /** Overlapping runs plus every still-outstanding input binding. Settled history is capped separately. */
  scheduledRuns?: Record<string, NonNullable<Session['scheduledRun']>>;
  /** Missing old result routes must never downgrade to an unselected group. */
  scheduledResultRouting?: true;
  /** Turn ids whose exact run binding must survive the settled-history cap until terminal/rejection. */
  scheduledRunOutstanding?: Record<string, true>;
  /** Dedicated VC meeting consumer session identity. These sessions share the
   *  listener chat as their output route, but MUST NOT share the ordinary
   *  chat-scope routing slot (or another meeting/member's CLI context). */
  vcMeetingReceiver?: {
    listenerAppId: string;
    meetingId: string;
    memberId: string;
    memberEpoch: number;
  };
  title: string;
  /** 同步给 CLI 原生会话列表的标题；与 Dashboard 展示标题分开持久化。 */
  nativeSessionTitle?: string;
  /** Latest AI-summarized title observed from the underlying CLI (e.g. Antigravity, Claude Code, Codex). */
  cliAutoTitle?: string;
  /** Native conversation that produced cliAutoTitle and/or titleSource='cli'.
   *  Card rendering must not promote those titles after /clear, /resume or a
   *  native fork; the canonical session.title itself remains untouched. */
  cliTitleNativeSessionId?: string;
  /** Per-topic card titles for chat-scoped shared sessions (`regularGroupReplyMode: 'shared'`),
   *  keyed by Feishu topic `rootMessageId` (`om_...`). Bounded (oldest pruned). Keeps distinct
   *  topics inside one shared session from leaking an earlier topic's session-level title. */
  sharedTopicTitles?: Record<string, SharedTopicTitleEntry>;
  /** Lower bound for Dashboard request previews after a native /clear or /resume.
   * The routing queue itself spans native conversations. */
  dashboardTaskSinceMs?: number;
  /** 用户显式改名后，不再用首次话题内容覆盖原生标题。 */
  nativeSessionTitleUserDefined?: boolean;
  /** 首轮只有机器人 mention 时，等待第一条有效正文生成原生标题。 */
  nativeSessionTitleAwaitingContent?: boolean;
  /** Fingerprint of the join bootstrap, retained across configuration changes. */
  automaticTitleBootstrap?: { digest: string; length: number };
  /** Last explicit title update. Undefined means the title is the legacy initial fallback. */
  titleUpdatedAt?: string;
  /** Informational origin label for UI/debugging, not a trusted audit identity. */
  titleSource?: 'initial' | 'user' | 'agent' | 'cli' | 'dashboard' | 'system';
  status: 'active' | 'closed';
  /** Principal-lane routing/display binding. Optional while the feature is
   * staged and for legacy sessions that have not passed the migration gate. */
  principalLane?: PrincipalLaneBinding;
  /** Present only on the source row (lane 0). */
  principalLaneSource?: PrincipalLaneSourceState;
  /** Present only on a materialized shadow lane. The matching indexed sidecar
   * is re-read before on-demand hydration; this embedded copy alone is never a
   * capability to register or fork a worker. */
  principalLaneWorktree?: PrincipalLaneWorktreeProof;
  /** Crash-safe, per-lane FIFO. Only the exact head may enter this lane's
   * worker, and it is retained until that turn reaches a terminal edge. */
  principalLaneQueuedTurns?: PrincipalLaneQueuedTurn[];
  /** Pending notices are deliberately separate from the runnable FIFO. */
  principalLaneDispatchUnknownNotices?: PrincipalLaneDispatchUnknownNotice[];
  /** Terminal pre-dispatch capacity refusals, retained only until their exact
   * owner notification has been delivered. */
  principalLaneCapacityRejectionNotices?: PrincipalLaneCapacityRejectionNotice[];
  /**
   * Permanent fact that this legacy TMates session was closed locally while its
   * remote run(s) could not be cancelled by this version. Unlike the pending
   * notification below, this residual is NEVER cleared by message delivery.
   */
  legacyTMatesResidual?: {
    remoteTaskIds?: string[];
    retiredAt: string;
  };
  /**
   * Durable outbox for a locally-retired legacy TMates session. Written in the
   * SAME close transaction as status='closed'; the boot/startup notice is
   * retried until a non-empty IM message id is returned, then ONLY this field
   * is removed. `legacyTMatesResidual` remains available for idempotent closes.
   */
  legacyTMatesRetirementNotice?: {
    remoteTaskIds?: string[];
    /** R2 single-id shape, read only for migration to remoteTaskIds + residual. */
    remoteTaskId?: string;
    noticePending: true;
    retiredAt: string;
  };
  /** Legacy source could not prove its original human identity. This disables
   * only principal-lane routing; the original single-principal session remains
   * usable. */
  principalLaneDisabledReason?: 'caller_identity_unproven';
  /** Durable fail-closed marker for malformed source routing metadata. It
   * disables only principal-lane routing and keeps the legacy session usable. */
  principalLaneQuarantineReason?: 'invalid_source_display_target';
  /**
   * Crash-safe host-owned state for a human message that arrived while another
   * human's interactive turn owned this session.  The message is deliberately
   * kept outside the CLI transcript until the proposer classifies it and, for
   * advice, the exact original owner approves it.
   *
   * This record may contain only the inbound/public message envelope.  Hidden
   * CLI transcript or tool output must never be copied into it or into an
   * independently-created session.
   */
  crossPrincipalInterruptions?: CrossPrincipalInterruption[];
  /** Bounded audit trail for staged XPI messages that were made permanently
   * non-runnable when the feature was disabled. Keeping these outside the
   * active queue prevents restart/re-enable from resurrecting old work while
   * preserving an inspectable terminal reason. */
  crossPrincipalInterruptionCancellations?: CrossPrincipalInterruptionCancellation[];
  /** Bounded audit trail for human-alert delivery failures. These records are
   * deliberately separate from the XPI queue so a failed alert can never
   * resurrect or re-run the original message. */
  crossPrincipalInterruptionDeliveryAudits?: CrossPrincipalInterruptionDeliveryAudit[];
  /**
   * Narrow XPI fallback coordination for an independent child that could not
   * obtain an isolated worktree and therefore shares its source session's cwd.
   *
   * This is NOT a physical-directory mutex and does NOT cover other writers to
   * the same cwd: trigger/API sessions, scheduled tasks, document-comment
   * sessions, or Dashboard/command-created work. Those entrances need their own
   * product-level wait/reject/queue policy before they can join one common lock.
   */
  xpiSharedCwdAdmissionGroupId?: string;
  /** Stable session row that owns this narrow XPI group's durable admission lease. */
  xpiSharedCwdAdmissionCoordinatorSessionId?: string;
  /** Present only on the coordinator row. Route/principal authority has a
   * separate lifecycle and must never be released through this field. */
  xpiSharedCwdAdmissionLease?: XpiSharedCwdAdmissionLease;
  /** Crash-safe FIFO for turns admitted through an explicitly grouped XPI
   * source/child session. Items remain on their own session row. */
  xpiSharedCwdQueuedTurns?: XpiSharedCwdQueuedTurn[];
  /** Durable owner-visible terminal notices for an in-flight grouped turn whose
   * outcome became unknowable across a daemon restart. These records are not
   * runnable queue items and are removed only after the notice is delivered. */
  xpiSharedCwdDispatchUnknownNotices?: XpiSharedCwdDispatchUnknownNotice[];
  /** Recovery containment for one malformed legacy XPI row or one ambiguous
   * narrow admission group. Quarantined rows are skipped while other sessions
   * restore normally. */
  xpiSharedCwdQuarantine?: XpiSharedCwdQuarantine;
  /** Bounded notification receipts only; never authorizes execution/replay. */
  cliProgressNotices?: import('./services/cli-progress-notice.js').CliProgressNotice[];
  /** Native-consumed ordinary task eligible for one cold restart continuation. */
  deploymentContinuation?: import('./services/deployment-continuation.js').DeploymentContinuationRecord;
  /** Crash-safe bounded recovery state for an ordinary Claude/Lark logical
   * turn. Timer ownership is runtime-only; this record re-arms it on restore. */
  ordinaryTurnRecovery?: import('./services/ordinary-turn-recovery.js').OrdinaryTurnRecoveryState;
  /** One failure notice per logical turn whose ordinary recovery ended failed:
   * durable delivery state (retried until Feishu accepts it, never re-sent once
   * delivered) plus the material for the card's retry button. Bounded. */
  ordinaryRecoveryNotices?: import('./services/ordinary-recovery-notice.js').OrdinaryRecoveryNoticeRecord[];
  /** Failure cards / worker notices whose send hit a Feishu transport failure,
   * retried until delivered (bounded, pending ones only). */
  turnNotices?: import('./services/ordinary-recovery-notice.js').TurnNoticeRecord[];
  /** Never-sent durable turn notices deferred when `turnNotices` is saturated
   * with unsettled in-flight / pending-receipt rows. Drains automatically once
   * any `turnNotices` slot settles to a terminal state (bounded independently). */
  deferredTurnNotices?: import('./services/ordinary-recovery-notice.js').TurnNoticeRecord[];
  /**
   * Bounded, crash-recoverable proof that a durable-primary Inbox message
   * crossed the Remote Runner provider submission boundary. The turn id is the
   * Lark message id, so a retried Inbox claim can complete idempotently without
   * submitting the same user turn again after owner failover.
   */
  durablePrimaryInputCommits?: Array<{
    version: 1;
    turnId: string;
    workerGeneration: number;
    committedAt: string;
    dispatchAttempt?: number;
  }>;
  /** Exact closed lifecycle displaced by a primary-mode /repo switch. Persisted
   * before worker startup so a delayed or restored first checkpoint cannot
   * claim a different successor's closed lane. Absent means no takeover proof. */
  durablePrimaryPredecessor?: { sessionId: string; contractRevision: number };
  /** Confirmed settings for an exact durable Inbox task that may retry before
   * provider submission. Never itself authorizes a business-turn replay. */
  codexEffortTaskConfirmations?: import('./services/codex-effort-task-state.js').EffortTaskConfirmation[];
  /** Explicit opt-in lease for one authorization-inheriting long-running task.
   * The field name is retained for persisted-state compatibility. */
  readonlyTaskContinuation?: import('./services/readonly-task-continuation.js').ReadonlyTaskContinuationState;
  /** Dashboard 看板视图的手动放置：列 id（backlog/todo/in_progress/in_review/done）。
   *  未设置时前端按运行状态推导默认列；一旦用户拖拽过就以此为准。 */
  kanbanColumn?: string;
  /** 手动放置列的时刻（epoch ms）。之后任务状态一变，手动列就失效、按推导归列。 */
  kanbanColumnAt?: number;
  /** 看板列内手动排序位置（拖拽时取相邻卡片中点，允许小数）。 */
  kanbanPosition?: number;
  /** Dashboard 会话锁定：锁定后自动清理空闲会话时跳过；手动关闭仍允许。 */
  locked?: boolean;
  /** Dashboard「创建会话」入待办池：会话已建（群已拉、bot 已邀请）但 CLI 还没起，
   *  内容暂存在 queuedPrompt 里，停在看板「待办池」列。被激活（拖到进行中 / 点
   *  「开始」/ 群里来第一条消息）时才 forkWorker 把 queuedPrompt 当首轮发给 CLI。
   *  与 pendingRepo（等选 repo）不同——queued 会持久化，daemon 重启后仍是停起态。*/
  queued?: boolean;
  /** Durable executing-session capacity projection. Independent of the manual
   * backlog flag; exact input/reservation receipts live in the owned SQLite store. */
  executionCapacity?: import('./services/execution-capacity.js').ExecutionCapacityProjection;
  /** Receiver-authored immutable creator provenance, independently of owner/last caller. */
  creatorBirth?: import('./services/creator-birth.js').CreatorBirth;
  /** queued 会话被激活时要作为首轮发给 CLI 的原始内容（用户在弹框里写的任务）。
   *  仅 queued===true 时有意义；激活后清空。持久化以扛 daemon 重启。 */
  queuedPrompt?: string;
  /** Dashboard backlog 对应的 Codex App 可见用户原文。queuedPrompt 仍保留
   * 角色/编排包装供 legacy CLI 使用；这两个旁路字段让 daemon 重启后也能在
   * clean-input 开启时恢复相同的可见文本与隐藏上下文。激活后与 queuedPrompt
   * 一并清空。 */
  queuedCodexAppText?: string;
  queuedCodexAppMessageContext?: string;
  /** Sanitized Feishu policy refusals (`234009`/`234038`) staged alongside a
   *  queued opening so daemon restarts preserve structured refusal facts. */
  queuedAttachmentRefusals?: import('./im/lark/lark-errors.js').ResourceDownloadRefusal[];
  /** Dashboard 粘贴图片对应的本地附件。只在 queued 会话激活前持久化；路径位于
   * 当前 bot 自己的 attachments/<appId>/ bucket，可被 read-isolation 安全放行。 */
  queuedAttachments?: LarkAttachment[];
  /** Dashboard-created image files retained while the session is active so
   * the CLI can read them, then removed by session-store on close. */
  dashboardAttachments?: LarkAttachment[];
  /** Durable journal for a queued activation until the worker confirms that
   * the exact initial input crossed its adapter submission boundary. */
  queuedActivationPending?: boolean;
  /** Generation-scoped identity for the exact queued activation journal. */
  queuedActivationToken?: string;
  /** Exact execution-capacity request identity stamped when this activation is
   * bound to a live worker. Absent means legacy or intentionally untracked ACK. */
  queuedActivationCapacityRequestId?: string;
  /** Exact final worker input retained for retry. This may include a triggering
   * group reply in addition to the original dashboard backlog prompt. */
  queuedActivationInput?: CliTurnPayload;
  /** Literal raw opening retained while its activation has no submission ACK.
   * Unlike pendingRawInput, this survives daemon restart and immediate raw starts
   * that never had a pendingRepoSetup. Cleared with the activation journal. */
  queuedActivationRawInput?: string;
  queuedActivationRawTurnId?: string;
  queuedActivationTurnId?: string;
  queuedActivationDispatchAttempt?: number;
  /** Frozen resume mode for the exact journal head. Backlog activations are
   * fresh (`false`); post-history promoted successors resume (`true`). */
  queuedActivationResume?: boolean;
  /** A Claude-local slash-command rejection observed by the current worker.
   * Persisted before the activation ACK so a restart reconciles the exact head
   * instead of replaying it. The token scopes the proof to that exact journal;
   * it is cleared atomically with the activation journal. */
  queuedActivationLocalRejection?: { activationToken: string; command: string; rejectionKey: string };
  /** Durable FIFO of exact turns accepted while an activation/setup gate owns
   * the route. Entries are removed only when promoted into the tokened journal. */
  queuedActivationTail?: QueuedActivationTailEntry[];
  /** Exact scheduled turns cancelled before submission. Durable tombstones keep
   * later promotion/restart from executing them after an operator pause/delete. */
  cancelledActivationTurnIds?: string[];
  /** Display-only preparation cards still awaiting a best-effort cancelled
   * terminal PATCH. Independent of pendingRepoSetup so a crash after opening
   * settlement cannot strand a working card. Never used for execution, replay,
   * dispatch, identity, or authorization; entries must also be execution-tombstoned. */
  cancelledPreparationTurnIds?: string[];
  /** Monotonic per-session reservation cursor. Reserved synchronously before
   * async prompt materialization so completion order cannot reorder arrivals. */
  queuedActivationTailNextOrder?: number;
  /** Crash-safe pending-repo owner. Presence means picker/worktree setup must
   * be restored instead of classifying the active worker:null row as scratch. */
  pendingRepoSetup?: PendingRepoSetup;
  /**
   * 「CLI 已选定或已经空启动，但还没收到过任何真实用户轮」的一次性状态。
   *
   * `/repo <name>` / 选仓卡 / 跳过 / mid-session 切仓这几条路径会在**没有**任何
   * buffered 用户输入（pendingPrompt/attachments/follow-ups/pendingRawInput 全空）
   * 的情况下 `forkWorker(ds, '', false)` 把 CLI 拉起来待命。此时 CLI 进程活着，
   * 但它从未见过 `<botmux_routing>` / `<botmux_builtin_skills>` / `<identity>` 这套
   * 开场上下文——那套东西只由 `buildNewTopicCliInput` 产出。
   * `/cli <id>` 也只选择下一次 fork 的 CLI，本身不是业务轮，因此选择成功时同样置位。
   *
   * 没有这个标记时，下一条真实业务消息会被 worker 存活性判定成 follow-up
   * （`buildFollowUpCliInput` / `buildReforkCliInput`），开场上下文永久丢失。
   * 置位后，下一条**真实业务消息**（不含 botmux 控制命令 / 卡片回调 / raw
   * passthrough）走与普通 new topic 完全相同的构造路径，成功投递后一次性清除。
   *
   * 持久化（而非只挂内存 DaemonSession）是为了扛 daemon 重启：CLI 选择或空启动之后、
   * 首条业务消息之前重启，重启后那条消息仍必须是 opening。它同时也是「仍需 opening」
   * 与「已有真实用户历史」的判据——refork 时结合 lastCliInput 据此关掉 `--resume`，
   * 不去 resume 一个从未产生过真实轮的 CLI 会话。
   */
  initialUserTurnPending?: boolean;
  createdAt: string;
  /** Last user/bot/scheduler input that was routed into this session. */
  lastMessageAt?: string;
  /** Last input from a HUMAN sender (senderType 'user', not a peer bot)
   *  routed into this session. Unlike `lastMessageAt` it ignores bot turns
   *  and scheduled fires, so `schedule add --follow-active` can pick the
   *  topic where a person most recently spoke without being dragged along by
   *  a bot's own output. */
  lastHumanMessageAt?: string;
  /** 最近一轮的结果（已交付 / 中断 / 无最终输出），由 daemon 在轮次终态处写入。
   *  只供会话任务状态推导使用（core/session-task-status.ts）。 */
  lastTurn?: import('./core/session-task-status.js').SessionLastTurn;
  /** Turns whose `botmux send --attention` reported a blocker, keyed by turnId
   *  (bounded, newest last). Keeps that turn out of「已交付」across a daemon
   *  restart until a later auxiliary result of the same turn resolves it
   *  (core/turn-outcome.ts). */
  turnDeliveryBlocks?: Record<string, {
    /** When the blocker was sent. */
    at: number;
    messageId?: string;
    /** Exact retry that reported the blocker; absent on legacy rows. */
    dispatchAttempt?: number;
    /** Human-readable reason retained for the restored needs-you projection. */
    reason?: string;
    terminalStatus?: 'completed' | 'failed' | 'cancelled' | 'ambiguous';
    /** The auxiliary result message, or a human inbound message, that resolved it. */
    resolvedBy?: string;
    resolvedAt?: number;
    /** Human acknowledgement clears the hand but is not task-result evidence. */
    resolvedByHuman?: true;
    resultSummary?: string;
  }>;
  closedAt?: string;
  /** Set when a HUMAN closed this session explicitly (`/close`, the card's close
   *  button). Such a session is not resumed automatically when the topic gets a
   *  new message (core/topic-session-continuity.ts); cleared on reactivation. */
  userClosedAt?: string;
  /** Human-confirmed switch to a new session in the same topic, with the handoff
   *  the next session loads (core/session-rotate.ts). Cleared on reactivation. */
  rotation?: {
    id: string;
    state: 'pending' | 'confirmed';
    handoff: string;
    requestedAt: number;
    cardMessageId?: string;
    confirmedBy?: string;
    confirmedAt?: number;
  };
  /** How this session relates to an earlier closed session of the same bot in
   *  the same topic (core/topic-session-continuity.ts). Absent for a first
   *  session. Shown in `botmux observe` so a lead can tell a continued
   *  conversation from one that started over. */
  continuity?: {
    mode: 'resumed' | 'fresh-after-close' | 'fresh-requested';
    previousSessionId?: string;
    /** Why the previous session was not continued (fresh-* only). */
    reason?: string;
    at: string;
  };
  /** Owning-daemon automatic scratch cleanup, tied to this exact close. It
   * preserves existing registered jobs, never permission to admit a new turn. */
  backgroundExecutionCleanupClosedAt?: string;
  /** Explicit close invalidates registrations across a later session resume. */
  backgroundExecutionEpoch?: number;
  /** Permanent retirement after successful workspace reclamation. Written with
   * the closed row; generic resume must never reuse this conversation's cwd. */
  workspaceRetirement?: {
    operationId: string;
    workspacePath: string;
    retiredAt: string;
  };
  /** Last cumulative token usage persisted at close time. Dashboard list
   *  reads this durable snapshot without rescanning historical transcripts. */
  tokenUsage?: SessionTokenUsageSnapshot | null;
  /**
   * Restore/runtime ownership quarantine. Set when botmux cannot prove that an
   * existing external/persistent target is safe to attach or tear down, and
   * therefore deliberately keeps this row active without attaching it to the
   * daemon routing registry.
   *
   * While present, the routing registration gate reserves this row's anchor so
   * a later inbound turn cannot create a second runtime session beside a
   * possibly-live backing process. A successful registration clears it; an
   * explicit close retries authoritative teardown before closing the row.
   */
  restoreQuarantinedAt?: string;
  pid?: number;
  /** Birth identity of the worker `pid` was recorded for (durable boot-id +
   *  starttime, see core/session-worker-identity.ts). Written and cleared with
   *  `pid`; a row without it is never signalled through `pid`. */
  pidProcStart?: string;
  workingDir?: string;
  /** Keep the effective path for peer inheritance, but distinguish an automatic
   * launch from an explicit choice (even when both paths are identical). */
  workingDirSource?: 'bot-default' | 'pinned';
  webPort?: number;
  /** Agent-registered local Web preview for this session. The daemon accepts
   * only a reachable literal loopback target through the session-scoped CLI
   * capability. Browser APIs/SSE replace this internal target with a
   * same-origin path and never expose its host/port. */
  previewTarget?: import('./core/session-preview.js').SessionPreviewTarget;
  /** riff：最近一个任务 id（follow-up 血缘锚点）。持久化后 daemon 重启的下一条
   *  消息仍走 task-follow-up 延续沙箱与上下文，而非冷启新任务。 */
  riffParentTaskId?: string;
  /** Provider-neutral remote compute and native-agent lineage. Never contains credentials. */
  remoteBackendState?: RemoteRunnerBackendState;
  /** Latest generation-fenced usage confirmed by a Remote Runner provider. */
  remoteRunnerUsage?: RemoteRunnerUsageReport;
  /** Latest structured plan/TODO snapshot reported by a Remote Runner turn,
   * persisted so replica handoff restores open checklist items immediately. */
  openTodos?: import('./adapters/backend/remote-runner-protocol.js').RemoteRunnerTurnTodos;
  /** Recent active turn owners persisted for cross-replica handoff recovery so
   * a successor knows who owns an in-flight turn for active-turn steering. */
  activeTurnOwners?: Array<{
    turnId: string;
    caller: TrustedCaller;
    controller?: TrustedCaller;
    userPrompt?: string;
    recordedAtMs: number;
  }>;
  /**
   * Crash journal for an explicit Mojo remote close.
   *
   * `preparing` is persisted BEFORE the worker is asked to cancel, so a daemon
   * crash can never make an in-flight/possibly-completed cancellation look like
   * an ordinary resumable session. `prepared` means the worker proved the remote
   * session gone and a restart may finish only the durable local close. An
   * interrupted `preparing` journal is treated as `uncertain` on restore and
   * stays fenced pending explicit reconciliation; it is never auto-cancelled.
   *
   * No credential or control-plane secret is stored here.
   */
  mojoCloseJournal?: {
    phase: 'preparing' | 'prepared' | 'uncertain';
    requestId: string;
    taskId?: string;
    updatedAt: string;
    /**
     * LOCAL subtree residual reported by the prepare that proved the remote side
     * gone (see MojoLocalCloseResidual). Durable ON PURPOSE: the residual is part
     * of the close outcome, and a prepared journal replayed after a daemon
     * restart (or after a failed runtime commit) must still publish
     * `closed_with_residual` — dropping it here is how the close came to lie
     * with a plain `closed` while the containment handle stayed behind.
     */
    localResidual?: 'local_subtree_unprovable_on_platform' | 'local_subtree_boundary_unproven';
    /**
     * The EXACT verdict the worker returned for a failed prepare.
     *
     * Without it the journal collapsed two different states into one row: an
     * `uncertain` prepare (a remote session may exist and must be reconciled)
     * and an `irreversible` one (the remote side is provably gone, only the
     * local commit is outstanding). A restart then could not tell whether
     * re-cancelling was required, forbidden, or merely useless.
     */
    recovery?: 'retryable' | 'uncertain' | 'irreversible';
    /**
     * May a new write be admitted? Stored SEPARATELY from `recovery` on purpose.
     *
     * The two answers legitimately disagree: an unproven local child termination
     * is `retryable` (the irreversible remote cancel never ran, so the close may
     * be retried) while a credentialed process may still be alive, so writes must
     * stay fenced. Collapsing them into one durable field is exactly how a
     * `fenced` state got re-derived as `retryable` on restore and re-opened
     * admission on a live orphan.
     */
    admission?: 'restorable' | 'fenced';
    /**
     * Irreversible: the remote teardown already happened. A retry may only
     * re-run the LOCAL commit — issuing another cancel, or an abort that
     * re-opens admission on a dead lineage, is forbidden.
     */
    commitOnly?: boolean;
  };
  /** riff 多仓 stamp：多仓 worktree 流按用户选择顺序创建的 worktree 目录列表。
   *  仅该 stamp 存在时 riff 才做多仓推导（首仓=primary）；普通非 git 工作目录
   *  绝不扫描子目录乱带仓库。任何其它选仓路径都会清除本 stamp。 */
  riffRepoDirs?: string[];
  larkAppId?: string;
  /** Daemon-selected, app-scoped session owner. Frozen for the worker lifetime;
   *  not the current-turn sender. Absent for ownerless/foreign-bot sessions. */
  ownerOpenId?: string;       // receives owner-only replies/mentions
  /** Host-certified bot/automation creation evidence. Missing ownerOpenId alone
   *  never proves this; legacy or ambiguous sessions stay fail-closed. */
  botOrigin?: true;
  /** Host-persisted physical association version. Only explicit route/import
   * commits advance this, never a worker restart or ordinary new turn. */
  projectRouteRevision?: number;
  /** One-shot CAS token for compensating a card claim that never reaches attach. */
  projectImportClaimId?: string;
  projectImportSource?: 'relay' | 'bind' | 'adopt' | 'resume_import' | 'fork';
  /** Write-ahead recovery marker for an explicitly enabled project import.
   * Cleared only after durable outbox enqueue or a definite disabled policy. */
  projectImportPending?: boolean;
  /** 个人助理模式（bot `assistantMode`）下这个会话归属的人：决定 cwd / CLI 数据目录 /
   *  沙盒子树 / `botmux quoted|history|list` 的可见范围。daemon 在建会话时按
   *  resolveAssistantOwnerOpenId 定死，worker 生命周期内不变；非助理模式恒 undefined。
   *  与 ownerOpenId 分开：后者是「谁收 owner-only 回复」，群里可能被 @ 自动建会话时清空。 */
  assistantOwnerOpenId?: string;
  /** Optional session attribution card snapshot. Only the dedicated atomic
   * session-tag writer may create, advance, replace, or clear this field. */
  sessionTag?: SessionTagState;
  /** Best-effort human-readable chat name. Group sessions use the Lark group
   *  name when available; p2p sessions fall back to the initiating user name.
   *  An explicit empty string is a cross-chat relay tombstone: suppress identity
   *  fallback until the destination chat supplies a fresh name. */
  chatDisplayName?: string;
  /** Immutable first sender, scoped to this bot and session; a user-created thread does not inherit its task's creator. */
  creatorOpenId?: string;
  /** Lark `union_id` of the session owner. Stable across apps within a tenant
   *  (unlike `ownerOpenId`, which is app-scoped: the same Lark user has a
   *  different `open_id` in each bot's namespace). Used by cross-daemon
   *  owner-checks like `/relay --create`'s peer `migrate-to-chat`, where
   *  the leader and peer daemons see different open_ids for the same user.
   *  Optional — older sessions persisted before this field was added have
   *  it undefined; callers should fall back to ownerOpenId in that case. */
  ownerUnionId?: string;
  /** open_id of the user whose message triggered the most recent CLI turn.
   *  Equals ownerOpenId for the first turn; updates on every subsequent reply.
   *  Used by `botmux send` to address the card to the actual caller in oncall
   *  groups (where the caller is often not the session owner). */
  lastCallerOpenId?: string;
  /** The person this session's tools run as when the calling process cannot be
   *  tied to a live turn (a background job, a detached script, a turn nobody
   *  started): the latest person a turn ran as. Unset means the bot owner. */
  identityPrincipalOpenId?: string;
  /** Chat-scope quote chain (普通群): the latest inbound message this turn is
   *  responding to. `botmux send` quotes it by default so replies render
   *  Lark's 引用 chain. Updated on every inbound message routed into the
   *  session. */
  quoteTargetId?: string;
  /** Bounded durable per-turn authority registry for explicit VC IM turns.
   * `quoteTargetId` remains the latest UI reply target and is never authority
   * for a queued/running turn. */
  vcMeetingImTurnOrigins?: Record<string, VcMeetingImTurnOrigin>;
  /**
   * Chat-scope reply-thread aliases. In `/reply-mode topic`, a regular-group
   * @mention can ask the SAME chat-scope session/worker to answer inside the
   * @message's Lark thread. Later replies in that thread are folded back to this
   * chat session when their rootMessageId is listed here.
   */
  replyThreadAliases?: { [rootMessageId: string]: { createdAt: string; lastUsedAt: string } };
  /**
   * Current turn's reply destination for chat-scope topic aliases. `turnId` is
   * the inbound message_id that opened/updated this turn, preventing a stale
   * topic target from being confused with a later group-top-level turn.
   * `quoteOnly` means the reply should quote the target message via
   * replyMessage(..., replyInThread=false) instead of creating a Lark thread.
   * Used by substitute-mode mentions so avatar-style replies stay flat.
   */
  currentReplyTarget?: { rootMessageId: string; turnId: string; updatedAt: string; quoteOnly?: boolean; substitute?: boolean };
  /**
   * Per-turn reply targets keyed by turnId (the inbound message_id that opened
   * the turn). currentReplyTarget above only remembers the LATEST turn — when
   * turns queue up (e.g. two substitute triggers, or a trigger while the CLI is
   * busy) the earlier turn must retain both its routing anchor and sender.
   * `botmux send` and the daemon resolve the executing turn against this map
   * first. Bounded (oldest pruned); an evicted turn may use legacy fields only
   * when their turnId still exactly matches, otherwise it fails closed.
   */
  replyTargets?: Record<string, ReplyTargetEntry>;
  /**
   * High-water mark: the latest `updatedAt` of any `replyTargets` entry ever
   * pruned by the bounded-map eviction. `botmux send`'s --mention-back
   * ambiguity gate treats a turn window as incomplete (→ force an explicit
   * --mention) when this watermark reaches into the turn's window, since a
   * pruned sibling could have carried an unseen counterpart. Lets a busy
   * message flood stay bounded without silently under-counting participants.
   *
   * This stays a plain ISO string so older daemon/CLI readers keep parsing it
   * (a persisted object would make their `Date.parse` fail and disable the
   * fail-closed window guard). Exact admission times of pruned turns live in
   * the separate {@link Session.replyTargetsEvictedAt} map.
   */
  replyTargetsPrunedThrough?: string;
  /**
   * Exact admission time (`replyTargets` `updatedAt`, ISO) of turns evicted by
   * bounded pruning, turnId -> time. New code uses this to bound a late terminal
   * receipt's same-position final to the turn's own admission after its
   * `replyTargets` entry is gone. Older readers ignore the unknown field.
   */
  replyTargetsEvictedAt?: Record<string, string>;
  /**
   * Daemon-side mirror of the worker's live built-in CronCreate
   * taskId → create-time Lark turnId map (synced from the worker, which
   * persists its own copy). The distinct non-null turnIds here are EXEMPT
   * from replyTargets eviction so a scheduled fire still routes into the
   * topic its task was created in even after 32+ newer turns (or a daemon
   * restart). Local-terminal-created tasks carry turnId null and pin nothing.
   */
  cronTaskReplyAnchors?: Record<string, { turnId: string | null; createdAtMs: number }>;
  /**
   * Originating IM turns currently yielded on an Antigravity one-shot
   * `schedule(DurationSeconds)` timer (`outputDisposition: 'scheduled_wait'`).
   * Persisted so a daemon restart keeps the exact origin `(turnId, dispatchAttempt)`
   * binding when the anchored `scheduled-*` wakeup, explicit final, or
   * cancellation arrives in a later generation. Bounded to 64 entries.
   */
  scheduledWaitTurns?: Record<string, { dispatchAttempt?: number; updatedAtMs: number }>;
  /**
   * Durable receiver acknowledgement keyed by the exact inbound Lark
   * message_id. A receipt is written only after the worker has committed that
   * turn to its CLI input queue (or an adopt backend accepted the write).
   * Dispatch acceptance requires the current worker generation. Historical
   * report attribution may use the same receipt together with a current signed
   * kickoff; this never authenticates a worker from an earlier generation.
   */
  dispatchInputReceipts?: Record<string, {
    rootMessageId: string;
    committedAt: string;
    workerGeneration: number;
    dispatchAttempt?: number;
  }>;
  /** Rootless Super-Agent 合成回合的精确 Worker commit（无 Lark root 回退）。 */
  superAgentInputReceipts?: Record<string, {
    committedAt: string;
    workerGeneration: number;
    dispatchAttempt?: number;
  }>;
  /**
   * Set when this session executes a bot-handed workflow node (design
   * 2026-11-03 §4.2): written by this bot's daemon only after the inbound
   * handoff matched a host-signed workflow binding (or, for the main bot's own
   * nodes, by the orchestrating daemon itself). Suppresses the workflow
   * discovery hint and skill family; carries the handoff the session reports
   * back to. A retry handoff into the same topic replaces it.
   */
  workflowNode?: WorkflowNodeSessionMarker;
  /** Monotonic worker lifetime for this session. Persisted before worker IPC is
   * accepted so daemon restarts and replacement workers invalidate receipts
   * emitted by an earlier lifetime. */
  workerGeneration?: number;
  /** Random revocation epoch for the read-only terminal link embedded in the
   * live Lark card. Stable across worker replacement, rotated when a closed
   * session is resumed so an old card never regains access to a new lifecycle. */
  terminalCardEpoch?: string;
  /** True once a substitute-mode control card has been DM'd to the owner(s). Persisted to avoid re-sends on worker restart or daemon recovery. */
  substituteControlCardSent?: boolean;
  /** Dedicated read-only substitute session launch contract. Never inferred for
   * an existing unrestricted session. */
  substituteReadOnly?: import('./core/substitute-mode-policy.js').SubstituteReadOnlySessionMarker;
  /** This session holds visitors under the guarded tool policy: its CLI was
   * launched with the visitor guard, and must be on every later launch. */
  guestGuard?: import('./core/substitute-mode-policy.js').SubstituteReadOnlySessionMarker;
  /** Frozen six-category tool manifest and administrator extensions for this
   * restricted session; live bots.json edits never mutate a running pane. */
  readOnlyTools?: import('./core/read-only-tool-options.js').ReadOnlyToolOptions;
  readOnlyExtensions?: import('./core/read-only-tool-options.js').ReadOnlyExtensionConfig[];
  /** Persisted internal routing lane for a global personal-substitute process.
   * Never use this virtual anchor as a Lark reply/send destination. */
  personalSubstituteSessionLane?: import('./core/personal-substitute-session-lane.js').PersonalSubstituteSessionLane;
  /** Generic Bot read-only-tools privilege lane. Unlike Session.ownerOpenId it
   * is process-routing authority and is never reused as a sender identity. */
  readOnlySessionLane?: import('./core/bot-read-only-admission.js').ReadOnlySessionLane;
  /** Restricted substitute sessions freeze transcript delivery: replyAsOwner
   * must not bypass its bridge, and read-only mode cannot invoke botmux send
   * once Bash is denied. */
  substituteTranscriptDelivery?: boolean;
  /** Session created for owner-identity substitute replies. Missing per-turn
   * owner policy in this session is unknown and must fail closed. */
  substituteOwnerSession?: boolean;
  /** Personal twin thread: never publish live Bot UI before turn admission. */
  substitutePersonalSession?: true;
  /** Authenticated personal-bridge origin. Bot chat metadata and message
   * reactions are unavailable when the selected Bot is not in the chat. */
  substitutePersonalBridge?: true;
  /** Its latest questions whose owner was told they went unanswered. */
  substituteToldTurnIds?: string[];
  /** At least one admitted turn came from direct user-token group polling.
   * Durable independently of bounded per-turn replyTargets eviction. */
  nativeGroupSubstitute?: true;
  /** Owner identity for direct user-token reads, retained after per-turn maps
   * evict their oldest entries. */
  nativeGroupOwnerOpenId?: string;
  /** Bounded exact destination captured at inbound turn start. Codex App copies
   * this into its durable dispatch ledger after any intervening awaits. */
  turnReplyContexts?: Record<string, FrozenSessionReplyContext>;
  /** Accepted silent-turn rechecks by fixed continuation id. `pending` means
   * the source turn must not settle as deliberate silence yet; terminal states
   * distinguish a silent recheck, an answered one and a failed one. Bounded to
   * 64 newest entries and persisted with the owning session for replay/restart. */
  silentRecheckTurns?: Record<string, {
    sourceTurnId: string;
    state: 'pending' | 'silent' | 'answered' | 'failed' | 'cancelled';
    at: number;
  }>;
  /**
   * 文档评论入口（/watch-comment / /subscribe-lark-doc）：当本会话「当前这一轮」由飞书文档评论
   * 触发时，`botmux send` 的用户可见回复要回到该文档评论（而非飞书）。因 botmux
   * send 跑在独立 CLI 子进程、只能从磁盘读会话态，故把每轮的回评论落点按 turnId
   * 持久化在这里。per-turn map 避免并发评论串线（A 轮还在跑、B 轮到达不会覆盖 A 的
   * 落点）。botmux send 用 `BOTMUX_TURN_ID` 取自己那轮的 target；turn 结束后由
   * deliverFinalOutput / botmux send 成功路径清理对应 entry。
   */
  docCommentTargets?: Record<string, { fileToken: string; fileType: string; commentId: string; replyToName?: string; replyToOpenId?: string; turnId: string; replyId?: string; reactionId?: string; reactionType?: string; reactionIdentity?: 'tenant' | 'user' }>;
  /** Latest quote-target sender. Kept for UI/legacy compatibility; turn-bound
   * `replyTargets[turnId].senderOpenId` is authoritative for --mention-back. */
  quoteTargetSenderOpenId?: string;
  /** Whether the quote-target sender is a bot (vs a human) — drives the
   *  @ hard-gate's context-aware error text. */
  quoteTargetSenderIsBot?: boolean;
  /** Connector-owned lifecycle, scoped to the exact committed handoff. */
  handoffLiveCard?: {
    turnId: string; sequence: number; title?: string; closed?: boolean; resultMessageId?: string;
    /** Identity captured on first completion; retries must never capture a replacement. */
    closedCard?: { messageId?: string; nonce?: string; removed?: true };
    /** A successful explicit /card after completion may keep this exact card live. */
    manualCard?: { messageId: string; nonce: string };
  };
  /** Exact trigger turns with hidden thinking, persisted for restore and late transcript events. */
  hiddenThinkingTurns?: string[];
  /** Persisted streaming-card state — allows the existing card to be PATCHed
   *  (rather than a fresh POST) after daemon restart. */
  streamCardId?: string;
  /** Durable group-join card intent, retained from before the first POST until
   *  its terminal PATCH is confirmed. messageId may still be unknown. */
  pendingGroupJoinStatusCard?: {
    turnId: string;
    /** Caller-owned Feishu idempotency key; absent only on legacy receipts. */
    uuid?: string;
    messageId?: string;
    customBody?: string;
    outcome?: 'completed' | 'incomplete';
  };
  streamCardNonce?: string;
  /** Provenance that the named card was published only to this personal-substitute
   * owner DM, never inferred from the current turn alone. Normally this is the
   * committed live card; without a compatible per-turn backfill target it may be
   * retained after replacement as an orphan recall fence until withdrawal. */
  ownerDmStreamCard?: {
    messageId: string;
    turnId: string;
    ownerOpenId: string;
    nonce?: string;
  };
  /** Stable visible destination of the persisted live streaming card. */
  streamCardReplyTargetKey?: string;
  /** Legacy field kept for migrating sessions persisted before displayMode was added. */
  streamExpanded?: boolean;
  /** Card body display mode — 'hidden' | 'screenshot'. */
  displayMode?: DisplayMode;
  /** Whether the streaming card's terminal-key grid is expanded (persisted). */
  streamKeysPanelOpen?: boolean;
  /** Shared initial state of the native More Actions panel on live cards. */
  streamMoreActionsPinned?: boolean;
  codexAppFollowUpMode?: { mode: 'steer' | 'queue'; revision: number };
  /** Latest uploaded screenshot image_key, persisted so card can re-render after restart. */
  currentImageKey?: string;
  currentTurnTitle?: string;
  usageLimit?: CliUsageLimitState;
  /** 最近的原生限额拒绝及首次截止时间，用于恢复时识别旧终端残留的提示 */
  antigravityQuotaHistory?: readonly CliUsageLimitState[];
  /** Single-source Antigravity recovery cursor (`lastConfirmed` + `recoveredEpisodeKey`),
   *  persisted so reader-gap retention and tombstones survive restarts deterministically. */
  antigravityQuotaCursor?: import('./services/antigravity-quota-state.js').AntigravityQuotaRecoveryCursor;
  /** Native Antigravity episode keys already settled by account rotation (bounded FIFO, max 32). */
  consumedAntigravityQuotaKeys?: readonly string[];
  /** Model fallback in effect. Persisted alongside usageLimit because the
   *  worker's baseline cursors to EOF after a restart — the switch record is
   *  already history by then and would never be drained again. */
  modelFallback?: ModelFallbackState;
  lastUserPrompt?: string;
  lastCliInput?: string;
  /** Whether lastCliInput was built as a slim follow-up and therefore needs
   *  its declarations restored at a cold fork. */
  lastCliInputIsFollowUp?: true;
  /** Per-turn hook envelope stripped from lastCliInput in hook mode, retained for lossless retry/replay. */
  lastHookEnvelope?: string;
  /** Exact dispatch turn that owns lastCliInput; absent inputs cannot be replayed automatically. */
  lastCliInputTurnId?: string;
  /** Reply still eligible for an editable next step before this silent fire took over the replay input. */
  silentScheduleNextStep?: { replyTurnId: string; replyStartedAt?: number; scheduledTurnId: string; at: number; since: number };
  /** Recent replies superseded by terminal input or a non-quiet scheduled turn. */
  nextStepRevocations?: { revision: number; replyIds: string[] };
  /** Structured companion for lastCliInput so retry_last_task can preserve a
   * clean Codex App turn. The legacy string remains authoritative fallback. */
  lastCodexAppInput?: CodexAppTurnInput;
  /** Attachments paired with lastCliInputTurnId; retained for exact failure recovery and quota handoff. */
  lastAttachments?: LarkAttachment[];
  /** Qoder native-vision paths paired with lastCliInputTurnId. Some follow-up
   *  records carry only localImages (no attachments); retry/replay must preserve
   *  these so image blocks are not silently dropped. */
  lastLocalImages?: string[];
  /** 最近一个失败或被中断的 turn 的记录，供 /retry 命令重注入。
   *  在 onTurnTerminal 回调中记录（failed/ambiguous），不随新 turn 注入清除——
   *  只被更新的失败 turn 覆盖。 */
  lastFailedTurn?: FailedTurnRecord;
  /** The latest failure card posted to the chat, and the turn it reports.
   *  A turn that re-sends that failed input reuses the card when it fails
   *  the same way (services/failed-turn-rewind.ts). */
  lastFailureCard?: { turnId: string; messageId: string };
  /** Bounded FIFO of turnIds whose legacy failure card was durably delivered
   *  (max 64). Survives single-slot `lastFailureCard` overwrites and daemon
   *  restarts so cross-process replay of an earlier interrupted turn does not
   *  re-send its reminder. */
  deliveredFailureCardTurnIds?: string[];
  /** Bounded FIFO of turnIds whose legacy failure card had a commit-unknown
   *  send whose Feishu UUID de-duplication window later closed (max 64).
   *  Prevents subsequent replays or outbox compaction from starting a fresh
   *  send that could post a duplicate card. */
  uncertainFailureCardTurnIds?: string[];
  /** A failed input that was cut from the transcript and re-sent (alone or
   *  ahead of a newer input) as `turnId`. While that turn keeps failing
   *  without output, the chain's one card is updated in place with the count
   *  instead of a new card per failure. */
  failedTurnRewindChain?: {
    turnId: string;
    /** The failed turn the chain started from: a retry or continuation aimed
     *  at it may re-send what the chain carries now. */
    originTurnId: string;
    /** Consecutive failures of this input before `turnId` (the first is 1). */
    failures: number;
    cardMessageId?: string;
  };
  /** Exact automatic recovery turn and its original, daemon-authenticated principal. */
  failedTurnRecovery?: {
    resultId?: string;
    /** Canonical recovery turn shared by all provider continuations. */
    recoveryLogicalTurnId?: string;
    /** Zero-based provider continuation; absent means the initial recovery. */
    recoveryAttempt?: number;
    originalTurnId: string;
    turnId: string;
    caller: TrustedCaller;
    scheduleReplay?: true;
  };
  /** Crash-safe Codex App accepted/prepared FIFO; daemon is the sole writer. */
  codexAppDispatchLedger?: CodexAppDispatchLedgerEntry[];
  /** Cumulative ACK boundary retained until a fresh runner retires the generation. */
  codexAppGenerationCommits?: CodexAppGenerationCommit[];
  /** Display-only successful settlements, committed with the dispatch ledger. */
  codexAppCotCompletions?: Array<{ turnKey: string; nativeSessionId: string; targetKey: string }>;
  /** Default local project whiteboard bound to this session when the optional whiteboard feature is enabled. */
  whiteboardId?: string;
  /** CLI-native resume id when it differs from botmux's sessionId (for example Codex thread id). */
  cliSessionId?: string;
  /** Latest Skill/Wiki prompt catalog confirmed delivered to this exact native conversation.
   * Worker submission boundaries own updates; identity mismatches fail closed on resume. */
  deliveredPromptCatalog?: DeliveredPromptCatalog;
  /** Worker-proven local Codex identity; absent on historical sessions. */
  codexCleanupTarget?: { threadId: string; codexHome: string; codexBin: string };
  /** Written before archive RPC; retained on uncertain failures for safe recovery. */
  codexCleanupArchive?: { threadId: string; state: 'pending' | 'archived'; release?: import('./services/codex-cleanup-release.js').CodexCleanupRelease };
  /**
   * A validated endpoint for an already-running Codex App Server that this
   * session is allowed to attach to. It is frozen with the session rather than
   * reread from live bot config so a later bot-level endpoint change can never
   * redirect an existing conversation to another App Server.
   *
   * Only valid together with `cliId === 'codex'` and a pre-existing
   * `cliSessionId`; worker startup turns this into
   * `codex --remote <endpoint> resume <cliSessionId>`. This is intentionally
   * separate from `codexRpcInput`: BotMux does not own or write JSON-RPC input
   * to this external server.
   */
  existingAppServerEndpoint?: string;
  /**
   * Stable local shared-server descriptor for non-Codex external shared servers
   * (e.g. Antigravity `agy server` / `agy remote-control` discovered via
   * `cli-server.json`). Dynamic port and CSRF token are never persisted here.
   */
  sharedServer?: import('./core/existing-app-server.js').SharedServerBinding;
  /** Frozen at ordinary-topic creation for Antigravity `existingAppServer.newTopics: "create"`;
   *  input stays in the activation journal until `CreateConversation` commits and binds `sharedServer`. */
  antigravitySharedOpening?: {
    serverFile: string;
    home?: string;
    cwd?: string;
    title?: string;
    projectRouteRevision?: number;
    phase?: 'creating' | 'created';
    conversationId?: string;
    pendingDefaults?: Pick<Session, 'model' | 'reasoningEffort'>;
  };
  /** Frozen at ordinary-topic creation; input stays in the activation journal. */
  sharedThreadOpening?: {
    endpoint: string;
    sourceThreadId?: string;
    sourceLastTurnId?: string;
    cwd?: string;
    title?: string;
    projectRouteRevision?: number;
    phase?: 'creating' | 'created';
    threadId?: string;
    pendingDefaults?: Pick<Session, 'model' | 'reasoningEffort'>;
  };
  /** Provenance: the botmux sessionId this session was forked from (`/fork`).
   *  Purely informational — surfaced in UI/pickers so a fork is distinguishable
   *  from its parent. Does not affect routing or lifecycle. */
  forkedFrom?: string;
  /** Child botmux session ids created from this session through `/fork <task>`.
   *  Used only for lineage display; routing and lifecycle stay independent. */
  forkChildSessionIds?: string[];
  /** Original task text for a fork hosted in a topic-group sub-topic. */
  forkTaskText?: string;
  /** Latest parent-topic fork panel message. The panel is re-posted at the
   *  bottom after each fork so it remains visible. */
  forkPanelCardId?: string;
  /** Lark topic id (`omt_...`) for deep links. Session routing still uses the
   *  topic root message id (`om_...`). */
  larkThreadId?: string;
  /** One-shot fork intent for the child's FIRST spawn: resume `cliSessionId`
   *  (the source's CLI-native transcript) but write forward into a new CLI-minted
   *  id via the native fork primitive (Claude `--fork-session` / `codex fork`).
   *  The worker clears it after the fork spawns and persists the child's own new
   *  `cliSessionId`, so later re-forks resume the child's transcript normally. */
  pendingForkSession?: boolean;
  /** One-shot explicit `/adopt` resume-import target (`cliSessionId`) awaiting
   *  exact migration from the shared Antigravity store into an already-isolated
   *  topic store. Cleared once the imported worker is ready or confirms the id
   *  so ordinary isolated DB loss still fails closed. */
  pendingSharedResumeImport?: string;
  /** Replacement worker generation authorized to consume the shared import.
   *  Undefined while the fork is deferred, so the previous worker cannot clear
   *  or overwrite the newly selected native target with a late receipt. */
  pendingSharedResumeImportGeneration?: number;
  /** Import fields captured before the pending target was committed. Unlike a
   * process-local rollback closure, this snapshot survives daemon restart and
   * lets the final prepared-fork settle a changed/missing target safely. */
  pendingSharedResumeImportPrevious?: {
    /** Check the selected history root again if admission is deferred or restored. Not a launch setting. */
    selectedCodexHistoryHome?: string | null;
    workingDir: string;
    cliSessionId?: string;
    cliConfigDir?: string;
    adoptedFrom?: Session['adoptedFrom'];
    title: string;
    projectRouteRevision?: number;
    projectImportSource?: 'relay' | 'bind' | 'adopt' | 'resume_import' | 'fork';
    pendingSharedResumeImport?: string;
    pendingSharedResumeImportGeneration?: number;
    pendingForkSession?: boolean;
    projectImportPending?: boolean;
    /** A persisted opening marks the new snapshot shape. Its presence tells
     * rollback to restore this whole group explicitly, including undefined
     * fields whose keys disappear during the SQLite JSON round trip. Legacy
     * snapshots without an opening keep their previous field semantics. */
    antigravitySharedOpening?: Session['antigravitySharedOpening'];
    sharedServer?: Session['sharedServer'];
    lastTurn?: Session['lastTurn'];
    lastHumanMessageAt?: Session['lastHumanMessageAt'];
    hasHistory: boolean;
  };
  /**
   * Set true when the idle-worker sweeper suspends this session over the per-bot
   * live cap: the worker AND the backing tmux/herdr/zellij/zmx session (+ CLI) were
   * intentionally killed to reclaim memory, but the session stays `active` and
   * cold-resumes from its on-disk transcript on the next message. Since the
   * host-reboot fix, NO managed session (suspended or not) is auto-closed just
   * because its backing probes 'missing' — a resumable transcript is always kept
   * (see restoreActiveSessions / isSessionStopped). This marker is therefore no
   * longer a close-guard; it stays as the authoritative "deliberately parked,
   * expect no worker/pane" signal that drives the `dormant` status label and
   * skips redundant liveness probes. Cleared once a live worker is re-established.
   */
  suspendedColdResume?: boolean;
  /** CLI used to spawn this session, frozen at creation so bot-level CLI edits only affect new sessions. */
  cliId?: import('./adapters/cli/types.js').CliId;
  /** Set at creation or by an explicit bulk update; historical absence means default. */
  promptInjection?: 'default' | 'none';
  /** Explicit bulk update; the current mode stays in force until a cold boundary. */
  promptInjectionUpdate?: {
    id: string;
    mode: 'default' | 'none';
    state: 'pending' | 'retiring' | 'restarting' | 'applied' | 'failed';
    resume: boolean;
    error?: string;
  };
  /** Migration-only fallback for a persistent pane launched before
   * BOTMUX_REPLY_DELIVERY existed. The first post-upgrade fork resolves and
   * persists this value once; later forks MUST NOT recompute it from live bot
   * config. A CLI switch invalidates it. Fresh panes use their environment
   * snapshot instead, so this is not the current launch-delivery source of truth. */
  replyDeliveryLegacy?: { cliId: CliId; mode: 'send' | 'transcript' };
  /** Bot-owned /cli selection, authoritative when present. */
  cliLaunchSnapshot?: SessionCliLaunchSnapshotV1;
  entryAgentHit?: SessionEntryAgentHit;
  /** Durable account-directory routing, independent of the live bot defaults. */
  cliInstanceBinding?: import('./services/codex-instance-pool.js').SessionCliInstanceBindingV1;
  /** Host-managed Antigravity account alias active when this session's `agy` spawned. */
  antigravityAccountId?: string;
  creationSource?: import('./services/codex-instance-pool.js').SessionCreationSource;
  /** Concrete CLI distribution frozen with cliId. New sessions carry this
   * structured snapshot while cliPathOverride remains shadow-written for
   * downgrade compatibility with older botmux builds. */
  cliRuntime?: import('./adapters/cli/runtime.js').CliRuntimeSnapshot;
  /** Optional CLI binary override frozen with `cliId`; used when no wrapper launcher is set. */
  cliPathOverride?: string;
  /** CLI config profile dir frozen with `cliId` (Claude: CLAUDE_CONFIG_DIR; Codex: CODEX_HOME).
   *  Frozen so a resume reads the transcript from the dir the CLI actually wrote,
   *  even after the bot's `cliConfigDir` changes. Absent = the CLI's default. */
  codexProfile?: string | null;
  codexProfileHome?: string;
  cliConfigDir?: string;
  /** Optional wrapper launcher frozen at creation, e.g. `ttadk codex` or `aiden x claude`. */
  wrapperCli?: string;
  /** Optional first-class launch mode frozen at creation, e.g. Forge x TraeX. */
  cliLaunchMode?: CliLaunchMode;
  /**
   * The model this session was last LAUNCHED with — a record, not the launch
   * source of truth. Sessions used to freeze the bot's model here at creation,
   * which made a long-running session ignore the model configured in the
   * dashboard forever; the model is now resolved from the live bot config on
   * every spawn (see resolveSessionLaunchModel) and stamped back here.
   *
   * Only ever READ when the session is pinned to a CLI the bot no longer runs
   * (rule 3), where the live model belongs to a different CLI — never while the
   * live config applies, which is what keeps a config change effective.
   */
  model?: string;
  /** Confirmed native Codex selection and the launch baseline used to detect it.
   * Separate from model so inherited defaults and one-shot choices stay live. */
  codexModelSelection?: import('./services/codex-model-selection.js').CodexModelSelection;
  /** Persist only the initial exclusion decision, never the matching prompt. */
  codexRouteExcluded?: boolean;
  codexRoutedPinAt?: string;
  codexRouteTaskId?: string;
  /** Explicit user choice; never populated from inherited bot defaults (#773). */
  modelPin?: import('./core/model-pin.js').ModelPin;
  /** Retained Auto-model selection for the exact native conversation. */
  traexAutoModelRuntime?: import('./services/traex-auto-model.js').TraexAutoModelRuntimeState;
  /** Step of the bot's quota fallback chain this session moved to. Its model
   * outranks every other launch-model source while its CLI is the session's. */
  quotaFallback?: import('./services/quota-fallback-chain.js').QuotaFallbackSessionState;
  /** Group defaults at topic creation; absent on legacy sessions. */
  groupDefaultModels?: import('./core/group-default-models.js').GroupDefaultModels;
  /** Optional reasoning effort frozen at creation (per-turn API override).
   *  Meaningful for codex/codex-app/traex/grok; injected by adapters at spawn. */
  reasoningEffort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra';
  /** Claude Code Advisor picked on the live card for this session only
   *  (services/claude-advisor-session.ts). Absent ⇒ Claude Code's own default. */
  claudeAdvisor?: import('./services/claude-advisor-session.js').ClaudeAdvisorChoice;
  /** What the CLI process the worker last started for this session carried
   *  (`default` | `off` | `on:<model>`), as the worker reported it. A reattach
   *  keeps it: the live process did not restart. Absent ⇒ `default`. */
  claudeAdvisorLaunch?: string;
  /** Latest explicit Qoder-only effort intent. Kept separate from the Codex
   * fields so auto/none/ultracode survive deferred application and relaunch
   * without leaking into other CLIs. Model binding follows the selected target. */
  qoderEffortIntent?: {
    effort: import('./services/qoder-model-catalog.js').QoderReasoningEffort;
    model?: string;
  };
  /** Latest explicit Qoder permission mode (`default` | `acceptEdits` | `auto` | `dontAsk` | `yolo`).
   *  Persisted across restarts/crash recoveries (subject to `disableCliBypass`, which blocks `yolo`). */
  qoderMode?: import('./services/qoder-acp.js').QoderAcpModeId;
  /** Qoder startup permission mode actually adopted by this session's last fork/
   *  respawn, persisted so a daemon restart (which loses in-memory initConfig)
   *  does not reset a CLI-pinned session to legacy yolo. Distinct from qoderMode
   *  (runtime /mode override). */
  qoderStartupMode?: import('./services/qoder-permission-mode.js').QoderPermissionMode;
  /** Monotonic counter backing {@link qoderStartupModeIntents} ids. Persisted so
   *  intent identities stay ordered and unique across a daemon restart. */
  qoderStartupIntentSeq?: number;
  /** Seq of the adoption that last advanced {@link qoderStartupMode}; a stale
   *  late receipt for an older intent must not downgrade the confirmed mode. */
  qoderStartupConfirmedSeq?: number;
  /** All outstanding Qoder startup intents (staged but not yet settled by a real
   *  delivery receipt or a definitive pre-send abort). Multiple overlapping
   *  adoptions are kept independently: settling one token never erases another.
   *  Recovery resolves the strictest of the confirmed mode and every intent. */
  qoderStartupModeIntents?: Array<{
    id: number;
    mode: import('./services/qoder-permission-mode.js').QoderPermissionMode | null;
  }>;
  /** Last explicit preference edit, only recorded while terminal writeback is enabled. */
  terminalEffortPreferenceEdit?: { atMs: number; source: 'explicit' | 'terminal'; requestedAtMs?: number; enableEpoch?: number; nativeSessionId?: string; nativeModel?: string; nativeEffort?: string; nativeSnapshotHash?: string };
  /** Codex service tier frozen at session creation; legacy missing means inherit. */
  serviceTier?: CodexServiceTierPreference;
  /** Per-session opt-in idle auto-compaction (core/idle-auto-compact.ts).
   *  Absent / enabled=false = off (the default). `idleSince` / `handledIdleSince`
   *  are the persisted idle-stretch bookkeeping that lets the timer survive a
   *  daemon restart; only written while the feature is on. */
  idleAutoCompact?: import('./core/idle-auto-compact.js').IdleAutoCompactSetting;
  /** A compaction status card this daemon posted and has not settled yet
   *  (core/compact-status.ts). Persisted on purpose: the card lives in the IM
   *  topic, so a daemon that restarts mid-compaction must still be able to
   *  close it instead of leaving it on "compacting" forever. The message id
   *  is filled in once the post resolves. */
  pendingCompactStatus?: {
    /** The topic the status card belongs to. */
    anchor: string;
    larkAppId: string;
    /** The passthrough turn that carried the `/compact`, when there was one. */
    turnId?: string;
    startedAtMs: number;
    /** Absolute deadline after which the status must be closed as interrupted. */
    deadlineMs: number;
    /** The IM message id of the posted card, once it is known. */
    messageId?: string;
  };
  /** Per-session opt-in 缓存过期自动压缩 (Kimi Code only): when Kimi's "cache
   *  expired" menu parks a turn, press "Compact and continue" instead of
   *  raising the stuck card. Absent = off. See core/kimi-cache-expiry.ts. */
  kimiCacheExpiryAutoCompact?: { enabled: boolean };
  /** Optional TraeX backend variant frozen when this session first launches.
   * Missing preserves the historical inherit-from-TraeX-global behavior. */
  modelBackendVariant?: 'standard' | 'max';
  /**
   * True once `cliId`/`cliPathOverride`/`wrapperCli`/`cliLaunchMode` have been frozen for
   * this session (see `sessionAgentConfig`). Gates the one-time freeze so it runs
   * exactly once — on a fresh start, or on the first resume of a session created
   * before these fields existed (back-filling the still-missing ones from the live
   * bot config). The marker disambiguates "legacy, never frozen" from "frozen as
   * no-wrapper", so a genuinely wrapper-less session never inherits a wrapper the
   * bot gains later.
   */
  agentFrozen?: boolean;
  /**
   * mojo backend only. The control-plane identity frozen at session creation:
   * where it executes (cloud vs host), which endpoint / PPE profile, and which
   * workspace / agent it is routed to. See MOJO_IDENTITY_KEYS.
   *
   * Frozen for the same reason as `cliId`/`wrapperCli`: a live bot edit must not
   * retroactively move an EXISTING session between execution modes or tenants. A
   * cold resume would otherwise continue — or a `/close` would cancel — against a
   * different endpoint than the one that created the remote session.
   *
   * Credentials are deliberately excluded so a rotated JWT still takes effect and
   * no plaintext token is persisted here; only the endpoint/tenant/profile shape
   * is pinned.
   */
  mojoIdentity?: MojoSessionIdentity;
  /**
   * mojo backend only. Marks an identity frozen by a build whose double-unset
   * default is HOST execution. An identity without this flag and without an
   * explicit `localDaemon` key was frozen when double-unset still meant the
   * cloud sandbox — resuming it under the new default would silently flip the
   * session cloud→host, the exact transition the freeze exists to prevent, so
   * sessionMojoConfig pins those legacy rows to `localDaemon: false` instead.
   */
  mojoIdentityHostDefault?: boolean;
  /**
   * mojo backend only. Queues the user-visible "this session is pinned to the
   * legacy sandbox behaviour — close and reopen" notice (see the localDaemon
   * pin in sessionMojoConfig). Same tri-state protocol as
   * mojoQuarantineNoticePending: `true` = queued, `false` = delivered,
   * `undefined` = never queued.
   */
  mojoLegacyPinNoticePending?: boolean;
  /**
   * mojo backend only. A remote session id that can no longer be trusted: it was
   * created before `mojoIdentity` existed, so nothing records WHICH control plane
   * holds it.
   *
   * Preserved rather than deleted so the id survives for manual inspection and
   * cleanup, and so the user can be told their context was parked instead of
   * silently losing it. While set, the session must never auto-resume or
   * auto-cancel this id — cancelling through today's config could hit a different
   * tenant than the one that created it.
   */
  mojoQuarantinedLineage?: string;
  /**
   * A LOCAL-subtree residual parked on the row at close time, so an idempotent
   * re-close of an already-closed row still reports `closed_with_residual`
   * instead of a false all-clear. Distinct from `mojoQuarantinedLineage` (which
   * names a surviving REMOTE session): this names a host subtree whose
   * containment handle is still held, and its cleanup is local.
   *
   * DERIVED DISPLAY STATE — never cleared, and that is deliberate. The handle
   * ledger is the source of truth: the paths that discharge a handle (boot
   * reconciliation, operator revoke) operate on the one global ledger and do not
   * — must not — chase per-bot session rows. Consumers therefore report this
   * field only while `hasUnprovenContainment(sessionId)` still holds a handle
   * (see `liveLocalResidual` in worker-pool); with the handle gone the field is
   * stale and reads as nothing, and an unreadable ledger keeps it reported
   * (fail-closed).
   */
  mojoLocalResidual?: 'local_subtree_unprovable_on_platform' | 'local_subtree_boundary_unproven';
  /**
   * Set alongside `mojoQuarantinedLineage` and cleared once the user has been told.
   *
   * The parking itself is irreversible for that lineage, so a log line is not
   * enough: without a visible notice the user silently loses their context, does
   * not know the next message starts a new session, and never learns that a remote
   * id needs manual cleanup.
   */
  mojoQuarantineNoticePending?: boolean;
  /**
   * Session backend resolved AT SPAWN TIME (tmux/herdr/zellij/zmx/pty). Stamped on
   * fork so restore can resolve the backend authoritatively from the session
   * itself instead of re-deriving it from the live daemon default — which
   * changed when PTY stopped being an automatic fallback (default is now always
   * tmux). Without this, a session that was created under the old probe-based
   * default (e.g. implicit PTY on a tmux-less host) would, after upgrade +
   * restart, be misread as tmux and zombie-closed because no `bmx-<sid>` pane
   * exists. Undefined on sessions persisted before this field existed → treated
   * conservatively (see getSessionPersistentBackendType).
   */
  backendType?: BackendType;
  /** Provenance for a row deserialized from the retired direct-PTY backend.
   * The public backend is hc, but before a real persistent target is committed
   * its old process still has the direct (non-persistent) lifecycle. Cleared by
   * the first durable persistent-target ACK. */
  backendTypeMigratedFrom?: 'pty';
  /** Exact persistent host/agent selected by the worker for restore and cleanup. */
  persistentBackendTarget?: PersistentBackendTarget;
  /** Private checkpoint from the daemon's worker attestation channel. */
  nativeStatusRelayWitness?: NativeStatusRelayWitness;
  /**
   * Sandbox decision RECORDED AT SESSION CREATION. `true`/`"oncall"` = the
   * fs-policy whitelist sandbox; `"scratch"` = full-root COW throwaway sandbox
   * (see adapters/cli/sandbox-mode.ts). The live bot flag (BotConfig.sandbox)
   * can be toggled later, but a session's sandbox status is frozen here at
   * creation so a restore/restart never retroactively sandboxes (or
   * un-sandboxes) a historical session. Undefined/false/"off" on sessions
   * created before/without the field → not sandboxed.
   */
  sandbox?: boolean | 'off' | 'readonly' | 'oncall' | 'scratch';
  /** Visitor policy captured for principal-lane inheritance; admission still
   * revalidates the live Bot policy before accepting a differently privileged turn. */
  guestToolPolicy?: import('./core/guest-tool-policy.js').GuestToolPolicy;
  /** Scratch-mode settings frozen alongside `sandbox: "scratch"` at session
   *  creation. mergedHostPath is derivable as
   *  `<dataDir>/sandboxes/<sessionId>/root`, so it is NOT stored. */
  sandboxScratch?: { storage: 'tmpfs' | 'disk'; tmpfsSizeMb?: number; denyPaths?: string[]; network?: boolean };
  /** User three-tier path lists (fs-policy) recorded alongside `sandbox` at
   *  session creation. */
  sandboxPaths?: { readWrite?: string[]; readOnly?: string[]; deny?: string[] };
  /** LEGACY privacy masks (pre fs-policy) recorded at session creation. */
  sandboxHidePaths?: string[];
  /** Extra read-only paths recorded alongside `sandbox` at session creation. */
  sandboxReadonlyPaths?: string[];
  /** Network access decision recorded alongside `sandbox` at session creation. */
  sandboxNetwork?: boolean;
  /** `sandboxWithholdBotSecret` recorded alongside `sandbox` at session creation. */
  sandboxWithholdBotSecret?: boolean;
  protectedResults?: boolean; protectedResultTools?: import('./core/plugins/mcp/protected-result-policy.js').ProtectedResultToolsConfig;
  sandboxNetworkPolicy?: import('./core/sandbox-network-policy.js').SandboxNetworkPolicy;
  /**
   * Protected plugin HTTP egress decision frozen for this session before its
   * first worker starts. `undefined` is a legacy row that has not reached a
   * post-upgrade fork boundary; `null` records that no protected egress policy
   * applied at creation; an object is the complete DNS-frozen worker policy.
   * Restores consume this snapshot instead of current plugin configuration.
   */
  protectedHttpEgressPolicy?: import('./core/protected-http-egress.js').ProtectedHttpEgressWorkerPolicy | null;
  /**
   * Set when the auto-worktree gate let this session DEGRADE to the real
   * default dir (worktree creation failed and the gate judged that no local
   * oncall sandbox would apply). The worker refuses to start an oncall sandbox
   * whose workingDir is this dir: the gate's verdict may only be STRENGTHENED
   * at fork, never weakened — e.g. a mojo session proven fully remote at gate
   * time but resolved local at fork (config edited mid-build) must not engage
   * the read-write-bound oncall sandbox on the real project.
   */
  autoWorktreeFallbackDir?: string;
  /** Persisted adopt metadata — allows adopt sessions to survive daemon restarts.
   *  The source-specific tmux, Zellij, Herdr, or Orca identity is set. */
  adoptedFrom?: {
    /** Source backend of the external session. Absent means legacy tmux metadata. */
    source?: 'tmux' | 'herdr' | 'zellij' | 'orca';
    tmuxTarget?: string;
    /** zellij adopt target: session name + pane id (e.g. "terminal_1"). */
    zellijSession?: string;
    zellijPaneId?: string;
    herdrSessionName?: string;
    herdrTarget?: string;
    herdrPaneId?: string;
    herdrAgentName?: string;
    herdrTerminalId?: string;
    orcaTerminalHandle?: string;
    /** Display snapshot from adoption; the handle remains the stable identity. */
    orcaTerminalTitle?: string;
    /** Orca control route; absent = desktop relay for legacy rows. */
    orcaInstance?: import('./services/orca-cli.js').OrcaInstance;
    orcaPtyId?: string;
    orcaIncarnationId?: string;
    orcaExecutionHostId?: string;
    orcaWorktreeId?: string;
    orcaAgentIdentity?: string;
    orcaPaneSizeVerified?: boolean;
    originalCliPid?: number;
    sessionId?: string;
    cliId?: string;
    cwd: string;
    paneCols?: number;
    paneRows?: number;
  };
}

export interface CrossPrincipalInterruptionMessage {
  turnId: string;
  text: string;
  userPrompt: string;
  createdAt: string;
  proposerName?: string;
  replyRootId?: string;
  inThread?: boolean;
  attachments?: LarkAttachment[];
  attachmentRefusals?: import('./im/lark/lark-errors.js').ResourceDownloadRefusal[];
  mentions?: LarkMention[];
  /** Opening post directly addressed this bot in its inline at nodes.
   *  Kept separate from mentions so independent-child prompt rendering is unchanged. */
  inlineMention?: true;
}

export interface CrossPrincipalInterruption {
  version: 1;
  /** Stable identity used by restart-safe host asks and Lark send UUIDs. */
  id: string;
  /** Persisted retry identity/deadline for a confirmation that could not be delivered. */
  confirmationRetryCount?: number;
  confirmationRetryAt?: number;
  /** Bounded source lookup retries; confirmed resources remain reusable. */
  sourceCheckRetry?: { attempts: number; retryAt: number };
  ownerTurnId: string;
  owner: TrustedCaller;
  /** Business prompt of the active owner turn, captured before daemon-owned
   * quote/application wrappers. Required to replay the original task after
   * the owner approves B's suggestion. */
  ownerUserPrompt?: string;
  proposer: TrustedCaller;
  phase:
    | 'awaiting_classification'
    | 'awaiting_owner'
    | 'owner_approved'
    | 'preparing_independent'
    | 'independent_queued'
    | 'terminal_notice_pending';
  /** Legacy field retained for restore compatibility. Human records start the
   *  classification clock only after the classification card is delivered.
   *
   *  Read-only for current builds: `staleLegacyXpiDetail` treats an elapsed
   *  value as a tripwire and quarantines the session, so nothing may write it.
   *  Bot proposers now classify before send and do not write this field. */
  classificationDeadlineAt?: number;
  /** Separate bound for waiting until the active owner turn finishes. This is
   *  not the owner's confirmation timeout. */
  ownerWaitDeadlineAt?: number;
  /** Increments whenever the proposer elects to continue waiting, giving every
   *  recovery ask its own restart-safe request identity. */
  waitDecisionRound?: number;
  /** Legacy field retained for restore compatibility. New owner-confirmation
   *  clocks are owned by the ask broker and start after card delivery. */
  ownerDeadlineAt?: number;
  /** Restart-safe bounded retry state for target-app human identity lookup. */
  identityResolutionRetry?: {
    role: 'owner' | 'proposer';
    attempts: number;
  };
  /** Durable terminal outcome retained until its human notification is
   * delivered, or until the bounded outer retry budget is exhausted. */
  terminalNoticeText?: string;
  terminalNoticeAttempts?: number;
  messages: CrossPrincipalInterruptionMessage[];
  independentRootMessageId?: string;
  independentChildSessionId?: string;
  independentWorkingDir?: string;
  /** Present only when this XPI independent child fell back to the source cwd.
   * It does not claim that non-XPI writers to the same directory participate. */
  xpiSharedCwdAdmissionGroupId?: string;
}

export interface CrossPrincipalInterruptionDeliveryAudit {
  version: 1;
  id: string;
  event: 'delivery_failed' | 'delivery_recovered' | 'delivery_exhausted';
  channel: 'group' | 'topic';
  attempts: number;
  reason: string;
  at: string;
}

export interface CrossPrincipalInterruptionCancellation {
  version: 1;
  id: string;
  ownerTurnId: string;
  proposer: TrustedCaller;
  messageTurnIds: string[];
  cancelledAt: string;
  reason: 'feature_disabled';
}

export interface XpiSharedCwdAdmissionLease {
  version: 1;
  groupId: string;
  holderSessionId: string;
  turnId: string;
  workerGeneration: number;
  acquiredAt: string;
}

export interface XpiSharedCwdQueuedTurn {
  version: 1;
  id: string;
  turnId: string;
  caller: TrustedCaller;
  userPrompt: string;
  cliInput: CliTurnPayload;
  createdAt: string;
  resume: boolean;
  /** Explicit-@ receipt evidence retained while this turn waits for the shared cwd. */
  explicitMention?: boolean;
  /** `attempting` is the durable commit-unknown barrier written before worker
   * IPC/fork. Omitted legacy values are interpreted as `queued`. */
  dispatchState?: 'queued' | 'attempting';
}

export interface XpiSharedCwdDispatchUnknownNotice {
  version: 1;
  id: string;
  turnId: string;
  caller: TrustedCaller;
  detectedAt: string;
  noticePending: true;
}

export interface XpiSharedCwdQuarantine {
  version: 1;
  scope: 'session' | 'group';
  reason:
    | 'stale_legacy_xpi_record'
    | 'authority_without_group'
    | 'conflicting_coordinators'
    | 'coordinator_missing'
    | 'malformed_queue'
    | 'lease_outside_coordinator'
    | 'ambiguous_lease'
    | 'inflight_lease_after_restart'
    | 'restore_quarantined_member'
    | 'close_migration_unproven'
    | 'recovery_persistence_failure';
  detail: string;
  detectedAt: string;
  noticePending: boolean;
}

/** Private daemon→worker marker for one authorization-inheriting continuation.
 * It carries no authority: the synthetic turn runs through the same live RPC
 * thread and runtime permission policy as the originating user turn. */
export interface TaskContinuationDispatchMarker {
  leaseId: string;
  rpcGeneration: string;
  authorizationMode: 'inherited';
}

export interface SessionCliLaunchSnapshotV1 {
  /** Entry-selected executions freeze their model and config directory at admission. */
  entryAlias?: string;
  entryAgent?: import('./core/entry-agent.js').EntryAgentChoice;
  cliConfigDir?: string | null;
  version: 1;
  state: 'pending' | 'resolved';
  entryId: string;
  cliId: CliId;
  cliRuntime: CliRuntimeSnapshot | null;
  cliPathOverride: string | null;
  wrapperCli: string | null;
  cliLaunchMode?: CliLaunchMode | null;
  model: string | null;
  reasoningEffort: 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra' | null;
  /** Omitted by historical snapshots; null means this /cli choice inherits. */
  modelBackendVariant?: 'standard' | 'max' | null;
  launchShell: string | null;
  startupCommands: string[];
}

export interface LarkAttachment {
  resourceKey?: string; // Stable provider key, independent of a normalized filename.
  mimeType?: string;    // Detected from downloaded image bytes.
  /** Original 1-based ordinal within its type across the message's resources
   *  (matching `[图片 N]` / `[文件 N]` / `[视频 N]` and `ResourceDownloadRefusal.index`). */
  index?: number;
  type: 'image' | 'file' | 'video';
  path: string;       // 本地文件绝对路径
  name: string;       // 文件名
}

export interface LarkMention {
  key: string;        // e.g. "@_user_1"
  name: string;       // display name
  openId?: string;    // open_id of the mentioned user/bot
  userId?: string;    // user_id of the mentioned user, when Lark includes it
  unionId?: string;   // stable user id across bot app namespaces when present
  appId?: string;      // app_id of a mentioned BOT (app_id-form @; open_id absent)
  idType?: string;     // e.g. "open_id" or "app_id" from Lark event payloads
}

/** 首轮输入可携带的聊天元数据。字段值均按不可信业务数据处理。 */
export interface ChatContext {
  chatId: string;
  name: string | null;
  description: string | null;
  mode: 'group' | 'topic' | 'p2p' | 'unknown';
  fetchStatus: 'ok' | 'unavailable';
}

export interface SubstituteTriggerIdentity {
  appId?: string;
  name?: string;
  openId?: string;
  userId?: string;
  unionId?: string;
}

export interface PersonalSubstituteTurnEvidence {
  ownerBang?: true;
  chatType: 'group' | 'p2p';
  targetMentioned: boolean;
  /** Opening-addressee decision frozen by the authenticated inbound reader. */
  addressesSomebodyElse?: boolean;
  /** Immutable inbound message ID for persisted owner-echo evidence. */
  messageId: string;
  /** Immutable inbound sender facts, used only for policy revalidation. */
  sender: {
    openId?: string;
    userId?: string;
    unionId?: string;
    name?: string;
    senderType?: string;
    isSelf?: boolean;
  };
  /** Mention-stripped authored text before prefix removal. */
  gateText: string;
  hasAttachments?: boolean;
  /** Authenticated personal-bridge evidence; replaces Bot chat-trust lookups. */
  bridge?: {
    external: boolean;
    chatMode: 'group' | 'topic' | 'direct';
    prefixedRequest?: true;
    /** External bridge-group prefix evidence; external turns stay read-only. */
    externalPrefixedRequest?: true;
    unprefixedRequest?: true;
    selfMentionAfterPrefix?: string;
    reactionPluginId?: string;
    ownerSelfChat?: import('./core/plugins/im-user-bridge/protocol.js').ImUserBridgeInboundMessage['ownerSelfChat'];
    p2pPeer?: import('./core/plugins/im-user-bridge/protocol.js').ImUserBridgeInboundMessage['p2pPeer'];
    threadId?: string;
    parentMessageId?: string;
    replyPlan?: import('./core/personal-substitute-reply-plan.js').PersonalReplyPlan;
    forwarded?: boolean;
    leadingMention?: boolean;
    chatName?: string;
    providerMessageId: string;
    openMessageId?: string;
    rootMessageId?: string;
    providerChatId: string;
    openChatId?: string;
    /** Preferred routing alias, retained when openChatId is absent. */
    chatId?: string;
    /** Daemon-polled user-token P2P, not a third-party bridge event. */
    nativeP2p?: true;
    /** Internal native-poller proof that messageId itself is the topic root. */
    nativeTopicRoot?: true;
    /** Daemon-polled user-token ordinary/topic group, with no Bot membership. */
    nativeGroup?: true;
  };
}

export interface SubstituteTrigger {
  /** Canonical identity copied only from Botmux configuration. */
  target: SubstituteTriggerIdentity;
  /** Event-provided mention metadata. It is observation data, never policy. */
  observedMention?: SubstituteTriggerIdentity;
  disclosure?: 'prefix' | 'none';
  /** Daemon-resolved launch policy for this exact substitute admission. */
  readOnly?: import('./core/substitute-mode-policy.js').SubstituteReadOnlyTurnPolicy;
  /** Set instead of `readOnly` when the Bot's visitor policy is `guarded`. */
  guestGuard?: import('./core/substitute-mode-policy.js').SubstituteReadOnlyTurnPolicy;
  /** Internal activeSessions lane; never a visible Lark delivery target. */
  sessionLane?: import('./core/personal-substitute-session-lane.js').PersonalSubstituteSessionLane;
  replyAsOwner?: boolean;
  /** Personal global trigger only: prefix-free user text and operator policy. */
  promptText?: string;
  customPrompt?: string;
  personalSubstitute?: true;
  /** Immutable event facts for revalidating pause/presence/duty at admission. */
  personalEvidence?: PersonalSubstituteTurnEvidence;
  /** Frozen into the exact reply-target turn before any queue/worker wait. */
  ownerPolicy?: SubstituteOwnerTurnPolicy;
}

export interface LarkMessage {
  messageId: string;
  rootId: string;
  /** Lark thread_id; present only for real topic/thread replies. */
  threadId?: string;
  /** Source chat the message came from. Populated for commands that run
   *  without a session (e.g. `/group`) so the handler can reach the chat
   *  roster without an active session to read `ds.chatId` from. */
  chatId?: string;
  /** Source chat type, alongside `chatId` for session-less commands
   *  (`/resume` copying a session into this chat needs it). */
  chatType?: 'group' | 'p2p';
  /** Immediate parent — set when the user used the Lark "quote/reply"
   *  UI to reference a specific earlier message. Empty otherwise. */
  parentId?: string;
  senderId: string;
  /** Lark `union_id` of the sender — stable across apps within a tenant
   *  (unlike senderId / open_id which is app-scoped). Used by cross-daemon
   *  owner checks (e.g. /relay --create's peer migrate-to-chat). May be
   *  undefined for events that don't carry it (older formats, API-fetched
   *  messages). */
  senderUnionId?: string;
  /** Bot sender's Feishu-stamped app_id. Platform external-roster authorization
   *  pairs this with senderUnionId; human/card/dashboard messages leave it absent. */
  senderAppId?: string;
  senderType: string;
  /** Server-provided sender display name (works for user AND bot senders).
   *  Only populated on API-fetched messages read with `with_sender_name=true`
   *  (history/quoted paths); live receive_v1 events don't carry it. */
  senderName?: string;
  msgType: string;
  content: string;
  /** Original post JSON for lossless /fork topic presentation. */
  rawPostContent?: string;
  createTime: string;
  attachments?: LarkAttachment[];
  mentions?: LarkMention[];
  /** Display names actually emitted by the message renderer, in render order.
   *  Transport-only metadata for `@steer` parsing; never re-derived by scanning
   *  unselected post locales or discarded card components. */
  renderedMentionNames?: string[];
}

/**
 * Structured schedule form, computed once at creation time from the raw
 * schedule string.  Parsed form is authoritative for runtime computation;
 * the raw string is kept only for display/reconfigure.
 */
export interface ParsedSchedule {
  kind: 'once' | 'interval' | 'cron';
  /** For 'once': ISO timestamp of run time */
  runAt?: string;
  /** For 'interval': recurrence minutes */
  minutes?: number;
  /** For 'cron': cron expression (5 fields, minute/hour/dom/month/dow) */
  expr?: string;
  /** Human-friendly display text */
  display: string;
}

export type ScheduleExecutionPosition = 'top-level' | 'topic' | 'new-topic' | 'task';

export interface ScheduleRunAsClaim {
  openId: string;
  unionId: string;
  larkAppId: string;
  /** ISO time of the claim. Also the claim's revision: card buttons carry it
   *  so a click on a card rendered for an older claim cannot overwrite a newer
   *  one. */
  claimedAt: string;
}

/** Execution ledger kept on every scheduled task. Counters only ever grow;
 *  absent means the task predates the ledger (all zero). See
 *  docs/design/2026-10-24-schedule-until-done.md. */
export interface ScheduleRunStats {
  /** Runs whose model turn was dispatched — not proof the turn finished. */
  dispatched: number;
  /** Claimed runs skipped by a precondition or the work calendar. */
  skipped: number;
  /** Runs that failed before or while dispatching (incl. daemon restarts). */
  failed: number;
  /** Planned occurrences that were not executed on time. */
  missed: number;
  /** Failures since the last dispatched run. */
  consecutiveFailures: number;
  lastMissedAt?: string;
  /** Set once the current failure streak has been notified; cleared on success. */
  failingNotifiedAt?: string;
}

export type ScheduleUntilDoneStatus = 'open' | 'done' | 'expired';

/** `--until-done` state: the task keeps running until it is explicitly marked
 *  done (`botmux schedule done`) or its deadline's closing run is dispatched. */
export interface ScheduleUntilDone {
  status: ScheduleUntilDoneStatus;
  /** ISO instant; reaching it triggers one final closing run. */
  deadline?: string;
  /** One-shot only: delay before the next attempt when a run did not finish. */
  retryMinutes?: number;
  /** Runs dispatched while open. */
  attempts: number;
  /** Run id of the in-flight deadline closing run. */
  finalRunId?: string;
  finalFailures?: number;
  /** While set and in the future, the closing retry owns the task: the
   *  regular cadence is parked (the tick's window gate enforces it even
   *  when nextRunAt is rewritten by a resume / run-now / realign / edit). */
  finalRetryAt?: string;
  doneAt?: string;
  doneNote?: string;
  expiredAt?: string;
}

/** Opt-in owner notifications. `failing`: N consecutive failed runs (once per
 *  streak). `expired`: an until-done task reached its deadline. */
export type ScheduleNotifyEvent = 'failing' | 'expired';

/** Per-target progress of a deferred run.
 *
 *  `waiting` has not been handed to any session yet and is safe to dispatch.
 *  `dispatching` was persisted immediately before the IPC send; a crash in this
 *  state becomes `ambiguous` on restart because we cannot prove whether the
 *  worker accepted the turn.
 *  `dispatched` means the target's turn input was accepted by a worker/CLI
 *  session (accepted ≠ finished — this only prevents re-dispatch).
 *  `ambiguous` must never be replayed automatically: doing so could execute the
 *  same input twice. */
export type ScheduleDeferredTargetState =
  | 'waiting'
  | 'dispatching'
  | 'dispatched'
  | 'ambiguous'
  /** A worker owns this target's exact turn and is still waiting in its start
   *  gate (input accepted by the queue, not yet submitted to the CLI). The run
   *  must not settle success and a retry must NOT re-dispatch this target. */
  | 'held';

/** A scheduled run parked behind a managed-runtime handoff. */
/** Execution-relevant task fields frozen when a run is first admitted.
 *
 *  A deferred retry must re-enter the SAME logical run: the prompt a person
 *  accepted, the identity it runs as, and the routing it was created for are
 *  not re-read from the live task row. Otherwise an edit made while one target
 *  is still waiting would silently change what the remaining targets receive,
 *  and a pause/revoke would either resurrect or half-deliver the run. Only
 *  execution inputs live here — never mutable run state (lastStatus, nextRunAt,
 *  runStats, repeat, deferredRun itself). */
export interface ScheduledTaskDeferredContext {
  /** Frozen so a retry regenerates name-derived titles (e.g. the personal
   *  topic seed) identically instead of drifting after a rename while parked. */
  name?: string;
  prompt: string;
  workingDir: string;
  chatId: string;
  chatIds?: string[];
  rootMessageId?: string;
  chatType?: ScheduledTask['chatType'];
  scope?: ScheduledTask['scope'];
  executionPosition?: ScheduledTask['executionPosition'];
  topicTitle?: string;
  larkAppId?: string;
  creatorChatId?: string;
  creatorRootMessageId?: string;
  creatorLarkAppId?: string;
  ownerOpenId?: string;
  ownerUnionId?: string;
  runAsClaim?: ScheduledTask['runAsClaim'];
  model?: string;
  reasoningEffort?: ScheduledTask['reasoningEffort'];
  silent?: boolean;
  resultDelivery?: import('./core/schedule-result-targets.js').ScheduleResultDelivery;
  deliver?: ScheduledTask['deliver'];
  followActive?: boolean;
}

export interface ScheduledTaskDeferredRun {
  /** Stable logical run identity reused by every retry until it settles. */
  runId: string;
  /** When the run first deferred (ISO). Never updated by later retries. */
  since: string;
  reason: 'traex_runtime';
  /** Human-readable blocker summary for the dashboard / owner notice. */
  detail?: string;
  /** Effective extra prompt from the Bash precondition, preserved so a retry
   *  runs the exact same prompt instead of silently dropping it. */
  additionalPrompt?: string;
  /** Precondition observation that admitted the original attempt, preserved so
   *  the eventual run log reports what actually happened. */
  precondition?: 'none' | 'disabled' | 'passed';
  /** Earliest time the next retry may claim this parked run. */
  retryAt?: string;
  targets: Record<string, ScheduleDeferredTargetState>;
  /** Targets whose exact turn is already owned by a worker that is waiting in
   *  its start gate. Unlike `waiting`, these must not be re-dispatched; they
   *  settle only after the worker reports the turn accepted. */
  heldTargets?: Record<string, string>;
  /** Exact turns the worker has proven accepted (queued/native submission).
   *  A run settles only when every target is both `dispatched` and accepted;
   *  fork return alone is never a success fact. */
  acceptedTargets?: Record<string, string>;
  /** Stable per-target scheduled turn ids. Persisted before dispatch so a
   *  retry (or a daemon restart) cannot mint a second turn for the same
   *  target; the worker's turn-id dedupe then rejects a duplicate input. */
  targetTurnIds?: Record<string, string>;
  /** Frozen execution inputs captured when this run was first admitted. A
   *  retry overlays these onto the live task row so human edits after the
   *  first partial dispatch cannot change what still-waiting targets receive. */
  context?: ScheduledTaskDeferredContext;
}

/** Bot-level opt-in for human gates of authenticated chat or scheduled Saved Workflows. */
export interface WorkflowHumanGatePolicy {
  /** Absent/false preserves interactive approval. Does not authorize tool credentials. */
  workflowAutoApproveHumanGates?: boolean;
}

/** Bot-level opt-in for auto-approving Claude Code terminal PermissionRequest prompts. */
export interface PermissionRequestApprovalPolicy {
  /** Absent/false preserves Lark confirmation cards. Only takes effect in bypassPermissions mode. */
  autoApprovePermissionRequests?: boolean;
}

/** `schedule update --on-message-from`: fire the task when one of the listed
 *  bots @-mentions this bot in `chatId`, instead of opening an ordinary turn
 *  for that bot message. The fire runs as the task's run-as identity (its
 *  creator or claimant, see `trustedCallerForScheduledTask`), never as the
 *  sending bot; a task without that identity cannot carry a trigger. See
 *  core/schedule-message-trigger.ts. */
export interface ScheduleMessageTrigger {
  /** Group whose messages are watched; always one of the task's own chats. */
  chatId: string;
  /** Bot sender ids as Lark stamps them on the inbound event: open_id (`ou_`,
   *  as seen by this bot's app), union_id (`on_`) or app_id (`cli_`). */
  senderIds: string[];
  /** Fires admitted per trailing hour; absent = the module default. */
  maxPerHour?: number;
  /** Fires admitted per trailing 24 hours; absent = only the hourly limit. */
  maxPerDay?: number;
  /** Message text must contain at least one of these (case-insensitive
   *  substring); absent = any text. Non-matching messages keep their ordinary
   *  route. */
  includeKeywords?: string[];
  /** Message text containing any of these never fires the task. */
  excludeKeywords?: string[];
}

/** An attachment of the triggering message, as the run receives it. */
export interface ScheduleMessageTriggerAttachment {
  type: 'image' | 'file' | 'video';
  key: string;
  name: string;
}

/** Daemon-written bookkeeping for `messageTrigger`. Not part of the task
 *  definition: it never enters the canonical input hash or the background
 *  authority key, and clearing the trigger clears it. */
export interface ScheduleMessageTriggerState {
  /** Fires admitted within the trailing day, oldest first. Doubles as the
   *  per-message dedupe set (a replayed event cannot fire twice). */
  fires?: Array<{ at: string; messageId: string }>;
  /** One message that arrived while a run was in flight; the scheduler tick
   *  fires it once that run's dispatch settles. */
  pending?: {
    messageId: string;
    at: string;
    senderId?: string;
    /** Group the message arrived in (checked again when the slot drains). */
    chatId?: string;
    /** Bounded copy of the message (untrusted data) for the drained run. */
    content?: string;
    attachments?: ScheduleMessageTriggerAttachment[];
  };
}

export interface ScheduledTask {
  id: string;
  /** See ScheduleMessageTrigger. */
  messageTrigger?: ScheduleMessageTrigger;
  messageTriggerState?: ScheduleMessageTriggerState;
  /** Optional per-bot work-calendar name; filters automatic recurring dispatch only. */
  calendar?: string;
  calendarDayType?: import('./services/work-calendar.js').CalendarDayType;
  lastCalendarCheck?: import('./services/work-calendar.js').CalendarCheck;
  /** Durable CLI run-now request; consumed atomically when claiming a run. */
  manualRunRequested?: boolean;
  /** Host-issued single-run exception to pause; never changes enabled. */
  manualRunAuthorization?: { runId: string; turnIds: string[] };
  /** Idempotence marker for a late delivery failure of lastRunId. */
  deliveryFailureRunId?: string;
  lastDeliveryErrorCode?: string;
  deliveryFailureState?: {
    runId: string;
    targets: Record<string, string>;
    counted: boolean;
    previousStatus: ScheduledTask['lastStatus'];
    previousError?: string;
    previousConsecutiveFailures: number;
  };
  /** Opaque pointer to a daemon-owned Bash precondition sidecar. The script is
   *  never stored in this sandbox-writable task row. Absence does not prove
   *  that no condition exists: runtime always checks the sidecar by task id. */
  preconditionRef?: string;
  name: string;
  /** Raw user input (e.g. "每日17:50" or "30m" or "0 9 * * *") */
  schedule: string;
  /** Structured form — authoritative for runtime */
  parsed: ParsedSchedule;
  prompt: string;
  workingDir: string;
  /** Primary execution chat retained for backward compatibility. For a
   *  multi-chat task this is always the first entry of `chatIds`. */
  chatId: string;
  /** Native gateway grant pinned by the host when choosing a group. Revoking
   * and reopening the group must not re-authorize an old task. */
  nativeGroupRevision?: string;
  /** Persisted with native task edits and enable/disable transitions so an
   * old request cannot regain validity when the settings are changed back. */
  nativeControlRevision?: string;
  /** For recovery when a native delivery was interrupted before logging. */
  nativeRunTrigger?: 'scheduler' | 'dashboard';
  /** Bounded fallback for native receipts while the per-task history is unavailable.
   * Only the gateway's SQLite authority may supply these records for recovery. */
  nativePendingLogs?: Array<import('./services/schedule-run-log-store.js').ScheduleRunLogEntry & { runNumber: number }>;
  /** All execution chats in deterministic dispatch order. Persisted only
   *  when more than one chat is configured; absent means `[chatId]`. */
  chatIds?: string[];
  /** Root message id of the topic where the task was created. When set,
   *  execution replies into this thread instead of creating a new one. */
  rootMessageId?: string;
  chatType?: 'group' | 'p2p' | 'topic_group';
  /** Low-level session scope retained for compatibility. `thread` replies
   *  under rootMessageId; `chat` starts at group top level and then follows
   *  the Bot/chat ordinary-group reply mode. */
  scope?: 'thread' | 'chat';
  /** Explicit task-level routing. `new-topic` posts a fresh top-level seed on
   *  every run and then executes in the new thread, independent of the Bot's
   *  ordinary-group reply mode. `task` owns one dedicated topic per task: the
   *  first fire creates it (lazily, when a silent run first sends) and writes
   *  the root back here, later fires continue in that same thread. Older rows
   *  derive this from scope/root. */
  executionPosition?: ScheduleExecutionPosition;
  /** Optional first-message text for `new-topic`; Lark uses the seed message
   *  as the visible topic title. Blank/absent falls back to the standard task
   *  start notice. */
  topicTitle?: string;
  larkAppId?: string;
  /** Where the user originally created the task (for cross-thread tasks where
   *  --chat-id / --root-msg-id retarget execution to a different chat).
   *  When set and != chatId/rootMessageId, the "🕐 task started" notification
   *  is posted here instead of (or in addition to) the execution target. */
  creatorChatId?: string;
  creatorRootMessageId?: string;
  creatorLarkAppId?: string;
  /** Creator's Lark open_id captured at creation time. Daemon-initiated
   *  scheduled turns (`schedule:<taskId>:<uuid>`) authenticate workflow
   *  commands as this identity. On the sandboxed relay path the daemon
   *  re-checks it is still in the bot's resolvedAllowedUsers before every
   *  run mutation; the default non-sandboxed signed-envelope route (and
   *  `botmux workflow run`) verifies the shared secret but does not re-check
   *  membership — see scheduled-turn-provenance for the exact boundary.
   *  Absent for legacy tasks and CLI-created tasks without a resolvable
   *  creator — those keep the historical behavior (scheduled turns cannot
   *  run Saved Workflows). */
  ownerOpenId?: string;
  /** Creator's Lark `union_id`, captured next to `ownerOpenId`. Stable across
   *  apps within a tenant (unlike `ownerOpenId`, which is app-scoped), so it is
   *  the identity a scheduled turn presents to per-user backends. Stamped only
   *  when the creating message came from a human sender; absent for legacy
   *  tasks, CLI-created tasks and bot-created tasks — a scheduled turn without
   *  it carries no user identity at all (see `trustedCallerForScheduledTask`),
   *  which is what keeps identity-bound tools fail-closed instead of silently
   *  running as the bot. */
  ownerUnionId?: string;
  /** `'talk'` = the creator could only talk to the bot (not an administrator)
   *  when the task was created under the bot's `scheduleCreateByTalkers`
   *  policy. Such a task is re-admitted through core/schedule-talker at every
   *  fire (switch still on, creator still resolves, still may talk there, still
   *  a member) and may only be managed by its creator or an administrator.
   *  Absent = created by an administrator / the host terminal (historical
   *  behavior). Decisions read it from the host authority record only. */
  ownerAccess?: 'talk';
  /** A person who took over this task's run-as identity from the claim card
   *  (posted when trigger-user auth is on and the task has no usable identity).
   *  Written only by the daemon, from the Lark-verified card-callback operator,
   *  into the host authority record; the creator fields above stay untouched so
   *  the creator remains on record. When present it outranks the creator for
   *  every scheduled turn of this task (see `scheduledTaskRunAs`), and the
   *  claimant is re-checked against the bot's live access at every fire like a
   *  creator would be. `larkAppId` is the bot that received the callback: an
   *  open_id is only meaningful for that app. */
  runAsClaim?: ScheduleRunAsClaim;
  enabled: boolean;
  /** Why an enabled task became disabled. Missing means a legacy/unknown
   *  disable and is never enough to extend scheduled-turn authority. */
  disabledReason?: 'once_completed' | 'manual';
  createdAt: string;
  lastRunAt?: string;
  nextRunAt?: string;
  /** Zone used when computing nextRunAt. A wall clock gap may shift a cron
   *  instant off the normal grid. Absent on pre-upgrade tasks. */
  nextRunTimeZone?: string;
  /** Second passes of wall times already claimed before a clock rollback.
   *  Only pending duplicates are kept, independently of manual runs. */
  cronFoldClaims?: Array<{ timeZone: string; at: number }>;
  /** Durable state of the most recently claimed run. `running` is written
   *  before asynchronous dispatch and settled only by the matching run id.
   *  `deferred` means the run could not start because an incompatible managed
   *  runtime still occupies the shared cache; it is waiting, not finished. */
  lastStatus?: 'running' | 'ok' | 'error' | 'skipped' | 'deferred';
  /** Scheduler-generated identity for the run represented by lastStatus. */
  lastRunId?: string;
  /** Waiting state for a run held behind a managed-runtime handoff.
   *
   *  This is deliberately NOT a run-log outcome: it has no finishedAt and must
   *  not consume a repeat/one-shot. It keeps the exact run identity (runId,
   *  per-target turn ids, effective extra prompt) so a retry after the gate
   *  opens re-enters the same logical run instead of minting a second turn.
   *  Cleared by every terminal settlement (ok/error/skipped/calendar). */
  deferredRun?: ScheduledTaskDeferredRun;
  lastError?: string;
  lastDeliveryError?: string;
  /** 管理员告警水印（#2334）：这串连续失败的管理员 DM 已在结算时记账（落盘
   *  即记账，投递为 fire-and-forget），成功恢复后清除。与 owner 侧
   *  runStats.failingNotifiedAt（投递成功才记账）是两个水印，语义不同不合并。
   *  连续失败计数本身在 runStats.consecutiveFailures（唯一事实源）。 */
  failureAlertSent?: boolean;
  /** Repeat counter — times=null means forever; times>0 auto-removes after N runs */
  repeat?: { times: number | null; completed: number };
  /** Execution ledger (see ScheduleRunStats). */
  runStats?: ScheduleRunStats;
  /** Present only for `--until-done` tasks. */
  untilDone?: ScheduleUntilDone;
  /** Opt-in owner notifications; absent means never notify. */
  notify?: ScheduleNotifyEvent[];
  /** Delivery target:
   *  - 'origin' (default): reply into the original thread, or post to the chat
   *  - 'new-topic': compatibility input meaning a fresh topic per run;
   *    new writes express this as executionPosition='new-topic'
   *  - 'local': log only, no delivery */
  deliver?: 'origin' | 'local' | 'new-topic';
  /** Silent execution: fires post NO "🕐 task started" banner / creator notice,
   *  and the spawned turn suppresses daemon-initiated group output (streaming
   *  card, bridge final_output forwarding). The prompt is wrapped with a hint
   *  telling the model to `botmux send` only when its alert condition is met —
   *  "符合条件报警、不符合条件静默". Supported for chat-scope, retained-topic,
   *  and fresh-topic schedules; a silent fresh topic is created lazily by the
   *  first successful `botmux send`. */
  silent?: boolean;
  /** Explicit result destinations. Absent retains the execution conversation's reply route. */
  resultDelivery?: import('./core/schedule-result-targets.js').ScheduleResultDelivery;
  /** `--follow-active`: resolve the target topic at fire time instead of
   *  pinning one at creation. `rootMessageId` records the last landing point
   *  (the creation topic until the first fire). Each fire: (1) that topic is
   *  still open (an active session exists under its root, any bot) AND a
   *  human has spoken in it → fire there; (2) otherwise → the thread-scope
   *  session in `chatId` whose `lastHumanMessageAt` is newest, looked up
   *  across every bot's session store because "where the person is" is a
   *  property of the person, not of the bot that owns the task (this lands
   *  inside the person's live session, so the task's own workingDir does not
   *  apply there); (3) no human-active topic anywhere but the landing point
   *  is still open (bot-only, e.g. the fresh topic this task opened) → stay;
   *  (4) nothing open → this fire opens a fresh top-level topic, which then
   *  becomes the landing point. Only meaningful with executionPosition
   *  'topic'. */
  followActive?: boolean;
  /** Per-task CLI model, overriding the bot's configured one for this task's
   *  own runs (e.g. a cheap model for a 30m sentinel next to a strong one for
   *  the nightly review, on ONE bot).
   *
   *  Same fresh-spawn-only semantics as the trigger API's `options.model`, and
   *  for the same physical reason: the model is a CLI **process launch**
   *  argument, so only a fire that spawns a worker can apply it. A fire that
   *  injects into the task's existing session keeps whatever that process
   *  started with. In practice: `new-topic` tasks apply it on every run;
   *  `topic` / `top-level` tasks apply it on the run that creates their
   *  session and then keep it. Creation surfaces say so out loud rather than
   *  letting the difference be discovered at fire time.
   *
   *  Gated at fire time by the per-task CLI policy (allowsTaskModelOverride),
   *  independently of bot-level effort controls. An unsupported pairing is
   *  dropped with a warning, never a skipped run.
   *
   *  It rides on the in-memory DaemonSession (spawnModelOverride), never on the
   *  session record, so a daemon restart drops it: a `topic` / `top-level` task
   *  whose session survives the restart re-forks on the bot's model. Persisting
   *  it is not the fix for inherited defaults. Explicit user modelPin has its
   *  own visible/clearable lifecycle and never comes from this task default.
   *  The old stored session model outranks the bot's configured one
   *  forever, which is the bug `resolveSessionLaunchModel` exists to undo. Same
   *  behavior as the trigger API's per-turn model. */
  model?: string;
  /** Per-task reasoning effort, same override + fresh-spawn-only semantics as
   *  `model`. Dropped at fire time when the resolved model does not offer the
   *  level (`cliModelSupportsReasoningEffort`), mirroring what sessionAgentConfig
   *  already does to a session-level effort. */
  reasoningEffort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra';
  // DEPRECATED — kept only for backward-compat migration
  type?: 'cron' | 'interval' | 'once';
}

// ─── Worker IPC Messages ─────────────────────────────────────────────────────

/** Display modes for the streaming card output. */
export type DisplayMode = 'hidden' | 'screenshot';

/** Quick-action keys sent from card buttons to the worker's PTY/tmux backend. */
export type TermActionKey =
  | 'esc' | 'ctrlc' | 'tab' | 'enter' | 'space'
  | 'up' | 'down' | 'left' | 'right'
  | 'half_page_up' | 'half_page_down';

/** A context fragment passed to Codex App's experimental `additionalContext`
 * turn/start field. `application` becomes developer-role context; `untrusted`
 * stays user-role context. Keys are supplied separately by the caller and must
 * be fixed Botmux identifiers rather than user-controlled text. */
export interface CodexAppAdditionalContextEntry {
  kind: 'untrusted' | 'application';
  value: string;
}

/** Structured Codex App turn input. The legacy XML-ish prompt always travels
 * alongside this sidecar and remains the fallback for unsupported app-server
 * versions. This object is intentionally protocol-shaped so the runner only
 * validates/maps it; it never has to reverse-parse the legacy prompt. */
export interface CodexAppTurnInput {
  text: string;
  /** Host routing constraint for a correlated async answer; never forwarded
   * as a native request parameter or used to grant steer authority. */
  steerTargetTurnId?: string;
  additionalContext?: Record<string, CodexAppAdditionalContextEntry>;
  localImages?: Array<{
    path: string;
    detail?: 'auto' | 'low' | 'high' | 'original';
  }>;
  clientUserMessageId?: string;
}

/** Daemon-frozen Lark destination for one accepted turn. This is separate
 * from `currentReplyTarget`, which is mutable session UI state. */
export type FrozenSessionReplyTarget =
  | { mode: 'plain'; chatId: string }
  | { mode: 'thread'; rootMessageId: string }
  | { mode: 'quote'; rootMessageId: string };

export interface FrozenSessionReplyContext {
  target: FrozenSessionReplyTarget;
  /** Actual authenticated inbound requester; distinct from the quoted author. */
  requesterOpenId?: string;
  requesterIsBot?: boolean;
  /** Feishu-stamped bot app_id when `requesterIsBot === true` (used for frozen delivery talk re-checks). */
  requesterAppId?: string;
  /** Feishu-stamped bot union_id when `requesterIsBot === true` (used for frozen delivery talk re-checks). */
  requesterUnionId?: string;
  sourceMessageId?: string;
  quoteTargetId?: string;
  replyTargetSenderOpenId?: string;
  replyTargetSenderIsBot?: boolean;
  /**
   * The inbound message that opened this turn already carried a Lark
   * `thread_id` — i.e. it arrived from INSIDE a topic, not from the group's
   * flat top level.
   *
   * `target.mode` alone cannot express this: a chat-scope turn records
   * `mode:'plain'` both for a genuine top-level @ AND for a native-topic seed
   * (whose opening message carries thread_id but no root_id, so neither the
   * regular-group fold nor the shared-topic seeder supplies a replyRootId).
   * Only the pair (`mode==='plain'` && `inThread !== true`) means "this session
   * answered that message flat, AT TOP LEVEL".
   *
   * Written for chat-scope turns only; absent on older persisted rows, where it
   * reads as "unknown" and callers must fail toward the pre-existing behavior.
   */
  inThread?: boolean;
  /** Durable output sink frozen at admission. Missing on older records means
   *  unknown and must not be inferred as a public Lark destination. */
  deliverySink?: CodexAppDeliverySink;
  /** Dispatch attempt that wrote `deliverySink`; absent means turn-level evidence. */
  deliverySinkAttempt?: number;
  /** Durable sink history keyed by dispatch attempt. Numeric keys are attempts;
   * `legacy` is an attempt-less Codex ledger entry and `turn` is turn-level
   * evidence. Kept alongside the latest-summary fields above so an older attempt
   * never inherits a newer attempt's sink after the active ledger is cleaned. */
  deliverySinkByAttempt?: Record<string, CodexAppDeliverySink>;
  /** Acceptance order for `deliverySinkByAttempt` keys. Unlike attempt numbers,
   * this also distinguishes an attempt-less accept that follows a numeric one. */
  deliverySinkOrder?: string[];
  /** When this turn arrived from a cross-chat followed thread in another group. */
  crossChatOrigin?: {
    sourceChatId: string;
    followedChatId: string;
    followedRootMessageId: string;
  };
}

/** Host-side destination frozen when a Codex App turn crosses daemon
 * acceptance. Transient HTTP/silent sinks deliberately carry only their kind:
 * after daemon restart their in-memory consumer no longer exists, so recovery
 * must fail closed instead of leaking the result into ordinary Lark IM. */
export type CodexAppDeliverySink =
  | 'lark'
  | 'doc_comment'
  | 'http_wait'
  | 'http_async'
  | 'suppressed';

/**
 * Daemon-owned durable attribution for one Codex App runner submission.
 *
 * `accepted` means the daemon accepted the IM turn but the worker has not yet
 * crossed the runner write boundary. `prepared` is published by the worker
 * immediately before that write. It is restored into a replacement FIFO, but
 * remains uncertain until a signed final arrives. A replacement runner's idle
 * marker cannot prove the prior generation never buffered the frame, so warm
 * prepared recovery fails closed and requires exact generation fencing.
 */
export interface CodexAppDispatchLedgerEntry {
  /** Last worker swept while this dispatch was prepared. Never a signal target. */
  sweptWorker?: { pid: number; pidProcStart: string; generation: number; thread: string };
  dispatchId: string;
  turnId: string;
  /** Links a queued activation journal to the exact accepted FIFO item. */
  queuedActivationToken?: string;
  /** Frozen chat/thread routing identity. May differ from daemon-minted
   * turnId for scheduler/card inputs that arrived without a native message id. */
  replyTurnId?: string;
  /** Exact daemon-owned destination captured when the inbound turn began. */
  replyTarget?: FrozenSessionReplyTarget;
  quoteTargetId?: string;
  replyTargetSenderOpenId?: string;
  replyTargetSenderIsBot?: boolean;
  /** Frozen inbound principal. Legacy entries cannot prove caller identity. */
  requesterOpenId?: string;
  requesterIsBot?: boolean;
  /** Complete daemon-frozen caller, including listener/delegation provenance.
   * Recovery must not reconstruct a direct-human caller from requester fields. */
  trustedCaller?: TrustedCaller;
  /** A followed-chat reply never authenticates its sender as the origin
   * session's human principal, including after a warm worker recovery. */
  crossChatOrigin?: {
    sourceChatId: string;
    followedChatId: string;
    followedRootMessageId: string;
  };
  /** Exact output channel selected at acceptance. Undefined is legacy Lark. */
  deliverySink?: CodexAppDeliverySink;
  /** Explicit daemon steer grant from interactive admission or a correlated
   * human answer. Async answers additionally retain their exact native target.
   * Missing/false forces serial input. restore/transfer/queued-activation COPY
   * the grant, never recompute it from text or the latest sender. */
  codexAppSteerable?: true;
  /** Queue this input while retaining eligibility to receive steer as a root. */
  codexAppReceiveSteer?: true;
  codexAppSubstituteKey?: string;
  dispatchAttempt?: number;
  /** Epoch ms when this accepted input first entered the queue. Kept on the
   *  durable ledger so replacement-worker recovery does not reset wait age. */
  enqueuedAt?: number;
  /** Admission-frozen LinkRef mode for this exact runner submission. */
  linkRefMode?: 'observe' | 'enabled';
  state: 'accepted' | 'prepared';
  content: string;
  codexAppInput?: CodexAppTurnInput;
  vcMeetingImTurnOrigin?: VcMeetingImTurnOrigin;
}

/** Monotonic cumulative ACK boundary for one authenticated runner generation. */
export interface CodexAppGenerationCommit {
  generation: string;
  committedThrough: number;
}

/** A legacy CLI prompt plus an optional backend-specific structured sidecar. */
export interface CliTurnPayload {
  /** Original user-visible text only. Never reconstruct from the prompt. */
  displayText?: string;
  content: string;
  /** Epoch ms when this turn first entered the queue. Carried on the frozen
   *  payload so the durable activation journal and a later cold-fork `init`
   *  replay keep the original enqueue time instead of resetting to recovery. */
  enqueuedAt?: number;
  /** Frozen serial-execution decision for durable native-P2P turns. Live
   * promotion and cold-fork replay both preserve this exact admission choice. */
  queueAfterActiveTurn?: true;
  /** Daemon-side provenance for a prompt built by buildFollowUpCliInput.
   *  Persisted with queued/replay records so a later cold fork can restore the
   *  once-per-process declarations without changing the live slim payload.
   *  Workers never consume this marker as instruction or authority. */
  isFollowUp?: true;
  /** Daemon-owned dsh delivery provenance for exact cross-runtime replay.
   * Stores the rendered source blocks so later customization edits cannot make
   * the persisted contract unrecognizable. Never consumed by the worker. */
  dshFollowUpDelivery?: {
    runtime: 'official' | 'tui';
    reminder: string;
    whiteboardTail?: string;
  };
  /** Read-only observation from prompt assembly. Only a real start can advance it. */
  compactRole?: Readonly<NonNullable<Session['compactRoleReceipt']>>;
  /** Per-turn metadata moved out of `content` into a prompt-ctx sidecar under
   *  Claude Code UserPromptSubmit hook mode; retained by daemon for lossless
   *  failed-turn retries and replays. */
  hookEnvelope?: string;
  /** Daemon-frozen LinkRef mode plus admission-only source material. */
  linkRefs?: LinkRefTurnEnvelope;
  codexAppInput?: CodexAppTurnInput;
  /** Validated absolute local image file paths for runner CLIs that load and
   *  base64-encode native vision blocks at the runner boundary (e.g. qodercli). */
  localImages?: string[];
  /** Daemon-side replay metadata paired with this exact input. Workers do not consume it directly. */
  attachments?: LarkAttachment[];
  nativeSessionTitle?: string;
  nativeSessionTitlePrompt?: string;
  trustedCaller?: TrustedCaller;
  /** Daemon-authenticated stable task/session controller. This is transport
   * authority metadata, never supplied by an IM client or model. */
  trustedController?: TrustedCaller;
  /** Frozen steer authorization (codex-app ordered pre-final steer). Computed
   * ONCE by the daemon at admission (real human interactive turn only) and COPIED
   * verbatim into every opening/queued/fork/restore path — never re-inferred
   * downstream, never derived from the delivery sink. Absent ⇒ forced serial. */
  codexAppSteerable?: true;
  /** Queue this input while retaining eligibility to receive steer as a root. */
  codexAppReceiveSteer?: true;
  codexAppSubstituteKey?: string;
  /** Daemon-authenticated public ingress facts retained only so a worker's
   * deterministic pre-admission principal rejection can be durably rerouted.
   * Never contains CLI transcript or tool output. */
  rerouteEnvelope?: CrossPrincipalInterruptionMessage;
}

/** Exact provider control text plus the host-authenticated caller; no CLI sidecars. */
export type AcceptedCommandInput = Pick<CliTurnPayload, 'content' | 'trustedCaller'>;

/** Durable source metadata captured when a thread reply is staged into
 *  `queuedActivationTail` while `pendingRepo` is still true, so if the pending
 *  opening is stopped and this entry becomes the session's first real user turn,
 *  it can be rebuilt as a full new-topic opening without losing attachments,
 *  mentions, sender attribution, or transport context. */
export interface QueuedActivationOpeningSource {
  attachments?: LarkAttachment[];
  attachmentRefusals?: import('./im/lark/lark-errors.js').ResourceDownloadRefusal[];
  mentions?: LarkMention[];
  sender?: { openId: string; type: 'user' | 'bot'; name?: string };
  substituteTrigger?: SubstituteTrigger;
  acceptedInput?: AcceptedCommandInput;
  codexAppText?: string;
  codexAppApplicationContext?: string;
  codexAppMessageContext?: string;
  linkRefSourceType?: 'user_message' | 'card';
  solo?: boolean;
  traexRpcContextEnabled?: boolean;
}

/** Exact ordered successor retained behind an adapter-ACKed activation. */
export interface QueuedActivationTailEntry {
  id: string;
  order: number;
  /** Epoch ms when this entry was first queued. Preserved across promotion. */
  enqueuedAt?: number;
  userPrompt: string;
  cliInput: CliTurnPayload;
  turnId: string;
  dispatchAttempt?: number;
  /** This inbound directly mentioned this bot; carry its silent receipt across the picker. */
  explicitMention?: boolean;
  /** Optional durable metadata for rebuilding this tail head as a full new-topic
   *  opening when a stopped pre-worker opening makes it the session's first turn. */
  openingSource?: QueuedActivationOpeningSource;
  /** Which runtime may execute this queued turn. `'new'` is stamped when the
   *  entry was admitted while an install-change reclaim was pending: it must
   *  never be injected into the old worker being retired, and it must not keep
   *  that worker alive. Absent/`'old'` entries belong to the current runtime. */
  ownerRuntime?: 'old' | 'new';
}

/** Durable opening/setup state while a repository picker or detached default
 * worktree owns the first turn. Runtime DaemonSession buffers are rebuilt from
 * this record after restart; the record is cleared only with the activation
 * journal's adapter-level ACK. */
export interface PendingRepoSetup {
  acceptedInput?: AcceptedCommandInput;
  mode: 'picker' | 'auto_worktree';
  /** A new Lark topic is waiting for an explicit startup form submission. */
  requiresConfirmation?: true;
  /** Keep a completed checkout available when the first worker admission fails. */
  preparedWorktree?: {
    sources: string[];
    requestedBranch?: string;
    creation: import('./services/git-worktree.js').WorktreeCreation;
    repoDirs?: string[];
    /** Exact per-repository branches to publish before a Riff retry; absent only in records written before this field existed. */
    worktrees?: Array<{ path: string; branch: string }>;
  };
  linkRefMode?: import('./services/link-ref-types.js').LinkRefMode;
  prompt: string;
  rawInput?: string;
  turnId?: string;
  /** Display-only turn id of a pre-worker opening cancelled before its
   *  preparation card could be settled (e.g. daemon restart after Stop).
   *  Used ONLY to terminalize an existing preparation card as `cancelled`
   *  (`existingOnly: true`); never read as an execution, dispatch, or auth id. */
  cancelledCardTurnId?: string;
  baseDir?: string;
  force?: boolean;
  worktreePath?: string;
  branch?: string;
  reuseExisting?: boolean;
  targetSubdir?: string;
  repoCardMessageId?: string;
  codexAppText?: string;
  codexAppApplicationContext?: string;
  codexAppMessageContext?: string;
  attachments?: LarkAttachment[];
  attachmentRefusals?: import('./im/lark/lark-errors.js').ResourceDownloadRefusal[];
  mentions?: LarkMention[];
  inlineMention?: true;
  substituteTrigger?: SubstituteTrigger;
  /** Frozen scoped substitute-steer grant for the opening turn; survives a
   *  daemon restart while the repo-selection setup is still pending. */
  codexAppSubstituteKey?: string;
  sender?: { openId: string; type: 'user' | 'bot'; name?: string };
}

export interface CodexAppEffortResult {
  status: 'applied' | 'future_only' | 'invalid' | 'unavailable' | 'error';
  choices?: string[];
  reason?: 'step_model_switching_disabled' | 'target_unavailable' | 'cli_next_turn' | 'cli_menu_unavailable' | 'shared_adopt';
  /** Qoder only: outcome of compensating an ambiguous native effort write. */
  rollback?: 'succeeded' | 'failed';
  observedModel?: string;
  observedReasoningEffort?: string | null;
}

export interface QoderConfigResult {
  status: 'applied' | 'future_only' | 'invalid' | 'unavailable' | 'error' | 'superseded';
  model?: string;
  reasoningEffort?: string | null;
  choices?: string[];
  reason?: string;
  /** Terminal outcome for an earlier future_only acknowledgement. */
  deferredFinal?: true;
  /** Whether the pre-switch runtime was actually restored after a rejection. */
  rollback?: 'succeeded' | 'failed';
  /** Observed runtime after the operation/compensation, including failures. */
  observedModel?: string;
  observedReasoningEffort?: string | null;
}

export interface QoderModeResult {
  status: 'applied' | 'future_only' | 'invalid' | 'unavailable' | 'error' | 'superseded';
  mode?: import('./services/qoder-acp.js').QoderAcpModeId;
  /** Correlation id of the daemon→worker control request (present on worker replies). */
  requestId?: string;
  choices?: string[];
  reason?: string;
  /** Terminal outcome for an earlier future_only acknowledgement. */
  deferredFinal?: true;
  /** Whether the pre-switch mode was actually restored after a rejection/cancellation. */
  rollback?: 'succeeded' | 'failed';
  /** Observed mode after the operation/compensation, including failures. */
  observedMode?: string;
}

/** Messages sent from Daemon to Worker */
type DaemonToWorkerBase =
  /** daemon 已持久化真实后端与 target，worker 此时才允许创建终端。 */
  | { type: 'persistent_backend_target_ack'; persistId: string }
  | ({ type: 'internal_parent_park' } & import('./core/internal-parent-park-control.js').InternalParkControlRequest)
  | { type: 'goal_update_ack'; signature: string }
  /** The turn's last reply card settled and the bot has replyCardRecap on:
   *  once the CLI sits idle, report its terminal unfocused so that Claude Code
   *  writes its away summary (services/away-summary-focus.ts). */
  | { type: 'away_summary_focus'; turnId: string }
  /** replyCardRecap was switched off after a request: cancel its wait and,
   *  if botmux had reported focus out, report it back. */
  | { type: 'away_summary_focus_cancel' }
  | { type: 'runtime_contract_reserved'; bindingId: string; mayStart: boolean; runtime?: import('./services/session-contract.js').RuntimeRef;
      /** Set with `mayStart: false` when no lifecycle operation takes the start over. */
      startRefusal?: import('./services/runtime-reservation.js').RuntimeStartRefusal }
  | { type: 'runtime_binding_aborted_ack'; bindingId: string }
  | { type: 'continuation_failure_ack'; bindingId: string; execution: import('./services/session-contract.js').ExecutionRef }
  /** The host refused this binding; the worker returns to its predecessor. */
  | { type: 'runtime_binding_refused'; bindingId: string }
  /** Physical identity only; older workers safely ignore this message type. */
  | { type: 'runtime_contract_physical_assigned'; bindingId: string; runtime: import('./services/session-contract.js').RuntimeRef }
  | { type: 'runtime_contract_assigned'; bindingId: string; runtime: import('./services/session-contract.js').RuntimeRef; mayExecute: boolean; /** Physical binding only; readiness and execution grants remain pending. */ physicalOnly?: true; executions?: import('./services/session-contract.js').ExecutionRef[]; admissionStates?: import('./services/session-contract.js').ExecutionAdmissionState[]; observedExecutions?: Array<{ runtime: import('./services/session-contract.js').RuntimeRef; execution: import('./services/session-contract.js').ExecutionRef }>; /** The host evaluated observer grants for this binding's native identity; executions absent from observedExecutions will not be granted to it. */ observerDecision?: true; continuation?: import('./services/session-contract.js').RuntimeExecutionContinuationResult }
  | { type: 'execution_contract_assigned'; bindingId: string; execution: import('./services/session-contract.js').ExecutionRef }
  | import('./services/universal-output-handoff.js').OutputHandoffReceipt
  | import('./services/final-output-handoff.js').FinalOutputAccepted
  | { type: 'structured_turn_not_collected_ack'; turnId: string; noticeId: string }
  /** A version-gated launch notice was visibly delivered, accepted by the
   * outbox, or superseded by a newer report; the worker may stop reporting it. */
  | { type: 'cli_launch_notice_ack'; key: string }
  /** Durable shared-thread cleanup succeeded; the worker may drop its snapshot. */
  | { type: 'shared_thread_attached_ack'; threadId: string; cliGeneration?: number }
  | { type: 'scheduled_input_admitted'; requestId: string; decision: import('./core/scheduled-input-admission.js').ScheduledInputAdmission }
  | { type: 'deployment_continuation_cancelled'; requestId: string; ok: boolean }
  | { type: 'codex_cli_effort'; requestId: string; effort: string; deadline: number }
  | { type: 'codex_cli_effort_cancel'; requestId: string }
  | { type: 'codex_app_effort'; requestId: string; effort: string }
  | { type: 'atomcode_effort'; requestId: string; effort: string }
  | { type: 'atomcode_config'; requestId: string; model?: string; effort?: string }
  | { type: 'onlyloops_effort'; requestId: string; effort: string }
  | { type: 'onlyloops_config'; requestId: string; model?: string; effort?: string; clearEffort?: boolean }
  | { type: 'qoder_effort'; requestId: string; effort: string; awaitApply?: boolean }
  | { type: 'qoder_control_cancel'; requestId: string }
  | { type: 'qoder_config'; requestId: string; model?: string; effort?: string; effortOptional?: boolean }
  | { type: 'qoder_mode'; requestId: string; mode: import('./services/qoder-acp.js').QoderAcpModeId; awaitApply?: boolean }
  | { type: 'codex_app_guide_queue'; requestId: string; generation: string; turnEpoch: number; tailId: string }
  | { type: 'codex_app_interrupt'; requestId: string; generation: string; turnEpoch: number }
  | { type: 'worker_ipc_probe' }
  | { type: 'observe_terminal_tail'; requestId: string; sessionId: string; lines: number }
  | { type: 'protected_mcp_secret_channel_result'; requestId: string; ok: boolean; error?: string }
  | { type: 'traex_model_pool_prune_result'; requestId: string; result: import('./services/traex-model-pool-prune.js').TraexModelPoolPruneResult }
  | { type: 'traex_model_load_result'; requestId: string; snapshot: import('./services/traex-model-load-cache.js').SerializedTraexModelLoadSnapshot | null; source?: import('./services/traex-model-load-cache.js').TraexModelLoadSource; unavailableReason?: string; readContextKey?: string }
  | { type: 'plugin_result_delivery_check'; requestId: string; deliveryRequestId: string }
  | { type: 'plugin_result_delivery_result'; requestId: string; ok: boolean; messageIds?: string[]; error?: string }
  | { type: 'link_ref_register_result'; requestId: string; ok: boolean; companion?: string; stats?: Partial<import('./services/link-ref-types.js').LinkRefExtractionStats>; error?: string }
  | { type: 'link_ref_resolve_result'; requestId: string; ok: boolean; payload?: import('./services/link-ref-resolver.js').ResolvedOutboundLinkRefs; error?: string }
  | { type: 'link_ref_restore_mode_result'; requestId: string; mode?: 'enabled'; error?: string }
  | { type: 'init'; promptDisplayText?: string; executionCapacityObservation?: import('./services/execution-capacity-observer.js').ExecutionCapacityObservationIntent; internalTaskExecution?: true; internalParentWaitEnabled?: true; sessionTmpRoot?: string; bytedcliContainment?: import('./core/bytedcli-broker-containment.js').BytedcliWorkerContainment; substituteReadOnly?: Session['substituteReadOnly']; substituteToldTurnIds?: string[]; guestGuard?: Session['guestGuard']; readOnlyTools?: import('./core/read-only-tool-options.js').ReadOnlyToolOptions; readOnlyExtensions?: import('./core/read-only-tool-options.js').ReadOnlyExtensionConfig[]; scheduledRun?: Session['scheduledRun']; scheduledRuns?: Session['scheduledRuns']; taskContinuationSourceRegistry?: import('./core/task-continuation-caller.js').TaskContinuationSourceRegistry; oncallTraceDir?: string; oncallTraceBytedcli?: true; deploymentContinuation?: import('./services/deployment-continuation.js').DeploymentContinuation; sessionId: string; chatId: string; chatType?: 'group' | 'p2p'; nativeGroupSubstitute?: { ownerOpenId: string; threadId?: string }; rootMessageId: string; workingDir: string; cliId: string; cliRuntime?: import('./adapters/cli/runtime.js').CliRuntimeSnapshot; cliPathOverride?: string; cliConfigDir?: string; codexProfile?: string; codexProfileHome?: string; cliUpgrade?: import('./core/cli-version-history.js').CliUpgrade; cliVersion?: string; wrapperCli?: string; cliLaunchMode?: CliLaunchMode; launchShell?: string; model?: string; modelBackendVariant?: 'standard' | 'max'; turnTimeoutMs?: number; turnInactivityTimeoutMs?: number; dshProfile?: string; dshRuntime?: 'official' | 'tui'; reasoningEffort?: 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra'; qoderReasoningEffort?: import('./services/qoder-model-catalog.js').QoderReasoningEffort; qoderPermissionMode?: import('./services/qoder-permission-mode.js').QoderPermissionMode; codexAppResumePin?: 'model' | 'model-effort'; reasoningEffortOptional?: boolean; claudeAdvisor?: import('./services/claude-advisor-session.js').ClaudeAdvisorLaunch; serviceTier?: CodexServiceTier; disableCliBypass?: boolean; noProgressNotify?: import('./services/no-progress-notify-policy.js').NoProgressNotifyPolicy; codexBrowser?: import('./core/codex-browser-config.js').CodexBrowserConfig; codexRpcInput?: boolean; codexAuthSync?: import('./services/codex-auth-sync.js').CodexAuthSyncMode; credentialsSourceDir?: string; triggerUserAuth?: import('./services/trigger-user-auth.js').TriggerUserAuthConfig; larkToolTriggerUserAuth?: import('./services/trigger-user-auth.js').TriggerUserAuthConfig; larkToolBinding?: boolean; v3EphemeralLarkIdentity?: true; existingAppServerEndpoint?: string; sharedServer?: import('./core/existing-app-server.js').SharedServerBinding; sharedThreadDefaults?: Pick<Session, 'model' | 'reasoningEffort'>; startupCommands?: string[]; initialNativeRename?: string; envPolicy?: import('./core/env-policy.js').EnvPolicy; env?: Record<string, string>; envUnset?: string[]; envFingerprint?: string; replyStyle?: import('./im/lark/reply-card-style.js').ReplyStyleConfig; sandbox?: boolean | 'off' | 'readonly' | 'oncall' | 'scratch'; scratchStorage?: 'tmpfs' | 'disk'; scratchTmpfsSizeMb?: number; scratchDenyPaths?: string[]; sandboxPaths?: { readWrite?: string[]; readOnly?: string[]; deny?: string[] }; sandboxHidePaths?: string[]; sandboxReadonlyPaths?: string[]; sandboxNetwork?: boolean; sandboxNetworkPolicy?: import('./core/sandbox-network-policy.js').SandboxNetworkPolicy; sandboxWithholdBotSecret?: boolean; protectedResults?: boolean; protectedResultTools?: import('./core/plugins/mcp/protected-result-policy.js').ProtectedResultToolsConfig; assistantTemplateDir?: string; assistantOwnerOpenId?: string; readIsolation?: boolean; readDenyExtraPaths?: string[]; autoWorktreeFallbackDir?: string; daemonBootId?: string; backendType: BackendType; /** True when backendType was the retired `pty` spelling before normalization; lets the worker preserve the OSC-CLI → tmux migration preference. */ legacyPtyBackend?: boolean; hcHerdrTabTitle?: string; herdrIdlePollMaxMs?: number; persistentBackendTarget?: PersistentBackendTarget; nativeStatusRelayWitness?: NativeStatusRelayWitness; backendConfig?: RiffBackendConfig | MojoConfig | RemoteRunnerConfig | HerdrBackendConfig; remoteBackendState?: RemoteRunnerBackendState; remoteResumeMode?: 'reattach' | 'rebuild' | 'close-control' | 'orphan-reconcile'; riffParentTaskId?: string; riffRepoDirs?: string[]; deferredScheduleRun?: Session['deferredScheduleRun']; nativeSessionTitle?: string; nativeSessionTitlePrompt?: string; prompt: string; promptCodexAppInput?: CodexAppTurnInput; promptLocalImages?: string[]; linkRefMode?: 'observe' | 'enabled'; queuedActivationToken?: string; resume?: boolean; forkSession?: boolean; forkSourceSessionId?: string; allowSharedResumeImport?: boolean; cliSessionId?: string; originalSessionId?: string; ownerOpenId?: string; webPort?: number; larkAppId: string; larkAppSecret: string; larkHosted?: boolean; larkClientAssertion?: import('./im/lark/client-assertion.js').LarkClientAssertionConfig; apiOnly?: boolean; replyDelivery?: 'send' | 'transcript'; replyDeliveryLegacy?: 'send' | 'transcript'; promptInjection?: 'default' | 'none'; promptCacheTtl?: import('./services/prompt-cache-policy.js').PromptCacheTtl; claudeCodeIsolation?: import('./services/claude-mcp-isolation-policy.js').ClaudeCodeMcpIsolationConfig; solo?: boolean; leadOnly?: boolean; hideLocalAddresses?: true; goalStatusCard?: true; followUpReply?: true; publicProgressCard?: true; foldBackgroundUpdates?: true; kimiCacheExpiryAutoCompact?: true; workflowNodeSession?: true; captureTurnFailureDiagnostics?: true; loadedBotsConfigPath?: string; loadedBotsConfigProvenance?: import('./core/config-dir.js').BotsConfigProvenance; brand?: 'feishu' | 'lark'; openApiBaseUrl?: string; botName?: string; groupJoinPrompt?: string; groupJoinTitleBootstrap?: { digest: string; length: number }; botOpenId?: string; locale?: 'zh' | 'en'; turnId?: string; replyTurnId?: string; dispatchAttempt?: number; durablePrimaryInbox?: true; queueAfterActiveTurn?: true; atMostOnce?: boolean; codexAppDispatchId?: string; codexAppSteerable?: true; codexAppReceiveSteer?: true; codexAppSubstituteKey?: string; codexAppRecoveredDispatches?: CodexAppDispatchLedgerEntry[]; codexAppGenerationCommits?: CodexAppGenerationCommit[]; vcMeetingImTurnOrigin?: VcMeetingImTurnOrigin; trustedCaller?: TrustedCaller; trustedController?: TrustedCaller; pluginBindings?: string[]; protectedMcpPolicy?: import('./core/protected-mcp-capabilities.js').ProtectedMcpWorkerPolicy; protectedHttpEgressPolicy?: import('./core/protected-http-egress.js').ProtectedHttpEgressWorkerPolicy; protectedLoopbackProxyAttestation?: { secret: string; workerGeneration: number }; skillPolicy?: BotSkillPolicy; skillPluginDir?: string; skillSystemPrompt?: string; skillReadonlyRoots?: string[]; compiledWiki?: CompiledWikiConfig; wikiReadonlyRoots?: string[]; wikiEffectiveDenyRoots?: string[]; wikiRoot?: string; wikiIndexPath?: string; wikiSystemPrompt?: string; deferredWikiIndex?: string; pendingWikiIndexFingerprint?: string; deliveredPromptCatalog?: Session['deliveredPromptCatalog']; adoptMode?: boolean; adoptSource?: 'tmux' | 'herdr' | 'zellij'; adoptTmuxTarget?: string; adoptZellijSession?: string; adoptZellijPaneId?: string; adoptHerdrSessionName?: string; adoptHerdrTarget?: string; adoptHerdrPaneId?: string; adoptPaneCols?: number; adoptPaneRows?: number; bridgeJsonlPath?: string; adoptCliPid?: number; adoptCwd?: string; adoptRestoredFromMetadata?: boolean; runnerBuildId?: string; persistedRunnerBuildId?: string; restartAttemptId?: string; statuslineLaunchGen?: string; managedOriginAckGeneration?: number; turnCallerOpenId?: string ; enqueuedAt?: number }

    & { codexModelRoute?: import('./core/codex-route-config.js').CodexGateway;
      traexAutoModel?: import('./services/traex-auto-model.js').TraexAutoModelConfig;
      resumeInWorkingDir?: true;
      codexAppProgress?: 'compact' | 'detailed';
      cotMaxSegments?: number;
      cotShowThinking?: boolean;
      traexModelLoadCache?: true;
      codexModelPinApply?: import('./services/codex-model-selection.js').CodexModelPinApply }
    & {
      antigravityQuotaHistory?: readonly CliUsageLimitState[];
      antigravityActiveQuota?: CliUsageLimitState;
      antigravityQuotaCursor?: import('./services/antigravity-quota-state.js').AntigravityQuotaRecoveryCursor;
    }
    & { reconcileQueuedActivation?: import('./services/queued-activation-reconcile.js').ReconcileQueuedActivationHint }
  /** `model` rides along on every turn for the SAME reason the restart IPC carries
   *  it: the crash-loop park recovery respawns the CLI from inside the worker on
   *  the next message, with no restart IPC to refresh the snapshot. Same
   *  three-state contract (undefined = not carried → keep snapshot; null = launch
   *  with no model). It never affects the CLI already running. */
  | { type: 'request_next_step'; turnId: string; dispatchAttempt?: number; userPrompt?: string; answer: string }
  | { type: 'message'; displayText?: string; scheduledRun?: Session['scheduledRun']; queueAfterActiveTurn?: true; /** Wait for the active turn only when its sender is someone else. */ queueIfOtherSender?: true; foreignBotInput?: true; steeredBotInput?: true; content: string; nativeQuestionAnswer?: { requestId: string }; codexAppInput?: CodexAppTurnInput; localImages?: string[]; linkRefMode?: 'observe' | 'enabled'; nativeSessionTitle?: string; nativeSessionTitlePrompt?: string; turnId?: string; eligibilityRecoveryOriginTurnId?: string; replyTurnId?: string; dispatchAttempt?: number; durablePrimaryInbox?: true; codexAppDispatchId?: string; codexAppSteerable?: true; codexAppReceiveSteer?: true; codexAppSubstituteKey?: string; activeTurnSteer?: true; steerSenderOpenId?: string; queuedActivationToken?: string; vcMeetingImTurnOrigin?: VcMeetingImTurnOrigin; trustedCaller?: TrustedCaller; trustedController?: TrustedCaller; rerouteEnvelope?: CrossPrincipalInterruptionMessage; atMostOnce?: true; mojoLivePatch?: MojoLivePatch; model?: string | null; codexModelRoute?: import('./core/codex-route-config.js').CodexGateway | null; reasoningEffort?: import('./services/codex-reasoning-effort.js').CodexReasoningEffort | null; qoderReasoningEffort?: import('./services/qoder-model-catalog.js').QoderReasoningEffort | null; codexAppResumePin?: 'model' | 'model-effort' | null; reasoningEffortOptional?: boolean; claudeAdvisor?: import('./services/claude-advisor-session.js').ClaudeAdvisorLaunch | null; larkToolBinding?: boolean | null; triggerUserAuth?: import('./services/trigger-user-auth.js').TriggerUserAuthConfig | null; replyDelivery?: 'send' | 'transcript'; startupCommands?: string[] | null; launchShell?: string | null; qoderPermissionMode?: import('./services/qoder-permission-mode.js').QoderPermissionMode | null; disableCliBypass?: boolean; taskContinuation?: TaskContinuationDispatchMarker; turnCallerOpenId?: string; purgeUndersizedImages?: true; purgeToolImages?: true; failedTurnRewind?: FailedTurnRewindDirective ; enqueuedAt?: number ; queueHandoffId?: string }
  | { type: 'codex_app_dispatch_persisted'; requestId: string; ok: boolean; error?: string }
  /** Daemon applied (or explicitly refused) one exact managed-origin generation.
   *  Optional request ids on the corresponding publication keep old peers compatible. */
  | { type: 'managed_turn_origin_applied'; sessionId: string; requestId: string; workerGeneration: number; turnId?: string; dispatchAttempt?: number; capability: string; ok: boolean; error?: string }
  /** Answer to a `final_output` that carried `persistAckRequestId`: `ok` once
   *  the daemon durably handed the final off (or deliberately did not post
   *  it); false keeps the provider's copy for a later re-attach. */
  | { type: 'final_output_persisted'; requestId: string; ok: boolean }
  /** Literal slash-command passthrough. `followUpContent` rides along so the
   *  worker enqueues it strictly AFTER the slash command's Enter — two separate
   *  IPCs would race: process.on('message') handlers don't serialize, and the
   *  raw_input branch awaits 200ms between sendText and Enter, a window where
   *  a separate `message` IPC could write into the PTY first. */
  | { type: 'terminal_effort_writeback_ack'; nonce: string; preference: string }
  | { type: 'raw_input'; content: string; turnId?: string; trustedController?: TrustedCaller; followUpContent?: string; followUpDisplayText?: string; followUpTurnId?: string; followUpCodexAppInput?: CodexAppTurnInput; followUpLocalImages?: string[]; queuedActivationToken?: string; mojoLivePatch?: MojoLivePatch; turnCallerOpenId?: string; requireSafeComposer?: true ; enqueuedAt?: number ; queueHandoffId?: string ; followUpEnqueuedAt?: number ; compactCardAction?: true }
  | { type: 'antigravity_btw'; question: string; messageId: string; nativeSessionId: string }
  | { type: 'codex_app_btw'; question: string; messageId: string; nativeSessionId: string }
  /** Rename the current CLI-native interactive session. The worker queues this
   *  administrative slash command until the TUI is idle and does not treat it
   *  as a model turn. Only adapters declaring buildSessionRenameCommand handle
   *  it; all other CLIs ignore it. */
  | { type: 'rename_session'; title: string }
  | { type: 'close'; requestId?: string; codexCleanupRelease?: import('./services/codex-cleanup-release.js').CodexCleanupRelease }
  | { type: 'close_commit'; requestId: string }
  | { type: 'close_abort'; requestId: string }
  /** Fence new remote writes, drain accepted writes, and report exact lineage. */
  | { type: 'remote_shutdown_prepare'; requestId: string; drainTimeoutMs?: number; operationTimeoutMs?: number }
  /** Final lineage is durable; detach the worker generation. */
  | { type: 'remote_shutdown_commit'; requestId: string }
  /** Shutdown could not commit; restore remote write admission. */
  | { type: 'remote_shutdown_abort'; requestId: string; operationTimeoutMs?: number }
  /** Retire only this worker/observer during a routing transfer. Persistent
   * backends and Riff keep their owned CLI/task alive for the replacement
  * worker to reattach; PTY keeps its historical cold-resume behavior. */
  | { type: 'detach_for_transfer'; requestId: string }
  /** Keep terminal viewers reconnecting when a successor is about to start. */
  | { type: 'suspend'; willReplace?: boolean }
  /** The CLI's UserPromptSubmit hook ran. `fingerprint`/`prefix` are the raw
   *  identity of the prompt as the hook received it; `keyCandidates` optionally
   *  adds the one-layer `<pasted_content>`-unwrapped identity for candidate
   *  disambiguation in the worker's written-input ledger (raw first). */
  | { type: 'prompt_submitted'; at?: number; fingerprint?: string; prefix?: string; keyCandidates?: Array<{ fingerprint: string; prefix?: string }>; nativeWake?: { requestId: string; taskIds: string[]; turnId?: string; dispatchAttempt?: number; /** Daemon admitted this exact attempt with no live turn; the worker must fence any current authority before side effects. */ ownerlessAdmission?: true } }
  /** Kill the CLI and respawn it with --resume. `updateWorkingDir`（可选）
   *  用于角色切换的 cwd-move respawn：respawn 前把 worker 侧 lastInitConfig
   *  收敛到新目录，让 CLI 在新 cwd 冷启动（新 CLAUDE.md/记忆索引开场注入）
   *  同时 --resume 续回对话上下文。`attemptId` 关联手工 restart 的完成回执。
   *  `reason` 区分算子手动 restart 与 CLI 崩溃自动重启（影响开场上下文/通知）。
   *  `env`（可选）携 daemon 侧最新的 per-bot env（bots.json `env`）：worker
   *  在 respawn 前全量覆盖 lastInitConfig.env，使 dashboard 改完 env 后
   *  /restart 真正生效（否则 live-worker restart 一直用 fork 时刻的旧快照）。
   *  三分态：undefined = 不携带（旧 daemon / 兜底，worker 保持快照不动）；
   *  null = 明确清空（dashboard 清除了 env，worker 移除快照）。 */
  | { type: 'restart'; topicEffort?: import('./utils/traex-session-effort.js').TraexTopicEffortRestart; reason?: 'operator' | 'cli_crash' | 'account_rotation' | 'eligibility_recovery'; attemptId?: string; allowUnconfirmedActivationReplay?: true; launchSettingChange?: true; updateWorkingDir?: string; env?: Record<string, string> | null; envUnset?: string[] | null; envFingerprint?: string; mojoLivePatch?: MojoLivePatch; model?: string | null; codexModelRoute?: import('./core/codex-route-config.js').CodexGateway | null; reasoningEffort?: import('./services/codex-reasoning-effort.js').CodexReasoningEffort | null; qoderReasoningEffort?: import('./services/qoder-model-catalog.js').QoderReasoningEffort | null; codexAppResumePin?: 'model' | 'model-effort' | null; reasoningEffortOptional?: boolean; claudeAdvisor?: import('./services/claude-advisor-session.js').ClaudeAdvisorLaunch | null; larkToolBinding?: boolean | null; triggerUserAuth?: import('./services/trigger-user-auth.js').TriggerUserAuthConfig | null; codexRpcInput?: boolean;
      traexAutoModel?: import('./services/traex-auto-model.js').TraexAutoModelConfig | null;
      codexModelPinApply?: import('./services/codex-model-selection.js').CodexModelPinApply | null;
      /** Latest bot startupCommands / launchShell for the respawn (a frozen per-session
       *  `/cli` selection keeps its own). Same tri-state; see core/respawn-config-patch.ts. */
      startupCommands?: string[] | null; launchShell?: string | null;
      /** Per-spawn statusline generation token handed to the replacement CLI process. */
      statuslineLaunchGen?: string;
      /** Latest effective replyDelivery for the respawned CLI's prompt and gate (undefined = keep the snapshot). */
      replyDelivery?: 'send' | 'transcript';
      /** Latest Qoder permission mode for the respawn (tri-state; null clears the fork snapshot). */
      qoderPermissionMode?: import('./services/qoder-permission-mode.js').QoderPermissionMode | null;
      /** Latest approval-bypass ceiling for the respawn. */
      disableCliBypass?: boolean }
  /** Lease watchdog fencing: only the exact still-running durable attempt may
   * tear down/restart the CLI. A late command after terminal/current-turn
   * advance is ignored worker-side. */
  | { type: 'expire_durable_turn'; turnId: string; dispatchAttempt: number }
  /** Daemon boot found a dispatched receipt from the previous receiver boot.
   * The new worker cannot prove the persistent pane's old turn state, so it
   * must fence/tear down that CLI before any replay. */
  | { type: 'reset_ambiguous_receiver'; turnId: string; dispatchAttempt: number }
  // Crash loop: daemon gave up auto-restarting and asks the worker to park a
  // diagnostic shell (bmx-diag-<sid>) preserving the last output. Deferred from
  // onExit so transient auto-restarted exits don't park-then-tear-down.
  // `terminal: false` (backend-outage give-up): only stop and wait for the next
  // message; do not create the bmx-diag shell on a tmux server that just failed.
  | { type: 'park_diagnostic'; terminal?: boolean; failPending?: boolean }
  | {
      type: 'tui_keys';
      keys: string[];
      isFinal: boolean;
      rearmStuckDetector?: boolean;
      stuckNonce?: number;
      stuckCliLifetime?: number;
      stuckPageType?: string;
      cardMessageId?: string;
      selectedText?: string;
    }
  // 白名单 TUI 命令注入（/slash 路由）。cwd 移动不走注入——角色切换用
  // restart+updateWorkingDir 的 respawn，避免绕过 cd 路由的角色库硬校验。
  | { type: 'inject_command'; command: string }
  // Claude Code prompt-cache keep-alive (core/prompt-cache-keepalive.ts): type
  // this one-line prompt into the idle CLI with NO botmux turn identity, then
  // ack with prompt_cache_keepalive_result.
  | { type: 'prompt_cache_keepalive'; text: string }
  /** Session setting 缓存过期自动压缩 changed (core/kimi-cache-expiry.ts). */
  | { type: 'kimi_cache_expiry_auto_compact'; enabled: boolean }
  | {
      type: 'tui_text_input';
      keys: string[];
      text: string;
      cardMessageId?: string;
    }
  // CoCo AskUserQuestion 作答：daemon 在 ask 结算后下发，worker 等原生 picker 渲染后
  // 用 navKeys 驱动它选择+导航。needsReviewSubmit=true（多题）时 navKeys 停在 Review
  // 屏，worker 再补一记 Enter 提交；单题 navKeys 直接提交（无 Review）。comment 非空
  // 表示用户用自由文本作答：navKeys 把光标移到第一题 "Type something"，worker 输入
  // 文本后补一记 Enter 提交（多题自由文本不完整支持）。
  | { type: 'coco_drive_picker'; navKeys: string[]; needsReviewSubmit: boolean; comment?: string | null }
  | { type: 'set_display_mode'; mode: DisplayMode }
  | { type: 'set_locale'; locale: 'zh' | 'en' }
  /** The bot's followUpReply switch changed while this worker runs. */
  | { type: 'set_follow_up_reply'; enabled: boolean }
  /** The bot's foldBackgroundUpdates switch changed while this worker runs. */
  | { type: 'set_fold_background_updates'; enabled: boolean }
  /** A non-progress folded-turn reply was actually delivered by the daemon.
   *  Only this receipt lets the worker leave its text out of the host final. */
  | { type: 'absorbed_reply_delivered'; turnId: string; dispatchAttempt?: number; replyUuid: string }
  | { type: 'absorbed_reply_skipped'; turnId: string; dispatchAttempt?: number; replyUuid: string }
  /** `stopTurnId`：点的是哪一轮的停止；CLI 还没画出输入框时只撤这一条。
   *  `laterTurnIds`：没指明轮次的停止点完之后才来的消息，不撤也不打断。 */
  | { type: 'term_action'; key: TermActionKey; stopTurnId?: string; laterTurnIds?: string[] }
  /** Exact turn-level interruption. The worker verifies `turnId` against its
   * own active turn before injecting Ctrl+C and acknowledges the result. */
  | { type: 'interrupt_turn'; requestId: string; turnId: string; modelRemoval?: {
      model: string; launchGeneration: string;
      observation: import('./core/model-removal-interrupt.js').ModelRemovalObservation;
    } }
  /** Remote Runner `/stop`: interrupt whatever turn the worker is running and
   * report what the provider proved before `deadline` (epoch ms). `issuedAt`
   * is the stop message's create_time; a turn submitted clearly after it is
   * left alone. */
  | { type: 'stop_active_turn'; requestId: string; deadline: number; issuedAt?: number; target?: { turnId: string; dispatchAttempt?: number } }
  /** Cancel an exact unsubmitted turn while init/backend startup is still
   *  pre-ready. Distinct from interrupt_turn: no active runtime is required. */
  | { type: 'cancel_queued_turn'; requestId: string; turnId: string }
  /** Release a worker-local Antigravity eligibility restart hold after the
   *  daemon cancelled the recovery. No CLI interrupt byte is sent. */
  | { type: 'antigravity_eligibility_recovery_cancel'; turnId: string }
  | { type: 'refresh_screen' }
  // Claude-family SessionStart 信号：CLI hook 经 `botmux session-ready` 调到
  // daemon。requestId 让 daemon 等到 worker 已清掉启动选择器留下的旧 prompt
  // 证据再回复 hook，避免 Claude 在 worker 重置前继续渲染真正输入框。
  // source = SessionStart 的 startup/resume/… 。
  | { type: 'session_ready'; source?: string; requestId?: string }
  | { type: 'claude_compaction_start'; startedAtMs: number; requestId?: string }
  // 结构化「回合空闲」信号：CLI 进程内的集成（当前只有 dsh-tui 的 cordis
  // wrapper 插件，在 agent/status 落到 idle 时）经 `botmux __turn-idle-v2` 调到
  // daemon，daemon 再转给该会话的 worker → idleDetector.fireIdle()。
  //
  // turnId / dispatchAttempt 是**上报者在 agent/status 回调里当场冻结**的 worker
  // 已发布活动回合（协议 v2 的 claim；不是凭据——凭据是 per-dispatch capability，
  // daemon 侧校验后还会把 claim 绑定到该 capability 对应的 live origin）。冻结必须
  // 发生在事件时：命令跑在 detached 子进程里，等到它 exec 时 worker 可能已经写下下
  // 一轮（dsh-tui busy 期 steer），事后再读 marker 会让 A 轮的报告自称 B。worker 侧
  // 必须把 claim 与本进程当前回合、当前 dispatch 代际逐字比对，不一致（含缺代际）
  // 一律丢弃：宁可让这一轮晚一轮由别的证据收口，也不能把一个正忙的 CLI 判成空闲
  // （会提前写消息、提前翻卡片）。seq / pid 只用于诊断。
  | { type: 'turn_idle'; turnId?: string; dispatchAttempt?: number; seq?: number; pid?: number }
  // Claude StopFailure：回合因 API 错误结束（这条路径不跑 Stop hook）。CLI hook 经
  // `botmux __claude-stop-failure-v1` 调到 daemon，daemon 校验后转给 worker。
  // turnId / dispatchAttempt 是上报者读到的 active-turn marker（claim，不是凭据）。
  // report 须来自本会话的 Claude 进程；宽限期后若 transcript 没把这次失败呈现出来，
  // worker 为仍无终态、且与 claim 逐字相符的当前回合补发终态，没有可收口的回合时
  // 改发一条提示。
  | {
    type: 'claude_stop_failure';
    report: import('./services/claude-stop-failure.js').ClaudeStopFailureReport;
    turnId?: string;
    dispatchAttempt?: number;
  };

export type DaemonToWorker = DaemonToWorkerTransport & {
  sessionCommand?: import('./services/session-contract.js').SessionCommandContext;
  traexNativeContextReceipt?: import('./core/traex-native-context.js').TraexNativeContextReceipt;
};

type DaemonToWorkerTransport = DaemonToWorkerBase extends infer Message
  ? Message extends { type: 'init' }
    ? Omit<Message, 'loadedBotsConfigPath' | 'adoptSource'> & {
        triggerEnv?: Record<string, string>;
        sessionTag?: SessionTagState;
        adoptSource?: 'tmux' | 'herdr' | 'zellij' | 'orca';
        adoptOrcaIdentity?: import('./services/orca-cli.js').OrcaExpectedTerminalIdentity;
        adoptOrcaSizeVerified?: boolean;
        loadedBotsConfigPath?: string;
        loadedBotsConfigProvenance?: import('./core/config-dir.js').BotsConfigProvenance;
        feedback?: import('./services/feedback-policy.js').FeedbackPolicy;
        cliInstanceBinding?: import('./services/codex-instance-pool.js').SessionCliInstanceBindingV1;
        terminalCardEpoch?: string;
        /** Daemon-owned durable headless provenance, never taken from CLI env. */
        headless?: Pick<NonNullable<Session['headless']>, 'id' | 'source'>;
        traexAutoModelRuntime?: import('./services/traex-auto-model.js').TraexAutoModelRuntimeState;
        /** Experimental, off by default: only an explicit true lets the worker
         *  suppress a failure notice after an exact acknowledged final. */
        suppressDeliveredFinalFailureNotice?: boolean;
        /** Explicit, off-by-default ordinary bridge handoff negotiation. */
        sessionContract?: import('./services/session-contract.js').SessionContractBootstrap;
        settledTurnTerminals?: Array<{ turnId: string; status: 'completed' }>;
        finalOutputHandoff?: { version: 1 | 2; token: string; admitNew?: boolean; frozenImOnly?: true };
        /** Daemon persists and ACKs structured missing-final notices. Without
         * this bit workers retain legacy single-send/no-silent-display behavior. */
        structuredNoticeAck?: true;
      }
    : Message
  : never;

/** One node of the native CoT (thinking process) message, in transcript
 *  order. `thinking` (the model's private reasoning) renders as folded
 *  reasoning messages (`REASONING_MESSAGE_*`), `text` (mid-turn narration
 *  addressed to the user between tool calls) renders as exposed assistant
 *  text messages (`TEXT_MESSAGE_*`), and `tool_call` / `tool_result` render
 *  as the tool timeline (icon + args + result). The worker truncates
 *  args/results before shipping.
 *
 *  Keeping `thinking` and `text` distinct lets mid-turn narration surface
 *  outside the thinking fold and lets `cotShowThinking: false` hide private
 *  reasoning while keeping narration and tool calls visible. */
export type CotEntry =
  | { kind: 'thinking'; text: string }
  /** Assistant narration addressed to the user, mid-turn. Not reasoning —
   *  it is the running commentary a long agentic turn writes between tool
   *  calls, dropped from the final reply card by `trailingAssistantText`. */
  | { kind: 'text'; text: string }
  | {
    kind: 'tool_call'; id: string; name: string; args: string;
    /** Worker-only display projection, never accepted from signed runner input. */
    compact?: true;
    /** 转写层从**未截断**的完整 input 提取的单行主题（command / file_path /
     *  …），气泡工具节点标题的首选载体：args 会被截到 600 字符，长命令 /
     *  大 content 的 Write 一截就解析不出主题。缺省时（旧世代 worker）渲染层
     *  回退解析 args。已折叠为单行、≤1000 字符（超长带 `…`）。 */
    subject?: string;
  }
  | { kind: 'tool_result'; id: string; result: string; failed?: true; compactStatus?: 'succeeded' | 'failed' | 'unknown' };

/** A Claude model switch that is still in effect: Claude Code fell back off the
 *  configured model and every later reply is served by `fallbackModel` until the
 *  user runs `/model` to switch back. Observed by the worker from the session
 *  transcript, persisted on the Session, and rendered as one notice line on the
 *  live card. */
export interface ModelFallbackState {
  /** uuid of the transcript record that caused the switch — the stable key for
   *  dedupe and for "is this still the same switch". */
  uuid: string;
  /** 'refusal' = safety guardrails, 'unavailable' = model not usable,
   *  'consent' = quota/billing confirmation. */
  kind: 'refusal' | 'unavailable' | 'consent';
  /** Configured model, as written in the transcript (e.g. `claude-fable-5-1[1m]`). */
  originalModel: string;
  /** Model now serving the session (e.g. `claude-opus-4-8[1m]`). */
  fallbackModel: string;
  /** Raw reason for a non-refusal switch: `overloaded`, `model_not_found`, … */
  trigger?: string;
  /** Refusal category (`cyber`, `bio`, …). */
  apiRefusalCategory?: string;
  observedAt?: string;
  /** Claude session (transcript jsonl basename) this switch happened in. The
   *  notice is per Claude conversation, not per botmux session: `/repo`,
   *  `/adopt` and a resume onto another native session all replace it, and a
   *  record carried across that boundary is either a warning about a
   *  conversation the user is no longer having or one nothing can ever clear.
   *  Absent on state persisted by builds that predate the binding; the next
   *  worker's mandatory seed re-establishes it. */
  claudeSessionId?: string;
}

export interface WorkerFinalOutput {
  /** Antigravity preview handoff: continue its original card/file provider keys. */
  antigravityBackgroundReplyUuid?: string;
  sessionOutputOrigin?: import('./services/session-contract.js').SessionEventContext;
  type: 'final_output';
  /** Worker-side botmux session identity. Daemon validates this before
   *  routing the reply so a stale/wrongly-bound worker cannot post into
   *  another Lark thread. Optional for one release to accept older workers. */
  sessionId?: string;
  /** Native Hermes messages.session_id that actually produced this
   *  content. Daemon uses it as a second consistency check after the
   *  worker-side Hermes state.db filter, catching stale/missing stamps
   *  without making this field the sole source-binding mechanism. */
  sourceHermesSessionId?: string;
  content: string;
  lastUuid: string;
  turnId: string;
  /** Opaque native CLI turn identifier (e.g. Pi opening user entry id,
   *  Claude Code opening user UUID, or Codex turn_id), when observed. */
  nativeTurnId?: string;
  replyTurnId?: string;
  /** Opted-in gateway only. The final can survive a crash without its host terminal. */
  gatewayMergedTurnIds?: string[];
  /** Shared answer for a folded HTTP caller. Discard if that caller has no sink. */
  httpOnly?: true;
  /** Zero-injection terminal input uses normal final rendering, with the
   * reply context captured by terminal_turn_started. */
  terminalLocal?: boolean;
  /** Measured native execution time for this exact turn/attempt, excluding queueing. */
  durationMs?: number;
  /** CLI input time, or the signed native start for a recovered reply without a worker clock. */
  executionStartedAtMs?: number;
  /** Model observed for this exact reply. Presentation only. */
  replyModel?: string;
  replyReasoningEffort?: string;
  /** Durable receiver attempt attribution. Final output suppression is
   *  attempt-scoped so a late attempt-N event cannot affect attempt N+1. */
  dispatchAttempt?: number;
  /** Admission-frozen mode for this exact turn. Absence is disabled. */
  linkRefMode?: 'observe' | 'enabled';
  /** The worker waits for `final_output_persisted` with this id before letting
   * the provider forget the final. */
  persistAckRequestId?: string;
  /** True when this final was re-delivered from `ready.pendingFinals`; the
   * daemon tracks its `remote_final_acknowledged` before retiring a proof owner. */
  pendingFinalRedelivery?: true;
  // Discriminator for the daemon-side renderer. Default ('bridge' /
  // omitted) renders `content` through the regular markdown card. The
  // local-turn variants ship the user prompt as a separate field so
  // the daemon can lay it out in a quoted block (rather than the
  // worker stitching label + user + assistant into one markdown blob,
  // which mixes presentation with payload).
  kind?: 'bridge' | 'local-turn' | 'local-turn-headless';
  /** DSH autonomous native follow-up. A synthetic late-recovery turnId gives it
   *  an independent final/protected effect identity; replyTurnId anchors the
   *  original IM request. The daemon admits it only to that original IM sink,
   *  never to an already-settled HTTP wait/async result. */
  dshFollowUp?: true;
  /** True when `content` is the worker's FAILED-turn fallback notice (a
   *  provider/gateway error card), not a model answer. The daemon uses it
   *  to @mention a human on the failure card when the session has no human
   *  recipient (bot-to-bot dispatch), so model-service outages don't pass
   *  silently. Presentation-only — never affects turn settlement. */
  turnFailed?: boolean;
  /** Structured failed terminal accompanying the diagnostic; never model text. */
  turnFailureCode?: string;
  /** Redacted terminal diagnostic only, without partial model text. May
   * surface as auxiliary failure UI when a loud trigger hides its answer. */
  turnFailureNotice?: string;
  /** A signed Codex App final whose native terminal was interrupted. */
  codexAppCancelled?: true;
  /** Confirmed by the signed native final; only the IM renderer uses the retry hint. */
  codexAppRateLimitRetryLabel?: string;
  /** True when `content` is the worker's "completed but no final text matched"
   *  diagnostic, not a model answer: it must not count as the turn's delivered
   *  final reply. Presentation is unchanged. */
  emptyCompletedNotice?: boolean;
  /** The transcript bridge recovered this turn from its journal after a
   *  restart: which turn the reply answers, for a note above it. Presentation
   *  only and outside the output's identity, so a recovered re-emit still
   *  matches the live emit of the same reply. */
  restoredTurn?: import('./services/restored-turn-label.js').RestoredTurnLabel;
  userText?: string;
  /** Two-phase Codex App final settlement; daemon persists before ACKing worker. */
  codexAppSettlement?: {
    requestId: string;
    generation: string;
    seq: number;
    dispatchId: string;
    /** Real completion instant / native execution span for the terminal the
     *  daemon synthesizes from this settlement. The daemon persists that
     *  terminal BEFORE the worker's own ordered `turn_terminal` arrives, and
     *  the store's INSERT OR IGNORE keeps whichever lands first — so without
     *  these the durable path would durably win with a timing-less row and
     *  permanently mask the worker's real numbers. Same optional-means-
     *  unknown contract as `turn_terminal`. */
    completedAtMs?: number;
    durationMs?: number;
  };
  /** The model already delivered through botmux send; settle without fallback output. */
  suppressDelivery?: boolean;
  /** Ordered-steer N-final expansion (codex-app): a `steer_superseded` member
   *  is durably settled (advances the FIFO) but never delivered and carries no
   *  usage — only the group's final real member delivers. Absent = ordinary final. */
  disposition?: 'steer_superseded';
  /** Per-turn token usage (codex-app). Daemon persists it with the async
   *  trigger result so trigger-result's completed state can report it. */
  usage?: {
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheCreateTokens: number;
  };
  handoff?: import('./services/universal-output-handoff.js').OutputHandoffClaim;
  sessionContract?: import('./services/session-contract.js').SessionEventContext;
}

/** Messages sent from Worker to Daemon */
export type WorkerToDaemon = WorkerToDaemonBase & { sessionContract?: import('./services/session-contract.js').SessionEventContext };

export type WorkerToDaemonBase =
  | { type: 'internal_parent_park_result'; requestId: string; turnId: string; dispatchAttempt?: number; outcome: 'confirmed' | 'refused' | 'unknown'; reason?: string }
  | { type: 'observe_terminal_tail_result'; requestId: string; sessionId: string; lines?: string[] }
  | { type: 'bytedcli_containment'; report: import('./core/bytedcli-broker-containment.js').BytedcliContainmentReport }
  | { type: 'traex_model_pool_prune'; requestId: string; expectedPolicyKey: string; availableModels: string[]; turnId?: string; dispatchAttempt?: number; expectedReadContextKey?: string; readCliBin?: string }
  | { type: 'traex_model_load_read'; requestId: string; purpose: import('./services/traex-model-load-cache.js').TraexModelLoadPurpose; timeoutMs: number; cliBin?: string }
  | { type: 'traex_model_load_abort'; requestId: string }
  | import('./services/final-output-handoff.js').FinalOutputOffer
  | { type: 'admit_scheduled_input'; requestId: string; turnId: string }
  | { type: 'cancel_deployment_continuation'; requestId: string }
  | { type: 'protected_mcp_secret_channel_request'; requestId: string; capabilityId: string }
  | ({ type: 'codex_app_effort_result'; requestId: string } & CodexAppEffortResult)
  | ({ type: 'atomcode_effort_result'; requestId: string } & CodexAppEffortResult)
  | ({ type: 'atomcode_config_result'; requestId: string } & CodexAppEffortResult)
  | { type: 'atomcode_usage_update'; nativeSessionId: string; usage: import('./services/atomcode-acp.js').AtomcodeAcpUsageUpdate }
  | { type: 'atomcode_session_info'; nativeSessionId: string; info: import('./services/atomcode-acp.js').AtomcodeAcpSessionInfo }
  | ({ type: 'onlyloops_effort_result'; requestId: string } & CodexAppEffortResult)
  | ({ type: 'onlyloops_config_result'; requestId: string } & CodexAppEffortResult)
  | ({ type: 'qoder_effort_result'; requestId: string } & CodexAppEffortResult)
  | ({ type: 'qoder_config_result'; requestId: string } & QoderConfigResult)
  | ({ type: 'qoder_mode_result'; requestId: string } & QoderModeResult)
  | { type: 'qoder_usage_update'; nativeSessionId: string; usage: import('./services/qoder-acp.js').QoderAcpUsageUpdate }
  | { type: 'qoder_session_info'; nativeSessionId: string; info: import('./services/qoder-acp.js').QoderAcpSessionInfo }
  | { type: 'qoder_available_commands'; nativeSessionId: string; commands: import('./services/qoder-live-notifications.js').QoderAvailableCommandSummary[] }
  | { type: 'codex_app_interrupt_target'; target?: { guide?: { count: number; tailId: string }; generation: string; turnEpoch: number; replyTurnId: string; dispatchAttempt?: number } }
  | { type: 'codex_app_interrupt_result'; requestId: string; status: 'delivered' | 'stale_turn' | 'delivery_failed' }
  | ({ type: 'codex_cli_effort_result'; requestId: string } & CodexAppEffortResult)
  | { type: 'runtime_binding_started'; bindingId: string; operationId?: string; continuation?: import('./services/session-contract.js').RuntimeExecutionContinuation }
  | { type: 'runtime_binding_aborted'; bindingId: string; operationId?: string }
  | { type: 'runtime_binding'; bindingId: string; deploymentContinuationTurnId?: string; identity: import('./services/session-contract.js').RuntimeIdentity; operationId?: string;
      /** The same live CLI moved here from this binding (launcher PID
       *  resolved, native session rotated); its in-flight turns continue. */
      continuesBindingId?: string }
  | { type: 'worker_ipc_ready' }
  | {
      type: 'antigravity_eligibility_recovery';
      turnId?: string;
      originTurnId?: string;
      attempt: number;
      maxAttempts: number;
      delayMs: number;
      category: import('./services/antigravity-eligibility-recovery.js').AntigravityEligibilityErrorCategory;
      replayEligible: boolean;
      /** Non-durable heal-only recovery: daemon announces only after admission. */
      announceNoReplayRestart?: boolean;
      /** Preserve managed-turn attempt fencing for the admission notice. */
      dispatchAttempt?: number;
    }
  | {
      type: 'antigravity_eligibility_recovery_cancel';
      turnId: string;
      originTurnId?: string;
      evidence: 'start' | 'final' | 'terminal';
    }
  | ({ type: 'link_ref_register'; requestId: string } & import('./core/link-ref-ipc.js').McpLinkRefRegistrationRequest)
  | ({ type: 'link_ref_resolve'; requestId: string } & import('./core/link-ref-ipc.js').McpHostDeliveryLinkRefRequest)
  | { type: 'link_ref_restore_mode'; requestId: string; sessionId: string; turnId: string; dispatchAttempt?: number }
  /** An interruption adopted an executing turn; retain its output visibility. */
  | { type: 'active_turn_envelope_changed'; previousTurnId: string; turnId: string }
  /** Current worker's admitted protected calls; only postpones idle reclaim. */
  | { type: 'protected_mcp_call_hold'; deadlineMs?: number }
  | { type: 'plugin_result_delivery_check_result'; requestId: string; current: boolean }
  | {
      type: 'plugin_result_delivery';
      requestId: string;
      sessionId: string;
      pluginId: string;
      turnId: string;
      dispatchAttempt?: number;
      callerOpenId?: string;
      callerUnionId: string;
      deliveryId: string;
      viewToken: string;
      expiresAt: string;
      fileCount: number;
      responseKind: 'final' | 'auxiliary';
      readPolicy?: 'receipt-only';
    }
  | {
      type: 'ready';
      /** Bound Web Terminal port, or 0 when the worker is ready but this
       * backend intentionally has no raw-terminal Web UI capability. */
      port: number;
      token: string;
      /** PER-BOOT random read capability (P1-5). The dashboard view-link API
       * binds its short-lived grants to this worker generation. */
      viewToken?: string;
      /** Session-lifecycle read capability embedded in Lark cards. It survives
       * worker replacement but rotates when a closed session is resumed. */
      cardViewToken?: string;
      /** The worker reattached an already-running persistent CLI. Ready carries
       *  the same evidence as screen frames so maintenance cannot start first. */
      persistentReattach?: true;
      /** Actual TraeX home attested by the worker after a fresh spawn or adopt
       *  attach (omitted on warm persistent reattach, where the surviving CLI's
       *  environment was not set by this init). */
      traeHome?: string;
      spawnCommand?: string;
      replyAlreadySent?: boolean;
      turnId?: string;
      dispatchAttempt?: number;
    }
  | { type: 'persistent_backend_target'; target?: PersistentBackendTarget; retiredNativeStatusRelayNonce?: string; persistId?: string }
  /** The exact inbound turn is now durably owned by this worker generation's
   * CLI input queue. The daemon persists a root-bound receipt only after this
   * acknowledgement; IPC arrival alone is not acceptance. */
  | { type: 'turn_input_committed'; turnId: string; dispatchAttempt?: number; durablePrimaryInbox?: true; activeTurnSteer?: true; recoveredTurn?: true; startedAtMs?: number }
  /** Whether this worker has at least one authorized web-terminal viewer. */
  | { type: 'terminal_viewer_presence'; connected: boolean }
  /** Snapshot of input this worker holds that its CLI has not taken yet.
   * `pending`: anything still queued, being written, or submitted with its
   * receipt unresolved — destroying the CLI now would lose it. `writingTurnId`:
   * the non-replayable turn being written to the CLI right now; no exit path hands
   * it to a successor worker. Replayable durable attempts stay out of this field
   * because their receiver owns the next attempt. `writingDispatchAttempt` keeps
   * a terminal no-replay attempt distinct from a later retry of the same turn.
   * Sent before any other message whenever it changed, so it never trails the
   * commit ACK or the screen status it qualifies. The daemon also projects
   * `pending` as inputPending/waiting; it does not overload the parked-session
   * `queued` flag or invent `working`. */
  | { type: 'cli_input_backlog'; pending: boolean; writingTurnId?: string; writingDispatchAttempt?: number }
  /** Per-session worker queue telemetry: count of queued entries (not raw
   *  coalesced message count) and earliest entry `enqueuedAt` (epoch ms, or
   *  null when empty / untimestamped). */
  | { type: 'worker_queue_state'; pendingCount: number; oldestEnqueuedAt: number | null; queueHandoffId?: string }
  /** Native write observation, not an admission or completion receipt.
   * rawWithFollowUp marks the slash write before its bundled prompt, which may share the same id. */
  | { type: 'turn_execution_started'; turnId: string; dispatchAttempt?: number; startedAtMs: number; rawWithFollowUp?: true }
  /** The native CLI accepted this exact dispatched input into its own
   * conversation: an exact owned history/transcript user record, or an RPC
   * turn acknowledgement. Neither IPC arrival, queue ownership nor a generic
   * adapter `submitted` flag qualifies. The daemon covers shared group
   * background at this boundary; terminal completion stays the fallback.
   * Claude's folded-into-running-turn marker is display-only evidence and does
   * not participate in reply absorption or routing. */
  | { type: 'native_input_consumed'; ordinaryInteractive?: true; queuedActivationToken?: string; turnId: string; dispatchAttempt?: number; proofKind: 'codex_history_match' | 'codex_rpc_turn_start' | 'codex_rpc_turn_steer' | 'claude_transcript_user_record' | 'antigravity_transcript_user_input' | 'antigravity_acp_prompt' | 'antigravity_acp_steer' | 'onlyloops_acp_prompt' | 'onlyloops_acp_steer'; nativeSessionId?: string; nativeTurnId?: string; absorbedIntoTurnId?: string; absorbedIntoDispatchAttempt?: number; claudeTranscriptFoldedIntoRunningTurn?: true }
  /** Observability-only mid-turn native turn anchor reported when a structured
   *  transcript matches an owned user turn without changing input-consumption,
   *  replay, or activation gating. */
  | { type: 'turn_native_anchor'; turnId: string; dispatchAttempt?: number; nativeTurnId: string; nativeSessionId?: string }
  | { type: 'traex_native_context_receipt'; receipt: import('./core/traex-native-context.js').TraexNativeContextReceipt }
  /** The CLI's UserPromptSubmit hook submitted a prompt that is, or starts
   * with, the text this worker wrote for this turn. Read before the model
   * starts on it; no stand-in for `native_input_consumed`. */
  | { type: 'prompt_submitted_input'; turnId: string; dispatchAttempt?: number }
  /** The current worker evaluated native task ownership and completed submit handling. */
  | { type: 'prompt_submitted_processed'; requestId: string; disposition: 'retained' | 'revoked' | 'ordinary' | 'stale' }
  /** The worker is about to type this turn into the CLI behind the running
   * turn (type-ahead). Its UserPromptSubmit hook fires while the running turn
   * is still the managed origin, so the daemon accepts this turn's prompt
   * context sidecar at claim time as well. Delivery-aware workers include one
   * opaque `writeId` per physical preparation; legacy observations omit it.
   * `dispatchAttempt` ties the physical write to one exact durable attempt so a
   * late receipt from a retired attempt cannot attach to a newer attempt's row. */
  | { type: 'type_ahead_queued'; turnId: string; writeId?: string; dispatchAttempt?: number }
  /** The type-ahead write completed without an explicit submission failure and
   * the worker/backend/RPC generation is still current. Adapter success may be
   * void or `{ submitted: true }`; RPC is sent only after its ACK. `writeId`
   * matches this physical write's queue observation, so retries and replacement
   * workers cannot inherit an older turn's delivery evidence. `dispatchAttempt`
   * is the exact attempt the write belonged to (undefined for attemptless
   * ordinary turns). The receipt also records the actual write channel, never
   * the spawn-time RPC preference. */
  | { type: 'type_ahead_delivered'; turnId: string; writeId: string; delivery: TypeAheadDeliveryReceipt; dispatchAttempt?: number }
  /** A queued turn was dropped, folded or terminated before its hook claimed. */
  | { type: 'type_ahead_turn_dropped'; turnId: string; dispatchAttempt?: number }
  /** Complete live queue after binding a local CLI PID marker; includes records
   * restored by a replacement worker and reconciles daemon-side stale entries. */
  | { type: 'type_ahead_queue_snapshot'; turnIds: string[]; dispatchAttempts?: Record<string, number | null> }
  /** Provenance-only signal for a Web Terminal / sandbox hook direct-submit.
   *  Sent unconditionally when the submit hook fires, even when the worker has
   *  no prompt_ready (the exact stuck-after-terminal case this card fix
   *  targets): it opens the daemon's live-work episode without depending on a
   *  ready→working screen edge, so a later working frame is never mistaken for
   *  stale residue. Carries no status and never repaints the card by itself. */
  | { type: 'direct_submit_started'; directSubmitId?: string; at?: number; /** Automatic Claude native wake, not a human terminal submission. */ nativeWake?: boolean; /** New worker propagates the directSubmitId onto later sampler frames of this episode; absent on legacy workers. */ episodePropagation?: boolean }
  /** A live native terminal turn in a zero-injection session. Freeze its
   * reply destination before newer IM inputs can replace the sender. */
  | { type: 'terminal_turn_started'; turnId: string; startedAtMs: number; replyContextTurnId?: string }
  /** Full-snapshot sync of the worker's live built-in CronCreate
   *  taskId → create-time Lark turnId map. Sent once after every anchor
   *  change (a CronCreate ack pairs) and once after the worker re-attaches
   *  and restores anchors from disk. The daemon mirrors it onto the session
   *  and exempts the referenced turnIds from replyTargets eviction, so a
   *  scheduled fire still routes into its originating topic after 32+ newer
   *  turns. turnId null = task created from a local-terminal turn. */
  | { type: 'cron_task_anchors_sync'; anchors: Array<{ taskId: string; turnId: string | null }> }
  /** Full snapshot of the Lark turns that this worker's still-running Claude
   *  background tasks were launched from. Sent only where a wake answer is
   *  forwarded (transcript delivery, not adopt / zero-injection), and only
   *  when the set changes. The daemon keeps those turns' replyTargets records
   *  past the 32-entry eviction until the set drops them or the worker exits,
   *  so the wake answer still routes into its launching topic. */
  | { type: 'background_task_pins_sync'; turnIds: string[] }
  /** Transport-only receipt for ordinary Lark IM delivery. Emitted
   * synchronously when the live worker's IPC handler claims the exact turn,
   * before slow startup work; input-queue ownership is acknowledged separately
   * by turn_input_committed. */
  | { type: 'turn_input_received'; turnId: string }
  /** A private duty input has left the worker queue and become the active CLI
   * turn. Unlike queue-commit this starts its dashboard response budget. */
  | { type: 'duty_turn_started'; turnId: string }
  /** The worker received an ordinary turn but could not place it into its CLI
   * input queue. This is safe to retry within the same worker generation. */
  | { type: 'turn_input_rejected'; turnId: string; dispatchAttempt?: number; reason: string; rejectedBeforeAdmission?: true; activeTurnId?: string; activeCaller?: TrustedCaller; activeController?: TrustedCaller }
  /** Internal settlement for a previously committed/submitted turn whose
   * bridge attribution was dropped or retired without emitting `turn_terminal`
   * (e.g. Claude head-of-line dropped turn, expired unstarted bridge mark,
   * rate-limited skip, or failed non-durable mark). Clears only the exact
   * `(turnId, dispatchAttempt)` obligation from daemon `acceptedInputTurns`
   * without triggering failure notices, card writes, or retry side effects. */
  | {
    type: 'turn_input_superseded';
    turnId: string;
    dispatchAttempt?: number;
    reason:
      | 'bridge_head_of_line_dropped'
      | 'bridge_mark_expired'
      | 'bridge_rate_limited'
      | 'submit_failed_bridge_mark_dropped'
      | 'submit_unconfirmed_candidate_retained'
      | 'structured_pre_start_expired'
      | 'antigravity_eligibility_recovery';
    preStartDiagnostic?: import('./services/pre-start-diagnostic.js').PreStartDiagnostic;
    rememberTerminal?: boolean;
    /** Worker verified a precise same-turn `botmux send` final-delivery marker
     *  (the same evidence the uncollected-notice suppression trusts): the
     *  missing transcript head does not mean the reply was undelivered. The
     *  daemon must skip the `no_transcript_start` interruption projection for
     *  this supersession so an already-answered turn is not stuck on needs_you. */
    finalSendDelivered?: boolean;
  }
  /** A one-shot wait was retired before any scheduled fire opened. Settles only
   *  the exact originating IM attempt: remove its acknowledgement without DONE
   *  and close its existing TurnResult as unavailable, never mint a new result. */
  | { type: 'scheduled_wait_cancelled'; sessionId: string; turnId: string; dispatchAttempt?: number }
  /** Display-only snapshot of live Antigravity one-shot `schedule(DurationSeconds)`
   *  timers on this worker. Drives the idle streaming card's timer-wait header
   *  without affecting execution capacity, idle suspend, or close-busy gating. */
  | { type: 'antigravity_oneshot_timers_sync'; count: number }
  /** Transfer-only completion fence. Emitted after the old worker has detached
   * its backend observer and disarmed sandbox teardown, immediately before it
   * exits. The daemon also waits for that child exit before forking replacement. */
  | { type: 'transfer_detached'; requestId: string }
  /** Trusted worker observation used only by the host activation transaction.
   * PID markers are child-writable diagnostics and are never security proof. */
  | {
      type: 'local_process_attestation';
      backendType: BackendType;
      credentialIsolated: boolean;
      cliPid?: number;
      cliProcStart?: string;
      /** Actual executable image the CLI process is running, read from
       * `/proc/<pid>/exe` at publish time. Absent when the platform has no
       * proven source (macOS) or the pid is not the TRAE leaf yet. */
      cliExe?: import('./services/cli-install-identity.js').ExecutableIdentity;
      /** The configured install entry this worker's adapter resolved. The
       *  daemon re-resolves it to detect an install replacement. It stays the
       *  mutable configured path even when the exec target is a frozen copy. */
      cliInstallEntry?: string;
      /** `cliInstallEntry` statted right before the spawn that produced
       * `cliSpawnGeneration`. Absent when it did not resolve. */
      cliInstallAtSpawn?: import('./services/cli-install-identity.js').ExecutableIdentity;
      /** Exact object this generation exec'd (snapshot copy or pinned path). */
      cliLaunchTarget?: string;
      /** Identity of `cliLaunchTarget` captured before exec. */
      cliLaunchTargetIdentity?: import('./services/cli-install-identity.js').ExecutableIdentity;
      /** Content combination key of the exec'd object. */
      cliLaunchComboKey?: string;
      /** Private snapshot directory backing `cliLaunchTarget`, if any. */
      cliSnapshotDir?: string;
      /** Monotonic per-worker CLI spawn counter. Late attestations from an
       * older spawn are rejected by the daemon handler. */
      cliSpawnGeneration?: number;
      /** This worker fences ownerless native wakes against its own live
       * authority before any readiness, hold or direct-submit side effect. */
      nativeWakeOwnerlessFence?: true;
      /** Positive local evidence for the relay created by this exact spawn. */
      nativeStatusRelayWitness?: NativeStatusRelayWitness;
      /** Per-spawn statusline generation token injected as BOTMUX_STATUSLINE_GEN
       *  for this CLI process generation (omitted on warm reattach / adopt). */
      statuslineLaunchGen?: string;
      /** The worker actually reattached a surviving pane instead of spawning a
       *  fresh CLI; the daemon must roll back any speculative launch fence. */
      statuslineReattach?: boolean;
      /** RPC app-server root. Tool subprocesses are descendants of this
       * sibling rather than of the viewer CLI. */
      enginePid?: number;
      engineProcStart?: string;
      /** Actual app-server image. RPC viewers attest separately and must not
       *  hide an older engine that still executes model/tool work. */
      engineExe?: import('./services/cli-install-identity.js').ExecutableIdentity;
      /** Mutable install entry selected for this app-server spawn. */
      engineInstallEntry?: string;
      /** `engineInstallEntry` resolved immediately before app-server start. */
      engineInstallAtSpawn?: import('./services/cli-install-identity.js').ExecutableIdentity;
    }
  | {
      type: 'queued_activation_submitted';
      sessionId: string;
      activationToken: string;
    }
  | {
      type: 'queued_activation_local_rejection';
      sessionId: string;
      activationToken: string;
      command: string;
      rejectionKey: string;
    }
  | { type: 'cli_session_id'; codexCleanupTarget?: Session['codexCleanupTarget']; cliSessionId: string; turnId?: string; dispatchAttempt?: number }
  /** A confirmed CLI write delivered these exact catalog fingerprints to the named native conversation. */
  | ({ type: 'delivered_prompt_catalog' } & DeliveredPromptCatalog)
  /** Executor-observed active runtime. Unlike the frozen Session launch config,
   * these fields follow in-session model and effort changes reported by the CLI. */
  | {
      type: 'active_runtime';
      model: string | null;
      reasoningEffort: string | null;
      /** Live permission/execution mode reported by the executor (e.g. Qoder ACP `currentModeId`). */
      mode?: string | null;
      modelBackendVariant?: 'standard' | 'max' | null;
      traexAutoModelRuntime?: import('./services/traex-auto-model.js').TraexAutoModelRuntimeState;
      /** True when re-seeded from historical pre-spawn conversation metadata rather than a live post-spawn turn. */
      seeded?: boolean;
    }
  /** Current native Pi transcript used by early-final rendering. This channel
   *  carries no model value and never mutates activeModel; null marks a detach
   *  or rotation gap so the daemon cannot fall back to an older native id. */
  | {
      type: 'pi_transcript_runtime';
      path: string | null;
      writableTreeRoot?: string;
    }
  /** Claude statusline effort.level, independent of the transcript's serving model.
   * null means the current native session has no usable effort reading. */
  | ({ type: 'claude_effort' } & import('./services/claude-effort-observer.js').ClaudeEffortObservation)
  /** The Advisor a newly started Claude Code process carries (claude-advisor-session.ts
   *  launch key). Sent once per real start, never for a reattach. */
  | { type: 'claude_advisor_launch'; key: string }
  | ({ type: 'native_reasoning' } & import('./services/native-reasoning-observation.js').NativeReasoningObservation)
  /** OBSERVED FACTS about Claude Code's automatic model switching — never a
   * decision. `claudeSessionId` (always present) says WHICH Claude conversation
   * they are about; `fallback` is a `scope:"session"` switch record this worker
   * had not reported yet, or `null` when the newest such record is positive
   * evidence that no notice applies (a non-Fable original, or one a fork
   * neutralised); `servingModel` is the model serving the MAIN thread, sent
   * whenever it changed since the worker's last report — it also drives the
   * card's usage line, because Claude never emits `active_runtime`. The daemon
   * holds the state and merges: a message from a different Claude session drops
   * what it held first, a new record replaces, `fallback: null` clears, and a
   * serving model different from the held `fallbackModel` clears. An ABSENT
   * field means "nothing new observed" — a worker restart or a too-short
   * transcript window must never read as "cleared". */
  | {
      type: 'model_fallback';
      claudeSessionId: string;
      fallback?: ModelFallbackState | null;
      servingModel?: string;
      /** True when re-seeded from historical pre-spawn transcript rather than a live post-spawn turn. */
      seeded?: boolean;
      /** Worker CLI spawn generation that produced this observation. Lets the
       *  daemon keep a late attestation for the same generation from re-raising
       *  the stale fence after a live proof already cleared it. */
      cliSpawnGeneration?: number;
    }
  | { type: 'native_session_title_generated'; title: string }
  /** Worker-side CLI incarnation is about to restart through a path that
   *  suppresses `claude_exit` and keeps the daemon workerGeneration (shared
   *  `restartCliProcess` callers, Codex auto-upgrade). The daemon tears down
   *  stale auto-compact arms via the restart-begin callback. */
  | { type: 'cli_restart_begin'; reason?: string; /** Stable restart-episode token minted once for this begin→ready/settled sequence (NOT the per-spawn cliSpawnGeneration). */ episode?: number }
  /** Worker-side restart episode reached its verified terminal (Codex
   *  auto-upgrade fully verified after all restore passes). The daemon releases
   *  verification-gated restart holds; ordinary restarts release on prompt_ready.
   *  `episode` is the stable restart-episode token shared with that episode's
   *  begin/ready (invariant across kill/spawn counter increments); a stale
   *  episode's settled cannot release a newer hold within one worker generation. */
  | { type: 'cli_restart_settled'; outcome: 'verified_ready' | 'failed' | 'aborted' | 'superseded'; reason?: string; episode?: number }
  | {
    type: 'cli_frozen';
    reason: 'stale_busy_unresponsive';
    screenRevision: number;
    /** True only when structured/adapter evidence can distinguish an idle
     * composer from a live turn. Absence/undefined fails safe to manual recovery. */
    autoRestartEligible?: boolean;
    turnId?: string;
    dispatchAttempt?: number;
  }
  | {
    type: 'claude_exit';
    code: number | null;
    signal: string | null;
    logTail?: string;
    canParkDiagnostic?: boolean;
    /** Presentation-only evidence that this TraeX generation never reached a prompt. */
    traexStartupFailure?: boolean;
    /** Fresh local CLI exited before readiness / opening argv turn evidence. */
    startupFailure?: boolean;
    /** A Codex App thread is still owned by another app-server writer. */
    codexAppActiveWriter?: boolean;
    /** Linux bwrap sandbox could not create this namespace on this host. */
    sandboxNamespace?: 'pid' | 'user';
    /** The CLI did not exit on its own: the shared tmux server holding its
     *  pane was lost (crash / kill / replaced / unreachable). The daemon
     *  handles every such exit of one server as ONE backend outage
     *  (backend-outage-coordinator.ts), outside the per-session crash loop. */
    /** tmux: `socketName` is the `-L` name (absent = default server); hc: the core's socket path. */
    backendLost?: { backend: 'tmux' | 'hc'; kind: 'replaced' | 'gone' | 'unreachable'; socketName?: string };
    /** Worker-local restart episode that owned the exited CLI. A newer begin
     * proves this is the predecessor's exit, not the replacement's. */
    episode?: number;
    turnId?: string;
    dispatchAttempt?: number;
  }
  /** Worker-side close handler has crossed the point where it will no longer
   * read bridge send markers or emit transcript fallback for this session. */
  | ({ type: 'codex_cleanup_released'; released: boolean } & import('./services/codex-cleanup-release.js').CodexCleanupRelease)
  | { type: 'session_close_ready'; sessionId: string }
  | {
      type: 'task_continuation_rpc_status';
      sessionId: string;
      rpcGeneration: string;
      eligible: boolean;
    }
  /** Shared-thread confirmation after a deduped prompt-ready re-entry. Retried
   *  until the daemon ACKs durable cleanup; never replays ready/turn settlement. */
  | { type: 'shared_thread_attached'; threadId: string; cliGeneration?: number }
  | {
      type: 'prompt_ready';
      sharedThreadAttached?: string;
      /** Worker-local CLI spawn counter (increments on every kill/spawn,
       *  including retries inside one restart sequence); telemetry/fences. */
      cliGeneration?: number;
      /** Stable restart-episode token minted once per begin→kill/spawn→
       *  ready/settled sequence and carried unchanged by that episode's IPC.
       *  The daemon matches it against the restart hold only within one
       *  workerGeneration; across worker replacements the generation fence
       *  supersedes local tokens. 0/absent means an initial worker boot. */
      episode?: number;
      /** Set ONLY by PTY adapters without an explicit turn_terminal producer
       *  (e.g. Antigravity in default mode) when a started turn finishes at
       *  an idle prompt and releases active turn authority. */
      settledTurn?: { turnId: string; dispatchAttempt?: number };
      /** Earlier started turns explicitly displaced in this worker before
       *  `settledTurn` finished (e.g. cross-principal isolation disabled
       *  envelope takeover). Never inferred from daemon ACK ordering. */
      displacedTurns?: Array<{ turnId: string; dispatchAttempt?: number }>;
    }
  /** Ack for prompt_cache_keepalive: queued into the CLI, or refused because
   *  the session is no longer quietly idle (pending input, prompt not ready…). */
  | { type: 'prompt_cache_keepalive_result'; injected: boolean; reason?: string }
  | { type: 'cli_runtime_version'; version: string }
  /** Fresh local Codex process, never a reattachment to an existing pane. */
  | ({ type: 'codex_model_launch' } & import('./services/codex-model-selection.js').CodexModelLaunchObservation)
  /** Codex entered an internal responses_retry backoff on a model capacity error
   *  observed from `<CODEX_HOME>/logs_<N>.sqlite` before any rollout terminal. */
  | {
      type: 'codex_capacity_retry';
      turnId: string;
      nativeSessionId: string;
      model?: string;
      codexTurnId?: string;
      retryAttempt?: number;
      maxRetries?: number;
      retryDelaySec?: number;
      observedAtMs: number;
    }
  /** The CLI said its own install changed under the running process (Pi after
   *  a global upgrade: on-demand modules then fail with "Cannot find module").
   *  The daemon retires the worker once the current turn settles, so the next
   *  turn cold-starts on the new install. */
  | { type: 'cli_install_changed'; runningVersion: string; installedVersion: string }
  | { type: 'antigravity_account'; accountId: string | null; attemptId?: string }
  | { type: 'runner_build_ready'; runnerBuildId: string }
  | {
      type: 'restart_result';
      untouched?: true;
      /** Actual adapter capability at the prompt-ready edge that settles this
       *  attempt. The daemon must not infer it from the pre-restart init snapshot. */
      reliableTurnTerminal?: boolean;
      /** Actual TraeX home attested by the worker when a TraeX restart succeeded
       *  (fresh spawn or adopted attach; omitted on warm persistent reattach). */
      traeHome?: string;
      persistentReattach?: true;
      /** Live runtime reported by this Codex App spawn before prompt readiness. */
      codexAppRuntime?: { model: string; reasoningEffort?: string };
      appliedModelPin?: import('./services/codex-model-selection.js').CodexModelPinApplied;
      topicEffort?: { model: string; effort: import('./services/codex-reasoning-effort.js').CodexReasoningEffort; variant: 'standard' | 'max' };
      attemptId: string;
      status: 'succeeded' | 'failed' | 'timed_out';
      category: 'prompt_ready' | 'spawn_failed' | 'runner_exited' | 'readiness_timeout';
    }
  /** Worker 已处理 SessionStart 信号并建立 post-hook prompt evidence fence。
   *  daemon 收到后才结束 `botmux session-ready` HTTP 请求。 */
  | { type: 'session_ready_ack'; requestId: string }
  | { type: 'goal_update'; goal: import('./services/native-goal-state.js').NativeGoalState | null; turnId?: string; dispatchAttempt?: number; signature?: string }
  /** A writable Web Terminal submitted input directly to the CLI. Carries no
   *  input bytes: only the attribution idle-compact needs to distinguish a
   *  person's turn from a local command's own repaint. */
  | { type: 'terminal_input'; submitted: boolean; at: number; directSubmitId?: string }
  | { type: 'screen_update'; content: string; status: ScreenStatus; usageLimit?: CliUsageLimitState; structuredNativeGatewayLimit?: true; expiredAntigravityQuota?: CliUsageLimitState; antigravityQuotaCursor?: import('./services/antigravity-quota-state.js').AntigravityQuotaRecoveryCursor; turnId?: string; dispatchAttempt?: number; failureAfterFinalDelivered?: true;
      /** Prepared dispatch for a signed limit owned by a different member of the captured steer group. */
      codexAppSteerDispatchId?: string;
      /** Authoritative Claude viewport observation, never inferred from cropped card text. */
      claudeBillingPromptActive?: boolean;
      /** Worker 已从完整权威视口确认正常输入框，不能由裁剪后的卡片文本推断。 */
      usageLimitRecovery?: 'antigravity-ready-composer';
      /** The worker reattached an already-running persistent CLI rather than
       *  spawning a new one. Lets the daemon preserve that CLI's in-flight
       *  prompt-cache keep-alive attribution across worker replacement. */
      persistentReattach?: true;
      /** Set ONLY on the working frame a Web Terminal / sandbox hook
       *  direct-submit publishes via the worker's clearTurnId path: real new
       *  work that belongs to no managed turn. It explicitly reopens the card
       *  to working after a post-terminal idle correction. A prompt-cache
       *  keep-alive also clears the turn id but never sets this, so it cannot
       *  flip a settled card back to working. Omitted everywhere else. */
      directSubmit?: boolean;
      /** Same physical submission as direct_submit_started, even if its working frame arrives late. */
      directSubmitId?: string;
      /** The direct submit is an automatic Claude native wake, not a human input. */
      nativeWake?: boolean;
      /** Direct submission time, independent of when this frame arrives. */
      at?: number;
      /** The main turn has ended but this many background tasks it launched are
       *  still running (card: 「主回合已结束 · 后台子任务运行中（N）」). Omitted
       *  otherwise. Never changes the reported status; the card shows it and the
       *  idle-worker sweeper will not suspend a session while it is set. */
      backgroundTasks?: number;
      /** Set when a non-persistent Monitor is still running while a suppressed
       *  intermediate wake temporarily dropped `backgroundTasks` to 0. Keeps
       *  the launching turn's held CoT bubble open on working/idle frames
       *  without altering `ds.backgroundTaskCount`. */
      cotHoldForBackground?: true;
      /** Claude's one-shot away summary is waiting or blurred. Automatic
       *  compact must defer maintenance input rather than restore focus and
       *  cancel it. Always emitted by current workers; absent = older worker. */
      awaySummaryPending?: boolean;
      /** Native Claude session the two request clocks below belong to. A
       *  transcript rotation changes this identity and makes the daemon drop
       *  the previous conversation's timestamps before merging the new ones. */
      modelRequestSessionId?: string;
      /** Start (epoch ms) of the main conversation's latest served model
       *  request this worker has read from the Claude transcript, whoever sent
       *  it (a botmux turn, a background-task wake, a keep-alive, a plugin).
       *  The prompt cache stays warm an hour from it; the idle auto-compact
       *  uses it as its cache window. Omitted until one is seen. */
      lastModelRequestAt?: number;
      /** Completion (epoch ms) of the latest served response, leaving out idle
       *  upkeep (botmux's own prompt-cache keep-alive, a plugin's prompt): the
       *  session was last in use then (a person, a Lark message, a background
       *  task waking the model, a scheduled fire). Response-generation time is
       *  busy, so unlike the cache clock this is NOT the request start. The
       *  wire name is kept for compatibility. Omitted until one is seen. */
      lastActivityRequestAt?: number }
  /** The CLI's own next-input suggestion on an idle screen (Claude Code's
   *  greyed-out prompt suggestion), sent when it appears or changes. turnId is
   *  the turn that just ended; the daemon shows it on that turn's last card. */
  | { type: 'prompt_suggestion'; text: string; turnId?: string; dispatchAttempt?: number; editable?: true }
  /** The CLI's own recap of the session (Claude Code's transcript away
   *  summary), written while idle after a turn; turnId is that turn. */
  | { type: 'cli_recap'; text: string; turnId?: string; dispatchAttempt?: number }
  /** Completed public narration for the live card only. */
  | { type: 'codex_commentary'; turnId: string; dispatchAttempt?: number; text: string }
  /** Redacted execution observation for the notice clock and live card. */
  | { type: 'turn_progress'; turnId: string; dispatchAttempt?: number; stage: import('./services/cli-progress-notice.js').ProgressStage; toolActivity?: import('./services/task-progress-activity.js').ToolActivity; tools?: import('./services/task-progress-activity.js').ToolProgressUpdate[] }
  | { type: 'codex_app_progress_binding'; dispatchId: string; turnId: string; dispatchAttempt?: number; startedAtMs?: number }
  | { type: 'codex_app_activity'; turnId: string; dispatchAttempt?: number; event: 'progress' | 'disconnected' | 'reconnected' }
  /** Incremental model thinking (CoT) attributed to an active Lark turn.
   * `entries` is the FULL cumulative list so far (not a delta) — each entry
   * renders as its own node in the native CoT message: thinking paragraphs,
   * tool calls, and tool results, in transcript order. Append-only: earlier
   * entries never change. Worker-side throttled; currently emitted by the
   * Claude (transcript attribution) and Codex (bridge-queue cot observer)
   * bridges. Cosmetic channel: it must never influence turn
   * settlement, final_output attribution, or durable receipts. */
  /** Cosmetic closure when a structured attribution lease retires without a task terminal. */
  | { type: 'turn_display_retired'; turnId: string; dispatchAttempt?: number; message: string; silent?: boolean; noticeId?: string }
  | { type: 'thinking_update'; sessionId?: string; entries: CotEntry[]; turnId: string; dispatchAttempt?: number; cotSegment?: number; heading?: string; liveActivity?: import('./services/task-progress-activity.js').LiveActivitySnapshot }
  /** A confirmed steer retired this exact timeline. Cosmetic only: this is
   * not a turn_terminal or a successful durable-delivery receipt. */
  | {
      type: 'thinking_superseded';
      sessionId: string;
      turnId: string;
      dispatchAttempt?: number;
      /** Turn that replaced/steered this one when known from the structured queue. */
      successorTurnId?: string;
      successorDispatchAttempt?: number;
      /** True when a local/terminal/scheduled turn replaced this IM turn. */
      successorIsLocal?: true;
    }
  /** Executor-observed Codex tier, bound to this worker + rollout generation.
   * `null` explicitly clears any previous generation's snapshot. */
  | { type: 'codex_service_tier'; snapshot: CodexServiceTierSnapshot | null }
  | { type: 'error'; message: string; turnId?: string; dispatchAttempt?: number; sandboxNamespace?: 'pid' | 'user'; workflowLogLimit?: true; /** Workflow worker only: Claude cleared the node's `/goal` (claude-transcript ClaudeGoalAbortWatch). */ goalAborted?: true; /** The fatal raw output carried an explicit Claude Code "model cannot be an advisor" rejection. The chat-safe `message` strips the tail, so the worker forwards this structured evidence. */ advisorRejected?: true; advisorModel?: string }
  | { type: 'bridge_source_session'; bridge: 'hermes'; sourceSessionId: string }
  /** Worker observed a successful explicit `botmux send` for this turn, so
   * the daemon should treat listener-preview runs as visibly replied even
   * though transcript fallback output is suppressed to avoid duplicates. */
  | { type: 'explicit_reply_observed'; turnId: string; messageId?: string; responseKind?: TurnSendKind; terminalCarrier?: TurnTerminalCarrierKind;
      attachmentsExpected?: number;
      deliveryReceipt?: import('./services/bridge-fallback-gate.js').BridgeSendMarker['deliveryReceipt'];
      dispatchAttempt?: number;
      deliveryKind?: import('./services/bridge-fallback-gate.js').BridgeSendMarker['deliveryKind'];
      targetChatId?: string;
      targetRootMessageId?: string;
      targetSessionId?: string;
      terminalIndependent?: true;
      replyCardResponseKind?: TurnSendKind;
      /** From the send marker: an attention blocker, or a task result. With
       *  the send time and preview the daemon needs to settle the blocker. */
      taskDelivery?: import('./services/bridge-fallback-gate.js').BridgeSendMarker['taskDelivery'];
      sentAtMs?: number;
      previewText?: string }
  | { type: 'tui_prompt_resolved'; selectedText?: string; cardMessageId?: string; turnId?: string; dispatchAttempt?: number }
  | { type: 'tui_prompt_submit_failed'; cardMessageId?: string; stuckNonce?: number; turnId?: string; dispatchAttempt?: number }
  | { type: 'stuck_warning'; elapsedMs: number; snapshot: string; matchedPattern?: string; turnId?: string; dispatchAttempt?: number; cliLifetime?: number;
      /** Why the card is raised. Absent = 'turn_stalled' (the StuckDetector
       *  path that predates the field). 'input_held': a queued message is
       *  being held off a blocking page; 'submit_unconfirmed': a written
       *  message was never confirmed and the page explains why. */
      reason?: 'turn_stalled' | 'input_held' | 'submit_unconfirmed';
      /** Bounded plain-text bottom of the screen (core/stuck-page-catalog
       *  stuckScreenTail) for the card. Only from an authoritative backend. */
      screenTail?: string;
      /** Already-localised context line shown above the page explanation
       *  (e.g. the submit_unconfirmed notice this card replaces). */
      noticeText?: string }
  | { type: 'stuck_warning_expired'; nonce: number; turnId?: string; dispatchAttempt?: number }
  | { type: 'tui_keys_delivered'; nonce: number; turnId?: string; dispatchAttempt?: number;
      /** Key that was written (stuck cards only). */
      key?: string;
      /** Page re-classified on a fresh capture shortly after the key landed;
       *  absent = no known blocking page any more. Only reported together
       *  with afterScreenTail when the capture was authoritative. */
      afterPageType?: string;
      afterScreenTail?: string;
      /** False when the post-key capture could not be taken. */
      afterObserved?: boolean }

  | { type: 'screenshot_uploaded'; imageKey: string; status: ScreenStatus; usageLimit?: CliUsageLimitState; expiredAntigravityQuota?: CliUsageLimitState; antigravityQuotaCursor?: import('./services/antigravity-quota-state.js').AntigravityQuotaRecoveryCursor; turnId?: string; dispatchAttempt?: number;
      usageLimitRecovery?: 'antigravity-ready-composer';
      /** Same live-CLI reattach evidence as screen_update. */
      persistentReattach?: true;
      /** capture_identity revision this frame was captured under (bound before
       *  the first await). Absent only from pre-capture-identity workers. */
      captureRevision?: number }
  /** The worker's actual screenshot capture identity changed (a real CLI write
   *  point, CLI exit/clear) or its initial snapshot. `revision` is monotonic per
   *  worker process; undefined turnId/attempt is a meaningful tuple. Not an
   *  input receipt: input_received/input_committed keep their own semantics. */
  | { type: 'capture_identity'; revision: number; turnId?: string; dispatchAttempt?: number }
  /** Not a user notice: inputs the previous CLI had not finished were
   *  re-queued to this one. The daemon shows it only on a backend-outage
   *  status card (the outcome of the turn the outage cut). */
  | { type: 'inflight_requeued'; count: number; message: string }
  /** Turns the worker neither runs nor answers any more: their CLI died on them and its
   *  successor was not given them again, or they waited for a worker too long. */
  | { type: 'turns_abandoned'; turnIds: string[] }
  /** A launch actually injected the previously gated option. It resolves older
   * pending notices without producing a user-visible notification of its own. */
  | { type: 'cli_launch_notice_resolved'; turnId?: string; dispatchAttempt?: number; launchEpoch?: number;
      cliLaunchNotice: {
        key: string;
        kind: 'opencode_auto_needs_newer_cli';
        flag: string;
        version: string;
        /** Worker-side reports awaiting daemon settlement for this option. */
        pendingKeys: string[];
      } }
  | { type: 'user_notify'; message: string; turnId?: string; dispatchAttempt?: number; launchEpoch?: number; /** App stall edge for the dashboard hook only. The daemon owns IM notifications. */
      kind?: 'codex_app_no_progress'
        /** The turn's input was held or given up before submission. The daemon
         *  re-renders the status card from its current state: a single
         *  working→idle edge PATCH may have been lost, and nothing else would
         *  ever correct a card still claiming the unsubmitted turn runs. */
        | 'input_not_submitted'
        /** A structured input retired without a transcript start; only its UI ends. */
        | 'structured_turn_not_collected'
        /** Claude's own permission dialog seen on screen (claudeActionPrompt). The
         *  daemon drops it while the PermissionRequest hook's card is pending. */
        | 'claude_permission_prompt'
        /** The CLI's resume was demoted to a fresh session. The worker reports
         *  the FACT on every demotion; the daemon decides whether to speak
         *  (per-session latch + history gate) and composes the copy. A worker
         *  is reforked on every `/restart`, so it cannot own that latch. */
        | 'resume_fallback'
        /** A resumed CLI reported what the previous process left unfinished
         *  (restart-interruption.ts). During a backend outage the daemon folds
         *  it into the topic's single outage status card. */
        | 'restart_interruption'
        /** A known startup dialog (folder trust, login, …) holds a CLI that was
         *  never input-ready. Chat sessions deliver it as plain text like an
         *  unkinded notice; the v3 workflow pool fails the node on it. */
        | 'cli_startup_blocked'
        /** This turn waits because another person's turn is running. The daemon
         *  words the reply; it is not an attention event. */
        | 'queued_behind_other_sender';
      /** `kind='restart_interruption'`: the resumed CLI got the same facts as a prompt
       *  and goes on by itself, so nothing is asked of the people in the topic. */
      noteDelivered?: boolean;
      /** Set instead of `turnId` once that turn is closed and would get the notice refused.
       *  Only says whose notice it is, so a turn that stays out of the topic still does. */
      interruptedTurnId?: string;
      /** `kind='cli_startup_blocked'`: which dialog matched (core/cli-startup-blocker). */
      startupBlocker?: Pick<import('./core/cli-startup-blocker.js').CliStartupBlocker, 'kind' | 'rule' | 'folder'>;
      /** Durable missing-final notice UUID. The worker retries until the daemon's
       * persisted notice record acknowledges it; older notices omit this field. */
      noticeId?: string
      /** Permission prompt persisted across fresh worker captures; no daemon-side grace needed. */
      permissionPromptStable?: boolean;
      /** Structured only for daemon-settled launch notices. The identity fields
       * let the daemon supersede stale versions and the contract gateway prove
       * this is the narrow worker-scoped report, not arbitrary user_notify. */
      cliLaunchNotice?: {
        key: string;
        kind: 'opencode_auto_needs_newer_cli';
        flag: string;
        version: string;
        /** Resolution only: worker-side pending reports to settle by ACK. */
        pendingKeys?: string[];
      };
      /** Bounded plain-text bottom of the screen for an input_not_submitted
       *  notice (core/stuck-page-catalog stuckScreenTail). The daemon renders
       *  the notice as a card with this text; absent = plain text as before. */
      screenTail?: string
      /** `kind='resume_fallback'`: which tier demoted the launch. */
      resumeTier?: import('./services/resume-fallback-notice.js').ResumeFallbackTier
      /** `kind='resume_fallback'`: the worker's demotion reason (log only). */
      resumeReason?: string
      /** `kind='resume_fallback'`: false when nothing user-visible was lost
       *  (claude-family first-turn launch recovery with no transcript ever). */
      resumeLost?: boolean }
  | { type: 'turn_interrupt_result'; requestId: string; turnId: string; delivered: boolean; reason?: 'stale_turn' | 'unsupported' | 'delivery_failed' | 'fork_pending' }
  /** Receipt of `stop_active_turn`. `sent` only means Ctrl-C reached a turn
   * the provider had natively started; that turn's own `turn_terminal` says
   * whether it stopped. */
  | { type: 'stop_active_turn_result'; requestId: string; turnId?: string; outcome: 'sent' | 'not_ready' | 'no_active_turn' | 'unknown' }
  /** In-turn controls negotiated by the live Remote Runner provider. */
  | { type: 'active_turn_controls'; steer: boolean; interrupt: boolean }
  | { type: 'queued_turn_cancel_result'; requestId: string; turnId: string; status: 'queued_removed' | 'restart_required' | 'not_found' | 'merged_turn' }
  /** A normal success acknowledgement for one app-server accepted steer.
   * `appTurnId` is diagnostic/protocol identity; `turnId` is the immutable
   * botmux/Lark reply route. This must never enter the attention path. */
  | { type: 'steer_accepted'; appTurnId: string; turnId: string; dispatchId?: string; dispatchAttempt?: number }
  | { type: 'steer_progress'; phase: 'attempt' | 'accepted' | 'fallback' | 'unknown'; appTurnId: string; turnId: string; dispatchId: string; dispatchAttempt?: number }
  /** Claude Code `/btw` side answer, read from its overlay (never in the
   *  transcript). `turnId` is the `/btw` passthrough's turn. */
  | {
    type: 'btw_answer';
    question: string;
    answer: string;
    /** `screen`: read from the viewport, so a long answer may be cut off. */
    source: 'clipboard' | 'screen';
    turnId?: string;
  }
  | { type: 'antigravity_btw_result'; messageId: string; question: string } & (
    | { answer: string }
    | { reason: 'busy' | 'unavailable' | 'unconfirmed' }
  )
  | { type: 'codex_app_btw_result'; messageId: string; nativeSessionId: string; question: string } & (
    | { answer: string; truncated?: true }
    | { reason: 'busy' | 'unavailable' | 'unconfirmed' }
  )
  /** Adopt: the reply to a Lark message Claude Code folded into the running
   *  turn (a mid-turn system reminder). Sent as soon as the model moved on
   *  from it, or when the host turn ends if it never did. `turnId` is the
   *  folded message's turn; presentation only — its terminal still follows
   *  the host turn's. `replyUuid` is the transcript record the answer ends
   *  at (stable across re-sends, so it keys the provider's idempotency);
   *  `source: 'thinking'` marks an answer the model gave only in a thinking
   *  summary. `turnReply` marks the reply as the turn's final: a Claude
   *  folded turn has no other output, and under transcript delivery no
   *  completion receipt needs a carrier it can be written into. A Codex
   *  steered turn still ends with its own final, so it never sets this.
   *  `progress` (Codex): not an answer to a folded message but what the model
   *  said to this turn mid-work before going back to it; the turn's own
   *  final still follows. `antigravityPreservedFinal` distinguishes the
   *  transcript's last-chance held-final preservation event from a speculative
   *  quiet-tick background preview, so daemon policy cannot suppress the former. */
  | { type: 'absorbed_reply'; turnId: string; dispatchAttempt?: number; answer: string; replyUuid: string; source: 'text' | 'thinking'; turnReply?: true; progress?: true; backgroundProgress?: true; antigravityProgress?: true; antigravityPreservedFinal?: true }
  | { type: 'receiver_reset_ready'; sessionId: string; turnId: string; dispatchAttempt: number }
  /** Runtime lease recovery ACK. Emitted only after the exact durable attempt
   * was either removed from the worker queue or its owned CLI was fenced. */
  | {
      type: 'durable_expiry_ready';
      sessionId: string;
      turnId: string;
      dispatchAttempt: number;
      disposition: 'queued_removed' | 'cli_fenced';
    }
  | { type: 'managed_turn_origin'; sessionId: string; requestId?: string; workerGeneration?: number; capability: string; policyCapability?: string; originChannelId?: string; turnId?: string; dispatchAttempt?: number; trustedCaller?: TrustedCaller | null; identityTurnId?: string; speakers?: TurnSpeaker[]; provenanceIncomplete?: true; linkRefMode?: 'observe' | 'enabled' }
  /** Worker→daemon single-source identity storage decision, sent right after
   *  the worker resolved the actual spawn (or RPC engine): the effective model
   *  plus the spawn facts it was derived from. The daemon publishes identity
   *  material ONLY per the latest report from its current worker; it never
   *  re-derives sandbox/network facts itself. Re-sent on every (re)spawn so a
   *  model switch (e.g. BOTMUX_SANDBOX changed before a restart) converges. */
  | {
      type: 'session_identity_decision';
      attestedLoopback?: boolean;
      sessionId: string;
      model: IdentityStorageModel;
      cliExecution?: import('./core/cli-execution-mode.js').WorkerCliExecution;
      /** Whether a local sandbox actually wraps the spawned process. */
      sandboxEngaged: boolean;
      /** Whether the daemon loopback is reachable inside the spawn. */
      loopbackShared: boolean;
      /** Turn the spawned CLI is being launched for (init turn / adopted
       *  turn), so the daemon can republish the opening turn once if its
       *  pre-fork accept publication landed under the fail-closed single
       *  default. Absent when no turn is attached to this spawn. */
      turnId?: string;
    }
  /** An in-worker CLI restart rotates the managed-send authority without
   * replacing the Node worker. Carry the old token so the daemon can revoke
   * exactly that generation and ignore a delayed revoke after the next turn
   * has already published a fresh token. */
  | { type: 'managed_turn_origin_revoked'; sessionId: string; capability?: string; policyCapability?: string; originChannelId?: string; turnId?: string; dispatchAttempt?: number }
  | {
      type: 'codex_app_dispatch_transition';
      sessionId: string;
      requestId: string;
      operation: 'submit' | 'cancel' | 'retry';
      entries: Array<Pick<CodexAppDispatchLedgerEntry, 'dispatchId' | 'turnId' | 'dispatchAttempt'>>;
    }
  | { type: 'codex_app_generation_active'; sessionId: string; generation: string; fresh: boolean }
  | WorkerFinalOutput
  | {
      type: 'turn_terminal';
      /** Worker-side botmux session identity. Unlike the temporary
       *  final_output compatibility field this is required: durable callers
       *  must never complete a turn reported by a stale/wrongly-bound worker. */
      sessionId: string;
      /** Stable turn identity supplied by the daemon. Meeting delivery uses
       *  the delivery key here so retries reconcile the same logical turn. */
      turnId: string;
      /** Receiver dispatch attempt. A replay intentionally keeps turnId but
       *  increments this token so a late terminal cannot settle a newer try. */
      dispatchAttempt?: number;
      /** Opaque native CLI turn identifier carried for feedback-store backfill
       *  on turn completion (including silent `BOTMUX_NOTHING_TO_SEND` turns). */
      nativeTurnId?: string;
      /** Opaque direct-submission identity bound to this synthesized local turn.
       *  Only a matching daemon-observed submission can prove later recovery. */
      directSubmitId?: string;
      /** Terminal processing result. `completed` means the CLI transcript has
       *  reached a final assistant turn; it does not imply any Lark fallback
       *  message was posted (silent/suppressed turns also complete). */
      status: 'completed' | 'failed' | 'cancelled' | 'ambiguous';
      /** Background tasks (agents, workflows, shells, monitors) still running
       *  when a `completed` turn ended. Absent means none. */
      backgroundTasks?: number;
      /** Worker intentionally retains this turn's managed-origin authority past
       *  foreground terminal while owned finite background task(s) or their wake-up
       *  micro-turn remain active. Daemon skips its defense-in-depth wipe of
       *  `ds.managedTurnOrigin` (and retains `ds.activeInteractiveTurn` under XPI=ON);
       *  a later `managed_turn_origin_revoked` (or new origin / CLI exit / worker exit)
       *  clears it. Older workers omit this field (fail closed). */
      authorityHeldForBackground?: true;
      errorCode?: string;
      /** Present on turn_inactivity_timeout: quiet-window evidence for the card. */
      inactivity?: { idleMs: number; lastStage: string };
      /** With `errorCode: 'safe_composer_required'` only: why the worker
       *  refused the unattended maintenance write. Absent from older workers;
       *  a value this daemon does not know reads as absent. */
      composerRefusal?: string;
      continuationFailure?: import('./services/session-contract.js').RuntimeExecutionContinuationFailure;
      /** True when this terminal came from a provider-owned turn recovered
       * during resume rather than freshly submitted by this worker. */
      recoveredRemoteTurn?: true;
      /** True when this failed/ambiguous terminal arrived after an explicit
       *  `responseKind === 'final'` outbound reply was already confirmed
       *  delivered for this exact turn/attempt/generation. */
      failureAfterFinalDelivered?: true;
      /** Provider-neutral recovery hint. Only an explicit true authorizes the
       * daemon's bounded ordinary-turn continuation policy. */
      retryable?: boolean;
      /** Positive no-output evidence, keyed by cause. Consumers must treat an
       *  unknown value exactly like an ABSENT one (settle only on the exact
       *  value you positively know), so new members stay backward-safe for
       *  older daemons.
       *  - 'nothing_to_send': the worker's bridge gate deliberately suppressed
       *    this turn as genuine silence (a bare sentinel, or an Antigravity
       *    wrapped sentinel recognized by its adapter, with no visible prose or
       *    `botmux send`). It is the ONLY signal that lets a durable/async caller settle the turn as
       *    completed-with-empty-output.
       *  - 'boundary_unobserved': the claude transcript bridge popped a real
       *    (non-local) turn at a screen-idle boundary WITHOUT observing any
       *    transcript terminal (`!terminalObserved`: neither an assistant
       *    stop_reason/API-error record nor a next-turn-start compatibility
       *    boundary), WITHOUT emitting `final_output` / observing an explicit
       *    final `botmux send`, and WITHOUT silence evidence. The dominant
       *    cause is the CLI dying mid-turn (killed/crashed): the frozen pane
       *    then looks idle to the screen detector, so this boundary is a
       *    heuristic, not proof the model finished. An HTTP async/wait caller
       *    must settle this fail-closed — no output was ever observed; the
       *    claude bridge guarantees `final_output` precedes this terminal, so
       *    no answer can still arrive.
       *  - 'empty_answer': a structured, observed terminal had no answer on a
       *    turn admitted with a required IM reply. It is neither delivery nor silence.
       *  - 'explicit_final_delivered': the claude transcript bridge popped a
       *    real (non-local) turn without transcript terminal evidence, but an
       *    explicit final `botmux send` marker proves the answer was delivered
       *    over IM and no `final_output` was emitted (the HTTP channel has no
       *    captured content). HTTP wait/async callers settle
       *    completed-with-empty-output — the turn is delivered, just not over
       *    the HTTP transport. Rides the terminal so a restarted daemon still
       *    converges instead of leaving the trigger `running`.
       *  Absent on every other `completed` terminal — including the
       *  RPC-hydration timeout path, which emits `completed` with no
       *  final_output after fs-lag and must NOT be read as silence or as a dead
       *  turn (that would mask a real, still-arriving answer). */
      outputDisposition?: 'nothing_to_send' | 'empty_answer' | 'boundary_unobserved' | 'explicit_final_delivered' | 'scheduled_wait';
      /** Wall-clock epoch ms at which the CLI turn actually reached its native
       *  terminal. Absent when the emitter cannot vouch for a real instant, in
       *  which case the recorder falls back to its own write time (which is NOT
       *  the completion time — that fallback is exactly why this field exists). */
      completedAtMs?: number;
      /** True native execution time: from the moment this turn's input was
       *  literally written to the CLI, to `completedAtMs`. Deliberately excludes
       *  daemon/worker queueing before the write, so it measures the CLI, not the
       *  backlog. Omitted (never guessed, never zero-filled) whenever the start
       *  instant is unknown — an absent duration is honest, a fabricated one is
       *  not. Always a non-negative integer when present. */
      durationMs?: number;
      /** Non-completed terminals only, when the worker has it: the provider's
       *  raw error text (Claude's API-error record, a structured bridge's
       *  error summary), masked and clipped (services/turn-failure-diagnostics). */
      errorDetail?: string;
      /** Non-completed terminals only: the CLI screen's last rows when the
       *  turn ended, masked and clipped. */
      screenTail?: string;
      /** Retryable failures only: epoch ms at which the provider's own error
       *  text said the request may be retried (gateway "available at …",
       *  Retry-After, "try again in 30s"). A scheduling hint for the daemon's
       *  ordinary-turn recovery, which re-validates it. */
      providerRetryAtMs?: number;
      /** Non-completed terminals only: transcript time of the last request the
       *  provider answered before this failure — when its prompt cache was last
       *  refreshed. Bounds how long a recovery is worth waiting. */
      providerLastSuccessAtMs?: number;
      /** `failed` Claude Code terminals only: the turn ended on Claude Code's
       *  API safety-refusal error frame (services/claude-transcript.ts
       *  isClaudeRefusalErrorEvent). The error code stays the generic
       *  `provider_invalid_request`; only an opt-in `quotaFallbackChain`
       *  `refusal` kind reads this. */
      safetyRefusal?: true;
      /** `failed` Claude Code terminals only: the transcript's last turn is this
       *  turn's input answered by API errors alone — no tool call, no text. The
       *  next input may cut it out instead of stacking on top (see
       *  services/failed-turn-rewind.ts). */
      directFailure?: true;
      traexPromptCheckpoint?: import("./services/traex-prompt-checkpoint.js").TraexPromptCheckpoint;
      /** Covered mid-turn absorbed member turn IDs folded into this host turn's
       *  single execution (Claude `attachment(queued_command)`). Lets the daemon
       *  register merged-turn membership before member terminals arrive. */
      absorbedTurnIds?: string[];
      /** Set on a turn folded mid-turn into an already-running host turn. */
      absorbedIntoTurnId?: string;
      absorbedIntoDispatchAttempt?: number;
      /** Deterministic worker classification of whether this absorbed member was
       *  covered by its host turn's execution/final, or must stay standalone. */
      absorbedCoverage?: import('./core/turn-absorption.js').AbsorbedTurnCoverage;
      /** Set on a structured-bridge turn (Codex/TraeX) whose final was already
       *  delivered under a proven superseded predecessor turn. */
      supersededFinalDelivered?: true;
      /** Exact predecessor turn ID whose explicit final justified `supersededFinalDelivered`. */
      supersededFinalSourceTurnId?: string;
      /** Exact replacing turn ID when a superseded/rotated ambiguous turn was cut short by a known turn. */
      supersededByTurnId?: string;
      /** True when a local/terminal/scheduled turn cut short this ambiguous turn. */
      supersededByLocal?: true;
    }
  | {
      /** Outcome of a message's {@link FailedTurnRewindDirective}, sent before
       *  the message reaches the CLI: `rewound` = the failed turn was cut and
       *  the directive's content is what the CLI gets; `declined` = nothing
       *  was cut and the message's own content goes in as usual. */
      type: 'failed_turn_rewind';
      turnId: string;
      failedTurnId: string;
      outcome: 'rewound' | 'declined';
      /** The final rewritten input no longer uses its sidecar. */
      inlineEnvelope?: true;
      reason: string;
    }
  | { type: 'adopt_preamble'; userText: string; assistantText: string; turnId?: string }
  | { type: 'deferred_topic_materialized'; sessionId: string; turnId: string; rootMessageId: string }
  | { type: 'riff_access_url'; accessUrl: string; directAccessUrl?: string; turnId?: string; dispatchAttempt?: number }
  | { type: 'riff_task_id'; taskId: string | null }
  | { type: 'remote_backend_state'; state: RemoteRunnerBackendState }
  | { type: 'remote_orphan_verdict'; verdict: import('./adapters/backend/remote-runner-protocol.js').RemoteRunnerOrphanVerdict }
  | { type: 'remote_final_acknowledged'; turnId: string; ok: boolean }
  | { type: 'remote_startup_progress'; stage: string | null; turnId?: string; dispatchAttempt?: number }
  | { type: 'remote_turn_notice'; turnId?: string; notice: 'model_slow' | 'model_retrying' }
  | { type: 'external_authorization_requested'; turnId: string }
  | { type: 'remote_turn_activity'; turnId?: string; kind: string }
  | { type: 'remote_turn_todos'; turnId?: string; todos: import('./adapters/backend/remote-runner-protocol.js').RemoteRunnerTurnTodos }
  | { type: 'remote_usage'; usage: RemoteRunnerUsageReport }
  | {
      type: 'remote_shutdown_result';
      requestId: string;
      phase: 'prepare' | 'abort';
      ok: boolean;
      taskId: string | null;
      error?: string;
    }
  | {
      type: 'close_abort_result';
      requestId: string;
      ok: boolean;
      /**
       * Did the backend ACTUALLY restore write admission?
       *
       * Distinct from `ok` on purpose. A rollback can be handled successfully and
       * still be REFUSED, because the backend holds a latched fence (an unproven
       * local subtree, an unnamed remote session): "the close was abandoned" is not
       * evidence that the survivor died. The daemon inferred restoration from `ok`
       * alone, so a refused rollback was journalled as `admissionRestored: true`
       * while write() kept returning false. Absent means `ok` (legacy behaviour).
       */
      admissionRestored?: boolean;
      /** Why admission is still fenced, for logs and the durable journal. */
      fenceReason?: string;
      error?: string;
    }
  | {
      type: 'close_result';
      requestId: string;
      ok: boolean;
      taskId?: string;
      error?: string;
      /**
       * The LOCAL subtree could not be proven gone, even though the close itself
       * succeeded. Distinct from a remote lineage residual: that one names a
       * surviving remote task id, this one names a still-unproven process tree on
       * THIS host whose containment handle was deliberately not released.
       *
       * On the wire because the daemon cannot re-derive it. Without it an ok:true
       * close arrived as a bare success and was published as an ordinary closed
       * row, contradicting the retained device-isolation blocker.
       */
      residual?: 'local_subtree_unprovable_on_platform' | 'local_subtree_boundary_unproven';
      /**
       * May the daemon roll this failed prepare back?
       *
       * Without it on the wire the tri-state existed only inside the worker: the
       * daemon saw a bare ok:false and sent close_abort unconditionally, which
       * laundered `uncertain` back into `retryable`. See SessionDestroyResult.
       */
      recovery?: 'retryable' | 'uncertain' | 'irreversible';
      /**
       * May write admission be restored? SEPARATE from `recovery`, which answers
       * whether the CLOSE may be retried. They disagree on a real state: an
       * unproven local child termination is retryable (nothing irreversible ran)
       * while a process holding the injected credential may still be alive.
       * Deriving one from the other is what re-opened writes onto a live orphan.
       * Absent is derived from `recovery`. See SessionDestroyResult.
       */
      admission?: 'restorable' | 'fenced';
    }
  /** Worker is dying on an uncaught exception/rejection. Best-effort terminal
   *  diagnostic (sendAndFlush, truncated) so the daemon can surface the real
   *  crash cause on the card instead of a generic worker-exit message. */
  | { type: 'worker_fatal'; message: string };
