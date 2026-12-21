/** 授权卡目标的身份与展示名。`unknown` 不是 bot：通讯录不可见时真人和 bot 都会落到这里。 */
export type GrantTargetIdentity = 'human' | 'bot' | 'unknown';

export interface GrantTarget {
  openId: string;
  /** 只有可信来源给出的真实展示名；拿不到时留空，不持久化 masked open_id。 */
  name?: string;
  identity?: GrantTargetIdentity;
}

export function shortGrantOpenId(openId: string): string {
  return `${openId.slice(0, 10)}…${openId.slice(-4)}`;
}

/** 过滤历史上写进 target_names 的缩略/裸 open_id，避免把它继续当成真实姓名。 */
export function normalizeGrantTargetName(name: unknown, openId: string): string | undefined {
  if (typeof name !== 'string') return undefined;
  const trimmed = name.trim();
  if (!trimmed || trimmed === openId) return undefined;
  const head = openId.slice(0, 10);
  const tail = openId.slice(-4);
  if (trimmed === `${head}…${tail}` || trimmed === `${head}...${tail}`) return undefined;
  return trimmed;
}

export function normalizeGrantTargetIdentity(value: unknown): GrantTargetIdentity {
  return value === 'human' || value === 'bot' ? value : 'unknown';
}
