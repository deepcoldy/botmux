import { Buffer } from 'node:buffer';
import type { CardActionData } from '../../../im/lark/card-handler.js';
import { loopbackFetch, type LoopbackFetchInit } from '../../loopback-fetch.js';
import { logger } from '../../../utils/logger.js';
import {
  isBotmuxCardAction,
  isPluginMicroFeedbackAction,
  parsePluginMicroFeedbackVerdict,
} from '../../card-action-namespace.js';
import {
  withPluginMicroFeedbackPolicy,
  type InteractiveCardCallbackPolicy,
} from '../../card-callback-policy.js';
import { readPluginRegistry } from '../../../services/plugin-registry-store.js';
import {
  collectDefaultPluginForbiddenPorts,
  resolveRunningPluginServiceTarget,
  type PluginLoopbackTargetResult,
} from '../webhooks/service-target.js';
import type {
  InstalledPluginRecord,
  PluginCardActionsContribution,
  PluginRegistryFile,
  PluginServiceState,
} from '../types.js';
import { readPluginCardActionToken } from './auth.js';
import type { PluginHostPrivileges } from '../commands/protocol.js';
import type { CardActionProvenance, CardActionProvenanceSource } from '../card-action-provenance.js';
import {
  buildPluginCardActionRequest,
  parsePluginCardActionResponse,
  parsePluginMicroFeedbackPayload,
  pluginCardActionLegacyName,
  pluginCardActionMessageId,
  pluginCardActionName,
  PLUGIN_CARD_ACTION_REQUEST_MAX_BYTES,
  PLUGIN_CARD_ACTION_RESPONSE_MAX_BYTES,
  PLUGIN_CARD_ACTION_SCHEMA_VERSION,
  PLUGIN_CARD_ACTION_TIMEOUT_MS,
  type PluginCardActionAck,
  type PluginMicroFeedbackPayload,
} from './protocol.js';

export interface PluginCardActionGatewayLogger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

export interface PluginCardActionGatewayOptions {
  resolvePluginIds(larkAppId: string): readonly string[];
  fallback?: (data: CardActionData, larkAppId: string) => unknown | Promise<unknown>;
  /** Host-computed operator authority forwarded to the plugin. Omitted = field not sent. */
  resolvePrivileges?: (larkAppId: string, data: CardActionData) => PluginHostPrivileges | Promise<PluginHostPrivileges>;
  readRegistry?: () => PluginRegistryFile;
  resolveTarget?: (pluginId: string) => PluginLoopbackTargetResult;
  readServiceState?: (pluginId: string) => PluginServiceState | undefined;
  readToken?: (pluginId: string) => string;
  forbiddenPorts?: () => ReadonlySet<number>;
  request?: (url: string, init: LoopbackFetchInit) => Promise<Response>;
  log?: PluginCardActionGatewayLogger;
  timeoutMs?: number;
  requestMaxBytes?: number;
  responseMaxBytes?: number;
  now?: () => number;
  /** Look up the recorded sender plugin for the clicked card message (name channel binding). */
  readProvenance?: (messageId: string) => CardActionProvenance | undefined;
  /** Record/refresh card-sender provenance. `rebind` is reserved for a verified
   *  successful card-action response that replaces the message's card content
   *  (the responding plugin becomes the new owner). */
  recordProvenance?: (input: {
    messageId: string; larkAppId: string; pluginId: string; source: CardActionProvenanceSource; rebind?: boolean;
  }) => void;
  /**
   * Two-phase cross-plugin rebind (Kimi P2-4): when provided, a validated
   * replacement-card response with `rebind=true` is STAGED instead of written
   * immediately; the returned token is attached to the ack envelope and the
   * event dispatcher commits it only after the real Lark update succeeds (or
   * rolls back on failure). When omitted (unit tests / other callers) the
   * gateway writes the rebind immediately via `recordProvenance`.
   */
  stageResponseRebind?: (input: { messageId: string; larkAppId: string; pluginId: string }) => string | undefined;
}

export type PluginCardActionRoutingRecord = Pick<InstalledPluginRecord, 'id' | 'contributions'>;

export type PluginCardActionRouteResolution =
  | { kind: 'unmatched' }
  | { kind: 'matched'; record: PluginCardActionRoutingRecord; contribution: PluginCardActionsContribution }
  | { kind: 'conflict'; pluginIds: string[]; selectorType: 'action' | 'prefix'; selector: string };

