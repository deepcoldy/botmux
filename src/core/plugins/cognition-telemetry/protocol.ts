import {
  COGNITION_CONTRACT_SCHEMA_VERSION,
  COGNITION_PRESENCE_MODES,
  COGNITION_TELEMETRY_LINT_STATUSES,
  OPEN_LOOP_KINDS,
  OPEN_LOOP_STATUSES,
  TRUST_LEVELS,
  type CognitionPresenceMode,
  type CognitionTelemetryLintStatus,
  type OpenLoopKind,
  type OpenLoopStatus,
  type PluginCognitionHealthSnapshot,
  type PluginCognitionObservationStreamSnapshot,
  type PluginCognitionOpenLoopsSnapshot,
  type PluginCognitionPresenceSnapshot,
  type PluginCognitionShadowMetricsSnapshot,
  type PluginCognitionTopLoopItem,
  type PluginCognitionWikiHealthSnapshot,
  type TrustLevel,
} from '../../cognition/types.js';
import type { PluginCognitionTelemetryContribution } from '../types.js';
import {
  containsSensitiveCallbackSecret,
} from '../observations/protocol.js';
import { validateStrictPluginHttpPath } from '../webhooks/protocol.js';

export const PLUGIN_COGNITION_TELEMETRY_SCHEMA_VERSION = COGNITION_CONTRACT_SCHEMA_VERSION;
export const PLUGIN_COGNITION_TELEMETRY_ENDPOINT_ENV = 'BOTMUX_PLUGIN_COGNITION_TELEMETRY_ENDPOINT';
export const PLUGIN_COGNITION_TELEMETRY_TOKEN_ENV = 'BOTMUX_PLUGIN_COGNITION_TELEMETRY_TOKEN';

export const PLUGIN_COGNITION_TELEMETRY_TIMEOUT_MS = 3_000;
export const PLUGIN_COGNITION_TELEMETRY_MAX_RESPONSE_BYTES = 256 * 1024;
export const PLUGIN_COGNITION_TELEMETRY_MAX_CONCURRENCY = 4;
export const PLUGIN_COGNITION_TELEMETRY_MAX_TOP_ITEMS = 20;
export const PLUGIN_COGNITION_TELEMETRY_MAX_TITLE_CHARS = 160;

const MAX_LOOP_ID_CHARS = 128;
const MAX_METADATA_STRING_CHARS = 64;
const REDACTED_TEXT = '[redacted]';

const VALID_TRUST_LEVELS = new Set<string>(TRUST_LEVELS);
const VALID_OPEN_LOOP_KINDS = new Set<string>(OPEN_LOOP_KINDS);
const VALID_OPEN_LOOP_STATUSES = new Set<string>(OPEN_LOOP_STATUSES);
const VALID_LINT_STATUSES = new Set<string>(COGNITION_TELEMETRY_LINT_STATUSES);
const VALID_PRESENCE_MODES = new Set<string>(COGNITION_PRESENCE_MODES);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function own(record: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

/**
 * Sanitize telemetry strings in one bounded O(maxChars) code-point pass:
 * strips C0/C1 control characters and lone UTF-16 surrogates (preserving valid
 * astral surrogate pairs), collapses whitespace, and hard-truncates by code points.
 */
export function sanitizeCognitionTelemetryText(
  raw: string | undefined,
  maxChars: number,
): string | undefined {
  if (typeof raw !== 'string' || maxChars <= 0) return undefined;
  const scanLimit = Math.min(raw.length, Math.max(maxChars * 32, 65_536));
  let result = '';
  let count = 0;
  let pendingSpace = false;
  for (let i = 0; i < scanLimit && count < maxChars; ) {
    const codePoint = raw.codePointAt(i)!;
    const step = codePoint > 0xffff ? 2 : 1;
    i += step;
    if (
      (codePoint >= 0x00 && codePoint <= 0x08)
      || codePoint === 0x0b
      || codePoint === 0x0c
      || (codePoint >= 0x0e && codePoint <= 0x1f)
      || (codePoint >= 0x7f && codePoint <= 0x9f)
      || (codePoint >= 0xd800 && codePoint <= 0xdfff)
    ) {
      continue;
    }
    if (codePoint === 0x09 || codePoint === 0x0a || codePoint === 0x0d || codePoint === 0x20) {
      if (count > 0) pendingSpace = true;
      continue;
    }
    if (pendingSpace) {
      if (count + 1 >= maxChars) break;
      result += ' ';
      count += 1;
      pendingSpace = false;
    }
    result += String.fromCodePoint(codePoint);
    count += 1;
  }
  return count > 0 ? result : undefined;
}

function requireNonNegativeInt(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new Error('invalid_cognition_telemetry_snapshot');
  }
  return value === 0 ? 0 : value;
}

