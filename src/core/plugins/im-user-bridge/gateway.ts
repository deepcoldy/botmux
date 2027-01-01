import { Buffer } from 'node:buffer';
import { loopbackFetch, type LoopbackFetchInit } from '../../loopback-fetch.js';
import { logger } from '../../../utils/logger.js';
import { readPluginRegistry } from '../../../services/plugin-registry-store.js';
import { readPluginImUserBridgeToken } from '../card-actions/auth.js';
import {
  resolveRunningPluginServiceTarget,
  type PluginLoopbackTargetResult,
} from '../webhooks/service-target.js';
import type {
  InstalledPluginRecord,
  PluginImUserBridgeCapability,
  PluginImUserBridgeContribution,
  PluginRegistryFile,
} from '../types.js';
import {
  isValidImUserBridgeEmojiMediaKey,
  isValidImUserBridgeChatId,
  isValidImUserBridgeMessageId,
  isValidImUserBridgePlatform,
  parseImUserBridgeAttachments,
  parseImUserBridgeEmojisResponse,
  parseImUserBridgeErrorBody,
  parseImUserBridgeRetryAfterMs,
  parseImUserBridgeMembersResponse,
  parseImUserBridgeInboundPollRequest,
  parseImUserBridgeInboundPollResponse,
  parseImUserBridgeReactResponse,
  parseImUserBridgeSendResponse,
  parseImUserBridgeStatusResponse,
  parsePluginImUserBridgeContribution,
  PLUGIN_IM_USER_BRIDGE_ATTACHMENT_REQUEST_MAX_BYTES,
  PLUGIN_IM_USER_BRIDGE_EMOJI_MEDIA_MAX_BYTES,
  PLUGIN_IM_USER_BRIDGE_INBOUND_MAX_WAIT_SEC,
  PLUGIN_IM_USER_BRIDGE_INBOUND_RESPONSE_MAX_BYTES,
  PLUGIN_IM_USER_BRIDGE_INBOUND_TIMEOUT_GRACE_MS,
  PLUGIN_IM_USER_BRIDGE_OPERATION_TIMEOUT_MS,
  PLUGIN_IM_USER_BRIDGE_REACT_TIMEOUT_MS,
  PLUGIN_IM_USER_BRIDGE_REQUEST_MAX_BYTES,
  PLUGIN_IM_USER_BRIDGE_RESPONSE_MAX_BYTES,
  PLUGIN_IM_USER_BRIDGE_SEND_TIMEOUT_MS,
  PLUGIN_IM_USER_BRIDGE_SEND_WITH_ATTACHMENTS_TIMEOUT_MS,
  PLUGIN_IM_USER_BRIDGE_STATUS_TIMEOUT_MS,
  type ImUserBridgeFeatures,
  type ImUserBridgeEmojiMediaContentType,
  type ImUserBridgeEmojisResponse,
  type ImUserBridgeInboundPollRequest,
  type ImUserBridgeInboundPollResponse,
  type ImUserBridgeMembersRequest,
  type ImUserBridgeMembersResponse,
  type ImUserBridgeReactRequest,
  type ImUserBridgeSendRequest,
  type ImUserBridgeSendSuccessResponse,
  type ImUserBridgeUserInfo,
} from './protocol.js';

export interface ImUserBridgeGatewayLogger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

export interface ImUserBridgeGatewayOptions {
  readRegistry?: () => PluginRegistryFile;
  resolveTarget?: (pluginId: string) => PluginLoopbackTargetResult;
  forbiddenPorts?: () => ReadonlySet<number>;
  request?: (url: string, init: LoopbackFetchInit) => Promise<Response>;
  log?: ImUserBridgeGatewayLogger;
  statusTimeoutMs?: number;
  sendTimeoutMs?: number;
  sendWithAttachmentsTimeoutMs?: number;
  reactTimeoutMs?: number;
  operationTimeoutMs?: number;
  requestMaxBytes?: number;
  attachmentRequestMaxBytes?: number;
  responseMaxBytes?: number;
  inboundResponseMaxBytes?: number;
  now?: () => number;
}

export interface ImUserBridgeCandidate {
  record: InstalledPluginRecord;
  contribution: PluginImUserBridgeContribution;
}

export interface ImUserBridgeProbeEntry {
  pluginId: string;
  displayName: string;
  platform: string;
  ready: boolean;
  authenticated: boolean;
  capabilities: PluginImUserBridgeCapability[];
  features?: ImUserBridgeFeatures;
  policy?: import('./protocol.js').ImUserBridgeInboundPolicy;
  /** Confirmed `#/plugins/...` route only when the plugin declares a dashboard entry. */
  dashboardRoute?: string;
  reason?: string | null;
  detail?: string;
  user?: ImUserBridgeUserInfo;
}

export interface ImUserBridgeStatusSnapshot {
  platform: string;
  available: boolean;
  bridges: ImUserBridgeProbeEntry[];
}

export type ImUserBridgeSendOutcome =
  | {
      ok: true;
      status: 200;
      pluginId: string;
      result: ImUserBridgeSendSuccessResponse;
    }
  | {
      ok: false;
      status: number;
      code: string;
      message: string;
      pluginId?: string;
      candidates?: string[];
      /** True only after the upstream /send request has started. False or absent
       * on preflight/deadline failures proves no provider effect was attempted. */
      providerAttempted?: boolean;
    };

export type ImUserBridgeReactOutcome =
  | { ok: true; status: 200; pluginId: string; reactionId?: string }
  | { ok: false; status: number; code: string; message: string; pluginId?: string; candidates?: string[] };

