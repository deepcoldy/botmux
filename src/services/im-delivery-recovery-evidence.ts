import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { findCodexRolloutBySessionId } from './codex-transcript.js';
import { bridgePostText, hasTrailingBridgeSentinelLine, hasUserVisibleText, isBridgeNothingToSendFinal,
  isBridgeSendCompletionNarration, type BridgeSendMarker } from './bridge-fallback-gate.js';
import { scrubSecrets } from './insight/scrub.js';
import type { ImDeliveryRecoveryFact, ImDeliveryRecoveryInput } from './im-delivery-recovery-summary.js';
import type { SessionTurnInbound } from './session-turns.js';
import { openDatabaseSyncOrThrow } from './sqlite-compat.js';

export interface ImDeliveryRecoveryEvidenceQuery {
  dataDir: string;
  sessionId: string;
  turnId: string;
  sourceMessageId: string;
  // From the daemon's original session and destination, never the CLI prompt.
  chatId: string;
  chatType: string;
  botOpenId?: string;
  expectedSenderOpenId?: string;
  dispatchAttempt?: number;
  codexHome?: string;
}

type Anchor = { cliId: string; cliSessionId?: string; inputSha256: string };
type Reply = { responseKind: string; messageId: string; text?: string; at: number };
type Row = { event_key: string; payload: string };
export interface ImDeliveryRecoveryOrigin {
  readonly sourceMessageId: string;
  readonly senderOpenId: string;
  readonly placement: SessionTurnInbound['placement'];
}

export interface ImDeliveryRecoveryEvidence extends ImDeliveryRecoveryOrigin {
  model?: string;
  summaryInput: ImDeliveryRecoveryInput;
}

function committedTurn(query: ImDeliveryRecoveryEvidenceQuery) {
  const db = openDatabaseSyncOrThrow(join(query.dataDir, 'session-turns', 'turns.sqlite'), { readOnly: true });
  try {
    const rows = db.prepare('SELECT event_key, payload FROM events WHERE session_id = ? AND turn_id = ? ORDER BY seq LIMIT 257')
      .all(query.sessionId, query.turnId) as Row[];
    if (rows.length === 257) return;
    const inbounds: SessionTurnInbound[] = [];
    const anchors: Anchor[] = [];
    const replies: Reply[] = [];
    for (const row of rows) {
      const event = JSON.parse(row.payload);
      if (row.event_key.startsWith('input:')) {
        if (!event.inbound || row.event_key !== 'input:' + event.inbound.messageId) return;
        inbounds.push(event.inbound);
      } else if (row.event_key.startsWith('anchor:')) {
        anchors.push(event.anchor);
      } else if (row.event_key.startsWith('reply:')) {
        const reply = event.reply as Reply;
        if (row.event_key !== ['reply', reply.responseKind, reply.messageId, reply.at].join(':')) return;
        replies.push(reply);
      }
    }
    if (inbounds.length !== 1 || !anchors.length) return;
    return { inbound: inbounds[0], anchors, replies };
  } finally { db.close(); }
}

// Read a bounded snapshot of a regular file. Never wait on a pipe or consume
// later appends; a partial record at the snapshot edge invalidates this source.
async function readLines(path: string, maxBytes: number, visit: (line: string) => void) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size <= 0 || stat.size > maxBytes) return false;
    const last = Buffer.alloc(1);
    if ((await file.read(last, 0, 1, stat.size - 1)).bytesRead !== 1 || last[0] !== 10) return false;
    const stream = file.createReadStream({ start: 0, end: stat.size - 1, autoClose: false });
    const lines = createInterface({ input: stream, crlfDelay: Infinity });
    try {
      for await (const line of lines) if (line) visit(line);
      return stream.bytesRead === stat.size;
    } finally { lines.close(); stream.destroy(); }
  } finally { await file.close(); }
}