const safeLogField = (value: unknown, fallback = '?'): string => {
  if (typeof value !== 'string' || !value) return fallback;
  return value.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 256);
};

const safeErrorCode = (error: unknown): string => {
  if (error instanceof Error && error.name === 'AbortError') return 'plugin_card_action_timeout';
  const message = error instanceof Error ? error.message : '';
  if (/^(?:invalid_)?plugin_card_action_[a-z_]+(?::\d{3})?$/.test(message)) return message;
  if (/^(?:invalid_|unsafe_)?plugin_card_action_token/.test(message)) {
    return 'plugin_card_action_token_unavailable';
  }
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (typeof code === 'string' && /^[A-Z0-9_]{1,40}$/.test(code)) return `transport_${code}`;
  return 'plugin_card_action_internal_error';
};

const contributionFor = (record: PluginCardActionRoutingRecord): PluginCardActionsContribution | undefined => {
  const contribution = record.contributions?.cardActions;
  if (!contribution || contribution.schemaVersion !== PLUGIN_CARD_ACTION_SCHEMA_VERSION) return undefined;
  if (
    typeof contribution.endpoint !== 'string'
    || !contribution.endpoint.startsWith('/')
    || contribution.endpoint.startsWith('//')
    || contribution.endpoint.includes('\\')
    || contribution.endpoint.includes('?')
    || contribution.endpoint.includes('#')
  ) return undefined;
  if (
    contribution.actions !== undefined
    && (!Array.isArray(contribution.actions) || contribution.actions.some(value => typeof value !== 'string'))
  ) return undefined;
  if (
    contribution.actionPrefixes !== undefined
    && (!Array.isArray(contribution.actionPrefixes) || contribution.actionPrefixes.some(value => typeof value !== 'string'))
  ) return undefined;
  if (contribution.microFeedback !== undefined && contribution.microFeedback !== true) return undefined;
  return contribution;
};

const boundedLimit = (candidate: number | undefined, maximum: number): number => {
  if (candidate === undefined) return maximum;
  if (!Number.isFinite(candidate) || candidate < 1) return 1;
  return Math.min(maximum, Math.floor(candidate));
};

export const resolvePluginCardActionRoute = (
  records: readonly PluginCardActionRoutingRecord[],
  actionName: string,
): PluginCardActionRouteResolution => {
  // Micro-feedback actions are routed exclusively by card provenance, never via
  // global selector matching (defense-in-depth against tampered/legacy registries).
  if (isPluginMicroFeedbackAction(actionName)) return { kind: 'unmatched' };
  const candidates = records
    .map(record => ({ record, contribution: contributionFor(record) }))
    .filter((entry): entry is { record: PluginCardActionRoutingRecord; contribution: PluginCardActionsContribution } => (
      entry.contribution !== undefined
    ));

  const exact = candidates.filter(({ contribution }) => contribution.actions?.includes(actionName));
  if (exact.length > 1) {
    return {
      kind: 'conflict',
      pluginIds: exact.map(({ record }) => record.id),
      selectorType: 'action',
      selector: actionName,
    };
  }
  if (exact.length === 1) return { kind: 'matched', ...exact[0] };

  const prefixes = candidates.flatMap(({ record, contribution }) => (
    (contribution.actionPrefixes ?? [])
      .filter(prefix => actionName.startsWith(prefix))
      .map(prefix => ({ record, contribution, prefix }))
  ));
  if (prefixes.length === 0) return { kind: 'unmatched' };
  const longest = Math.max(...prefixes.map(entry => entry.prefix.length));
  const selected = prefixes.filter(entry => entry.prefix.length === longest);
  const pluginIds = [...new Set(selected.map(entry => entry.record.id))];
  if (pluginIds.length > 1) {
    return {
      kind: 'conflict',
      pluginIds,
      selectorType: 'prefix',
      selector: selected[0].prefix,
    };
  }
  return {
    kind: 'matched',
    record: selected[0].record,
    contribution: selected[0].contribution,
  };
};

/**
 * Build the send-time / response-card callback policy for one enabled plugin.
 * Shared across `botmux send --plugin-card-action`, plugin slash-command reply
 * cards, and card-action replacement cards so selector and micro-feedback rules
 * stay identical everywhere.
 */