export interface ImUserBridgeOperationOptions {
  enabledPluginIds: readonly string[];
  bridgePluginId?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export type ImUserBridgeOperationFailure = {
  ok: false;
  status: number;
  code: string;
  message: string;
  pluginId?: string;
  candidates?: string[];
  retryAfterMs?: number;
};

export type ImUserBridgeMembersOutcome =
  | { ok: true; status: 200; pluginId: string; result: ImUserBridgeMembersResponse }
  | ImUserBridgeOperationFailure;

export type ImUserBridgeEmojisOutcome =
  | { ok: true; status: 200; pluginId: string; result: ImUserBridgeEmojisResponse }
  | ImUserBridgeOperationFailure;

export type ImUserBridgeInboundPollOutcome =
  | { ok: true; status: 200; pluginId: string; result: ImUserBridgeInboundPollResponse }
  | ImUserBridgeOperationFailure;

export interface ImUserBridgeEmojiMedia {
  contentType: ImUserBridgeEmojiMediaContentType;
  bytes: Buffer;
}

export type ImUserBridgeEmojiMediaOutcome =
  | { ok: true; status: 200; pluginId: string; result: ImUserBridgeEmojiMedia }
  | ImUserBridgeOperationFailure;

const boundedLimit = (candidate: number | undefined, fallback: number, max: number): number => {
  if (candidate === undefined || !Number.isFinite(candidate) || candidate < 1) return fallback;
  return Math.min(max, Math.floor(candidate));
};

const normalizeDeadlineBudgetMs = (
  candidate: number | undefined,
  fallback: number,
  max: number,
): number => {
  if (candidate === undefined) return Math.min(max, fallback);
  if (Number.isNaN(candidate) || candidate <= 0) return 0;
  if (!Number.isFinite(candidate)) return max;
  return Math.min(max, Math.floor(candidate));
};

const safeErrorCode = (error: unknown, fallback: string): string => {
  const errorName = typeof error === 'object' && error !== null && 'name' in error
    ? (error as { name?: unknown }).name
    : undefined;
  if (errorName === 'AbortError' || errorName === 'TimeoutError') return 'plugin_im_user_bridge_timeout';
  const message = error instanceof Error ? error.message : '';
  if (message === 'plugin_card_action_response_too_large') {
    return 'plugin_im_user_bridge_response_too_large';
  }
  if (/^(?:invalid_)?plugin_im_user_bridge_[a-z_]+(?::\d{3})?$/.test(message)) return message;
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (typeof code === 'string' && /^[A-Z0-9_]{1,40}$/.test(code)) return `transport_${code}`;
  return fallback;
};

/**
 * Map an upstream plugin HTTP error status to a safe Dashboard gateway status.
 * Upstream `401` (e.g. IM user login expired) is remapped to `503` so the
 * Dashboard SPA's global 401 handler never mistakes it for Dashboard session expiry.
 */
const mapUpstreamErrorStatus = (upstreamStatus: number): number => {
  if (upstreamStatus === 401) return 503;
  if (
    upstreamStatus === 400
    || upstreamStatus === 403
    || upstreamStatus === 404
    || upstreamStatus === 409
    || upstreamStatus === 422
    || upstreamStatus === 429
  ) {
    return upstreamStatus;
  }
  if (upstreamStatus === 503) return 503;
  if (upstreamStatus === 504) return 504;
  return 502;
};

function hasBytes(bytes: Buffer, offset: number, expected: readonly number[]): boolean {
  return expected.every((value, index) => bytes[offset + index] === value);
}

function matchesEmojiMediaSignature(bytes: Buffer, contentType: ImUserBridgeEmojiMediaContentType): boolean {
  switch (contentType) {
    case 'image/png':
      return bytes.length >= 8 && hasBytes(bytes, 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    case 'image/gif': {
      if (bytes.length < 6) return false;
      const signature = bytes.subarray(0, 6).toString('ascii');
      return signature === 'GIF89a' || signature === 'GIF87a';
    }
    case 'image/jpeg':
      return bytes.length >= 3 && hasBytes(bytes, 0, [0xff, 0xd8, 0xff]);
    case 'image/webp':
      return bytes.length >= 12 && bytes.subarray(0, 4).toString('ascii') === 'RIFF'
        && bytes.subarray(8, 12).toString('ascii') === 'WEBP';
  }
}

const cancelledResponseBodies = new WeakSet<object>();

function createAbortError(signal?: AbortSignal): Error {
  const reason = signal?.reason;
  if (reason instanceof Error && (reason.name === 'AbortError' || reason.name === 'TimeoutError')) {
    return reason;
  }
  return new DOMException('timeout', 'AbortError');
}

// A provider can keep cancel() pending after the response is already
// unusable. Cleanup must not replace the original failure or hold it forever.
async function cancelWithinBudget(cancel: () => Promise<void>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      cancel(),
      new Promise<void>(resolve => {
        timer = setTimeout(resolve, 20);
        timer.unref?.();
      }),
    ]);
  } catch {
    // Cancellation is best effort, including synchronous failures.
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function cancelResponseBodySafely(response: Response): Promise<void> {
  const body = response.body as (ReadableStream<Uint8Array> | null);
  if (!body || body.locked || cancelledResponseBodies.has(body)) return;
  cancelledResponseBodies.add(body);
  return cancelWithinBudget(() => body.cancel());
}

async function readResponseBytesLimited(
  response: Response,
  maxBytes: number,
  signal?: AbortSignal,
  tooLargeCode = 'plugin_im_user_bridge_media_too_large',
): Promise<Buffer> {
  if (signal?.aborted) {
    void cancelResponseBodySafely(response);
    throw createAbortError(signal);
  }
  const contentLength = Number(response.headers.get('content-length'));
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    void cancelResponseBodySafely(response);
    throw new Error(tooLargeCode);
  }
  const body = response.body;
  if (!body) return Buffer.alloc(0);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  let cancelPromise: Promise<void> | undefined;
  const triggerReaderCancel = () => {
    if (!cancelPromise) {
      cancelledResponseBodies.add(body);
      cancelPromise = cancelWithinBudget(() => reader.cancel());
    }
    return cancelPromise;
  };

  let rejectOnAbort: ((err: Error) => void) | undefined;
  const abortPromise = signal
    ? new Promise<never>((_resolve, reject) => {
        rejectOnAbort = reject;
      })
    : undefined;
  abortPromise?.catch(() => {});

  const onAbort = () => {
    void triggerReaderCancel();
    rejectOnAbort?.(createAbortError(signal));
  };

  if (signal) {
    if (signal.aborted) {
      await triggerReaderCancel();
      try {
        reader.releaseLock();
      } catch {
        // Ignore release errors on cancelled streams.
      }
      throw createAbortError(signal);
    }
    signal.addEventListener('abort', onAbort, { once: true });
  }

  try {
    while (true) {
      const readPromise = reader.read();
      if (abortPromise) readPromise.catch(() => {});
      const { done, value } = abortPromise
        ? await Promise.race([readPromise, abortPromise])
        : await readPromise;
      if (signal?.aborted) {
        void triggerReaderCancel();
        throw createAbortError(signal);
      }
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        // The bounded cleanup in finally also handles a stalled cancel().
        void triggerReaderCancel();
        throw new Error(tooLargeCode);
      }
      chunks.push(value);
    }
  } finally {
    signal?.removeEventListener('abort', onAbort);
    if (signal?.aborted) {
      void triggerReaderCancel();
    }
    if (cancelPromise) await cancelPromise;
    try {
      reader.releaseLock();
    } catch {
      // Ignore release errors on errored or already-released readers.
    }
  }
  return Buffer.concat(chunks.map(chunk => Buffer.from(chunk)), total);
}

