export type OncallForwardMode = 'none' | 'individual' | 'merge';
export type OncallFlowMode = 'direct' | 'classify';
export type OncallFormDisplay = 'native' | 'thread_card';

/** Fold legacy persisted 'private_card' configs into 'thread_card' at the single normalization boundary. */
export function normalizeOncallFormDisplay(value: unknown): OncallFormDisplay {
  if (value === 'private_card') return 'thread_card';
  if (value === 'native' || value === 'thread_card') return value;
  throw new Error('Invalid Oncall formDisplay');
}

function canonicalFormDisplay(value: string | undefined): OncallFormDisplay | undefined {
  return value === 'private_card' ? 'thread_card' : value as OncallFormDisplay | undefined;
}
export type OncallCustomFormMode = 'native' | 'botmux';
export type OncallButtonConfig = { timing?: 'first' | 'final'; minTurns?: number };

export interface OncallRouteTarget {
  tenantId: number;
  typeId?: number;
  region?: string;
}

export interface OncallRouteOverrides {
  forwardMode?: OncallForwardMode;
  formDisplay?: OncallFormDisplay;
  customFormMode?: OncallCustomFormMode;
  button?: OncallButtonConfig;
}

export interface OncallRouteRule {
  id: string;
  name?: string;
  chatIds: string[];
  privateIntakeChatIds?: string[];
  target: OncallRouteTarget;
  flowMode: OncallFlowMode;
  overrides?: OncallRouteOverrides;
}

export interface OncallGroupPolicy {
  enabled: boolean;
  chatIds: string[];
  privateIntakeChatIds?: string[];
  flowMode?: OncallFlowMode;
  formDisplay?: OncallFormDisplay;
  customFormMode?: OncallCustomFormMode;
  forwardMode?: OncallForwardMode;
  identitySource?: 'bot' | 'shared';
  button?: OncallButtonConfig;
  routes?: OncallRouteRule[];
}

export interface ResolvedOncallGroupPolicy extends OncallGroupPolicy {
  routeId?: string;
  routeTarget?: OncallRouteTarget;
}

function normalizeButton(value: unknown): OncallButtonConfig {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('button must be an object');
  const button = value as Record<string, unknown>;
  if (Object.keys(button).some(key => !['timing', 'minTurns'].includes(key))) throw new Error('Unknown Oncall button field');
  if (button.timing !== undefined && !['first', 'final'].includes(button.timing as string)) throw new Error('Invalid Oncall button timing');
  if (button.minTurns !== undefined && (!Number.isInteger(button.minTurns) || Number(button.minTurns) < 1 || Number(button.minTurns) > 100)) throw new Error('minTurns must be between 1 and 100');
  const result: OncallButtonConfig = {};
  if (button.timing !== undefined) result.timing = button.timing as 'first' | 'final';
  if (button.minTurns !== undefined) result.minTurns = button.minTurns as number;
  return result;
}

function normalizeRouteTarget(value: unknown): OncallRouteTarget {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Oncall 路由目标配置无效');
  const target = value as Record<string, unknown>;
  if (Object.keys(target).some(key => !['tenantId', 'typeId', 'region'].includes(key))) throw new Error('Oncall 业务目标包含未知字段');
  if (!Number.isSafeInteger(target.tenantId) || Number(target.tenantId) <= 0
    || (target.typeId !== undefined && (!Number.isSafeInteger(target.typeId) || Number(target.typeId) <= 0))
    || (target.region !== undefined && (typeof target.region !== 'string' || !target.region.trim()))) {
    throw new Error('请填写有效的 Oncall 业务线、区域和分类');
  }
  return {
    tenantId: target.tenantId as number,
    ...(target.typeId !== undefined ? { typeId: target.typeId as number } : {}),
    ...(target.region !== undefined ? { region: (target.region as string).trim() } : {}),
  };
}

