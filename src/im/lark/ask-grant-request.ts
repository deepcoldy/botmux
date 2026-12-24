/**
 * 无权限者点 `botmux ask` 卡片按钮时，弹授权申请卡给 owner（复用对话路径那套授权卡）。
 *
 * 与「对话弹授权卡」（event-dispatcher 的 maybeSendGrantRequestCard，入口 A）的关系：
 * 卡片、pending/nonce 表、owner 处置分支、落库全部复用，**唯一区别是不重放**——
 *
 *   对话路径：openPending 挂上触发消息（messageData），owner 授权后 replayGrantedMessage
 *             重放那条消息，用户无需再 @ 一遍。
 *   ask 路径：故意不挂 messageData（getPendingMessage → undefined → 不触发重放），
 *             因为「点按钮」不是一条可重放的消息：ask 的答案取决于点的是哪个选项，
 *             daemon 侧无从代替用户决定。所以授权通过后**仍需用户再点一次**按钮。
 *             ask 在此期间保持 pending（broker 对 unauthorized 不改状态），再点即生效。
 *
 * ACK 预算：card.action.trigger 只有 3s（botmux 用 2500ms 抢答，见 event-dispatcher
 * 的 CARD_ACTION_ACK_TIMEOUT_MS），超时飞书会自己弹「未在线/超时未响应」盖掉我们的
 * toast。所以本模块**同步决策、异步发卡**：判定（配置/owner/节流）和 openPending 都是
 * 同步操作（至多一次 grant-pending 小文件读写），取名字 + 发卡走 fire-and-forget，调用方
 * 拿到结论立刻 ACK。卡发出去后 markPendingDelivered，授权卡才扛得过 daemon 重启。
 */
import { getBot, getOwnerOpenId } from '../../bot-registry.js';
import { config } from '../../config.js';
import { localeForBot } from '../../i18n/index.js';
import {
  DEFAULT_GRANT_DURATION_MS,
  DEFAULT_GRANT_QUOTA,
} from '../../services/grant-policy.js';
import { listObservedBots } from '../../services/observed-bots-store.js';
import { logger } from '../../utils/logger.js';
import { buildGrantCard } from './card-builder.js';
import { getChatName, getUserProfile, findChatUserMember, replyMessage, sendMessage, sendUserMessage } from './client.js';
import { normalizeGrantTargetName } from './grant-target.js';
import {
  beginGrantRequestPreparation,
  finishGrantRequestPreparation,
  openPendingMultiIfCurrent,
  clearPending,
  checkNonce,
  markPendingDelivered,
  openPending,
  releaseOwnerDmSlot,
  throttleReason,
  tryReserveOwnerDmSlot,
  type GrantRequestPreparation,
} from './grant-pending.js';
import { resolveGrantApprover, resolveGrantRequestRoute } from './grant-owner.js';
import { evaluateTalk } from './event-dispatcher.js';

/** 本次升级的结论。调用方据此选 toast 文案。 */
export type AskGrantRequestOutcome =
  /** 已开卡并在后台发送 → 告诉点击者「已申请授权，通过后再点一次」。 */
  | 'sent'
  /** 该 (bot, chat, 点击者) 已有未处置的申请 → 让他等 owner 处理。 */
  | 'pending'
  /** owner 已经拒绝过，还在 10 分钟冷却期内 → 必须跟 pending 分开说，
   *  否则会把「已被拒绝」说成「等 owner 处理」（pi review F1）。 */
  | 'denied'
  /** 发不了（未配 owner 的开放模式 / bot 关了 autoGrantRequestCards / bot 未注册）
   *  → 调用方回落到原本的「你没有权限回答这个 ask」。 */
  | 'unavailable';

/** ask 卡片定位所需的最小字段（取自 PendingAsk 快照）。 */
export interface AskGrantRequestTarget {
  larkAppId: string;
  chatId: string;
  /** ask 卡片自身的 message_id：授权卡回复到它下面，跟问题贴在一起。 */
  cardMessageId?: string;
  /** thread-scope 时为话题根 `om_`；chat-scope 时为 null。决定是否 reply_in_thread。 */
  rootMessageId: string | null;
  /** 来源会话类型。p2p 的 ask 授权过期后再次点击仍可达本路径，必须按 p2p 直投 owner DM
   *  （dm_p2p），不能走群成员查询——查询失败会回落成发回申请人私聊的不可操作死卡。 */
  chatType?: 'group' | 'p2p';
}

