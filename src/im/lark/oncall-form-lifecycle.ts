import { createHash, randomBytes } from 'node:crypto';
import { getBot } from '../../bot-registry.js';
import { config } from '../../config.js';
import { publicReverseProxyBaseUrl } from '../../platform/binding.js';
import { botmuxOncallFields, botmuxOncallFieldsStructureEqual, extractBotmuxOncallFormValues, serializeBotmuxOncallForm, type BotmuxFormFallbackInfo } from '../../services/oncall-custom-form.js';
import { readOncallDeploymentEnv } from '../../services/oncall-deployment-config.js';
import {
  MAX_NATIVE_SUBMISSION_ATTEMPTS,
  normalizeNativeSubmissionAttempts,
  OncallFormStore,
  type OncallFormDraft,
  type OncallNativeSubmissionAttempt,
} from '../../services/oncall-form-store.js';
import { createOncallGroup, OncallGroupApiError, oncallGroupTargetFingerprint, sameOncallGroupTarget } from '../../services/oncall-group-client.js';
import {
  effectiveOncallPolicySnapshot,
  nativeFormPolicyFingerprint,
  nativeFormPolicyMatches,
  type ResolvedOncallGroupPolicy,
} from '../../services/oncall-group-policy.js';
import { OncallGroupStore, sourceGroupChatId, type OncallGroupSource } from '../../services/oncall-group-store.js';
import { createNativeOncallLink, isOncallCategory, readOncallChoices, readOncallWorkflow, validateOncallSelection } from '../../services/oncall-platform.js';
import { hostOncallSidebar, isNativeOncallSelectionMarker, oncallSidebarSource } from '../../services/oncall-sidebar-link.js';
import { logger } from '../../utils/logger.js';
import type { CardActionData } from './card-handler.js';
import { getMessageDetail, replyMessage } from './client.js';
import { extractAuthoredMessageText, parseApiMessage, stripBotMentions } from './message-parser.js';
import {
  assertOncallRouteUnchanged,
  assertPrivateOncallCardAccess,
  classifiedCardPolicy,
  loadRouteTarget,
  logOncallCreationFailure,
  oncallCardUnchangeable,
  oncallError,
  PRIVATE_ONCALL_DESCRIPTION,
  readOncallRoutePolicy,
} from './oncall-context.js';
import { buildOncallFormCard, oncallFormCardFitsLifecycle } from './oncall-form-card.js';
import {
  handoffOutcomeToast,
  refreshOncallSessionCard,
  settleCreatedOncallHandoff,
  snapshotOncallConversation,
} from './oncall-handoff.js';
import { resolveOncallUsername } from './oncall-identity.js';

const MAX_SUBMIT_ERROR_LENGTH = 200;
const PUBLISH_LOCK_WINDOW_MS = 55 * 60_000;
const PUBLISH_FUTURE_SKEW_MS = 5 * 60_000;
const DEFAULT_SUBMIT_FAILURE_MESSAGE = '建群失败，请检查表单内容后重试或联系管理员';

function restoreDraft(draft: OncallFormDraft, snapshot: OncallFormDraft): void {
  const record = draft as unknown as Record<string, unknown>;
  for (const key of Object.keys(record)) delete record[key];
  Object.assign(draft, structuredClone(snapshot));
}

function getFirstRegionKey(choices: OncallFormDraft['choices'] | undefined): string {
  const regions = choices?.regions;
  if (!regions || typeof regions !== 'object') return '';
  return Object.keys(regions).find(key => Array.isArray(regions[key])) ?? '';
}

function getRegionCategories(
  draft: Pick<OncallFormDraft, 'choices'>,
  region: string,
): OncallFormDraft['choices']['regions'][string] | undefined {
  const regions = draft.choices?.regions;
  if (!regions || typeof regions !== 'object' || !Object.hasOwn(regions, region)) return undefined;
  const list = regions[region];
  return Array.isArray(list) ? list.filter(isOncallCategory) : undefined;
}

function parseNativeFormLink(nativeFormLink: string): { fullPageUrl: URL; sourceLocation: string } {
  let outer: URL;
  try {
    outer = new URL(nativeFormLink);
  } catch {
    throw new Error('人工 Oncall 表单链接无效，请重试');
  }
  if (outer.protocol !== 'http:' && outer.protocol !== 'https:') {
    throw new Error('人工 Oncall 表单链接无效，请重试');
  }
  const rawPageUrl = outer.searchParams.get('url');
  if (!rawPageUrl) {
    throw new Error('人工 Oncall 表单链接无效，请重试');
  }
  let fullPageUrl: URL;
  try {
    fullPageUrl = new URL(rawPageUrl);
  } catch {
    throw new Error('人工 Oncall 表单链接无效，请重试');
  }
  if (fullPageUrl.protocol !== 'http:' && fullPageUrl.protocol !== 'https:') {
    throw new Error('人工 Oncall 表单链接无效，请重试');
  }
  return { fullPageUrl, sourceLocation: fullPageUrl.href.slice(0, 200) };
}

function formatOncallSubmitFailureMessage(error: unknown): string {
  if (!(error instanceof OncallGroupApiError)) return DEFAULT_SUBMIT_FAILURE_MESSAGE;
  const cleaned = error.message
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return DEFAULT_SUBMIT_FAILURE_MESSAGE;
  return cleaned.length > MAX_SUBMIT_ERROR_LENGTH
    ? cleaned.slice(0, MAX_SUBMIT_ERROR_LENGTH)
    : cleaned;
}

export function clearFormSubmissionState(draft: OncallFormDraft, options: { keepSubmitError?: boolean } = {}): void {
  delete draft.submittingAttemptId;
  delete draft.formValues;
  if (!options.keepSubmitError) delete draft.submitError;
}

