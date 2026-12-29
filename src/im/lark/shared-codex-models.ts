import { createHash } from 'node:crypto';
import { getBot } from '../../bot-registry.js';
import { MODEL_SLUG_PATTERN } from '../../core/model-value-pattern.js';
import { isRemoteBackendSession } from '../../core/persistent-backend.js';
import { isRestartableSharedClient } from '../../core/shared-adopt.js';
import { SharedThreadClient } from '../../core/shared-thread-opening.js';
import type { DaemonSession } from '../../core/types.js';

export function hasSharedCodexEndpoint(ds: DaemonSession): boolean {
  return ds.session.existingAppServerEndpoint !== undefined || ds.initConfig?.existingAppServerEndpoint !== undefined;
}

function target(ds: DaemonSession) {
  const { existingAppServerEndpoint: endpoint, cliSessionId: threadId } = ds.session;
  if (!endpoint || !threadId || !isRestartableSharedClient(ds) || isRemoteBackendSession(ds)) return;
  if (ds.session.sandbox === true || ds.session.sandbox === 'scratch' || getBot(ds.larkAppId).config.readIsolation) return;
  return { endpoint, threadId };
}

interface Catalogue {
  models: string[];
  current: string;
  provider: string;
  binding: string;
  isCurrent: () => boolean;
}

// Codex 0.169 added provider-specific model/list. Older servers silently ignore
// the unknown parameter and return the app-server default provider's catalogue.
function supportsProviderFilteredCatalogue(userAgent: unknown): boolean {
  if (typeof userAgent !== 'string') return false;
  const [first = ''] = userAgent.trim().split(/\s+/, 1);
  const match = /^[^/\s]+\/(\d+)\.(\d+)\.(\d+)$/.exec(first);
  if (!match) return false;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  return major > 0 || (major === 0 && minor >= 169);
}

async function listModels(client: SharedThreadClient, modelProvider: string) {
  const models = new Set<string>();
  const cursors = new Set<string>();
  let cursor: string | undefined;
  for (let page = 0; page < 10; page++) {
    const result = await client.request('model/list', { modelProvider, includeHidden: false, limit: 100, cursor });
    if (!Array.isArray(result?.data)) break;
    for (const item of result.data) {
      if (!item?.hidden && typeof item?.model === 'string' && MODEL_SLUG_PATTERN.test(item.model)) {
        models.add(item.model);
      }
    }
    if (result.nextCursor === null) return [...models];
    cursor = result.nextCursor;
    if (typeof cursor !== 'string' || !cursor || cursors.has(cursor)) break;
    cursors.add(cursor);
  }
  throw new Error('Incomplete shared Codex catalogue');
}

// Resolve the provider from this thread, not the host CLI or the server default.
// Keep the connection for an optional write so a reconnect cannot retarget it.
async function withCatalogue<T>(
  ds: DaemonSession,
  visit: (catalogue: Catalogue, client: SharedThreadClient, threadId: string) => Promise<T>,
): Promise<T | undefined> {
  const original = target(ds);
  if (!original) return;
  const { endpoint, threadId } = original;
  const generation = ds.workerGeneration;
  const isCurrent = () => {
    const now = target(ds);
    return now?.endpoint === endpoint && now.threadId === threadId && ds.workerGeneration === generation;
  };
  let client: SharedThreadClient | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    client = new SharedThreadClient(endpoint);
    // Bound the entire callback, including handshakes and paginated responses.
    timer = setTimeout(() => client?.close(), 1800);
    const initialized = await client.initialize();
    if (!supportsProviderFilteredCatalogue(initialized?.userAgent)) return;
    const { thread } = await client.request('thread/read', { threadId, includeTurns: false });
    if (thread?.id !== threadId || typeof thread.modelProvider !== 'string' || !thread.modelProvider) return;
    const current = thread.model;
    if (typeof current !== 'string' || !MODEL_SLUG_PATTERN.test(current)) return;
    const models = await listModels(client, thread.modelProvider);
    if (!isCurrent() || !models.length) return;
    // Never put a local socket address or native thread id in a Feishu card.
    const binding = createHash('sha256').update(JSON.stringify([
      endpoint, threadId, generation, thread.modelProvider, current,
    ])).digest('hex');
    return await visit({ models, current, provider: thread.modelProvider, binding, isCurrent }, client, threadId);
  } catch {
    // Protocol errors can contain private paths. Never retry an uncertain write.
    return undefined;
  } finally {
    clearTimeout(timer);
    client?.close();
  }
}

export function sharedCodexCatalogue(ds: DaemonSession) {
  return withCatalogue(ds, async catalogue => catalogue);
}

const updating = new WeakSet<DaemonSession>();

export async function applySharedCodexModel(
  ds: DaemonSession, model: string, binding: string, allowed: () => boolean,
) {
  if (updating.has(ds)) return 'busy';
  updating.add(ds);
  try {
    return await withCatalogue(ds, async (catalogue, client, threadId) => {
      if (catalogue.binding !== binding || !catalogue.models.includes(model)) return 'changed';
      // The desktop can start a turn or change settings while we read pages.
      const { thread } = await client.request('thread/read', { threadId, includeTurns: false });
      if (thread?.id !== threadId || thread.modelProvider !== catalogue.provider
        || thread.model !== catalogue.current || !catalogue.isCurrent() || !allowed()) return 'changed';
      if (thread.status?.type !== 'idle') return 'busy';
      const result = await client.request('thread/settings/update', { threadId, model });
      if (result && typeof result === 'object' && !Array.isArray(result)) return 'updated';
      return undefined;
    });
  } finally {
    updating.delete(ds);
  }
}
