import { t, type Locale } from '../i18n/index.js';
import { getChatNameAndMode, getMessageThreadId } from '../im/lark/client.js';
import { chatAppLink, threadAppLink } from '../im/lark/lark-hosts.js';
import { listSessionsStrict } from '../services/session-store.js';
import type { Session } from '../types.js';
import { logger } from '../utils/logger.js';
import { isNativeTopicId } from './native-topic-id.js';
import { getRuntimeTasksStrict, resolveTaskExecutionPosition } from './scheduler.js';
import { isSharedAdoptPersistedSession, isSharedAdoptSession } from './shared-adopt.js';
import type { DaemonSession } from './types.js';

const PAGE_SIZE = 8;
const plain = (content: string) => ({ tag: 'plain_text', content });
const compact = (value: string) => Array.from(value.replace(/\s+/g, ' ').trim()).slice(0, 80).join('');

/** Owner DM only. Navigation links have no callback or session lifecycle side effects. */
export async function buildConnectionCards(
  appId: string, live: ReadonlyMap<string, DaemonSession>, brand: Parameters<typeof chatAppLink>[1], loc: Locale,
): Promise<string[]> {
  // Keep dormant connections. A live session supersedes its persisted snapshot.
  // The per-bot store can contain legacy rows without larkAppId. A restored
  // DaemonSession (even with worker === null) is required for /detach.
  const shares = new Map<string, { row: Session; restored: boolean }>();
  const belongsToBot = (row: Session) => !row.larkAppId || row.larkAppId === appId;
  for (const row of listSessionsStrict()) {
    if (belongsToBot(row) && row.status === 'active' && isSharedAdoptPersistedSession(row)) {
      shares.set(row.sessionId, { row, restored: false });
    }
  }
  for (const ds of live.values()) {
    const row = ds.session;
    shares.delete(row.sessionId);
    if (ds.larkAppId === appId && belongsToBot(row) && row.status === 'active' && isSharedAdoptSession(ds)) {
      shares.set(row.sessionId, { row, restored: true });
    }
  }
  if (!shares.size) return [];

  let tasks: ReturnType<typeof getRuntimeTasksStrict> | undefined;
  try {
    tasks = getRuntimeTasksStrict().filter(task => task.enabled && (!task.larkAppId || task.larkAppId === appId));
  } catch {
    // Keep the read-only list usable. Errors may contain private paths or task data.
    logger.warn('[/connections] schedule inventory unavailable');
  }
  const rows = [...shares.values()];
  const cards: string[] = [];
  for (let start = 0; start < rows.length; start += PAGE_SIZE) {
    const page = rows.slice(start, start + PAGE_SIZE);
    const elements = await Promise.all(page.map(async ({ row, restored }, index) => {
      const scheduled = tasks?.some(task => {
        const position = resolveTaskExecutionPosition(task);
        return row.scope === 'chat'
          ? position === 'top-level' && (task.chatIds ?? [task.chatId]).includes(row.chatId)
          : position === 'topic' && task.chatId === row.chatId && task.rootMessageId === row.rootMessageId;
      });
      const chat = row.chatType === 'p2p' ? t('cmd.connections.dm', undefined, loc)
        : (await getChatNameAndMode(appId, row.chatId).catch(() => null))?.name || t('cmd.connections.group', undefined, loc);
      // A cached larkThreadId may predate a relay. Never fall back to an unverified topic.
      const { chatId, rootMessageId } = row;
      const thread = row.scope !== 'chat' && rootMessageId?.startsWith('om_')
        ? await getMessageThreadId(appId, rootMessageId).catch(() => null)
        : null;
      const topic = isNativeTopicId(thread) && row.chatId === chatId && row.rootMessageId === rootMessageId;
      const url = topic ? threadAppLink(chatId, thread, brand) : chatAppLink(row.chatId, brand);
      const details = [compact(chat)];
      if (!restored) details.push(t('cmd.connections.unrestored', undefined, loc));
      if (scheduled) details.push(t('cmd.connections.scheduled', undefined, loc));
      const title = compact(row.title) || row.cliId || 'BotMux';
      return {
        tag: 'div',
        text: plain(`${start + index + 1}. ${title} · ${row.sessionId.slice(0, 8)}\n${details.join(' · ')}`),
        extra: {
          tag: 'button', type: 'default',
          text: plain(t(topic ? 'cmd.connections.topic' : 'cmd.connections.chat', undefined, loc)),
          multi_url: { url, pc_url: url, android_url: url, ios_url: url },
        },
      };
    }));
    const hint = page.some(item => item.restored) ? 'cmd.connections.hint' : 'cmd.connections.read_only';
    cards.push(JSON.stringify({
      config: { wide_screen_mode: true, enable_forward: false },
      header: { template: 'blue', title: plain(t('cmd.connections.header', { count: rows.length }, loc)) },
      elements: [
        ...(tasks ? [] : [{ tag: 'div', text: plain(t('cmd.connections.schedule_unknown', undefined, loc)) }]),
        ...elements,
        { tag: 'note', elements: [plain(t(hint, undefined, loc))] },
      ],
    }));
  }
  return cards;
}
