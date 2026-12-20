import { Buffer } from 'node:buffer';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type {
  CognitionOverviewApiSnapshot,
  CognitionOverviewDegradedPlugin,
  CognitionOverviewPluginEntry,
  PluginCognitionHealthSnapshot,
} from '../core/cognition/types.js';
import { loopbackFetch, type LoopbackFetchInit } from '../core/loopback-fetch.js';
import { readPluginCognitionTelemetryToken } from '../core/plugins/card-actions/auth.js';
import {
  parsePluginCognitionHealthSnapshot,
  parsePluginCognitionTelemetryContribution,
  PLUGIN_COGNITION_TELEMETRY_MAX_CONCURRENCY,
  PLUGIN_COGNITION_TELEMETRY_MAX_RESPONSE_BYTES,
  PLUGIN_COGNITION_TELEMETRY_TIMEOUT_MS,
  sanitizeCognitionTelemetryText,
} from '../core/plugins/cognition-telemetry/protocol.js';
import { isPluginDashboardDisplayName } from '../core/plugins/dashboard-summary-contract.js';
import { containsSensitiveCallbackSecret } from '../core/plugins/observations/protocol.js';
import type { InstalledPluginRecord, PluginRegistryFile } from '../core/plugins/types.js';
import {
  resolveRunningPluginServiceTarget,
  samePluginLoopbackTarget,
  type PluginLoopbackTargetResult,
} from '../core/plugins/webhooks/service-target.js';
import { readPluginRegistrySnapshot } from '../services/plugin-registry-store.js';

export interface CognitionObservabilityApiDeps {
  isAuthorized(req: IncomingMessage): boolean;
  jsonRes(res: ServerResponse, status: number, body: unknown): void;
  readRegistry?: () => PluginRegistryFile;
  resolveTarget?: (pluginId: string) => PluginLoopbackTargetResult;
  readToken?: (pluginId: string) => string;
  forbiddenPorts?: () => ReadonlySet<number>;
  request?: (url: string, init: LoopbackFetchInit) => Promise<Response>;
  now?: () => number;
  timeoutMs?: number;
  maxResponseBytes?: number;
  maxConcurrency?: number;
  onWarn?(message: string): void;
}

type PluginFetchOutcome =
  | { ok: true; entry: CognitionOverviewPluginEntry }
  | { ok: false; degraded: CognitionOverviewDegradedPlugin }
  | null;

function attachClientDisconnectAbort(
  req: IncomingMessage,
  res: ServerResponse,
): { signal: AbortSignal; detach: () => void } {
  const controller = new AbortController();
  const abort = () => {
    if (!controller.signal.aborted) controller.abort(new Error('cognition_observability_aborted'));
  };
  const onResClose = () => {
    if (!res.writableEnded) abort();
  };
  if (typeof req.on === 'function') req.on('aborted', abort);
  if (typeof res.on === 'function') res.on('close', onResClose);
  // The request may already be gone before this handler attaches (the Dashboard
  // router awaits before reaching us, and a closed connection emits no future
  // event to a new listener). Seed the aborted state so no loopback fetch runs.
  if (req.aborted || res.destroyed) abort();
  return {
    signal: controller.signal,
    detach: () => {
      if (typeof req.off === 'function') req.off('aborted', abort);
      else if (typeof req.removeListener === 'function') req.removeListener('aborted', abort);
      if (typeof res.off === 'function') res.off('close', onResClose);
      else if (typeof res.removeListener === 'function') res.removeListener('close', onResClose);
    },
  };
}

const C0_C1_CONTROL_RE = /[\u0000-\u001f\u007f-\u009f]/;

function hasLoneSurrogate(value: string): boolean {
  for (let i = 0; i < value.length; ) {
    const codePoint = value.codePointAt(i)!;
    if (codePoint >= 0xd800 && codePoint <= 0xdfff) return true;
    i += codePoint > 0xffff ? 2 : 1;
  }
  return false;
}