export const createPluginCardCallbackPolicy = (
  enabledRecords: readonly PluginCardActionRoutingRecord[],
  pluginId: string,
): InteractiveCardCallbackPolicy => {
  const ownerRecord = enabledRecords.find(record => record.id === pluginId);
  const ownerContribution = ownerRecord ? contributionFor(ownerRecord) : undefined;
  const allowsMicroFeedback = ownerContribution?.microFeedback === true;
  return withPluginMicroFeedbackPolicy({
    allowsAction(candidate: string): boolean {
      if (isBotmuxCardAction(candidate)) return false;
      const route = resolvePluginCardActionRoute(enabledRecords, candidate);
      return route.kind === 'matched' && route.record.id === pluginId;
    },
  }, allowsMicroFeedback);
};

export const readResponseBodyLimited = async (response: Response, maxBytes: number): Promise<string> => {
  const contentLength = Number(response.headers.get('content-length'));
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    await response.body?.cancel().catch(() => {});
    throw new Error('plugin_card_action_response_too_large');
  }
  if (!response.body) return '';
  const reader = response.body.getReader();
  let chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error('plugin_card_action_response_too_large');
      }
      chunks = [...chunks, value];
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks.map(chunk => Buffer.from(chunk)), total).toString('utf8');
};

export const assertServicePort = (
  state: PluginServiceState | undefined,
  pluginId: string,
  forbiddenPorts?: () => ReadonlySet<number>,
): number => {
  if (state?.pluginId !== pluginId || state.status !== 'online') {
    throw new Error('plugin_card_action_service_offline');
  }
  if (!Number.isInteger(state.port) || state.port! < 1 || state.port! > 65_535) {
    throw new Error('plugin_card_action_service_port_invalid');
  }
  let forbidden: Set<number>;
  try {
    forbidden = collectDefaultPluginForbiddenPorts(forbiddenPorts);
  } catch {
    throw new Error('plugin_card_action_service_port_forbidden');
  }
  if (forbidden.has(state.port!)) {
    throw new Error('plugin_card_action_service_port_forbidden');
  }
  return state.port!;
};

export interface ResolvePluginGatewayTargetDeps {
  resolveTarget?: (pluginId: string) => PluginLoopbackTargetResult;
  readServiceState?: (pluginId: string) => PluginServiceState | undefined;
  readToken: (pluginId: string) => string;
  forbiddenPorts?: () => ReadonlySet<number>;
}

/**
 * Resolve a verified loopback target for plugin card-action and slash-command
 * gateways. Production callers never inject `readServiceState` and always go
 * through `resolveRunningPluginServiceTarget()` (live supervisor / OS PID
 * birth identity + `collectDefaultPluginForbiddenPorts()`). Legacy test
 * callers injecting `readServiceState` still enforce forbidden ports, and any
 * state carrying `pid`/`processStart` is also verified against the live OS
 * process identity.
 */
export const resolvePluginGatewayTarget = (
  pluginId: string,
  deps: ResolvePluginGatewayTargetDeps,
): { host: '127.0.0.1'; port: number; token: string } => {
  const unwrapTarget = (target: PluginLoopbackTargetResult): { host: '127.0.0.1'; port: number; token: string } => {
    if (!target.ok) {
      throw new Error(
        target.error === 'plugin_service_token_unavailable'
          ? 'plugin_card_action_token_unavailable'
          : 'plugin_card_action_service_offline',
      );
    }
    return { host: target.host, port: target.port, token: target.token };
  };

  if (deps.resolveTarget) {
    return unwrapTarget(deps.resolveTarget(pluginId));
  }

  if (deps.readServiceState) {
    const state = deps.readServiceState(pluginId);
    if (state && (state.pid !== undefined || state.processStart !== undefined)) {
      return unwrapTarget(resolveRunningPluginServiceTarget(pluginId, {
        readServiceState: () => state,
        hasSupervisorFiles: () => false,
        readToken: deps.readToken,
        forbiddenPorts: deps.forbiddenPorts,
      }));
    }
    const port = assertServicePort(state, pluginId, deps.forbiddenPorts);
    const token = deps.readToken(pluginId);
    if (!token) throw new Error('plugin_card_action_token_unavailable');
    return { host: '127.0.0.1', port, token };
  }

  return unwrapTarget(resolveRunningPluginServiceTarget(pluginId, {
    readToken: deps.readToken,
    forbiddenPorts: deps.forbiddenPorts,
  }));
};

