import { parseBotDefaultsTab, type BotDefaultsTab } from './bot-defaults.js';

/**
 * `#/bot-defaults` 路由的 hash 读写助手。
 *
 * 历史栈约定（修复 Oncall 值班页后退跳出问题）：
 * - 选中 / 切换 Bot 只做 replaceState，不新增历史条目（`?bot=<appId>` 始终准确记录当前 Bot）；
 * - 切入 `tab=oncall` 是一条明确的新历史条目（push），浏览器 Back 因此回到进入前的 Bot 配置页；
 * - 其余分类切换只 replace 当前条目上的 `tab`；
 * - `section` / `field` 是一次性落点参数，消费后清除；`tab` 是持久路由，保留并与实际分类对齐。
 *
 * 所有纯函数都不碰 DOM，方便单测；带 `CurrentHash` 的写函数做了无浏览器环境守卫。
 */

export const BOT_DEFAULTS_HASH_PATH = '#/bot-defaults';

export interface BotDefaultsHashQuery {
  provider: string | null;
  bot: string | null;
  tab: string | null;
  section: string | null;
  field: string | null;
  action: string | null;
}

export function parseBotDefaultsHash(hash: string): BotDefaultsHashQuery {
  const queryIndex = hash.indexOf('?');
  const params = new URLSearchParams(queryIndex < 0 ? '' : hash.slice(queryIndex + 1));
  return {
    provider: params.get('provider'),
    bot: params.get('bot'),
    tab: params.get('tab'),
    section: params.get('section'),
    field: params.get('field'),
    action: params.get('action'),
  };
}

export type BotDefaultsQueryPatch = Record<string, string | null | undefined>;

/**
 * 合并参数到一个 bot-defaults hash：`null` 删除参数，`undefined` 保持不变，
 * 其它值覆盖。未知参数（如 `action`）原样保留，参数顺序按 URLSearchParams 规则重排。
 */