function safeDisplayName(record: InstalledPluginRecord): string | undefined {
  const raw = record.manifest?.displayName;
  if (!isPluginDashboardDisplayName(raw)) return undefined;
  if (C0_C1_CONTROL_RE.test(raw) || hasLoneSurrogate(raw)) return undefined;
  const sanitized = sanitizeCognitionTelemetryText(raw, 256);
  if (!sanitized) return undefined;
  if (containsSensitiveCallbackSecret(raw) || containsSensitiveCallbackSecret(sanitized)) {
    return undefined;
  }
  return sanitized;
}

/**
 * Stream up to `maxBytes` of an HTTP response body while respecting `signal`
 * even if the upstream stops transmitting chunks after headers.
 */
async function readCognitionResponseBodyLimited(
  response: Response,
  maxBytes: number,
  signal: AbortSignal,
): Promise<string> {
  const rawContentLength = response.headers.get('content-length');
  if (rawContentLength !== null && rawContentLength.trim() !== '') {
    const contentLength = Number(rawContentLength.trim());
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      await response.body?.cancel().catch(() => {});
      throw new Error('cognition_telemetry_response_too_large');
    }
  }
  if (!response.body) return '';
  const reader = response.body.getReader();
  const onAbort = () => {
    void reader.cancel(signal.reason).catch(() => {});
  };
  if (signal.aborted) {
    onAbort();
    try { reader.releaseLock(); } catch { /* ignore */ }
    throw signal.reason ?? new Error('cognition_observability_aborted');
  }
  signal.addEventListener('abort', onAbort, { once: true });
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      if (signal.aborted) {
        await reader.cancel(signal.reason).catch(() => {});
        throw signal.reason ?? new Error('cognition_observability_aborted');
      }
      const { done, value } = await reader.read();
      if (signal.aborted) {
        throw signal.reason ?? new Error('cognition_observability_aborted');
      }
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error('cognition_telemetry_response_too_large');
      }
      chunks.push(value);
    }
  } finally {
    signal.removeEventListener('abort', onAbort);
    try { reader.releaseLock(); } catch { /* ignore */ }
  }
  return Buffer.concat(
    chunks.map(chunk => Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)),
    total,
  ).toString('utf8');
}

function makeDegraded(
  pluginId: string,
  displayName: string | undefined,
  error: string,
): { ok: false; degraded: CognitionOverviewDegradedPlugin } {
  return {
    ok: false,
    degraded: {
      pluginId,
      ...(displayName ? { displayName } : {}),
      error,
    },
  };
}

/**
 * Authenticated read-only cognition telemetry overview endpoint:
 * - `GET /api/cognition/overview`
 *
 * Queries installed plugins declaring `contributions.cognitionTelemetry` over
 * literal `127.0.0.1` loopback with per-plugin `0600` Bearer tokens, bounded
 * concurrency, per-plugin timeouts, streaming byte limits, and strict schema
 * whitelisting. Per-plugin failures degrade into `degradedPlugins[]` with
 * fixed machine error codes without affecting other plugins or the Dashboard.
 */
