/**
 * Antigravity CoT (thinking process) transcript reader.
 *
 * Antigravity writes conversation logs incrementally to:
 *   ~/.gemini/antigravity-cli/brain/<cliSessionId>/.system_generated/logs/transcript_full.jsonl
 * next to a compact transcript.jsonl that cuts long thinking / content to its
 * head and tail (see antigravity-transcript.ts). The reader follows the full
 * log, falls back to the compact one when no full log exists, and moves a
 * compact read over to the full log (same record, mapped offset) once agy has
 * created it.
 *
 * Each line is a self-contained JSON object:
 *   - type:"USER_INPUT" (user prompt start)
 *   - type:"PLANNER_RESPONSE" (thinking, commentary text, tool_calls)
 *   - type:"GENERIC" or tool name (tool output / result)
 *
 * This reader runs for the session, streaming thinking, mid-turn text, tool calls
 * and tool results into the native Feishu CoT bubble (message_cot).
 *
 * When the coordinator spawns background subagents (`invoke_subagent`) or Swarm
 * workers (`swarm` with `action: "add"`), the parent transcript stays quiet
 * while child sessions execute in sibling brain directories. The reader tracks
 * active child sessions in-process and emits throttled, budgeted layered
 * summaries (milestones + periodic compact progress + thinking heartbeat) so
 * the parent CoT bubble stays alive without exhausting the 60KB turn cap.
 */
import { closeSync, constants, existsSync, fstatSync, openSync, statSync, watch, type FSWatcher } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import {
  scanJsonlBackwardFd,
  scanJsonlFromFd,
  scanJsonlFromOffset,
} from './jsonl-cursor.js';
import { antigravityRuntimeSignature, readLatestAntigravityRuntimeObservation } from './antigravity-usage.js';
import {
  antigravityFullSiblingPath,
  mapAntigravityCompactOffsetToFull,
  parseAntigravitySystemMessage,
  recordTimestampMs,
  resolveAntigravityTranscriptPath,
  unwrapAntigravityUserInput,
} from './antigravity-transcript.js';
import { boundSubjectForTransport, collapseSubject, subjectFromInputObject } from './cot-subject.js';

export const COT_TOOL_ARGS_MAX_CHARS = 600;
export const COT_TOOL_RESULT_MAX_CHARS = 800;
const POLL_INTERVAL_MS = 1_000;

const DEFAULT_CHILD_INITIAL_DELAY_MS = 8_000;
const DEFAULT_CHILD_SUMMARY_INTERVAL_MS = 20_000;
const DEFAULT_CHILD_HEARTBEAT_INTERVAL_MS = 45_000;
const DEFAULT_BOARD_NOTIFY_INTERVAL_MS = 8_000;
const CHILD_SUMMARY_MAX_CHARS = 12_000;
const CHILD_MILESTONE_MAX_CHARS = 14_000;
const MAX_TRACKED_CHILDREN = 16;
const CHILD_IDLE_EXPIRE_MS = 30 * 60_000;
const CHILD_ACTION_SUBJECT_MAX_CHARS = 40;

