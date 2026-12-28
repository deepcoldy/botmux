/**
 * 工作台终端面板断线感知与原地一键重连的纯辅助模块。
 *
 * 职责严格收敛在三个无副作用区域：
 *   1. 状态归一化与解析（iframe postMessage 协议 + 同源 #status / #boot-error 读数）；
 *   2. 连接观测状态机（区分首屏瞬态、连上后的实时断线、手动重连中与恢复自动收起）；
 *   3. 局部中英文提示文案、主题色令牌（复用既有 --warning / --danger）与原地重连 key /
 *      postMessage 构造，不触碰全局 i18n-* 或 style.css。
 */

/** 终端页 → 工作台的显式连接状态消息类型。 */
export const WORKBENCH_TERM_STATUS_MESSAGE = 'botmux:wb-terminal-status';

/** 工作台 → 终端页的原地重连指令消息类型。 */
export const WORKBENCH_TERM_RECONNECT_MESSAGE = 'botmux:wb-terminal-reconnect';

/** 终端面板可感知的实时连接状态。 */
export type TerminalConnectionState =
  | 'unknown'
  | 'connected'
  | 'reconnecting'
  | 'disconnected'
  | 'error';

/** 需要向用户呈现断线/重连提示条的状态子集。 */
export type TerminalDisconnectAlertState = 'reconnecting' | 'disconnected' | 'error';

export type TerminalConnectionSeverity = 'warning' | 'danger';

/** 首屏尚未连上过时，连续读到多少拍 disconnected 才弹出断线提示（避免首屏瞬态误报）。 */
export const TERMINAL_DISCONNECT_INITIAL_TICKS = 2;

/** 已处于 reconnecting 后，若连续多拍仍读到 disconnected，升级为明确的 disconnected 态。 */
export const TERMINAL_RECONNECT_ESCALATE_TICKS = 2;

export interface TerminalConnectionWatchState {
  status: TerminalConnectionState;
  /** 本块 iframe 是否曾经成功连上过：连上后的断线 / write:null 可立即给出提示。 */
  hasConnected: boolean;
  /** 尚未连上过时连续读到 disconnected 的拍数。 */
  initialDisconnectStreak: number;
  /** 处于 reconnecting 期间连续读到 disconnected 的拍数。 */
  reconnectDisconnectStreak: number;
  /** 用户刚点了「重连终端」，在新 iframe 确认连上前保持重连中反馈。 */
  manualReconnecting: boolean;
}

export type TerminalConnectionWatchEvent =
  | { type: 'poll'; status: TerminalConnectionState }
  | { type: 'message-status'; status: TerminalConnectionState }
  | { type: 'message-write'; write: 'writable' | 'readonly' | 'unknown' }
  | { type: 'manual-reconnect' }
  | { type: 'reset' };

export interface TerminalDisconnectBannerModel {
  status: TerminalDisconnectAlertState;
  severity: TerminalConnectionSeverity;
  colorVar: 'var(--warning)' | 'var(--danger)';
  surfaceVar: string;
  borderColor: string;
  glyph: string;
  message: string;
  actionLabel: string;
}

/** 把原始状态词归一化为工作台终端连接状态；不认识的值一律返回 null。 */
export function normalizeTerminalConnectionState(raw: unknown): TerminalConnectionState | null {
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  if (!text) return null;
  const lower = text.toLowerCase();
  if (lower === 'connected') return 'connected';
  if (lower === 'disconnected') return 'disconnected';
  if (lower === 'reconnecting' || lower === 'reconnecting...') return 'reconnecting';
  if (lower === 'error' || lower === 'failed' || text === '加载失败') return 'error';
  return null;
}

/**
 * 解析终端 iframe 上抛的显式状态 postMessage。
 * 只接受约定消息类型且状态值合法的消息；其它任意负载返回 null。
 */