function optionalNonNegativeInt(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  return requireNonNegativeInt(value);
}

function optionalMetadataString(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string') {
    throw new Error('invalid_cognition_telemetry_snapshot');
  }
  if (containsSensitiveCallbackSecret(value)) return undefined;
  const sanitized = sanitizeCognitionTelemetryText(value, MAX_METADATA_STRING_CHARS);
  if (!sanitized || containsSensitiveCallbackSecret(sanitized)) return undefined;
  return sanitized;
}

function requireSanitizedLoopId(value: unknown): string {
  if (typeof value !== 'string') {
    throw new Error('invalid_cognition_telemetry_snapshot');
  }
  if (containsSensitiveCallbackSecret(value)) {
    throw new Error('invalid_cognition_telemetry_snapshot');
  }
  const sanitized = sanitizeCognitionTelemetryText(value, MAX_LOOP_ID_CHARS);
  if (!sanitized || containsSensitiveCallbackSecret(sanitized)) {
    throw new Error('invalid_cognition_telemetry_snapshot');
  }
  return sanitized;
}

function requireSanitizedTitle(value: unknown): string {
  if (typeof value !== 'string') {
    throw new Error('invalid_cognition_telemetry_snapshot');
  }
  const sanitized = sanitizeCognitionTelemetryText(value, PLUGIN_COGNITION_TELEMETRY_MAX_TITLE_CHARS);
  if (!sanitized) {
    throw new Error('invalid_cognition_telemetry_snapshot');
  }
  if (containsSensitiveCallbackSecret(value) || containsSensitiveCallbackSecret(sanitized)) {
    return REDACTED_TEXT;
  }
  return sanitized;
}

/**
 * Parse and strictly validate `dist/cognition-telemetry/index.json` (used both
 * at install-time scanning and as a defense-in-depth runtime re-validator
 * before issuing read-only loopback GET requests).
 */
export function parsePluginCognitionTelemetryContribution(
  raw: unknown,
): PluginCognitionTelemetryContribution {
  if (!isPlainRecord(raw)) {
    throw new Error('invalid_plugin_cognition_telemetry');
  }
  if (own(raw, 'schemaVersion') !== PLUGIN_COGNITION_TELEMETRY_SCHEMA_VERSION) {
    throw new Error('invalid_plugin_cognition_telemetry_schema');
  }
  const endpointError = 'invalid_plugin_cognition_telemetry_endpoint';
  const endpoint = validateStrictPluginHttpPath(own(raw, 'endpoint'), {
    allowRoot: false,
    allowTrailingSlash: false,
    errorCode: endpointError,
  });
  // Keep the declaration literal so the plugin and the Dashboard's callback
  // reservation agree on the path even if either applies URL decoding.
  if (endpoint.includes('%')) {
    throw new Error(endpointError);
  }
  return {
    schemaVersion: PLUGIN_COGNITION_TELEMETRY_SCHEMA_VERSION,
    endpoint,
  };
}

function parseTopLoopItem(raw: unknown): PluginCognitionTopLoopItem {
  if (!isPlainRecord(raw)) {
    throw new Error('invalid_cognition_telemetry_snapshot');
  }
  const loopId = requireSanitizedLoopId(own(raw, 'loopId'));
  const kind = own(raw, 'kind');
  if (typeof kind !== 'string' || !VALID_OPEN_LOOP_KINDS.has(kind)) {
    throw new Error('invalid_cognition_telemetry_snapshot');
  }
  const title = requireSanitizedTitle(own(raw, 'title'));
  const status = own(raw, 'status');
  if (typeof status !== 'string' || !VALID_OPEN_LOOP_STATUSES.has(status)) {
    throw new Error('invalid_cognition_telemetry_snapshot');
  }
  const dueAt = optionalMetadataString(own(raw, 'dueAt'));
  return {
    loopId,
    kind: kind as OpenLoopKind,
    title,
    status: status as OpenLoopStatus,
    ...(dueAt !== undefined ? { dueAt } : {}),
  };
}