export interface AskGrantRequestDeps {
  getOwnerOpenId?: typeof getOwnerOpenId;
  throttleReason?: typeof throttleReason;
  openPending?: typeof openPending;
  clearPending?: typeof clearPending;
  markPendingDelivered?: typeof markPendingDelivered;
  /** 读 bot 配置（额度/有效期默认值 + autoGrantRequestCards / grantRequestToOwnerDm 开关）。 */
  getBotConfig?: (larkAppId: string) => {
    autoGrantRequestCards?: boolean;
    grantRequestToOwnerDm?: boolean;
    messageQuota?: { defaultLimit?: number };
    grantDefaultDurationMs?: number;
  };
  /** 展示名解析（异步，不在 ACK 路径上）。 */
  resolveTargetName?: (larkAppId: string, chatId: string, openId: string) => Promise<string | undefined>;
  /** 实际投递授权卡到原会话（异步，不在 ACK 路径上）。 */
  deliverCard?: (target: AskGrantRequestTarget, cardJson: string) => Promise<void>;
  /** 群内审批人解析（异步，不在 ACK 路径上；grantRequestToOwnerDm 关闭时使用）。 */
  resolveGrantApprover?: typeof resolveGrantApprover;
  /** 投递路线解析（异步，不在 ACK 路径上；grantRequestToOwnerDm 开启时使用）。 */
  resolveGrantRequestRoute?: typeof resolveGrantRequestRoute;
  /** 实际投递授权卡到管理员私聊（异步，不在 ACK 路径上；dm_group 转投时使用）。 */
  deliverCardToOwnerDm?: (larkAppId: string, approverOpenId: string, cardJson: string) => Promise<void>;
  /** 来源群名查询（dm_group 转投时展示在私聊卡片里）。 */
  getChatName?: (larkAppId: string, chatId: string) => Promise<string | null>;
  /** talk 判定（黑名单否决用）。可注入：既有测试未注册真实 bot，注入假谓词即可，
   *  不必为这条短路把整套 bot registry 拉进测试。生产缺省走 evaluateTalk 真源。 */
  evaluateTalk?: (
    larkAppId: string,
    chatId: string | undefined,
    openId: string | undefined,
  ) => { allowed: boolean; reason: string };
}

/**
 * 同步决定要不要为这个点击者申请授权，并（若要）在后台把授权卡发出去。
 *
 * 返回值只反映**同步**判定；发卡失败会在后台 clearPending，让点击者下次再点能重试
 * （与对话路径发卡失败的处理一致，避免被节流永久压死、owner 永远看不到卡）。
 */
