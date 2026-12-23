import { createHash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { withFileLock } from '../utils/file-lock.js';

/** Topic identity is independent of execution-session and receipt retention. */
export interface SchedulePrivateTopicKey {
  larkAppId: string;
  taskId: string;
  userId: string;
  position: 'new-topic' | 'task';
  turnId?: string;
}

export async function ensureSchedulePrivateTopic(
  dataDir: string,
  key: SchedulePrivateTopicKey,
  createRoot: () => Promise<string>,
  resolveChat: (rootId: string) => Promise<string | null>,
  beforeWrite?: () => void | Promise<void>,
): Promise<{ rootId: string; chatId: string }> {
  const identity = JSON.stringify(key);
  const directory = join(dataDir, 'schedule-private-topics');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const assertDirectory = () => {
    const stat = lstatSync(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error('invalid_schedule_private_topic_directory');
  };
  assertDirectory();
  const path = join(directory, `${createHash('sha256').update(identity).digest('hex')}.json`);
  return withFileLock(path, async () => {
    let rootId: string | undefined;
    let chatId: string | undefined;
    if (existsSync(path)) {
      const stat = lstatSync(path);
      if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('invalid_schedule_private_topic');
      const record = JSON.parse(readFileSync(path, 'utf8'));
      if (record.identity !== identity || typeof record.rootId !== 'string' || !record.rootId.startsWith('om_')
        || (record.chatId !== undefined && (typeof record.chatId !== 'string' || !record.chatId.startsWith('oc_')))) {
        throw new Error('invalid_schedule_private_topic');
      }
      rootId = record.rootId;
      chatId = record.chatId;
    }
    const persist = () => {
      assertDirectory();
      atomicWriteFileSync(path, JSON.stringify({ identity, rootId, ...(chatId ? { chatId } : {}) }),
        { durable: true, mode: 0o600, followTargetSymlink: false });
    };
    if (!rootId) {
      if (beforeWrite) await beforeWrite();
      rootId = await createRoot();
      // Save acceptance before the lookup: lookup/marker failures reuse this
      // root after a restart, including after old receipts have been pruned.
      persist();
    }
    if (!chatId) {
      chatId = await resolveChat(rootId) ?? undefined;
      if (!chatId) throw new Error('schedule_private_chat_unavailable');
      persist();
    }
    return { rootId, chatId };
  });
}