async function readResponseTextLimited(
  response: Response,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<string> {
  const bytes = await readResponseBytesLimited(
    response,
    maxBytes,
    signal,
    'plugin_im_user_bridge_response_too_large',
  );
  return bytes.toString('utf8');
}

const displayNameFor = (record: InstalledPluginRecord): string =>
  record.manifest.displayName?.trim() || record.id;

const dashboardRouteFor = (record: InstalledPluginRecord): string | undefined => {
  const entries = record.contributions?.dashboard;
  if (!Array.isArray(entries) || entries.length === 0) return undefined;
  const expected = `#/plugins/${record.id}`;
  const exact = entries.find(entry => typeof entry?.route === 'string' && entry.route === expected);
  if (exact) return exact.route;
  const fallback = entries.find(
    entry => typeof entry?.route === 'string' && entry.route.startsWith('#/plugins/'),
  );
  return fallback?.route;
};

// A transport or authority callback may ignore cancellation. Keep a rejection
// handler on its result even if the caller has already stopped waiting.
async function waitWithSignal<T>(signal: AbortSignal, start: () => T | Promise<T>): Promise<T> {
  if (signal.aborted) throw createAbortError(signal);
  let onAbort!: () => void;
  try {
    return await new Promise<T>((resolve, reject) => {
      onAbort = () => reject(createAbortError(signal));
      signal.addEventListener('abort', onAbort, { once: true });
      Promise.resolve(start()).then(resolve, reject);
    });
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

interface ProbeDeadline {
  signal?: AbortSignal;
  deadlineAt: number;
}

function createLinkedDeadlineController(
  timeoutMs: number,
  parentSignal?: AbortSignal,
): { controller: AbortController; cleanup: () => void } {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const clearTimer = () => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };
  const onParentAbort = () => {
    clearTimer();
    controller.abort(parentSignal?.reason ?? new DOMException('aborted', 'AbortError'));
  };
  if (parentSignal?.aborted) {
    onParentAbort();
    return { controller, cleanup: () => {} };
  }
  const delayMs = Number.isFinite(timeoutMs) ? Math.floor(timeoutMs) : 0;
  if (delayMs <= 0) {
    controller.abort(new DOMException('timeout', 'AbortError'));
    return { controller, cleanup: () => {} };
  }
  if (parentSignal) {
    parentSignal.addEventListener('abort', onParentAbort, { once: true });
  }
  timer = setTimeout(() => {
    timer = undefined;
    controller.abort(new DOMException('timeout', 'AbortError'));
  }, delayMs);
  timer.unref?.();
  return {
    controller,
    cleanup: () => {
      clearTimer();
      parentSignal?.removeEventListener('abort', onParentAbort);
    },
  };
}

export function createImUserBridgeGateway(options: ImUserBridgeGatewayOptions = {}) {
  const readRegistry = options.readRegistry ?? readPluginRegistry;
  const resolveTarget = options.resolveTarget ?? ((pluginId: string) => resolveRunningPluginServiceTarget(pluginId, {
    readToken: readPluginImUserBridgeToken,
    forbiddenPorts: options.forbiddenPorts,
  }));
  const request = options.request ?? loopbackFetch;
  const log = options.log ?? logger;
  const statusTimeoutMs = boundedLimit(
    options.statusTimeoutMs,
    PLUGIN_IM_USER_BRIDGE_STATUS_TIMEOUT_MS,
    PLUGIN_IM_USER_BRIDGE_STATUS_TIMEOUT_MS,
  );
  const sendTimeoutMs = boundedLimit(
    options.sendTimeoutMs,
    PLUGIN_IM_USER_BRIDGE_SEND_TIMEOUT_MS,
    30_000,
  );
  const sendWithAttachmentsTimeoutMs = boundedLimit(
    options.sendWithAttachmentsTimeoutMs,
    PLUGIN_IM_USER_BRIDGE_SEND_WITH_ATTACHMENTS_TIMEOUT_MS,
    PLUGIN_IM_USER_BRIDGE_SEND_WITH_ATTACHMENTS_TIMEOUT_MS,
  );
  const reactTimeoutMs = boundedLimit(
    options.reactTimeoutMs,
    PLUGIN_IM_USER_BRIDGE_REACT_TIMEOUT_MS,
    30_000,
  );
  const operationTimeoutMs = boundedLimit(
    options.operationTimeoutMs,
    PLUGIN_IM_USER_BRIDGE_OPERATION_TIMEOUT_MS,
    30_000,
  );
  const requestMaxBytes = boundedLimit(
    options.requestMaxBytes,
    PLUGIN_IM_USER_BRIDGE_REQUEST_MAX_BYTES,
    PLUGIN_IM_USER_BRIDGE_REQUEST_MAX_BYTES,
  );
  const attachmentRequestMaxBytes = boundedLimit(
    options.attachmentRequestMaxBytes,
    PLUGIN_IM_USER_BRIDGE_ATTACHMENT_REQUEST_MAX_BYTES,
    PLUGIN_IM_USER_BRIDGE_ATTACHMENT_REQUEST_MAX_BYTES,
  );
  const responseMaxBytes = boundedLimit(
    options.responseMaxBytes,
    PLUGIN_IM_USER_BRIDGE_RESPONSE_MAX_BYTES,
    PLUGIN_IM_USER_BRIDGE_RESPONSE_MAX_BYTES,
  );
  const inboundResponseMaxBytes = boundedLimit(
    options.inboundResponseMaxBytes,
    PLUGIN_IM_USER_BRIDGE_INBOUND_RESPONSE_MAX_BYTES,
    PLUGIN_IM_USER_BRIDGE_INBOUND_RESPONSE_MAX_BYTES,
  );
  const now = options.now ?? (() => Math.floor(performance.now()));
  const probeWindow = (deadlineAt: number, signal?: AbortSignal): ProbeDeadline => ({
    deadlineAt: Math.min(deadlineAt, now() + statusTimeoutMs),
    signal,
  });

  const listCandidates = (
    platform: string,
    enabledPluginIds: readonly string[],
  ): ImUserBridgeCandidate[] => {
    if (!isValidImUserBridgePlatform(platform)) return [];
    let registry: PluginRegistryFile;
    try {
      registry = readRegistry();
    } catch {
      return [];
    }
    const candidates: ImUserBridgeCandidate[] = [];
    for (const pluginId of [...new Set(enabledPluginIds)]) {
      const record = Object.hasOwn(registry.plugins, pluginId)
        ? registry.plugins[pluginId]
        : undefined;
      if (!record || record.id !== pluginId || !record.contributions?.imUserBridge) continue;
      let contribution: PluginImUserBridgeContribution;
      try {
        contribution = parsePluginImUserBridgeContribution(record.contributions.imUserBridge);
      } catch {
        continue;
      }
      if (!contribution.platforms.includes(platform)) continue;
      candidates.push({ record, contribution });
    }
    return candidates.sort((a, b) => a.record.id.localeCompare(b.record.id));
  };

  const probeOne = async (
    platform: string,
    candidate: ImUserBridgeCandidate,
    probeOpts: ProbeDeadline,
  ): Promise<ImUserBridgeProbeEntry> => {
    const pluginId = candidate.record.id;
    const displayName = displayNameFor(candidate.record);
    const dashboardRoute = dashboardRouteFor(candidate.record);
    const declaredCaps = candidate.contribution.capabilities;
    const baseEntry = {
      pluginId,
      displayName,
      platform,
      ...(dashboardRoute ? { dashboardRoute } : {}),
    };
    const timedOut: ImUserBridgeProbeEntry = {
      ...baseEntry,
      ready: false,
      authenticated: false,
      capabilities: declaredCaps,
      reason: 'plugin_im_user_bridge_timeout',
    };
    const remaining = () => probeOpts.deadlineAt - now();
    if (probeOpts.signal?.aborted || remaining() <= 0) return timedOut;
    const target = resolveTarget(pluginId);
    if (probeOpts.signal?.aborted || remaining() <= 0) return timedOut;
    if (!target.ok) {
      return {
        ...baseEntry,
        ready: false,
        authenticated: false,
        capabilities: declaredCaps,
        reason: target.error,
      };
    }

    const { controller, cleanup } = createLinkedDeadlineController(remaining(), probeOpts.signal);
    const secrets = [target.token];
    const expired = () => controller.signal.aborted || remaining() <= 0;
    const fetchStatus = async (): Promise<ImUserBridgeProbeEntry> => {
      const url = `http://127.0.0.1:${target.port}${candidate.contribution.endpoints.status}`
        + `?platform=${encodeURIComponent(platform)}`;
      const response = await request(url, {
        method: 'GET',
        headers: {
          authorization: `Bearer ${target.token}`,
          'x-botmux-plugin-id': pluginId,
          accept: 'application/json',
        },
        signal: controller.signal,
      });
      if (expired()) {
        void cancelResponseBodySafely(response);
        return timedOut;
      }
      if (response.status >= 300 && response.status < 400) {
        await cancelResponseBodySafely(response);
        return {
          ...baseEntry,
          ready: false,
          authenticated: false,
          capabilities: declaredCaps,
          reason: 'plugin_im_user_bridge_redirect',
        };
      }
      const rawBody = await readResponseTextLimited(response, responseMaxBytes, controller.signal);
      if (expired()) return timedOut;
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(rawBody);
      } catch {
        return {
          ...baseEntry,
          ready: false,
          authenticated: false,
          capabilities: declaredCaps,
          reason: response.ok
            ? 'invalid_plugin_im_user_bridge_status_json'
            : `plugin_im_user_bridge_http_status:${response.status}`,
        };
      }
      if (!response.ok) {
        const errBody = parseImUserBridgeErrorBody(
          parsedJson,
          `plugin_im_user_bridge_http_status:${response.status}`,
          '桥接插件状态探测失败',
          secrets,
        );
        return {
          ...baseEntry,
          ready: false,
          authenticated: false,
          capabilities: declaredCaps,
          reason: errBody.code,
          detail: errBody.message,
        };
      }
      const status = parseImUserBridgeStatusResponse(parsedJson, platform, declaredCaps, secrets);
      return {
        ...baseEntry,
        platform: status.platform,
        ready: status.ready,
        authenticated: status.authenticated,
        capabilities: status.capabilities ?? declaredCaps,
        ...(status.features ? { features: status.features } : {}),
        ...(status.policy ? { policy: status.policy } : {}),
        ...(status.reason !== undefined ? { reason: status.reason } : {}),
        ...(status.detail ? { detail: status.detail } : {}),
        ...(status.user ? { user: status.user } : {}),
      };
    };
    try {
      const entry = await waitWithSignal(controller.signal, fetchStatus);
      return expired() ? timedOut : entry;
    } catch (error) {
      if (expired()) return timedOut;
      const reason = safeErrorCode(error, 'plugin_im_user_bridge_probe_failed');
      return {
        ...baseEntry,
        ready: false,
        authenticated: false,
        capabilities: declaredCaps,
        reason,
      };
    } finally {
      cleanup();
    }
  };

  const probeStatus = async (
    platform: string,
    enabledPluginIds: readonly string[],
    probeOpts: { signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<ImUserBridgeStatusSnapshot> => {
    if (!isValidImUserBridgePlatform(platform) || probeOpts.signal?.aborted) {
      return { platform, available: false, bridges: [] };
    }
    const deadlineAt = now() + normalizeDeadlineBudgetMs(probeOpts.timeoutMs, statusTimeoutMs, statusTimeoutMs);
    const candidates = listCandidates(platform, enabledPluginIds);
    if (candidates.length === 0) {
      return { platform, available: false, bridges: [] };
    }
    const bridges = await Promise.all(candidates.map(candidate =>
      probeOne(platform, candidate, { signal: probeOpts.signal, deadlineAt })));
    return {
      platform,
      available: true,
      bridges,
    };
  };

  const selectCandidate = async (
    platform: string,
    enabledPluginIds: readonly string[],
    bridgePluginId: string | undefined,
    requiredCapability: PluginImUserBridgeCapability,
    { signal, deadlineAt }: ProbeDeadline,
  ): Promise<
    | { ok: true; candidate: ImUserBridgeCandidate; probes: ProbeDeadline; probe?: ImUserBridgeProbeEntry }
    | { ok: false; status: number; code: string; message: string; candidates?: string[] }
  > => {
    const probes = probeWindow(deadlineAt, signal);
    const timeout = {
      ok: false as const,
      status: 504,
      code: 'plugin_im_user_bridge_timeout',
      message: '桥接插件探测已超时',
    };
    const candidates = listCandidates(platform, enabledPluginIds).filter(candidate =>
      candidate.contribution.capabilities.includes(requiredCapability));
    if (signal?.aborted || now() >= deadlineAt) return timeout;
    if (bridgePluginId) {
      const explicit = candidates.find(candidate => candidate.record.id === bridgePluginId);
      if (!explicit) {
        return {
          ok: false,
          status: 404,
          code: 'bridge_plugin_not_found',
          message: '指定的用户身份桥接插件未启用或不支持该操作',
        };
      }
      return { ok: true, candidate: explicit, probes };
    }
    if (candidates.length === 0) {
      return {
        ok: false,
        status: 503,
        code: 'no_bridge_available',
        message: '未找到已启用的用户身份桥接插件',
      };
    }
    const probed = await Promise.all(candidates.map(candidate => probeOne(platform, candidate, probes)));
    if (signal?.aborted || now() >= deadlineAt) return timeout;
    const readyEntries = probed.filter(entry => (
      entry.ready
      && entry.authenticated
      && entry.capabilities.includes(requiredCapability)
    ));
    if (readyEntries.length === 0) {
      if (probed.length > 0 && probed.every(entry => entry.reason === 'plugin_im_user_bridge_timeout')) {
        return timeout;
      }
      return {
        ok: false,
        status: 503,
        code: 'bridge_not_ready',
        message: '用户身份桥接插件未就绪或未完成登录',
      };
    }
    if (readyEntries.length > 1) {
      return {
        ok: false,
        status: 409,
        code: 'ambiguous_bridge_plugin',
        message: '存在多个已就绪的桥接插件，请显式指定 bridgePluginId',
        candidates: readyEntries.map(entry => entry.pluginId),
      };
    }
    const selected = candidates.find(candidate => candidate.record.id === readyEntries[0].pluginId)!;
    const probe = probed.find(entry => entry.pluginId === readyEntries[0].pluginId);
    return { ok: true, candidate: selected, probes, ...(probe ? { probe } : {}) };
  };

  const runFeaturedOperation = async <T>(params: {
    platform: string;
    operation: 'members' | 'emojis' | 'emoji-media';
    feature: 'mentions' | 'emojis';
    endpointKey: 'members' | 'emojis' | 'media';
    method: 'GET' | 'POST';
    query?: Record<string, string>;
    body?: unknown;
    opts: ImUserBridgeOperationOptions;
    parseSuccess: (response: Response, secrets: readonly string[], signal: AbortSignal) => Promise<T>;
  }): Promise<
    | { ok: true; status: 200; pluginId: string; result: T }
    | ImUserBridgeOperationFailure
  > => {
    const { opts, operation, platform } = params;
    const budgetMs = normalizeDeadlineBudgetMs(
      opts.timeoutMs,
      operationTimeoutMs,
      operationTimeoutMs,
    );
    const deadlineAt = now() + budgetMs;
    const remainingMs = () => Math.max(0, deadlineAt - now());
    const timeoutFailure = (pluginId?: string): ImUserBridgeOperationFailure => ({
      ok: false,
      status: 504,
      code: 'plugin_im_user_bridge_timeout',
      message: '桥接插件操作超时',
      ...(pluginId ? { pluginId } : {}),
    });
    if (opts.signal?.aborted || remainingMs() <= 0) return timeoutFailure();

    const selection = await selectCandidate(platform, opts.enabledPluginIds, opts.bridgePluginId, 'send', { signal: opts.signal, deadlineAt });
    if (!selection.ok) return selection;
    const { record } = selection.candidate;
    const pluginId = record.id;
    const probe = selection.probe ?? await probeOne(platform, selection.candidate, selection.probes);
    if (!probe.ready || !probe.authenticated || !probe.capabilities.includes('send')) {
      if (probe.reason === 'plugin_im_user_bridge_timeout' || opts.signal?.aborted) {
        return timeoutFailure(pluginId);
      }
      return {
        ok: false,
        status: 503,
        code: 'bridge_not_ready',
        message: '用户身份桥接插件未就绪或未完成登录',
        pluginId,
      };
    }
    const endpoint = probe.features?.endpoints?.[params.endpointKey];
    if (probe.features?.[params.feature] !== true || !endpoint) {
      return {
        ok: false,
        status: 400,
        code: `${params.feature}_unsupported`,
        message: '该桥接插件未声明所需能力或运行时端点',
        pluginId,
      };
    }
    if (opts.signal?.aborted || remainingMs() <= 0) return timeoutFailure(pluginId);

    const target = resolveTarget(pluginId);
    if (!target.ok) {
      return {
        ok: false,
        status: 503,
        code: target.error,
        message: '用户身份桥接服务不可用',
        pluginId,
      };
    }

    const serialized = params.body === undefined ? undefined : JSON.stringify(params.body);
    const bodyBytes = serialized === undefined ? 0 : Buffer.byteLength(serialized);
    if (bodyBytes > requestMaxBytes) {
      return {
        ok: false,
        status: 413,
        code: 'plugin_im_user_bridge_request_too_large',
        message: '请求体超出大小限制',
        pluginId,
      };
    }
    const operationBudgetMs = remainingMs();
    if (opts.signal?.aborted || operationBudgetMs <= 0) return timeoutFailure(pluginId);
    const { controller, cleanup } = createLinkedDeadlineController(operationBudgetMs, opts.signal);
    const secrets = [target.token];
    try {
      const query = new URLSearchParams(params.query).toString();
      const response = await request(`http://127.0.0.1:${target.port}${endpoint}${query ? `?${query}` : ''}`, {
        method: params.method,
        headers: {
          authorization: `Bearer ${target.token}`,
          'x-botmux-plugin-id': pluginId,
          accept: operation === 'emoji-media' ? 'image/*' : 'application/json',
          ...(serialized !== undefined ? {
            'content-type': 'application/json',
            'content-length': String(bodyBytes),
          } : {}),
        },
        ...(serialized !== undefined ? { body: serialized } : {}),
        signal: controller.signal,
      });
      if (controller.signal.aborted || opts.signal?.aborted) {
        await cancelResponseBodySafely(response);
        return timeoutFailure(pluginId);
      }
      if (response.status >= 300 && response.status < 400) {
        await cancelResponseBodySafely(response);
        return {
          ok: false,
          status: 502,
          code: 'plugin_im_user_bridge_redirect',
          message: '桥接插件返回了非法重定向响应',
          pluginId,
        };
      }
      if (!response.ok) {
        const rawBody = await readResponseTextLimited(response, responseMaxBytes, controller.signal);
        if (controller.signal.aborted || opts.signal?.aborted) return timeoutFailure(pluginId);
        let parsedJson: unknown;
        try {
          parsedJson = JSON.parse(rawBody);
        } catch {
          return {
            ok: false,
            status: mapUpstreamErrorStatus(response.status),
            code: `plugin_im_user_bridge_http_status:${response.status}`,
            message: '桥接插件返回了无法解析的错误响应',
            pluginId,
          };
        }
        const errBody = parseImUserBridgeErrorBody(
          parsedJson,
          `plugin_im_user_bridge_http_status:${response.status}`,
          '桥接插件操作失败',
          secrets,
        );
        return {
          ok: false,
          status: mapUpstreamErrorStatus(response.status),
          code: errBody.code,
          message: errBody.message,
          pluginId,
        };
      }
      let result: T;
      try {
        result = await params.parseSuccess(response, secrets, controller.signal);
      } catch (parseError) {
        await cancelResponseBodySafely(response);
        throw parseError;
      }
      if (controller.signal.aborted || opts.signal?.aborted) return timeoutFailure(pluginId);
      return { ok: true, status: 200, pluginId, result };
    } catch (error) {
      const code = (controller.signal.aborted || opts.signal?.aborted)
        ? 'plugin_im_user_bridge_timeout'
        : safeErrorCode(error, `plugin_im_user_bridge_${operation.replace(/-/g, '_')}_failed`);
      const timedOut = code === 'plugin_im_user_bridge_timeout';
      log.warn(`[im-user-bridge] operation=${operation} plugin=${pluginId} platform=${platform} error=${code}`);
      return {
        ok: false,
        status: code === 'plugin_im_user_bridge_media_too_large' ? 413 : timedOut ? 504 : 502,
        code,
        message: timedOut ? '桥接插件操作超时' : '调用桥接插件操作失败',
        pluginId,
      };
    } finally {
      cleanup();
    }
  };

  const parseJsonSuccess = async (
    response: Response,
    invalidCode: string,
    signal?: AbortSignal,
  ): Promise<unknown> => {
    const rawBody = await readResponseTextLimited(response, responseMaxBytes, signal);
    try {
      return JSON.parse(rawBody);
    } catch {
      throw new Error(invalidCode);
    }
  };

  const members = async (
    platform: string,
    payload: ImUserBridgeMembersRequest,
    opts: ImUserBridgeOperationOptions,
  ): Promise<ImUserBridgeMembersOutcome> => runFeaturedOperation({
    platform,
    operation: 'members',
    feature: 'mentions',
    endpointKey: 'members',
    method: 'POST',
    body: payload,
    opts,
    parseSuccess: async (response, secrets, signal) => parseImUserBridgeMembersResponse(
      await parseJsonSuccess(response, 'invalid_plugin_im_user_bridge_members_json', signal),
      platform,
      payload.chatType,
      secrets,
    ),
  });

  const emojis = async (
    platform: string,
    opts: ImUserBridgeOperationOptions,
  ): Promise<ImUserBridgeEmojisOutcome> => runFeaturedOperation({
    platform,
    operation: 'emojis',
    feature: 'emojis',
    endpointKey: 'emojis',
    method: 'GET',
    query: { platform },
    opts,
    parseSuccess: async (response, secrets, signal) => parseImUserBridgeEmojisResponse(
      await parseJsonSuccess(response, 'invalid_plugin_im_user_bridge_emojis_json', signal),
      platform,
      secrets,
    ),
  });

  const emojiMedia = async (
    platform: string,
    key: string,
    opts: ImUserBridgeOperationOptions,
  ): Promise<ImUserBridgeEmojiMediaOutcome> => {
    if (!isValidImUserBridgeEmojiMediaKey(key)) {
      return {
        ok: false,
        status: 400,
        code: 'invalid_emoji_media_key',
        message: '表情媒体 key 格式非法',
      };
    }
    return runFeaturedOperation({
      platform,
      operation: 'emoji-media',
      feature: 'emojis',
      endpointKey: 'media',
      method: 'GET',
      query: { key },
      opts,
      parseSuccess: async (response, _secrets, signal) => {
        const rawContentType = response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
        const contentType = rawContentType === 'image/png'
          || rawContentType === 'image/webp'
          || rawContentType === 'image/gif'
          || rawContentType === 'image/jpeg'
          ? rawContentType
          : undefined;
        if (!contentType) {
          await cancelResponseBodySafely(response);
          throw new Error('invalid_plugin_im_user_bridge_emoji_media');
        }
        const bytes = await readResponseBytesLimited(
          response,
          PLUGIN_IM_USER_BRIDGE_EMOJI_MEDIA_MAX_BYTES,
          signal,
        );
        if (bytes.length === 0 || !matchesEmojiMediaSignature(bytes, contentType)) {
          throw new Error('invalid_plugin_im_user_bridge_emoji_media');
        }
        return { contentType, bytes };
      },
    });
  };

  const send = async (
    platform: string,
    payload: ImUserBridgeSendRequest,
    opts: {
      enabledPluginIds: readonly string[];
      bridgePluginId?: string;
      signal?: AbortSignal;
      timeoutMs?: number;
      /** Last authority fence after status selection and immediately before the
       * upstream plugin /send request. Throwing proves no send was started. */
      beforeSend?: (signal: AbortSignal) => void | Promise<void>;
    },
  ): Promise<ImUserBridgeSendOutcome> => {
    if (platform === 'lark' && !isValidImUserBridgeChatId(payload.chatId)) {
      return {
        ok: false,
        status: 400,
        code: 'invalid_chat_id',
        message: 'chatId 必须是合法的 Open Chat ID 或数字 providerChatId',
      };
    }
    if (platform === 'lark'
        && ((payload.replyToMessageId !== undefined && !isValidImUserBridgeMessageId(payload.replyToMessageId))
        || (payload.rootMessageId !== undefined && !isValidImUserBridgeMessageId(payload.rootMessageId)))) {
      return {
        ok: false,
        status: 400,
        code: 'invalid_message_id',
        message: '回复与话题消息 ID 必须是 om_... 或数字 providerMessageId',
      };
    }
    const hasAttachments = (payload.attachments?.length ?? 0) > 0;
    const parsedAttachments = parseImUserBridgeAttachments(payload.attachments);
    if (!parsedAttachments.ok) {
      return {
        ok: false,
        status: 400,
        code: parsedAttachments.code,
        message: '附件格式、类型或大小不符合桥接协议限制',
      };
    }
    const timeoutLimitMs = hasAttachments ? sendWithAttachmentsTimeoutMs : sendTimeoutMs;
    const normalizedPayload: ImUserBridgeSendRequest = parsedAttachments.value && payload.attachments
      ? { ...payload, attachments: parsedAttachments.value }
      : payload;
    const budgetMs = normalizeDeadlineBudgetMs(
      opts.timeoutMs,
      timeoutLimitMs,
      timeoutLimitMs,
    );
    const deadlineAt = now() + budgetMs;
    const remainingMs = () => Math.max(0, deadlineAt - now());

    if (opts.signal?.aborted || remainingMs() <= 0) {
      return {
        ok: false,
        status: 504,
        code: 'plugin_im_user_bridge_timeout',
        message: '桥接插件发送消息超时',
      };
    }

    const selection = await selectCandidate(platform, opts.enabledPluginIds, opts.bridgePluginId, 'send', { signal: opts.signal, deadlineAt });
    if (!selection.ok) return selection;

    const { record, contribution } = selection.candidate;
    const pluginId = record.id;

    if (!contribution.endpoints.send || !contribution.capabilities.includes('send')) {
      return { ok: false, status: 400, code: 'plugin_im_user_bridge_send_unsupported', message: '桥接插件不支持发送', pluginId };
    }

    // Attachments, explicit quote/reply, and v0.3 composer fields depend on
    // runtime feature advertisement; plain text sends keep the original
    // no-probe fast path. A simple editor marker alone preserves baseline text
    // semantics, while rich/markdown require richText and a titled Post is
    // gated independently by postTitle.
    const needsFeatureProbe = hasAttachments
      || Boolean(payload.replyToMessageId)
      || payload.mentions !== undefined
      || payload.emojis !== undefined
      || payload.title !== undefined
      || (payload.editorType !== undefined && payload.editorType !== 'simple');
    if (needsFeatureProbe) {
      const probe = selection.probe ?? await probeOne(platform, selection.candidate, selection.probes);
      if (!probe.ready || !probe.authenticated || !probe.capabilities.includes('send')) {
        const timedOut = probe.reason === 'plugin_im_user_bridge_timeout' || opts.signal?.aborted;
        return {
          ok: false,
          status: timedOut ? 504 : 503,
          code: timedOut ? 'plugin_im_user_bridge_timeout' : 'bridge_not_ready',
          message: timedOut ? '桥接插件能力探测已超时' : '用户身份桥接插件未就绪或未完成登录',
          pluginId,
        };
      }
      // Legacy plugins do not return features. Their text/react behavior stays
      // unchanged, but attachments fail closed before any bytes reach the plugin.
      const featureCheck = parseImUserBridgeAttachments(normalizedPayload.attachments, probe.features ?? {});
      if (!featureCheck.ok) {
        const message = featureCheck.code === 'attachment_image_unsupported'
          ? '该桥接插件未声明发图片能力'
          : featureCheck.code === 'attachment_file_unsupported'
            ? '该桥接插件未声明传文件能力'
            : '附件超过该桥接插件声明的类型、数量或大小限制';
        return {
          ok: false,
          status: 400,
          code: featureCheck.code,
          message,
          pluginId,
        };
      }
      if (payload.mentions !== undefined && probe.features?.mentions !== true) {
        return {
          ok: false,
          status: 400,
          code: 'mentions_unsupported',
          message: '该桥接插件未声明支持显式提及',
          pluginId,
        };
      }
      if (payload.emojis !== undefined && probe.features?.emojis !== true) {
        return {
          ok: false,
          status: 400,
          code: 'emojis_unsupported',
          message: '该桥接插件未声明支持表情',
          pluginId,
        };
      }
      if (
        (payload.editorType === 'rich' || payload.editorType === 'markdown')
        && probe.features?.richText !== true
      ) {
        return {
          ok: false,
          status: 400,
          code: 'rich_text_unsupported',
          message: '该桥接插件未声明支持富文本编辑器',
          pluginId,
        };
      }
      if (
        (payload.title !== undefined || payload.editorType === 'post')
        && probe.features?.postTitle !== true
      ) {
        return {
          ok: false,
          status: 400,
          code: 'post_title_unsupported',
          message: '该桥接插件未声明支持帖子标题',
          pluginId,
        };
      }
      // Quote/reply is a v1 operation, but an explicit features.quote === false
      // narrows it (mirrors the Dashboard predicate `features.quote !== false`);
      // an absent features descriptor keeps legacy plugin compatibility.
      if (payload.replyToMessageId && probe.features?.quote === false) {
        return {
          ok: false,
          status: 400,
          code: 'quote_unsupported',
          message: '该桥接插件未声明支持引用回复',
          pluginId,
        };
      }
    }

    if (opts.signal?.aborted || remainingMs() <= 0) {
      return {
        ok: false,
        status: 504,
        code: 'plugin_im_user_bridge_timeout',
        message: '桥接插件发送消息超时',
        pluginId,
      };
    }

    // The injected resolver is expected to encode every failure as a Result,
    // but a thrown error must still produce a pre-provider failure outcome
    // (providerAttempted:false) instead of escaping send as an unknown error.
    const resolveSendTarget = (): PluginLoopbackTargetResult => {
      try {
        return resolveTarget(pluginId);
      } catch {
        return { ok: false, status: 503, error: 'plugin_service_unavailable' };
      }
    };

    const initialTarget = resolveSendTarget();
    if (!initialTarget.ok) {
      return {
        ok: false,
        status: 503,
        code: initialTarget.error,
        message: '用户身份桥接服务不可用',
        pluginId,
        providerAttempted: false,
      };
    }

    const serialized = JSON.stringify(normalizedPayload);
    const bodyBytes = Buffer.byteLength(serialized);
    const effectiveRequestMaxBytes = hasAttachments ? attachmentRequestMaxBytes : requestMaxBytes;
    if (bodyBytes > effectiveRequestMaxBytes) {
      return {
        ok: false,
        status: 413,
        code: 'plugin_im_user_bridge_request_too_large',
        message: '发送内容超出大小限制',
        pluginId,
      };
    }

    // Candidate probing and the authority fence can both consume the deadline.
    // Re-read the clock after the fence; an expired budget must never reach /send.
    let target = initialTarget;
    const secrets = [initialTarget.token];
    const beforeSend = opts.beforeSend;
    if (beforeSend) {
      const { controller, cleanup } = createLinkedDeadlineController(remainingMs(), opts.signal);
      try {
        await waitWithSignal(controller.signal, () => beforeSend(controller.signal));
      } catch (error) {
        // Preserve authority denials. Only our cancellation ends the wait as a timeout.
        if (!controller.signal.aborted) throw error;
      } finally {
        cleanup();
      }
      if (controller.signal.aborted || opts.signal?.aborted || remainingMs() <= 0) {
        return {
          ok: false,
          status: 504,
          code: 'plugin_im_user_bridge_timeout',
          message: '桥接插件发送消息超时',
          pluginId,
          providerAttempted: false,
        };
      }
      // Refresh runtime target after the async authority fence so a stopped,
      // restarted, or token-rotated plugin never receives stale credentials
      // on an obsolete loopback port.
      const refreshedTarget = resolveSendTarget();
      if (!refreshedTarget.ok) {
        return {
          ok: false,
          status: 503,
          code: refreshedTarget.error,
          message: '用户身份桥接服务不可用',
          pluginId,
          providerAttempted: false,
        };
      }
      target = refreshedTarget;
      if (refreshedTarget.token !== initialTarget.token) {
        secrets.push(refreshedTarget.token);
      }
    }

    const sendBudgetMs = remainingMs();
    if (opts.signal?.aborted || sendBudgetMs <= 0) {
      return {
        ok: false,
        status: 504,
        code: 'plugin_im_user_bridge_timeout',
        message: '桥接插件发送消息超时',
        pluginId,
        providerAttempted: false,
      };
    }

    const { controller, cleanup } = createLinkedDeadlineController(sendBudgetMs, opts.signal);
    try {
      const response = await request(`http://127.0.0.1:${target.port}${contribution.endpoints.send}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${target.token}`,
          'x-botmux-plugin-id': pluginId,
          'content-type': 'application/json',
          'content-length': String(bodyBytes),
          accept: 'application/json',
        },
        body: serialized,
        signal: controller.signal,
      });

      if (controller.signal.aborted || opts.signal?.aborted) {
        await cancelResponseBodySafely(response);
        return {
          ok: false,
          status: 504,
          code: 'plugin_im_user_bridge_timeout',
          message: '桥接插件发送消息超时',
          pluginId,
          providerAttempted: true,
        };
      }

      if (response.status >= 300 && response.status < 400) {
        await cancelResponseBodySafely(response);
        return {
          ok: false,
          status: 502,
          code: 'plugin_im_user_bridge_redirect',
          message: '桥接插件返回了非法重定向响应',
          pluginId,
          providerAttempted: true,
        };
      }

      const rawBody = await readResponseTextLimited(response, responseMaxBytes, controller.signal);
      if (controller.signal.aborted || opts.signal?.aborted) {
        return {
          ok: false,
          status: 504,
          code: 'plugin_im_user_bridge_timeout',
          message: '桥接插件发送消息超时',
          pluginId,
          providerAttempted: true,
        };
      }
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(rawBody);
      } catch {
        return {
          ok: false,
          status: response.ok ? 502 : mapUpstreamErrorStatus(response.status),
          code: response.ok
            ? 'invalid_plugin_im_user_bridge_send_json'
            : `plugin_im_user_bridge_http_status:${response.status}`,
          message: '桥接插件返回了无法解析的响应',
          pluginId,
          providerAttempted: true,
        };
      }

      if (!response.ok) {
        const errBody = parseImUserBridgeErrorBody(
          parsedJson,
          `plugin_im_user_bridge_http_status:${response.status}`,
          '消息发送失败',
          secrets,
        );
        return {
          ok: false,
          status: mapUpstreamErrorStatus(response.status),
          code: errBody.code,
          message: errBody.message,
          pluginId,
          providerAttempted: true,
        };
      }

      const result = parseImUserBridgeSendResponse(parsedJson, platform, secrets);
      return {
        ok: true,
        status: 200,
        pluginId,
        result,
      };
    } catch (error) {
      const code = (controller.signal.aborted || opts.signal?.aborted)
        ? 'plugin_im_user_bridge_timeout'
        : safeErrorCode(error, 'plugin_im_user_bridge_send_failed');
      const timedOut = code === 'plugin_im_user_bridge_timeout';
      log.warn(`[im-user-bridge] send plugin=${pluginId} platform=${platform} error=${code}`);
      return {
        ok: false,
        status: timedOut ? 504 : 502,
        code,
        message: timedOut ? '桥接插件发送消息超时' : '调用桥接插件发送消息失败',
        pluginId,
        providerAttempted: true,
      };
    } finally {
      cleanup();
    }
  };

  const pollInbound = async (
    platform: string,
    payload: ImUserBridgeInboundPollRequest,
    opts: ImUserBridgeOperationOptions,
  ): Promise<ImUserBridgeInboundPollOutcome> => {
    let normalizedPayload: ImUserBridgeInboundPollRequest;
    try {
      normalizedPayload = parseImUserBridgeInboundPollRequest({ ...payload, platform });
    } catch {
      return {
        ok: false,
        status: 400,
        code: 'invalid_plugin_im_user_bridge_inbound_request',
        message: '入站长轮询请求格式或范围不符合协议限制',
      };
    }
    const timeoutLimitMs = Math.min(
      normalizedPayload.waitSec * 1_000 + PLUGIN_IM_USER_BRIDGE_INBOUND_TIMEOUT_GRACE_MS,
      PLUGIN_IM_USER_BRIDGE_INBOUND_MAX_WAIT_SEC * 1_000 + PLUGIN_IM_USER_BRIDGE_INBOUND_TIMEOUT_GRACE_MS,
    );
    const budgetMs = normalizeDeadlineBudgetMs(
      opts.timeoutMs,
      timeoutLimitMs,
      timeoutLimitMs,
    );
    const deadlineAt = now() + budgetMs;
    const remainingMs = () => Math.max(0, deadlineAt - now());
    const timeoutFailure = (pluginId?: string): ImUserBridgeOperationFailure => ({
      ok: false,
      status: 504,
      code: 'plugin_im_user_bridge_timeout',
      message: '桥接插件入站长轮询超时',
      ...(pluginId ? { pluginId } : {}),
    });
    if (opts.signal?.aborted || remainingMs() <= 0) return timeoutFailure();

    const selection = await selectCandidate(
      platform,
      opts.enabledPluginIds,
      opts.bridgePluginId,
      'inbound',
      { signal: opts.signal, deadlineAt },
    );
    if (!selection.ok) return selection;
    const { record, contribution } = selection.candidate;
    const pluginId = record.id;
    const endpoint = contribution.endpoints.inboundPoll;
    if (!endpoint) {
      return {
        ok: false,
        status: 400,
        code: 'plugin_im_user_bridge_inbound_unsupported',
        message: '该桥接插件未声明入站长轮询端点',
        pluginId,
      };
    }
    if (opts.signal?.aborted || remainingMs() <= 0) return timeoutFailure(pluginId);
    const target = resolveTarget(pluginId);
    if (!target.ok) {
      return {
        ok: false,
        status: 503,
        code: target.error,
        message: '用户身份桥接服务不可用',
        pluginId,
      };
    }
    const serialized = JSON.stringify(normalizedPayload);
    const bodyBytes = Buffer.byteLength(serialized);
    if (bodyBytes > requestMaxBytes) {
      return {
        ok: false,
        status: 413,
        code: 'plugin_im_user_bridge_request_too_large',
        message: '入站轮询请求体超出大小限制',
        pluginId,
      };
    }
    const pollBudgetMs = remainingMs();
    if (opts.signal?.aborted || pollBudgetMs <= 0) return timeoutFailure(pluginId);
    const { controller, cleanup } = createLinkedDeadlineController(pollBudgetMs, opts.signal);
    const secrets = [target.token];
    try {
      const response = await request(`http://127.0.0.1:${target.port}${endpoint}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${target.token}`,
          'x-botmux-plugin-id': pluginId,
          'content-type': 'application/json',
          'content-length': String(bodyBytes),
          accept: 'application/json',
        },
        body: serialized,
        signal: controller.signal,
      });
      if (controller.signal.aborted || opts.signal?.aborted) {
        await cancelResponseBodySafely(response);
        return timeoutFailure(pluginId);
      }
      if (response.status >= 300 && response.status < 400) {
        await cancelResponseBodySafely(response);
        return {
          ok: false,
          status: 502,
          code: 'plugin_im_user_bridge_redirect',
          message: '桥接插件返回了非法重定向响应',
          pluginId,
        };
      }
      const rawBody = await readResponseTextLimited(response, inboundResponseMaxBytes, controller.signal);
      if (controller.signal.aborted || opts.signal?.aborted) return timeoutFailure(pluginId);
      const retryAfterHeader = response.headers.get('retry-after');
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(rawBody);
      } catch {
        const retryAfterMs = response.ok ? undefined : parseImUserBridgeRetryAfterMs(undefined, retryAfterHeader, now());
        return {
          ok: false,
          status: response.ok ? 502 : mapUpstreamErrorStatus(response.status),
          code: response.ok
            ? 'invalid_plugin_im_user_bridge_inbound_json'
            : `plugin_im_user_bridge_http_status:${response.status}`,
          message: '桥接插件返回了无法解析的入站响应',
          pluginId,
          ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
        };
      }
      if (!response.ok) {
        const errBody = parseImUserBridgeErrorBody(
          parsedJson,
          `plugin_im_user_bridge_http_status:${response.status}`,
          '入站长轮询失败',
          secrets,
        );
        const retryAfterMs = errBody.retryAfterMs
          ?? parseImUserBridgeRetryAfterMs(undefined, retryAfterHeader, now());
        return {
          ok: false,
          status: mapUpstreamErrorStatus(response.status),
          code: errBody.code,
          message: errBody.message,
          pluginId,
          ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
        };
      }
      const result = parseImUserBridgeInboundPollResponse(parsedJson, platform, secrets);
      if (result.droppedCount) {
        log.warn(`[im-user-bridge] inbound plugin=${pluginId} platform=${platform} droppedCount=${result.droppedCount} acceptedCount=${result.messages.length}`);
      }
      return { ok: true, status: 200, pluginId, result };
    } catch (error) {
      const code = (controller.signal.aborted || opts.signal?.aborted)
        ? 'plugin_im_user_bridge_timeout'
        : safeErrorCode(error, 'plugin_im_user_bridge_inbound_failed');
      const timedOut = code === 'plugin_im_user_bridge_timeout';
      log.warn(`[im-user-bridge] inbound plugin=${pluginId} platform=${platform} error=${code}`);
      return {
        ok: false,
        status: timedOut ? 504 : 502,
        code,
        message: timedOut ? '桥接插件入站长轮询超时' : '调用桥接插件入站长轮询失败',
        pluginId,
      };
    } finally {
      cleanup();
    }
  };

  const react = async (
    platform: string,
    payload: ImUserBridgeReactRequest,
    opts: {
      enabledPluginIds: readonly string[];
      bridgePluginId?: string;
      signal?: AbortSignal;
      timeoutMs?: number;
      /** Distinguish cancellation during status probing from an ambiguous POST. */
      onDispatch?: () => void;
    },
  ): Promise<ImUserBridgeReactOutcome> => {
    const budgetMs = normalizeDeadlineBudgetMs(
      opts.timeoutMs,
      reactTimeoutMs,
      reactTimeoutMs,
    );
    const deadlineAt = now() + budgetMs;
    const remainingMs = () => Math.max(0, deadlineAt - now());

    if (opts.signal?.aborted || remainingMs() <= 0) {
      return {
        ok: false,
        status: 504,
        code: 'plugin_im_user_bridge_timeout',
        message: '桥接插件响应超时',
      };
    }

    const selection = await selectCandidate(platform, opts.enabledPluginIds, opts.bridgePluginId, 'react', { signal: opts.signal, deadlineAt });
    if (!selection.ok) return selection;

    const { record, contribution } = selection.candidate;
    const pluginId = record.id;
    const reactEndpoint = contribution.endpoints.react;
    if (!reactEndpoint) {
      return {
        ok: false,
        status: 400,
        code: 'plugin_im_user_bridge_react_unsupported',
        message: '该桥接插件未声明表情回应能力',
        pluginId,
      };
    }

    if (opts.signal?.aborted || remainingMs() <= 0) {
      return {
        ok: false,
        status: 504,
        code: 'plugin_im_user_bridge_timeout',
        message: '桥接插件响应超时',
        pluginId,
      };
    }

    // Runtime feature narrowing at the protocol boundary. Legacy plugins omit
    // `features` and keep the v1 add behavior; an explicit
    // `features.react === false` narrows even the v1 add operation. `remove`
    // is a v0.2 enhancement that requires an explicit `react: true`. The
    // Dashboard hides the controls accordingly, but crafted requests are
    // rejected here before any byte reaches the plugin.
    const reactProbe = selection.probe ?? await probeOne(platform, selection.candidate, selection.probes);
    if (!reactProbe.ready || !reactProbe.authenticated || !reactProbe.capabilities.includes('react')) {
      const timedOut = reactProbe.reason === 'plugin_im_user_bridge_timeout' || opts.signal?.aborted;
      return {
        ok: false,
        status: timedOut ? 504 : 503,
        code: timedOut ? 'plugin_im_user_bridge_timeout' : 'bridge_not_ready',
        message: timedOut ? '桥接插件能力探测已超时' : '用户身份桥接插件未就绪或未完成登录',
        pluginId,
      };
    }
    if (payload.action === 'remove' || payload.turnKey !== undefined) {
      if (reactProbe.features?.react !== true) {
        return {
          ok: false,
          status: 400,
          code: 'react_remove_unsupported',
          message: '该桥接插件未声明支持取消表情回应',
          pluginId,
        };
      }
    } else if (reactProbe.features?.react === false) {
      return {
        ok: false,
        status: 400,
        code: 'react_unsupported',
        message: '该桥接插件未声明支持表情回应',
        pluginId,
      };
    }

    const target = resolveTarget(pluginId);
    if (!target.ok) {
      return {
        ok: false,
        status: 503,
        code: target.error,
        message: '用户身份桥接服务不可用',
        pluginId,
      };
    }

    // v1 already means "add" when action is absent. Keep that exact wire shape
    // for Dashboard callers. Turn-bound writes require explicit add/remove support.
    const { action, ...payloadWithoutAction } = payload;
    const serialized = JSON.stringify(payload.turnKey !== undefined
      ? { ...payload, action: action ?? 'add' }
      : action === 'remove' ? payload : payloadWithoutAction);
    const bodyBytes = Buffer.byteLength(serialized);
    if (bodyBytes > requestMaxBytes) {
      return {
        ok: false,
        status: 413,
        code: 'plugin_im_user_bridge_request_too_large',
        message: '请求体超出大小限制',
        pluginId,
      };
    }

    const reactBudgetMs = remainingMs();
    if (opts.signal?.aborted || reactBudgetMs <= 0) {
      return {
        ok: false,
        status: 504,
        code: 'plugin_im_user_bridge_timeout',
        message: '桥接插件响应超时',
        pluginId,
      };
    }

    const { controller, cleanup } = createLinkedDeadlineController(reactBudgetMs, opts.signal);
    const secrets = [target.token];
    try {
      opts.onDispatch?.();
      const response = await request(`http://127.0.0.1:${target.port}${reactEndpoint}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${target.token}`,
          'x-botmux-plugin-id': pluginId,
          'content-type': 'application/json',
          'content-length': String(bodyBytes),
          accept: 'application/json',
        },
        body: serialized,
        signal: controller.signal,
      });

      if (controller.signal.aborted || opts.signal?.aborted) {
        await cancelResponseBodySafely(response);
        return {
          ok: false,
          status: 504,
          code: 'plugin_im_user_bridge_timeout',
          message: '桥接插件响应超时',
          pluginId,
        };
      }

      if (response.status >= 300 && response.status < 400) {
        await cancelResponseBodySafely(response);
        return {
          ok: false,
          status: 502,
          code: 'plugin_im_user_bridge_redirect',
          message: '桥接插件返回了非法重定向响应',
          pluginId,
        };
      }

      const rawBody = await readResponseTextLimited(response, responseMaxBytes, controller.signal);
      if (controller.signal.aborted || opts.signal?.aborted) {
        return {
          ok: false,
          status: 504,
          code: 'plugin_im_user_bridge_timeout',
          message: '桥接插件响应超时',
          pluginId,
        };
      }
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(rawBody);
      } catch {
        return {
          ok: false,
          status: response.ok ? 502 : mapUpstreamErrorStatus(response.status),
          code: response.ok
            ? 'invalid_plugin_im_user_bridge_react_json'
            : `plugin_im_user_bridge_http_status:${response.status}`,
          message: '桥接插件返回了无法解析的响应',
          pluginId,
        };
      }

      if (!response.ok) {
        const errBody = parseImUserBridgeErrorBody(
          parsedJson,
          `plugin_im_user_bridge_http_status:${response.status}`,
          '表情回应失败',
          secrets,
        );
        return {
          ok: false,
          status: mapUpstreamErrorStatus(response.status),
          code: errBody.code,
          message: errBody.message,
          pluginId,
        };
      }

      const result = parseImUserBridgeReactResponse(parsedJson, secrets);
      return { ...result, status: 200, pluginId };
    } catch (error) {
      const code = (controller.signal.aborted || opts.signal?.aborted)
        ? 'plugin_im_user_bridge_timeout'
        : safeErrorCode(error, 'plugin_im_user_bridge_react_failed');
      const timedOut = code === 'plugin_im_user_bridge_timeout';
      return {
        ok: false,
        status: timedOut ? 504 : 502,
        code,
        message: timedOut ? '桥接插件响应超时' : '调用桥接插件失败',
        pluginId,
      };
    } finally {
      cleanup();
    }
  };

  return {
    listCandidates,
    probeStatus,
    members,
    emojis,
    emojiMedia,
    send,
    pollInbound,
    react,
  };
}

export type ImUserBridgeGateway = ReturnType<typeof createImUserBridgeGateway>;