function normalizeRouteOverrides(value: unknown): OncallRouteOverrides | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('overrides must be an object');
  const input = value as Record<string, unknown>;
  if (Object.keys(input).some(key => !['forwardMode', 'formDisplay', 'customFormMode', 'button'].includes(key))) {
    throw new Error('Unknown Oncall route override field');
  }
  const result: OncallRouteOverrides = {};
  if (input.forwardMode !== undefined) {
    if (!['none', 'individual', 'merge'].includes(input.forwardMode as string)) throw new Error('Invalid Oncall forwardMode');
    result.forwardMode = input.forwardMode as OncallForwardMode;
  }
  if (input.formDisplay !== undefined) result.formDisplay = normalizeOncallFormDisplay(input.formDisplay);
  if (input.customFormMode !== undefined) {
    if (!['native', 'botmux'].includes(input.customFormMode as string)) throw new Error('Invalid Oncall customFormMode');
    result.customFormMode = input.customFormMode as OncallCustomFormMode;
  }
  if (input.button !== undefined) {
    const button = normalizeButton(input.button);
    if (button.timing !== undefined || button.minTurns !== undefined) result.button = button;
  }
  return Object.keys(result).length ? result : undefined;
}

function normalizeRoutes(value: unknown): OncallRouteRule[] {
  if (!Array.isArray(value) || value.length > 100) throw new Error('routes must be an array of at most 100 rules');
  const seenIds = new Set<string>();
  const seenChats = new Set<string>();
  return value.map(item => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error('route must be an object');
    const input = item as Record<string, unknown>;
    if (Object.keys(input).some(key => !['id', 'name', 'chatIds', 'privateIntakeChatIds', 'target', 'flowMode', 'overrides'].includes(key))) {
      throw new Error('Unknown Oncall route field');
    }
    const id = typeof input.id === 'string' ? input.id.trim() : '';
    if (!id || id.length > 64) throw new Error('Invalid Oncall route id');
    if (seenIds.has(id)) throw new Error('Duplicate Oncall route id');
    seenIds.add(id);
    let name: string | undefined;
    if (input.name !== undefined) {
      if (typeof input.name !== 'string' || input.name.trim().length > 80) throw new Error('Invalid Oncall route name');
      const trimmed = input.name.trim();
      if (trimmed) name = trimmed;
    }
    if (!Array.isArray(input.chatIds) || input.chatIds.length > 500
      || input.chatIds.some(chatId => typeof chatId !== 'string' || !/^oc_[a-zA-Z0-9]+$/.test(chatId))) {
      throw new Error('chatIds must contain group chat IDs');
    }
    const chatIds = [...new Set(input.chatIds as string[])];
    for (const chatId of chatIds) {
      if (seenChats.has(chatId)) throw new Error('同一群聊只能归属一条 Oncall 路由规则');
      seenChats.add(chatId);
    }
    if (input.privateIntakeChatIds !== undefined && (!Array.isArray(input.privateIntakeChatIds)
      || input.privateIntakeChatIds.length > 500
      || input.privateIntakeChatIds.some(chatId => typeof chatId !== 'string' || !chatIds.includes(chatId)))) {
      throw new Error('仅私聊处理群必须属于 Oncall 适用群');
    }
    const privateIntakeChatIds = Array.isArray(input.privateIntakeChatIds) && input.privateIntakeChatIds.length
      ? [...new Set(input.privateIntakeChatIds as string[])]
      : undefined;
    const target = normalizeRouteTarget(input.target);
    if (!['direct', 'classify'].includes(input.flowMode as string)) throw new Error('Invalid Oncall flowMode');
    const overrides = normalizeRouteOverrides(input.overrides);
    return {
      id,
      ...(name !== undefined ? { name } : {}),
      chatIds,
      ...(privateIntakeChatIds ? { privateIntakeChatIds } : {}),
      target,
      flowMode: input.flowMode as OncallFlowMode,
      ...(overrides ? { overrides } : {}),
    };
  });
}