export async function openOncallForm(source: OncallGroupSource, operator: NonNullable<CardActionData['operator']>): Promise<any> {
  const ownerOpenId = operator?.open_id;
  if (typeof ownerOpenId !== 'string' || !ownerOpenId.startsWith('ou_')) {
    throw new Error('无法确认表单身份');
  }
  const { groupChatId, policy, policySnapshot } = readOncallRoutePolicy(source.appId, source);
  if (!classifiedCardPolicy(policy, { source, ownerOpenId })) {
    throw new Error('转人工配置已变更，请重新打开');
  }
  await assertPrivateOncallCardAccess(source, operator);
  const forms = new OncallFormStore(config.session.dataDir);
  const existingRequest = new OncallGroupStore(config.session.dataDir).getRequest(source);
  if (existingRequest && existingRequest.status !== 'failed') {
    const activeDraft = forms.findActiveDraft(source.appId, source, ownerOpenId);
    const ownPendingSubmission = existingRequest.status === 'pending'
      && Boolean(existingRequest.attemptId)
      && typeof activeDraft?.messageId === 'string' && activeDraft.messageId.length > 0
      && activeDraft.submittingAttemptId === existingRequest.attemptId;
    if (!ownPendingSubmission) {
      throw new Error('表单配置或请求状态已变更，请重新打开入口');
    }
  }
  const client = await import('./client.js');
  const mode = source.privateIntake ? 'p2p' : await client.getChatModeStrict(source.appId, source.chatId);
  if (!(source.privateIntake ? mode === 'p2p' : ['group', 'topic'].includes(mode))) {
    throw new Error('当前会话无法展示群内分类卡片');
  }
  const deployment = readOncallDeploymentEnv();
  const target = loadRouteTarget(source.appId, policy, groupChatId, deployment);
  const secret = deployment.ONCALL_SERVICE_SECRET?.trim() ?? '';
  const username = await resolveOncallUsername(source.appId, operator, target, deployment);
  const choices = await readOncallChoices(target, secret, username);
  const region = getFirstRegionKey(choices);
  const detail = source.privateIntake ? undefined : await getMessageDetail(source.appId, source.questionId);
  const description = source.privateIntake ? '' : parseApiMessage(detail?.items?.[0] ?? detail ?? {}).content;
  const draft = forms.open({
    appId: source.appId,
    ownerOpenId,
    source,
    choices,
    region,
    priority: 'P2',
    description,
    oncallUsername: username,
    formVersion: 0,
    targetFingerprint: oncallGroupTargetFingerprint(target),
    visibility: 'thread',
  });
  await forms.use(source.appId, draft.id, ownerOpenId, async (current, persist) => {
    const initialDraft = structuredClone(current);
    let persisted = false;
    const save = () => {
      persisted = true;
      persist();
    };
    try {
      if (effectiveOncallPolicySnapshot(getBot(source.appId).config.oncallGroup, groupChatId) !== policySnapshot) {
        throw new Error('转人工配置已变更，请重新打开');
      }
      if (!sameOncallGroupTarget(current.targetFingerprint, target)) {
        throw new Error('业务目标已变更，请先取消旧表单后重新打开');
      }
      if (!current.nativeEntry && !current.botmuxFields) await prepareOncallFormSelection(current, username);
      if (effectiveOncallPolicySnapshot(getBot(source.appId).config.oncallGroup, groupChatId) !== policySnapshot) {
        throw new Error('转人工配置已变更，请重新打开');
      }
      assertOncallFormCurrent(current);
      await assertPrivateOncallCardAccess(current.source, operator);
      if (!current.oncallUsername) current.oncallUsername = username;
      if (current.submittingAttemptId) {
        const currentRequest = new OncallGroupStore(config.session.dataDir).getRequest(source);
        if (!currentRequest || currentRequest.status === 'failed' || currentRequest.attemptId !== current.submittingAttemptId) {
          delete current.submittingAttemptId;
        }
      }
      if (current.messageId) {
        await writeOncallFormDraft(current, save);
        return;
      }
      const now = Date.now();
      if (current.publishStartedAtMs !== undefined) {
        const startedAt = current.publishStartedAtMs;
        if (
          typeof startedAt !== 'number'
          || !Number.isFinite(startedAt)
          || startedAt <= 0
          || now - startedAt > PUBLISH_LOCK_WINDOW_MS
          || startedAt - now > PUBLISH_FUTURE_SKEW_MS
        ) {
          throw new Error('分类卡片发布结果待确认，请刷新消息或联系管理员，避免重复发送');
        }
      } else {
        current.publishStartedAtMs = now;
      }
      save();
      current.messageId = current.nativeFormLink
        ? await replyMessage(source.appId, source.messageId, buildOncallFormCard(current), 'interactive', true, current.id, undefined, { beforeWrite: () => assertOncallFormCurrent(current) })
        : await replyMessage(source.appId, source.messageId, buildOncallFormCard(current), 'interactive', true, current.id);
    } catch (error) {
      if (!persisted) restoreDraft(current, initialDraft);
      throw error;
    }
  });
  return { toast: { type: 'info', content: '请在分类卡上发起人工 Oncall，仅你可操作' } };
}

