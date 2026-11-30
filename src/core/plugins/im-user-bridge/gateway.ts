import { Buffer } from 'node:buffer';
import { loopbackFetch, type LoopbackFetchInit } from '../../loopback-fetch.js';
import { logger } from '../../../utils/logger.js';
import { readPluginRegistry } from '../../../services/plugin-registry-store.js';
import { readPluginImUserBridgeToken } from '../card-actions/auth.js';
import { readResponseBodyLimited } from '../card-actions/gateway.js';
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
  isValidImUserBridgePlatform,
  parseImUserBridgeErrorBody,
  parseImUserBridgeReactResponse,
  parseImUserBridgeSendResponse,
  parseImUserBridgeStatusResponse,
  parsePluginImUserBridgeContribution,
  PLUGIN_IM_USER_BRIDGE_REACT_TIMEOUT_MS,
  PLUGIN_IM_USER_BRIDGE_REQUEST_MAX_BYTES,
  PLUGIN_IM_USER_BRIDGE_RESPONSE_MAX_BYTES,
  PLUGIN_IM_USER_BRIDGE_SEND_TIMEOUT_MS,
  PLUGIN_IM_USER_BRIDGE_STATUS_TIMEOUT_MS,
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
  reactTimeoutMs?: number;
  requestMaxBytes?: number;
  responseMaxBytes?: number;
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
    };

export type ImUserBridgeReactOutcome =
  | { ok: true; status: 200; pluginId: string }
  | { ok: false; status: number; code: string; message: string; pluginId?: string; candidates?: string[] };

const boundedLimit = (candidate: number | undefined, fallback: number, max: number): number => {
  if (candidate === undefined || !Number.isFinite(candidate) || candidate < 1) return fallback;
  return Math.min(max, Math.floor(candidate));
};

