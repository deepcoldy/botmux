export const BOT_MEMORY_DEFAULT_EXTRACTION_RULES = [
  '偏好：主人的工作方式、表达习惯、常用工具、禁忌和红线。只记主人本人说过或明确确认过的。',
  '决策：已经拍板的方案、规范和原因。只记主人本人说过或明确确认过的。助手提出、主人没有回应的，不算决策。',
  '主题：持续推进的项目背景、目标、关键进展和待跟进事项。',
  '实体：重要的服务、仓库、人或协作对象，以及各自负责什么。',
  '经验：踩过的坑、故障原因、可重复使用的排查或操作方法。只记已经验证过的。',
  '',
  '不记：寒暄、一次性查询、单纯的状态刷屏、重复内容。',
  '主人否定过的方案，不要记成决策或偏好。前后说法不一致时，以主人最后的说法为准。',
  '主人写的便签默认要记，除非空白或与已有记忆完全重复。',
].join('\n');

/** UTF-8 bytes, keeping the persisted state and analyzer prompt bounded. */
export const BOT_MEMORY_MAX_EXTRACTION_RULE_BYTES = 16_000;
export const BOT_MEMORY_SETTINGS_PUT_MAX_BYTES = BOT_MEMORY_MAX_EXTRACTION_RULE_BYTES * 6 + 1024;
import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, mkdirSync, openSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { readBoundedFileSync } from '../utils/bounded-file.js';


function rulesPath(stateDir: string, appId: string): string {
  return join(stateDir, `bot-memory-rules-${createHash('sha256').update(appId).digest('hex').slice(0, 16)}.json`);
}

/** Missing or reset rules follow the default shipped by the current version. */
export function readMemoryExtractionRules(stateDir: string, appId: string): string | null {
  let fd: number;
  try { fd = openSync(rulesPath(stateDir, appId), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0)); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    const limit = BOT_MEMORY_MAX_EXTRACTION_RULE_BYTES * 6 + 512;
    if (!stat.isFile() || stat.size > limit) throw new Error('invalid_memory_rules');
    const bytes = readBoundedFileSync(fd, limit);
    if (!bytes) throw new Error('invalid_memory_rules');
    const raw: unknown = JSON.parse(bytes.toString('utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('invalid_memory_rules');
    const value = raw as { version?: unknown; custom?: unknown };
    if (value.version !== 1 || (value.custom !== null && (typeof value.custom !== 'string'
      || !value.custom.trim() || Buffer.byteLength(value.custom, 'utf8') > BOT_MEMORY_MAX_EXTRACTION_RULE_BYTES))) {
      throw new Error('invalid_memory_rules');
    }
    return value.custom as string | null;
  } finally { closeSync(fd); }
}

/** Caller holds the per-bot state lock. */
export function writeMemoryExtractionRules(stateDir: string, appId: string, custom: string | null): void {
  if (custom !== null && (!custom.trim() || Buffer.byteLength(custom, 'utf8') > BOT_MEMORY_MAX_EXTRACTION_RULE_BYTES)) {
    throw new Error('invalid_memory_rules');
  }
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  atomicWriteFileSync(rulesPath(stateDir, appId), JSON.stringify({ version: 1, custom }) + '\n',
    { mode: 0o600, durable: true, followTargetSymlink: false });
}