function recordNativeSubmissionAttempt(
  draft: OncallFormDraft,
  href: string,
  attempt: OncallNativeSubmissionAttempt,
  publicBase: string | null,
  fullPageUrl: URL,
): string {
  const attempts: OncallNativeSubmissionAttempt[] = normalizeNativeSubmissionAttempts(draft.nativeSubmission?.attempts);
  const marker = fullPageUrl.searchParams.get('bm_form');
  const sameSelection = (item: OncallNativeSubmissionAttempt) => {
    if (!isNativeOncallSelectionMarker(marker)) {
      return item.sourceLocation === attempt.sourceLocation;
    }
    // sourceLocation is truncated to 200 characters and may omit the marker.
    // Equal prefixes are therefore not identity; compare the marker wherever
    // the full canonical location is available, otherwise create a new attempt.
    const locations = [item.sourceLocation, item.hostedSourceLocation];
    return locations.some(location => {
      if (typeof location !== 'string' || !URL.canParse(location)) return false;
      const previous = new URL(location);
      return previous.origin === fullPageUrl.origin
        && previous.pathname === fullPageUrl.pathname
        && previous.searchParams.get('bm_form') === marker;
    });
  };
  const duplicate = attempts.find(item => sameSelection(item)
    && item.username === attempt.username && item.typeId === attempt.typeId && item.region === attempt.region
    && item.policyFingerprint === attempt.policyFingerprint && item.forwardMode === attempt.forwardMode);
  const nextAttemptsFor = (updated: OncallNativeSubmissionAttempt): OncallNativeSubmissionAttempt[] => {
    // Move a refreshed selection to the end. Receipted attempts own durable
    // platform-flow identity and must survive the history cap; only prune
    // unreceipted older selections to keep the list bounded.
    const rest = duplicate ? attempts.filter(item => item !== duplicate) : attempts;
    const receipted = rest.filter(item => item.receipt);
    const capacity = Math.max(0, MAX_NATIVE_SUBMISSION_ATTEMPTS - 1 - receipted.length);
    const pruned = rest.filter(item => !item.receipt).slice(-capacity);
    return [...receipted, ...pruned, updated];
  };
  if (duplicate?.sidebarLink) {
    // Old private drafts may carry the empty placeholder in the stored link.
    // Keep the issued capability when refreshing the prefill for this selection.
    const refreshed: OncallNativeSubmissionAttempt = {
      ...duplicate,
      sidebarLink: { ...duplicate.sidebarLink, href },
    };
    draft.nativeSubmission = {
      ...draft.nativeSubmission,
      attempts: nextAttemptsFor(refreshed),
    };
    return href;
  }
  const token = randomBytes(16).toString('hex');
  const hostedHref = publicBase ? hostOncallSidebar(href, publicBase, draft, token) : href;
  const hosted = hostedHref !== href;
  const hostedSourceLocation = hosted && isNativeOncallSelectionMarker(marker)
    ? oncallSidebarSource(fullPageUrl)
    : undefined;
  const issued: OncallNativeSubmissionAttempt = {
    ...(duplicate ?? attempt),
    sidebarLink: { token, href, ...(hosted ? { hostedHref } : {}) },
    ...(hostedSourceLocation ? { hostedSourceLocation } : {}),
  };
  const nextAttempts = nextAttemptsFor(issued);
  // Persist the original selection and its capability before exposing the card.
  draft.nativeSubmission = {
    ...draft.nativeSubmission,
    attempts: nextAttempts,
  };
  return href;
}

/** Keep a selection's marker stable on re-render and distinct across routes or policy changes. */
function nativeSelectionMarker(draft: OncallFormDraft, typeId: number, username: string, policy: string, publicBase: string | null): string {
  const selection = JSON.stringify([draft.region, typeId, draft.priority, username, policy, publicBase]);
  return `${draft.id}.${createHash('sha256').update(selection).digest('hex').slice(0, 24)}`;
}

function selectedBotmuxForm(
  effectivePolicy: ResolvedOncallGroupPolicy | undefined,
  draft: OncallFormDraft,
  workflow: unknown[] | undefined,
) {
  if (effectivePolicy?.customFormMode !== 'botmux') return {};
  let reason: string | undefined;
  let fallback: BotmuxFormFallbackInfo | undefined;
  const fields = botmuxOncallFields(workflow, (detail, info) => {
    reason = detail;
    fallback = info;
  });
  if (fields && !oncallFormCardFitsLifecycle({ ...draft, botmuxFields: fields })) {
    logger.info(`[oncall-group] Botmux form fell back to native sidebar typeId=${draft.typeId ?? 'none'} region=${draft.region || 'none'} priority=${draft.priority} field=none code=card_too_large`);
    return { reason: '表单内容较复杂，超出分类卡容量，需要在 Oncall 侧栏填写。' };
  }
  if (!fields && reason && fallback) {
    logger.info(`[oncall-group] Botmux form fell back to native sidebar typeId=${draft.typeId ?? 'none'} region=${draft.region || 'none'} priority=${draft.priority} field=${fallback.fieldKey ?? 'none'} code=${fallback.code}`);
  }
  return { fields, reason };
}

/** Only the user's message that led to this answer belongs in the native form. */
async function nativeQuestionDescription(draft: OncallFormDraft): Promise<string> {
  const source = draft.source;
  const intake = source.privateIntake;
  if (!intake || draft.description) return draft.description;
  const fromGroup = source.questionId === intake.rootMessageId || source.questionId === intake.groupMessageId;
  const questionId = fromGroup ? source.publicQuestionId ?? intake.groupMessageId : source.questionId;
  try {
    const result = await getMessageDetail(source.appId, questionId, { userCardContent: false, userIdType: 'open_id' });
    const item = result?.items?.find((message: any) => message.message_id === questionId);
    if (!item || item.deleted || item.chat_id !== (fromGroup ? intake.groupChatId : source.chatId)
      || item.sender?.sender_type !== 'user' || item.sender.id !== intake.ownerOpenId) return '';
    const text = extractAuthoredMessageText(item.msg_type, item.body.content, item.mentions);
    draft.description = stripBotMentions(text, item.mentions, { larkAppId: source.appId, botOpenId: getBot(source.appId).botOpenId }).trim();
    return draft.description;
  } catch {
    // A recalled/unavailable question must not prevent the user from opening the form.
    return '';
  }
}