const CREATED_SUBAGENT_RE = /^(?:(?:Created|Completed) At: [^\r\n]+\r?\n)*Created the following subagent:\s*\{\s*"conversationId"\s*:\s*"([A-Za-z0-9._-]+)"/;
const SWARM_BOARD_NEW_MSG_RE = /^\[swarm\]\s+new board message\s+#(\d+)/i;
const TIMESTAMP_HEADER_RE = /^(?:(?:Created|Completed) At: [^\r\n]+\r?\n)+/;

/** The native user turn an entry batch belongs to. In adopt mode a person can
 *  type in the pane while a Lark turn runs, so the worker must not attribute
 *  CoT entries by "current turn" alone: it matches this input against its
 *  pending Lark fingerprints and drops batches owned by a local/unknown turn. */
export interface AntigravityCotTurnInput {
  /** Submitted payload with agy's USER_REQUEST envelope removed. */
  text: string;
  /** Transcript timestamp of the boundary USER_INPUT record. */
  timestampMs: number;
}

export type AntigravityCotEntriesHandler = (
  entries: readonly AntigravityCotEntry[],
  turnInput: AntigravityCotTurnInput | undefined,
) => void;

export type AntigravityCotEntry =
  | { kind: 'thinking'; text: string }
  | { kind: 'text'; text: string }
  | {
    kind: 'tool_call';
    id: string;
    name: string;
    args: string;
    subject?: string;
  }
  | { kind: 'tool_result'; id: string; result: string };

type PendingAntigravityTools = Array<{ id: string; name: string }>;

interface IdAllocation {
  used: Set<string>;
  nextSuffix: Map<string, number>;
}

interface PendingChildLaunch {
  kind: 'subagent' | 'swarm';
  label: string;
  typeName?: string;
  turnInput?: AntigravityCotTurnInput;
}

/** Independent lifecycle ledger. Unlike the display-layer pendingTools queue,
 * these entries survive USER_INPUT until their matching result arrives. An
 * expired entry remains as a bounded tombstone so a late Created cannot be
 * adopted by the current turn with a fabricated attribution. */
interface PendingLifecycleCall {
  callId: string;
  name: string;
  action?: string;
  turnInput?: AntigravityCotTurnInput;
  createdAtMs: number;
  stepIndex?: number;
  expired?: boolean;
  retired?: boolean;
  invalidated?: boolean;
  launch?: PendingChildLaunch;
  affectedChildIds?: string[];
  activationChildId?: string;
}

type TrackedChildStatus = 'running' | 'waiting' | 'reported' | 'stopped';

interface TrackedChildSession {
  conversationId: string;
  kind: 'subagent' | 'swarm';
  label: string;
  /** Untruncated protocol name for Swarm kill/status matching. */
  canonicalName?: string;
  /** Lark turn that launched this child; used when a later turn starts while
   *  the child is still running. */
  turnInput?: AntigravityCotTurnInput;
  typeName?: string;
  transcriptPath?: string;
  offset: number;
  toolSteps: number;
  lastAction?: string;
  lastReportedStep: number;
  status: TrackedChildStatus;
  /** Pending follow-up call ids. A failure removes only its own activation;
   * real activity or any success activates the child independently. */
  activationCallIds?: Set<string>;
  /** Kill is pending confirmation: suppress output but keep scanning activity. */
  stopRequested?: boolean;
  /** Restart-stop is reactivatable by a follow-up; kill/idle stops are final. */
  stopCause?: 'restart' | 'kill' | 'idle';
  addedAtMs: number;
  lastActivityMs: number;
  nextEmitAtMs: number;
}

interface ChildTrackingState {
  lifecycleCalls: PendingLifecycleCall[];
  children: Map<string, TrackedChildSession>;
  emittedCharsByTurn: Map<string, number>;
  lastBoardSeq?: number;
  lastBoardNotifyMsByTurn: Map<string, number>;
  lastSummaryOrHeartbeatMsByTurn: Map<string, number>;
}

function createChildTrackingState(): ChildTrackingState {
  return {
    lifecycleCalls: [],
    children: new Map(),
    emittedCharsByTurn: new Map(),
    lastBoardNotifyMsByTurn: new Map(),
    lastSummaryOrHeartbeatMsByTurn: new Map(),
  };
}

/** Ids already used by calls in this native turn. Keeping this state separately
 * from the FIFO is necessary: a completed call leaves pendingTools, but its id
 * remains on the reply card and must not be reused by a later record.
 *
 * Non-conflicting ids retain their legacy form across an in-place upgrade. On a
 * collision, deterministic suffixes disambiguate both mixed raw types (42 vs
 * "42") and repeated fallback step/index pairs. restorePendingTools replays the
 * same records in order and therefore reproduces the same allocation; no JSONL
 * byte offsets or compact/full layout leak into the pairing key. */
const idAllocations = new WeakMap<PendingAntigravityTools, IdAllocation>();

function toolCallId(rawId: unknown, stepIndex: unknown, index: number, pendingTools: PendingAntigravityTools): string {
  let allocation = idAllocations.get(pendingTools);
  if (!allocation) {
    allocation = { used: new Set(), nextSuffix: new Map() };
    idAllocations.set(pendingTools, allocation);
  }
  const base = (typeof rawId === 'string' || typeof rawId === 'number') && rawId !== ''
    ? String(rawId)
    : `call_${stepIndex ?? 'step'}_${index}`;
  if (!allocation.used.has(base)) {
    allocation.used.add(base);
    return base;
  }
  let suffix = allocation.nextSuffix.get(base) ?? 0;
  let id: string;
  do {
    suffix += 1;
    id = `${base}__botmux_${suffix}`;
  } while (allocation.used.has(id));
  allocation.nextSuffix.set(base, suffix);
  allocation.used.add(id);
  return id;
}

function truncateForCot(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

function parseToolArgsObject(raw: unknown): Record<string, unknown> | undefined {
  if (!raw) return undefined;
  if (typeof raw === 'object' && !Array.isArray(raw)) return raw as Record<string, unknown>;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (!trimmed.startsWith('{')) return undefined;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch { /* ignore */ }
  }
  return undefined;
}

function toolCallName(tc: unknown): string {
  if (!tc || typeof tc !== 'object') return '';
  const call = tc as { name?: unknown; function?: { name?: unknown } };
  const name = typeof call.name === 'string' ? call.name : call.function?.name;
  return typeof name === 'string' ? name : '';
}

function toolCallArgs(tc: unknown): unknown {
  if (!tc || typeof tc !== 'object') return undefined;
  const call = tc as { args?: unknown; function?: { arguments?: unknown } };
  return call.args ?? call.function?.arguments;
}

function isFailureStatus(status: unknown): boolean {
  return typeof status === 'string' && /^(error|failed|failure|invalid|cancelled|canceled)$/i.test(status.trim());
}

function childTurnKey(turnInput?: AntigravityCotTurnInput): string {
  return turnInput ? `${turnInput.timestampMs}:${turnInput.text}` : '';
}

function groupChildrenByTurn(children: readonly TrackedChildSession[]): Map<
  string,
  { turnInput?: AntigravityCotTurnInput; children: TrackedChildSession[] }
> {
  const groups = new Map<string, { turnInput?: AntigravityCotTurnInput; children: TrackedChildSession[] }>();
  for (const child of children) {
    const key = childTurnKey(child.turnInput);
    let group = groups.get(key);
    if (!group) {
      group = { turnInput: child.turnInput, children: [] };
      groups.set(key, group);
    }
    group.children.push(child);
  }
  return groups;
}

function setLifecycleStopRequested(
  tracking: ChildTrackingState,
  call: PendingLifecycleCall,
  requested: boolean,
): void {
  for (const cid of call.affectedChildIds ?? []) {
    const child = tracking.children.get(cid);
    if (child) child.stopRequested = requested;
  }
}

function hasPendingActivation(child: TrackedChildSession): boolean {
  return (child.activationCallIds?.size ?? 0) > 0;
}

function invalidateChildActivations(tracking: ChildTrackingState, conversationId: string): void {
  for (const call of tracking.lifecycleCalls) {
    if (call.activationChildId === conversationId) call.invalidated = true;
  }
}

function clearLifecycleActivation(tracking: ChildTrackingState, call: PendingLifecycleCall): void {
  if (!call.activationChildId) return;
  const child = tracking.children.get(call.activationChildId);
  if (!child?.activationCallIds) return;
  child.activationCallIds.delete(call.callId);
  if (child.activationCallIds.size === 0) delete child.activationCallIds;
}

function pruneLifecycleCalls(tracking: ChildTrackingState, now: number): void {
  for (const call of tracking.lifecycleCalls) {
    if (call.expired || now - call.createdAtMs <= CHILD_IDLE_EXPIRE_MS) continue;
    call.expired = true;
    clearLifecycleActivation(tracking, call);
  }
}

function queueLifecycleCall(tracking: ChildTrackingState, call: PendingLifecycleCall): void {
  tracking.lifecycleCalls.push(call);
  if (tracking.lifecycleCalls.length > 64) {
    const dropped = tracking.lifecycleCalls.shift();
    if (dropped) clearLifecycleActivation(tracking, dropped);
  }
}

function retireChildLifecycleCalls(tracking: ChildTrackingState, restartStep: number): void {
  const tools = new Set(['invoke_subagent', 'manage_subagents', 'send_message', 'swarm']);
  for (const call of tracking.lifecycleCalls) {
    const sameGeneration = call.stepIndex === undefined || call.stepIndex <= restartStep;
    if (!tools.has(call.name) || !sameGeneration) continue;
    // Keep bounded generation evidence: an exact old call id must settle the
    // old call, while an id-less cross-generation result must stay ambiguous.
    call.retired = true;
    clearLifecycleActivation(tracking, call);
    setLifecycleStopRequested(tracking, call, false);
  }
}

function resultCallId(record: any): string | undefined {
  for (const key of ['tool_call_id', 'toolCallId', 'call_id'] as const) {
    const value = record?.[key];
    if ((typeof value === 'string' || typeof value === 'number') && value !== '') return String(value);
  }
  return undefined;
}

function takeLaunchCall(
  tracking: ChildTrackingState,
  kind: PendingChildLaunch['kind'],
  record: any,
): PendingLifecycleCall | undefined {
  const id = resultCallId(record);
  const candidates = tracking.lifecycleCalls
    .map((call, index) => ({ call, index }))
    .filter(({ call }) => call.launch?.kind === kind);
  const exact = id ? candidates.find(({ call }) => call.callId === id) : undefined;
  // A supplied id that has no exact match is itself evidence against falling
  // back to an active/new launch or an unrelated FIFO entry.
  if (id && !exact) return undefined;
  if (!exact && (
    (candidates.some(({ call }) => call.expired) && candidates.some(({ call }) => !call.expired))
    || (candidates.some(({ call }) => call.retired) && candidates.some(({ call }) => !call.retired))
  )) {
    // Expired/retired and current-generation candidates are indistinguishable
    // without a call id. Do not guess either turn or consume either launch.
    return undefined;
  }
  const active = candidates.find(({ call }) => !call.expired && !call.retired);
  const selected = exact ?? active ?? candidates[0];
  if (!selected) return undefined;
  return tracking.lifecycleCalls.splice(selected.index, 1)[0];
}

function takeResultCall(tracking: ChildTrackingState, record: any): PendingLifecycleCall | undefined {
  const id = resultCallId(record);
  if (id) {
    const index = tracking.lifecycleCalls.findIndex(call => call.callId === id);
    return index >= 0 ? tracking.lifecycleCalls.splice(index, 1)[0] : undefined;
  }
  const toolName = typeof record?.tool_name === 'string'
    ? record.tool_name
    : typeof record?.toolName === 'string' ? record.toolName : undefined;
  if (toolName) {
    const action = typeof record?.action === 'string' ? record.action : undefined;
    const index = tracking.lifecycleCalls.findIndex(call => call.name === toolName
      && (!action || call.action === action));
    return index >= 0 ? tracking.lifecycleCalls.splice(index, 1)[0] : undefined;
  }
  return tracking.lifecycleCalls.shift();
}

/** Drop accounting for turns that no longer have any active child or pending
 * launch. Active old turns keep independent budgets across later USER_INPUTs. */
function pruneInactiveTurnState(tracking: ChildTrackingState): void {
  const activeKeys = new Set<string>();
  for (const call of tracking.lifecycleCalls) {
    if (call.launch && !call.expired && !call.retired) activeKeys.add(childTurnKey(call.launch.turnInput));
  }
  for (const child of tracking.children.values()) {
    if (child.status === 'running' || child.status === 'waiting' || hasPendingActivation(child)) {
      activeKeys.add(childTurnKey(child.turnInput));
    }
  }
  for (const map of [
    tracking.emittedCharsByTurn,
    tracking.lastBoardNotifyMsByTurn,
    tracking.lastSummaryOrHeartbeatMsByTurn,
  ]) {
    for (const key of map.keys()) {
      if (!activeKeys.has(key)) map.delete(key);
    }
  }
}

function recordChildBudget(
  tracking: ChildTrackingState,
  text: string,
  cap: number,
  turnInput?: AntigravityCotTurnInput,
): boolean {
  const key = childTurnKey(turnInput);
  const emitted = tracking.emittedCharsByTurn.get(key) ?? 0;
  if (emitted + text.length > cap) return false;
  tracking.emittedCharsByTurn.set(key, emitted + text.length);
  return true;
}

function lastSummaryOrHeartbeatMs(tracking: ChildTrackingState, turnInput?: AntigravityCotTurnInput): number {
  return tracking.lastSummaryOrHeartbeatMsByTurn.get(childTurnKey(turnInput)) ?? 0;
}

function markSummaryOrHeartbeat(
  tracking: ChildTrackingState,
  turnInput: AntigravityCotTurnInput | undefined,
  now: number,
): void {
  tracking.lastSummaryOrHeartbeatMsByTurn.set(childTurnKey(turnInput), now);
}

/** Compact transcripts JSON-encode individual argument fields; full logs and
 *  function-call encodings usually carry native values. Decode one layer for
 *  the fields this feature reads. */
function decodeArgumentValue(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}

function nonEmptyString(value: unknown): string {
  if (typeof value !== 'string') return '';
  const decoded = decodeArgumentValue(value);
  const text = typeof decoded === 'string' ? decoded : value;
  return collapseSubject(text);
}

function stringList(value: unknown): string[] {
  const decoded = decodeArgumentValue(value);
  return Array.isArray(decoded)
    ? decoded.filter((item): item is string => typeof item === 'string')
    : [];
}

function integerCount(value: unknown, minimum: number): number | undefined {
  const decoded = decodeArgumentValue(value);
  return typeof decoded === 'number'
    && Number.isInteger(decoded)
    && decoded >= minimum
    ? decoded
    : undefined;
}

function formatSpecialToolSubject(toolName: string, rawArgs: unknown): string {
  const args = parseToolArgsObject(rawArgs);
  if (!args) return '';
  if (toolName === 'invoke_subagent') {
    const role = nonEmptyString(args.Role);
    const typeName = nonEmptyString(args.TypeName);
    if (role && typeName) return `${role} (${typeName})`;
    if (role) return role;
    if (typeName) return typeName;
    const prompt = nonEmptyString(args.Prompt);
    return prompt || subjectFromInputObject(args);
  }
  if (toolName === 'manage_subagents') {
    const action = nonEmptyString(args.Action);
    const ids = stringList(args.ConversationIds);
    if (action === 'kill' && ids.length > 0) return `kill (${ids.length})`;
    return action;
  }
  if (toolName === 'swarm') {
    const action = nonEmptyString(args.action);
    const name = nonEmptyString(args.name);
    const title = nonEmptyString(args.title);
    const tasksValue = decodeArgumentValue(args.tasks);
    const tasks = Array.isArray(tasksValue) ? tasksValue : undefined;
    const count = integerCount(args.n, 2);
    if (action === 'add') {
      if (name && tasks && tasks.length > 0) return `add ${name} ×${tasks.length}`;
      if (name && count) return `add ${name} ×${count}`;
      return name ? `add ${name}` : 'add';
    }
    if ((action === 'kill' || action === 'model') && name) return `${action} ${name}`;
    if (action === 'title' && title) return `title · ${title}`;
    return action || name || title;
  }
  return '';
}

export function extractAntigravityCotEntriesFromRecord(
  d: any,
  pendingTools: PendingAntigravityTools,
): AntigravityCotEntry[] {
  if (!d || typeof d !== 'object') return [];
  const entries: AntigravityCotEntry[] = [];

  // User input lines never enter the thinking process; reset any pending tools
  if (d.type === 'USER_INPUT' || d.source === 'USER_EXPLICIT') {
    pendingTools.length = 0;
    idAllocations.delete(pendingTools);
    return entries;
  }

  // Explicitly ignore internal system messages and checkpoints:
  // they must NEVER leak into the thinking bubble and must NEVER consume pendingTools.
  if (
    d.source === 'SYSTEM' ||
    d.type === 'SYSTEM_MESSAGE' ||
    d.type === 'CHECKPOINT' ||
    d.type === 'TASK_NOTIFICATION'
  ) {
    return entries;
  }

  if (d.type === 'PLANNER_RESPONSE') {
    // Failed planners were not dispatched. Do not enqueue their tool calls for
    // a later GENERIC result to consume, and do not display phantom calls.
    if (isFailureStatus(d.status)) return entries;
    if (typeof d.thinking === 'string' && d.thinking.trim().length > 0) {
      entries.push({ kind: 'thinking', text: d.thinking });
    }
    // Only include `content` as mid-turn narration when this step also invokes
    // tools; a tool-less PLANNER_RESPONSE carries the turn's final reply,
    // which is delivered on the reply card and must not duplicate in CoT.
    const hasToolCalls = Array.isArray(d.tool_calls) && d.tool_calls.some((tc: unknown) => tc && typeof tc === 'object');
    if (hasToolCalls && typeof d.content === 'string' && d.content.trim().length > 0) {
      entries.push({ kind: 'text', text: d.content });
    }
    if (hasToolCalls) {
      d.tool_calls.forEach((tc: any, idx: number) => {
        if (!tc || typeof tc !== 'object') return;
        const toolName = toolCallName(tc) || 'tool';
        const rawArgs = toolCallArgs(tc);
        const id = toolCallId(tc.id, d.step_index, idx, pendingTools);
        pendingTools.push({ id, name: toolName });
        let argsStr = '';
        if (typeof rawArgs === 'string') {
          argsStr = rawArgs;
        } else if (rawArgs !== undefined) {
          try { argsStr = JSON.stringify(rawArgs); } catch { /* ignore */ }
        }
        const rawSubject = formatSpecialToolSubject(toolName, rawArgs)
          || (rawArgs ? subjectFromInputObject(rawArgs) : '');
        const subject = rawSubject ? boundSubjectForTransport(rawSubject) : undefined;
        entries.push({
          kind: 'tool_call',
          id,
          name: toolName,
          args: truncateForCot(argsStr, COT_TOOL_ARGS_MAX_CHARS),
          ...(subject ? { subject } : {}),
        });
      });
    }
    return entries;
  }

  // Tool execution results: strictly GENERIC (from MODEL or unlabelled) with non-empty content
  if (
    (d.source === 'MODEL' || !d.source) &&
    d.type === 'GENERIC' &&
    typeof d.content === 'string' &&
    d.content.length > 0
  ) {
    const pt = pendingTools.shift();
    const id = pt ? pt.id : `res_${d.step_index ?? Date.now()}`;
    entries.push({
      kind: 'tool_result',
      id,
      result: truncateForCot(d.content, COT_TOOL_RESULT_MAX_CHARS),
    });
    return entries;
  }

  return entries;
}

function stripTimestampHeaders(content: string): string {
  return content.replace(TIMESTAMP_HEADER_RE, '').trim();
}

function tryParseJsonBody(content: string): Record<string, unknown> | undefined {
  const body = stripTimestampHeaders(content);
  if (!body.startsWith('{')) return undefined;
  try {
    const parsed = JSON.parse(body);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : undefined;
  } catch {
    return undefined;
  }
}

function extractSwarmAddedWorkers(content: string): Array<{ conversationId: string; name: string; model?: string }> {
  const obj = tryParseJsonBody(content);
  if (!obj) return [];
  const results: Array<{ conversationId: string; name: string; model?: string }> = [];
  const pushItem = (item: unknown): void => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return;
    const rec = item as Record<string, unknown>;
    const cid = typeof rec.conversation_id === 'string' ? rec.conversation_id.trim()
      : typeof rec.conversationId === 'string' ? rec.conversationId.trim() : '';
    if (!cid || !/^[a-zA-Z0-9._-]+$/.test(cid)) return;
    const name = nonEmptyString(rec.name) || 'swarm-worker';
    const model = nonEmptyString(rec.model_display_name) || nonEmptyString(rec.model) || undefined;
    results.push({ conversationId: cid, name, ...(model ? { model } : {}) });
  };
  if (obj.status === 'added') {
    pushItem(obj);
  }
  for (const key of ['workers', 'added', 'members'] as const) {
    const list = obj[key];
    if (Array.isArray(list) && (obj.status === 'added' || key !== 'members')) {
      for (const item of list) pushItem(item);
    }
  }
  return results;
}

