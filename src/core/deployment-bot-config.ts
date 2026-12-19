import { isDeepStrictEqual } from 'node:util';

export interface DeploymentBotConfigInput {
  path: string;
  primaryAppId: string;
  testAppId: string;
}
type Bot = Record<string, unknown> & { larkAppId: string };
function invalid(): never { throw new Error('deployment_bot_config_changed'); }
function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
function bots(value: unknown, input: DeploymentBotConfigInput): Bot[] {
  if (!Array.isArray(value) || value.some(bot => !object(bot) || typeof bot.larkAppId !== 'string')) invalid();
  const parsed = value as Bot[];
  if (new Set(parsed.map(bot => bot.larkAppId)).size !== parsed.length
    || input.primaryAppId === input.testAppId
    || !parsed.some(bot => bot.larkAppId === input.primaryAppId)
    || !parsed.some(bot => bot.larkAppId === input.testAppId)) invalid();
  return parsed;
}

export function snapshotDeploymentBotConfig(value: unknown, input: DeploymentBotConfigInput): unknown {
  return structuredClone(bots(value, input));
}

/** Keep the original configuration intact. Only new default-oncall bindings
 * with their matching tombstones may be added to the primary Bot. Existing
 * bindings, manual changes, permissions and the test Bot stay exact. */
export function assertDeploymentBotConfigCurrent(snapshot: unknown, value: unknown, input: DeploymentBotConfigInput): void {
  const before = bots(snapshot, input), after = structuredClone(bots(value, input));
  const original = before.find(bot => bot.larkAppId === input.primaryAppId)!;
  const current = after.find(bot => bot.larkAppId === input.primaryAppId)!;
  if (isDeepStrictEqual(original, current)) {
    if (!isDeepStrictEqual(before, after)) invalid();
    return;
  }
  const previousChats = original.oncallChats ?? [], nextChats = current.oncallChats ?? [];
  const previousTombs = original.defaultOncallAutoboundChats ?? [], nextTombs = current.defaultOncallAutoboundChats ?? [];
  if (!Array.isArray(previousChats) || !Array.isArray(nextChats)
    || !Array.isArray(previousTombs) || !Array.isArray(nextTombs)) invalid();
  const id = (chat: unknown): unknown => typeof chat === 'string' ? chat : object(chat) ? chat.chatId : undefined;
  const previousIds = previousChats.map(id), nextIds = nextChats.map(id);
  if ([...previousIds, ...nextIds, ...previousTombs, ...nextTombs].some(chat => typeof chat !== 'string')
    || new Set(previousIds).size !== previousIds.length || new Set(nextIds).size !== nextIds.length
    || new Set(previousTombs).size !== previousTombs.length || new Set(nextTombs).size !== nextTombs.length
    || !isDeepStrictEqual(nextChats.filter(chat => previousIds.includes(id(chat))), previousChats)
    || !isDeepStrictEqual(nextTombs.filter(chat => previousTombs.includes(chat)), previousTombs)) invalid();
  const additions = nextChats.filter(chat => !previousIds.includes(id(chat)));
  const addedTombs = nextTombs.filter(chat => !previousTombs.includes(chat));
  if (!additions.length || additions.length !== addedTombs.length
    || !object(original.defaultOncall) || original.defaultOncall.enabled !== true
    || typeof original.defaultOncall.workingDir !== 'string' || !original.defaultOncall.workingDir) invalid();
  for (const chat of additions) {
    if (!object(chat) || Object.keys(chat).some(key => !['chatId', 'workingDir'].includes(key))
      || typeof chat.chatId !== 'string' || !chat.chatId.startsWith('oc_')
      || chat.workingDir !== original.defaultOncall.workingDir
      || previousTombs.includes(chat.chatId) || !addedTombs.includes(chat.chatId)) invalid();
  }
  for (const key of ['oncallChats', 'defaultOncallAutoboundChats']) {
    if (Object.hasOwn(original, key)) current[key] = original[key]; else delete current[key];
  }
  if (!isDeepStrictEqual(before, after)) invalid();
}
