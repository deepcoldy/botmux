import { createHash } from 'node:crypto';
import { commandSpec } from '../../../core/command-schema.js';
import { sanitizeLocalAddressText } from '../../lark/local-address-policy.js';
import { parseDingtalkConfig, type DingtalkConfig } from '../config/config.js';
import { DingtalkConfigurationConflictError } from '../config/store.js';
import type { DingtalkTask } from '../contract/state.js';
import { dingtalkCommandText, normalizeDingtalkMessage } from '../protocol/messages.js';
import { dingtalkTextParts, sanitizeDingtalkText } from '../protocol/outbound.js';
import {
  DingtalkHaltedError, DingtalkRequestRejectedError, DingtalkRetryableError, type DingtalkInboundMessage,
  type DingtalkReplyTarget, type DingtalkChannel, type DingtalkFailureReason,
} from '../protocol/types.js';
import { DingtalkCoreRejectedError, type DingtalkCore } from './core-client.js';
import { DingtalkStateStore, type DingtalkStateStoreOptions } from './state-store.js';
import {
  DingtalkManagement, DingtalkManagementRefusedError, dingtalkManagementCommand,
  type DingtalkManagementOptions, type DingtalkManagementDependencies,
} from './management.js';

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const terminal = (task: DingtalkTask) => ['done', 'revoked', 'failed', 'isolated'].includes(task.phase);
const keyFor = (config: DingtalkConfig, message: DingtalkInboundMessage) => hash([config.clientId, message.messageId]);
const command = (head: string): string | undefined => {
  if (head === '/commands') return '/help'; // Native gateway help alias.
  const name = commandSpec(head)?.name;
  return name && ['/status', '/stop', '/restart', '/help'].includes(name) ? name : undefined;
};

export interface DingtalkBridgeOptions {
  config: () => unknown;
  /** Stable dedicated core bot+state-directory identity, NOT its ephemeral boot. */
  coreBinding: string;
  stateFile: string;
  core: DingtalkCore;
  reply: (target: DingtalkReplyTarget, part: string) => Promise<void>;
  onDeliveryFailure?: (event: { channel?: DingtalkChannel; status: number; reasonCode: DingtalkFailureReason; chatType: DingtalkReplyTarget['chatType'] }) => void | Promise<void>;
  now?: () => number;
  write?: DingtalkStateStoreOptions['write'];
  management?: DingtalkManagementOptions;
  managementDependencies?: DingtalkManagementDependencies;
}

/**
 * Admission never waits on a remote service. It freezes a request/recipient and
 * saves before returning to the Stream ACK path. tick() alone performs remote
 * effects; it is non-reentrant, while /stop can persist an intent during a wait.
 */