function compactChildToolLabel(name: string): string {
  const n = name.toLowerCase();
  if (n === 'post_board') return '发布公告板';
  if (n === 'read_board') return '读取公告板';
  if (n === 'send_message') return '提交汇报';
  if (n.includes('subagent')) return '派发子代理';
  if (n === 'swarm' || n.startsWith('swarm_')) return 'Swarm 协作';
  if (n.startsWith('dataworks_')) return '查询数仓';
  if (n.includes('bash') || n.includes('shell') || n.includes('command') || /(^|[^a-z])exec([^a-z]|$)/.test(n)) return '执行命令';
  if (n.includes('write') || n.includes('edit') || n.includes('patch') || n.includes('apply_edits')) return '编辑文件';
  if (n.includes('read') || n.includes('outline') || n.includes('slice') || n.includes('notebook')) return '读取文件';
  if (n.includes('grep') || n.includes('glob') || n.includes('search') || n.includes('fetch')) return '检索';
  if (n.includes('task') || n.includes('todo') || n.includes('plan')) return '任务管理';
  return name;
}

function compactChildActionSubject(name: string, rawArgs: unknown): string {
  const special = formatSpecialToolSubject(name, rawArgs);
  if (special) return truncateForCot(special, CHILD_ACTION_SUBJECT_MAX_CHARS);
  const args = parseToolArgsObject(rawArgs);
  if (!args) return '';
  // Prefer human-friendly summary first when available (e.g. run_command toolSummary)
  const summary = nonEmptyString(args.toolSummary) || nonEmptyString(args.toolAction);
  if (summary) return truncateForCot(summary, CHILD_ACTION_SUBJECT_MAX_CHARS);
  // For file paths, show only the basename to stay concise and avoid long local paths
  for (const pathKey of ['Path', 'file_path', 'path', 'TargetFile', 'AbsolutePath'] as const) {
    const p = nonEmptyString(args[pathKey]);
    if (p) return truncateForCot(basename(p) || p, CHILD_ACTION_SUBJECT_MAX_CHARS);
  }
  const raw = subjectFromInputObject(args);
  if (!raw) return '';
  return truncateForCot(raw, CHILD_ACTION_SUBJECT_MAX_CHARS);
}