function parseOpenLoops(raw: unknown): PluginCognitionOpenLoopsSnapshot {
  if (!isPlainRecord(raw)) {
    throw new Error('invalid_cognition_telemetry_snapshot');
  }
  const totalActive = requireNonNegativeInt(own(raw, 'totalActive'));
  const rawByStatus = own(raw, 'byStatus');
  if (!isPlainRecord(rawByStatus)) {
    throw new Error('invalid_cognition_telemetry_snapshot');
  }
  const byStatus = {
    watching: requireNonNegativeInt(own(rawByStatus, 'watching')),
    nudged: requireNonNegativeInt(own(rawByStatus, 'nudged')),
    waiting_human: requireNonNegativeInt(own(rawByStatus, 'waiting_human')),
    escalated: requireNonNegativeInt(own(rawByStatus, 'escalated')),
  };
  const overdueCount = requireNonNegativeInt(own(raw, 'overdueCount'));
  const rawTopItems = own(raw, 'topItems');
  if (!Array.isArray(rawTopItems)) {
    throw new Error('invalid_cognition_telemetry_snapshot');
  }
  const topItems = rawTopItems
    .slice(0, PLUGIN_COGNITION_TELEMETRY_MAX_TOP_ITEMS)
    .map(parseTopLoopItem);
  return {
    totalActive,
    byStatus,
    overdueCount,
    topItems,
  };
}

function parseWikiHealth(raw: unknown): PluginCognitionWikiHealthSnapshot {
  if (!isPlainRecord(raw)) {
    throw new Error('invalid_cognition_telemetry_snapshot');
  }
  const lintStatus = own(raw, 'lintStatus');
  if (typeof lintStatus !== 'string' || !VALID_LINT_STATUSES.has(lintStatus)) {
    throw new Error('invalid_cognition_telemetry_snapshot');
  }
  const lintErrorCount = requireNonNegativeInt(own(raw, 'lintErrorCount'));
  const indexLines = requireNonNegativeInt(own(raw, 'indexLines'));
  const indexBytes = requireNonNegativeInt(own(raw, 'indexBytes'));
  const pendingInboxNotes = requireNonNegativeInt(own(raw, 'pendingInboxNotes'));
  const lastCompiledAt = optionalMetadataString(own(raw, 'lastCompiledAt'));
  const revision = optionalMetadataString(own(raw, 'revision'));
  return {
    lintStatus: lintStatus as CognitionTelemetryLintStatus,
    lintErrorCount,
    indexLines,
    indexBytes,
    pendingInboxNotes,
    ...(lastCompiledAt !== undefined ? { lastCompiledAt } : {}),
    ...(revision !== undefined ? { revision } : {}),
  };
}

function parseShadowMetrics(raw: unknown): PluginCognitionShadowMetricsSnapshot {
  if (!isPlainRecord(raw)) {
    throw new Error('invalid_cognition_telemetry_snapshot');
  }
  const windowDays = requireNonNegativeInt(own(raw, 'windowDays'));
  const rawPrecisionRate = own(raw, 'precisionRate');
  let precisionRate: number | undefined;
  if (rawPrecisionRate !== undefined) {
    if (
      typeof rawPrecisionRate !== 'number'
      || !Number.isFinite(rawPrecisionRate)
      || rawPrecisionRate < 0
      || rawPrecisionRate > 1
    ) {
      throw new Error('invalid_cognition_telemetry_snapshot');
    }
    precisionRate = rawPrecisionRate === 0 ? 0 : rawPrecisionRate;
  }
  const quietDayFalseNudges = optionalNonNegativeInt(own(raw, 'quietDayFalseNudges'));
  const dailyBudgetUsed = requireNonNegativeInt(own(raw, 'dailyBudgetUsed'));
  const dailyBudgetLimit = requireNonNegativeInt(own(raw, 'dailyBudgetLimit'));
  return {
    windowDays,
    ...(precisionRate !== undefined ? { precisionRate } : {}),
    ...(quietDayFalseNudges !== undefined ? { quietDayFalseNudges } : {}),
    dailyBudgetUsed,
    dailyBudgetLimit,
  };
}

