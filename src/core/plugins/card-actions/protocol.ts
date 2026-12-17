import { createHash } from 'node:crypto';
import type { CardActionData } from '../../../im/lark/card-handler.js';
import {
  isPluginMicroFeedbackAction,
  parsePluginMicroFeedbackVerdict,
} from '../../card-action-namespace.js';
import {
  findDisallowedCardCallback,
  type InteractiveCardCallbackPolicy,
} from '../../card-callback-policy.js';
import {
  COGNITION_CONTRACT_SCHEMA_VERSION,
  PLUGIN_MICRO_FEEDBACK_PREFIX,
  PLUGIN_MICRO_FEEDBACK_VERDICTS,
  type PluginMicroFeedbackPayload,
  type PluginMicroFeedbackVerdict,
} from '../../cognition/types.js';
import type { PluginHostPrivileges } from '../commands/protocol.js';

export {
  isPluginMicroFeedbackAction,
  parsePluginMicroFeedbackVerdict,
  PLUGIN_MICRO_FEEDBACK_PREFIX,
  PLUGIN_MICRO_FEEDBACK_VERDICTS,
  type PluginMicroFeedbackPayload,
  type PluginMicroFeedbackVerdict,
};

export const PLUGIN_CARD_ACTION_SCHEMA_VERSION = 1 as const;
export const PLUGIN_CARD_ACTION_REQUEST_MAX_BYTES = 256 * 1024;
export const PLUGIN_CARD_ACTION_RESPONSE_MAX_BYTES = 1024 * 1024;
export const PLUGIN_CARD_ACTION_TIMEOUT_MS = 30_000;
export const PLUGIN_CARD_ACTION_TOKEN_ENV = 'BOTMUX_PLUGIN_CARD_ACTION_TOKEN';
export const PLUGIN_CARD_ACTION_ENDPOINT_ENV = 'BOTMUX_PLUGIN_CARD_ACTION_ENDPOINT';

export const PLUGIN_MICRO_FEEDBACK_TARGET_ID_RE = /^[A-Za-z0-9._:/-]{1,128}$/;
export const PLUGIN_MICRO_FEEDBACK_SNOOZE_MIN_MINUTES = 5;
export const PLUGIN_MICRO_FEEDBACK_SNOOZE_MAX_MINUTES = 10_080;
export const PLUGIN_MICRO_FEEDBACK_CORRECTION_MAX_CHARS = 1_000;

export interface PluginCardActionRequest {
  schemaVersion: typeof PLUGIN_CARD_ACTION_SCHEMA_VERSION;
  eventId: string | null;
  larkAppId: string;
  operator: Record<string, unknown> & {
    open_id?: string;
    union_id?: string;
  };
  context: Record<string, unknown> & {
    open_message_id?: string;
  };
  actionName: string;
  action: {
    name: string | null;
    value: Record<string, unknown>;
    option: unknown;
    formValue: Record<string, unknown>;
    /** Present only for micro-feedback requests whose event actually carries
     *  the channel; ordinary plugin requests keep the legacy envelope. */
    options?: unknown;
    inputValue?: unknown;
  };
  /** Host-computed authority of `operator` in the callback's chat. Optional for
   * schema v1 compatibility; absent identity yields all-false (fail closed). */
  privileges?: PluginHostPrivileges;
  /** Host-validated structured micro-feedback payload for provenance-routed
   * `botmux.micro_feedback.*` verdicts. Optional for schema v1 compatibility. */
  microFeedback?: PluginMicroFeedbackPayload;
}

export interface PluginCardActionToast {
  type: 'success' | 'info' | 'warning' | 'error';
  content: string;
}

export interface PluginCardActionAck {
  toast?: PluginCardActionToast;
  card?: {
    type: 'raw';
    data: Record<string, unknown>;
  };
}

const optionalNonEmptyString = (value: unknown): string | undefined => {
  return typeof value === 'string' && value.trim() ? value : undefined;
};

export const pluginCardActionEventId = (data: CardActionData): string | undefined => {
  return optionalNonEmptyString(data.event_id)
    ?? optionalNonEmptyString(data.uuid)
    ?? optionalNonEmptyString(data.header?.event_id)
    ?? optionalNonEmptyString(data.event?.event_id);
};