function summarizeChildToolCall(name: string, rawArgs: unknown): string {
  const label = compactChildToolLabel(name);
  if (name === 'send_message' || name === 'post_board' || name === 'read_board') return label;
  const subject = compactChildActionSubject(name, rawArgs);
  return subject ? `${label} · ${subject}` : label;
}

function formatDurationCompact(ms: number): string {
  const totalSec = Math.max(1, Math.floor(ms / 1000));
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return min > 0 ? `${min}m${sec > 0 ? ` ${sec}s` : ''}` : `${sec}s`;
}

function registerTrackedChild(
  state: ReaderState,
  child: {
    conversationId: string;
    kind: 'subagent' | 'swarm';
    label: string;
    typeName?: string;
    turnInput?: AntigravityCotTurnInput | null;
    /** Only a matched lifecycle launch may revive a terminal child. */
    trustedLaunch?: boolean;
  },
  opts: { baselineToEof?: boolean } = {},
): void {
  const cid = child.conversationId.toLowerCase();
  if (!cid || !/^[a-zA-Z0-9._-]+$/.test(cid) || cid === state.cliSessionId.toLowerCase()) return;
  const tracking = state.childTracking;
  const now = Date.now();
  const existing = tracking.children.get(cid);
  if (existing?.status === 'stopped' && existing.stopCause !== 'restart' && !child.trustedLaunch) {
    // Duplicate/unknown Created is not a new launch and must not revive a
    // terminal kill/idle stop. Only a matched new lifecycle launch can do so.
    return;
  }
  if (existing) {
    existing.label = child.label ? truncateForCot(collapseSubject(child.label), 36) : existing.label;
    if (child.kind === 'swarm' && child.label) existing.canonicalName = collapseSubject(child.label);
    if (child.typeName) existing.typeName = child.typeName;
    if (child.turnInput) existing.turnInput = { ...child.turnInput };
    else if (child.turnInput === undefined && !existing.turnInput && state.turnInput) existing.turnInput = { ...state.turnInput };
    delete existing.stopCause;
    delete existing.activationCallIds;
    existing.stopRequested = false;
    existing.status = 'running';
    existing.lastActivityMs = now;
    existing.nextEmitAtMs = now + state.childInitialDelayMs;
    if (!tracking.lastSummaryOrHeartbeatMsByTurn.has(childTurnKey(existing.turnInput))) {
      markSummaryOrHeartbeat(tracking, existing.turnInput, now);
    }
    return;
  }
  // Evict oldest inactive child first if at cap, otherwise ignore overflow.
  if (tracking.children.size >= MAX_TRACKED_CHILDREN) {
    const inactive = Array.from(tracking.children.values())
      .filter(c => c.status !== 'running')
      .sort((a, b) => a.lastActivityMs - b.lastActivityMs)[0];
    if (inactive) tracking.children.delete(inactive.conversationId);
    else return;
  }
  const transcriptPath = resolveAntigravityTranscriptPath(cid, { brainDir: state.brainDir }) ?? undefined;
  let offset = 0;
  if (opts.baselineToEof && transcriptPath && existsSync(transcriptPath)) {
    try {
      // Scan without parsing records: the cursor remains at the last complete
      // newline even when the file contains only a partial first record or the
      // pending record exceeds the bounded tail-probe window.
      const baseline = scanJsonlFromOffset(transcriptPath, 0);
      if (baseline) offset = baseline.newOffset;
    } catch { offset = 0; }
  }
  const displayLabel = truncateForCot(
    collapseSubject(child.label) || (child.kind === 'swarm' ? 'swarm-worker' : '子代理'),
    36,
  );
  const canonicalName = child.kind === 'swarm' && child.label
    ? collapseSubject(child.label)
    : undefined;
  const childTurnInput = child.turnInput === null
    ? undefined
    : child.turnInput ?? state.turnInput;
  tracking.children.set(cid, {
    conversationId: cid,
    kind: child.kind,
    label: displayLabel,
    ...(canonicalName ? { canonicalName } : {}),
    ...(childTurnInput ? { turnInput: { ...childTurnInput } } : {}),
    ...(child.typeName ? { typeName: child.typeName } : {}),
    ...(transcriptPath ? { transcriptPath } : {}),
    offset,
    toolSteps: 0,
    lastReportedStep: 0,
    status: 'running',
    addedAtMs: now,
    lastActivityMs: now,
    nextEmitAtMs: now + state.childInitialDelayMs,
  });
  if (!tracking.lastSummaryOrHeartbeatMsByTurn.has(childTurnKey(childTurnInput))) {
    markSummaryOrHeartbeat(tracking, childTurnInput, now);
  }
}

function childMatchesSwarmName(child: TrackedChildSession, name: string, allowDescendants = false): boolean {
  const canonicalName = child.canonicalName ?? child.label;
  return canonicalName === name || (allowDescendants && canonicalName.startsWith(`${name}-`));
}

/** Observe a main-transcript record to keep child tracking in sync and emit
 *  whitelisted milestone summaries (subagent reports, swarm board updates).
 *  When `emitMilestones` is false (during history restoration), state is updated
 *  without producing any CoT entries. */
interface ChildMilestoneObservation {
  entries: AntigravityCotEntry[];
  turnInput?: AntigravityCotTurnInput;
}