const safeErrorCode = (error: unknown, fallback: string): string => {
  if (error instanceof Error && error.name === 'AbortError') return 'plugin_im_user_bridge_timeout';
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

const displayNameFor = (record: InstalledPluginRecord): string =>
  record.manifest.displayName?.trim() || record.id;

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
  const reactTimeoutMs = boundedLimit(
    options.reactTimeoutMs,
    PLUGIN_IM_USER_BRIDGE_REACT_TIMEOUT_MS,
    30_000,
  );
  const requestMaxBytes = boundedLimit(
    options.requestMaxBytes,
    PLUGIN_IM_USER_BRIDGE_REQUEST_MAX_BYTES,
    PLUGIN_IM_USER_BRIDGE_REQUEST_MAX_BYTES,
  );
  const responseMaxBytes = boundedLimit(
    options.responseMaxBytes,
    PLUGIN_IM_USER_BRIDGE_RESPONSE_MAX_BYTES,
    PLUGIN_IM_USER_BRIDGE_RESPONSE_MAX_BYTES,
  );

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
      if (!record?.contributions?.imUserBridge) continue;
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
  ): Promise<ImUserBridgeProbeEntry> => {
    const pluginId = candidate.record.id;
    const displayName = displayNameFor(candidate.record);
    const declaredCaps = candidate.contribution.capabilities;
    const target = resolveTarget(pluginId);
    if (!target.ok) {
      return {
        pluginId,
        displayName,
        platform,
        ready: false,
        authenticated: false,
        capabilities: declaredCaps,
        reason: target.error,
      };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), statusTimeoutMs);
    const secrets = [target.token];
    try {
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
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel().catch(() => {});
        return {
          pluginId,
          displayName,
          platform,
          ready: false,
          authenticated: false,
          capabilities: declaredCaps,
          reason: 'plugin_im_user_bridge_redirect',
        };
      }
      const rawBody = await readResponseBodyLimited(response, responseMaxBytes);
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(rawBody);
      } catch {
        return {
          pluginId,
          displayName,
          platform,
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
          pluginId,
          displayName,
          platform,
          ready: false,
          authenticated: false,
          capabilities: declaredCaps,
          reason: errBody.code,
          detail: errBody.message,
        };
      }
      const status = parseImUserBridgeStatusResponse(parsedJson, platform, declaredCaps, secrets);
      return {
        pluginId,
        displayName,
        platform: status.platform,
        ready: status.ready,
        authenticated: status.authenticated,
        capabilities: status.capabilities ?? declaredCaps,
        ...(status.reason !== undefined ? { reason: status.reason } : {}),
        ...(status.detail ? { detail: status.detail } : {}),
        ...(status.user ? { user: status.user } : {}),
      };
    } catch (error) {
      return {
        pluginId,
        displayName,
        platform,
        ready: false,
        authenticated: false,
        capabilities: declaredCaps,
        reason: safeErrorCode(error, 'plugin_im_user_bridge_probe_failed'),
      };
    } finally {
      clearTimeout(timer);
    }
  };

  const probeStatus = async (
    platform: string,
    enabledPluginIds: readonly string[],
  ): Promise<ImUserBridgeStatusSnapshot> => {
    if (!isValidImUserBridgePlatform(platform)) {
      return { platform, available: false, bridges: [] };
    }
    const candidates = listCandidates(platform, enabledPluginIds);
    if (candidates.length === 0) {
      return { platform, available: false, bridges: [] };
    }
    const bridges = await Promise.all(candidates.map(candidate => probeOne(platform, candidate)));
    return {
      platform,
      available: true,
      bridges,
    };
  };

  const selectCandidate = async (
    platform: string,
    enabledPluginIds: readonly string[],
    bridgePluginId?: string,
    requiredCapability?: PluginImUserBridgeCapability,
  ): Promise<
    | { ok: true; candidate: ImUserBridgeCandidate }
    | { ok: false; status: number; code: string; message: string; candidates?: string[] }
  > => {
    const candidates = listCandidates(platform, enabledPluginIds).filter(candidate => (
      !requiredCapability || candidate.contribution.capabilities.includes(requiredCapability)
    ));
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
      return { ok: true, candidate: explicit };
    }
    if (candidates.length === 0) {
      return {
        ok: false,
        status: 503,
        code: 'no_bridge_available',
        message: '未找到已启用的用户身份桥接插件',
      };
    }
    const probed = await Promise.all(candidates.map(candidate => probeOne(platform, candidate)));
    const readyEntries = probed.filter(entry => (
      entry.ready
      && entry.authenticated
      && (!requiredCapability || entry.capabilities.includes(requiredCapability))
    ));
    if (readyEntries.length === 0) {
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
    return { ok: true, candidate: selected };
  };

  const send = async (
    platform: string,
    payload: ImUserBridgeSendRequest,
    opts: { enabledPluginIds: readonly string[]; bridgePluginId?: string },
  ): Promise<ImUserBridgeSendOutcome> => {
    const selection = await selectCandidate(platform, opts.enabledPluginIds, opts.bridgePluginId, 'send');
    if (!selection.ok) return selection;

    const { record, contribution } = selection.candidate;
    const pluginId = record.id;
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

    const serialized = JSON.stringify(payload);
    const bodyBytes = Buffer.byteLength(serialized);
    if (bodyBytes > requestMaxBytes) {
      return {
        ok: false,
        status: 413,
        code: 'plugin_im_user_bridge_request_too_large',
        message: '发送内容超出大小限制',
        pluginId,
      };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), sendTimeoutMs);
    const secrets = [target.token];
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

      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel().catch(() => {});
        return {
          ok: false,
          status: 502,
          code: 'plugin_im_user_bridge_redirect',
          message: '桥接插件返回了非法重定向响应',
          pluginId,
        };
      }

      const rawBody = await readResponseBodyLimited(response, responseMaxBytes);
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
      const code = safeErrorCode(error, 'plugin_im_user_bridge_send_failed');
      const timedOut = code === 'plugin_im_user_bridge_timeout';
      log.warn(`[im-user-bridge] send plugin=${pluginId} platform=${platform} error=${code}`);
      return {
        ok: false,
        status: timedOut ? 504 : 502,
        code,
        message: timedOut ? '桥接插件发送消息超时' : '调用桥接插件发送消息失败',
        pluginId,
      };
    } finally {
      clearTimeout(timer);
    }
  };

  const react = async (
    platform: string,
    payload: ImUserBridgeReactRequest,
    opts: { enabledPluginIds: readonly string[]; bridgePluginId?: string },
  ): Promise<ImUserBridgeReactOutcome> => {
    const selection = await selectCandidate(platform, opts.enabledPluginIds, opts.bridgePluginId, 'react');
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

    const serialized = JSON.stringify(payload);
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

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), reactTimeoutMs);
    const secrets = [target.token];
    try {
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

      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel().catch(() => {});
        return {
          ok: false,
          status: 502,
          code: 'plugin_im_user_bridge_redirect',
          message: '桥接插件返回了非法重定向响应',
          pluginId,
        };
      }

      const rawBody = await readResponseBodyLimited(response, responseMaxBytes);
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

      parseImUserBridgeReactResponse(parsedJson);
      return { ok: true, status: 200, pluginId };
    } catch (error) {
      const code = safeErrorCode(error, 'plugin_im_user_bridge_react_failed');
      const timedOut = code === 'plugin_im_user_bridge_timeout';
      return {
        ok: false,
        status: timedOut ? 504 : 502,
        code,
        message: timedOut ? '桥接插件响应超时' : '调用桥接插件失败',
        pluginId,
      };
    } finally {
      clearTimeout(timer);
    }
  };

  return {
    listCandidates,
    probeStatus,
    send,
    react,
  };
}

export type ImUserBridgeGateway = ReturnType<typeof createImUserBridgeGateway>;