export function readTerminalStatusMessage(data: unknown): TerminalConnectionState | null {
  if (!data || typeof data !== 'object') return null;
  const message = data as { type?: unknown; status?: unknown; terminalStatus?: unknown };
  if (message.type !== WORKBENCH_TERM_STATUS_MESSAGE && message.type !== 'terminalStatus') {
    return null;
  }
  const raw = message.status !== undefined ? message.status : message.terminalStatus;
  return normalizeTerminalConnectionState(raw);
}

/**
 * 读取同源终端 iframe 的完整连接状态（#status 文本 + #boot-error 可见性）。
 * 与 readTerminalFrameStatus 互补：后者保持 connected / disconnected / unknown 的
 * 严格字面契约，这里额外识别 reconnecting 与启动失败（加载失败 / #boot-error.show）。
 */
export function readTerminalDomConnectionStatus(
  frame: HTMLIFrameElement | null,
): TerminalConnectionState {
  try {
    const doc = frame?.contentWindow?.document;
    if (!doc) return 'unknown';
    // 状态页没有 #status / #boot-error。用服务端输出的稳定 marker 识别已经落地的
    // 终态，避免手动重连后一直误报「正在自动重连」。starting 仍可能转入正常终端，
    // 不属于这里的终态集合。
    const statusPageKind = doc.body?.getAttribute?.('data-botmux-terminal-status');
    if (
      statusPageKind === 'closed'
      || statusPageKind === 'not-found'
      || statusPageKind === 'forbidden'
      || statusPageKind === 'unavailable'
      || statusPageKind === 'suspended'
    ) {
      return 'error';
    }
    const statusText = doc.getElementById('status')?.textContent?.trim();
    if (statusText === 'connected') return 'connected';
    if (statusText === 'disconnected') return 'disconnected';
    const normalized = normalizeTerminalConnectionState(statusText);
    if (normalized) return normalized;
    const bootError = doc.getElementById('boot-error') as
      | { classList?: { contains?(name: string): boolean }; className?: unknown }
      | null;
    if (bootError?.classList?.contains?.('show')) return 'error';
    if (typeof bootError?.className === 'string' && /\bshow\b/.test(bootError.className)) {
      return 'error';
    }
    return 'unknown';
  } catch {
    return 'unknown';
  }
}

export function initialTerminalConnectionWatchState(): TerminalConnectionWatchState {
  return {
    status: 'unknown',
    hasConnected: false,
    initialDisconnectStreak: 0,
    reconnectDisconnectStreak: 0,
    manualReconnecting: false,
  };
}

/**
 * 终端连接观测状态机（纯函数）。
 * - 恢复 connected（无论来自轮询还是 postMessage）立即清掉断线提示并复位计数；
 * - 已连上后收到 write:null 立即切到 reconnecting，让用户第一时间感知而非以为 Agent 卡死；
 * - 显式 status 消息（reconnecting / disconnected / error）即时生效；
 * - 首屏尚未连上时的 disconnected 经过短防抖再告警，避免初始握手瞬态误报；
 * - 点击原地重连后保持 reconnecting 直到新连接确认或再次失败。
 */