function observeMainRecordForChildren(
  state: ReaderState,
  d: any,
  emitMilestones: boolean,
): ChildMilestoneObservation[] {
  if (!d || typeof d !== 'object') return [];
  const tracking = state.childTracking;
  const milestoneEntries: AntigravityCotEntry[] = [];
  let milestoneTurnInput = state.turnInput ? { ...state.turnInput } : undefined;
  const now = Date.now();

  if (d.type === 'USER_INPUT' && (d.source === undefined || d.source === 'USER_EXPLICIT')) {
    // Restore replay needs the same attribution boundary as the live scan;
    // otherwise adopt/shared-bridge workers fail closed after a restart while
    // a quiet parent waits on background children.
    state.turnInput = {
      text: unwrapAntigravityUserInput(typeof d.content === 'string' ? d.content : ''),
      timestampMs: recordTimestampMs(d),
    };
    // Creation receipts and waiting workers can outlive the turn that launched
    // them. Preserve both, while dropping only settled child sessions.
    pruneLifecycleCalls(tracking, now);
    for (const [cid, child] of tracking.children) {
      if (child.status !== 'running' && child.status !== 'waiting' && !hasPendingActivation(child)) tracking.children.delete(cid);
      else child.nextEmitAtMs = now + state.childInitialDelayMs;
    }
    pruneInactiveTurnState(tracking);
    tracking.emittedCharsByTurn.set(childTurnKey(state.turnInput), 0);
    tracking.lastBoardSeq = undefined;
    tracking.lastBoardNotifyMsByTurn.set(childTurnKey(state.turnInput), 0);
    markSummaryOrHeartbeat(tracking, state.turnInput, now);
    return [{ entries: milestoneEntries, turnInput: milestoneTurnInput }];
  }

  if (d.type === 'PLANNER_RESPONSE' && Array.isArray(d.tool_calls)) {
    pruneLifecycleCalls(tracking, now);
    const plannerFailed = isFailureStatus(d.status);
    const lifecycleCreatedAtMs = !emitMilestones && !Number.isFinite(Date.parse(d.created_at)) && state.turnInput
      ? state.turnInput.timestampMs
      : recordTimestampMs(d);
    for (const [callIndex, tc] of d.tool_calls.entries()) {
      if (!tc || typeof tc !== 'object') continue;
      const name = toolCallName(tc);
      const args = parseToolArgsObject(toolCallArgs(tc));
      const action = name === 'manage_subagents'
        ? nonEmptyString(args?.Action)
        : name === 'swarm' ? nonEmptyString(args?.action) : undefined;
      const rawCallId = (tc as { id?: unknown }).id;
      const callId = (typeof rawCallId === 'string' || typeof rawCallId === 'number') && rawCallId !== ''
        ? String(rawCallId)
        : `call_${d.step_index ?? 'step'}_${callIndex}_${state.turnInput?.timestampMs ?? now}`;
      const call: PendingLifecycleCall = {
        callId,
        name,
        ...(action ? { action } : {}),
        ...(state.turnInput ? { turnInput: { ...state.turnInput } } : {}),
        createdAtMs: lifecycleCreatedAtMs,
        ...(typeof d.step_index === 'number' && Number.isFinite(d.step_index) ? { stepIndex: d.step_index } : {}),
      };
      if (!plannerFailed) {
        if (name === 'invoke_subagent') {
          const label = nonEmptyString(args?.Role) || nonEmptyString(args?.Prompt) || '子代理';
          const typeName = nonEmptyString(args?.TypeName) || undefined;
          call.launch = {
            kind: 'subagent',
            label,
            ...(typeName ? { typeName } : {}),
            ...(state.turnInput ? { turnInput: { ...state.turnInput } } : {}),
          };
        } else if (name === 'manage_subagents' && (action === 'kill' || action === 'kill_all')) {
          const affected = action === 'kill_all'
            ? Array.from(tracking.children.values()).filter(child => child.kind === 'subagent')
            : stringList(args?.ConversationIds).map(rawId => tracking.children.get(rawId.toLowerCase()))
              .filter((child): child is TrackedChildSession => child !== undefined);
          call.affectedChildIds = affected.map(child => child.conversationId);
          setLifecycleStopRequested(tracking, call, true);
        } else if (name === 'send_message') {
          const recipient = nonEmptyString(args?.Recipient).toLowerCase();
          const child = recipient ? tracking.children.get(recipient) : undefined;
          if (child && (child.status !== 'stopped' || child.stopCause === 'restart')) {
            call.activationChildId = child.conversationId;
            child.activationCallIds ??= new Set();
            child.activationCallIds.add(call.callId);
          }
        } else if (name === 'swarm' && action === 'add') {
          const label = nonEmptyString(args?.name) || 'swarm-worker';
          const model = nonEmptyString(args?.model) || undefined;
          call.launch = {
            kind: 'swarm',
            label,
            ...(model ? { typeName: model } : {}),
            ...(state.turnInput ? { turnInput: { ...state.turnInput } } : {}),
          };
        } else if (name === 'swarm' && action === 'kill') {
          const targetName = nonEmptyString(args?.name);
          if (targetName) {
            call.affectedChildIds = Array.from(tracking.children.values())
              .filter(child => child.kind === 'swarm' && childMatchesSwarmName(child, targetName, true))
              .map(child => child.conversationId);
            setLifecycleStopRequested(tracking, call, true);
          }
        }
      }
      // A FAILED planner was never dispatched and has no result to consume.
      // Queue only real calls, including unrelated tools, in both live and
      // baseline replay so result ordering stays on this independent ledger.
      if (!plannerFailed) queueLifecycleCall(tracking, call);
    }
    return [{ entries: milestoneEntries, turnInput: milestoneTurnInput }];
  }

  if ((d.source === 'MODEL' || !d.source) && d.type === 'GENERIC' && typeof d.content === 'string' && d.content.length > 0) {
    pruneLifecycleCalls(tracking, now);
    const jsonBody = tryParseJsonBody(d.content);
    const failedReceipt = isFailureStatus(d.status) || isFailureStatus(jsonBody?.status);
    const subMatch = CREATED_SUBAGENT_RE.exec(d.content);
    const addedWorkers = extractSwarmAddedWorkers(d.content);

    if (subMatch || addedWorkers.length > 0) {
      const kind = subMatch ? 'subagent' : 'swarm';
      const launchCall = takeLaunchCall(tracking, kind, d);
      if (failedReceipt) return [{ entries: milestoneEntries, turnInput: milestoneTurnInput }];
      const launch = launchCall?.launch;
      if (subMatch) {
        registerTrackedChild(state, {
          conversationId: subMatch[1],
          kind: 'subagent',
          label: launch?.label ?? '子代理',
          typeName: launch?.typeName,
          turnInput: launch?.turnInput ?? null,
          trustedLaunch: launchCall !== undefined,
        }, { baselineToEof: !emitMilestones });
      } else {
        for (const worker of addedWorkers) {
          registerTrackedChild(state, {
            conversationId: worker.conversationId,
            kind: 'swarm',
            label: worker.name,
            typeName: worker.model,
            turnInput: launch?.turnInput ?? null,
          }, { baselineToEof: !emitMilestones });
        }
      }
      return [{ entries: milestoneEntries, turnInput: milestoneTurnInput }];
    }

    const call = takeResultCall(tracking, d);
    if (failedReceipt) {
      // Launch calls are simply discarded; kill never changed status, and a
      // follow-up activation removes only this call's pending id.
      if (call) {
        clearLifecycleActivation(tracking, call);
        setLifecycleStopRequested(tracking, call, false);
      }
      return [{ entries: milestoneEntries, turnInput: milestoneTurnInput }];
    }

    if (call?.activationChildId) {
      const child = tracking.children.get(call.activationChildId);
      clearLifecycleActivation(tracking, call);
      if (child && !call.invalidated && !call.retired) {
        delete child.stopCause;
        child.status = 'running';
        child.lastActivityMs = now;
        child.nextEmitAtMs = now + state.childInitialDelayMs;
      }
    }

    if (call && (call.action === 'kill' || call.action === 'kill_all')) {
      for (const cid of call.affectedChildIds ?? []) {
        const child = tracking.children.get(cid);
        if (!child) continue;
        invalidateChildActivations(tracking, cid);
        delete child.activationCallIds;
        child.stopRequested = false;
        child.stopCause = 'kill';
        child.status = 'stopped';
      }
    }

    if (jsonBody) {
      if (jsonBody.status === 'killed' && typeof jsonBody.name === 'string') {
        const killedName = nonEmptyString(jsonBody.name);
        for (const child of tracking.children.values()) {
          // A result names exactly one worker. Prefix/descendant matching is
          // limited to an explicit planner kill request, never this receipt.
          if (child.kind === 'swarm' && childMatchesSwarmName(child, killedName)) {
            invalidateChildActivations(tracking, child.conversationId);
            child.stopCause = 'kill';
            child.status = 'stopped';
          }
        }
      } else if (Array.isArray(jsonBody.members)) {
        // Sync live worker state from `swarm(action: "status")`
        for (const m of jsonBody.members) {
          if (!m || typeof m !== 'object') continue;
          const mRec = m as Record<string, unknown>;
          const mName = nonEmptyString(mRec.name);
          const mState = nonEmptyString(mRec.state).toLowerCase();
          if (!mName || !mState) continue;
          for (const child of tracking.children.values()) {
            if (child.kind !== 'swarm' || !childMatchesSwarmName(child, mName)) continue;
            if (mState === 'killed' || mState === 'stopped') {
              invalidateChildActivations(tracking, child.conversationId);
              child.stopCause = 'kill';
              child.status = 'stopped';
            } else if (mState === 'waiting') child.status = 'waiting';
            else if (mState === 'working') {
              delete child.stopCause;
              child.status = 'running';
              child.lastActivityMs = now;
            }
          }
        }
      }
    }
    return [{ entries: milestoneEntries, turnInput: milestoneTurnInput }];
  }

  // Whitelisted SYSTEM_MESSAGE milestones (never leak arbitrary system prompts)
  const isSystem = d.type === 'SYSTEM_MESSAGE' || (d.type === 'USER_INPUT' && d.source === 'SYSTEM');
  if (isSystem && typeof d.content === 'string') {
    const parsed = parseAntigravitySystemMessage(d.content);
    if (parsed.serverRestart) {
      const affectedChildren = Array.from(tracking.children.values())
        .filter(c => c.status === 'running' || c.status === 'waiting' || hasPendingActivation(c));
      const restartStep = typeof d.step_index === 'number' && Number.isFinite(d.step_index)
        ? d.step_index
        : Number.POSITIVE_INFINITY;
      // Pending launches and provisional operations from the stopped generation
      // must not capture receipts from the restarted generation.
      retireChildLifecycleCalls(tracking, restartStep);
      for (const child of affectedChildren) {
        delete child.activationCallIds;
        child.stopRequested = false;
        child.stopCause = 'restart';
        child.status = 'stopped';
      }
      if (!emitMilestones) return [];
      const observations: ChildMilestoneObservation[] = [];
      const text = '⚠️ 后台子代理已因服务重启中止';
      for (const group of groupChildrenByTurn(affectedChildren).values()) {
        if (!recordChildBudget(tracking, text, CHILD_MILESTONE_MAX_CHARS, group.turnInput)) continue;
        markSummaryOrHeartbeat(tracking, group.turnInput, now);
        observations.push({
          entries: [{ kind: 'text', text }],
          ...(group.turnInput ? { turnInput: { ...group.turnInput } } : {}),
        });
      }
      return observations;
    }

    if (parsed.sender) {
      const child = tracking.children.get(parsed.sender.toLowerCase());
      if (child && child.kind === 'subagent') {
        // Unknown launch attribution is explicit: reports from that child must
        // not fall back to whichever USER_INPUT happens to be current.
        milestoneTurnInput = child.turnInput ? { ...child.turnInput } : undefined;
        child.status = 'reported';
        child.lastActivityMs = now;
        if (emitMilestones) {
          const allSubagents = Array.from(tracking.children.values()).filter(
            c => c.kind === 'subagent' && c.status !== 'stopped'
              && childTurnKey(c.turnInput) === childTurnKey(milestoneTurnInput),
          );
          const reportedCount = allSubagents.filter(c => c.status === 'reported').length;
          const progressTag = allSubagents.length > 1 ? `（${reportedCount}/${allSubagents.length}）` : '';
          const text = `✅ 子代理「${child.label}」已回报${progressTag}`;
          if (recordChildBudget(tracking, text, CHILD_MILESTONE_MAX_CHARS, milestoneTurnInput)) {
            milestoneEntries.push({ kind: 'text', text });
            markSummaryOrHeartbeat(tracking, milestoneTurnInput, now);
          }
        }
        return [{ entries: milestoneEntries, turnInput: milestoneTurnInput }];
      }
    }

    if (parsed.sender === 'system' && parsed.payload) {
      const boardMatch = SWARM_BOARD_NEW_MSG_RE.exec(parsed.payload.trim());
      if (boardMatch) {
        const seq = Number(boardMatch[1]);
        const swarmWorkers = Array.from(tracking.children.values()).filter(c => c.kind === 'swarm' && c.status !== 'stopped');
        if (Number.isSafeInteger(seq) && (tracking.lastBoardSeq === undefined || seq > tracking.lastBoardSeq)) {
          tracking.lastBoardSeq = seq;
          if (!emitMilestones) return [];
          const observations: ChildMilestoneObservation[] = [];
          for (const group of groupChildrenByTurn(swarmWorkers).values()) {
            const turnKey = childTurnKey(group.turnInput);
            const lastNotify = tracking.lastBoardNotifyMsByTurn.get(turnKey) ?? 0;
            if (now - lastNotify < state.boardNotifyIntervalMs) continue;
            const runningCount = group.children.filter(c => c.status === 'running').length;
            const statusTag = runningCount > 0
              ? `，活跃 ${runningCount}/${group.children.length}`
              : `，共 ${group.children.length} 路协作`;
            const text = `🐝 Swarm 公告板更新（#${seq}${statusTag}）`;
            if (!recordChildBudget(tracking, text, CHILD_MILESTONE_MAX_CHARS, group.turnInput)) continue;
            tracking.lastBoardNotifyMsByTurn.set(turnKey, now);
            markSummaryOrHeartbeat(tracking, group.turnInput, now);
            observations.push({
              entries: [{ kind: 'text', text }],
              ...(group.turnInput ? { turnInput: { ...group.turnInput } } : {}),
            });
          }
          return observations;
        }
      }
    }
  }

  return [{ entries: milestoneEntries, turnInput: milestoneTurnInput }];
}

