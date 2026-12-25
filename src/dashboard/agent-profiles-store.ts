/**
 * agents.json 持久化：与当前 bots.json 同目录、0600、跨进程文件锁 + 原子 rename。
 *
 * Dashboard 写入本文件，daemon 在新建入口会话时读取模板；Bot 真正生效的配置仍在 bots.json（由各 daemon 的
 * 逐字段 IPC 写入），这里只存 Agent 模板与 larkAppId → agentId 的关联。
 *
 * 读盘失败（JSON 损坏、非对象）时**拒绝写入**：宁可让 Dashboard 报错，也不能用空
 * 文档覆盖掉用户手里唯一一份 Agent 定义。
 */
import { promises as fsp, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { getLoadedConfigPath } from '../bot-registry.js';
import { resolveBotsConfigFile } from '../core/config-dir.js';
import { withFileLock } from '../utils/file-lock.js';
import { logger } from '../utils/logger.js';
import {
  AGENT_PROFILES_VERSION,
  emptyAgentProfilesDoc,
  normalizeAgentProfilesDoc,
  type AgentProfilesDoc,
} from './agent-profiles-model.js';

export const AGENTS_FILE_NAME = 'agents.json';

export function defaultAgentProfilesPath(): string {
  return join(dirname(getLoadedConfigPath() ?? resolveBotsConfigFile()), AGENTS_FILE_NAME);
}

export class AgentProfilesFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AgentProfilesFileError';
  }
}

export async function readAgentProfiles(path: string): Promise<AgentProfilesDoc> {
  let text: string;
  try {
    text = await fsp.readFile(path, 'utf-8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return emptyAgentProfilesDoc();
    throw error;
  }
  return decodeAgentProfiles(path, text);
}

/** Read inside the synchronous first-owner session creation lock. Writers publish by atomic rename. */
export function readAgentProfilesSync(path: string): AgentProfilesDoc {
  let text: string;
  try {
    text = readFileSync(path, 'utf-8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return emptyAgentProfilesDoc();
    throw error;
  }
  return decodeAgentProfiles(path, text);
}

function decodeAgentProfiles(path: string, text: string): AgentProfilesDoc {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new AgentProfilesFileError(`${path} is not valid JSON: ${(error as Error).message}`);
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new AgentProfilesFileError(`${path} must be a JSON object`);
  }
  const version = (raw as { version?: unknown }).version;
  if (version !== undefined && version !== AGENT_PROFILES_VERSION) {
    throw new AgentProfilesFileError(`${path} has unsupported version ${String(version)}`);
  }
  const { doc, dropped } = normalizeAgentProfilesDoc(raw);
  if (dropped.length) logger.warn(`[agent-profiles] ignoring invalid agents in ${path}: ${dropped.join(', ')}`);
  const legacyPtyCount = countLegacyPtyBackendAgents(raw);
  if (legacyPtyCount > 0 && !warnedLegacyPtyPaths.has(path)) {
    warnedLegacyPtyPaths.add(path);
    logger.warn(`[agent-profiles] ${path}: migrated ${legacyPtyCount} agent profile(s) from the removed pty backend (OSC/unknown CLIs → tmux, others → hc)`);
  }
  return doc;
}

/** Count historical profiles still spelling the retired `pty` backend. */
function countLegacyPtyBackendAgents(raw: unknown): number {
  if (!raw || typeof raw !== 'object' || !Array.isArray((raw as { agents?: unknown }).agents)) return 0;
  let count = 0;
  for (const entry of (raw as { agents: unknown[] }).agents) {
    const backend = (entry as { backend?: unknown } | null)?.backend;
    const value = (backend as { backendType?: unknown } | null)?.backendType;
    if (typeof value === 'string' && value.trim().toLowerCase() === 'pty') count += 1;
  }
  return count;
}

// The migration notice is informational; a file is decoded on every read, so warn
// at most once per path per process instead of spamming logs.
const warnedLegacyPtyPaths = new Set<string>();

async function writeAgentProfilesAtomic(path: string, doc: AgentProfilesDoc): Promise<void> {
  const tmp = `${path}.tmp.${process.pid}`;
  await fsp.writeFile(tmp, JSON.stringify(doc, null, 2) + '\n', { encoding: 'utf-8', mode: 0o600 });
  await fsp.rename(tmp, path);
}

/**
 * 锁内读-改-写。`mutate` 直接修改拿到的文档并返回结果；返回 `{ write: false }` 时不落盘。
 * `mutate` 抛出的错误原样上抛（调用方据此映射 HTTP 状态）。
 */
export async function mutateAgentProfiles<T>(
  path: string,
  mutate: (doc: AgentProfilesDoc) => { write: boolean; result: T },
): Promise<T> {
  return withFileLock(path, async () => {
    const doc = await readAgentProfiles(path);
    const { write, result } = mutate(doc);
    if (write) await writeAgentProfilesAtomic(path, doc);
    return result;
  });
}

export function newAgentId(): string {
  return `ag_${randomBytes(9).toString('base64url')}`;
}