export function terminalConnectionWatchReducer(
  state: TerminalConnectionWatchState,
  event: TerminalConnectionWatchEvent,
): TerminalConnectionWatchState {
  switch (event.type) {
    case 'reset':
      return initialTerminalConnectionWatchState();

    case 'manual-reconnect':
      return {
        status: 'reconnecting',
        hasConnected: false,
        initialDisconnectStreak: 0,
        reconnectDisconnectStreak: 0,
        manualReconnecting: true,
      };

    case 'message-status':
      switch (event.status) {
        case 'connected':
          return {
            status: 'connected',
            hasConnected: true,
            initialDisconnectStreak: 0,
            reconnectDisconnectStreak: 0,
            manualReconnecting: false,
          };
        case 'reconnecting':
          return {
            ...state,
            status: 'reconnecting',
            initialDisconnectStreak: 0,
            reconnectDisconnectStreak: 0,
          };
        case 'disconnected':
          return {
            ...state,
            status: 'disconnected',
            initialDisconnectStreak: 0,
            reconnectDisconnectStreak: 0,
            manualReconnecting: false,
          };
        case 'error':
          return {
            ...state,
            status: 'error',
            initialDisconnectStreak: 0,
            reconnectDisconnectStreak: 0,
            manualReconnecting: false,
          };
        default:
          return state;
      }

    case 'message-write':
      if (event.write === 'writable' || event.write === 'readonly') {
        return {
          status: 'connected',
          hasConnected: true,
          initialDisconnectStreak: 0,
          reconnectDisconnectStreak: 0,
          manualReconnecting: false,
        };
      }
      // write:null 在建连初态也会发一次，只有已经连上过才代表断线进入重连。
      if (state.hasConnected && state.status === 'connected') {
        return {
          ...state,
          status: 'reconnecting',
          initialDisconnectStreak: 0,
          reconnectDisconnectStreak: 0,
        };
      }
      return state;

    case 'poll':
      switch (event.status) {
        case 'connected':
          // 轮询每秒一拍且在面板存活期间常驻；稳态必须返回同一引用，否则
          // useReducer 每拍都让整个终端面板无谓重渲染。
          if (
            state.status === 'connected'
            && state.hasConnected
            && state.initialDisconnectStreak === 0
            && state.reconnectDisconnectStreak === 0
            && !state.manualReconnecting
          ) {
            return state;
          }
          return {
            status: 'connected',
            hasConnected: true,
            initialDisconnectStreak: 0,
            reconnectDisconnectStreak: 0,
            manualReconnecting: false,
          };
        case 'error':
          if (
            state.status === 'error'
            && state.initialDisconnectStreak === 0
            && state.reconnectDisconnectStreak === 0
            && !state.manualReconnecting
          ) {
            return state;
          }
          return {
            ...state,
            status: 'error',
            initialDisconnectStreak: 0,
            reconnectDisconnectStreak: 0,
            manualReconnecting: false,
          };
        case 'reconnecting':
          if (
            state.status === 'reconnecting'
            && state.initialDisconnectStreak === 0
            && state.reconnectDisconnectStreak === 0
          ) {
            return state;
          }
          return {
            ...state,
            status: 'reconnecting',
            initialDisconnectStreak: 0,
            reconnectDisconnectStreak: 0,
          };
        case 'unknown':
          if (state.initialDisconnectStreak === 0 && state.reconnectDisconnectStreak === 0) {
            return state;
          }
          return {
            ...state,
            initialDisconnectStreak: 0,
            reconnectDisconnectStreak: 0,
          };
        case 'disconnected': {
          // 已经在断线态：重复读数不产生新状态（轮询常驻，避免每秒重渲染）。
          if (state.status === 'disconnected') return state;
          if (state.status === 'reconnecting') {
            const nextStreak = state.reconnectDisconnectStreak + 1;
            if (nextStreak >= TERMINAL_RECONNECT_ESCALATE_TICKS) {
              return {
                ...state,
                status: 'disconnected',
                initialDisconnectStreak: 0,
                reconnectDisconnectStreak: nextStreak,
                manualReconnecting: false,
              };
            }
            return { ...state, reconnectDisconnectStreak: nextStreak };
          }
          if (state.hasConnected) {
            return {
              ...state,
              status: 'disconnected',
              initialDisconnectStreak: 0,
              reconnectDisconnectStreak: 0,
              manualReconnecting: false,
            };
          }
          const nextStreak = state.initialDisconnectStreak + 1;
          if (nextStreak >= TERMINAL_DISCONNECT_INITIAL_TICKS) {
            return {
              ...state,
              status: 'disconnected',
              initialDisconnectStreak: nextStreak,
              reconnectDisconnectStreak: 0,
              manualReconnecting: false,
            };
          }
          return { ...state, initialDisconnectStreak: nextStreak };
        }
        default:
          return state;
      }

    default:
      return state;
  }
}