/**
 * Resolve the explicit plugin action selector from a card action event:
 * `action.value.action`. `normalizeCardActionData` also populates `action.value`
 * from a Card 2.0 `behaviors` callback, so the modern Card 2.0 channel is
 * covered here. This is the trusted selector channel used without provenance
 * binding.
 */
export const pluginCardActionName = (data: CardActionData): string | undefined => {
  const valueAction = data.action?.value?.action;
  return typeof valueAction === 'string' && valueAction.trim() ? valueAction.trim() : undefined;
};

/**
 * Resolve the legacy component `name` selector (`action.name`, #1203). A
 * component's `name` is also a schema-required identifier (Card 2.0 requires
 * every form button, including reset, to carry a globally unique name), so the
 * gateway may only route a name-only event through this channel when card-sender
 * provenance binds the message to the plugin that sent the card.
 */
export const pluginCardActionLegacyName = (data: CardActionData): string | undefined => {
  const name = data.action?.name;
  return typeof name === 'string' && name.trim() ? name.trim() : undefined;
};

/** The Feishu message id of the card the click came from (provenance key).
 *  Field priority matches `cardActionMessageId` in event-dispatcher:
 *  `context.open_message_id ?? open_message_id ?? message_id`. The flat
 *  `card.action.trigger` payload can carry only the third tier (`message_id`);
 *  omitting it would strand provenanced legacy name events on the fallback. */
export const pluginCardActionMessageId = (data: CardActionData): string | undefined => {
  for (const candidate of [data.context?.open_message_id, data.open_message_id, data.message_id]) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
  }
  return undefined;
};

export const buildPluginCardActionRequest = (
  data: CardActionData,
  larkAppId: string,
  actionName: string,
  privileges?: PluginHostPrivileges,
  microFeedback?: PluginMicroFeedbackPayload,
): PluginCardActionRequest => {
  const operator = { ...(data.operator ?? {}) };
  const context = { ...(data.context ?? {}) };
  const messageId = optionalNonEmptyString(context.open_message_id)
    ?? optionalNonEmptyString(data.open_message_id)
    ?? optionalNonEmptyString(data.message_id);
  if (messageId && !optionalNonEmptyString(context.open_message_id)) {
    context.open_message_id = messageId;
  }
  // The legacy envelope carries only name/value/option/formValue for every
  // plugin action. The raw multi-select / standalone-input channels are added
  // solely for micro-feedback requests (whose normalized payload needs them as
  // a recovery path) and only when the channel is actually present; attaching
  // them unconditionally could inflate an ordinary request past the byte cap
  // (a large action.options was previously dropped, not forwarded).
  const action: PluginCardActionRequest['action'] = {
    name: typeof data.action?.name === 'string' ? data.action.name : null,
    value: data.action?.value ?? {},
    option: data.action?.option ?? null,
    formValue: data.action?.form_value ?? {},
  };
  if (microFeedback) {
    if (data.action?.options !== undefined && data.action?.options !== null) {
      action.options = data.action.options;
    }
    if (data.action?.input_value !== undefined && data.action?.input_value !== null) {
      action.inputValue = data.action.input_value;
    }
  }
  return {
    schemaVersion: PLUGIN_CARD_ACTION_SCHEMA_VERSION,
    eventId: pluginCardActionEventId(data) ?? null,
    larkAppId,
    operator,
    context,
    actionName,
    action,
    ...(privileges ? { privileges: { ...privileges } } : {}),
    ...(microFeedback ? { microFeedback: { ...microFeedback } } : {}),
  };
};

const isRecord = (value: unknown): value is Record<string, unknown> => {
  return !!value && typeof value === 'object' && !Array.isArray(value);
};

const trimmedNonEmptyString = (value: unknown): string | undefined => {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
};

const STRICT_SNOOZE_MINUTES_STRING_RE = /^[1-9][0-9]{0,4}$/;

/**
 * Derive a deterministic, collision-free sha256 hex idempotency key for a
 * micro-feedback interaction. Uses JSON tuple framing with a domain tag so no
 * delimiter inside any field can collide with adjacent fields.
 */