async function ownProgress(query: ImDeliveryRecoveryEvidenceQuery, inbound: SessionTurnInbound, replies: Reply[]) {
  const progress = replies.filter(reply => reply.responseKind === 'progress' && typeof reply.text === 'string'
    && reply.text.trim() && reply.text.length <= 1500);
  if (!progress.length) return [];
  const own = new Set<string>();
  const root = inbound.placement.kind === 'thread' ? inbound.placement.rootMessageId : undefined;
  try {
    const valid = await readLines(join(query.dataDir, 'turn-sends', query.sessionId + '.jsonl'), 4 * 1024 * 1024, line => {
      const marker: BridgeSendMarker = JSON.parse(line);
      if (marker.sessionId === query.sessionId && marker.targetSessionId === query.sessionId
        && marker.turnId === query.turnId && marker.dispatchAttempt === query.dispatchAttempt
        && marker.deliveryKind === 'current_session_send' && marker.responseKind === 'progress'
        && marker.targetChatId === query.chatId && marker.targetRootMessageId === root
        && marker.messageId && /^om_[\w-]+$/.test(marker.messageId) && marker.terminalIndependent !== true) {
        own.add(marker.messageId + ':' + marker.sentAtMs);
      }
    });
    if (!valid) return [];
  } catch { return []; }
  return progress.filter(reply => own.has(reply.messageId + ':' + reply.at)).slice(-11)
    .map(reply => ({ kind: 'public_progress' as const, sourceTurnId: query.turnId, text: reply.text! }));
}

const queryFacts = {
  branchSkill: '原轮尝试核对本地 Git 缓存的默认分支是否收录了目标 Skill。现有回执没有记录该目录是否命中，也无法确认远端发布状态。',
  worktree: '原轮查询了本地 Git 工作区的改动状态。现有回执没有给出可确认的改动清单。',
  trackedSkill: '原轮尝试核对该 Skill 的说明文件是否已被本地 Git 索引跟踪。',
  treeExists: '独立的 Git 对象存在性检查成功，确认本地缓存的默认分支含有指定 Skill 的说明文件。这项检查没有验证远端发布或本机安装。',
  trackedExists: '独立的 Git 索引检查成功，确认本地工作区的 Git 索引跟踪了指定 Skill 的说明文件。',
} as const;
type QueryFact = keyof typeof queryFacts;
type NativeTurnEvidence = { facts: Set<QueryFact>; model?: string; finalText?: string };

const repoArgument = /^\/[\w./-]+$/;
const skillPath = /^skills\/[a-zA-Z0-9_-]+$/;
const skillReadme = /^skills\/[a-zA-Z0-9_-]+\/SKILL\.md$/;
const branch = /^(?:origin\/)?(?:main|master)$/;

// A complete known foreground prefix is evidence that a query was attempted.
// Shell wrappers can append other commands, so their aggregate exit status is
// NEVER attributed to this prefix. No shell text, paths or stdout are emitted.
function knownQuery(command: unknown, ok: boolean): QueryFact | undefined {
  if (!Array.isArray(command) || !command.every(arg => typeof arg === 'string')) return;
  const [exe, ...args] = command;
  if (exe === '/bin/bash' && args.length === 2 && args[0] === '-lc') {
    const text: string = args[1];
    const checkout = /^git -C "\$HOME\/code\/[a-zA-Z0-9_-]+" /;
    const match = checkout.exec(text);
    if (!match) return;
    const tail = text.slice(match[0].length);
    if (/^ls-tree origin\/(?:main|master) skills\/[a-zA-Z0-9_-]+(?:;|$)/.test(tail)) return 'branchSkill';
    if (/^status --short(?:;|$)/.test(tail)) return 'worktree';
    if (/^ls-files (?:-- )?skills\/[a-zA-Z0-9_-]+\/SKILL\.md(?:;|$)/.test(tail)) return 'trackedSkill';
    return;
  }
  if (exe !== 'git' && exe !== '/usr/bin/git') return;
  const git = args[0] === '-C' && repoArgument.test(args[1]) ? args.slice(2) : args;
  if (git.length === 2 && git[0] === 'status' && git[1] === '--short') return 'worktree';
  if (git.length === 3 && git[0] === 'ls-tree' && branch.test(git[1]) && skillPath.test(git[2])) return 'branchSkill';
  // A plain ls-tree / ls-files can exit zero even when it found nothing.
  if (git.length === 4 && git[0] === 'ls-files' && git[1] === '--error-unmatch'
    && git[2] === '--' && skillReadme.test(git[3])) return ok ? 'trackedExists' : 'trackedSkill';
  if (git.length === 3 && git[0] === 'cat-file' && git[1] === '-e'
    && /^origin\/(?:main|master):skills\/[a-zA-Z0-9_-]+\/SKILL\.md$/.test(git[2])) return ok ? 'treeExists' : 'branchSkill';
}