export function withBotDefaultsQuery(hash: string, patch: BotDefaultsQueryPatch): string {
  const queryIndex = hash.indexOf('?');
  const path = queryIndex < 0 ? hash : hash.slice(0, queryIndex);
  const params = new URLSearchParams(queryIndex < 0 ? '' : hash.slice(queryIndex + 1));
  for (const [name, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    if (value === null || value === '') params.delete(name);
    else params.set(name, value);
  }
  const query = params.toString();
  return `${path}${query ? `?${query}` : ''}`;
}

/** 不带 tab 的 Bot 配置页 hash：`#/bot-defaults?bot=<appId>`（企微 / 钉钉带 provider）。 */
export function botDefaultsConfigHash(input: { bot?: string | null; provider?: string | null } = {}): string {
  const params = new URLSearchParams();
  if (input.provider) params.set('provider', input.provider);
  if (input.bot) params.set('bot', input.bot);
  const query = params.toString();
  return `${BOT_DEFAULTS_HASH_PATH}${query ? `?${query}` : ''}`;
}

/** 用 replaceState 改写当前 hash，不产生新历史条目、不触发 hashchange。 */
export function replaceCurrentHash(nextHash: string): void {
  if (typeof window === 'undefined' || typeof location === 'undefined' || typeof history === 'undefined') return;
  if (typeof history.replaceState !== 'function') return;
  history.replaceState(history.state, '', `${location.pathname}${location.search}${nextHash}`);
}

/**
 * 推入一条 hash 历史条目。走 `location.hash` 赋值而不是 pushState：浏览器会真正入栈并
 * 触发 hashchange（及 popstate），壳层与页面各自的监听器据此同步，行为与用户点链接一致。
 */
export function pushCurrentHash(nextHash: string): void {
  if (typeof window === 'undefined' || typeof location === 'undefined') return;
  location.hash = nextHash;
}

/**
 * 标记当前历史条目为「本页推入的 Oncall」。
 *
 * `location.hash=` 入栈的新条目 state 为 null，无法在推入时直接带 token；因此在
 * hashchange 监听器里用 replaceState 给当前条目补一个命名空间 token。该 token 随条目
 * 一起在 Back/Forward 间恢复，使 Forward 回到本页 Oncall 时仍能识别所有权，页内返回继续
 * 走 history.back() 而不是再 push 一条配置（否则会增长 history 并截断前进栈）。
 */
export const ONCALL_OWN_ENTRY_STATE_KEY = '__botmuxOncallOwnEntry';

export function tagCurrentEntryAsOncallOwn(): void {
  if (typeof history === 'undefined' || typeof history.replaceState !== 'function') return;
  const prev = history.state && typeof history.state === 'object' ? history.state as Record<string, unknown> : {};
  try {
    history.replaceState(
      { ...prev, [ONCALL_OWN_ENTRY_STATE_KEY]: true },
      '',
      `${location.pathname ?? ''}${location.search ?? ''}${location.hash ?? ''}`,
    );
  } catch {
    // 某些测试桩 / 受限环境拒绝 replaceState；本次事件的所有权仍由调用方的 pending 标记保证。
  }
}

/** 当前历史条目是否带「本页 Oncall」token（Back/Forward 恢复后同样成立）。 */
export function currentEntryIsOncallOwn(): boolean {
  if (typeof history === 'undefined' || !history.state || typeof history.state !== 'object') return false;
  return (history.state as Record<string, unknown>)[ONCALL_OWN_ENTRY_STATE_KEY] === true;
}

/** 归一化分类：旧 memory 分类迁入高级；未知 / 空值回落到 common。 */
export function canonicalTab(tab: BotDefaultsTab | string | null | undefined): BotDefaultsTab {
  const parsed = parseBotDefaultsTab(tab);
  return parsed === 'memory' ? 'advanced' : parsed ?? 'common';
}

export function botDefaultsRouteTab(query: BotDefaultsHashQuery): BotDefaultsTab {
  const lark = !query.provider || query.provider === 'lark' || query.provider === 'feishu';
  if (lark && query.bot && query.tab === null && query.section === null && query.field === null) return 'overview';
  if (!lark && query.tab === 'overview') return 'common';
  return canonicalTab(query.tab);
}

/**
 * 同一路由下的 query 变化是否可以只做原地状态同步。
 *
 * 只含 bot/provider/tab 的变化由页面自己的 hashchange 监听同步；一旦带了 `section` /
 * `field` 这类一次性落点参数（典型来源：在本页打开 ⌘K 选区块），或桌面壳的一次性
 * `open` 动作，仍需壳层整页重挂来重新消费 / 定位，否则副作用不会执行。这也与需求
 * 「仅 query（bot/tab）变化时原地同步」一致。
 */
export function botDefaultsQuerySyncsInPlace(hash: string): boolean {
  const queryIndex = hash.indexOf('?');
  if (queryIndex < 0) return true;
  const params = new URLSearchParams(hash.slice(queryIndex + 1));
  // 旧 memory 分类需要整页重挂一次，让 deep-link 消费逻辑展开并定位到高级里的长期记忆。
  if (params.get('tab') === 'memory') return false;
  return !params.has('section') && !params.has('field') && !params.has('open');
}

/**
 * 一次同路径 hashchange 是否可原地同步：真实来源 `from`、目标 `to`、以及当前实际挂载条目
 * `mountedHash` 三者都不能带一次性落点参数。
 *
 * 只查 from/to 不够：跨页 locale 重写可能把 URL 带到别的路径却不重挂（routedHash 仍保留
 * 带 section/field 的旧 bot-defaults hash），随后从 locale 绕行回到干净目标时，from/to 都
 * 干净但挂载页仍藏着未消费的旧深链；若原地同步会保留旧 deepLinkRef，在数据到达后覆盖新分类。
 * mountedHash 由壳层在更新 routedHash 之前传入。
 */
export function botDefaultsQueryTransitionSyncable(fromHash: string, toHash: string, mountedHash: string): boolean {
  return botDefaultsQuerySyncsInPlace(fromHash)
    && botDefaultsQuerySyncsInPlace(toHash)
    && botDefaultsQuerySyncsInPlace(mountedHash);
}