export function normalizeOncallGroupPolicy(value: unknown): OncallGroupPolicy {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('oncallGroup must be an object');
  const input = value as Record<string, unknown>;
  if (Object.keys(input).some(key => !['enabled', 'chatIds', 'privateIntakeChatIds', 'flowMode', 'formDisplay', 'customFormMode', 'forwardMode', 'identitySource', 'button', 'routes'].includes(key))) throw new Error('Unknown oncallGroup field');
  if (input.enabled !== undefined && typeof input.enabled !== 'boolean') throw new Error('enabled must be boolean');
  if (input.chatIds !== undefined && (!Array.isArray(input.chatIds) || input.chatIds.length > 500
    || input.chatIds.some(id => typeof id !== 'string' || !/^oc_[a-zA-Z0-9]+$/.test(id)))) {
    throw new Error('chatIds must contain group chat IDs');
  }
  if (input.privateIntakeChatIds !== undefined && (!Array.isArray(input.privateIntakeChatIds)
    || input.privateIntakeChatIds.length > 500
    || input.privateIntakeChatIds.some(id => typeof id !== 'string' || !(input.chatIds as unknown[] | undefined)?.includes(id)))) {
    throw new Error('仅私聊处理群必须属于 Oncall 适用群');
  }
  if (input.flowMode !== undefined && !['direct', 'classify'].includes(input.flowMode as string)) throw new Error('Invalid Oncall flowMode');
  const formDisplay = input.formDisplay !== undefined ? normalizeOncallFormDisplay(input.formDisplay) : undefined;
  if (input.customFormMode !== undefined && !['native', 'botmux'].includes(input.customFormMode as string)) throw new Error('Invalid Oncall customFormMode');
  if (input.forwardMode !== undefined && !['none', 'individual', 'merge'].includes(input.forwardMode as string)) throw new Error('Invalid Oncall forwardMode');
  if (input.identitySource !== undefined && !['bot', 'shared'].includes(input.identitySource as string)) throw new Error('Invalid Oncall identitySource');
  const result: OncallGroupPolicy = { enabled: input.enabled === true, chatIds: [...new Set((input.chatIds ?? []) as string[])] };
  if (Array.isArray(input.privateIntakeChatIds) && input.privateIntakeChatIds.length) {
    result.privateIntakeChatIds = [...new Set(input.privateIntakeChatIds as string[])];
  }
  if (input.flowMode !== undefined) result.flowMode = input.flowMode as OncallFlowMode;
  if (formDisplay !== undefined) result.formDisplay = formDisplay;
  if (input.customFormMode !== undefined) result.customFormMode = input.customFormMode as OncallCustomFormMode;
  if (input.forwardMode !== undefined) result.forwardMode = input.forwardMode as OncallForwardMode;
  if (input.identitySource !== undefined) result.identitySource = input.identitySource as 'bot' | 'shared';
  if (input.button !== undefined) {
    const button = normalizeButton(input.button);
    result.button = { timing: button.timing, minTurns: button.minTurns };
  }
  if (input.routes !== undefined) {
    const routes = normalizeRoutes(input.routes);
    if (routes.length) {
      const allChatIds = [...new Set(routes.flatMap(route => route.chatIds))];
      const allPrivate = [...new Set(routes.flatMap(route => route.privateIntakeChatIds ?? []))];
      // These derived unions are persisted and parsed again on the next load.
      // Enforce the same global bound now so normalization never emits a value
      // that its own input validation would reject.
      if (allChatIds.length > 500) throw new Error('chatIds must contain group chat IDs');
      if (allPrivate.length > 500) throw new Error('仅私聊处理群必须属于 Oncall 适用群');
      result.routes = routes;
      result.chatIds = allChatIds;
      if (allPrivate.length) result.privateIntakeChatIds = allPrivate;
      else delete result.privateIntakeChatIds;
    }
  }
  return result;
}

export function hasOncallGroupChat(policy: OncallGroupPolicy | undefined, chatId: string): boolean {
  if (!policy) return false;
  if (policy.routes?.length) return policy.routes.some(route => route.chatIds.includes(chatId));
  return policy.chatIds.includes(chatId);
}

export function oncallGroupEnabled(policy: OncallGroupPolicy | undefined, chatId: string): boolean {
  return policy?.enabled === true && hasOncallGroupChat(policy, chatId);
}