export async function handleCognitionObservabilityApi(
  req: IncomingMessage,
  res: ServerResponse,
  url: URL,
  deps: CognitionObservabilityApiDeps,
): Promise<boolean> {
  if (url.pathname !== '/api/cognition/overview') return false;
  res.setHeader('Cache-Control', 'no-store');
  if (req.method !== 'GET') {
    deps.jsonRes(res, 405, { ok: false, error: 'method_not_allowed' });
    return true;
  }
  if (!deps.isAuthorized(req)) {
    deps.jsonRes(res, 403, { ok: false, error: 'cognition_observability_auth_required' });
    return true;
  }

  const disconnect = attachClientDisconnectAbort(req, res);
  try {
    // Already disconnected before attachment: skip registry reads and fetches.
    if (disconnect.signal.aborted) return true;

    const now = deps.now ?? (() => Date.now());
    const readRegistry = deps.readRegistry ?? readPluginRegistrySnapshot;
    let registry: PluginRegistryFile;
    try {
      registry = readRegistry();
    } catch {
      deps.onWarn?.('readPluginRegistrySnapshot failed');
      deps.jsonRes(res, 503, { ok: false, error: 'cognition_observability_unavailable' });
      return true;
    }

    const rawPlugins = registry?.plugins && typeof registry.plugins === 'object' ? registry.plugins : {};
    const candidates: InstalledPluginRecord[] = [];
    for (const key of Object.keys(rawPlugins)) {
      if (!Object.hasOwn(rawPlugins, key)) continue;
      const record = rawPlugins[key];
      if (!record || typeof record !== 'object' || record.id !== key) continue;
      if (record.contributions?.cognitionTelemetry === undefined) continue;
      candidates.push(record);
    }
    candidates.sort((a, b) => a.id.localeCompare(b.id));

    if (candidates.length === 0) {
      const emptySnapshot: CognitionOverviewApiSnapshot = {
        ok: true,
        observedAt: now(),
        plugins: [],
        degradedPlugins: [],
      };
      deps.jsonRes(res, 200, emptySnapshot);
      return true;
    }

    const resolveTarget = deps.resolveTarget
      ?? (pluginId => resolveRunningPluginServiceTarget(pluginId, {
        readToken: deps.readToken ?? readPluginCognitionTelemetryToken,
        forbiddenPorts: deps.forbiddenPorts,
      }));
    const request = deps.request ?? loopbackFetch;
    const timeoutMs = Math.max(1, Math.floor(deps.timeoutMs ?? PLUGIN_COGNITION_TELEMETRY_TIMEOUT_MS));
    const maxResponseBytes = Math.max(
      1,
      Math.floor(deps.maxResponseBytes ?? PLUGIN_COGNITION_TELEMETRY_MAX_RESPONSE_BYTES),
    );
    const maxConcurrency = Math.max(
      1,
      Math.min(candidates.length, Math.floor(deps.maxConcurrency ?? PLUGIN_COGNITION_TELEMETRY_MAX_CONCURRENCY)),
    );

    const fetchOnePlugin = async (record: InstalledPluginRecord): Promise<PluginFetchOutcome> => {
      if (disconnect.signal.aborted) return null;
      const pluginId = record.id;
      const displayName = safeDisplayName(record);

      if (!record.contributions?.service) {
        return makeDegraded(pluginId, displayName, 'cognition_telemetry_service_missing');
      }

      let endpoint: string;
      try {
        endpoint = parsePluginCognitionTelemetryContribution(record.contributions.cognitionTelemetry).endpoint;
      } catch {
        return makeDegraded(pluginId, displayName, 'invalid_cognition_telemetry_contribution');
      }

      let target: PluginLoopbackTargetResult;
      try {
        target = resolveTarget(pluginId);
      } catch {
        // A resolver that throws on one plugin must degrade that plugin only;
        // the aggregate fans out across plugins and must never fail the whole
        // overview (the same isolation guarantee as fetch/parse failures).
        return makeDegraded(pluginId, displayName, 'cognition_telemetry_service_unavailable');
      }
      if (!target.ok) {
        return makeDegraded(
          pluginId,
          displayName,
          target.error === 'plugin_service_token_unavailable'
            ? 'cognition_telemetry_token_unavailable'
            : 'cognition_telemetry_service_unavailable',
        );
      }

      let token = target.token;
      if (deps.readToken && deps.resolveTarget) {
        try {
          token = deps.readToken(pluginId);
        } catch {
          return makeDegraded(pluginId, displayName, 'cognition_telemetry_token_unavailable');
        }
      }
      if (!token) {
        return makeDegraded(pluginId, displayName, 'cognition_telemetry_token_unavailable');
      }

      const requestController = new AbortController();
      let timedOut = false;
      const onDisconnect = () => {
        if (!requestController.signal.aborted) {
          requestController.abort(disconnect.signal.reason ?? new Error('cognition_observability_aborted'));
        }
      };
      if (disconnect.signal.aborted) {
        return null;
      }
      disconnect.signal.addEventListener('abort', onDisconnect, { once: true });
      const timer = setTimeout(() => {
        timedOut = true;
        if (!requestController.signal.aborted) {
          requestController.abort(new Error('cognition_telemetry_timeout'));
        }
      }, timeoutMs);
      timer.unref?.();

      try {
        const response = await request(`http://127.0.0.1:${target.port}${endpoint}`, {
          method: 'GET',
          headers: {
            authorization: `Bearer ${token}`,
            accept: 'application/json',
            'x-botmux-plugin-id': pluginId,
            'x-botmux-proxy-source': 'cognition-observability',
          },
          signal: requestController.signal,
        });

        if (response.status >= 300 && response.status <= 399) {
          await response.body?.cancel().catch(() => {});
          return makeDegraded(pluginId, displayName, `cognition_telemetry_redirect:${response.status}`);
        }
        if (response.status < 200 || response.status >= 300) {
          await response.body?.cancel().catch(() => {});
          return makeDegraded(pluginId, displayName, `cognition_telemetry_http_status:${response.status}`);
        }

        const bodyText = await readCognitionResponseBodyLimited(
          response,
          maxResponseBytes,
          requestController.signal,
        );

        let rawJson: unknown;
        try {
          rawJson = JSON.parse(bodyText);
        } catch {
          return makeDegraded(pluginId, displayName, 'invalid_cognition_telemetry_json');
        }

        let health: PluginCognitionHealthSnapshot;
        try {
          health = parsePluginCognitionHealthSnapshot(rawJson);
        } catch (error) {
          const code = error instanceof Error && error.message === 'invalid_cognition_telemetry_schema'
            ? 'invalid_cognition_telemetry_schema'
            : 'invalid_cognition_telemetry_snapshot';
          return makeDegraded(pluginId, displayName, code);
        }

        // Re-verify target identity after reading the response body so a mid-flight
        // process restart or port rebind cannot slip stale/wrong-listener telemetry in.
        const currentTarget = resolveTarget(pluginId);
        if (!currentTarget.ok || !samePluginLoopbackTarget(target, currentTarget)) {
          return makeDegraded(pluginId, displayName, 'cognition_telemetry_service_unavailable');
        }

        return {
          ok: true,
          entry: {
            pluginId,
            ...(displayName ? { displayName } : {}),
            health,
          },
        };
      } catch (error) {
        if (disconnect.signal.aborted) return null;
        if (timedOut) {
          return makeDegraded(pluginId, displayName, 'cognition_telemetry_timeout');
        }
        if (error instanceof Error && error.message === 'cognition_telemetry_response_too_large') {
          return makeDegraded(pluginId, displayName, 'cognition_telemetry_response_too_large');
        }
        return makeDegraded(pluginId, displayName, 'cognition_telemetry_fetch_failed');
      } finally {
        clearTimeout(timer);
        disconnect.signal.removeEventListener('abort', onDisconnect);
      }
    };

    const outcomes: Array<PluginFetchOutcome> = new Array(candidates.length).fill(null);
    let cursor = 0;
    const worker = async () => {
      while (true) {
        if (disconnect.signal.aborted) return;
        const index = cursor;
        cursor += 1;
        if (index >= candidates.length) return;
        outcomes[index] = await fetchOnePlugin(candidates[index]!);
      }
    };
    await Promise.all(Array.from({ length: maxConcurrency }, () => worker()));

    if (disconnect.signal.aborted || res.destroyed || res.writableEnded) return true;

    const plugins: CognitionOverviewPluginEntry[] = [];
    const degradedPlugins: CognitionOverviewDegradedPlugin[] = [];
    for (const outcome of outcomes) {
      if (!outcome) continue;
      if (outcome.ok) plugins.push(outcome.entry);
      else degradedPlugins.push(outcome.degraded);
    }

    const snapshot: CognitionOverviewApiSnapshot = {
      ok: true,
      observedAt: now(),
      plugins,
      degradedPlugins,
    };
    deps.jsonRes(res, 200, snapshot);
    return true;
  } finally {
    disconnect.detach();
  }
}