const unsafeFinalPatterns = [
  /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/,
  /!\[|<img\b|<image\b|file:\/\/|(?:^|[\s("'\x60])(?:~\/|\/(?:home|Users|private|tmp|var|data\d*)\/)/i,
  /-----BEGIN [^-\n]*PRIVATE KEY-----|\b(?:Bearer|Basic)\s+\S+|(?:^|\n)\s*(?:authorization|set-cookie|cookie)\s*:|<redacted>/i,
  // Memory citation envelopes: Codex <oai-mem-citation> and TRAE CLI
  // 0.223.0+ <trae-mem-citation> (open or close tag; a complete trailing
  // block is already removed by bridgePostText before this check, so this
  // only rejects residual inline/malformed envelopes).
  /\bBOTMUX_[A-Z0-9_]+\b|<\/?(?:oai-mem-citation|trae-mem-citation|botmux[-_:]|analysis\b|tool_call\b|user_message\b)/i,
  /\[(?:[^\]\n]*truncated[^\]\n]*|已截断)\]|output truncated|输出已截断/i,
  /^\s*[{[]|^(?:route|routing|路由)(?:\s*[:：=→]|\s+)/i,
  /^(?:\x60+)?(?:generic|alert_rca|business_qa|design_review|code_review|other|none|null|undefined|done|no[_ ]reply|silence|ok|ack)(?:\x60+)?[.!。]?$/i,
];

/** This is a narrow alternative source for a missing task_complete message.
 * Do not use terminal narration, model reasoning, command output or an answer
 * owned by the ordinary native-final publishing path. */
function nativeAnswer(message: {
  id?: unknown; status?: unknown; content?: unknown; truncated?: unknown; incomplete_details?: unknown;
}): { id: string; text: string } | undefined {
  if (typeof message.id !== 'string' || !message.id || message.status !== 'completed' || message.truncated
    || message.incomplete_details != null || !Array.isArray(message.content) || message.content.length !== 1) return;
  const [part] = message.content;
  if (part?.type !== 'output_text' || typeof part.text !== 'string' || part.truncated
    || (part.annotations !== undefined && (!Array.isArray(part.annotations) || part.annotations.length))) return;
  const raw = part.text;
  if (raw.length > 1500 || isBridgeNothingToSendFinal(raw) || hasTrailingBridgeSentinelLine(raw)) return;
  const text = bridgePostText(raw, false).trim();
  if (!hasUserVisibleText(text) || isBridgeSendCompletionNarration(text) || scrubSecrets(text) !== text) return;
  // Plain visible prose only; no attachments, control records, terminal output
  // truncation markers, or operational secrets (even if the model mislabelled them).
  if (unsafeFinalPatterns.some(pattern => pattern.test(text))) return;
  return { id: message.id, text };
}

async function nativeTurnEvidence(anchors: Anchor[], codexHome?: string): Promise<NativeTurnEvidence | undefined> {
  const latest = anchors.at(-1);
  if (!latest || latest.cliId !== 'codex' || !latest.cliSessionId || !/^[\da-f-]{36}$/i.test(latest.cliSessionId)
    || !/^[\da-f]{64}$/.test(latest.inputSha256)
    || anchors.some(a => a.cliId !== latest.cliId || a.inputSha256 !== latest.inputSha256
      || (a.cliSessionId && a.cliSessionId !== latest.cliSessionId))) return;
  const path = findCodexRolloutBySessionId(latest.cliSessionId, { codexHome, noFollow: true });
  if (!path) return;
  const sessionId = latest.cliSessionId;
  let headerSeen = false;
  let current: { id: string; matched: boolean; commands: Map<string, boolean>; facts: Set<QueryFact>; models: Set<string | undefined>; final?: { id: string; text: string }; phaseLessFinal?: { id: string; text: string }; phaseLessSeen?: { id: string; text: string }; invalidPhaseLess?: boolean; invalidFinal?: boolean } | undefined;
  let result: NativeTurnEvidence | undefined;
  let matches = 0;
  // Only the trusted session header, original input hash, root turn boundaries
  // and completed shell command status participate. Tool payloads never become evidence.
  try {
    const valid = await readLines(path, 16 * 1024 * 1024, line => {
      if (!headerSeen) {
        const header = JSON.parse(line);
        if (header.type !== 'session_meta' || header.payload?.id !== sessionId) throw Error('unproven session');
        headerSeen = true;
        return;
      }
      if (!['"response_item"', '"turn_context"', '"task_started"', '"task_complete"', '"turn_aborted"', '"CommandExecution"', '"item_started"', '"item_completed"', '"user"'].some(key => line.includes(key))) return;
      const entry = JSON.parse(line);
      const p = entry.payload;
      // A phase-less assistant is a candidate, not a terminal. Any subsequent
      // work or non-final assistant invalidates a preamble; only task_complete
      // for this exact root can make the final candidate eligible for recovery.
      const candidate = current?.phaseLessFinal;
      const item = p.item;
      const sameMessageCompletion = p.type === 'item_completed' && candidate
        && item?.type === 'AgentMessage' && item.id === candidate.id
        && item.delivery !== 'async' && !item.questions
        && (item.phase == null || item.phase === 'final_answer')
        && (item.content === undefined || item.content === candidate.text
          || (Array.isArray(item.content) && item.content.length === 1
            && item.content[0]?.type === 'Text' && item.content[0].text === candidate.text));
      if (current && ((entry.type === 'response_item'
        && !(p.type === 'message' && p.role === 'assistant' && p.phase == null))
        || (entry.type === 'event_msg' && p.turn_id === current.id
          && (p.type === 'item_started' || p.type === 'item_completed') && !sameMessageCompletion))) current.phaseLessFinal = undefined;
      if (entry.type === 'event_msg' && p.type === 'task_started') {
        if (current?.matched) throw Error('missing terminal');
        const root = p.root_turn_id ?? p.turn_attribution?.root_turn_id;
        current = typeof p.turn_id === 'string' && p.turn_id === root
          ? { id: p.turn_id, matched: false, commands: new Map(), facts: new Set(), models: new Set() } : undefined;
      } else if (current && entry.type === 'turn_context' && p.turn_id === current.id
        && (p.root_turn_id === undefined || p.root_turn_id === current.id)
        && (p.thread_id === undefined || p.thread_id === sessionId)) {
        current.models.add(typeof p.model === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/.test(p.model)
          ? p.model : undefined);
      } else if (current && entry.type === 'response_item' && p.type === 'message' && p.role === 'user') {
        if (!Array.isArray(p.content) || !p.content.every((c: { type?: string; text?: string }) => c.type === 'input_text' && typeof c.text === 'string')) return;
        const text = p.content.map((c: { text: string }) => c.text).join('');
        if (createHash('sha256').update(text).digest('hex') === latest.inputSha256) {
          current.matched = true;
          matches++;
        }
      } else if (current?.matched && entry.type === 'response_item'
        && p.type === 'message' && p.role === 'assistant' && (p.phase === 'final_answer' || p.phase == null)) {
        const owner = p.internal_chat_message_metadata_passthrough?.turn_id;
        const answer = owner === current.id ? nativeAnswer(p) : undefined;
        if (p.phase == null) {
          // Phase-less preambles and answers are indistinguishable. Require a
          // unique well-formed candidate across the whole root, not a guess at
          // the last of multiple different messages. Unsafe tails still clear
          // the eligible candidate rather than falling back to earlier text.
          const seen = current.final ?? current.phaseLessSeen;
          if (answer && seen && (seen.id !== answer.id || seen.text !== answer.text)) current.invalidPhaseLess = true;
          if (!answer && current.final) current.invalidFinal = true;
          if (answer) current.phaseLessSeen = answer;
          current.phaseLessFinal = answer;
        } else if (!answer || ((current.final ?? current.phaseLessSeen)
          && ((current.final ?? current.phaseLessSeen)!.id !== answer.id
            || (current.final ?? current.phaseLessSeen)!.text !== answer.text))) {
          current.invalidFinal = true;
        } else {
          current.final = answer;
        }
      } else if (current && entry.type === 'event_msg' && p.turn_id === current.id) {
        if (p.type === 'turn_aborted') { current = undefined; return; }
        if (p.type === 'task_complete') {
          if (current.matched) {
            const model = current.models.size === 1 ? [...current.models][0] : undefined;
            const last = p.last_agent_message;
            const finalText = !current.invalidFinal && !current.invalidPhaseLess && (last == null || (typeof last === 'string' && !last.trim()))
              ? (current.final ?? current.phaseLessFinal)?.text : undefined;
            result = { facts: current.facts, ...(model ? { model } : {}), ...(finalText ? { finalText } : {}) };
          }
          current = undefined;
        } else if (current.matched && p.type === 'item_completed' && p.thread_id === sessionId && p.item?.type === 'CommandExecution') {
          const item = p.item;
          if (typeof item.id !== 'string' || !item.id || !Number.isSafeInteger(item.exit_code)
            || !['completed', 'failed'].includes(item.status)) return;
          const ok = item.exit_code === 0 && item.status === 'completed';
          if (current.commands.has(item.id) && current.commands.get(item.id) !== ok) throw Error('conflicting receipt');
          current.commands.set(item.id, ok);
          const fact = knownQuery(item.command, ok);
          if (fact) current.facts.add(fact);
        }
      }
    });
    if (valid && matches === 1 && !current?.matched) return result;
  } catch { /* Missing/ambiguous native evidence is never substituted by another turn. */ }
}

// The host may reuse the committed rows only within the original recovery call.
// Keep them private and bind the snapshot to every source and destination choice.
const origins = new WeakMap<ImDeliveryRecoveryOrigin, {
  binding: string;
  turn: NonNullable<ReturnType<typeof committedTurn>>;
}>();
function originBinding(query: ImDeliveryRecoveryEvidenceQuery): string {
  return JSON.stringify([query.dataDir, query.sessionId, query.turnId, query.sourceMessageId, query.chatId,
    query.chatType, query.botOpenId, query.expectedSenderOpenId, query.dispatchAttempt, query.codexHome]);
}

/** Verify the daemon's original IM participant and destination using only committed SQLite rows. */
export function readImDeliveryRecoveryOrigin(query: ImDeliveryRecoveryEvidenceQuery): ImDeliveryRecoveryOrigin | undefined {
  if (!/^[\w-]{1,128}$/.test(query.sessionId) || !/^om_[\w-]+$/.test(query.turnId)
    || query.sourceMessageId !== query.turnId || !query.chatId || !['group', 'p2p'].includes(query.chatType)) return;
  try {
    const turn = committedTurn(query);
    if (!turn) return;
    const { inbound } = turn;
    if (inbound.via !== 'lark' || inbound.messageId !== query.sourceMessageId || inbound.sender?.type !== 'user'
      || !/^ou_[\w-]+$/.test(inbound.sender.openId) || (query.expectedSenderOpenId && inbound.sender.openId !== query.expectedSenderOpenId)
      || typeof inbound.text !== 'string' || !inbound.text.trim() || inbound.text.length > 4000
      || (inbound.placement?.kind !== 'chat' && !(inbound.placement?.kind === 'thread' && /^om_[\w-]+$/.test(inbound.placement.rootMessageId)))
      || (query.chatType === 'group' && (!query.botOpenId || !inbound.mentions?.some(m => m.openId === query.botOpenId)))) return;
    const origin = Object.freeze({ sourceMessageId: inbound.messageId, senderOpenId: inbound.sender.openId,
      placement: Object.freeze(inbound.placement) });
    origins.set(origin, { binding: originBinding(query), turn });
    return origin;
  } catch { return; }
}

/** Read heavier evidence only when the host needs to attempt a recovery. */
export async function readImDeliveryRecoveryEvidence(query: ImDeliveryRecoveryEvidenceQuery,
  verifiedOrigin?: ImDeliveryRecoveryOrigin): Promise<ImDeliveryRecoveryEvidence | undefined> {
  try {
    const origin = verifiedOrigin ?? readImDeliveryRecoveryOrigin(query);
    const saved = origin && origins.get(origin);
    if (!origin || !saved || saved.binding !== originBinding(query)) return;
    const { inbound, replies } = saved.turn;
    if (replies.some(reply => reply.responseKind === 'final')) return;
    const progress = await ownProgress(query, inbound, replies);
    const observations: ImDeliveryRecoveryFact[] = [];
    const native = await nativeTurnEvidence(saved.turn.anchors, query.codexHome);
    for (const fact of native?.facts ?? []) {
      observations.push({ kind: 'verified_result', sourceTurnId: query.turnId, receipt: { scope: 'partial_result', finding: queryFacts[fact] } });
    }
    // Command exit counts describe transport activity, not progress on the
    // user's request. Keep them out of user-facing recovery evidence: otherwise
    // an empty turn can manufacture a misleading partial answer from counts alone.
    // A complete original answer stands alone; merging it with statistics or
    // a model summary would change what the original author intended to send.
    const approvedFacts: ImDeliveryRecoveryFact[] = native?.finalText
      ? [{ kind: 'verified_result', sourceTurnId: query.turnId, receipt: { scope: 'requested_result', finding: native.finalText } }]
      : [...progress.slice(-(12 - observations.length)), ...observations];
    return { ...origin,
      ...(native?.model ? { model: native.model } : {}), summaryInput: { sourceTurnId: query.turnId, userTask: inbound.text.trim(), approvedFacts } };
  } catch { return; }
}
