export interface GroupBot {
  larkAppId: string;
  botName?: string;
  botAvatarUrl?: string;
}

export interface GroupMemberBot extends GroupBot {
  inChat: boolean;
  hasRole?: boolean;
  error?: unknown;
  pinStreamingCardMasterEnabled?: boolean;
  pinStreamingCardChatEnabled?: boolean;
  pinStreamingCardEffectiveEnabled?: boolean;
  /** Bot-level run-process card switch (`!disableStreamingCard`). */
  streamingCardMasterEnabled?: boolean;
  /** Chat override: false == `/card off` (chat in `noCardChats`); true inherits the bot. */
  streamingCardChatEnabled?: boolean;
  streamingCardEffectiveEnabled?: boolean;
  agentCliId?: string;
  agentModel?: string;
  agentReasoningEffort?: string;
  agentServiceTier?: string;
  serialInput?: import('../../core/group-serial-input.js').GroupSerialInput;
  idleClose?: import('../../core/group-idle-close.js').GroupIdleCloseSettings;
  replyMode?: import('./group-reply-mode.js').GroupReplyModeState;
  groupChatPolicy?: import('../../services/group-chat-policy-store.js').ChatGroupChatPolicyState;
  defaultModels?: import('../../core/group-default-models.js').GroupDefaultModels;
  oncallChat?: { workingDir?: string } | null;
}

export interface GroupChat {
  chatId: string;
  name?: string;
  ownerId?: string | null;
  avatar?: string;
  chatMode?: string;
  sessionGroup?: boolean;
  /** 会话群摘要（daemon `sessionGroupBoardMeta`）：排序、状态与当前会话入口。 */
  sessionGroupMeta?: {
    createdAt: number;
    lastActiveAt: number;
    sessionId?: string;
    sessionStatus?: 'active' | 'closed';
  };
  collaborationMode?: 'standard' | 'project';
  projectCoordinatorAppId?: string;
  projectWorkerAppIds?: string[];
  projectAutoEnrollWorkers?: boolean;
  /** Group-level import notification switch (`importedSessionPolicy === 'notify'`), default off. */
  projectImportNotify?: boolean;
  projectProgressCard?: ProjectProgressCardConfig;
  projectRuntime?: ProjectGroupRuntimeSummary;
  memberBots: GroupMemberBot[];
}

export type ProjectProgressCardTemplateId = 'status-dashboard' | 'compact-list';
export type ProjectProgressCardSectionId = 'goal' | 'blockers' | 'workstreams' | 'milestones';
export type ProjectProgressCardCompletedDisplay = 'all' | 'collapsed' | 'recent';

export interface ProjectProgressCardConfig {
  schemaVersion: 1;
  templateId: ProjectProgressCardTemplateId;
  sections: ProjectProgressCardSectionId[];
  milestonesExpanded: boolean;
  completedDisplay?: ProjectProgressCardCompletedDisplay;
}

export function defaultProjectProgressCardConfig(): ProjectProgressCardConfig {
  return {
    schemaVersion: 1,
    templateId: 'status-dashboard',
    sections: ['goal', 'blockers', 'workstreams', 'milestones'],
    milestonesExpanded: false,
  };
}

export interface ProjectGroupRuntimeSummary {
  status: 'active' | 'paused' | 'completed';
  phase: string;
  focus: string;
  progress: number;
  remaining: string;
  workstreamCount: number;
  completedWorkstreamCount: number;
  blockerCount: number;
  cardPinned: boolean;
  updatedAt: string;
}

export interface GroupCollaborationModeResponse {
  ok: boolean;
  config: {
    chatId: string;
    mode: 'standard' | 'project';
    coordinatorAppId?: string;
    workerAppIds?: string[];
    autoEnrollWorkers?: boolean;
    importedSessionPolicy?: 'ignore' | 'notify';
    progressCard?: ProjectProgressCardConfig;
  };
  project: ProjectGroupRuntimeSummary | null;
  cardRefresh?: 'updated' | 'deferred' | 'not_needed';
  cardRefreshError?: string;
  error?: string;
}

export interface GroupsSnapshot {
  chats: GroupChat[];
  bots: GroupBot[];
  unavailableBotIds?: string[];
}

export interface GroupFilters {
  q: string;
  /** 只看有这个 bot 在群里的群；空串 = 不限。 */
  botId: string;
}

export interface FetchGroupsSnapshotOptions {
  cacheMs?: number;
  force?: boolean;
}

export const emptyGroupsSnapshot: GroupsSnapshot = { chats: [], bots: [] };

let cachedSnapshot: GroupsSnapshot = emptyGroupsSnapshot;
let cachedAt = 0;
let inFlight: Promise<GroupsSnapshot> | null = null;
let requestSeq = 0;
let latestSuccessfulRequestSeq = 0;
let cacheEpoch = 0;

function normalizeGroupsSnapshot(body: any): GroupsSnapshot {
  return {
    chats: Array.isArray(body?.chats) ? body.chats as GroupChat[] : [],
    bots: Array.isArray(body?.bots) ? body.bots as GroupBot[] : [],
    ...(Array.isArray(body?.unavailableBotIds) ? { unavailableBotIds: body.unavailableBotIds } : {}),
  };
}

export function primeGroupsSnapshotCache(snapshot: GroupsSnapshot): void {
  cachedSnapshot = snapshot;
  cachedAt = Date.now();
}

export function __testOnly_resetGroupsSnapshotCache(): void {
  cacheEpoch += 1;
  cachedSnapshot = emptyGroupsSnapshot;
  cachedAt = 0;
  inFlight = null;
  requestSeq = 0;
  latestSuccessfulRequestSeq = 0;
  cachedNames = emptyGroupsSnapshot;
  cachedNamesAt = 0;
  namesInFlight = null;
  namesRequestSeq = 0;
  latestSuccessfulNamesRequestSeq = 0;
}

