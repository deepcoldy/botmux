import type { SubstituteOwnerTurnPolicy } from '../types.js';
import { readGlobalConfig } from '../global-config.js';
import { getBot } from '../bot-registry.js';
import { logger } from '../utils/logger.js';
import { DEFAULT_PROGRESS_REMINDER_SEC, validProgressReminderSec } from './personal-substitute-config.js';
import { personalReplyPolicy } from './personal-substitute-signature.js';
import { matchesPersonalPeer, personalBridgeAudience } from './personal-substitute-reply-plan.js';
import type { SubstituteOwnerFinalInput } from './substitute-owner-reply.js';

export function reminderEligible(policy?: SubstituteOwnerTurnPolicy): boolean {
  const source = policy?.personalBridge?.source;
  const owner = policy?.personalOwner;
  const audience = source ? personalBridgeAudience(source, true) : undefined;
  if (!policy?.personal || policy.transport !== 'platform' || !owner?.openId || !owner.unionId
      || !source || !audience || (!source.prefixedRequest && source.nativeP2p !== true
        && !(source.unprefixedRequest && audience === 'internal'))
      || !source.replyTarget || !source.chatId || !source.senderOpenId) return false;
  if (source.nativeP2p === true) {
    if (audience !== 'internal' || source.chatType !== 'p2p' || source.chatMode !== 'direct') return false;
    if (!source.p2pPeer) return source.senderOpenId !== owner.openId;
    const allowOwnerInColleagueChat = source.prefixedRequest === true
      && !source.ownerSelfChat
      && source.senderOpenId === owner.openId;
    return matchesPersonalPeer(source.p2pPeer, source.chatId, source.senderOpenId, owner.openId, !!source.ownerSelfChat, {
      external: false,
      allowOwnerInColleagueChat,
    });
  }
  if (source.chatType === 'group') return audience === 'internal' && !source.ownerSelfChat && !source.p2pPeer;
  if (source.ownerSelfChat && source.senderOpenId === owner.openId && !source.p2pPeer) return audience === 'internal';
  return matchesPersonalPeer(source.p2pPeer, source.chatId, source.senderOpenId, owner.openId, !!source.ownerSelfChat, {
    external: audience === 'external', allowExternal: true,
  });
}

type Execution = {
  appId: string;
  chatId: string;
  sessionId: string;
  turnId: string;
  ownerPolicy?: SubstituteOwnerTurnPolicy;
  startedAtMs: number;
  current(): boolean;
  signal?: AbortSignal;
};

type Notice = {
  timer?: ReturnType<typeof setTimeout>;
  state: 'waiting' | 'inflight' | 'sent' | 'stopped';
  sessionId: string;
  release(): void;
};

const key = (app: string, chat: string, trigger: string) => JSON.stringify([app, chat, trigger]);
const liveGlobal = () => readGlobalConfig({ fresh: true, strict: true });

/** An execution-owned, one-shot notification. Neither a worker output nor
 * an approval task. Retirement never aborts an already issued provider POST:
 * it must still be able to record its receipt, independently of the final. */
export class PersonalSubstituteReminders {
  private readonly active = new Map<string, Notice>();

  constructor(
    private readonly send: (input: SubstituteOwnerFinalInput) => Promise<unknown>,
    private readonly global: () => SubstituteOwnerFinalInput['global'] = liveGlobal,
    private readonly bot: (id: string) => SubstituteOwnerFinalInput['bot'] = id => getBot(id).config,
    private readonly clock = {
      now: () => Date.now(),
      schedule: (fn: () => void, ms: number) => setTimeout(fn, ms),
      cancel: (handle: ReturnType<typeof setTimeout>) => clearTimeout(handle),
    },
  ) {}

  begin(execution: Execution): void {
    const { appId, chatId, turnId, ownerPolicy, startedAtMs, signal } = execution;
    const source = ownerPolicy?.personalBridge?.source;
    if (!reminderEligible(ownerPolicy) || !source?.replyTarget || source.messageId !== turnId
        || source.chatId !== chatId || signal?.aborted || !Number.isFinite(startedAtMs)) return;
    const id = key(appId, chatId, turnId);
    if (this.active.has(id)) return;
    try {
      const sec = this.global().personalSubstitute?.progressReminderSec ?? DEFAULT_PROGRESS_REMINDER_SEC;
      if (!validProgressReminderSec(sec) || !sec) return;
      const target = source.replyTarget;
      const stop = () => this.end(appId, chatId, turnId);
      const notice: Notice = {
        state: 'waiting', sessionId: execution.sessionId, release: () => signal?.removeEventListener('abort', stop),
      };
      const assertCurrent = () => {
        if (this.active.get(id) !== notice || notice.state !== 'inflight' || signal?.aborted || !execution.current()) {
          throw new Error('reminder_inactive');
        }
      };
      const notify = async (elapsed: number) => {
        notice.state = 'inflight';
        assertCurrent();
        const minutes = Math.max(1, Math.round(elapsed / 60_000));
        const text = `还在深入排查中（已耗时约 ${minutes} 分钟），涉及链路和信息较多，查完后第一时间同步结论。`;
        await this.send({
          bot: this.bot(appId), global: this.global(), readLiveGlobal: this.global, chatId,
          sessionId: execution.sessionId, target, text, phase: 'reminder', clientRequestId: turnId,
          ownerPolicy: personalReplyPolicy(ownerPolicy, { usage: { context: null, tokens: null } }, elapsed),
          assertCurrent,
        });
        if (this.active.get(id) === notice) notice.state = 'sent';
      };
      const arm = (delay: number) => {
        notice.timer = this.clock.schedule(() => {
          if (notice.state !== 'waiting') return;
          const elapsed = this.clock.now() - startedAtMs;
          // A timer may wake a millisecond early. Only an unexpired timer
          // can be rescheduled. Once dispatch begins there is no retry.
          if (elapsed < sec * 1000) return arm(sec * 1000 - elapsed);
          void notify(elapsed).catch(() => {
            // No user data, tool output or credential errors in diagnostics.
            logger.warn('[personal-substitute] progress reminder skipped or failed, no retry');
          });
        }, delay);
        notice.timer.unref?.();
      };
      arm(Math.max(0, startedAtMs + sec * 1000 - this.clock.now()));
      this.active.set(id, notice);
      signal?.addEventListener('abort', stop, { once: true });
    } catch {
      logger.warn('[personal-substitute] progress reminder disabled for this turn');
    }
  }

  end(appId: string, chatId: string, turnId: string): void {
    this.retire(key(appId, chatId, turnId));
  }

  endSession(sessionId: string): void {
    for (const [id, notice] of this.active) if (notice.sessionId === sessionId) this.retire(id);
  }

  private retire(id: string): void {
    const notice = this.active.get(id);
    if (!notice) return;
    this.active.delete(id);
    notice.state = 'stopped';
    if (notice.timer) this.clock.cancel(notice.timer);
    notice.release();
  }
}