export function derivePluginMicroFeedbackIdempotencyKey(input: {
  larkAppId: string;
  openMessageId: string;
  operatorId: string;
  eventId: string;
}): string {
  return createHash('sha256')
    .update(JSON.stringify([
      'botmux.micro_feedback.v1',
      input.larkAppId,
      input.openMessageId,
      input.operatorId,
      input.eventId,
    ]))
    .digest('hex');
}

/**
 * Sanitize optional human correction text: strip C0/C1 control characters and
 * unpaired UTF-16 surrogates, collapse ASCII whitespace runs into single spaces,
 * and hard-truncate to `<= maxChars` Unicode code points in O(input length)
 * time without splitting surrogate pairs. The gateway bounds the whole request
 * body (256 KiB), so scanning the full field is safe; an earlier fixed 65,536
 * UTF-16-unit cutoff could drop real text that followed a long whitespace or
 * control-character prefix.
 */
export function sanitizeMicroFeedbackCorrectionText(
  raw: string | undefined,
  maxChars = PLUGIN_MICRO_FEEDBACK_CORRECTION_MAX_CHARS,
): string | undefined {
  if (typeof raw !== 'string' || maxChars <= 0) return undefined;
  let result = '';
  let count = 0;
  let pendingSpace = false;
  for (let i = 0; i < raw.length && count < maxChars; ) {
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

export type PluginMicroFeedbackValidationError =
  | 'invalid_plugin_micro_feedback_verdict'
  | 'invalid_plugin_micro_feedback_app_id'
  | 'invalid_plugin_micro_feedback_message_id'
  | 'invalid_plugin_micro_feedback_event_id'
  | 'invalid_plugin_micro_feedback_operator'
  | 'invalid_plugin_micro_feedback_target_id'
  | 'invalid_plugin_micro_feedback_snooze_minutes'
  | 'invalid_plugin_micro_feedback_correction_text';

export type ParsedPluginMicroFeedbackResult =
  | { ok: true; payload: PluginMicroFeedbackPayload }
  | { ok: false; error: PluginMicroFeedbackValidationError };

const microFeedbackOperatorKey = (data: CardActionData): string | undefined => {
  const openId = trimmedNonEmptyString(data.operator?.open_id);
  if (openId) return `open:${openId}`;
  const unionId = trimmedNonEmptyString(data.operator?.union_id);
  if (unionId) return `union:${unionId}`;
  const userId = trimmedNonEmptyString(data.operator?.user_id);
  if (userId) return `user:${userId}`;
  return undefined;
};

const parseStrictTargetId = (actionValue: Record<string, unknown> | undefined): string | undefined => {
  if (!actionValue) return undefined;
  const hasCamel = Object.hasOwn(actionValue, 'targetId') && actionValue.targetId !== undefined;
  const hasSnake = Object.hasOwn(actionValue, 'target_id') && actionValue.target_id !== undefined;
  if (!hasCamel && !hasSnake) return undefined;
  const camel = hasCamel ? actionValue.targetId : undefined;
  const snake = hasSnake ? actionValue.target_id : undefined;
  if (hasCamel && (typeof camel !== 'string' || !PLUGIN_MICRO_FEEDBACK_TARGET_ID_RE.test(camel))) {
    return undefined;
  }
  if (hasSnake && (typeof snake !== 'string' || !PLUGIN_MICRO_FEEDBACK_TARGET_ID_RE.test(snake))) {
    return undefined;
  }
  if (hasCamel && hasSnake && camel !== snake) return undefined;
  return (hasCamel ? camel : snake) as string;
};

const parseSnoozeMinutesScalar = (raw: unknown): number | undefined => {
  let parsed: number;
  if (typeof raw === 'number') {
    if (!Number.isInteger(raw)) return undefined;
    parsed = raw;
  } else if (typeof raw === 'string') {
    if (!STRICT_SNOOZE_MINUTES_STRING_RE.test(raw)) return undefined;
    parsed = Number(raw);
  } else {
    return undefined;
  }
  if (
    parsed < PLUGIN_MICRO_FEEDBACK_SNOOZE_MIN_MINUTES
    || parsed > PLUGIN_MICRO_FEEDBACK_SNOOZE_MAX_MINUTES
  ) {
    return undefined;
  }
  return parsed;
};

const isInteractiveSnoozeBlank = (raw: unknown): boolean => {
  return raw === undefined || raw === null || (typeof raw === 'string' && raw.trim() === '');
};

const parseSnoozeMinutesFromRecord = (
  record: Record<string, unknown> | undefined,
  options: { allowBlank: boolean },
): { present: false } | { present: true; ok: true; value: number } | { present: true; ok: false } => {
  if (!record) return { present: false };
  const rawCamel = Object.hasOwn(record, 'snoozeMinutes') ? record.snoozeMinutes : undefined;
  const rawSnake = Object.hasOwn(record, 'snooze_minutes') ? record.snooze_minutes : undefined;
  const hasCamel = options.allowBlank ? !isInteractiveSnoozeBlank(rawCamel) : rawCamel !== undefined;
  const hasSnake = options.allowBlank ? !isInteractiveSnoozeBlank(rawSnake) : rawSnake !== undefined;
  if (!hasCamel && !hasSnake) return { present: false };
  const camel = hasCamel ? parseSnoozeMinutesScalar(rawCamel) : undefined;
  const snake = hasSnake ? parseSnoozeMinutesScalar(rawSnake) : undefined;
  if ((hasCamel && camel === undefined) || (hasSnake && snake === undefined)) {
    return { present: true, ok: false };
  }
  if (hasCamel && hasSnake && camel !== snake) {
    return { present: true, ok: false };
  }
  return { present: true, ok: true, value: (hasCamel ? camel : snake)! };
};

const parseSnoozeMinutesOption = (
  raw: unknown,
): { present: false } | { present: true; ok: true; value: number } | { present: true; ok: false } => {
  if (isInteractiveSnoozeBlank(raw)) return { present: false };
  const parsed = parseSnoozeMinutesScalar(raw);
  return parsed === undefined
    ? { present: true, ok: false }
    : { present: true, ok: true, value: parsed };
};

/**
 * Parse the multi-select channel (`action.options`, a Feishu string array for
 * `multi_select_static`). A snooze duration is a single integer: zero selected
 * is treated as an interactive blank (absent), exactly one is accepted, and
 * more than one or any malformed entry is fail-closed rather than silently
 * falling back to a plugin default. Object entries carrying a scalar `value`
 * are tolerated defensively.
 */
const parseSnoozeMinutesOptions = (
  raw: unknown,
): { present: false } | { present: true; ok: true; value: number } | { present: true; ok: false } => {
  if (raw === undefined || raw === null) return { present: false };
  if (!Array.isArray(raw)) return { present: true, ok: false };
  if (raw.length === 0) return { present: false };
  const values = raw.map(entry => {
    const scalar = isRecord(entry) && Object.hasOwn(entry, 'value') ? entry.value : entry;
    return parseSnoozeMinutesScalar(scalar);
  });
  if (values.some(value => value === undefined)) return { present: true, ok: false };
  if (values.length !== 1) return { present: true, ok: false };
  return { present: true, ok: true, value: values[0]! };
};

const extractCorrectionFromRecord = (
  record: Record<string, unknown> | undefined,
): { present: false } | { present: true; ok: true; value: string } | { present: true; ok: false } => {
  if (!record) return { present: false };
  const keys = ['correctionText', 'correction_text', 'correction'] as const;
  let found: string | undefined;
  let present = false;
  for (const key of keys) {
    if (!Object.hasOwn(record, key)) continue;
    const raw = record[key];
    if (raw === undefined || raw === null) continue;
    present = true;
    if (typeof raw !== 'string') return { present: true, ok: false };
    if (found !== undefined && found !== raw) return { present: true, ok: false };
    found = raw;
  }
  if (!present) return { present: false };
  return { present: true, ok: true, value: found! };
};

/**
 * Single interactive text channel (`action.input_value` for a standalone input
 * or `action.option` for a single select_static). `null`/undefined is an
 * interactive blank (absent); any other non-string is malformed.
 */
const parseCorrectionTextScalar = (
  raw: unknown,
): { present: false } | { present: true; ok: true; value: string } | { present: true; ok: false } => {
  if (raw === undefined || raw === null) return { present: false };
  if (typeof raw !== 'string') return { present: true, ok: false };
  return { present: true, ok: true, value: raw };
};

/**
 * Multi-select correction channel (`action.options`). A correction is one text
 * value, so exactly one selected option is accepted. An explicit empty array
 * is an authoritative interactive blank: it wins over a static card default
 * (matching an empty standalone input) and yields no correction text. Zero
 * selections encoded as `null`/absent is treated as no channel; more than one
 * or any malformed entry fails closed rather than silently dropping the choice.
 */
const parseCorrectionOptions = (
  raw: unknown,
): { present: false } | { present: true; ok: true; value: string } | { present: true; ok: false } => {
  if (raw === undefined || raw === null) return { present: false };
  if (!Array.isArray(raw)) return { present: true, ok: false };
  if (raw.length === 0) return { present: true, ok: true, value: '' };
  const texts = raw.map(entry => {
    const scalar = isRecord(entry) && Object.hasOwn(entry, 'value') ? entry.value : entry;
    return typeof scalar === 'string' ? scalar : undefined;
  });
  if (texts.some(text => text === undefined)) return { present: true, ok: false };
  if (texts.length !== 1) return { present: true, ok: false };
  return { present: true, ok: true, value: texts[0]! };
};

/**
 * Strictly parse and normalize a `botmux.micro_feedback.*` callback payload.
 * Fails closed on any missing host identity, invalid verdict, malformed
 * `targetId`, out-of-range/non-integer `snoozeMinutes` (when verdict is
 * `snoozed`), or non-string `correctionText` (when verdict is `corrected`).
 */
export function parsePluginMicroFeedbackPayload(
  data: CardActionData,
  larkAppId: string,
  actionName: string,
): ParsedPluginMicroFeedbackResult {
  const verdict = parsePluginMicroFeedbackVerdict(actionName);
  if (!verdict) return { ok: false, error: 'invalid_plugin_micro_feedback_verdict' };

  const normalizedAppId = trimmedNonEmptyString(larkAppId);
  if (!normalizedAppId) return { ok: false, error: 'invalid_plugin_micro_feedback_app_id' };

  const openMessageId = pluginCardActionMessageId(data);
  if (!openMessageId) return { ok: false, error: 'invalid_plugin_micro_feedback_message_id' };

  const eventId = trimmedNonEmptyString(pluginCardActionEventId(data));
  if (!eventId) return { ok: false, error: 'invalid_plugin_micro_feedback_event_id' };

  const operatorId = microFeedbackOperatorKey(data);
  if (!operatorId) return { ok: false, error: 'invalid_plugin_micro_feedback_operator' };

  const actionValue = isRecord(data.action?.value) ? data.action.value : undefined;
  const targetId = parseStrictTargetId(actionValue);
  if (!targetId) return { ok: false, error: 'invalid_plugin_micro_feedback_target_id' };

  const formValue = isRecord(data.action?.form_value) ? data.action.form_value : undefined;

  let snoozeMinutes: number | undefined;
  if (verdict === 'snoozed') {
    // Validate every present channel (never short-circuit past a malformed
    // value), then prefer interactive user selection over static card defaults:
    // form_value -> standalone input input_value -> action.option (single
    // select) -> action.options (multi select) -> action.value.
    const fromForm = parseSnoozeMinutesFromRecord(formValue, { allowBlank: true });
    const fromInput = parseSnoozeMinutesOption(data.action?.input_value);
    const fromOption = parseSnoozeMinutesOption(data.action?.option);
    const fromOptions = parseSnoozeMinutesOptions(data.action?.options);
    const fromValue = parseSnoozeMinutesFromRecord(actionValue, { allowBlank: false });
    if (
      (fromForm.present && !fromForm.ok)
      || (fromInput.present && !fromInput.ok)
      || (fromOption.present && !fromOption.ok)
      || (fromOptions.present && !fromOptions.ok)
      || (fromValue.present && !fromValue.ok)
    ) {
      return { ok: false, error: 'invalid_plugin_micro_feedback_snooze_minutes' };
    }
    if (fromForm.present && fromForm.ok) {
      snoozeMinutes = fromForm.value;
    } else if (fromInput.present && fromInput.ok) {
      snoozeMinutes = fromInput.value;
    } else if (fromOption.present && fromOption.ok) {
      snoozeMinutes = fromOption.value;
    } else if (fromOptions.present && fromOptions.ok) {
      snoozeMinutes = fromOptions.value;
    } else if (fromValue.present && fromValue.ok) {
      snoozeMinutes = fromValue.value;
    }
  }

  let correctionText: string | undefined;
  if (verdict === 'corrected') {
    const fromForm = extractCorrectionFromRecord(formValue);
    const fromValue = extractCorrectionFromRecord(actionValue);
    const fromInput = parseCorrectionTextScalar(data.action?.input_value);
    const fromOption = parseCorrectionTextScalar(data.action?.option);
    const fromOptions = parseCorrectionOptions(data.action?.options);
    if (
      (fromForm.present && !fromForm.ok)
      || (fromValue.present && !fromValue.ok)
      || (fromInput.present && !fromInput.ok)
      || (fromOption.present && !fromOption.ok)
      || (fromOptions.present && !fromOptions.ok)
    ) {
      return { ok: false, error: 'invalid_plugin_micro_feedback_correction_text' };
    }
    let rawCorrection: string | undefined;
    // Interactive user text wins over static card defaults, in control-channel
    // order: a form field, a standalone input's live input_value, a single
    // select option, a single selected multi-select option, then the static
    // action.value payload. Validating every present channel above still fails
    // closed on a malformed value even when it loses priority.
    if (fromForm.present && fromForm.ok) {
      rawCorrection = fromForm.value;
    } else if (fromInput.present && fromInput.ok) {
      rawCorrection = fromInput.value;
    } else if (fromOption.present && fromOption.ok) {
      rawCorrection = fromOption.value;
    } else if (fromOptions.present && fromOptions.ok) {
      rawCorrection = fromOptions.value;
    } else if (fromValue.present && fromValue.ok) {
      rawCorrection = fromValue.value;
    }
    if (rawCorrection !== undefined) {
      correctionText = sanitizeMicroFeedbackCorrectionText(
        rawCorrection,
        PLUGIN_MICRO_FEEDBACK_CORRECTION_MAX_CHARS,
      );
    }
  }

  const payload: PluginMicroFeedbackPayload = {
    schemaVersion: COGNITION_CONTRACT_SCHEMA_VERSION,
    verdict,
    targetId,
    ...(snoozeMinutes !== undefined ? { snoozeMinutes } : {}),
    ...(correctionText !== undefined ? { correctionText } : {}),
    idempotencyKey: derivePluginMicroFeedbackIdempotencyKey({
      larkAppId: normalizedAppId,
      openMessageId,
      operatorId,
      eventId,
    }),
  };
  return { ok: true, payload };
}

const parseToast = (value: unknown): PluginCardActionToast => {
  if (!isRecord(value)) throw new Error('invalid_plugin_card_action_toast');
  const type = value.type;
  const content = value.content;
  if (
    type !== 'success'
    && type !== 'info'
    && type !== 'warning'
    && type !== 'error'
  ) {
    throw new Error('invalid_plugin_card_action_toast_type');
  }
  if (typeof content !== 'string' || !content.trim() || content.length > 5_000) {
    throw new Error('invalid_plugin_card_action_toast_content');
  }
  return { type, content };
};

export const parsePluginCardActionResponse = (
  value: unknown,
  options: { callbackPolicy?: InteractiveCardCallbackPolicy } = {},
): PluginCardActionAck | undefined => {
  if (!isRecord(value) || value.schemaVersion !== PLUGIN_CARD_ACTION_SCHEMA_VERSION) {
    throw new Error('invalid_plugin_card_action_response_schema');
  }
  if (value.ack === undefined || value.ack === null) return undefined;
  if (!isRecord(value.ack)) throw new Error('invalid_plugin_card_action_ack');
  const ack = value.ack;
  const hasToast = Object.hasOwn(ack, 'toast');
  const hasCard = Object.hasOwn(ack, 'card');
  const toast = hasToast ? parseToast(ack.toast) : undefined;
  if (hasCard && !isRecord(ack.card)) throw new Error('invalid_plugin_card_action_card');
  const card = hasCard ? ack.card as Record<string, unknown> : undefined;
  if (card && findDisallowedCardCallback(card, 'card', options.callbackPolicy)) {
    throw new Error('invalid_plugin_card_action_card_callback');
  }
  if (!toast && !card) return undefined;
  const result: PluginCardActionAck = {};
  if (toast) result.toast = toast;
  if (card) result.card = { type: 'raw', data: card };
  return result;
};