function isChildLifecycleActivity(record: any): boolean {
  if (!record || typeof record !== 'object') return false;
  if (record.type === 'PLANNER_RESPONSE') return true;
  if (record.type === 'GENERIC' || record.type === 'SYSTEM_MESSAGE' || record.type === 'USER_INPUT') {
    return typeof record.content === 'string' && record.content.trim().length > 0;
  }
  return false;
}

function scanChildTranscript(state: ReaderState, child: TrackedChildSession, now: number): boolean {
  if (!child.transcriptPath) {
    const resolved = resolveAntigravityTranscriptPath(child.conversationId, { brainDir: state.brainDir });
    if (!resolved) return false;
    child.transcriptPath = resolved;
  } else {
    const fullPath = antigravityFullSiblingPath(child.transcriptPath);
    if (fullPath && existsSync(fullPath)) {
      const mapped = mapAntigravityCompactOffsetToFull(child.transcriptPath, child.offset, fullPath);
      if (mapped !== undefined) {
        child.transcriptPath = fullPath;
        child.offset = mapped;
      }
    }
  }

  let stSize = 0;
  try {
    stSize = statSync(child.transcriptPath).size;
  } catch {
    return false;
  }
  if (stSize <= child.offset) return false;

  let sawNewActivity = false;
  const scanned = scanJsonlFromOffset(child.transcriptPath, child.offset, {
    onLine: (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      try {
        const record = JSON.parse(trimmed);
        if (!record || typeof record !== 'object') return;
        if (isChildLifecycleActivity(record)) sawNewActivity = true;
        if (record.type === 'PLANNER_RESPONSE') {
          const toolCalls = Array.isArray(record.tool_calls)
            ? record.tool_calls.filter((tc: unknown) => tc && typeof tc === 'object')
            : [];
          if (toolCalls.length > 0) {
            child.toolSteps += toolCalls.length;
            const lastCall = toolCalls[toolCalls.length - 1];
            const toolName = toolCallName(lastCall) || 'tool';
            child.lastAction = summarizeChildToolCall(toolName, toolCallArgs(lastCall));
            child.lastActivityMs = now;
            if (child.status === 'waiting') child.status = 'running';
            sawNewActivity = true;
          } else if (typeof record.content === 'string' && record.content.trim().length > 0) {
            // Swarm worker finished a turn and is now idle/waiting on the board.
            if (child.kind === 'swarm') {
              child.status = 'waiting';
            }
            child.lastActivityMs = now;
          }
        } else if (record.type === 'SYSTEM_MESSAGE' && child.kind === 'swarm' && child.status === 'waiting') {
          // A new board message woke up a waiting swarm worker.
          child.status = 'running';
          child.lastActivityMs = now;
        }
      } catch {
        // Incomplete or malformed line; ignore
      }
    },
  });
  if (scanned) {
    child.offset = scanned.newOffset;
  }
  return sawNewActivity;
}