function parsePresence(raw: unknown): PluginCognitionPresenceSnapshot {
  if (!isPlainRecord(raw)) {
    throw new Error('invalid_cognition_telemetry_snapshot');
  }
  const mode = own(raw, 'mode');
  if (typeof mode !== 'string' || !VALID_PRESENCE_MODES.has(mode)) {
    throw new Error('invalid_cognition_telemetry_snapshot');
  }
  const deferringNudges = own(raw, 'deferringNudges');
  if (typeof deferringNudges !== 'boolean') {
    throw new Error('invalid_cognition_telemetry_snapshot');
  }
  const deferredCount = optionalNonNegativeInt(own(raw, 'deferredCount'));
  const updatedAt = optionalMetadataString(own(raw, 'updatedAt'));
  return {
    mode: mode as CognitionPresenceMode,
    deferringNudges,
    ...(deferredCount !== undefined ? { deferredCount } : {}),
    ...(updatedAt !== undefined ? { updatedAt } : {}),
  };
}

function parseObservationStream(raw: unknown): PluginCognitionObservationStreamSnapshot {
  if (!isPlainRecord(raw)) {
    throw new Error('invalid_cognition_telemetry_snapshot');
  }
  const eventsIngested = requireNonNegativeInt(own(raw, 'eventsIngested'));
  const eventsDeduplicated = requireNonNegativeInt(own(raw, 'eventsDeduplicated'));
  const droppedReported = requireNonNegativeInt(own(raw, 'droppedReported'));
  const lastDeliveryAt = optionalMetadataString(own(raw, 'lastDeliveryAt'));
  return {
    eventsIngested,
    eventsDeduplicated,
    droppedReported,
    ...(lastDeliveryAt !== undefined ? { lastDeliveryAt } : {}),
  };
}

/**
 * Strict whitelist parser for a plugin's read-only cognition telemetry health
 * snapshot. Rejects prototype pollution, unknown schema versions, invalid
 * enums/bounds, and strips C0/C1 control characters and sensitive callback
 * secrets from all strings.
 */
export function parsePluginCognitionHealthSnapshot(
  raw: unknown,
): PluginCognitionHealthSnapshot {
  if (!isPlainRecord(raw)) {
    throw new Error('invalid_cognition_telemetry_snapshot');
  }
  if (own(raw, 'schemaVersion') !== PLUGIN_COGNITION_TELEMETRY_SCHEMA_VERSION) {
    throw new Error('invalid_cognition_telemetry_schema');
  }
  const observedAt = requireNonNegativeInt(own(raw, 'observedAt'));
  const trustLevel = own(raw, 'trustLevel');
  if (typeof trustLevel !== 'string' || !VALID_TRUST_LEVELS.has(trustLevel)) {
    throw new Error('invalid_cognition_telemetry_snapshot');
  }
  const openLoops = parseOpenLoops(own(raw, 'openLoops'));
  const wikiHealth = parseWikiHealth(own(raw, 'wikiHealth'));
  const shadowMetrics = parseShadowMetrics(own(raw, 'shadowMetrics'));
  const rawPresence = own(raw, 'presence');
  const presence = rawPresence !== undefined ? parsePresence(rawPresence) : undefined;
  const rawObservationStream = own(raw, 'observationStream');
  const observationStream = rawObservationStream !== undefined
    ? parseObservationStream(rawObservationStream)
    : undefined;

  return {
    schemaVersion: PLUGIN_COGNITION_TELEMETRY_SCHEMA_VERSION,
    observedAt,
    trustLevel: trustLevel as TrustLevel,
    openLoops,
    wikiHealth,
    shadowMetrics,
    ...(presence !== undefined ? { presence } : {}),
    ...(observationStream !== undefined ? { observationStream } : {}),
  };
}
