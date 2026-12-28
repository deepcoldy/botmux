import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { config } from '../config.js';
import { readSecureHostFileSync, writeSecureHostFileSync } from '../platform/secure-host-file.js';
import * as larkClient from '../im/lark/client.js';
import * as cardHandler from '../im/lark/card-handler.js';
import type { CardActionData } from '../im/lark/card-handler.js';
import { getIdentity } from '../im/lark/identity-cache.js';
import {
  buildProjectImportCard,
  deriveImportWorkstreamTitle,
  PROJECT_IMPORT_CONFIRM_ACTION,
  type ProjectImportUnattachedReason,
} from '../im/lark/project-import-card.js';
import { readGroupCollaborationMode } from './group-collaboration-mode-store.js';
import { readProjectGroup } from './project-group-store.js';
import { isPlatformTeamBot } from './platform-team-store.js';
import { isTeamBot } from './team-bots-store.js';
import { projectWorkstreamErrorHint } from './project-workstream-authority.js';
import {
  readProjectAttachmentRecord,
  type ProjectAttachmentSource,
  type ProjectAttachmentSourceKind,
} from './project-workstream-attachments.js';
import {
  canHumanOperateBot,
  claimOwnerlessProjectSource,
  consumeOwnerlessProjectSourceClaim,
  getProjectAttachmentSource,
  markHostCardCallbackActor,
  projectSessionOwnerKey,
  projectWorkstreamAttachments,
  resolveSourceBotDisplayName,
  rollbackOwnerlessProjectSourceClaim,
} from './project-workstream-runtime.js';
import * as sessionStore from './session-store.js';
import { logger } from '../utils/logger.js';

export interface ProjectImportCardRecord {
  schemaVersion: 1;
  chatId: string;
  rootMessageId: string;
  coordinatorAppId: string;
  messageId: string;
  sourceSessionId: string;
  sourceLarkAppId: string;
  sourceKind: ProjectAttachmentSourceKind;
  routeRevision: number;
  status: 'pending' | 'registered';
  reason?: ProjectImportUnattachedReason;
  proposedTitle?: string;
  proposedPurpose?: string;
  workstreamTitle?: string;
  confirmedByOpenId?: string;
  registrationMode?: 'human_card' | 'human_turn' | 'coordinator_notice';
  updatedAt: string;
}

export interface ProjectImportCardTransport {
  replyCard(appId: string, rootMessageId: string, cardJson: string): Promise<string>;
  updateCard(appId: string, messageId: string, cardJson: string): Promise<void>;
  isCardGone(error: unknown): boolean;
  resolveOperator(data: CardActionData, appId: string): Promise<{ openId?: string; unionId?: string }>;
  findCoordinatorSession(sessionId: string): {
    sessionId: string;
    larkAppId?: string;
    chatId: string;
    scope?: 'chat' | 'thread';
    status: string;
    ownerOpenId?: string;
    ownerUnionId?: string;
    vcMeetingReceiver?: unknown;
  } | undefined;
  onCardAttached?(chatId: string, coordinatorSessionId: string): Promise<void>;
}

const CHAT_ID_RE = /^oc_[A-Za-z0-9_-]{1,128}$/u;
const ROOT_ID_RE = /^om_[A-Za-z0-9_-]{1,128}$/u;
const APP_ID_RE = /^cli_[A-Za-z0-9_-]{1,128}$/u;
const OPEN_ID_RE = /^ou_[A-Za-z0-9_-]{1,128}$/u;
const UNION_ID_RE = /^on_[A-Za-z0-9_-]{1,128}$/u;
const SESSION_ID_RE = /^[\x21-\x7E]{1,256}$/u;
const MESSAGE_ID_RE = /^[\x21-\x7E]{1,128}$/u;

const VALID_SOURCE_KINDS = new Set<ProjectAttachmentSourceKind>([
  'relay',
  'bind',
  'adopt',
  'resume_import',
  'fork',
  'manual',
]);
const VALID_REGISTRATION_MODES = new Set<'human_card' | 'human_turn' | 'coordinator_notice'>([
  'human_card',
  'human_turn',
  'coordinator_notice',
]);
const VALID_UNATTACHED_REASONS = new Set<ProjectImportUnattachedReason>([
  'project_uninitialized',
  'pending_confirmation',
  'source_owner_unknown',
  'source_owner_authorization_required',
  'coordinator_owner_required',
  'source_unavailable',
]);

const CARD_RECORD_MAX_BYTES = 16 * 1024;
const MAX_CHAT_CARD_SCAN_FILES = 500;
const MAX_CHAT_CARD_REFRESHES = 100;

type CoordinatorSessionInfo = NonNullable<ReturnType<ProjectImportCardTransport['findCoordinatorSession']>>;

function isPositiveSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1;
}

function pickPositiveSafeInt(...candidates: unknown[]): number {
  for (const candidate of candidates) {
    if (isPositiveSafeInt(candidate)) return candidate;
  }
  return 1;
}

function sanitizeLogValue(value: string): string {
  return value
    .replace(/\\/gu, '\\\\')
    .replace(/\r/gu, '\\r')
    .replace(/\n/gu, '\\n')
    .replace(/\t/gu, '\\t')
    .replace(/[\x00-\x1F\x7F\u2028\u2029]/gu, ch => `\\x${ch.charCodeAt(0).toString(16).padStart(2, '0')}`);
}

function isValidCoordinatorSession(
  session: CoordinatorSessionInfo | undefined,
  expectedAppId: string,
  expectedChatId: string,
): session is CoordinatorSessionInfo {
  return !!session
    && session.status === 'active'
    && session.scope === 'chat'
    && session.chatId === expectedChatId
    // Legacy owned rows may predate the persisted app field. The host lookup is
    // already app-scoped; an explicitly different app remains a hard mismatch.
    && (session.larkAppId === undefined || session.larkAppId === expectedAppId)
    && !session.vcMeetingReceiver;
}

function isSameCardEpisode(
  record: ProjectImportCardRecord | undefined,
  episode: {
    coordinatorAppId: string;
    sourceLarkAppId: string;
    sourceSessionId: string;
    routeRevision: number;
  },
): record is ProjectImportCardRecord {
  return !!record
    && record.coordinatorAppId === episode.coordinatorAppId
    && record.sourceLarkAppId === episode.sourceLarkAppId
    && record.sourceSessionId === episode.sourceSessionId
    && record.routeRevision === episode.routeRevision;
}