/** 仅当状态处于断线/重连/错误时返回提示态，connected / unknown 自动收起。 */
export function terminalDisconnectAlert(
  status: TerminalConnectionState,
): TerminalDisconnectAlertState | null {
  if (status === 'reconnecting' || status === 'disconnected' || status === 'error') {
    return status;
  }
  return null;
}

/** 局部中英文提示文案与既有 CSS 变量映射（不改全局 i18n-* / style.css）。 */
export function terminalDisconnectBanner(
  status: TerminalDisconnectAlertState,
  locale: string,
): TerminalDisconnectBannerModel {
  const isEn = locale.toLowerCase().startsWith('en');
  const actionLabel = isEn ? 'Reconnect' : '重连终端';

  if (status === 'reconnecting') {
    return {
      status,
      severity: 'warning',
      colorVar: 'var(--warning)',
      surfaceVar: 'var(--warning-soft, rgba(219, 168, 74, 0.16))',
      borderColor: 'color-mix(in srgb, var(--warning) 36%, transparent)',
      glyph: '↻',
      message: isEn
        ? 'Terminal connection lost — reconnecting (output paused)'
        : '终端连接中断，正在自动重连（画面已暂停更新）',
      actionLabel,
    };
  }

  if (status === 'error') {
    return {
      status,
      severity: 'danger',
      colorVar: 'var(--danger)',
      surfaceVar: 'var(--danger-soft, rgba(217, 120, 138, 0.16))',
      borderColor: 'color-mix(in srgb, var(--danger) 36%, transparent)',
      glyph: '✕',
      message: isEn
        ? 'Terminal connection error — try reconnecting'
        : '终端连接异常，请尝试原地重连',
      actionLabel,
    };
  }

  return {
    status: 'disconnected',
    severity: 'danger',
    colorVar: 'var(--danger)',
    surfaceVar: 'var(--danger-soft, rgba(217, 120, 138, 0.16))',
    borderColor: 'color-mix(in srgb, var(--danger) 36%, transparent)',
    glyph: '⚠',
    message: isEn
      ? 'Terminal disconnected — screen is no longer updating'
      : '终端连接已断开，画面已停止刷新',
    actionLabel,
  };
}

/** 递增原地重连 nonce，用于安全重建 iframe；不主动变更选中会话或调用 takeover / release。 */
export function nextTerminalReconnectNonce(current: number): number {
  if (!Number.isFinite(current) || current < 0) return 1;
  return Math.floor(current) + 1;
}

/** 构造终端 iframe 的 React key：包含会话、控制权换代、链接换代与手动重连 nonce。 */
export function buildTerminalFrameKey(
  sessionId: string,
  frameGeneration: number,
  linkGeneration: number,
  reconnectNonce: number,
): string {
  const base = `${sessionId}-${frameGeneration}-l${linkGeneration}`;
  return reconnectNonce > 0 ? `${base}-r${reconnectNonce}` : base;
}

/**
 * 尽力向当前终端 iframe 发送显式重连消息（严格校验目标 origin，绝不用 `*` 广播）。
 * 返回是否成功投递给目标窗口。
 */
export function postWorkbenchTermReconnect(
  frame: { contentWindow?: { postMessage?(data: unknown, targetOrigin: string): void } | null } | null | undefined,
  frameUrl: string | null | undefined,
  baseUrl?: string,
): boolean {
  const target = frame?.contentWindow;
  if (!target || typeof target.postMessage !== 'function' || !frameUrl) return false;
  let origin: string;
  try {
    origin = new URL(frameUrl, baseUrl).origin;
  } catch {
    return false;
  }
  if (!origin || origin === 'null') return false;
  try {
    target.postMessage({ type: WORKBENCH_TERM_RECONNECT_MESSAGE }, origin);
    return true;
  } catch {
    return false;
  }
}