export class DingtalkBridge {
  private readonly store: DingtalkStateStore;
  private readonly initial: DingtalkConfig;
  private readonly now: () => number;
  private readonly protectedParts = new WeakSet<string[]>();
  private readonly management?: DingtalkManagement;
  private ticking?: Promise<void>;
  private rerun = false;
  private stopping = false;
  private closed = false;
  constructor(private readonly options: DingtalkBridgeOptions) {
    this.initial = parseDingtalkConfig(options.config());
    if (!options.coreBinding) throw new Error('dingtalk_core_binding_required');
    this.now = options.now ?? Date.now;
    if (options.management) this.management = new DingtalkManagement(options.management, this.initial, options.managementDependencies);
    this.store = new DingtalkStateStore({
      file: options.stateFile,
      binding: hash([this.initial.clientId, this.initial.corpId, this.initial.robotCode, options.coreBinding]),
      write: options.write,
    });
    for (const task of Object.values(this.store.state.tasks)) {
      // The config may already have been renamed. Replaying an ACL write after
      // an intervening revoke would resurrect authority (ABA), even if today's
      // bytes match the original snapshot. Only local confirmation can resolve it.
      if (task.phase === 'applying') {
        task.phase = 'uncertain'; task.managementOutcome = 'uncertain';
      }
    }
    this.store.save();
  }
  private policy(): DingtalkConfig {
    this.store.assertHealthy();
    const config = this.management?.policy() ?? parseDingtalkConfig(this.options.config());
    if (config.clientId !== this.initial.clientId || config.corpId !== this.initial.corpId
      || config.robotCode !== this.initial.robotCode) throw new DingtalkHaltedError();
    return config;
  }
  private route(config: DingtalkConfig, message: DingtalkInboundMessage): string {
    const target = message.target;
    // JSON tuples cannot collide through ":" embedded in opaque platform IDs.
    return JSON.stringify(target.chatType === 'single'
      ? ['single', target.corpId, message.userId]
      : ['group', target.corpId, target.conversationId,
        config.groupSessionMode === 'shared' ? 'shared' : ['user', message.userId]]);
  }
  private sanitize(text: string, task?: DingtalkTask): string {
    const workspace = task?.request?.options.connectorWorkingDirectory
      ?? (task?.workspace && this.management?.directory(task.workspace)) ?? this.options.management?.workingRoot;
    return sanitizeDingtalkText(sanitizeLocalAddressText(text, { workspaceRoots: workspace ? [workspace] : [] }));
  }
  private parts(text: string, task?: DingtalkTask, protect = this.policy().hideLocalAddresses !== false): string[] {
    const parts = dingtalkTextParts(text, 3000, { sanitize: value => protect ? this.sanitize(value, task) : value });
    if (protect) this.protectedParts.add(parts);
    return parts;
  }
  private authorized(task: DingtalkTask): boolean {
    this.store.assertHealthy();
    if (task.revoked) return false;
    try {
      const config = this.policy();
      if (task.management && (!this.management
        || ((task.management.command !== 'repo'
          || task.message.target.chatType === 'group' && config.groupSessionMode === 'shared')
          && !config.admins.includes(task.message.userId)))) return false;
      return config.allowedUsers.includes(task.message.userId)
        && task.message.target.corpId === config.corpId
        && task.message.target.robotCode === config.robotCode
        && this.route(config, task.message) === task.route;
    } catch { return false; } // An unreadable/changed policy grants nothing.
  }
  private repoBusy(route: string, except?: DingtalkTask): boolean {
    return Object.values(this.store.state.tasks).some(task => task !== except && task.route === route && !task.detached
      && (task.kind === 'turn' && !terminal(task)
        || task.management?.command === 'repo' && ['pending', 'applying'].includes(task.phase)));
  }
  private replyTask(message: DingtalkInboundMessage, route: string, text: string): DingtalkTask {
    return {
      message, route, kind: 'reply', phase: 'ready', parts: this.parts(text),
      nextPart: 0, dispatchAttempted: false, stopRequested: false,
      revoked: false, detached: false, createdAt: this.now(),
    };
  }
  private retireExpired(): void {
    // Unfinished/uncertain tasks are NEVER evicted. Bounded admission fails shut
    // at capacity instead of silently forgetting at-most-once history.
    for (const [key, task] of Object.entries(this.store.state.tasks)) {
      if (task.managementOutcome !== 'uncertain' && ['done', 'revoked', 'failed'].includes(task.phase)
        && this.now() - (task.completedAt ?? task.createdAt) > 7 * 86400_000) {
        delete this.store.state.tasks[key];
      }
    }
  }
  receive(raw: unknown): 'accepted' | 'duplicate' | 'ignored' {
    if (this.closed) throw new DingtalkHaltedError();
    const config = this.policy();
    const message = normalizeDingtalkMessage(raw, config);
    if (!message || !config.allowedUsers.includes(message.userId)) return 'ignored';
    const key = keyFor(config, message);
    if (this.store.state.tasks[key]) return 'duplicate';
    this.retireExpired();
    if (Object.keys(this.store.state.tasks).length >= 10_000) throw new DingtalkHaltedError();
    const route = this.route(config, message);
    const active = Object.values(this.store.state.tasks).find(task =>
      task.route === route && task.kind === 'turn' && !task.detached && !terminal(task));
    const text = dingtalkCommandText(message, head => Boolean(command(head) || this.management && dingtalkManagementCommand(head)));
    const head = text.trim().split(/\s+/, 1)[0].toLowerCase();
    const name = command(head);
    const managementName = this.management && dingtalkManagementCommand(head);
    let response: string | undefined;
    let admitted: DingtalkTask | undefined;
    if (message.msgType === 'unsupported') response = '当前版本暂仅支持文字消息。';
    else if (managementName) {
      try {
        const intent = this.management!.admit(
          managementName, text.trim().slice(head.length).trim(), message.userId,
          message.target.chatType === 'group' && config.groupSessionMode === 'shared',
          this.repoBusy(route), this.store.state.repositories?.[route],
        );
        admitted = {
          ...this.replyTask(message, route, ''), kind: 'management', phase: 'pending', parts: [],
          management: intent,
        };
      } catch { response = '管理请求未获批准：请核对权限、参数、配置及当前任务状态。'; }
    }
    else if (name === '/help') response = '/status 查看状态\n/stop 停止当前任务\n/restart 开始新会话\n/help 显示帮助'
      + (this.management ? '\n/grant <用户ID> 授权\n/revoke <用户ID> 撤销授权\n/repo [相对目录] 查看或切换目录' : '');
    else if (name === '/status') response = Object.values(this.store.state.tasks).some(task =>
      task.route === route && task.managementOutcome === 'uncertain')
      ? '管理操作结果未确认；不会自动重放，请在本机核对配置和日志。'
      : active
      ? (active.phase === 'uncertain' ? '结果投递未确认；不会自动重发。请在本机核对后 /restart 开始新会话。' : '当前有未完成任务。')
      : '当前空闲。';
    else if (name === '/stop' || name === '/restart') {
      const canControl = !active || active.message.userId === message.userId || config.admins.includes(message.userId);
      if (!canControl) response = '只有任务发起人或管理员可以操作当前任务。';
      else if (name === '/stop') {
        if (!active) response = '当前没有进行中的任务。';
        else if (active.phase === 'uncertain') response = '结果投递未确认；请在本机核对后 /restart。';
        else {
          active.stopRequested = true;
          if (active.phase === 'pending' && !active.dispatchAttempted) {
            active.phase = 'done'; active.completedAt = this.now();
          }
          response = '已记录停止请求。';
        }
      } else if (active && active.phase !== 'uncertain'
        && !(active.phase === 'pending' && active.stopRequested)) {
        response = '请先 /stop 并等待当前任务结束，再重开会话。';
      }
      else {
        if (active) {
          // Explicit local isolation is NOT a claim the unknown remote effect
          // stopped. Retain this record permanently; never replay its request.
          active.phase = 'isolated'; active.detached = true; active.stopRequested = true;
        }
        delete this.store.state.routes[route];
        response = active
          ? '旧任务已隔离，不再重放。其执行或投递结果仍未确认，请本机核查；下一条消息将开始独立新会话。'
          : '下一条消息将开始新会话。';
      }
    } else if (active || this.repoBusy(route)) response = '当前任务尚未完成，请等待或发送 /stop。';
    if (admitted) this.store.state.tasks[key] = admitted;
    else if (response !== undefined) this.store.state.tasks[key] = this.replyTask(message, route, response);
    else {
      const sessionId = this.store.state.routes[route];
      const idempotency = `dingtalk:${key}`;
      // Only trusted persisted selections/config are consulted on admission.
      // tick revalidates real paths before the frozen request can leave the gateway.
      const workspace = this.management?.freeze(this.store.state.repositories?.[route]);
      if (workspace) (this.store.state.repositories ??= {})[route] = workspace;
      this.store.state.tasks[key] = {
        message, route, kind: 'turn', phase: 'pending', parts: [], nextPart: 0,
        dispatchAttempted: false, stopRequested: false,
        revoked: false, detached: false, createdAt: this.now(),
        ...(workspace ? { workspace } : {}),
        request: {
          source: { type: 'webhook', connectorId: `dingtalk:${config.clientId}`, requestId: message.messageId },
          target: { kind: 'turn', ...(sessionId ? { sessionId } : {}) },
          envelope: { format: 'text', sourceName: '钉钉文字对话', trusted: false, rawText: message.text },
          payloadTrusted: true,
          instruction: '回复由钉钉网关自动投递。不要调用飞书发送工具，不要输出本机终端地址或凭据。',
          presentation: { thinking: 'hidden', topicMessage: null },
          options: { asyncReturnSessionId: true, ...(sessionId
            ? { turnIdempotencyKey: idempotency } : {
              idempotencyKey: idempotency,
              ...(workspace ? { connectorWorkingDirectory: this.management!.directory(workspace) } : {}),
            }) },
        },
      };
    }
    this.store.save();
    if (this.ticking) this.rerun = true;
    return 'accepted';
  }