function isSafeCardDirectory(dirPath: string): boolean {
  try {
    const stats = lstatSync(dirPath);
    if (stats.isSymbolicLink() || !stats.isDirectory()) return false;
    if (process.platform !== 'win32') {
      if (process.getuid && stats.uid !== process.getuid()) return false;
      if ((stats.mode & 0o022) !== 0) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function projectImportCardRecordDigest(chatId: string, rootMessageId: string): string {
  return createHash('sha256').update(`${chatId}\u0000${rootMessageId}`).digest('hex');
}

function parseProjectImportCardRecord(raw: string): ProjectImportCardRecord | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
  const candidate = parsed as Partial<ProjectImportCardRecord>;
  if (candidate.schemaVersion !== 1
    || typeof candidate.chatId !== 'string' || !CHAT_ID_RE.test(candidate.chatId)
    || typeof candidate.rootMessageId !== 'string' || !ROOT_ID_RE.test(candidate.rootMessageId)
    || typeof candidate.coordinatorAppId !== 'string' || !APP_ID_RE.test(candidate.coordinatorAppId)
    || typeof candidate.sourceLarkAppId !== 'string' || !APP_ID_RE.test(candidate.sourceLarkAppId)
    || typeof candidate.messageId !== 'string' || !MESSAGE_ID_RE.test(candidate.messageId)
    || typeof candidate.sourceSessionId !== 'string' || !SESSION_ID_RE.test(candidate.sourceSessionId)
    || typeof candidate.sourceKind !== 'string' || !VALID_SOURCE_KINDS.has(candidate.sourceKind)
    || !isPositiveSafeInt(candidate.routeRevision)
    || (candidate.status !== 'pending' && candidate.status !== 'registered')
    || (candidate.reason !== undefined && (typeof candidate.reason !== 'string' || !VALID_UNATTACHED_REASONS.has(candidate.reason)))
    || (candidate.proposedTitle !== undefined && typeof candidate.proposedTitle !== 'string')
    || (candidate.proposedPurpose !== undefined && typeof candidate.proposedPurpose !== 'string')
    || (candidate.workstreamTitle !== undefined && typeof candidate.workstreamTitle !== 'string')
    || (candidate.confirmedByOpenId !== undefined && (typeof candidate.confirmedByOpenId !== 'string' || !OPEN_ID_RE.test(candidate.confirmedByOpenId)))
    || (candidate.registrationMode !== undefined && (typeof candidate.registrationMode !== 'string' || !VALID_REGISTRATION_MODES.has(candidate.registrationMode)))
    || typeof candidate.updatedAt !== 'string' || !candidate.updatedAt || candidate.updatedAt.length > 64) {
    return undefined;
  }
  return candidate as ProjectImportCardRecord;
}

function cardOpLockKey(dataDir: string, chatId: string, rootMessageId: string): string {
  return `${resolve(dataDir)}\u0000${chatId}\u0000${rootMessageId}`;
}

let installedCoordinatorLookup: ((sessionId: string) => ProjectImportCardTransport['findCoordinatorSession'] extends (id: string) => infer R ? R : never) | undefined;
let installedOnCardAttached: ((chatId: string, coordinatorSessionId: string) => Promise<void>) | undefined;

export function configureProjectImportCardHostHooks(hooks: {
  findCoordinatorSession?: typeof installedCoordinatorLookup;
  onCardAttached?: typeof installedOnCardAttached;
}): void {
  if (hooks.findCoordinatorSession !== undefined) installedCoordinatorLookup = hooks.findCoordinatorSession;
  if (hooks.onCardAttached !== undefined) installedOnCardAttached = hooks.onCardAttached;
}

function defaultTransport(): ProjectImportCardTransport {
  return {
    replyCard: (appId, rootMessageId, cardJson) => larkClient.replyMessage(appId, rootMessageId, cardJson, 'interactive', true),
    updateCard: (appId, messageId, cardJson) => larkClient.updateMessage(appId, messageId, cardJson),
    isCardGone: error => error instanceof larkClient.MessageWithdrawnError
      || error instanceof larkClient.MessageUpdateExpiredError
      || (error instanceof Error && (error.name === 'MessageWithdrawnError' || error.name === 'MessageUpdateExpiredError')),
    resolveOperator: (data, appId) => cardHandler.resolveCardOperatorUnionId(data, appId),
    findCoordinatorSession: sessionId => installedCoordinatorLookup?.(sessionId) ?? sessionStore.getOwnedSession(sessionId),
    onCardAttached: installedOnCardAttached,
  };
}

export function projectImportCardRecordPath(dataDir: string, chatId: string, rootMessageId: string): string {
  if (!CHAT_ID_RE.test(chatId) || !ROOT_ID_RE.test(rootMessageId)) {
    throw new Error('invalid_workstream_root');
  }
  const digest = projectImportCardRecordDigest(chatId, rootMessageId);
  return join(dataDir, '.dashboard-secret.project-imports', 'cards', `${digest}.json`);
}

export function readProjectImportCardRecord(
  dataDir: string,
  chatId: string,
  rootMessageId: string,
): ProjectImportCardRecord | undefined {
  try {
    const raw = readSecureHostFileSync(projectImportCardRecordPath(dataDir, chatId, rootMessageId), CARD_RECORD_MAX_BYTES);
    if (!raw) return undefined;
    const parsed = parseProjectImportCardRecord(raw);
    if (!parsed || parsed.chatId !== chatId || parsed.rootMessageId !== rootMessageId) {
      return undefined;
    }
    return parsed;
  } catch {
    return undefined;
  }
}

function writeProjectImportCardRecord(dataDir: string, record: ProjectImportCardRecord): void {
  writeSecureHostFileSync(
    projectImportCardRecordPath(dataDir, record.chatId, record.rootMessageId),
    JSON.stringify(record),
  );
}

const cardChains = new Map<string, Promise<unknown>>();
function serializedCardOp<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = cardChains.get(key) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  const tail = run.then(() => undefined, () => undefined);
  cardChains.set(key, tail);
  void tail.then(() => { if (cardChains.get(key) === tail) cardChains.delete(key); });
  return run;
}

function evaluateCardStatus(input: {
  coordinatorAppId: string;
  chatId: string;
  rootMessageId: string;
  sourceSessionId: string;
  sourceLarkAppId: string;
  projectInitialized: boolean;
  workstreamTitleFromProject?: string;
  coordinatorOwnerKey?: string;
  source?: ProjectAttachmentSource;
  dataDir: string;
}): {
  status: 'registered';
  workstreamTitle: string;
} | {
  status: 'pending';
  reason: ProjectImportUnattachedReason;
  canConfirm: boolean;
} {
  const attachment = readProjectAttachmentRecord(input.dataDir, input.chatId, input.rootMessageId);
  const routeRev = input.source?.routeRevision;
  if (input.projectInitialized
    && attachment?.phase === 'active'
    && attachment.state === 'active'
    && attachment.coordinatorLarkAppId === input.coordinatorAppId
    && attachment.source.sessionId === input.sourceSessionId
    && attachment.source.larkAppId === input.sourceLarkAppId
    && (routeRev === undefined || attachment.source.routeRevision === routeRev)) {
    return { status: 'registered', workstreamTitle: input.workstreamTitleFromProject || attachment.title };
  }
  const source = input.source;
  if (!source
    || source.status !== 'active'
    || source.chatId !== input.chatId
    || source.rootMessageId !== input.rootMessageId
    || source.scope !== 'thread'
    || !source.ordinary) {
    return { status: 'pending', reason: 'source_unavailable', canConfirm: false };
  }
  if (!input.projectInitialized) {
    return { status: 'pending', reason: 'project_uninitialized', canConfirm: false };
  }
  if (!input.coordinatorOwnerKey) {
    return { status: 'pending', reason: 'coordinator_owner_required', canConfirm: false };
  }
  if (!source.ownerKey) {
    return { status: 'pending', reason: 'source_owner_unknown', canConfirm: true };
  }
  if (source.ownerKey !== input.coordinatorOwnerKey) {
    return { status: 'pending', reason: 'source_owner_authorization_required', canConfirm: false };
  }
  return { status: 'pending', reason: 'pending_confirmation', canConfirm: true };
}

export interface PublishProjectImportCardResult {
  cardPosted: boolean;
  /** True only when Feishu accepted an update or a new post; false for a no-op. */
  cardChanged: boolean;
  messageId: string;
  status: 'pending' | 'registered';
  reason?: ProjectImportUnattachedReason;
  canConfirm: boolean;
}

/**
 * Post or refresh the host-owned migration card in `rootMessageId`.
 * Idempotent per `(chatId, rootMessageId)` and `(sourceSessionId, routeRevision)`.
 */
export async function publishOrRefreshProjectImportCard(
  input: {
    dataDir?: string;
    coordinatorAppId: string;
    chatId: string;
    rootMessageId: string;
    sourceSessionId: string;
    sourceLarkAppId: string;
    sourceKindFallback?: ProjectAttachmentSourceKind;
    routeRevisionFallback?: number;
    proposedTitle?: string;
    proposedPurpose?: string;
    forceRefresh?: boolean;
  },
  transportOverride?: Partial<ProjectImportCardTransport>,
): Promise<PublishProjectImportCardResult> {
  const dataDir = input.dataDir ?? config.session.dataDir;
  if (!CHAT_ID_RE.test(input.chatId)
    || !ROOT_ID_RE.test(input.rootMessageId)
    || !APP_ID_RE.test(input.coordinatorAppId)
    || !APP_ID_RE.test(input.sourceLarkAppId)
    || !SESSION_ID_RE.test(input.sourceSessionId)) {
    throw new Error('invalid_project_import_card_input');
  }
  const transport = { ...defaultTransport(), ...transportOverride };
  return serializedCardOp(cardOpLockKey(dataDir, input.chatId, input.rootMessageId), async () => {
    const mode = readGroupCollaborationMode(dataDir, input.chatId);
    const project = readProjectGroup(dataDir, input.chatId);
    if (mode?.mode !== 'project' || mode.coordinatorAppId !== input.coordinatorAppId
      || (project && project.larkAppId !== input.coordinatorAppId)
      || !(mode.workerAppIds ?? []).includes(input.sourceLarkAppId)) {
      throw new Error('project_coordinator_required');
    }
    const projectInitialized = !!project && project.larkAppId === input.coordinatorAppId;
    const rawCoordSession = projectInitialized ? transport.findCoordinatorSession(project.coordinatorSessionId) : undefined;
    const coordSession = isValidCoordinatorSession(rawCoordSession, input.coordinatorAppId, input.chatId)
      ? rawCoordSession
      : undefined;
    const coordinatorOwnerKey = coordSession
      ? await projectSessionOwnerKey({
        larkAppId: input.coordinatorAppId,
        ownerOpenId: coordSession.ownerOpenId,
        ownerUnionId: coordSession.ownerUnionId,
      })
      : undefined;
    const source = await getProjectAttachmentSource(input.sourceLarkAppId, input.sourceSessionId);
    const existing = readProjectImportCardRecord(dataDir, input.chatId, input.rootMessageId);
    const workstreamTitleFromProject = project?.workstreams.find(item => item.dispatchRoot === input.rootMessageId)?.title;
    const evaluated = evaluateCardStatus({
      coordinatorAppId: input.coordinatorAppId,
      chatId: input.chatId,
      rootMessageId: input.rootMessageId,
      sourceSessionId: input.sourceSessionId,
      sourceLarkAppId: input.sourceLarkAppId,
      projectInitialized,
      workstreamTitleFromProject,
      coordinatorOwnerKey,
      source,
      dataDir,
    });

    const sameSourceIdentity = !!existing
      && existing.coordinatorAppId === input.coordinatorAppId
      && existing.sourceLarkAppId === input.sourceLarkAppId
      && existing.sourceSessionId === input.sourceSessionId;
    const routeRevision = pickPositiveSafeInt(
      source?.routeRevision,
      input.routeRevisionFallback,
      sameSourceIdentity ? existing.routeRevision : undefined,
    );
    const sameEpisode = isSameCardEpisode(existing, {
      coordinatorAppId: input.coordinatorAppId,
      sourceLarkAppId: input.sourceLarkAppId,
      sourceSessionId: input.sourceSessionId,
      routeRevision,
    });
    const sourceKind = (source?.source && VALID_SOURCE_KINDS.has(source.source) ? source.source : undefined)
      ?? (input.sourceKindFallback && VALID_SOURCE_KINDS.has(input.sourceKindFallback) ? input.sourceKindFallback : undefined)
      ?? (sameEpisode ? existing.sourceKind : undefined)
      ?? 'relay';
    const proposedTitle = input.proposedTitle?.trim() || (sameEpisode ? existing.proposedTitle : undefined);
    const proposedPurpose = input.proposedPurpose?.trim() || (sameEpisode ? existing.proposedPurpose : undefined);
    const confirmedByOpenId = sameEpisode && evaluated.status === 'registered' ? existing.confirmedByOpenId : undefined;
    const registrationMode = sameEpisode && evaluated.status === 'registered' ? existing.registrationMode : undefined;
    const botName = resolveSourceBotDisplayName(input.sourceLarkAppId, dataDir);

    if (sameEpisode && !input.forceRefresh
      && existing.status === evaluated.status
      && (evaluated.status === 'registered'
        ? existing.workstreamTitle === evaluated.workstreamTitle
        : existing.reason === evaluated.reason && existing.proposedTitle === proposedTitle)) {
      return {
        cardPosted: false,
        cardChanged: false,
        messageId: existing.messageId,
        status: evaluated.status,
        ...(evaluated.status === 'pending' ? { reason: evaluated.reason } : {}),
        canConfirm: evaluated.status === 'pending' ? evaluated.canConfirm : false,
      };
    }

    const card = evaluated.status === 'registered'
      ? buildProjectImportCard({
        state: 'registered',
        chatId: input.chatId,
        rootMessageId: input.rootMessageId,
        sourceSessionId: input.sourceSessionId,
        sourceLarkAppId: input.sourceLarkAppId,
        sourceBotName: botName,
        sourceKind,
        routeRevision,
        sessionTitle: source?.title,
        workstreamTitle: evaluated.workstreamTitle,
        confirmedByOpenId,
        registrationMode,
      })
      : buildProjectImportCard({
        state: 'pending',
        chatId: input.chatId,
        rootMessageId: input.rootMessageId,
        sourceSessionId: input.sourceSessionId,
        sourceLarkAppId: input.sourceLarkAppId,
        sourceBotName: botName,
        sourceKind,
        routeRevision,
        sessionTitle: source?.title,
        reason: evaluated.reason,
        canConfirm: evaluated.canConfirm,
        proposedTitle,
      });
    const cardJson = JSON.stringify(card);

    let messageId = sameEpisode ? existing.messageId : undefined;
    let cardPosted = false;
    if (messageId) {
      try {
        await transport.updateCard(input.coordinatorAppId, messageId, cardJson);
      } catch (error) {
        if (!transport.isCardGone(error)) throw error;
        messageId = undefined;
      }
    }
    if (!messageId) {
      messageId = await transport.replyCard(input.coordinatorAppId, input.rootMessageId, cardJson);
      cardPosted = true;
    }

    const updatedAt = new Date().toISOString();
    writeProjectImportCardRecord(dataDir, {
      schemaVersion: 1,
      chatId: input.chatId,
      rootMessageId: input.rootMessageId,
      coordinatorAppId: input.coordinatorAppId,
      messageId,
      sourceSessionId: input.sourceSessionId,
      sourceLarkAppId: input.sourceLarkAppId,
      sourceKind,
      routeRevision,
      status: evaluated.status,
      ...(evaluated.status === 'pending' ? { reason: evaluated.reason } : {}),
      ...(proposedTitle ? { proposedTitle } : {}),
      ...(proposedPurpose ? { proposedPurpose } : {}),
      ...(evaluated.status === 'registered' ? { workstreamTitle: evaluated.workstreamTitle } : {}),
      ...(confirmedByOpenId ? { confirmedByOpenId } : {}),
      ...(registrationMode ? { registrationMode } : {}),
      updatedAt,
    });
    logger.info(
      `[project-import-card] ${cardPosted ? 'posted' : 'refreshed'} chat=${sanitizeLogValue(input.chatId)} `
      + `root=${sanitizeLogValue(input.rootMessageId)} message=${sanitizeLogValue(messageId)} source_app=${sanitizeLogValue(input.sourceLarkAppId)} `
      + `source_session=${sanitizeLogValue(input.sourceSessionId)} routeRevision=${routeRevision} status=${evaluated.status}`
      + `${evaluated.status === 'pending' ? ` reason=${evaluated.reason}` : ''}`,
    );
    return {
      cardPosted,
      cardChanged: true,
      messageId,
      status: evaluated.status,
      ...(evaluated.status === 'pending' ? { reason: evaluated.reason } : {}),
      canConfirm: evaluated.status === 'pending' ? evaluated.canConfirm : false,
    };
  });
}

/**
 * Settle an existing pending topic card in place when `attach` completes via CLI
 * (either in a human turn or in the coordinator's notification turn).
 */
export async function settleProjectImportCardOnAttach(
  input: {
    dataDir?: string;
    coordinatorAppId: string;
    chatId: string;
    rootMessageId: string;
    sourceSessionId: string;
    sourceLarkAppId: string;
    routeRevision: number;
    workstreamTitle: string;
    confirmedByOpenId?: string;
    registrationMode: 'human_card' | 'human_turn' | 'coordinator_notice';
  },
  transportOverride?: Partial<ProjectImportCardTransport>,
): Promise<void> {
  const dataDir = input.dataDir ?? config.session.dataDir;
  if (!CHAT_ID_RE.test(input.chatId)
    || !ROOT_ID_RE.test(input.rootMessageId)
    || !APP_ID_RE.test(input.coordinatorAppId)
    || !APP_ID_RE.test(input.sourceLarkAppId)
    || !SESSION_ID_RE.test(input.sourceSessionId)
    || !isPositiveSafeInt(input.routeRevision)
    || !VALID_REGISTRATION_MODES.has(input.registrationMode)
    || (input.confirmedByOpenId !== undefined && !OPEN_ID_RE.test(input.confirmedByOpenId))
    || typeof input.workstreamTitle !== 'string' || !input.workstreamTitle.trim()) {
    return;
  }
  const transport = { ...defaultTransport(), ...transportOverride };
  return serializedCardOp(cardOpLockKey(dataDir, input.chatId, input.rootMessageId), async () => {
    const existing = readProjectImportCardRecord(dataDir, input.chatId, input.rootMessageId);
    if (existing && existing.coordinatorAppId !== input.coordinatorAppId) return;
    if (existing
      && existing.coordinatorAppId === input.coordinatorAppId
      && existing.sourceLarkAppId === input.sourceLarkAppId
      && existing.sourceSessionId === input.sourceSessionId
      && input.routeRevision < existing.routeRevision) {
      logger.warn(
        `[project-import-card] settle rejected stale routeRevision chat=${sanitizeLogValue(input.chatId)} `
        + `root=${sanitizeLogValue(input.rootMessageId)} incoming=${input.routeRevision} current=${existing.routeRevision}`,
      );
      return;
    }
    const sameEpisode = isSameCardEpisode(existing, {
      coordinatorAppId: input.coordinatorAppId,
      sourceLarkAppId: input.sourceLarkAppId,
      sourceSessionId: input.sourceSessionId,
      routeRevision: input.routeRevision,
    });
    if (sameEpisode && existing.status === 'registered' && existing.workstreamTitle === input.workstreamTitle) return;
    const source = await getProjectAttachmentSource(input.sourceLarkAppId, input.sourceSessionId).catch(() => undefined);
    const botName = resolveSourceBotDisplayName(input.sourceLarkAppId, dataDir);
    const sourceKind = (source?.source && VALID_SOURCE_KINDS.has(source.source) ? source.source : undefined)
      ?? (sameEpisode ? existing.sourceKind : undefined)
      ?? 'relay';
    const card = buildProjectImportCard({
      state: 'registered',
      chatId: input.chatId,
      rootMessageId: input.rootMessageId,
      sourceSessionId: input.sourceSessionId,
      sourceLarkAppId: input.sourceLarkAppId,
      sourceBotName: botName,
      sourceKind,
      routeRevision: input.routeRevision,
      sessionTitle: source?.title,
      workstreamTitle: input.workstreamTitle,
      confirmedByOpenId: input.confirmedByOpenId,
      registrationMode: input.registrationMode,
    });
    const cardJson = JSON.stringify(card);
    let messageId = sameEpisode ? existing.messageId : undefined;
    if (messageId) {
      try {
        await transport.updateCard(input.coordinatorAppId, messageId, cardJson);
      } catch (error) {
        if (!transport.isCardGone(error)) {
          logger.warn(
            `[project-import-card] settle update failed chat=${sanitizeLogValue(input.chatId)} root=${sanitizeLogValue(input.rootMessageId)} `
            + `message=${sanitizeLogValue(messageId)}: ${sanitizeLogValue(error instanceof Error ? error.message : String(error))}`,
          );
          return;
        }
        messageId = undefined;
      }
    }
    if (!messageId) {
      try {
        messageId = await transport.replyCard(input.coordinatorAppId, input.rootMessageId, cardJson);
      } catch (error) {
        logger.warn(
          `[project-import-card] settle reply failed chat=${sanitizeLogValue(input.chatId)} root=${sanitizeLogValue(input.rootMessageId)}: `
          + `${sanitizeLogValue(error instanceof Error ? error.message : String(error))}`,
        );
        return;
      }
    }
    writeProjectImportCardRecord(dataDir, {
      schemaVersion: 1,
      chatId: input.chatId,
      rootMessageId: input.rootMessageId,
      coordinatorAppId: input.coordinatorAppId,
      messageId,
      sourceSessionId: input.sourceSessionId,
      sourceLarkAppId: input.sourceLarkAppId,
      sourceKind,
      routeRevision: input.routeRevision,
      status: 'registered',
      reason: undefined,
      ...(sameEpisode && existing.proposedTitle ? { proposedTitle: existing.proposedTitle } : {}),
      ...(sameEpisode && existing.proposedPurpose ? { proposedPurpose: existing.proposedPurpose } : {}),
      workstreamTitle: input.workstreamTitle,
      ...(input.confirmedByOpenId ? { confirmedByOpenId: input.confirmedByOpenId } : {}),
      registrationMode: input.registrationMode,
      updatedAt: new Date().toISOString(),
    });
    logger.info(
      `[project-import-card] settled chat=${sanitizeLogValue(input.chatId)} root=${sanitizeLogValue(input.rootMessageId)} `
      + `message=${sanitizeLogValue(messageId)} mode=${input.registrationMode}`,
    );
  });
}

/**
 * Refresh the visible topic migration card when a workstream is renamed via
 * `botmux project workstream rename` so the topic card and pinned board stay in sync.
 */
export async function refreshProjectImportCardOnRename(
  input: {
    dataDir?: string;
    coordinatorAppId: string;
    chatId: string;
    rootMessageId: string;
    workstreamTitle: string;
  },
  transportOverride?: Partial<ProjectImportCardTransport>,
): Promise<void> {
  const dataDir = input.dataDir ?? config.session.dataDir;
  if (!CHAT_ID_RE.test(input.chatId)
    || !ROOT_ID_RE.test(input.rootMessageId)
    || !APP_ID_RE.test(input.coordinatorAppId)
    || typeof input.workstreamTitle !== 'string' || !input.workstreamTitle.trim()) {
    return;
  }
  const transport = { ...defaultTransport(), ...transportOverride };
  return serializedCardOp(cardOpLockKey(dataDir, input.chatId, input.rootMessageId), async () => {
    const existing = readProjectImportCardRecord(dataDir, input.chatId, input.rootMessageId);
    const attachment = readProjectAttachmentRecord(dataDir, input.chatId, input.rootMessageId);
    if (!attachment
      || attachment.phase !== 'active'
      || attachment.state !== 'active'
      || attachment.coordinatorLarkAppId !== input.coordinatorAppId) {
      return;
    }
    const sourceSessionId = attachment.source.sessionId;
    const sourceLarkAppId = attachment.source.larkAppId;
    const routeRevision = attachment.source.routeRevision;
    if (!SESSION_ID_RE.test(sourceSessionId)
      || !APP_ID_RE.test(sourceLarkAppId)
      || !isPositiveSafeInt(routeRevision)) {
      return;
    }
    if (existing && existing.coordinatorAppId !== input.coordinatorAppId) return;
    const sameEpisode = isSameCardEpisode(existing, {
      coordinatorAppId: input.coordinatorAppId,
      sourceLarkAppId,
      sourceSessionId,
      routeRevision,
    });
    if (sameEpisode && existing.status === 'registered' && existing.workstreamTitle === input.workstreamTitle) return;
    const source = await getProjectAttachmentSource(sourceLarkAppId, sourceSessionId).catch(() => undefined);
    const botName = resolveSourceBotDisplayName(sourceLarkAppId, dataDir);
    const sourceKind = (source?.source && VALID_SOURCE_KINDS.has(source.source) ? source.source : undefined)
      ?? (VALID_SOURCE_KINDS.has(attachment.source.source) ? attachment.source.source : undefined)
      ?? (sameEpisode ? existing.sourceKind : undefined)
      ?? 'relay';
    const confirmedByOpenId = sameEpisode && existing.status === 'registered' ? existing.confirmedByOpenId : undefined;
    const registrationMode = sameEpisode && existing.status === 'registered' ? existing.registrationMode : undefined;
    const card = buildProjectImportCard({
      state: 'registered',
      chatId: input.chatId,
      rootMessageId: input.rootMessageId,
      sourceSessionId,
      sourceLarkAppId,
      sourceBotName: botName,
      sourceKind,
      routeRevision,
      sessionTitle: source?.title,
      workstreamTitle: input.workstreamTitle,
      confirmedByOpenId,
      registrationMode,
    });
    const cardJson = JSON.stringify(card);
    let messageId = sameEpisode ? existing.messageId : undefined;
    if (messageId) {
      try {
        await transport.updateCard(input.coordinatorAppId, messageId, cardJson);
      } catch (error) {
        if (!transport.isCardGone(error)) {
          logger.warn(
            `[project-import-card] rename update failed chat=${sanitizeLogValue(input.chatId)} root=${sanitizeLogValue(input.rootMessageId)}: `
            + `${sanitizeLogValue(error instanceof Error ? error.message : String(error))}`,
          );
          return;
        }
        messageId = undefined;
      }
    }
    if (!messageId) {
      try {
        messageId = await transport.replyCard(input.coordinatorAppId, input.rootMessageId, cardJson);
      } catch {
        return;
      }
    }
    writeProjectImportCardRecord(dataDir, {
      schemaVersion: 1,
      chatId: input.chatId,
      rootMessageId: input.rootMessageId,
      coordinatorAppId: input.coordinatorAppId,
      messageId,
      sourceSessionId,
      sourceLarkAppId,
      sourceKind,
      routeRevision,
      status: 'registered',
      ...(sameEpisode && existing.proposedTitle ? { proposedTitle: existing.proposedTitle } : {}),
      ...(sameEpisode && existing.proposedPurpose ? { proposedPurpose: existing.proposedPurpose } : {}),
      workstreamTitle: input.workstreamTitle,
      ...(confirmedByOpenId ? { confirmedByOpenId } : {}),
      ...(registrationMode ? { registrationMode } : {}),
      updatedAt: new Date().toISOString(),
    });
  });
}

interface ProjectImportChatRefreshInput {
  dataDir?: string;
  coordinatorAppId: string;
  chatId: string;
}

interface ProjectImportChatRefreshBatch {
  refreshed: number;
  hasMore: boolean;
}

// Filenames are opaque digests, so chat filtering requires reading each record.
// A last-scanned cursor preserves the global scan bound without letting other
// chats (or a stable prefix of no-op cards) permanently starve the remainder.
const chatRefreshCursors = new Map<string, string>();
const MAX_CHAT_REFRESH_CURSORS = 1024;

function rememberChatRefreshCursor(key: string, cursor: string): void {
  chatRefreshCursors.delete(key);
  chatRefreshCursors.set(key, cursor);
  while (chatRefreshCursors.size > MAX_CHAT_REFRESH_CURSORS) {
    const oldest = chatRefreshCursors.keys().next().value;
    if (oldest === undefined) break;
    chatRefreshCursors.delete(oldest);
  }
}

function upperBoundSorted(values: readonly string[], cursor: string): number {
  let low = 0;
  let high = values.length;
  while (low < high) {
    const mid = low + Math.floor((high - low) / 2);
    if (values[mid] <= cursor) low = mid + 1;
    else high = mid;
  }
  return low;
}

async function refreshProjectImportCardsForChatBatch(
  input: Required<ProjectImportChatRefreshInput>,
  transportOverride?: Partial<ProjectImportCardTransport>,
): Promise<ProjectImportChatRefreshBatch> {
  const { dataDir, coordinatorAppId, chatId } = input;
  const importsDir = join(dataDir, '.dashboard-secret.project-imports');
  const dir = join(importsDir, 'cards');
  const cursorKey = `${resolve(dataDir)}\u0000${coordinatorAppId}\u0000${chatId}`;
  if (!isSafeCardDirectory(importsDir) || !isSafeCardDirectory(dir)) {
    chatRefreshCursors.delete(cursorKey);
    return { refreshed: 0, hasMore: false };
  }
  let names: string[];
  try {
    names = readdirSync(dir)
      .filter(name => /^[a-f0-9]{64}\.json$/u.test(name))
      .sort();
  } catch {
    chatRefreshCursors.delete(cursorKey);
    return { refreshed: 0, hasMore: false };
  }

  const previousCursor = chatRefreshCursors.get(cursorKey);
  const start = previousCursor === undefined ? 0 : upperBoundSorted(names, previousCursor);
  let index = start;
  let scanned = 0;
  let refreshed = 0;
  let lastScanned: string | undefined;
  while (index < names.length && scanned < MAX_CHAT_CARD_SCAN_FILES && refreshed < MAX_CHAT_CARD_REFRESHES) {
    const name = names[index++];
    lastScanned = name;
    scanned++;
    let parsed: ProjectImportCardRecord | undefined;
    try {
      const raw = readSecureHostFileSync(join(dir, name), CARD_RECORD_MAX_BYTES);
      parsed = raw ? parseProjectImportCardRecord(raw) : undefined;
    } catch {
      parsed = undefined;
    }
    if (!parsed) continue;
    const expectedName = `${projectImportCardRecordDigest(parsed.chatId, parsed.rootMessageId)}.json`;
    if (name !== expectedName) continue;
    if (parsed.chatId !== chatId || parsed.coordinatorAppId !== coordinatorAppId) continue;
    try {
      const result = await publishOrRefreshProjectImportCard({
        dataDir,
        coordinatorAppId,
        chatId,
        rootMessageId: parsed.rootMessageId,
        sourceSessionId: parsed.sourceSessionId,
        sourceLarkAppId: parsed.sourceLarkAppId,
        sourceKindFallback: parsed.sourceKind,
        routeRevisionFallback: parsed.routeRevision,
        proposedTitle: parsed.proposedTitle,
        proposedPurpose: parsed.proposedPurpose,
        forceRefresh: parsed.status === 'pending',
      }, transportOverride);
      if (result.cardChanged) refreshed++;
    } catch (error) {
      logger.warn(
        `[project-import-card] chat refresh failed chat=${sanitizeLogValue(chatId)} root=${sanitizeLogValue(parsed.rootMessageId)}: `
        + `${sanitizeLogValue(error instanceof Error ? error.message : String(error))}`,
      );
    }
  }

  const hasMore = index < names.length;
  if (hasMore && lastScanned) rememberChatRefreshCursor(cursorKey, lastScanned);
  else chatRefreshCursors.delete(cursorKey);
  return { refreshed, hasMore };
}

/**
 * Refresh topic import cards in `chatId` in bounded batches. A later call resumes
 * after the previous batch; `drain` lets project initialization finish all
 * remaining batches without turning one batch into an unbounded synchronous scan.
 */
export async function refreshProjectImportCardsForChat(
  input: ProjectImportChatRefreshInput,
  transportOverride?: Partial<ProjectImportCardTransport>,
  options: { drain?: boolean } = {},
): Promise<number> {
  if (!CHAT_ID_RE.test(input.chatId) || !APP_ID_RE.test(input.coordinatorAppId)) {
    return 0;
  }
  const resolvedInput: Required<ProjectImportChatRefreshInput> = {
    dataDir: input.dataDir ?? config.session.dataDir,
    coordinatorAppId: input.coordinatorAppId,
    chatId: input.chatId,
  };
  let total = 0;
  while (true) {
    const batch = await refreshProjectImportCardsForChatBatch(resolvedInput, transportOverride);
    total += batch.refreshed;
    if (!options.drain || !batch.hasMore) return total;
    await new Promise<void>(resolveWait => { setTimeout(resolveWait, 0); });
  }
}

function isKnownBotClicker(dataDir: string, appId: string, openId: string, unionId: string): boolean {
  if (isTeamBot(dataDir, unionId) || isPlatformTeamBot(dataDir, unionId)) return true;
  const cached = getIdentity(appId, openId);
  return cached?.type === 'bot' || cached?.type === 'app';
}

function buildProjectImportAuthoritySnapshot(
  dataDir: string,
  larkAppId: string,
  chatId: string,
  sourceLarkAppId: string,
  findCoordinatorSession: ProjectImportCardTransport['findCoordinatorSession'],
): string {
  try {
    const latestMode = readGroupCollaborationMode(dataDir, chatId);
    const latestProject = readProjectGroup(dataDir, chatId);
    if (latestMode?.mode !== 'project'
      || latestMode.coordinatorAppId !== larkAppId
      || !(latestMode.workerAppIds ?? []).includes(sourceLarkAppId)
      || !latestProject
      || latestProject.larkAppId !== larkAppId) {
      return '';
    }
    const latestSession = findCoordinatorSession(latestProject.coordinatorSessionId);
    if (!isValidCoordinatorSession(latestSession, larkAppId, chatId)) return '';
    return JSON.stringify([
      latestProject.coordinatorSessionId,
      latestProject.createdAt,
      latestSession.sessionId,
      latestSession.larkAppId,
      latestSession.chatId,
      latestSession.scope,
      latestSession.status,
      latestSession.ownerOpenId ?? null,
      latestSession.ownerUnionId ?? null,
      !!latestSession.vcMeetingReceiver,
    ]);
  } catch {
    return '';
  }
}

/** Validate the opaque card-authority snapshot on the coordinator daemon. The
 * source-owning peer calls this immediately before its durable owner commit. */
export function isProjectImportClaimAuthorityValid(input: {
  dataDir?: string;
  coordinatorAppId: string;
  chatId: string;
  sourceLarkAppId: string;
  operatorOpenId: string;
  operatorUnionId: string;
  claimAuthoritySnapshot: string;
}, transportOverride?: Partial<ProjectImportCardTransport>): boolean {
  const dataDir = input.dataDir ?? config.session.dataDir;
  if (!APP_ID_RE.test(input.coordinatorAppId)
    || !CHAT_ID_RE.test(input.chatId)
    || !APP_ID_RE.test(input.sourceLarkAppId)
    || !OPEN_ID_RE.test(input.operatorOpenId)
    || !UNION_ID_RE.test(input.operatorUnionId)
    || !input.claimAuthoritySnapshot
    || input.claimAuthoritySnapshot.length > 4096
    || isKnownBotClicker(dataDir, input.coordinatorAppId, input.operatorOpenId, input.operatorUnionId)
    || !canHumanOperateBot(input.coordinatorAppId, input.operatorOpenId)) {
    return false;
  }
  const transport = { ...defaultTransport(), ...transportOverride };
  const current = buildProjectImportAuthoritySnapshot(
    dataDir,
    input.coordinatorAppId,
    input.chatId,
    input.sourceLarkAppId,
    transport.findCoordinatorSession,
  );
  return !!current && current === input.claimAuthoritySnapshot;
}

/**
 * Handle Feishu callback clicks on `project_import_*` buttons.
 * Identity is strictly derived from `resolveCardOperatorUnionId(data, larkAppId)`, never `action.value`.
 */
export async function handleProjectImportCardAction(
  data: CardActionData,
  larkAppId: string,
  transportOverride?: Partial<ProjectImportCardTransport>,
): Promise<Record<string, unknown>> {
  const dataDir = config.session.dataDir;
  const transport = { ...defaultTransport(), ...transportOverride };
  const value = (data?.action?.value ?? {}) as Record<string, unknown>;
  const action = typeof value.action === 'string' ? value.action : '';
  const chatId = typeof value.chat_id === 'string' ? value.chat_id : '';
  const rootMessageId = typeof value.root_id === 'string' ? value.root_id : '';
  const sourceLarkAppId = typeof value.source_app === 'string' ? value.source_app : '';
  const sourceSessionId = typeof value.source_session === 'string' ? value.source_session : '';
  const expectedRouteRev = typeof value.route_rev === 'string' && /^[1-9]\d{0,9}$/u.test(value.route_rev)
    ? Number(value.route_rev)
    : undefined;

  const rawContextChatId = data?.context?.open_chat_id;
  const rawTopLevelChatId = (data as Record<string, unknown> | undefined)?.open_chat_id;
  if ((rawContextChatId !== undefined && typeof rawContextChatId !== 'string')
    || (rawTopLevelChatId !== undefined && typeof rawTopLevelChatId !== 'string')
    || (typeof rawContextChatId === 'string' && typeof rawTopLevelChatId === 'string' && rawContextChatId !== rawTopLevelChatId)) {
    return { toast: { type: 'error', content: '无效的迁入确认卡片请求' } };
  }
  const callbackChatId = rawContextChatId ?? rawTopLevelChatId;

  const rawContextMsgId = data?.context?.open_message_id;
  const rawTopLevelMsgId = data?.open_message_id;
  if ((rawContextMsgId !== undefined && (typeof rawContextMsgId !== 'string' || !MESSAGE_ID_RE.test(rawContextMsgId)))
    || (rawTopLevelMsgId !== undefined && (typeof rawTopLevelMsgId !== 'string' || !MESSAGE_ID_RE.test(rawTopLevelMsgId)))
    || (typeof rawContextMsgId === 'string' && typeof rawTopLevelMsgId === 'string' && rawContextMsgId !== rawTopLevelMsgId)) {
    return { toast: { type: 'error', content: '无效的迁入确认卡片请求' } };
  }
  const clickedMessageId = rawContextMsgId ?? rawTopLevelMsgId;

  if (!APP_ID_RE.test(larkAppId)
    || action !== PROJECT_IMPORT_CONFIRM_ACTION
    || !CHAT_ID_RE.test(chatId)
    || !ROOT_ID_RE.test(rootMessageId)
    || !APP_ID_RE.test(sourceLarkAppId)
    || !SESSION_ID_RE.test(sourceSessionId)
    || !isPositiveSafeInt(expectedRouteRev)
    || typeof callbackChatId !== 'string'
    || !CHAT_ID_RE.test(callbackChatId)
    || callbackChatId !== chatId) {
    return { toast: { type: 'error', content: '无效的迁入确认卡片请求' } };
  }

  let operator: { openId?: string; unionId?: string };
  try {
    operator = await transport.resolveOperator(data, larkAppId);
  } catch (error) {
    logger.info(
      `[project-import-card] action=${sanitizeLogValue(action)} outcome=denied_identity_lookup_failed `
      + `chat=${sanitizeLogValue(chatId)} root=${sanitizeLogValue(rootMessageId)} `
      + `source_app=${sanitizeLogValue(sourceLarkAppId)} source_session=${sanitizeLogValue(sourceSessionId)} `
      + `routeRevision=${expectedRouteRev} operator_union=unverified operator_open=none `
      + `detail=${sanitizeLogValue(error instanceof Error ? error.message : String(error))} `
      + `at=${new Date().toISOString()}`,
    );
    return { toast: { type: 'error', content: '核验点击人飞书身份失败，请稍后重试' } };
  }
  const audit = (outcome: string, extra = '') => {
    logger.info(
      `[project-import-card] action=${sanitizeLogValue(action)} outcome=${sanitizeLogValue(outcome)} `
      + `chat=${sanitizeLogValue(chatId)} root=${sanitizeLogValue(rootMessageId)} `
      + `source_app=${sanitizeLogValue(sourceLarkAppId)} source_session=${sanitizeLogValue(sourceSessionId)} `
      + `routeRevision=${expectedRouteRev} `
      + `operator_union=${sanitizeLogValue(typeof operator?.unionId === 'string' && operator.unionId ? operator.unionId : 'unverified')} `
      + `operator_open=${sanitizeLogValue(typeof operator?.openId === 'string' && operator.openId ? operator.openId : 'none')}`
      + `${extra ? sanitizeLogValue(extra) : ''} `
      + `at=${new Date().toISOString()}`,
    );
  };

  if (typeof operator?.openId !== 'string' || !OPEN_ID_RE.test(operator.openId)
    || typeof operator?.unionId !== 'string' || !UNION_ID_RE.test(operator.unionId)) {
    audit('denied_identity_unverified');
    return { toast: { type: 'error', content: '无法核验点击人的飞书身份（缺少有效 union_id），请稍后重试' } };
  }
  const { openId, unionId } = operator;
  if (isKnownBotClicker(dataDir, larkAppId, openId, unionId)) {
    audit('denied_actor_nonhuman');
    return { toast: { type: 'error', content: '仅真人本人可点击确认登记' } };
  }
  if (!canHumanOperateBot(larkAppId, openId)) {
    audit('denied_coordinator_operator');
    return { toast: { type: 'error', content: '无权操作当前项目主控 Bot' } };
  }

  return serializedCardOp(cardOpLockKey(dataDir, chatId, rootMessageId), async () => {
    const mode = readGroupCollaborationMode(dataDir, chatId);
    const project = readProjectGroup(dataDir, chatId);
    if (mode?.mode !== 'project' || mode.coordinatorAppId !== larkAppId
      || !project || project.larkAppId !== larkAppId
      || !(mode.workerAppIds ?? []).includes(sourceLarkAppId)) {
      audit('denied_project_policy_changed');
      return {
        toast: { type: 'warning', content: '当前群已不在项目模式或执行者不在白名单中' },
        card: { type: 'raw', data: buildProjectImportCard({ state: 'gone' }) },
      };
    }

    const coordSession = transport.findCoordinatorSession(project.coordinatorSessionId);
    if (!isValidCoordinatorSession(coordSession, larkAppId, chatId)) {
      audit('denied_coordinator_unavailable');
      return { toast: { type: 'error', content: '当前项目主控会话不在线，请先在群里 @主控 唤醒后再试' } };
    }

    const buildAuthoritySnapshot = (): string => buildProjectImportAuthoritySnapshot(
      dataDir,
      larkAppId,
      chatId,
      sourceLarkAppId,
      transport.findCoordinatorSession,
    );
    const admittedAuthoritySnapshot = buildAuthoritySnapshot();
    const isAuthorityStillValid = (): boolean => !!admittedAuthoritySnapshot
      && !isKnownBotClicker(dataDir, larkAppId, openId, unionId)
      && canHumanOperateBot(larkAppId, openId)
      && buildAuthoritySnapshot() === admittedAuthoritySnapshot;

    const coordinatorOwnerKey = await projectSessionOwnerKey({
      larkAppId,
      ownerOpenId: coordSession.ownerOpenId,
      ownerUnionId: coordSession.ownerUnionId,
    });
    const operatorOwnerKey = `union:${unionId}`;
    if (!coordinatorOwnerKey || coordinatorOwnerKey !== operatorOwnerKey) {
      audit('denied_not_coordinator_owner');
      return { toast: { type: 'error', content: '仅当前项目主控会话的本人可确认登记' } };
    }
    if (!isAuthorityStillValid()) {
      audit('denied_authority_changed');
      return { toast: { type: 'warning', content: '项目权限或主控会话状态已变更，请刷新后重试' } };
    }

    const storedRecord = readProjectImportCardRecord(dataDir, chatId, rootMessageId);
    const sameEpisodeRecord = isSameCardEpisode(storedRecord, {
      coordinatorAppId: larkAppId,
      sourceLarkAppId,
      sourceSessionId,
      routeRevision: expectedRouteRev,
    }) ? storedRecord : undefined;
    const botName = resolveSourceBotDisplayName(sourceLarkAppId, dataDir);

    const existingAttachment = readProjectAttachmentRecord(dataDir, chatId, rootMessageId);
    if (existingAttachment?.phase === 'active'
      && existingAttachment.state === 'active'
      && existingAttachment.coordinatorLarkAppId === larkAppId
      && existingAttachment.source.sessionId === sourceSessionId
      && existingAttachment.source.larkAppId === sourceLarkAppId
      && existingAttachment.source.routeRevision === expectedRouteRev) {
      audit('already_attached');
      const sourceNow = await getProjectAttachmentSource(sourceLarkAppId, sourceSessionId).catch(() => undefined);
      const settled = buildProjectImportCard({
        state: 'registered',
        chatId,
        rootMessageId,
        sourceSessionId,
        sourceLarkAppId,
        sourceBotName: botName,
        sourceKind: sourceNow?.source ?? existingAttachment.source.source,
        routeRevision: expectedRouteRev,
        sessionTitle: sourceNow?.title,
        workstreamTitle: existingAttachment.title,
        confirmedByOpenId: sameEpisodeRecord?.status === 'registered' ? sameEpisodeRecord.confirmedByOpenId : undefined,
        registrationMode: sameEpisodeRecord?.status === 'registered' ? sameEpisodeRecord.registrationMode : undefined,
      });
      return {
        toast: { type: 'info', content: '该迁入会话已登记在项目看板中' },
        card: { type: 'raw', data: settled },
      };
    }

    let source = await getProjectAttachmentSource(sourceLarkAppId, sourceSessionId);
    if (!source || source.status !== 'active' || source.chatId !== chatId
      || source.rootMessageId !== rootMessageId || source.scope !== 'thread'
      || !source.ordinary || source.routeRevision !== expectedRouteRev) {
      audit('stale_source_route');
      const staleCard = buildProjectImportCard({
        state: 'pending',
        chatId,
        rootMessageId,
        sourceSessionId,
        sourceLarkAppId,
        sourceBotName: botName,
        sourceKind: source?.source ?? sameEpisodeRecord?.sourceKind ?? 'relay',
        routeRevision: pickPositiveSafeInt(source?.routeRevision, expectedRouteRev),
        sessionTitle: source?.title,
        reason: 'source_unavailable',
        canConfirm: false,
      });
      return {
        toast: { type: 'warning', content: '源会话已关闭或路由代次已变更，无法按旧卡片登记' },
        card: { type: 'raw', data: staleCard },
      };
    }

    let newClaimId: string | undefined;
    const claimSettlementInput = (claimId: string) => ({
      sourceLarkAppId,
      sourceSessionId,
      chatId,
      rootMessageId,
      expectedRouteRevision: expectedRouteRev,
      claimantUnionId: unionId,
      claimantLarkAppId: larkAppId,
      claimantOpenId: openId,
      via: 'topic_card_confirm' as const,
      claimId,
    });
    const compensateNewClaim = async (allowAbsent = false): Promise<void> => {
      if (!newClaimId) return;
      const rollback = await rollbackOwnerlessProjectSourceClaim(claimSettlementInput(newClaimId))
        .catch((error: unknown) => ({ ok: false as const, error: error instanceof Error ? error.message : String(error) }));
      if (!rollback.ok && !(allowAbsent && rollback.error === 'source_claim_cas_conflict')) {
        logger.warn(
          `[project-import-card] claim rollback failed chat=${sanitizeLogValue(chatId)} `
          + `root=${sanitizeLogValue(rootMessageId)} source_session=${sanitizeLogValue(sourceSessionId)}: `
          + sanitizeLogValue(rollback.error),
        );
      }
    };
    const consumeNewClaim = async (): Promise<void> => {
      if (!newClaimId) return;
      const consumed = await consumeOwnerlessProjectSourceClaim(claimSettlementInput(newClaimId))
        .catch((error: unknown) => ({ ok: false as const, error: error instanceof Error ? error.message : String(error) }));
      if (consumed.ok) {
        newClaimId = undefined;
        return;
      }
      logger.warn(
        `[project-import-card] claim token consumption failed chat=${sanitizeLogValue(chatId)} `
        + `root=${sanitizeLogValue(rootMessageId)} source_session=${sanitizeLogValue(sourceSessionId)}: `
        + sanitizeLogValue(consumed.error),
      );
    };

    if (!source.ownerKey) {
      if (!isAuthorityStillValid()) {
        audit('denied_authority_changed');
        return { toast: { type: 'warning', content: '项目权限或主控会话状态已变更，请刷新后重试' } };
      }
      const claimId = randomUUID();
      // A peer timeout is commit-unknown: the claimId lets us safely clean up
      // even when the source wrote its owner but the success response was lost.
      newClaimId = claimId;
      const claimResult = await claimOwnerlessProjectSource({
        sourceLarkAppId,
        sourceSessionId,
        chatId,
        rootMessageId,
        expectedRouteRevision: expectedRouteRev,
        claimantUnionId: unionId,
        claimantLarkAppId: larkAppId,
        claimantOpenId: openId,
        via: 'topic_card_confirm',
        claimAuthoritySnapshot: admittedAuthoritySnapshot,
        authorizationStillValid: isAuthorityStillValid,
        claimId,
      }).catch((error: unknown) => ({
        ok: false as const,
        error: error instanceof Error ? error.message : String(error),
      }));
      if (!claimResult.ok) {
        await compensateNewClaim(true);
        if (!isAuthorityStillValid()) {
          audit('denied_authority_changed');
          return { toast: { type: 'warning', content: '项目权限或主控会话状态已变更，请刷新后重试' } };
        }
        audit(`claim_failed_${claimResult.error}`);
        const hint = projectWorkstreamErrorHint(claimResult.error);
        return {
          toast: { type: 'error', content: hint ?? '无主会话认领失败，请稍后重试或联系项目负责人' },
        };
      }
      source = claimResult.source;
      if (claimResult.alreadyClaimed) newClaimId = undefined;
    }

    if (source.ownerKey !== coordinatorOwnerKey) {
      await compensateNewClaim();
      audit('denied_source_owner_mismatch');
      const mismatchCard = buildProjectImportCard({
        state: 'pending',
        chatId,
        rootMessageId,
        sourceSessionId,
        sourceLarkAppId,
        sourceBotName: botName,
        sourceKind: source.source,
        routeRevision: source.routeRevision,
        sessionTitle: source.title,
        reason: 'source_owner_authorization_required',
        canConfirm: false,
      });
      return {
        toast: {
          type: 'error',
          content: projectWorkstreamErrorHint('source_owner_authorization_required') ?? '源会话归属其他成员，无法直接登记',
        },
        card: { type: 'raw', data: mismatchCard },
      };
    }

    if (!isAuthorityStillValid()) {
      await compensateNewClaim();
      audit('denied_authority_changed');
      return { toast: { type: 'warning', content: '项目权限或主控会话状态已变更，请刷新后重试' } };
    }

    const existingWorkstream = project.workstreams.find(w => w.dispatchRoot === rootMessageId);
    const cardTitleHint = typeof value.title === 'string' ? value.title : undefined;
    const title = deriveImportWorkstreamTitle({
      proposedTitle: sameEpisodeRecord?.proposedTitle ?? cardTitleHint,
      existingTitle: existingWorkstream?.title,
      sourceTitle: source.title,
      botName,
      sessionId: sourceSessionId,
    });
    const actor = markHostCardCallbackActor({
      sessionId: coordSession.sessionId,
      larkAppId,
      chatId,
      scope: 'chat',
      ownerKey: coordinatorOwnerKey,
      authorizationStillValid: () => isAuthorityStillValid(),
    });
    const needsRevisionCas = !!existingAttachment && (
      existingAttachment.source.sessionId !== sourceSessionId
      || existingAttachment.source.larkAppId !== sourceLarkAppId
      || existingAttachment.source.routeRevision !== source.routeRevision
      || existingAttachment.source.ownerKey !== source.ownerKey
    );

    try {
      const attachResult = await projectWorkstreamAttachments.attach(actor, {
        sourceSessionId,
        sourceLarkAppId,
        rootMessageId,
        title,
        purpose: sameEpisodeRecord?.proposedPurpose,
        ...(needsRevisionCas ? { expectedRevision: existingAttachment.revision } : {}),
      });
      if (!attachResult.registered) {
        await compensateNewClaim();
        const errorCode = attachResult.error ?? 'unknown';
        audit(`attach_unregistered_${errorCode}`);
        return {
          toast: {
            type: 'error',
            content: projectWorkstreamErrorHint(errorCode) ?? '登记项目看板失败，请稍后重试或检查项目状态',
          },
        };
      }
    } catch (error) {
      await compensateNewClaim();
      const detail = error instanceof Error ? error.message : String(error);
      audit(`attach_error_${detail}`);
      return {
        toast: {
          type: 'error',
          content: projectWorkstreamErrorHint(detail) ?? '登记项目看板失败，请稍后重试或检查项目状态',
        },
      };
    }

    // A successful attach consumes the one-shot token while retaining owner.
    // If consumption itself fails, the matching attachment still blocks rollback.
    await consumeNewClaim();
    await transport.onCardAttached?.(chatId, coordSession.sessionId).catch(() => undefined);

    const settledCard = buildProjectImportCard({
      state: 'registered',
      chatId,
      rootMessageId,
      sourceSessionId,
      sourceLarkAppId,
      sourceBotName: botName,
      sourceKind: source.source,
      routeRevision: source.routeRevision,
      sessionTitle: source.title,
      workstreamTitle: title,
      confirmedByOpenId: openId,
      registrationMode: 'human_card',
    });
    const recordMessageId = sameEpisodeRecord?.messageId ?? clickedMessageId;
    if (recordMessageId) {
      try {
        writeProjectImportCardRecord(dataDir, {
          schemaVersion: 1,
          chatId,
          rootMessageId,
          coordinatorAppId: larkAppId,
          messageId: recordMessageId,
          sourceSessionId,
          sourceLarkAppId,
          sourceKind: source.source,
          routeRevision: source.routeRevision,
          status: 'registered',
          workstreamTitle: title,
          confirmedByOpenId: openId,
          registrationMode: 'human_card',
          ...(sameEpisodeRecord?.proposedTitle ? { proposedTitle: sameEpisodeRecord.proposedTitle } : {}),
          ...(sameEpisodeRecord?.proposedPurpose ? { proposedPurpose: sameEpisodeRecord.proposedPurpose } : {}),
          updatedAt: new Date().toISOString(),
        });
      } catch (error) {
        logger.warn(
          `[project-import-card] post-attach record write failed chat=${sanitizeLogValue(chatId)} `
          + `root=${sanitizeLogValue(rootMessageId)} message=${sanitizeLogValue(recordMessageId)}: `
          + `${sanitizeLogValue(error instanceof Error ? error.message : String(error))}`,
        );
      }
    }
    audit('attached', ` title=${JSON.stringify(title)}`);

    const otherMessageId = sameEpisodeRecord?.messageId && clickedMessageId && sameEpisodeRecord.messageId !== clickedMessageId
      ? sameEpisodeRecord.messageId
      : undefined;
    return {
      toast: { type: 'success', content: '已确认并登记到项目看板' },
      card: { type: 'raw', data: settledCard },
      ...(otherMessageId ? {
        afterAck: () => transport.updateCard(larkAppId, otherMessageId, JSON.stringify(settledCard)).catch(err =>
          logger.warn(
            `[project-import-card] secondary card refresh failed (${sanitizeLogValue(otherMessageId)}): `
            + `${sanitizeLogValue(err instanceof Error ? err.message : String(err))}`,
          )),
      } : {}),
    };
  }).catch(error => {
    const detail = error instanceof Error ? error.message : String(error);
    logger.warn(
      `[project-import-card] callback failed chat=${sanitizeLogValue(chatId)} root=${sanitizeLogValue(rootMessageId)}: `
      + `${sanitizeLogValue(detail)}`,
    );
    return {
      toast: {
        type: 'error',
        content: projectWorkstreamErrorHint(detail) ?? '处理确认登记失败，请稍后重试',
      },
    };
  });
}