export function resolveEffectiveOncallPolicy(
  policy: OncallGroupPolicy | undefined,
  groupChatId?: string,
): ResolvedOncallGroupPolicy | undefined {
  if (!policy) return undefined;
  if (!policy.routes?.length) {
    const formDisplay = canonicalFormDisplay(policy.formDisplay);
    return formDisplay === policy.formDisplay ? policy : { ...policy, formDisplay };
  }
  if (!groupChatId) return undefined;
  const route = policy.routes.find(item => item.chatIds.includes(groupChatId));
  if (!route) return undefined;
  const buttonTiming = route.overrides?.button?.timing ?? policy.button?.timing;
  const buttonMinTurns = route.overrides?.button?.minTurns ?? policy.button?.minTurns;
  const button = buttonTiming !== undefined || buttonMinTurns !== undefined
    ? { timing: buttonTiming, minTurns: buttonMinTurns }
    : undefined;
  return {
    enabled: policy.enabled,
    chatIds: route.chatIds,
    ...(route.privateIntakeChatIds?.length ? { privateIntakeChatIds: route.privateIntakeChatIds } : {}),
    flowMode: route.flowMode,
    formDisplay: canonicalFormDisplay(route.overrides?.formDisplay ?? policy.formDisplay),
    customFormMode: route.overrides?.customFormMode ?? policy.customFormMode,
    forwardMode: route.overrides?.forwardMode ?? policy.forwardMode,
    identitySource: policy.identitySource,
    ...(button ? { button } : {}),
    routeId: route.id,
    routeTarget: route.target,
  };
}

/** Stable snapshot of only the matched route (or single-rule policy) so edits to
 * an unrelated route do not invalidate in-flight drafts or card actions. */
export function effectiveOncallPolicySnapshot(policy: OncallGroupPolicy | undefined, groupChatId?: string): string {
  const effective = resolveEffectiveOncallPolicy(policy, groupChatId);
  if (!effective) return 'undefined';
  return JSON.stringify({
    enabled: effective.enabled,
    routeId: effective.routeId,
    chatIds: effective.chatIds,
    privateIntakeChatIds: effective.privateIntakeChatIds,
    flowMode: effective.flowMode,
    formDisplay: effective.formDisplay,
    customFormMode: effective.customFormMode,
    forwardMode: effective.forwardMode,
    identitySource: effective.identitySource,
    button: effective.button,
    routeTarget: effective.routeTarget,
  });
}

/** Keep already issued native form attempts valid when the display preference changes. */
export function nativeFormPolicyFingerprint(policy: OncallGroupPolicy | undefined, groupChatId?: string): string | undefined {
  const effective = groupChatId || !policy?.routes?.length ? resolveEffectiveOncallPolicy(policy, groupChatId) : policy;
  if (!effective) return;
  const { customFormMode: _mode, routes: _routes, ...handoffPolicy } = effective;
  return JSON.stringify(handoffPolicy);
}

/** Issued forms keep their submission policy. Button settings and the list of
 * other authorized groups have no bearing on this source's live access check. */
export function nativeFormPolicyMatches(policy: OncallGroupPolicy | undefined, issued: string, groupChatId?: string): boolean {
  const effective = groupChatId || !policy?.routes?.length ? resolveEffectiveOncallPolicy(policy, groupChatId) : policy;
  if (!effective) return false;
  try {
    const previous = JSON.parse(issued) as ResolvedOncallGroupPolicy & { formDisplay?: string };
    return previous.enabled === effective.enabled && previous.flowMode === effective.flowMode
      && canonicalFormDisplay(previous.formDisplay) === canonicalFormDisplay(effective.formDisplay)
      && (previous.identitySource ?? 'bot') === (effective.identitySource ?? 'bot')
      && (previous.forwardMode ?? 'individual') === (effective.forwardMode ?? 'individual');
  } catch { return false; }
}

/** Private delivery is an independent privacy setting. Turning off human Oncall does not expose answers. */
export function oncallPrivateIntakeEnabled(policy: OncallGroupPolicy | undefined, sourceChatId: string): boolean {
  if (!policy) return false;
  if (policy.routes?.length) return policy.routes.some(route => route.privateIntakeChatIds?.includes(sourceChatId) === true);
  return policy.privateIntakeChatIds?.includes(sourceChatId) === true;
}