/** Resolve the fields or sidebar link for the currently selected category. */
async function prepareOncallFormSelection(
  draft: OncallFormDraft,
  username = draft.oncallUsername,
  loadUsername?: () => Promise<string>,
): Promise<void> {
  const category = getRegionCategories(draft, draft.region)?.find(item => item.id === draft.typeId);
  if (!category || category.type_action !== 'create_chat') {
    delete draft.nativeFormLink;
    delete draft.botmuxFields;
    delete draft.nativeFormReason;
    return;
  }
  const deployment = readOncallDeploymentEnv();
  const { groupChatId, policy, effectivePolicy, policySnapshot } = readOncallRoutePolicy(draft.appId, draft.source);
  const target = loadRouteTarget(draft.appId, policy, groupChatId, deployment);
  const secret = deployment.ONCALL_SERVICE_SECRET?.trim() ?? '';
  const policyFingerprint = nativeFormPolicyFingerprint(policy, groupChatId)!;
  const publicBase = publicReverseProxyBaseUrl();
  let nativeFormLink: string | undefined;
  const workflow = await readOncallWorkflow(target, secret, category);
  const { fields, reason } = selectedBotmuxForm(effectivePolicy, draft, workflow);
  const requiresNative = (workflow === undefined || workflow.length > 0) && !fields;
  if (requiresNative) {
    username = username ?? await loadUsername?.();
    if (!username) throw new Error('无法确认 Oncall 提单人，请重新打开表单');
    nativeFormLink = await createNativeOncallLink(
      target,
      secret,
      '',
      await nativeQuestionDescription(draft),
      getBot(draft.appId).config.brand,
      fetch,
      { region: draft.region, typeId: category.id, priority: draft.priority, formId: nativeSelectionMarker(draft, category.id, username, policyFingerprint, publicBase) },
    );
  }
  assertOncallRouteUnchanged(draft.appId, groupChatId, policySnapshot, JSON.stringify(target), '配置已变更，请重新打开表单');
  if (fields) draft.botmuxFields = fields;
  else delete draft.botmuxFields;
  if (requiresNative && reason) draft.nativeFormReason = reason;
  else delete draft.nativeFormReason;
  if (username) draft.oncallUsername = username;
  if (nativeFormLink && username) {
    const parsedLink = parseNativeFormLink(nativeFormLink);
    draft.nativeFormLink = recordNativeSubmissionAttempt(draft, nativeFormLink, {
      sourceLocation: parsedLink.sourceLocation,
      username,
      preparedAtMs: Date.now(),
      policyFingerprint,
      forwardMode: effectivePolicy?.forwardMode ?? 'individual',
      typeId: category.id,
      region: draft.region,
    }, publicBase, parsedLink.fullPageUrl);
  } else delete draft.nativeFormLink;
}

export async function closeOncallForm(
  draft: OncallFormDraft,
  outcome: 'created' | 'failed' | 'unknown' | 'cancelled',
  owns: () => boolean = () => true,
): Promise<void> {
  const messageId = draft.messageId;
  if (!messageId) return;
  const client = await import('./client.js');
  const created = outcome === 'created';
  if (!owns()) return;
  if (created) {
    // Keep the result card as the sole group entry. Confirm that it was
    // refreshed before withdrawing the now-obsolete classification form.
    await refreshOncallSessionCard(draft.source, { beforeWrite: () => {
      if (!owns()) throw new Error('Oncall form cleanup stopped');
    } });
    if (!owns()) return;
  }
  // Legacy ephemeral cards are retired without calling deprecated ephemeral APIs.
  if (draft.visibility === 'private') return;
  const replaceWithStatus = (content: string) => client.updateMessage(draft.appId, messageId, JSON.stringify({
    schema: '2.0', body: { elements: [{ tag: 'markdown', element_id: 'botmux_oncall_form_state', content }] },
  }));
  if (created) {
    const retired = await client.deleteMessage(draft.appId, messageId, {
      acceptWithdrawn: true,
      onRecallExpired: async () => {
        if (!owns()) return;
        try {
          await replaceWithStatus('已发起人工 Oncall，请从原回答卡进入。');
        } catch (error) {
          // Once both write windows have expired no retry can ever retire the
          // immutable form. Settle the durable cleanup instead of retrying
          // forever; a concurrently withdrawn form is already retired too.
          const unchangeable = oncallCardUnchangeable(error);
          if (unchangeable === 'expired') {
            logger.warn(`[oncall-group] Classification form ${messageId} is immutable after recall/edit expiry; settling cleanup`);
            return;
          }
          if (unchangeable === 'gone') return;
          throw error;
        }
      },
    });
    if (!retired) throw new Error('分类表单收起失败，请重试');
    return;
  }
  try {
    await replaceWithStatus(outcome === 'failed' ? '本次发起失败，请从原回答卡重新发起'
      : outcome === 'unknown' ? '建群结果待确认，系统正在核对结果，请从原回答卡查看进度，勿重复创建。'
        : draft.nativeEntry || draft.nativeFormLink ? '已收起本次表单入口；平台已提交的工单不受影响' : '已取消本次转人工');
  } catch (error) {
    // A concurrently retired or immutable form needs no further cleanup.
    const unchangeable = oncallCardUnchangeable(error);
    if (unchangeable) {
      logger.warn(`[oncall-group] Classification form ${messageId} is ${unchangeable}; settling ${outcome} cleanup`);
      return;
    }
    throw error;
  }
}