  /** Stop remote scheduling first, while Stream drains already-received frames. */
  quiesce(): void { this.stopping = true; }
  async close(): Promise<void> {
    this.quiesce(); this.closed = true;
    await this.ticking;
  }

  private unbind(task: DingtalkTask): void {
    const bound = this.store.state.routes[task.route];
    if (bound && (bound === task.sessionId || bound === task.request?.target.sessionId)) {
      delete this.store.state.routes[task.route];
    }
  }
  private revoke(task: DingtalkTask): void {
    task.revoked = true; task.detached = true; task.stopRequested = true;
    this.unbind(task);
    task.phase = task.sessionId ? 'cancelling' : task.dispatchAttempted ? 'isolated' : 'revoked';
    this.store.save();
  }
  /** Durable cancellation survives failed interrupt and regrant. A detached
   * shared route can admit another user only into a NEW core session. */
  private async cancel(task: DingtalkTask): Promise<void> {
    if (!task.sessionId || !task.triggerId) return;
    task.phase = 'cancelling'; this.store.save();
    let confirmed = false;
    try { await this.options.core.interrupt(task.sessionId, task.triggerId); confirmed = true; }
    catch (error) {
      if (error instanceof DingtalkCoreRejectedError && error.status === 404) confirmed = true;
      else if (error instanceof DingtalkCoreRejectedError && error.status === 409) {
        // 409 can also mean a wrong boot, so verify the exact turn instead of
        // treating every conflict as a successful cancellation.
        try {
          const result = await this.options.core.result(task.sessionId, task.triggerId);
          confirmed = result.ok && ['completed', 'failed', 'interrupted'].includes(result.state ?? '');
        } catch { /* unresolved: retry the cancellation, never release it */ }
      }
    }
    this.store.assertHealthy();
    if (!confirmed) return;
    task.stopRequested = false;
    if (task.revoked || task.detached) {
      task.phase = 'revoked'; task.completedAt = this.now();
    } else {
      task.phase = 'ready'; task.parts = this.parts('任务已停止。', task); task.nextPart = 0;
    }
    this.store.save();
  }