export function requestGrantForAskClicker(
  ask: AskGrantRequestTarget,
  clickerOpenId: string,
  deps: AskGrantRequestDeps = {},
): AskGrantRequestOutcome {
  const ownerOf = deps.getOwnerOpenId ?? getOwnerOpenId;
  const reasonOf = deps.throttleReason ?? throttleReason;
  const open = deps.openPending ?? openPending;
  const clear = deps.clearPending ?? clearPending;
  const markDelivered = deps.markPendingDelivered ?? markPendingDelivered;
  const readConfig = deps.getBotConfig ?? ((appId: string) => getBot(appId).config);
  const resolveName = deps.resolveTargetName ?? defaultResolveTargetName;
  const deliver = deps.deliverCard ?? defaultDeliverCard;
  const approverResolver = deps.resolveGrantApprover ?? resolveGrantApprover;
  const routeResolver = deps.resolveGrantRequestRoute ?? resolveGrantRequestRoute;
  const deliverToOwnerDm = deps.deliverCardToOwnerDm ?? defaultDeliverCardToOwnerDm;
  const chatNameOf = deps.getChatName ?? getChatName;
  const evaluateTalkOf = deps.evaluateTalk ?? evaluateTalk;

  const { larkAppId, chatId } = ask;
  let preparation: GrantRequestPreparation | undefined;
  try {
    const botConfig = readConfig(larkAppId);
    // 与对话路径同一个开关：owner 关了就一律不弹卡。
    if (botConfig.autoGrantRequestCards === false) return 'unavailable';
    const owner = ownerOf(larkAppId);
    // 开放模式（没配 owner）没人能处置这张卡 —— 不发，回落原 toast。
    if (!owner) return 'unavailable';
    // 黑名单点击者静默：不弹授权卡、不开 pending（P1c），对外与「发不了」同款。
    // best-effort：evaluateTalk 抛错（如测试/边缘场景 bot 未注册）绝不能把整个
    // ask 点击链路打成 unavailable——黑名单只是「少发一张卡」的增量抑制，
    // 真正的 talk 闸门在别处权威判定。
    let blocked = false;
    try {
      blocked = evaluateTalkOf(larkAppId, chatId, clickerOpenId).reason === 'blocked';
    } catch (err) {
      logger.debug(`ask grant blocked-check skipped: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (blocked) return 'unavailable';
    // 节流原因要如实透出：owner 已拒绝（denied 冷却）不能说成「等 owner 处理」。
    const throttled = reasonOf(larkAppId, chatId, clickerOpenId);
    if (throttled) return throttled;

    const quota = botConfig.messageQuota?.defaultLimit ?? DEFAULT_GRANT_QUOTA;
    const durationMs = botConfig.grantDefaultDurationMs ?? DEFAULT_GRANT_DURATION_MS;
    // 第 5 个参数 messageData 故意留空：授权通过后不重放，用户再点一次按钮即可（见文件头）。
    // 生产路径在后台交付完成前保持代次活跃；注入 openPending 的纯测试保持原依赖边界。
    if (!deps.openPending) preparation = beginGrantRequestPreparation(larkAppId, chatId, [clickerOpenId]);
    const nonce = preparation
      ? openPendingMultiIfCurrent(preparation, quota, undefined, durationMs)
      : open(larkAppId, chatId, clickerOpenId, quota, undefined, durationMs);
    if (!nonce) {
      if (preparation) finishGrantRequestPreparation(preparation);
      preparation = undefined;
      return 'pending';
    }

    const forwardToOwnerDm = botConfig.grantRequestToOwnerDm === true;
    // 旧快照可能没有 chatType，缺省按群聊处理（与本功能上线前的行为一致）。
    const chatType: 'group' | 'p2p' = ask.chatType === 'p2p' ? 'p2p' : 'group';

    // 取名字 + 发卡都不在 ACK 路径上：失败只回滚 pending，不影响本次 toast。
    void (async () => {
      let reservedOwnerDm: { approver: string; reservedAt: number } | undefined;
      try {
        const [name, route] = await Promise.all([
          resolveName(larkAppId, chatId, clickerOpenId),
          forwardToOwnerDm
            ? routeResolver(larkAppId, chatId, chatType).catch(() => undefined)
            : approverResolver(larkAppId, chatId)
              .then(approver => (approver ? { approver, delivery: 'in_chat' as const } : undefined))
              .catch(() => undefined),
        ]);
        const approver = route?.approver ?? owner;
        const target = {
          openId: clickerOpenId,
          // 卡片点击操作人是飞书已验明的真人；即使 contact 41050，也不能在回调时降成 bot。
          name: normalizeGrantTargetName(name, clickerOpenId),
          identity: 'human' as const,
        };
        // 异步准备可能已被较新申请替换；交付前拒绝陈旧 nonce，且不能误清新卡。
        if (preparation && !checkNonce(larkAppId, chatId, clickerOpenId, nonce)) return;

        if (route?.delivery === 'dm') {
          const reservedAt = Date.now();
          if (!tryReserveOwnerDmSlot(larkAppId, approver, reservedAt)) {
            logger.info(`[grant:${larkAppId}] owner DM request-card cap reached; not forwarding ask grant request from ${clickerOpenId.substring(0, 12)} in ${chatId.substring(0, 12)}`);
            clear(larkAppId, chatId, clickerOpenId, nonce);
            return;
          }
          reservedOwnerDm = { approver, reservedAt };
          // p2p 来源用 dm_p2p 文案且不需要群名；只有群转投才查群名（查不到用 chatId 缩略占位）。
          const dmDelivery: 'dm_p2p' | 'dm_group' = chatType === 'p2p' ? 'dm_p2p' : 'dm_group';
          const chatName = chatType === 'p2p'
            ? undefined
            : ((await chatNameOf(larkAppId, chatId).catch(() => null)) ?? `${chatId.slice(0, 10)}…`);
          if (preparation && !checkNonce(larkAppId, chatId, clickerOpenId, nonce)) {
            releaseOwnerDmSlot(larkAppId, approver, reservedAt);
            reservedOwnerDm = undefined;
            return;
          }
          const cardJson = buildGrantCard(
            {
              ownerOpenId: approver,
              targets: [target],
              chatId,
              nonce,
              mode: 'request',
              quota,
              durationMs,
              delivery: dmDelivery,
              ...(chatName ? { chatName } : {}),
            },
            localeForBot(larkAppId),
          );
          await deliverToOwnerDm(larkAppId, approver, cardJson);
          reservedOwnerDm = undefined;
          logger.info(`[grant:${larkAppId}] ask request card forwarded to approver DM (${dmDelivery}) for ${clickerOpenId.substring(0, 12)} in ${chatId.substring(0, 12)}`);
        } else {
          const cardJson = buildGrantCard(
            {
              ownerOpenId: approver,
              targets: [target],
              chatId,
              nonce,
              mode: 'request',
              quota,
              durationMs,
            },
            localeForBot(larkAppId),
          );
          await deliver(ask, cardJson);
        }
      } catch (err) {
        if (reservedOwnerDm) {
          releaseOwnerDmSlot(larkAppId, reservedOwnerDm.approver, reservedOwnerDm.reservedAt);
        }
        clear(larkAppId, chatId, clickerOpenId, nonce);
        logger.debug(`ask grant request card send failed: ${err}`);
        return;
      }
      markDelivered(larkAppId, chatId, [clickerOpenId], nonce);
    })().finally(() => {
      if (preparation) finishGrantRequestPreparation(preparation);
    });

    return 'sent';
  } catch (err) {
    if (preparation) finishGrantRequestPreparation(preparation);
    // bot 未注册（getBot 抛）等异常一律降级：ask 点击链路绝不能因为升级授权而挂掉。
    logger.debug(`ask grant request skipped: ${err}`);
    return 'unavailable';
  }
}

/** 名字优先级：observed-bots → 通讯录 → 群成员。卡片回调没有 mentions；
 *  点击者必为真人，所以所有来源都失败时返回 undefined，让申请卡用原生 <at>，不再生成 masked 假名。 */
export async function defaultResolveTargetName(
  larkAppId: string,
  chatId: string,
  openId: string,
  deps: {
    getUserProfile?: typeof getUserProfile;
    findChatUserMember?: typeof findChatUserMember;
    listObservedBots?: typeof listObservedBots;
  } = {},
): Promise<string | undefined> {
  const listObserved = deps.listObservedBots ?? listObservedBots;
  const getProfile = deps.getUserProfile ?? getUserProfile;
  const findMember = deps.findChatUserMember ?? findChatUserMember;
  const observedName = listObserved(config.session.dataDir, larkAppId, chatId)
    .find(b => b.openId === openId)?.name;
  const normalizedObserved = normalizeGrantTargetName(observedName, openId);
  if (normalizedObserved) return normalizedObserved;
  const profileName = (await getProfile(larkAppId, openId).catch(() => null))?.name;
  const normalizedProfile = normalizeGrantTargetName(profileName, openId);
  if (normalizedProfile) return normalizedProfile;
  const member = await findMember(larkAppId, chatId, openId).catch(() => null);
  return normalizeGrantTargetName(member?.name, openId);
}

/** 把授权卡贴到 ask 卡片下面：thread-scope 走 reply_in_thread 留在话题里，
 *  chat-scope 引用回复 ask 卡片，都拿不到锚点时退回群里直发。 */
async function defaultDeliverCard(ask: AskGrantRequestTarget, cardJson: string): Promise<void> {
  // rootMessageId 在 chat-scope 下其实是 chat_id（oc_）而非 message_id，按前缀判真话题。
  const inThread = typeof ask.rootMessageId === 'string' && ask.rootMessageId.startsWith('om_');
  const anchor = ask.cardMessageId?.startsWith('om_')
    ? ask.cardMessageId
    : (inThread ? ask.rootMessageId! : undefined);
  if (anchor) {
    await replyMessage(ask.larkAppId, anchor, cardJson, 'interactive', inThread);
    return;
  }
  await sendMessage(ask.larkAppId, ask.chatId, cardJson, 'interactive');
}

async function defaultDeliverCardToOwnerDm(
  larkAppId: string,
  approverOpenId: string,
  cardJson: string,
): Promise<void> {
  await sendUserMessage(larkAppId, approverOpenId, cardJson, 'interactive');
}