export function assertOncallFormCurrent(latest: OncallFormDraft): void {
  const groups = new OncallGroupStore(config.session.dataDir);
  const groupChatId = sourceGroupChatId(latest.source);
  const policy = getBot(latest.appId).config.oncallGroup;
  const currentRequest = groups.getRequest(latest.source);
  const ownPendingSubmission = Boolean(latest.submittingAttemptId
    && currentRequest?.attemptId === latest.submittingAttemptId
    && currentRequest.status === 'pending');
  if (!classifiedCardPolicy(policy, latest)
    || (latest.targetFingerprint && !sameOncallGroupTarget(latest.targetFingerprint, loadRouteTarget(latest.appId, policy, groupChatId)))
    || (latest.nativeEntry && !nativeFormPolicyMatches(policy, latest.nativeEntry.policyFingerprint, groupChatId))
    || (currentRequest && currentRequest.status !== 'failed' && !ownPendingSubmission)) {
    throw new Error('表单配置或请求状态已变更，请重新打开入口');
  }
}

/** Called only while the draft lock is held, including every SDK retry. */
export async function writeOncallFormDraft(latest: OncallFormDraft, _persist: () => void, owns: () => boolean = () => true): Promise<void> {
  const store = new OncallGroupStore(config.session.dataDir);
  const request = store.getRequest(latest.source);
  if (latest.closed) {
    const formRequest = request?.creation?.formId === latest.id ? request : undefined;
    const submittedForm = formRequest?.status === 'succeeded' || formRequest?.status === 'failed' || formRequest?.status === 'unknown'
      ? formRequest : undefined;
    if (submittedForm && submittedForm.formClosePending === false) return;
    const outcome = formRequest?.status === 'failed' ? 'failed'
      : formRequest?.status === 'unknown' ? 'unknown'
        : request?.status === 'succeeded' ? 'created' : 'cancelled';
    await closeOncallForm(latest, outcome, owns);
    if (submittedForm?.formClosePending && owns()) {
      store.finish(latest.source, { status: submittedForm.status, formClosePending: false }, submittedForm.attemptId);
    }
    return;
  }
  const beforeWrite = () => assertOncallFormCurrent(latest);
  beforeWrite();
  const client = await import('./client.js');
  const card = buildOncallFormCard(latest);
  if (!latest.messageId) throw new Error('分类卡片尚未发布');
  await client.updateMessage(latest.appId, latest.messageId, card, { beforeWrite });
}

/** A late ACK reads the current draft; it never replays a captured card. */
export async function refreshOncallFormCard(appId: string, draftId: string, owner: string): Promise<void> {
  await new OncallFormStore(config.session.dataDir).use(appId, draftId, owner, writeOncallFormDraft, { allowClosed: true });
}