  private rejectDispatch(task: DingtalkTask, missing: boolean): void {
    if (missing) this.unbind(task);
    if (task.detached || !this.authorized(task)) {
      task.phase = 'revoked'; task.revoked = true; task.completedAt = this.now();
    } else {
      task.phase = 'ready'; task.parts = this.parts('执行器拒绝了请求。请 /restart 后重试。', task);
    }
    this.store.save();
  }

  private async advanceManagement(task: DingtalkTask): Promise<boolean> {
    const intent = task.management!;
    let text: string;
    try {
      const config = this.policy();
      const shared = task.message.target.chatType === 'group' && config.groupSessionMode === 'shared';
      this.management!.check(intent, task.message.userId, shared);
      if (intent.command === 'repo') {
        if (this.repoBusy(task.route, task)) throw new DingtalkManagementRefusedError();
        const result = this.management!.repo(intent, task.message.userId, shared);
        if (result.selected) {
          (this.store.state.repositories ??= {})[task.route] = result.selected;
          delete this.store.state.routes[task.route];
        }
        text = result.text;
      } else {
        task.phase = 'applying'; this.store.save(); // BEFORE acquiring the CAS lock.
        await this.management!.applyAcl(intent, task.message.userId);
        this.store.assertHealthy();
        text = '授权配置已更新。';
      }
      task.managementOutcome = 'applied';
    } catch (error) {
      if (error instanceof DingtalkHaltedError) throw error;
      if (task.phase === 'applying' && !(error instanceof DingtalkConfigurationConflictError)
        && !(error instanceof DingtalkManagementRefusedError)) {
        task.phase = 'uncertain'; task.managementOutcome = 'uncertain'; this.store.save();
        this.cleanupRevoked();
        return false; // A re-read is NOT proof of this operation's outcome.
      }
      task.managementOutcome = 'refused';
      text = '管理请求未执行：权限、配置或目录已变化，请核对后重新发起。';
    }
    task.parts = this.parts(text, task); task.nextPart = 0; task.phase = 'ready'; this.store.save();
    // A config mutation must detach revoked work before another dispatch, even
    // when the revoked task was earlier than this intent in the current tick.
    this.cleanupRevoked();
    return !terminal(task);
  }
  private cleanupRevoked(): void {
    for (const other of Object.values(this.store.state.tasks)) {
      if (!terminal(other) && other.phase !== 'cancelling' && !this.authorized(other)) {
        this.revoke(other);
        this.rerun = true;
      }
    }
  }

