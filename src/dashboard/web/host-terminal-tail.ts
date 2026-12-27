// 主机 Web 终端的纯函数工具：尾屏文本清洗/截取、xterm 缓冲尾部读取，以及
// 断线重连横幅与一键复制尾屏的中英文文案 helper（避免改动公共 i18n 词典）。

export const DEFAULT_TERMINAL_TAIL_LINES = 100;

export type TerminalBannerLocale = 'zh' | 'en' | (string & {});
export type ReconnectBannerStatus = 'reconnecting' | 'disconnected';
export type CopyTailFeedback = 'idle' | 'copied' | 'empty' | 'failed';

export interface ReconnectBannerCopy {
  statusLabel: string;
  message: string;
  reconnectButton: string;
}

export interface CopyTailCopy {
  label: string;
  title: string;
  toastMessage: string;
}

export interface TerminalBufferLineLike {
  readonly isWrapped?: boolean;
  translateToString(trimRight?: boolean): string;
}

export interface TerminalBufferLike {
  readonly length: number;
  getLine(y: number): TerminalBufferLineLike | undefined;
}

export interface TerminalLike {
  readonly buffer?: {
    readonly active?: TerminalBufferLike;
  };
}

// 匹配常见终端转义序列：OSC、DCS/SOS/PM/APC、CSI、字符集切换与单字节 ESC 序列。
const ANSI_ESCAPE_RE = new RegExp(
  [
    '\\x1b\\][^\\x07\\x1b]*(?:\\x07|\\x1b\\\\)',
    '\\x1b[PX^_][\\s\\S]*?(?:\\x1b\\\\|\\x07)',
    '\\x1b\\[[0-?]*[ -/]*[@-~]',
    '\\x1b[()][0-9A-Za-z]',
    '\\x1b[@-Z\\\\-_]',
  ].join('|'),
  'g',
);

// 保留 \t (0x09) 与 \n (0x0A)，去除其它 C0 控制字符（含 \r、\0、\x07、\x08）与 DEL (0x7F)。
const EXTRA_CONTROL_RE = /[\x00-\x08\x0b-\x1f\x7f]/g;

/** 剥离 ANSI 转义序列与多余控制字符，保留可读文本、制表符与换行。 */
export function stripTerminalAnsi(text: string): string {
  if (!text) return '';
  return text
    .replace(/\r\n/g, '\n')
    .replace(ANSI_ESCAPE_RE, '')
    .replace(EXTRA_CONTROL_RE, '');
}

/**
 * 清洗终端输出行数组并安全截取末尾最近 N 行：
 *  1. 展开元素中可能内嵌的换行；
 *  2. 剥离 ANSI 转义与多余控制字符，去除每行末尾空白（保留前导缩进）；
 *  3. 裁掉末尾连续空白行，避免空视口行占满配额；
 *  4. 截取最后 `maxLines` 行并以 `\n` 拼接。
 */
export function extractTerminalTailText(
  lines: readonly string[],
  maxLines: number = DEFAULT_TERMINAL_TAIL_LINES,
): string {
  if (!Array.isArray(lines) || lines.length === 0) return '';
  if (!Number.isFinite(maxLines) || maxLines <= 0) return '';
  const limit = Math.floor(maxLines);

  const cleaned: string[] = [];
  for (const raw of lines) {
    const normalized = stripTerminalAnsi(String(raw ?? ''));
    const parts = normalized.split('\n');
    for (const part of parts) {
      cleaned.push(part.replace(/[ \t]+$/g, ''));
    }
  }

  while (cleaned.length > 0 && cleaned[cleaned.length - 1] === '') {
    cleaned.pop();
  }
  if (cleaned.length === 0) return '';

  return cleaned.slice(-limit).join('\n');
}

/**
 * 直接从 xterm.js 活动缓冲区反向提取末尾最近 N 条逻辑行（自动跳过底部空视口行，
 * 并将被自动折行的长行通过 `isWrapped` 拼回完整单行）。
 */
