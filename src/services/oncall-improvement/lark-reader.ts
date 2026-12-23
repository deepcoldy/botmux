import type { BotConfig } from '../../bot-registry.js';
import {
  createLarkRequestExecutor, larkRequestIdentityFromBot,
} from '../../im/lark/hosted/request-executor.js';
import { extractLarkBusinessCode } from '../../im/lark/lark-errors.js';
import type { ReadLark } from './collector.js';

/**
 * Read message resources with the Bot's own tenant identity. The shared
 * executor covers app-secret, client-assertion and hosted transports without
 * exposing a tenant token to this service.
 */
export function createOncallBotReader(
  bot: BotConfig,
  signal: AbortSignal,
  createExecutor: typeof createLarkRequestExecutor = createLarkRequestExecutor,
): ReadLark {
  const executor = createExecutor(larkRequestIdentityFromBot(bot));
  return async (resource, parameters) => {
    if (resource === 'chats') throw new Error('bot_chat_list_not_supported');
    const path = resource === 'message'
      ? `/open-apis/im/v1/messages/${encodeURIComponent(parameters.get('message_id') ?? '')}`
      : '/open-apis/im/v1/messages';
    try {
      return await executor.requestJson({
        path,
        params: Object.fromEntries(parameters),
        redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
      });
    } catch (error) {
      signal.throwIfAborted();
      // Direct requests return non-2xx JSON bodies, while SDK/hosted transports
      // may throw them. Normalize both shapes so callers can act on 99991672
      // (app scope missing) and 230002 (bot not in chat) deterministically.
      const body = (error as { response?: { data?: unknown } } | null)?.response?.data;
      if (extractLarkBusinessCode(error) !== undefined) {
        return body && typeof body === 'object' ? body : { code: extractLarkBusinessCode(error) };
      }
      throw error;
    }
  };
}