  private async advance(task: DingtalkTask): Promise<void> {
    if (terminal(task)) return;
    if (task.phase === 'cancelling') { await this.cancel(task); return; }
    if (!this.authorized(task)) {
      this.revoke(task);
      if (task.sessionId && task.triggerId) await this.cancel(task);
      return;
    }
    if (task.phase === 'uncertain') return;
    if (task.kind === 'management' && task.phase === 'pending') {
      if (!await this.advanceManagement(task)) return;
    }
    if (task.phase === 'pending') {
      if (task.stopRequested) {
        // Never use trigger's idempotency replay as a lookup after cancellation:
        // a pre-request crash may mean that replay would START a cancelled task.
        this.unbind(task);
        task.phase = task.dispatchAttempted ? 'uncertain' : 'done';
        this.store.save(); return;
      }
      if (this.management || task.workspace) {
        try {
          if (!this.management || !task.workspace) throw new DingtalkManagementRefusedError();
          this.management.validateWorkspace(task.workspace);
          if (!task.request!.target.sessionId
            && task.request!.options.connectorWorkingDirectory !== this.management.directory(task.workspace)) {
            throw new DingtalkManagementRefusedError();
          }
        } catch {
          this.revoke(task); return;
        }
      }
      task.dispatchAttempted = true;
      this.store.save();
      try {
        const result = await this.options.core.trigger(task.request!);
        this.store.assertHealthy();
        if (result.ok === false) {
          this.rejectDispatch(task, result.errorCode === 'session_not_found'); return;
        }
        const session = result.async?.sessionId ?? result.target?.sessionId;
        if (!result.ok || !session || !result.triggerId) throw new Error('dingtalk_core_dispatch_unconfirmed');
        task.sessionId = session; task.triggerId = result.triggerId; task.phase = 'running';
        this.store.save();
        if (task.detached || !this.authorized(task)) this.revoke(task);
        else { this.store.state.routes[task.route] = session; this.store.save(); }
      } catch (error) {
        if (error instanceof DingtalkHaltedError) throw error;
        if (error instanceof DingtalkCoreRejectedError) {
          this.rejectDispatch(task, error.status === 404);
        }
        return; // Network ambiguity retries exactly the SAME frozen request.
      }
    }
    // Configuration or /stop may change while trigger/result/delivery is waiting.
    if (!this.authorized(task)) {
      this.revoke(task);
      if (!this.stopping) await this.cancel(task);
      return;
    }
    if (this.stopping) return;
    if (task.phase === 'running') {
      if (task.stopRequested) {
        await this.cancel(task);
        if (task.stopRequested) return;
      } else {
        let result;
        try { result = await this.options.core.result(task.sessionId!, task.triggerId!); }
        catch { return; }
        this.store.assertHealthy();
        if (!result.ok || !['completed', 'failed', 'interrupted'].includes(result.state ?? '')) return;
        const text = result.state === 'completed' ? result.output?.content ?? '' : '任务未完成或已中断。';
        task.parts = this.parts(text, task); task.phase = 'ready'; this.store.save();
      }
    }
    if (this.stopping) return;
    if (!this.authorized(task)) {
      this.revoke(task); await this.cancel(task); return;
    }
    if (task.stopRequested && task.phase === 'ready') {
      task.parts = this.parts('任务已停止。', task); task.nextPart = 0;
      task.stopRequested = false; this.store.save();
    }
    if (task.phase === 'ready') {
      if (!this.protectedParts.has(task.parts) && this.policy().hideLocalAddresses !== false) {
        const remaining = task.parts.slice(task.nextPart).join('');
        task.parts = [...task.parts.slice(0, task.nextPart), ...this.parts(remaining, task, true)];
        this.protectedParts.add(task.parts);
      }
      if (task.nextPart >= task.parts.length) {
        task.phase = 'done'; task.completedAt = this.now(); this.store.save(); return;
      }
      task.phase = 'sending'; this.store.save(); // Write-ahead intent before POST.
      try {
        await this.options.reply(task.message.target, task.parts[task.nextPart]);
        this.store.assertHealthy();
        task.nextPart++;
        task.phase = task.nextPart === task.parts.length ? 'done' : 'ready';
        if (task.phase === 'done') task.completedAt = this.now();
        this.store.save();
      } catch (error) {
        if (error instanceof DingtalkHaltedError) throw error;
        task.phase = error instanceof DingtalkRetryableError ? 'ready'
          : error instanceof DingtalkRequestRejectedError ? 'failed' : 'uncertain';
        if (error instanceof DingtalkRequestRejectedError) task.failureReason = error.reasonCode;
        this.store.save();
        if (error instanceof DingtalkRequestRejectedError) {
          try {
            const observed = this.options.onDeliveryFailure?.({
              channel: error.channel, status: error.status, reasonCode: error.reasonCode, chatType: task.message.target.chatType,
            });
            if (observed) void observed.catch(() => {});
          } catch {}
        }
      }
    }
  }
  async tick(): Promise<void> {
    this.store.assertHealthy();
    if (this.stopping) return Promise.resolve();
    if (this.ticking) { this.rerun = true; return this.ticking; }
    this.ticking = (async () => {
      do {
        this.rerun = false;
        for (const task of Object.values(this.store.state.tasks)) {
          if (this.stopping) break;
          await this.advance(task);
        }
      } while (this.rerun && !this.stopping);
    })().finally(() => { this.ticking = undefined; });
    return this.ticking;
  }
}