export function extractXtermTailText(
  term: TerminalLike | null | undefined,
  maxLines: number = DEFAULT_TERMINAL_TAIL_LINES,
): string {
  const buf = term?.buffer?.active;
  if (!buf || !Number.isFinite(buf.length) || buf.length <= 0) return '';
  if (!Number.isFinite(maxLines) || maxLines <= 0) return '';
  const limit = Math.floor(maxLines);

  let end = buf.length - 1;
  while (end >= 0) {
    const line = buf.getLine(end);
    const text = stripTerminalAnsi(line?.translateToString(true) ?? '').replace(/[ \t]+$/g, '');
    if (text.length > 0) break;
    end -= 1;
  }
  if (end < 0) return '';

  const collected: string[] = [];
  let row = end;
  while (row >= 0 && collected.length < limit) {
    let line = buf.getLine(row);
    let logical = line?.translateToString(true) ?? '';
    while (row > 0 && line?.isWrapped) {
      row -= 1;
      line = buf.getLine(row);
      logical = (line?.translateToString(false) ?? '') + logical;
    }
    collected.push(logical);
    row -= 1;
  }

  collected.reverse();
  return extractTerminalTailText(collected, limit);
}

function isEnglishLocale(locale: TerminalBannerLocale): boolean {
  return typeof locale === 'string' && locale.trim().toLowerCase().startsWith('en');
}

/** 构造断线/重连提示横幅的中英文案。 */
export function formatReconnectBannerCopy(
  locale: TerminalBannerLocale,
  attempt: number = 0,
  status: ReconnectBannerStatus = 'reconnecting',
): ReconnectBannerCopy {
  const en = isEnglishLocale(locale);
  const safeAttempt = Number.isFinite(attempt) && attempt > 0 ? Math.floor(attempt) : 0;

  if (status === 'disconnected') {
    if (en) {
      return {
        statusLabel: 'Disconnected',
        message: safeAttempt > 0
          ? `Terminal disconnected (${safeAttempt} ${safeAttempt === 1 ? 'retry' : 'retries'} attempted).`
          : 'Terminal disconnected.',
        reconnectButton: 'Reconnect now',
      };
    }
    return {
      statusLabel: '连接已断开',
      message: safeAttempt > 0
        ? `终端连接已断开（已尝试重连 ${safeAttempt} 次），请点击立即重连`
        : '终端连接已断开，请点击立即重连',
      reconnectButton: '立即重连',
    };
  }

  if (en) {
    return {
      statusLabel: 'Reconnecting',
      message: safeAttempt > 0
        ? `Connection lost. Reconnecting (attempt ${safeAttempt})…`
        : 'Connection lost. Reconnecting…',
      reconnectButton: 'Reconnect now',
    };
  }
  return {
    statusLabel: '重连中',
    message: safeAttempt > 0
      ? `连接已断开，正在自动重连（第 ${safeAttempt} 次尝试）…`
      : '连接已断开，正在自动重连…',
    reconnectButton: '立即重连',
  };
}

/** 构造工具栏「一键复制尾屏」按钮与提示的中英文案。 */
export function formatCopyTailCopy(
  locale: TerminalBannerLocale,
  feedback: CopyTailFeedback = 'idle',
  maxLines: number = DEFAULT_TERMINAL_TAIL_LINES,
): CopyTailCopy {
  const en = isEnglishLocale(locale);
  const safeLines = Number.isFinite(maxLines) && maxLines > 0 ? Math.floor(maxLines) : DEFAULT_TERMINAL_TAIL_LINES;
  const title = en
    ? `Copy last ${safeLines} lines of terminal output`
    : `复制最近 ${safeLines} 行终端输出`;

  if (feedback === 'copied') {
    return {
      label: en ? 'Copied' : '已复制',
      title,
      toastMessage: en ? 'Copied terminal tail output' : '已复制终端尾屏输出',
    };
  }
  if (feedback === 'empty') {
    return {
      label: en ? 'Empty' : '无可复制',
      title,
      toastMessage: en ? 'No terminal output to copy' : '当前终端暂无可复制的输出',
    };
  }
  if (feedback === 'failed') {
    return {
      label: en ? 'Copy failed' : '复制失败',
      title,
      toastMessage: en ? 'Failed to copy terminal tail' : '复制终端尾屏失败',
    };
  }
  return {
    label: en ? 'Copy tail' : '复制尾屏',
    title,
    toastMessage: '',
  };
}