function pollTrackedChildren(state: ReaderState): void {
  const tracking = state.childTracking;
  const now = Date.now();
  pruneLifecycleCalls(tracking, now);
  if (tracking.children.size === 0) return;

  const dueUpdates: TrackedChildSession[] = [];
  const runningChildren: TrackedChildSession[] = [];

  for (const child of tracking.children.values()) {
    if (child.status === 'stopped' && !(child.stopCause === 'restart' && hasPendingActivation(child))) continue;
    if (child.status === 'reported' && !hasPendingActivation(child)) continue;
    const scanRestartActivation = child.status === 'stopped'
      && child.stopCause === 'restart' && hasPendingActivation(child);
    let sawActivity = scanRestartActivation ? scanChildTranscript(state, child, now) : false;
    // Expire long-idle children so stale subagents cannot poll forever. A
    // restart-stopped child with pending activation gets one activity scan
    // first; otherwise a late follow-up would be hidden before it can revive.
    if (!sawActivity && now - child.lastActivityMs > CHILD_IDLE_EXPIRE_MS) {
      child.stopCause = 'idle';
      child.status = 'stopped';
      continue;
    }
    if (!scanRestartActivation) sawActivity = scanChildTranscript(state, child, now);
    if (sawActivity && child.stopRequested) {
      // Real post-request activity disproves a provisional stop even when the
      // tool result was lost. The child becomes visible again immediately.
      child.stopRequested = false;
    }
    if (sawActivity && hasPendingActivation(child)) {
      delete child.activationCallIds;
      delete child.stopCause;
      child.status = 'running';
      child.nextEmitAtMs = now;
    }
    if (child.stopRequested) continue;
    if (child.status !== 'running') continue;
    runningChildren.push(child);

    if (
      child.toolSteps > child.lastReportedStep &&
      child.lastAction &&
      now >= child.nextEmitAtMs
    ) {
      dueUpdates.push(child);
    }
  }

  if (dueUpdates.length > 0) {
    for (const [turnKey, group] of groupChildrenByTurn(dueUpdates)) {
      const groupRunning = runningChildren.filter(c => childTurnKey(c.turnInput) === turnKey);
      let text: string;
      if (group.children.length === 1 && groupRunning.length <= 1) {
        const c = group.children[0]!;
        text = `🔹 [${c.label}] ${c.lastAction}（第 ${c.toolSteps} 步）`;
      } else {
        const header = `🔄 后台并行进展（${groupRunning.length} 路运行中）`;
        const lines = group.children.map(c => `· [${c.label}] ${c.lastAction}（第 ${c.toolSteps} 步）`);
        text = `${header}\n${lines.join('\n')}`;
      }
      if (recordChildBudget(tracking, text, CHILD_SUMMARY_MAX_CHARS, group.turnInput)) {
        // Suppressed steps stay due for this turn's later window instead of
        // being acknowledged before their summary was actually accepted.
        for (const c of group.children) {
          c.lastReportedStep = c.toolSteps;
          c.nextEmitAtMs = now + state.childSummaryIntervalMs;
        }
        markSummaryOrHeartbeat(tracking, group.turnInput, now);
        state.onEntries(
          [{ kind: 'text', text }],
          group.turnInput ? { ...group.turnInput } : undefined,
        );
      }
    }
  }

  // Heartbeat when running children are silently thinking without new tool
  // calls for an extended stretch so the CoT bubble does not look frozen.
  // Each originating turn owns an independent cadence and character budget.
  if (runningChildren.length > 0) {
    for (const group of groupChildrenByTurn(runningChildren).values()) {
      if (now - lastSummaryOrHeartbeatMs(tracking, group.turnInput) < state.childHeartbeatIntervalMs) continue;
      const children = group.children;
      const oldestStart = Math.min(...children.map(c => c.addedAtMs));
      const elapsed = formatDurationCompact(now - oldestStart);
      const hasSwarm = children.some(c => c.kind === 'swarm');
      const hasSubagent = children.some(c => c.kind === 'subagent');
      const subject = hasSwarm && hasSubagent
        ? `${children.length} 路后台代理`
        : hasSwarm
          ? `${children.length} 路 Swarm worker`
          : `${children.length} 个子代理`;
      const names = children.slice(0, 3).map(c => c.label).join('、')
        + (children.length > 3 ? ` 等` : '');
      const text = `⏳ ${subject}执行中（${names}，已耗时 ${elapsed}）`;
      if (recordChildBudget(tracking, text, CHILD_SUMMARY_MAX_CHARS, group.turnInput)) {
        markSummaryOrHeartbeat(tracking, group.turnInput, now);
        state.onEntries(
          [{ kind: 'text', text }],
          group.turnInput ? { ...group.turnInput } : undefined,
        );
      }
    }
  }
}

interface ReaderState {
  cliSessionId: string;
  /** Caller-pinned transcript (opts.transcriptPath): read as-is, never moved. */
  pinned: boolean;
  brainDir: string;
  /** Log currently read; undefined until one exists on disk. */
  transcriptPath?: string;
  /** Byte offset in `transcriptPath`. */
  offset: number;
  /** Last failed compact→full mapping (offset + full size), not retried until
   *  one of them moves. */
  upgradeAttemptKey?: string;
  timer: NodeJS.Timeout;
  watcher: FSWatcher | null;
  pendingTools: PendingAntigravityTools;
  childTracking: ChildTrackingState;
  childInitialDelayMs: number;
  childSummaryIntervalMs: number;
  childHeartbeatIntervalMs: number;
  boardNotifyIntervalMs: number;
  /** Boundary of the native user turn the currently scanned records belong
   *  to. Undefined only for lines predating the first USER_INPUT the reader
   *  has observed. */
  turnInput?: AntigravityCotTurnInput;
  onEntries: AntigravityCotEntriesHandler;
  onRuntime?: (runtime: { model: string }, info?: { seeded?: boolean }) => void;
  runtimeSignature?: string;
  /** Latest gen_metadata row observed by this reader. A DB/WAL write without a
   * newer row is not evidence that the historical model became live. */
  runtimeLatestRowIdx?: number;
  /** Baseline readers wait for a newer metadata row before clearing seeded. */
  runtimeAwaitingLiveEvidence: boolean;
}

const readers = new Map<string, ReaderState>();

function watchTranscript(state: ReaderState): void {
  if (state.watcher) {
    try { state.watcher.close(); } catch { /* ignore */ }
    state.watcher = null;
  }
  if (!state.transcriptPath) return;
  try {
    const watcher = watch(state.transcriptPath, () => {
      const current = readers.get(state.cliSessionId);
      if (current) readNewTranscriptLines(current);
    });
    watcher.on('error', () => {
      try { watcher.close(); } catch { /* ignore */ }
      if (state.watcher === watcher) state.watcher = null;
    });
    state.watcher = watcher;
  } catch {
    state.watcher = null;
  }
}

/** Bind the log to read (full first; a log created after the reader started is
 *  read from byte 0), or move a compact read over to the full log at the
 *  equivalent offset. Returns false while no log exists yet. */
function bindTranscript(state: ReaderState): boolean {
  if (state.pinned) return !!state.transcriptPath && existsSync(state.transcriptPath);
  if (!state.transcriptPath) {
    const path = resolveAntigravityTranscriptPath(state.cliSessionId, { brainDir: state.brainDir });
    if (!path) return false;
    state.transcriptPath = path;
    watchTranscript(state);
    return true;
  }
  const fullPath = antigravityFullSiblingPath(state.transcriptPath);
  if (fullPath && existsSync(fullPath)) {
    let fullSize = -1;
    try { fullSize = statSync(fullPath).size; } catch { /* retried below */ }
    const attemptKey = `${state.offset}:${fullSize}`;
    if (fullSize >= 0 && attemptKey !== state.upgradeAttemptKey) {
      state.upgradeAttemptKey = attemptKey;
      const mapped = mapAntigravityCompactOffsetToFull(state.transcriptPath, state.offset, fullPath);
      if (mapped !== undefined) {
        state.transcriptPath = fullPath;
        state.offset = mapped;
        state.upgradeAttemptKey = undefined;
        watchTranscript(state);
      }
    }
  }
  return existsSync(state.transcriptPath);
}