interface ResolvedPluginCardActionGatewayOptions {
  resolvePluginIds: PluginCardActionGatewayOptions['resolvePluginIds'];
  fallback: PluginCardActionGatewayOptions['fallback'];
  resolvePrivileges: PluginCardActionGatewayOptions['resolvePrivileges'];
  readRegistry: NonNullable<PluginCardActionGatewayOptions['readRegistry']>;
  resolveTarget?: PluginCardActionGatewayOptions['resolveTarget'];
  readServiceState?: PluginCardActionGatewayOptions['readServiceState'];
  readToken: NonNullable<PluginCardActionGatewayOptions['readToken']>;
  forbiddenPorts?: PluginCardActionGatewayOptions['forbiddenPorts'];
  request: NonNullable<PluginCardActionGatewayOptions['request']>;
  log: PluginCardActionGatewayLogger;
  timeoutMs: number;
  requestMaxBytes: number;
  responseMaxBytes: number;
  now: () => number;
  readProvenance?: PluginCardActionGatewayOptions['readProvenance'];
  recordProvenance?: PluginCardActionGatewayOptions['recordProvenance'];
  stageResponseRebind?: PluginCardActionGatewayOptions['stageResponseRebind'];
}

const resolveGatewayOptions = (
  options: PluginCardActionGatewayOptions,
): ResolvedPluginCardActionGatewayOptions => ({
  resolvePluginIds: options.resolvePluginIds,
  fallback: options.fallback,
  resolvePrivileges: options.resolvePrivileges,
  readRegistry: options.readRegistry ?? readPluginRegistry,
  resolveTarget: options.resolveTarget,
  readServiceState: options.readServiceState,
  readToken: options.readToken ?? readPluginCardActionToken,
  forbiddenPorts: options.forbiddenPorts,
  request: options.request ?? loopbackFetch,
  log: options.log ?? logger,
  timeoutMs: boundedLimit(options.timeoutMs, PLUGIN_CARD_ACTION_TIMEOUT_MS),
  requestMaxBytes: boundedLimit(options.requestMaxBytes, PLUGIN_CARD_ACTION_REQUEST_MAX_BYTES),
  responseMaxBytes: boundedLimit(options.responseMaxBytes, PLUGIN_CARD_ACTION_RESPONSE_MAX_BYTES),
  now: options.now ?? Date.now,
  readProvenance: options.readProvenance,
  recordProvenance: options.recordProvenance,
  stageResponseRebind: options.stageResponseRebind,
});

const NO_PRIVILEGES: PluginHostPrivileges = Object.freeze({ canOperate: false, canTalk: false });

/** A broken privilege resolver must degrade to "no authority", never to "skip the field". */
const resolveCardActionPrivileges = async (
  options: ResolvedPluginCardActionGatewayOptions,
  larkAppId: string,
  data: CardActionData,
): Promise<PluginHostPrivileges | undefined> => {
  if (!options.resolvePrivileges) return undefined;
  try {
    const resolved = await options.resolvePrivileges(larkAppId, data);
    return { canOperate: resolved.canOperate === true, canTalk: resolved.canTalk === true };
  } catch {
    return NO_PRIVILEGES;
  }
};