export async function handleOncallFormAction(data: CardActionData, appId: string): Promise<any> {
  const owner = data.operator?.open_id;
  const value = data.action?.value as any;
  if (!owner?.startsWith('ou_') || typeof value?.draftId !== 'string') return oncallError(new Error('无法确认表单身份'));
  try {
    const forms = new OncallFormStore(config.session.dataDir);
    return await forms.use(appId, value.draftId, owner, async (draft, persist) => {
      const bot = getBot(appId).config;
      const store = new OncallGroupStore(config.session.dataDir);
      const source = draft.source;
      const hasPublishedMessage = typeof draft.messageId === 'string' && draft.messageId.length > 0;
      const contextChatId = data.context?.open_chat_id || data.open_chat_id;
      const contextMessageId = data.context?.open_message_id || data.open_message_id || data.message_id;
      if (source.privateIntake && (typeof contextChatId !== 'string' || contextChatId !== source.chatId
        || !hasPublishedMessage || typeof contextMessageId !== 'string' || contextMessageId !== draft.messageId
        || owner !== source.privateIntake.ownerOpenId)) {
        throw new Error('私聊表单来源不匹配');
      }
      if (typeof contextChatId !== 'string' || contextChatId !== source.chatId) {
        throw new Error('表单来源不匹配');
      }
      if (!hasPublishedMessage || typeof contextMessageId !== 'string' || contextMessageId !== draft.messageId) {
        throw new Error('请使用最新的分类卡片');
      }
      if (draft.visibility === 'private') {
        if (value.action === 'oncall_group_form_cancel') {
          const request = store.getRequest(source);
          if (request && request.status !== 'failed') {
            return { toast: { type: 'info', content: '建群请求已提交，请从原回答卡查看结果，勿重复创建' } };
          }
          draft.closed = true;
          clearFormSubmissionState(draft);
          delete draft.nativeSubmission;
          persist();
          return { toast: { type: 'info', content: draft.nativeEntry || draft.nativeFormLink ? '已收起本次入口，平台工单不受影响' : '已取消，尚未提交工单' } };
        }
        throw new Error('仅本人可见的临时表单已下线，请从原回答卡重新发起');
      }
      if (draft.closed) {
        const request = store.getRequest(source);
        if (request?.creation?.formId === draft.id && request.status !== 'succeeded') {
          return { toast: { type: 'info', content: request.status === 'failed'
            ? '本次发起失败，请从原回答卡重新发起' : '请求已受理，请从原回答卡查看进度' } };
        }
        const created = request?.status === 'succeeded';
        return {
          toast: { type: 'info', content: created ? '此会话已有人工群' : '本次转人工已取消' },
          afterAck: () => refreshOncallFormCard(appId, draft.id, owner),
        };
      }
      if (value.action === 'oncall_group_form_cancel') {
        const request = store.getRequest(source);
        if (request && request.status !== 'failed') {
          return { toast: { type: 'info', content: '建群请求已提交，请从原回答卡查看结果，勿重复创建' } };
        }
        // Re-arm before mutating the draft: if the request write fails, the
        // operation must leave the draft open rather than persist closed=true
        // while recovery no longer considers the request.
        if (request?.status === 'failed' && request.formClosePending === false
          && request.attemptId && request.creation?.formId === draft.id) {
          store.finish(source, { status: 'failed', formClosePending: true }, request.attemptId);
        }
        draft.closed = true;
        clearFormSubmissionState(draft);
        delete draft.nativeSubmission;
        persist();
        return {
          toast: { type: 'info', content: draft.nativeEntry || draft.nativeFormLink ? '已收起本次入口，平台工单不受影响' : '已取消，尚未提交工单' },
          afterAck: () => refreshOncallFormCard(appId, draft.id, owner),
        };
      }
      await assertPrivateOncallCardAccess(source, data.operator!);
      if (value.version !== draft.version) {
        if (Number.isSafeInteger(value.version) && value.version < draft.version && draft.messageId) {
          return {
            toast: { type: 'info', content: '已恢复当前分类选择，请基于最新卡片继续' },
            afterAck: () => refreshOncallFormCard(appId, draft.id, owner),
          };
        }
        throw new Error('请使用最新的分类卡片');
      }
      const route = readOncallRoutePolicy(appId, source);
      if (!classifiedCardPolicy(route.policy, draft)) throw new Error('转人工配置已变更，请重新打开入口');
      if (draft.targetFingerprint && !sameOncallGroupTarget(draft.targetFingerprint, loadRouteTarget(appId, route.policy, route.groupChatId))) {
        throw new Error('业务目标已变更，请取消旧表单后重新打开');
      }
      const old = store.getRequest(source);
      if (old && old.status !== 'failed') {
        await refreshOncallSessionCard(source);
        return { toast: { type: 'info', content: old.status === 'succeeded' ? '此会话已有人工群，请从结果卡进入'
          : old.status === 'pending' ? '正在发起人工 Oncall，请稍候，勿重复提交' : '已有请求待确认，请勿重复提交' } };
      }
      if (draft.nativeEntry) {
        return {
          toast: { type: 'info', content: '此分类已转由平台表单填写，请从当前卡片继续' },
          afterAck: () => refreshOncallFormCard(appId, draft.id, owner),
        };
      }
      const previousDraft = structuredClone(draft);
      let persisted = false;
      const saveDraft = () => {
        persisted = true;
        persist();
      };
      try {
        const action = value.action;
        const botmuxSubmit = action === 'oncall_group_form_botmux_submit';
        const option = typeof data.action?.option === 'string' ? data.action.option : undefined;
        let selectionChanged = false;
        let skipPrepareOnPriority = false;
        if (action === 'oncall_group_form_region') {
          if (typeof option !== 'string' || !getRegionCategories(draft, option)) throw new Error('问题区域已失效，请重新加载');
          selectionChanged = draft.region !== option;
          draft.region = option;
          if (selectionChanged) delete draft.typeId;
          delete draft.submitError;
        } else if (action === 'oncall_group_form_category') {
          const category = getRegionCategories(draft, draft.region)?.find(item => String(item.id) === option);
          if (!category || category.type_action !== 'create_chat') throw new Error('此分类不是人工提单渠道，请使用原生侧栏');
          selectionChanged = draft.typeId !== category.id;
          draft.typeId = category.id;
          delete draft.submitError;
        } else if (action === 'oncall_group_form_priority') {
          if (!['P2', 'P1', 'P0'].includes(option ?? '')) throw new Error('问题等级无效');
          draft.priority = option as OncallFormDraft['priority'];
          delete draft.submitError;
          // Inline Botmux fields depend on category, not priority; preserve user input without refetching workflow.
          skipPrepareOnPriority = Boolean(draft.botmuxFields?.length && !draft.nativeFormLink
            && route.effectivePolicy?.customFormMode === 'botmux');
        } else if (action === 'oncall_group_form_submit' || botmuxSubmit) {
          if (!draft.typeId || !draft.region) throw new Error('请完成问题区域和分类选择');
          // Fail fast on local card validation before any external RPC so feedback stays inside the 2.5s ACK budget.
          if (botmuxSubmit && draft.botmuxFields?.length && route.effectivePolicy?.customFormMode === 'botmux') {
            serializeBotmuxOncallForm(draft.botmuxFields, data.action?.form_value);
          }
          const deployment = readOncallDeploymentEnv();
          const target = loadRouteTarget(appId, route.policy, route.groupChatId, deployment);
          const secret = deployment.ONCALL_SERVICE_SECRET?.trim() ?? '';
          const username = draft.oncallUsername ?? await resolveOncallUsername(appId, data.operator, target, deployment);
          const cachedCategory = getRegionCategories(draft, draft.region)?.find(item => item.id === draft.typeId);
          const preloadSnapshot = botmuxSubmit && route.effectivePolicy?.customFormMode === 'botmux';
          const snapshotPromise = preloadSnapshot
            ? snapshotOncallConversation(source).then(
              result => ({ ok: true as const, result }),
              error => ({ ok: false as const, error }),
            )
            : undefined;
          const selection = await validateOncallSelection(target, secret, username, draft.region, draft.typeId, fetch, cachedCategory);
          // Selection may have loaded while another process claimed this question.
          const currentRoute = readOncallRoutePolicy(appId, source);
          if (!classifiedCardPolicy(currentRoute.policy, draft)
            || !sameOncallGroupTarget(loadRouteTarget(appId, currentRoute.policy, route.groupChatId), target)) {
            throw new Error('配置已变更，请重新打开表单');
          }
          const { fields, reason } = selectedBotmuxForm(currentRoute.effectivePolicy, draft, selection.workflow);
          let description = source.privateIntake ? PRIVATE_ONCALL_DESCRIPTION : draft.description;
          let workflowConfig: string | undefined;
          if (botmuxSubmit) {
            if ((!source.privateIntake && !fields) || (source.privateIntake && selection.requiresNativeForm && !fields)
              || !botmuxOncallFieldsStructureEqual(fields, draft.botmuxFields)) {
              await prepareOncallFormSelection(draft, username);
              draft.formVersion = (draft.formVersion ?? draft.version) + 1;
              clearFormSubmissionState(draft);
              draft.version++;
              saveDraft();
              return {
                toast: { type: 'warning', content: '表单配置已变更，请按当前卡片重新提交' },
                afterAck: () => refreshOncallFormCard(appId, draft.id, owner),
              };
            }
            if (source.privateIntake) {
              // Older cards offered a separate summary. Honor it when supplied.
              const summary = data.action?.form_value?.oncall_private_summary;
              if (typeof summary === 'string' && summary.trim()) description = summary.trim();
            }
            if (fields) workflowConfig = serializeBotmuxOncallForm(fields, data.action?.form_value);
          } else if (fields) {
            const request = store.getRequest(source);
            if (request && request.status !== 'failed') {
              return { toast: { type: 'info', content: '此会话已有请求，请从结果卡继续' } };
            }
            if (!draft.oncallUsername) draft.oncallUsername = username;
            draft.botmuxFields = fields;
            delete draft.nativeFormLink;
            delete draft.nativeFormReason;
            draft.formVersion = (draft.formVersion ?? draft.version) + 1;
            clearFormSubmissionState(draft);
            draft.version++;
            saveDraft();
            return {
              toast: { type: 'info', content: '请在当前卡片补充信息后提交' },
              afterAck: () => refreshOncallFormCard(appId, draft.id, owner),
            };
          } else if (selection.requiresNativeForm) {
            const policyFingerprint = nativeFormPolicyFingerprint(currentRoute.policy, route.groupChatId)!;
            const publicBase = publicReverseProxyBaseUrl();
            const nativeLink = await createNativeOncallLink(
              target,
              secret,
              '',
              await nativeQuestionDescription(draft),
              bot.brand,
              fetch,
              { region: draft.region, typeId: selection.id, priority: draft.priority, formId: nativeSelectionMarker(draft, selection.id, username, policyFingerprint, publicBase) },
            );
            assertOncallRouteUnchanged(appId, route.groupChatId, currentRoute.policySnapshot, JSON.stringify(target), '配置已变更，请重新打开表单');
            const concurrentRequest = store.getRequest(source);
            if (concurrentRequest && concurrentRequest.status !== 'failed') {
              return { toast: { type: 'info', content: '此会话已有请求，请从结果卡继续' } };
            }
            const parsedLink = parseNativeFormLink(nativeLink);
            draft.oncallUsername = username;
            const href = recordNativeSubmissionAttempt(draft, nativeLink, {
              sourceLocation: parsedLink.sourceLocation,
              username,
              preparedAtMs: Date.now(),
              policyFingerprint,
              forwardMode: currentRoute.effectivePolicy?.forwardMode ?? 'individual',
              typeId: selection.id,
              region: draft.region,
            }, publicBase, parsedLink.fullPageUrl);
            draft.nativeEntry = { href, categoryName: selection.name, policyFingerprint };
            if (reason) draft.nativeFormReason = reason;
            else delete draft.nativeFormReason;
            clearFormSubmissionState(draft);
            draft.targetFingerprint = oncallGroupTargetFingerprint(target);
            draft.version++;
            saveDraft();
            return {
              toast: { type: 'info', content: '请从当前分类卡打开人工 Oncall 表单，补充信息并提交' },
              afterAck: () => refreshOncallFormCard(appId, draft.id, owner),
            };
          }
          const withdrawAfterAck = botmuxSubmit || !!source.privateIntake;
          let snapshot: Awaited<ReturnType<typeof snapshotOncallConversation>>;
          if (snapshotPromise) {
            const settled = await snapshotPromise;
            if (!settled.ok) throw settled.error;
            snapshot = settled.result;
          } else {
            snapshot = await snapshotOncallConversation(source);
          }
          await assertPrivateOncallCardAccess(source, data.operator!);
          assertOncallRouteUnchanged(appId, route.groupChatId, currentRoute.policySnapshot, JSON.stringify(target), '配置已变更，请重新打开表单');
          if (!store.claim(source, owner, snapshot, { target, username, region: draft.region, typeId: draft.typeId, formId: draft.id })) {
            return { toast: { type: 'info', content: '此会话已有请求，请勿重复提交' } };
          }
          const attemptId = store.getRequest(source)?.attemptId;
          const creation = createOncallGroup(
            target,
            secret,
            username,
            description,
            fetch,
            { region: draft.region, typeId: selection.id, priority: draft.priority, workflowConfig },
            attemptId,
          ).then(result => {
            if (store.getRequest(source)?.status !== 'succeeded') {
              store.finish(source, { status: 'succeeded', ...result, formClosePending: true }, attemptId);
            }
          }, error => {
            // Persist the platform outcome even if the post-ACK UI work cannot run.
            const request = store.getRequest(source);
            logOncallCreationFailure(error, request?.submittedAtMs);
            if (request?.status !== 'succeeded') store.finish(source, {
              status: error instanceof OncallGroupApiError && !error.uncertain ? 'failed' : 'unknown',
              ...(withdrawAfterAck ? { cardRefreshPending: true, formClosePending: true } : {}),
            }, attemptId);
            throw error;
          });
          if (!withdrawAfterAck) {
            try {
              await creation;
              if (!draft.oncallUsername) draft.oncallUsername = username;
              draft.closed = true;
              clearFormSubmissionState(draft);
              saveDraft();
              await settleCreatedOncallHandoff(source, { refreshBeforeForward: true });
              return {
                toast: handoffOutcomeToast(store.getRequest(source)),
                afterAck: () => refreshOncallFormCard(appId, draft.id, owner),
              };
            } catch (error) {
              await refreshOncallSessionCard(source).catch(() => {});
              throw error;
            }
          }
          // Keep the form open in a disabled submitting state until createOncallGroup settles.
          // Never withdraw early or hold the draft file lock across network I/O.
          if (!draft.oncallUsername) draft.oncallUsername = username;
          draft.formVersion ??= draft.version;
          draft.submittingAttemptId = attemptId;
          delete draft.submitError;
          if (botmuxSubmit && fields) draft.formValues = extractBotmuxOncallFormValues(fields, data.action?.form_value);
          else delete draft.formValues;
          saveDraft();
          void creation.catch(() => {});
          const draftId = draft.id;
          return {
            toast: { type: 'info', content: '正在发起人工 Oncall，请稍候…' },
            afterAck: async () => {
              const initial = store.getRequest(source);
              if (!initial || initial.attemptId !== attemptId || (initial.status === 'succeeded' && initial.formClosePending === false)) return;
              const pendingCard = initial.status === 'pending'
                ? refreshOncallSessionCard(source, { prepareInvite: false }).catch(() => {})
                : Promise.resolve();
              if (initial.status === 'pending') {
                await forms.use(appId, draftId, owner, async (current, save) => {
                  const request = store.getRequest(source);
                  if (!request || request.attemptId !== attemptId || request.status !== 'pending' || current.closed) return;
                  await writeOncallFormDraft(current, save);
                }, { allowClosed: true, allowExpired: true }).catch(() => {});
              }

              let createError: unknown;
              let succeeded = false;
              try {
                await creation;
                succeeded = true;
              } catch (error) {
                createError = error;
              }
              await pendingCard;

              const latest = store.getRequest(source);
              if (latest?.attemptId !== attemptId) return;

              if (succeeded) {
                let formRetired = false;
                await forms.use(appId, draftId, owner, async (current, save) => {
                  const request = store.getRequest(source);
                  if (!request || request.attemptId !== attemptId || request.status !== 'succeeded' || request.formClosePending === false) return;
                  current.closed = true;
                  clearFormSubmissionState(current);
                  save();
                  await closeOncallForm(current, 'created');
                  store.finish(source, { status: 'succeeded', formClosePending: false }, attemptId);
                  formRetired = true;
                }, { allowClosed: true, allowExpired: true }).catch(err => {
                  logger.warn(`[oncall-group] Form retirement after creation deferred to recovery: ${err}`);
                });
                await settleCreatedOncallHandoff(source, { refreshBeforeForward: !formRetired });
                return;
              }

              await refreshOncallSessionCard(source, { prepareInvite: false }).catch(() => {});
              const failureMessage = formatOncallSubmitFailureMessage(createError);
              await forms.use(appId, draftId, owner, async (current, save) => {
                const request = store.getRequest(source);
                if (!request || request.attemptId !== attemptId || request.status === 'succeeded') return;
                if (request.status === 'failed') {
                  if (current.closed) {
                    if (request.formClosePending) {
                      try {
                        await closeOncallForm(current, 'failed');
                        store.finish(source, { status: 'failed', formClosePending: false }, attemptId);
                      } catch { /* leave formClosePending true for recovery */ }
                    }
                    return;
                  }
                  if (current.submittingAttemptId !== attemptId) {
                    if (request.formClosePending) {
                      // The user has moved to another selection. Publish that
                      // current draft without writing attempt A's stale error;
                      // keep the close marker until the card update succeeds.
                      try {
                        await writeOncallFormDraft(current, save);
                        store.finish(source, { status: 'failed', formClosePending: false }, attemptId);
                      } catch {
                        /* Leave formClosePending true for recovery. */
                      }
                    }
                    return;
                  }
                  current.formVersion ??= current.version;
                  delete current.submittingAttemptId;
                  current.submitError = failureMessage;
                  save();
                  try {
                    await writeOncallFormDraft(current, save);
                    store.finish(source, { status: 'failed', formClosePending: false }, attemptId);
                  } catch (patchError) {
                    if (oncallCardUnchangeable(patchError)) {
                      current.closed = true;
                      clearFormSubmissionState(current, { keepSubmitError: true });
                      save();
                      store.finish(source, { status: 'failed', formClosePending: false }, attemptId);
                    }
                  }
                  return;
                }
                if (request.status === 'unknown') {
                  if (current.closed && !request.formClosePending) return;
                  current.closed = true;
                  clearFormSubmissionState(current);
                  save();
                  try {
                    await closeOncallForm(current, 'unknown');
                    store.finish(source, { status: 'unknown', formClosePending: false }, attemptId);
                  } catch { /* leave formClosePending true for recovery */ }
                }
              }, { allowClosed: true, allowExpired: true }).catch(() => {});
              throw createError;
            },
          };
        // Previously delivered forms still have a back button. Refresh them into the linked layout.
        } else if (action !== 'oncall_group_form_back' || !draft.botmuxFields) throw new Error('未知表单操作');
        if (!skipPrepareOnPriority) {
          await prepareOncallFormSelection(draft, draft.oncallUsername, async () => {
            const deployment = readOncallDeploymentEnv();
            const target = loadRouteTarget(appId, getBot(appId).config.oncallGroup, route.groupChatId, deployment);
            return resolveOncallUsername(appId, data.operator, target, deployment);
          });
          if (selectionChanged || !botmuxOncallFieldsStructureEqual(previousDraft.botmuxFields, draft.botmuxFields)) {
            draft.formVersion = (draft.formVersion ?? draft.version) + 1;
            delete draft.formValues;
          } else {
            draft.formVersion ??= draft.version;
          }
        } else {
          draft.formVersion ??= draft.version;
        }
        delete draft.submittingAttemptId;
        draft.version++;
        saveDraft();
        // Lark applies callback completion after PATCH and can restore the old card.
        // Persist first; the dispatcher publishes this card after acknowledging.
        return {
          toast: { type: 'info', content: '已更新分类选择' },
          afterAck: () => refreshOncallFormCard(appId, draft.id, owner),
        };
      } finally {
        if (!persisted) restoreDraft(draft, previousDraft);
      }
    }, { allowClosed: true });
  } catch (error) { return oncallError(error); }
}