function readNewTranscriptLines(state: ReaderState): void {
  // Identity is useful even when thinking is disabled or no log bytes arrived.
  // Reuse this reader's lifetime and exact native session, not a global setting.
  if (state.onRuntime) {
    try {
      const opts = { conversationsDir: join(dirname(state.brainDir), 'conversations') };
      const signature = antigravityRuntimeSignature(state.cliSessionId, opts);
      if (!signature || signature !== state.runtimeSignature) {
        const runtime = readLatestAntigravityRuntimeObservation(state.cliSessionId, opts);
        if (runtime.model) {
          const hasNewEvidence = runtime.latestRowIdx !== undefined
            && state.runtimeLatestRowIdx !== undefined
            && runtime.latestRowIdx > state.runtimeLatestRowIdx;
          const seeded = state.runtimeAwaitingLiveEvidence && !hasNewEvidence;
          // Keep the pre-seed callback shape for live observations; only the
          // historical baseline carries the optional marker.
          if (seeded) state.onRuntime({ model: runtime.model }, { seeded: true });
          else state.onRuntime({ model: runtime.model });
          if (!seeded) state.runtimeAwaitingLiveEvidence = false;
          if (runtime.latestRowIdx !== undefined) state.runtimeLatestRowIdx = runtime.latestRowIdx;
          // Failed/unknown reads and failed delivery stay retryable without a
          // file change. Unchanged successful snapshots need no SQLite open.
          state.runtimeSignature = signature;
        }
      }
    } catch { /* cosmetic model reporting must not stop tool progress */ }
  }
  if (!bindTranscript(state) || !state.transcriptPath) return;
  try {
    const st = statSync(state.transcriptPath);
    if (st.size > state.offset) {
      const scanned = scanJsonlFromOffset(state.transcriptPath, state.offset, {
        onLine: (line) => {
          const trimmed = line.trim();
          if (!trimmed) return;
          try {
            const record = JSON.parse(trimmed);
            // Track the same explicit-submit boundary the reply drainer uses:
            // only agy's own USER_EXPLICIT submits start a native turn. Every
            // following entry batch is tagged with this turn's submitted input
            // so the worker can keep local-terminal turns off Lark cards.
            if (record?.type === 'USER_INPUT'
              && (record.source === undefined || record.source === 'USER_EXPLICIT')) {
              const text = unwrapAntigravityUserInput(
                typeof record.content === 'string' ? record.content : '',
              );
              state.turnInput = { text, timestampMs: recordTimestampMs(record) };
            }
            const entries = extractAntigravityCotEntriesFromRecord(record, state.pendingTools);
            const milestones = observeMainRecordForChildren(state, record, true);
            if (entries.length > 0) {
              state.onEntries(
                entries,
                state.turnInput ? { ...state.turnInput } : undefined,
              );
            }
            for (const milestone of milestones) {
              if (milestone.entries.length > 0) {
                state.onEntries(
                  milestone.entries,
                  milestone.turnInput ? { ...milestone.turnInput } : undefined,
                );
              }
            }
          } catch {
            // Half-written or malformed JSON line; skip
          }
        },
      });

      if (scanned) {
        state.offset = scanned.newOffset;
      }
    }
  } catch {
    // Ignore read / stat race
  }

  try {
    pollTrackedChildren(state);
  } catch {
    // Child progress summaries are purely cosmetic; never disrupt main CoT
  }
}

export interface StartAntigravityCotOptions {
  /** Read exactly this file (tests); otherwise the conversation's logs under
   *  `brainDir` are resolved full-first. */
  transcriptPath?: string;
  brainDir?: string;
  mode?: 'baseline-existing' | 'fresh';
  pollIntervalMs?: number;
  /** Override child summary throttling intervals (mainly for tests). */
  childInitialDelayMs?: number;
  childSummaryIntervalMs?: number;
  childHeartbeatIntervalMs?: number;
  boardNotifyIntervalMs?: number;
  /** Observed native model, independent of the thinking-display switch. */
  onRuntime?: (runtime: { model: string }, info?: { seeded?: boolean }) => void;
}

/** Pending tools reset at USER_INPUT. Locate that boundary backwards, then
 * replay only the latest turn's correlation state, not the whole conversation.
 * Use one regular-file fd for both passes and retain an incomplete EOF line. */
function restorePendingTools(
  path: string,
  endOffset: number,
  pendingTools: PendingAntigravityTools,
  onRestoredRecord?: (record: any) => void,
): number {
  let fd: number | undefined;
  try {
    fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
    const st = fstatSync(fd);
    if (!st.isFile()) return endOffset;
    const end = Math.min(endOffset, st.size);
    let completeEnd = end;
    let turnStart = 0;
    scanJsonlBackwardFd(fd, {
      endOffset: end,
      onLine: (line, start) => {
        if (start + line.length === end) { completeEnd = start; return; }
        if (!line.includes('"USER_INPUT"') && !line.includes('"USER_EXPLICIT"')) return;
        try {
          const record = JSON.parse(line.toString('utf8'));
          if (
            record.type === 'USER_INPUT'
            && (record.source === undefined || record.source === 'USER_EXPLICIT')
          ) {
            turnStart = start;
            return true;
          }
        } catch { /* malformed old record is not an input boundary */ }
      },
    });
    // Child tracking can span multiple explicit turns (a background child from
    // turn A may still be running when turn B starts). Replay pre-boundary
    // records for child lifecycle state only; tool correlation still uses the
    // latest turn below to avoid allocating stale call ids.
    if (turnStart > 0) {
      scanJsonlFromFd(fd, 0, {
        endOffset: turnStart,
        onLine: line => {
          try {
            onRestoredRecord?.(JSON.parse(line));
          } catch { /* malformed historical record */ }
        },
      });
    }
    const primed = scanJsonlFromFd(fd, turnStart, {
      endOffset: completeEnd,
      onLine: line => {
        try {
          const record = JSON.parse(line);
          extractAntigravityCotEntriesFromRecord(record, pendingTools);
          onRestoredRecord?.(record);
        } catch { /* malformed record */ }
      },
    });
    return primed?.newOffset ?? completeEnd;
  } catch { return endOffset; }
  finally { if (fd !== undefined) closeSync(fd); }
}

/**
 * Start monitoring Antigravity transcript for CoT events.
 *
 * If `mode === 'baseline-existing'` (default), existing content in the transcript
 * is skipped so historical turns are not replayed to Lark.
 */
export function startAntigravityCot(
  cliSessionId: string,
  onEntries: AntigravityCotEntriesHandler,
  opts?: StartAntigravityCotOptions,
): boolean {
  if (!cliSessionId || !/^[a-zA-Z0-9._-]+$/.test(cliSessionId)) return false;
  if (readers.has(cliSessionId)) return true;

  const brainDir = opts?.brainDir ?? join(homedir(), '.gemini', 'antigravity-cli', 'brain');
  const transcriptPath = opts?.transcriptPath
    ?? resolveAntigravityTranscriptPath(cliSessionId, { brainDir })
    ?? undefined;

  let initialOffset = 0;
  if (opts?.mode !== 'fresh' && transcriptPath && existsSync(transcriptPath)) {
    try {
      initialOffset = statSync(transcriptPath).size;
    } catch {
      initialOffset = 0;
    }
  }

  const pendingTools: PendingAntigravityTools = [];
  const pollInterval = opts?.pollIntervalMs ?? POLL_INTERVAL_MS;
  const timer = setInterval(() => {
    const current = readers.get(cliSessionId);
    if (current) readNewTranscriptLines(current);
  }, pollInterval);
  timer.unref?.();

  const state: ReaderState = {
    cliSessionId,
    pinned: opts?.transcriptPath !== undefined,
    brainDir,
    ...(transcriptPath ? { transcriptPath } : {}),
    offset: initialOffset,
    timer,
    watcher: null,
    pendingTools,
    childTracking: createChildTrackingState(),
    childInitialDelayMs: opts?.childInitialDelayMs ?? DEFAULT_CHILD_INITIAL_DELAY_MS,
    childSummaryIntervalMs: opts?.childSummaryIntervalMs ?? DEFAULT_CHILD_SUMMARY_INTERVAL_MS,
    childHeartbeatIntervalMs: opts?.childHeartbeatIntervalMs ?? DEFAULT_CHILD_HEARTBEAT_INTERVAL_MS,
    boardNotifyIntervalMs: opts?.boardNotifyIntervalMs ?? DEFAULT_BOARD_NOTIFY_INTERVAL_MS,
    onEntries,
    onRuntime: opts?.onRuntime,
    runtimeAwaitingLiveEvidence: opts?.mode !== 'fresh',
  };

  // Restore correlation for tools and active subagents/swarm workers started
  // before this reader attached, without replaying old display entries.
  if (initialOffset > 0 && transcriptPath) {
    state.offset = restorePendingTools(transcriptPath, initialOffset, pendingTools, record => {
      observeMainRecordForChildren(state, record, false);
    });
  }

  readers.set(cliSessionId, state);
  if (transcriptPath && existsSync(transcriptPath)) watchTranscript(state);

  // Seed runtime immediately on resume too; the EOF cursor still skips history.
  if (opts?.mode === 'fresh' || opts?.onRuntime) {
    readNewTranscriptLines(state);
  }

  return true;
}

export function stopAntigravityCot(cliSessionId: string): void {
  const state = readers.get(cliSessionId);
  if (!state) return;
  readers.delete(cliSessionId);
  try { clearInterval(state.timer); } catch { /* ignore */ }
  if (state.watcher) {
    try { state.watcher.close(); } catch { /* ignore */ }
  }
}

export function stopAllAntigravityCot(): void {
  for (const cid of Array.from(readers.keys())) {
    stopAntigravityCot(cid);
  }
}
