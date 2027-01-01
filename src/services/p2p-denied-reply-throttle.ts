import os from 'node:os';

const REPLY_INTERVAL_MS = 24 * 60 * 60_000;

// Linux uptime 包含系统休眠（秒级精度）。其他平台沿用进程单调时钟，避免依赖墙钟。
const elapsedMs = process.platform === 'linux' ? () => os.uptime() * 1000 : () => performance.now();

/** 名额只在内存里：daemon 重启后同一个人最多多收到一次。 */
const repliedAt = new Map<string, number>();

/**
 * 占住名额再发，没发出去就退回，下一条消息可以重试。
 * 先占后发，保证同一个人连发几条时只回一次。
 * 名额只在进程内有效，计时用单调时钟，避免系统校时改变 24 小时窗口。
 */
export async function replyP2pDeniedOnce(
  larkAppId: string, openId: string, send: () => Promise<unknown>, now: () => number = elapsedMs,
): Promise<boolean> {
  const at = now();
  for (const [key, claimed] of repliedAt) {
    if (at - claimed < REPLY_INTERVAL_MS) break; // Map 按占用先后排列，后面的都更新
    repliedAt.delete(key);
  }
  const key = `${larkAppId}:${openId}`;
  if (repliedAt.has(key)) return false;
  repliedAt.set(key, at);
  try {
    await send();
    return true;
  } catch (err) {
    // 旧请求失败时，名额可能已经过期并被下一次发送占用。
    if (repliedAt.get(key) === at) repliedAt.delete(key);
    throw err;
  }
}

export function _resetP2pDeniedReplies(): void {
  repliedAt.clear();
}