// ─── 名称/头像专用轻量缓存（与上面的完整矩阵缓存**完全分离**）──────────────
//
// 为什么必须分开存：完整矩阵（12.59MB）里 chats[].memberBots 占 12341KB，而
// 名称/头像链路一个字节都不用它。但群组页 / 角色页 / 日程页 / 本页的反馈设置
// 区块（FeedbackSettingsSection）都**真的**要读 memberBots —— 如果把轻量结果
// 灌进共享的 `cachedSnapshot`，那些页面会拿到 `memberBots: []`，表现为「群里
// 一个 bot 都没有」的静默错数据（不是报错，更难发现）。
//
// 所以轻量视图有自己的 cachedNames/cachedNamesAt，两条缓存互不写入。
let cachedNames: GroupsSnapshot = emptyGroupsSnapshot;
let cachedNamesAt = 0;
let namesInFlight: Promise<GroupsSnapshot> | null = null;
let namesRequestSeq = 0;
let latestSuccessfulNamesRequestSeq = 0;

/**
 * 拉取「只含 bot 名称/头像 + 会话名称/头像」的轻量快照（`?view=names`）。
 *
 * **实时性**：缓存语义与完整矩阵逐字一致（同样默认 3s，仅用于消掉同一次挂载内
 * 的重复请求；服务端也是同一份 30s 快照 + 同一条 roster 失效通知）。也就是说
 * 名称/头像的新鲜度**与改动前完全相同**，变化的只有同一次请求传多少字节。
 * 这里刻意不加长任何 TTL：名称/头像正是最忌讳陈旧的数据。
 *
 * 需要 memberBots 的调用方必须继续用 {@link fetchGroupsSnapshot}。
 */
export async function fetchGroupsNamesSnapshot(
  options: FetchGroupsSnapshotOptions = {},
): Promise<GroupsSnapshot> {
  const cacheMs = options.cacheMs ?? 3000;
  const now = Date.now();
  // 完整矩阵是轻量视图的超集：若它刚拿过新鲜数据，直接复用，省掉一次请求。
  // （反向不成立——轻量结果永远不能喂给完整矩阵的消费方。）
  if (!options.force && cachedAt > 0 && now - cachedAt <= cacheMs) return cachedSnapshot;
  if (!options.force && cachedNamesAt > 0 && now - cachedNamesAt <= cacheMs) return cachedNames;
  if (!options.force && namesInFlight) return namesInFlight;

  const epoch = cacheEpoch;
  const seq = ++namesRequestSeq;
  const request = (async () => {
    const r = await fetch(options.force ? '/api/groups?view=names&refresh=1' : '/api/groups?view=names');
    const body = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const snapshot = normalizeGroupsSnapshot(body);
    if (epoch === cacheEpoch && seq > latestSuccessfulNamesRequestSeq) {
      cachedNames = snapshot;
      cachedNamesAt = Date.now();
      latestSuccessfulNamesRequestSeq = seq;
    }
    return snapshot;
  })();

  if (!options.force) {
    namesInFlight = request.finally(() => {
      if (epoch === cacheEpoch) namesInFlight = null;
    });
    return namesInFlight;
  }
  return request;
}

export async function fetchGroupsSnapshot(options: FetchGroupsSnapshotOptions = {}): Promise<GroupsSnapshot> {
  const cacheMs = options.cacheMs ?? 3000;
  const now = Date.now();
  if (!options.force && cachedAt > 0 && now - cachedAt <= cacheMs) return cachedSnapshot;
  if (!options.force && inFlight) return inFlight;

  const seq = ++requestSeq;
  const epoch = cacheEpoch;
  const request = (async () => {
    const r = await fetch(options.force ? '/api/groups?refresh=1' : '/api/groups');
    const body = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const snapshot = normalizeGroupsSnapshot(body);
    if (epoch === cacheEpoch && seq > latestSuccessfulRequestSeq) {
      primeGroupsSnapshotCache(snapshot);
      latestSuccessfulRequestSeq = seq;
    }
    return snapshot;
  })();

  if (!options.force) {
    inFlight = request.finally(() => {
      if (epoch === cacheEpoch) inFlight = null;
    });
    return inFlight;
  }

  return request;
}

export async function setGroupPinStreamingCard(
  chatId: string,
  appId: string,
  enabled: boolean,
): Promise<{ ok: boolean; status: number; body: any }> {
  const r = await fetch(
    `/api/groups/${encodeURIComponent(chatId)}/pin-streaming-card/${encodeURIComponent(appId)}`,
    {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ enabled }),
    },
  );
  const body = await r.json().catch(() => ({}));
  return { ok: r.ok && body?.ok !== false, status: r.status, body };
}

export async function saveGroupCollaborationMode(
  chatId: string,
  input:
    | { mode: 'standard'; importedSessionPolicy?: 'ignore' | 'notify' }
    | {
        mode: 'project';
        coordinatorAppId: string;
        workerAppIds: string[];
        autoEnrollWorkers: boolean;
        importedSessionPolicy?: 'ignore' | 'notify';
        progressCard: ProjectProgressCardConfig;
      },
): Promise<GroupCollaborationModeResponse> {
  const response = await fetch(`/api/groups/${encodeURIComponent(chatId)}/collaboration-mode`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(input),
  });
  const body = await response.json().catch(() => ({})) as GroupCollaborationModeResponse;
  if (!response.ok || body.ok === false) throw new Error(body.error ?? `HTTP ${response.status}`);
  return body;
}
