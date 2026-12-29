import { getBot } from '../bot-registry.js';
import { isRemoteBackendId } from './remote-cli-ids.js';
import type { ModelPin } from './model-pin.js';

type Row = {
  larkAppId?: string;
  chatId?: string;
  chatType?: string;
  creatorOpenId?: string;
  creationSource?: string;
  title?: string;
  chatDisplayName?: string;
  cliId?: string;
  backendType?: string;
  codexProfile?: string | null;
  wrapperCli?: string | null;
  cliLaunchMode?: unknown;
  cliLaunchSnapshot?: { cliId?: string; wrapperCli?: string | null; cliLaunchMode?: unknown };
  adoptedFrom?: unknown;
  existingAppServerEndpoint?: unknown;
  sharedServer?: unknown;
  modelPin?: ModelPin;
  codexRouteExcluded?: boolean;
  codexRouteTaskId?: string;
};

function policy(app?: string) {
  if (!app) return;
  let bot;
  try { bot = getBot(app); } catch { return; }
  const cfg = bot?.config;
  const rule = cfg?.codexModelRoute;
  if (!rule || cfg.cliId !== 'codex' || cfg.wrapperCli || cfg.cliLaunchMode || cfg.codexProfile
    || cfg.codexRpcInput !== false || !cfg.customModelsOnly || !cfg.customModels?.length
    || cfg.customModels.includes(rule.model) || cfg.model === rule.model) return;
  return { rule, base: cfg.customModels, labels: cfg.modelDisplayNames, users: bot.resolvedAllowedUsers };
}

function excluded(words: string[], ...texts: (string | undefined)[]) {
  return words.some(word => texts.some(text => text?.toLowerCase().includes(word)));
}

/** Record the initial exclusion only. Ordinary prompts must never opt a group into a paid default. */
export function stampRoute(row: Row, prompt: string) {
  if (row.creationSource !== 'ordinary-feishu' || row.chatType !== 'group' || row.codexRouteExcluded !== undefined) return;
  const route = policy(row.larkAppId);
  if (!route || !eligible(row, row.larkAppId)) return;
  const text = prompt.match(/<user_message>([\s\S]*?)<\/user_message>/)?.[1] ?? prompt;
  row.codexRouteExcluded = excluded(route.rule.excludeKeywords, text, row.title, row.chatDisplayName);
}

function eligible(row: Row, app?: string) {
  const launch = row.cliLaunchSnapshot;
  return row.larkAppId === app && !!row.chatId && row.cliId === 'codex'
    && (!launch || launch.cliId === 'codex') && !launch?.wrapperCli && !launch?.cliLaunchMode
    && !row.wrapperCli && !row.cliLaunchMode && !row.codexProfile && !row.adoptedFrom
    && !row.sharedServer && !row.existingAppServerEndpoint && !isRemoteBackendId(row.backendType ?? '')
    && (row.creationSource === 'ordinary-feishu' || row.creationSource === 'schedule');
}

export function routeMenu(app?: string, row?: Row) {
  if (!row || !eligible(row, app)) return;
  const p = policy(app);
  if (!p) return;
  const { rule, base, labels, users } = p;
  const chat = row.chatId!;
  const denied = row.codexRouteExcluded || rule.excludeChats.includes(chat)
    || excluded(rule.excludeKeywords, row.title, row.chatDisplayName);
  const scheduled = row.creationSource === 'schedule';
  const group = row.chatType === 'group';
  const dm = row.chatType === 'p2p' && !!row.creatorOpenId && users.includes(row.creatorOpenId);
  const available = !denied && (scheduled
    ? !!row.codexRouteTaskId && rule.defaultTasks.includes(row.codexRouteTaskId)
    : group || dm);
  const useByDefault = available && (scheduled || rule.defaultChats.includes(chat));
  const models = !available ? base : useByDefault ? [rule.model, ...base] : [...base, rule.model];
  return { models, modelLabels: labels, replaceBuiltIn: false, base, useByDefault,
    alternate: rule.model, provider: rule.provider, port: rule.port };
}

/** A topic header and an owner confirming a setup card do not confer operator rights. */
function authorizedPin(app: string, pin: ModelPin) {
  return (pin.source === 'card' || pin.source === 'command') && !!pin.setBy
    && !!policy(app)?.users.includes(pin.setBy);
}

export function routeModel(row: Row, fallback?: string) {
  const menu = routeMenu(row.larkAppId, row);
  if (!menu) return row.modelPin?.codexAlternate && row.modelPin.model === fallback ? undefined : fallback;
  const pin = row.modelPin;
  if (pin && menu.base.includes(pin.model)) return pin.model;
  if (menu.useByDefault) return menu.alternate;
  if (pin?.model === menu.alternate && menu.models.includes(pin.model)
    && authorizedPin(row.larkAppId!, pin)) return pin.model;
  // Leave an unset model unset: the existing instance pool owns the default.
  return fallback && !menu.base.includes(fallback) ? menu.base[0] : fallback;
}

export function workerRoute(row: Row) {
  const menu = routeMenu(row.larkAppId, row);
  if (!menu?.models.includes(menu.alternate)) return;
  return { model: menu.alternate, provider: menu.provider, port: menu.port };
}

type ScheduledTarget = {
  session: Row;
  initConfig?: { model?: string; codexModelRoute?: { model: string } };
};

export function usesRoutedConversation(app: string, id: string, current?: ScheduledTarget) {
  if (!current) return false;
  const { session, initConfig } = current;
  if (session.creationSource === 'schedule' && session.codexRouteTaskId === id
    && routeMenu(app, session)?.useByDefault) return false;
  // Clearing a pin changes the next launch, not the CLI currently accepting input.
  if (initConfig?.codexModelRoute && initConfig.model === initConfig.codexModelRoute.model) return true;
  const menu = routeMenu(app, session);
  return !!menu && (menu.useByDefault || session.modelPin?.model === menu.alternate);
}

export function separateSchedule(app: string, chat: string, id: string, current?: ScheduledTarget) {
  const p = policy(app);
  return usesRoutedConversation(app, id, current)
    || !!p && (p.rule.defaultTasks.includes(id) || p.rule.defaultChats.includes(chat));
}

export function scheduleRoute(app: string, id: string, text: string) {
  const p = policy(app);
  if (p && p.rule.defaultTasks.includes(id) && !excluded(p.rule.excludeKeywords, text)) return id;
}

export function canPickDormantRoute(ds: import('./types.js').DaemonSession) {
  return !ds.worker && !!ds.session.suspendedColdResume && !ds.adoptedFrom && !ds.initConfig?.adoptMode
    && !!routeMenu(ds.larkAppId, ds.session);
}