const forwardPluginCardAction = async (
  options: ResolvedPluginCardActionGatewayOptions,
  record: PluginCardActionRoutingRecord,
  contribution: PluginCardActionsContribution,
  enabledRecords: readonly PluginCardActionRoutingRecord[],
  data: CardActionData,
  larkAppId: string,
  actionName: string,
  microFeedback?: PluginMicroFeedbackPayload,
): Promise<PluginCardActionAck | undefined> => {
  const target = resolvePluginGatewayTarget(record.id, {
    resolveTarget: options.resolveTarget,
    readServiceState: options.readServiceState,
    readToken: options.readToken,
    forbiddenPorts: options.forbiddenPorts,
  });
  const privileges = await resolveCardActionPrivileges(options, larkAppId, data);
  const payload = JSON.stringify(
    buildPluginCardActionRequest(data, larkAppId, actionName, privileges, microFeedback),
  );
  const bodyBytes = Buffer.byteLength(payload);
  if (bodyBytes > options.requestMaxBytes) throw new Error('plugin_card_action_request_too_large');

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), options.timeoutMs);
  try {
    const response = await options.request(
      `http://${target.host}:${target.port}${contribution.endpoint}`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${target.token}`,
          'content-type': 'application/json',
          'content-length': String(bodyBytes),
        },
        body: payload,
        signal: controller.signal,
      },
    );
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`plugin_card_action_redirect:${response.status}`);
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`plugin_card_action_http_status:${response.status}`);
    }
    const body = await readResponseBodyLimited(response, options.responseMaxBytes);
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      throw new Error('invalid_plugin_card_action_response_json');
    }
    return parsePluginCardActionResponse(parsed, {
      callbackPolicy: createPluginCardCallbackPolicy(enabledRecords, record.id),
    });
  } finally {
    clearTimeout(timeout);
  }
};

const loadEnabledRoutingRecords = (
  options: ResolvedPluginCardActionGatewayOptions,
  larkAppId: string,
): PluginCardActionRoutingRecord[] => {
  const registry = options.readRegistry();
  return [...new Set(options.resolvePluginIds(larkAppId))]
    .map(pluginId => registry.plugins[pluginId])
    .filter((record): record is InstalledPluginRecord => record !== undefined);
};

const recordProvenanceBestEffort = (
  options: ResolvedPluginCardActionGatewayOptions,
  data: CardActionData,
  larkAppId: string,
  pluginId: string,
  source: CardActionProvenanceSource,
  rebind = false,
): void => {
  if (!options.recordProvenance) return;
  const messageId = pluginCardActionMessageId(data);
  if (!messageId) return;
  try {
    options.recordProvenance({ messageId, larkAppId, pluginId, source, ...(rebind ? { rebind: true } : {}) });
  } catch (error) {
    options.log.warn(
      `[plugin-card-action] app=${safeLogField(larkAppId)} plugin=${safeLogField(pluginId)} `
      + `provenance record failed: ${safeErrorCode(error)}`,
    );
  }
};

/** A replacement-card ack must carry actual renderable element content. A
 *  bare marker like `{schema:'2.0'}`, an empty array, or `[null]` is not a
 *  visible card replacement; committing ownership on it would move name-only
 *  routing to the responder while the message still shows the old card
 *  (Kimi R19/R20 schema-only and malformed-elements rebind). Card 2.0 puts
 *  elements under `body.elements`; Card 1.0 carries top-level `elements`;
 *  localized Card 1.0 uses `i18n_elements` as a locale → elements-object map. */
const isCardRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const hasRenderableElements = (value: unknown): boolean =>
  Array.isArray(value) && value.some(item => isCardRecord(item) && typeof item.tag === 'string');
const hasRenderableI18nElements = (value: unknown): boolean =>
  isCardRecord(value) && Object.values(value).some(localeElements => hasRenderableElements(localeElements));
/**
 * Card 2.0 template replacement cards. The canonical wire shape used by the
 * dispatcher's deferred update path (see test/card-action-deferred-update
 * .test.ts) is `{ type: 'template', data: { template_id, template_variable? } }`
 * — the template id is NESTED under `data`. The dispatcher's
 * `delayedUpdateCardFromRaw` explicitly routes `type === 'template'` cards
 * through the token/message update instead of the legacy Card 1.0 recipient
 * handling, so a well-formed template ack is a real visible replacement and
 * must move provenance like an elements card (Kimi reviews 6251478789 /
 * 6252471190 P2-3). A root-level `template_id` (the shape used by some
 * plugin probes) is accepted too. The template id is the wire identifier;
 * Lark validates the template at render/PATCH time, matching the ack-time
 * rebind semantics of the element-shape checks.
 */
const readTemplateId = (data: Record<string, unknown>): string | undefined => {
  if (typeof data.template_id === 'string' && data.template_id.trim().length > 0) {
    return data.template_id.trim();
  }
  const nested = data.data;
  if (isCardRecord(nested)
      && typeof nested.template_id === 'string'
      && nested.template_id.trim().length > 0) {
    return nested.template_id.trim();
  }
  return undefined;
};
const hasRenderableTemplate = (data: Record<string, unknown>): boolean =>
  data.type === 'template' && readTemplateId(data) !== undefined;
const isRenderableCardData = (data: unknown): boolean => {
  if (!isCardRecord(data)) return false;
  if (hasRenderableElements(data.elements) || hasRenderableI18nElements(data.i18n_elements)) return true;
  if (hasRenderableTemplate(data)) return true;
  const body = data.body;
  if (isCardRecord(body)
      && (hasRenderableElements(body.elements) || hasRenderableI18nElements(body.i18n_elements))) {
    return true;
  }
  return false;
};

/** A provenance write is only justified by a successfully parsed response that
 *  actually replaces the card (a renderable ack.card passed the response-card
 *  policy). A toast-only, empty, failed/isolated or invalid response leaves the
 *  existing binding untouched. */
const recordResponseCardProvenance = (
  options: ResolvedPluginCardActionGatewayOptions,
  data: CardActionData,
  larkAppId: string,
  pluginId: string,
  ack: PluginCardActionAck | undefined,
  rebind: boolean,
): string | undefined => {
  if (!ack?.card || !isRenderableCardData(ack.card.data)) return undefined;
  const messageId = pluginCardActionMessageId(data);
  // Cross-owner replacement rebind with the two-phase hook: stage the move and
  // let the event dispatcher commit after the real Lark update succeeds. The
  // committed binding stays on the old owner until then.
  if (rebind && options.stageResponseRebind && messageId) {
    try {
      return options.stageResponseRebind({ messageId, larkAppId, pluginId });
    } catch (error) {
      options.log.warn(
        `[plugin-card-action] app=${safeLogField(larkAppId)} plugin=${safeLogField(pluginId)} `
        + `stage rebind failed: ${safeErrorCode(error)}`,
      );
      return undefined;
    }
  }
  recordProvenanceBestEffort(options, data, larkAppId, pluginId, 'plugin-card-response', rebind);
  return undefined;
};

const forwardRoutedCardAction = async (
  options: ResolvedPluginCardActionGatewayOptions,
  record: PluginCardActionRoutingRecord,
  contribution: PluginCardActionsContribution,
  records: readonly PluginCardActionRoutingRecord[],
  data: CardActionData,
  larkAppId: string,
  actionName: string,
  microFeedback?: PluginMicroFeedbackPayload,
): Promise<PluginCardActionAck | undefined> => {
  const startedAt = options.now();
  try {
    const result = await forwardPluginCardAction(
      options, record, contribution, records, data, larkAppId, actionName, microFeedback,
    );
    options.log.info(
      `[plugin-card-action] app=${safeLogField(larkAppId)} action=${safeLogField(actionName)} `
      + `plugin=${safeLogField(record.id)} status=ok `
      + `durationMs=${Math.max(0, options.now() - startedAt)}`,
    );
    return result;
  } catch (error) {
    options.log.warn(
      `[plugin-card-action] app=${safeLogField(larkAppId)} action=${safeLogField(actionName)} `
      + `plugin=${safeLogField(record.id)} status=isolated `
      + `durationMs=${Math.max(0, options.now() - startedAt)} error=${safeErrorCode(error)}`,
    );
    return undefined;
  }
};

/**
 * Provenance-bound, fail-closed dispatch for host-reserved
 * `botmux.micro_feedback.*` actions. Multiple plugins may enable
 * `microFeedback: true` on the same Bot without selector conflicts because
 * every click routes strictly to the card message's recorded sender plugin.
 * Never falls back to Botmux's built-in handler and never rebinds across plugins.
 */
const dispatchMicroFeedbackCardAction = async (
  options: ResolvedPluginCardActionGatewayOptions,
  data: CardActionData,
  larkAppId: string,
  explicitAction: string,
): Promise<PluginCardActionAck | undefined> => {
  const verdict = parsePluginMicroFeedbackVerdict(explicitAction);
  if (!verdict) {
    options.log.warn(
      `[plugin-card-action] app=${safeLogField(larkAppId)} action=${safeLogField(explicitAction)} `
      + `status=isolated error=invalid_plugin_micro_feedback_verdict`,
    );
    return undefined;
  }

  const messageId = pluginCardActionMessageId(data);
  if (!messageId || !options.readProvenance) {
    options.log.warn(
      `[plugin-card-action] app=${safeLogField(larkAppId)} action=${safeLogField(explicitAction)} `
      + `status=isolated error=plugin_micro_feedback_provenance_missing`,
    );
    return undefined;
  }

  let provenance: CardActionProvenance | undefined;
  try {
    provenance = options.readProvenance(messageId);
  } catch (error) {
    options.log.warn(
      `[plugin-card-action] app=${safeLogField(larkAppId)} action=${safeLogField(explicitAction)} `
      + `status=isolated error=${safeErrorCode(error)}`,
    );
    return undefined;
  }
  if (!provenance || provenance.larkAppId !== larkAppId) {
    options.log.warn(
      `[plugin-card-action] app=${safeLogField(larkAppId)} action=${safeLogField(explicitAction)} `
      + `status=isolated error=${provenance ? 'plugin_micro_feedback_provenance_app_mismatch' : 'plugin_micro_feedback_provenance_missing'}`,
    );
    return undefined;
  }

  let records: PluginCardActionRoutingRecord[];
  try {
    records = loadEnabledRoutingRecords(options, larkAppId);
  } catch (error) {
    options.log.error(
      `[plugin-card-action] app=${safeLogField(larkAppId)} action=${safeLogField(explicitAction)} `
      + `status=route-error error=${safeErrorCode(error)}`,
    );
    return undefined;
  }

  const senderRecord = records.find(record => record.id === provenance.pluginId);
  const contribution = senderRecord ? contributionFor(senderRecord) : undefined;
  if (!senderRecord || !contribution || contribution.microFeedback !== true) {
    options.log.warn(
      `[plugin-card-action] app=${safeLogField(larkAppId)} action=${safeLogField(explicitAction)} `
      + `plugin=${safeLogField(provenance.pluginId)} status=isolated `
      + `error=${!senderRecord ? 'plugin_micro_feedback_plugin_disabled' : 'plugin_micro_feedback_not_declared'}`,
    );
    return undefined;
  }

  const parsed = parsePluginMicroFeedbackPayload(data, larkAppId, explicitAction);
  if (!parsed.ok) {
    options.log.warn(
      `[plugin-card-action] app=${safeLogField(larkAppId)} action=${safeLogField(explicitAction)} `
      + `plugin=${safeLogField(senderRecord.id)} status=isolated error=${parsed.error}`,
    );
    return undefined;
  }

  const feedbackAck = await forwardRoutedCardAction(
    options,
    senderRecord,
    contribution,
    records,
    data,
    larkAppId,
    explicitAction,
    parsed.payload,
  );
  // A micro-feedback replacement card is the latest visible update just like an
  // explicit-action replacement. Stage its ownership refresh and attach the
  // token so the dispatcher commits it only after the Lark update succeeds (or
  // rolls it back on failure). Without this, a slow micro-feedback response that
  // lands after another plugin's committed takeover would leave the visible
  // card owned by the responder while provenance still points at the takeover
  // owner, routing the next feedback to the wrong plugin.
  const rebindToken = recordResponseCardProvenance(
    options,
    data,
    larkAppId,
    senderRecord.id,
    feedbackAck,
    true,
  );
  if (rebindToken && feedbackAck?.card && typeof feedbackAck.card === 'object') {
    (feedbackAck.card as Record<string, unknown>).provenanceRebindToken = rebindToken;
  }
  return feedbackAck;
};

const dispatchPluginCardAction = async (
  options: ResolvedPluginCardActionGatewayOptions,
  data: CardActionData,
  larkAppId: string,
): Promise<unknown> => {
  // key/root_id are Botmux's legacy session-routing discriminators. Plugin
  // cards are prohibited from emitting them, so their presence unambiguously
  // belongs to the built-in handler even when action.name happens to collide
  // with a plugin selector.
  const actionValue = data.action?.value;
  if (
    typeof actionValue?.key === 'string'
    || typeof actionValue?.root_id === 'string'
  ) return options.fallback?.(data, larkAppId);

  // Modern/explicit channel: action.value.action (Card 2.0 behaviors
  // callbacks are normalized into action.value by normalizeCardActionData).
  const explicitAction = pluginCardActionName(data);
  if (explicitAction) {
    // Host-reserved micro-feedback namespace: route strictly via card-sender
    // provenance before global selector routing, and never fall back to core.
    if (isPluginMicroFeedbackAction(explicitAction)) {
      return dispatchMicroFeedbackCardAction(options, data, larkAppId, explicitAction);
    }

    // Core owns these selectors even if an older/tampered registry contains a
    // colliding plugin declaration. Keep this runtime fence in addition to the
    // install-time scanner so upgrades cannot leave existing Botmux cards
    // shadowed until every plugin is reinstalled.
    if (isBotmuxCardAction(explicitAction)) return options.fallback?.(data, larkAppId);

    let route: PluginCardActionRouteResolution;
    let records: PluginCardActionRoutingRecord[];
    try {
      records = loadEnabledRoutingRecords(options, larkAppId);
      route = resolvePluginCardActionRoute(records, explicitAction);
    } catch (error) {
      options.log.error(
        `[plugin-card-action] app=${safeLogField(larkAppId)} action=${safeLogField(explicitAction)} `
        + `status=route-error error=${safeErrorCode(error)}`,
      );
      return undefined;
    }

    if (route.kind === 'unmatched') return options.fallback?.(data, larkAppId);
    if (route.kind === 'conflict') {
      options.log.error(
        `[plugin-card-action] app=${safeLogField(larkAppId)} action=${safeLogField(explicitAction)} `
        + `status=conflict selectorType=${route.selectorType} selector=${safeLogField(route.selector)} `
        + `plugins=${route.pluginIds.map(id => safeLogField(id)).join(',')}`,
      );
      return undefined;
    }

    // The explicit selector is globally routed and may resolve to a plugin
    // other than the one that originally sent the card (e.g. the card was
    // produced by an earlier response). If that plugin returns a validated
    // replacement card, the message's content ownership moves to it: rebind
    // provenance AFTER the call/response validation succeeds (never before,
    // and never for toast-only/failed responses).
    const explicitAck = await forwardRoutedCardAction(
      options, route.record, route.contribution, records, data, larkAppId, explicitAction,
    );
    const rebindToken = recordResponseCardProvenance(
      options, data, larkAppId, route.record.id, explicitAck, true,
    );
    if (rebindToken && explicitAck?.card && typeof explicitAck.card === 'object') {
      // Side-channel token on the raw envelope (NOT part of the Lark card
      // body): the event dispatcher reads it after the deferred update and
      // commits/rolls back the staged rebind.
      (explicitAck.card as Record<string, unknown>).provenanceRebindToken = rebindToken;
    }
    return explicitAck;
  }

  // Legacy name-only channel (#1203): the component `name` was historically a
  // plugin selector, but Card 2.0 also requires form buttons (submit/reset) to
  // carry a globally unique name that is merely a schema identifier. Route
  // such events ONLY back to the plugin recorded as the card message's sender
  // (card-sender provenance). This restores the baseline name-addressed
  // control/button path for instrumented cards while closing the late-plugin
  // TOCTOU: registry changes after send cannot redirect the event to another
  // plugin. Messages without a provenance record (pre-feature cards or
  // uninstrumented paths) take the built-in fallback.
  const legacyName = pluginCardActionLegacyName(data);
  if (!legacyName) return options.fallback?.(data, larkAppId);
  if (isPluginMicroFeedbackAction(legacyName)) {
    options.log.warn(
      `[plugin-card-action] app=${safeLogField(larkAppId)} name=${safeLogField(legacyName)} `
      + `status=isolated error=invalid_plugin_micro_feedback_channel`,
    );
    return undefined;
  }
  if (isBotmuxCardAction(legacyName)) return options.fallback?.(data, larkAppId);

  const messageId = pluginCardActionMessageId(data);
  let provenance: CardActionProvenance | undefined;
  if (messageId && options.readProvenance) {
    try {
      provenance = options.readProvenance(messageId);
    } catch (error) {
      options.log.warn(
        `[plugin-card-action] app=${safeLogField(larkAppId)} name=${safeLogField(legacyName)} `
        + `provenance read failed: ${safeErrorCode(error)}`,
      );
    }
  }
  if (!provenance || provenance.larkAppId !== larkAppId) {
    return options.fallback?.(data, larkAppId);
  }

  let records: PluginCardActionRoutingRecord[];
  try {
    records = loadEnabledRoutingRecords(options, larkAppId);
  } catch (error) {
    options.log.error(
      `[plugin-card-action] app=${safeLogField(larkAppId)} name=${safeLogField(legacyName)} `
      + `status=route-error error=${safeErrorCode(error)}`,
    );
    return undefined;
  }
  const senderRecord = records.find(
    (record): record is InstalledPluginRecord => record.id === provenance!.pluginId,
  );
  const contribution = senderRecord ? contributionFor(senderRecord) : undefined;
  const hasSelectors = Boolean(contribution?.actions?.length || contribution?.actionPrefixes?.length);
  if (!senderRecord || !contribution || !hasSelectors) {
    // The sender plugin is no longer enabled, no longer declares card-action
    // selectors, or opted only into microFeedback (which never uses legacy
    // action.name routing).
    return options.fallback?.(data, larkAppId);
  }

  // The route target is the recorded sender itself; a successful replacement
  // card refreshes the same-owner binding after validation. No rebind across
  // owners is possible on this channel (the sender came from the record).
  const nameAck = await forwardRoutedCardAction(
    options, senderRecord, contribution, records, data, larkAppId, legacyName,
  );
  recordResponseCardProvenance(
    options, data, larkAppId, senderRecord.id, nameAck, false,
  );
  return nameAck;
};

export const createPluginCardActionGateway = (options: PluginCardActionGatewayOptions) => {
  const resolved = resolveGatewayOptions(options);
  return {
    dispatch: (data: CardActionData, larkAppId: string) => dispatchPluginCardAction(resolved, data, larkAppId),
  };
};

export type PluginCardActionGateway = ReturnType<typeof createPluginCardActionGateway>;
