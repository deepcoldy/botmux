import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { SqliteDurableCoordinationStore } from '../../src/services/sqlite-durable-coordination.js';
import type { ExternalAuthorizationStateOptions } from '../../src/services/external-authorization-state.js';

export function makeExternalAuthorizationState(now?: () => number): {
  store: SqliteDurableCoordinationStore;
  state: ExternalAuthorizationStateOptions;
  close(): Promise<void>;
} {
  const dir = mkdtempSync(join(tmpdir(), 'botmux-external-authorization-'));
  const store = new SqliteDurableCoordinationStore(join(dir, 'state.sqlite'), { now });
  return {
    store,
    state: { store, ownerId: `test-${randomUUID()}` },
    close: async () => {
      await store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

export function externalActorMessage(messageId: string, openId = 'ou_actor', content = 'run the task'): Record<string, unknown> {
  return {
    sender: { sender_type: 'user', sender_id: { open_id: openId } },
    message: { message_id: messageId, chat_id: 'oc_chat', message_type: 'text', content: JSON.stringify({ text: content }) },
  };
}
