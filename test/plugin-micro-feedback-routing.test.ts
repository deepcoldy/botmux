import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  isBotmuxCardAction,
  isPluginMicroFeedbackAction,
  parsePluginMicroFeedbackVerdict,
  PLUGIN_MICRO_FEEDBACK_PREFIX,
  PLUGIN_MICRO_FEEDBACK_VERDICTS,
  pluginCardActionSelectorOverlapsBotmux,
} from '../src/core/card-action-namespace.js';
import {
  findDisallowedCardCallback,
  withPluginMicroFeedbackPolicy,
} from '../src/core/card-callback-policy.js';
import { normalizeInteractiveCardInput } from '../src/core/interactive-card-input.js';
import {
  CARD_ACTION_PROVENANCE_TTL_MS,
  clearStagedCardRebindsForTest,
  commitStagedCardRebind,
  MemoryCardActionProvenanceStore,
  rollbackStagedCardRebind,
  setCardActionProvenanceStoreForTest,
  stageCardResponseRebind,
} from '../src/core/plugins/card-action-provenance.js';
import {
  buildPluginCardActionCapabilitiesSnapshot,
  parsePluginCardActionCapabilitiesSnapshot,
  pluginCardActionCapabilityRecords,
  serializePluginCardActionCapabilitiesSnapshot,
} from '../src/core/plugins/card-actions/capabilities.js';
import {
  createPluginCardActionGateway,
  createPluginCardCallbackPolicy,
  resolvePluginCardActionRoute,
} from '../src/core/plugins/card-actions/gateway.js';
import {
  buildPluginCardActionRequest,
  derivePluginMicroFeedbackIdempotencyKey,
  parsePluginMicroFeedbackPayload,
  PLUGIN_CARD_ACTION_ENDPOINT_ENV,
  PLUGIN_CARD_ACTION_REQUEST_MAX_BYTES,
  PLUGIN_CARD_ACTION_TOKEN_ENV,
  sanitizeMicroFeedbackCorrectionText,
} from '../src/core/plugins/card-actions/protocol.js';
import { createPluginCommandGateway } from '../src/core/plugins/commands/gateway.js';
import { scanPluginContributions } from '../src/core/plugins/convention-scanner.js';
import { installLocalPlugin } from '../src/core/plugins/install.js';
import { materializePlugin } from '../src/core/plugins/materializer.js';
import { loadPluginServiceDefinition } from '../src/core/plugins/runtime.js';
import { resolvePluginServiceSpec } from '../src/core/plugins/service-manager.js';
import {
  collectReservedPluginCallbackEndpoints,
  upstreamPathMatchesReservedEndpoint,
} from '../src/core/plugins/webhooks/protocol.js';
import type {
  InstalledPluginRecord,
  PluginCardActionsContribution,
  PluginRegistryFile,
  PluginServiceState,
} from '../src/core/plugins/types.js';
import type { CardActionData } from '../src/im/lark/card-handler.js';

const makeRecord = (
  id: string,
  options: {
    actions?: string[];
    prefixes?: string[];
    microFeedback?: true;
    endpoint?: string;
    commands?: Array<{ name: string; description?: string }>;
  } = {},
): InstalledPluginRecord => ({
  id,
  packageName: `@botmux-ai/plugin-${id}`,
  version: '1.0.0',
  source: { type: 'local', spec: `/plugins/${id}` },
  manifest: { schemaVersion: 1, id, service: { mode: 'auto' } },
  contributions: {
    service: { entry: 'service/index.js', mode: 'auto' },
    cardActions: {
      schemaVersion: 1,
      ...(options.actions ? { actions: options.actions } : {}),
      ...(options.prefixes ? { actionPrefixes: options.prefixes } : {}),
      ...(options.microFeedback ? { microFeedback: true } : {}),
      endpoint: options.endpoint ?? '/botmux/card-actions/v1',
    },
    ...(options.commands
      ? { commands: { schemaVersion: 1, endpoint: '/botmux/commands/v1', commands: options.commands } }
      : {}),
  },
  installedAt: new Date(0).toISOString(),
  updatedAt: new Date(0).toISOString(),
});

const registryOf = (...records: InstalledPluginRecord[]): PluginRegistryFile => ({
  schemaVersion: 1,
  plugins: Object.fromEntries(records.map(record => [record.id, record])),
});

const onlineState = (pluginId: string, port = 43210): PluginServiceState => ({
  pluginId,
  updatedAt: new Date(0).toISOString(),
  status: 'online',
  port,
});

const successResponse = (ack: Record<string, unknown> = { toast: { type: 'success', content: 'ok' } }): Response =>
  new Response(JSON.stringify({ schemaVersion: 1, ack }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });

const testLog = () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() });

const makeMicroFeedbackEvent = (
  verdict: string,
  overrides: {
    eventId?: string | null;
    messageId?: string | null;
    operator?: CardActionData['operator'];
    value?: Record<string, unknown>;
    formValue?: Record<string, unknown>;
    option?: unknown;
    options?: unknown;
    inputValue?: unknown;
    name?: string;
  } = {},
): CardActionData => {
  const hasExplicitTarget = overrides.value !== undefined
    && (Object.hasOwn(overrides.value, 'targetId') || Object.hasOwn(overrides.value, 'target_id'));
  const value: Record<string, unknown> = {
    action: `${PLUGIN_MICRO_FEEDBACK_PREFIX}${verdict}`,
    ...(hasExplicitTarget ? {} : { target_id: 'loop:2026-12-17/item_1' }),
    ...(overrides.value ?? {}),
  };
  return {
    ...(overrides.eventId === null ? {} : { event_id: overrides.eventId ?? 'evt_mf_1' }),
    operator: overrides.operator === undefined ? { open_id: 'ou_verified_1', union_id: 'on_verified_1' } : overrides.operator,
    ...(overrides.messageId === null ? {} : { context: { open_message_id: overrides.messageId ?? 'om_card_1' } }),
    action: {
      ...(overrides.name !== undefined ? { name: overrides.name } : {}),
      value: value as Record<string, string>,
      ...(overrides.formValue !== undefined ? { form_value: overrides.formValue } : {}),
      ...(overrides.option !== undefined ? { option: overrides.option } : {}),
      ...(overrides.options !== undefined ? { options: overrides.options } : {}),
      ...(overrides.inputValue !== undefined ? { input_value: overrides.inputValue } : {}),
    },
  };
};

describe('micro-feedback payload parsing and idempotency', () => {
  it('parses all four canonical verdicts with strict targetId validation', () => {
    for (const verdict of PLUGIN_MICRO_FEEDBACK_VERDICTS) {
      const action = `${PLUGIN_MICRO_FEEDBACK_PREFIX}${verdict}`;
      const result = parsePluginMicroFeedbackPayload(
        makeMicroFeedbackEvent(verdict, { value: { targetId: 'A-z0_9.:/-' } }),
        'cli_app_1',
        action,
      );
      expect(result.ok, verdict).toBe(true);
      if (!result.ok) continue;
      expect(result.payload).toMatchObject({
        schemaVersion: 1,
        verdict,
        targetId: 'A-z0_9.:/-',
      });
      expect(result.payload.idempotencyKey).toMatch(/^[0-9a-f]{64}$/);
    }

    // Boundary targetId lengths: 1 and 128 succeed; 0 and 129 fail.
    expect(parsePluginMicroFeedbackPayload(
      makeMicroFeedbackEvent('accepted', { value: { target_id: 'a' } }),
      'cli_app_1',
      'botmux.micro_feedback.accepted',
    ).ok).toBe(true);
    expect(parsePluginMicroFeedbackPayload(
      makeMicroFeedbackEvent('accepted', { value: { target_id: 'x'.repeat(128) } }),
      'cli_app_1',
      'botmux.micro_feedback.accepted',
    ).ok).toBe(true);

    for (const badTargetId of ['', 'x'.repeat(129), 'has space', 'bad?query', 'bad$var', 'line\nbreak', '中文id', 42, null]) {
      const result = parsePluginMicroFeedbackPayload(
        makeMicroFeedbackEvent('accepted', { value: { target_id: badTargetId } }),
        'cli_app_1',
        'botmux.micro_feedback.accepted',
      );
      expect(result, `targetId=${JSON.stringify(badTargetId)}`).toEqual({
        ok: false,
        error: 'invalid_plugin_micro_feedback_target_id',
      });
    }

    // Conflicting targetId and target_id fail closed.
    expect(parsePluginMicroFeedbackPayload(
      makeMicroFeedbackEvent('accepted', { value: { targetId: 'loop_a', target_id: 'loop_b' } }),
      'cli_app_1',
      'botmux.micro_feedback.accepted',
    )).toEqual({ ok: false, error: 'invalid_plugin_micro_feedback_target_id' });
  });

  it('validates snoozeMinutes strictly on snoozed and omits it on other verdicts', () => {
    const snoozeAction = 'botmux.micro_feedback.snoozed';

    // Omitted snoozeMinutes is valid (plugin uses its default policy).
    const omitted = parsePluginMicroFeedbackPayload(
      makeMicroFeedbackEvent('snoozed'),
      'cli_app',
      snoozeAction,
    );
    expect(omitted.ok).toBe(true);
    if (omitted.ok) expect(omitted.payload).not.toHaveProperty('snoozeMinutes');

    // Valid numeric and strict string boundaries (5..10080) from value, form_value, or option.
    for (const [label, overrides, expected] of [
      ['min number', { value: { snooze_minutes: 5 } }, 5],
      ['max number', { value: { snoozeMinutes: 10_080 } }, 10_080],
      ['string in value', { value: { snooze_minutes: '60' } }, 60],
      ['string in form_value', { formValue: { snooze_minutes: '1440' } }, 1440],
      ['select option', { option: '30' }, 30],
    ] as const) {
      const parsed = parsePluginMicroFeedbackPayload(
        makeMicroFeedbackEvent('snoozed', overrides),
        'cli_app',
        snoozeAction,
      );
      expect(parsed.ok, label).toBe(true);
      if (parsed.ok) expect(parsed.payload.snoozeMinutes, label).toBe(expected);
    }

    // Invalid snoozeMinutes fail closed on snoozed.
    for (const bad of [0, 4, -5, 10_081, 30.5, Number.NaN, Number.POSITIVE_INFINITY, '0', '4', '060', ' 60 ', '60.0', '1e2', 'abc', '', null, true]) {
      const parsed = parsePluginMicroFeedbackPayload(
        makeMicroFeedbackEvent('snoozed', { value: { snooze_minutes: bad } }),
        'cli_app',
        snoozeAction,
      );
      expect(parsed, `snooze=${String(bad)}`).toEqual({
        ok: false,
        error: 'invalid_plugin_micro_feedback_snooze_minutes',
      });
    }

    // Conflicting camel/snake snooze values fail closed.
    expect(parsePluginMicroFeedbackPayload(
      makeMicroFeedbackEvent('snoozed', { value: { snoozeMinutes: 30, snooze_minutes: 60 } }),
      'cli_app',
      snoozeAction,
    )).toEqual({ ok: false, error: 'invalid_plugin_micro_feedback_snooze_minutes' });

    // Non-snoozed verdicts omit snoozeMinutes even when present in payload.
    const accepted = parsePluginMicroFeedbackPayload(
      makeMicroFeedbackEvent('accepted', { value: { snooze_minutes: 60 } }),
      'cli_app',
      'botmux.micro_feedback.accepted',
    );
    expect(accepted.ok).toBe(true);
    if (accepted.ok) expect(accepted.payload).not.toHaveProperty('snoozeMinutes');
  });

  it('prioritizes interactive snoozeMinutes (form_value -> option -> action.value), allows blank interactive controls, and rejects any malformed channel', () => {
    const snoozeAction = 'botmux.micro_feedback.snoozed';

    // User form_value overrides static action.value default.
    const formWins = parsePluginMicroFeedbackPayload(
      makeMicroFeedbackEvent('snoozed', {
        value: { snooze_minutes: '60' },
        formValue: { snooze_minutes: '1440' },
      }),
      'cli_app',
      snoozeAction,
    );
    expect(formWins.ok).toBe(true);
    if (formWins.ok) expect(formWins.payload.snoozeMinutes).toBe(1440);

    // User select option overrides static action.value default.
    const optionWins = parsePluginMicroFeedbackPayload(
      makeMicroFeedbackEvent('snoozed', {
        value: { snooze_minutes: '60' },
        option: '1440',
      }),
      'cli_app',
      snoozeAction,
    );
    expect(optionWins.ok).toBe(true);
    if (optionWins.ok) expect(optionWins.payload.snoozeMinutes).toBe(1440);

    // Untouched interactive form_value (null / empty / whitespace) falls back cleanly to static default or omitted.
    for (const blank of [null, '', '   ']) {
      const fallbackToDefault = parsePluginMicroFeedbackPayload(
        makeMicroFeedbackEvent('snoozed', {
          value: { snooze_minutes: '60' },
          formValue: { snooze_minutes: blank },
        }),
        'cli_app',
        snoozeAction,
      );
      expect(fallbackToDefault.ok, `blank=${JSON.stringify(blank)}`).toBe(true);
      if (fallbackToDefault.ok) expect(fallbackToDefault.payload.snoozeMinutes).toBe(60);

      const fallbackToOmitted = parsePluginMicroFeedbackPayload(
        makeMicroFeedbackEvent('snoozed', {
          formValue: { snooze_minutes: blank },
          option: blank,
        }),
        'cli_app',
        snoozeAction,
      );
      expect(fallbackToOmitted.ok, `blank-omitted=${JSON.stringify(blank)}`).toBe(true);
      if (fallbackToOmitted.ok) expect(fallbackToOmitted.payload).not.toHaveProperty('snoozeMinutes');
    }

    // Never short-circuit past a malformed channel: bad form_value, option, or static action.value all fail closed.
    for (const [label, overrides] of [
      ['bad form_value with valid static value', { value: { snooze_minutes: '60' }, formValue: { snooze_minutes: 'evil_garbage' } }],
      ['bad option with valid static value', { value: { snooze_minutes: '60' }, option: 'evil_garbage' }],
      ['bad static value with valid form_value', { value: { snooze_minutes: 'evil_garbage' }, formValue: { snooze_minutes: '1440' } }],
      ['static action.value null still fails closed', { value: { snooze_minutes: null }, formValue: { snooze_minutes: '1440' } }],
      ['static action.value empty string still fails closed', { value: { snooze_minutes: '' }, formValue: { snooze_minutes: '1440' } }],
    ] as const) {
      expect(
        parsePluginMicroFeedbackPayload(
          makeMicroFeedbackEvent('snoozed', overrides),
          'cli_app',
          snoozeAction,
        ),
        label,
      ).toEqual({ ok: false, error: 'invalid_plugin_micro_feedback_snooze_minutes' });
    }
  });

  it('parses multi_select_static action.options for snooze and fails closed on ambiguous/malformed selections', () => {
    const snoozeAction = 'botmux.micro_feedback.snoozed';

    const single = parsePluginMicroFeedbackPayload(
      makeMicroFeedbackEvent('snoozed', { options: ['60'] }),
      'cli_app', snoozeAction,
    );
    expect(single.ok).toBe(true);
    if (single.ok) expect(single.payload.snoozeMinutes).toBe(60);

    // A single object entry carrying a scalar value is tolerated defensively.
    const objectEntry = parsePluginMicroFeedbackPayload(
      makeMicroFeedbackEvent('snoozed', { options: [{ value: '90' }] }),
      'cli_app', snoozeAction,
    );
    expect(objectEntry.ok).toBe(true);
    if (objectEntry.ok) expect(objectEntry.payload.snoozeMinutes).toBe(90);

    // Empty multi-select is an interactive blank -> omitted (plugin default).
    const empty = parsePluginMicroFeedbackPayload(
      makeMicroFeedbackEvent('snoozed', { options: [] }),
      'cli_app', snoozeAction,
    );
    expect(empty.ok).toBe(true);
    if (empty.ok) expect(empty.payload).not.toHaveProperty('snoozeMinutes');

    // Multiple selected durations are ambiguous for one integer -> fail closed.
    expect(parsePluginMicroFeedbackPayload(
      makeMicroFeedbackEvent('snoozed', { options: ['60', '120'] }),
      'cli_app', snoozeAction,
    )).toEqual({ ok: false, error: 'invalid_plugin_micro_feedback_snooze_minutes' });

    // Malformed entry / non-array options fail closed.
    expect(parsePluginMicroFeedbackPayload(
      makeMicroFeedbackEvent('snoozed', { options: ['evil'] }),
      'cli_app', snoozeAction,
    )).toEqual({ ok: false, error: 'invalid_plugin_micro_feedback_snooze_minutes' });
    expect(parsePluginMicroFeedbackPayload(
      makeMicroFeedbackEvent('snoozed', { options: '60' }),
      'cli_app', snoozeAction,
    )).toEqual({ ok: false, error: 'invalid_plugin_micro_feedback_snooze_minutes' });

    // A malformed options channel still fails even when form_value is valid
    // (no short-circuit).
    expect(parsePluginMicroFeedbackPayload(
      makeMicroFeedbackEvent('snoozed', { options: ['bad'], formValue: { snooze_minutes: '1440' } }),
      'cli_app', snoozeAction,
    )).toEqual({ ok: false, error: 'invalid_plugin_micro_feedback_snooze_minutes' });
  });

  it('treats an empty multi-select correction as an explicit blank that clears a static default', () => {
    const correctionAction = `${PLUGIN_MICRO_FEEDBACK_PREFIX}corrected`;
    // Empty options is authoritative blank like an empty standalone input:
    // it must suppress the static action.value correctionText placeholder.
    const cleared = parsePluginMicroFeedbackPayload(
      makeMicroFeedbackEvent('corrected', {
        value: { correctionText: 'use default' },
        options: [],
      }),
      'cli_app', correctionAction,
    );
    expect(cleared.ok).toBe(true);
    if (cleared.ok) expect(cleared.payload).not.toHaveProperty('correctionText');

    // Without a static default the outcome is the same omission.
    const bare = parsePluginMicroFeedbackPayload(
      makeMicroFeedbackEvent('corrected', { options: [] }),
      'cli_app', correctionAction,
    );
    expect(bare.ok).toBe(true);
    if (bare.ok) expect(bare.payload).not.toHaveProperty('correctionText');

    // null/absent options remain "no channel" and still fall back to static.
    const fallback = parsePluginMicroFeedbackPayload(
      makeMicroFeedbackEvent('corrected', { value: { correctionText: 'use default' } }),
      'cli_app', correctionAction,
    );
    expect(fallback.ok).toBe(true);
    if (fallback.ok) expect(fallback.payload.correctionText).toBe('use default');
  });

  it('keeps the legacy action envelope for ordinary requests and attaches raw channels only for micro-feedback', () => {
    // A large action.options was previously dropped from the forwarded envelope.
    // Unconditionally forwarding it could inflate an ordinary request past the
    // 256 KiB budget and make the gateway drop the POST entirely.
    const hugeOptions = Array.from({ length: 20_000 }, (_, i) => `opt-${i}-${'x'.repeat(8)}`);
    const ordinary = {
      event_id: 'evt_ordinary', operator: { open_id: 'ou_1' }, context: { open_message_id: 'om_1' },
      action: {
        name: 'submit', value: { action: 'plugin.do', record_id: 'r1' },
        option: 'a', options: hugeOptions, input_value: 'typed', form_value: {},
      },
    } as unknown as CardActionData;
    const req = buildPluginCardActionRequest(ordinary, 'cli_app', 'plugin.do');
    expect(Object.hasOwn(req.action, 'options')).toBe(false);
    expect(Object.hasOwn(req.action, 'inputValue')).toBe(false);
    expect(req.action.option).toBe('a');
    expect(Buffer.byteLength(JSON.stringify(req))).toBeLessThan(PLUGIN_CARD_ACTION_REQUEST_MAX_BYTES);

    // A micro-feedback request with a present channel keeps it as a recovery
    // path; an absent channel is not emitted as null.
    const microInput = makeMicroFeedbackEvent('snoozed', { inputValue: '60' });
    const parsed = parsePluginMicroFeedbackPayload(microInput, 'cli_app', `${PLUGIN_MICRO_FEEDBACK_PREFIX}snoozed`);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) throw new Error('parse failed');
    const microReq = buildPluginCardActionRequest(microInput, 'cli_app', `${PLUGIN_MICRO_FEEDBACK_PREFIX}snoozed`, undefined, parsed.payload);
    expect(microReq.action.inputValue).toBe('60');
    expect(Object.hasOwn(microReq.action, 'options')).toBe(false);
  });

  it('covers the full standalone control x verdict matrix without dropping interaction values', () => {
    const actionFor = (verdict: string) => `${PLUGIN_MICRO_FEEDBACK_PREFIX}${verdict}`;

    // Each standalone control carries its interactive value in a distinct
    // channel. For the two value-bearing verdicts the host must normalize it;
    // for accepted/dismissed_noisy no extra field is required. The raw POST
    // envelope must also retain the channel so the plugin can recover it.
    const controls = [
      {
        tag: 'input',
        wireKey: 'inputValue' as const,
        snooze: 60,
        correction: 'Reassign to payments',
      },
      {
        tag: 'select_static',
        wireKey: 'option' as const,
        snooze: 60,
        correction: 'Reassign to payments',
      },
      {
        tag: 'multi_select_static',
        wireKey: 'options' as const,
        snooze: 60,
        correction: 'Reassign to payments',
      },
    ] as const;

    for (const control of controls) {
      // snoozed: duration normalized from the control's channel.
      const snoozeEvent = makeMicroFeedbackEvent('snoozed', {
        eventId: `evt_snooze_${control.tag}`,
        ...(control.tag === 'input' ? { inputValue: '60' } : {}),
        ...(control.tag === 'select_static' ? { option: '60' } : {}),
        ...(control.tag === 'multi_select_static' ? { options: ['60'] } : {}),
      });
      const snoozeParsed = parsePluginMicroFeedbackPayload(snoozeEvent, 'cli_app', actionFor('snoozed'));
      expect(snoozeParsed.ok, `snoozed/${control.tag}`).toBe(true);
      if (snoozeParsed.ok) expect(snoozeParsed.payload.snoozeMinutes, `snoozed/${control.tag}`).toBe(control.snooze);

      // corrected: free text normalized from the control's channel.
      const correctionOverrides = control.tag === 'input'
        ? { inputValue: 'Reassign to payments' }
        : control.tag === 'select_static'
          ? { option: 'Reassign to payments' }
          : { options: ['Reassign to payments'] };
      const correctionEvent = makeMicroFeedbackEvent('corrected', {
        eventId: `evt_corr_${control.tag}`,
        ...correctionOverrides,
      });
      const correctionParsed = parsePluginMicroFeedbackPayload(correctionEvent, 'cli_app', actionFor('corrected'));
      expect(correctionParsed.ok, `corrected/${control.tag}`).toBe(true);
      if (correctionParsed.ok) {
        expect(correctionParsed.payload.correctionText, `corrected/${control.tag}`).toBe(control.correction);
      }

      // accepted / dismissed_noisy need no value: parse ok and no value fields.
      for (const verdict of ['accepted', 'dismissed_noisy'] as const) {
        const event = makeMicroFeedbackEvent(verdict, { eventId: `evt_${verdict}_${control.tag}` });
        const parsed = parsePluginMicroFeedbackPayload(event, 'cli_app', actionFor(verdict));
        expect(parsed.ok, `${verdict}/${control.tag}`).toBe(true);
        if (parsed.ok) {
          expect(parsed.payload).not.toHaveProperty('snoozeMinutes');
          expect(parsed.payload).not.toHaveProperty('correctionText');
        }
      }

      // The actual POST request built for the value-bearing event must keep the
      // raw control channel AND carry the normalized microFeedback payload
      // (the gateway passes the parsed payload as the builder's 5th arg).
      const request = buildPluginCardActionRequest(
        snoozeEvent, 'cli_app', actionFor('snoozed'), undefined,
        snoozeParsed.ok ? snoozeParsed.payload : undefined,
      );
      expect((request.action as Record<string, unknown>)[control.wireKey], `wire ${control.tag}`).toEqual(
        control.tag === 'multi_select_static' ? ['60'] : '60',
      );
      expect(request.microFeedback?.snoozeMinutes).toBe(60);
    }
  });

  it('fails closed on ambiguous or malformed control x verdict values', () => {
    const snoozeAction = `${PLUGIN_MICRO_FEEDBACK_PREFIX}snoozed`;
    const correctionAction = `${PLUGIN_MICRO_FEEDBACK_PREFIX}corrected`;

    // A non-numeric standalone input for snooze is rejected.
    expect(parsePluginMicroFeedbackPayload(
      makeMicroFeedbackEvent('snoozed', { inputValue: 'not-minutes' }), 'cli_app', snoozeAction,
    )).toEqual({ ok: false, error: 'invalid_plugin_micro_feedback_snooze_minutes' });

    // Multi-select with two durations is ambiguous -> rejected.
    expect(parsePluginMicroFeedbackPayload(
      makeMicroFeedbackEvent('snoozed', { options: ['60', '120'] }), 'cli_app', snoozeAction,
    )).toEqual({ ok: false, error: 'invalid_plugin_micro_feedback_snooze_minutes' });

    // Multi-select correction with more than one choice is ambiguous -> rejected.
    expect(parsePluginMicroFeedbackPayload(
      makeMicroFeedbackEvent('corrected', { options: ['reason a', 'reason b'] }), 'cli_app', correctionAction,
    )).toEqual({ ok: false, error: 'invalid_plugin_micro_feedback_correction_text' });

    // A non-string single-select correction option is rejected.
    expect(parsePluginMicroFeedbackPayload(
      makeMicroFeedbackEvent('corrected', { option: 42 }), 'cli_app', correctionAction,
    )).toEqual({ ok: false, error: 'invalid_plugin_micro_feedback_correction_text' });
  });

  it('prefers a standalone input input_value over a static action.value correction default', () => {
    const correctedAction = 'botmux.micro_feedback.corrected';
    const r = parsePluginMicroFeedbackPayload(
      makeMicroFeedbackEvent('corrected', {
        value: { correctionText: 'static placeholder' },
        inputValue: 'actual user correction',
      }),
      'cli_app', correctedAction,
    );
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.payload.correctionText).toBe('actual user correction');

    // An explicitly cleared standalone input (empty string) wins over the
    // static placeholder and yields no correction text.
    const cleared = parsePluginMicroFeedbackPayload(
      makeMicroFeedbackEvent('corrected', {
        value: { correctionText: 'static placeholder' },
        inputValue: '',
      }),
      'cli_app', correctedAction,
    );
    expect(cleared.ok).toBe(true);
    if (cleared.ok) expect(cleared.payload).not.toHaveProperty('correctionText');

    // form_value still outranks the standalone input.
    const formWins = parsePluginMicroFeedbackPayload(
      makeMicroFeedbackEvent('corrected', {
        value: { correctionText: 'static placeholder' },
        inputValue: 'standalone typed',
        formValue: { correction_text: 'form typed' },
      }),
      'cli_app', correctedAction,
    );
    expect(formWins.ok).toBe(true);
    if (formWins.ok) expect(formWins.payload.correctionText).toBe('form typed');
  });

  it('does not drop correction body after a long whitespace/control prefix', () => {
    const text = ' '.repeat(65_536) + 'Reassign this item';
    expect(sanitizeMicroFeedbackCorrectionText(text)).toBe('Reassign this item');
    // Control-char prefix beyond the old cutoff is also retained.
    expect(sanitizeMicroFeedbackCorrectionText('\x00'.repeat(70_000) + 'keep me')).toBe('keep me');
  });

  it('extracts, strips C0/C1 control chars from, and truncates correctionText by Unicode code points', () => {
    const correctedAction = 'botmux.micro_feedback.corrected';

    // form_value takes precedence over action.value; C0/C1 stripped, newlines/tabs normalized.
    const fromForm = parsePluginMicroFeedbackPayload(
      makeMicroFeedbackEvent('corrected', {
        value: { correction_text: 'from-value' },
        formValue: { correction_text: '  \x00Hello\x07\x1b\x7f\x80\x9f \t\r\n world  ' },
      }),
      'cli_app',
      correctedAction,
    );
    expect(fromForm.ok).toBe(true);
    if (fromForm.ok) {
      expect(fromForm.payload.correctionText).toBe('Hello world');
      expect(fromForm.payload.correctionText).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
    }

    // Fallback to action.value and input_value when form_value lacks the field.
    const fromValue = parsePluginMicroFeedbackPayload(
      makeMicroFeedbackEvent('corrected', { value: { correctionText: 'Wrong assignee' } }),
      'cli_app',
      correctedAction,
    );
    expect(fromValue.ok).toBe(true);
    if (fromValue.ok) expect(fromValue.payload.correctionText).toBe('Wrong assignee');

    const fromInput = parsePluginMicroFeedbackPayload(
      makeMicroFeedbackEvent('corrected', { inputValue: 'Standalone input note' }),
      'cli_app',
      correctedAction,
    );
    expect(fromInput.ok).toBe(true);
    if (fromInput.ok) expect(fromInput.payload.correctionText).toBe('Standalone input note');

    // Truncates to <= 1000 Unicode code points without splitting astral surrogate pairs.
    const emojiStream = '😀'.repeat(1_250);
    const truncated = sanitizeMicroFeedbackCorrectionText(emojiStream);
    expect(truncated).toBeDefined();
    expect(Array.from(truncated!).length).toBe(1_000);
    expect(truncated).toBe('😀'.repeat(1_000));

    // Unpaired surrogates are stripped cleanly.
    expect(sanitizeMicroFeedbackCorrectionText('pre\uD800mid\uDC00post')).toBe('premidpost');

    // Control-only / whitespace-only correction text is omitted.
    const emptyForm = parsePluginMicroFeedbackPayload(
      makeMicroFeedbackEvent('corrected', { formValue: { correction_text: '\x00\x07 \t\n\x9f' } }),
      'cli_app',
      correctedAction,
    );
    expect(emptyForm.ok).toBe(true);
    if (emptyForm.ok) expect(emptyForm.payload).not.toHaveProperty('correctionText');

    // Non-string correction_text fails closed.
    expect(parsePluginMicroFeedbackPayload(
      makeMicroFeedbackEvent('corrected', { formValue: { correction_text: { nested: true } } }),
      'cli_app',
      correctedAction,
    )).toEqual({ ok: false, error: 'invalid_plugin_micro_feedback_correction_text' });

    // Non-corrected verdicts omit correctionText.
    const dismissed = parsePluginMicroFeedbackPayload(
      makeMicroFeedbackEvent('dismissed_noisy', { formValue: { correction_text: 'should not leak' } }),
      'cli_app',
      'botmux.micro_feedback.dismissed_noisy',
    );
    expect(dismissed.ok).toBe(true);
    if (dismissed.ok) expect(dismissed.payload).not.toHaveProperty('correctionText');
  });

  it('derives deterministic, separator-collision-free idempotency keys and fails closed without eventId or operator', () => {
    const k1 = derivePluginMicroFeedbackIdempotencyKey({
      larkAppId: 'cli_a:b',
      openMessageId: 'om_c',
      operatorId: 'open:ou_1',
      eventId: 'evt_1',
    });
    const k2 = derivePluginMicroFeedbackIdempotencyKey({
      larkAppId: 'cli_a',
      openMessageId: 'b:om_c',
      operatorId: 'open:ou_1',
      eventId: 'evt_1',
    });
    const k1Again = derivePluginMicroFeedbackIdempotencyKey({
      larkAppId: 'cli_a:b',
      openMessageId: 'om_c',
      operatorId: 'open:ou_1',
      eventId: 'evt_1',
    });
    expect(k1).toMatch(/^[0-9a-f]{64}$/);
    expect(k1).toBe(k1Again);
    expect(k1).not.toBe(k2);

    // Flat event_id and wrapped header.event_id produce the identical idempotencyKey.
    const flat = parsePluginMicroFeedbackPayload(
      makeMicroFeedbackEvent('accepted', { eventId: 'evt_same' }),
      'cli_a',
      'botmux.micro_feedback.accepted',
    );
    const wrapped = parsePluginMicroFeedbackPayload(
      {
        ...makeMicroFeedbackEvent('accepted', { eventId: null }),
        header: { event_id: 'evt_same' },
      },
      'cli_a',
      'botmux.micro_feedback.accepted',
    );
    expect(flat.ok && wrapped.ok).toBe(true);
    if (flat.ok && wrapped.ok) expect(flat.payload.idempotencyKey).toBe(wrapped.payload.idempotencyKey);

    // Missing eventId fails closed.
    expect(parsePluginMicroFeedbackPayload(
      makeMicroFeedbackEvent('accepted', { eventId: null }),
      'cli_a',
      'botmux.micro_feedback.accepted',
    )).toEqual({ ok: false, error: 'invalid_plugin_micro_feedback_event_id' });

    // Missing verified operator fails closed even if action.value contains spoofed open_id.
    expect(parsePluginMicroFeedbackPayload(
      makeMicroFeedbackEvent('accepted', { operator: {}, value: { open_id: 'ou_spoofed' } }),
      'cli_a',
      'botmux.micro_feedback.accepted',
    )).toEqual({ ok: false, error: 'invalid_plugin_micro_feedback_operator' });
  });
});

describe('micro-feedback namespace, scanner, capabilities, and service wiring', () => {
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'botmux-micro-feedback-scan-'));
    vi.stubEnv('HOME', home);
    vi.stubEnv('USERPROFILE', home);
    vi.stubEnv('BOTMUX_NO_CLAIM', '1');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  it('keeps feedback_* built-in and rejects manual selectors overlapping botmux.micro_feedback.*', () => {
    expect(isBotmuxCardAction('feedback_helpful')).toBe(true);
    expect(isPluginMicroFeedbackAction('feedback_helpful')).toBe(false);
    expect(isBotmuxCardAction('botmux.micro_feedback.accepted')).toBe(false);
    expect(isPluginMicroFeedbackAction('botmux.micro_feedback.accepted')).toBe(true);
    expect(parsePluginMicroFeedbackVerdict('botmux.micro_feedback.accepted')).toBe('accepted');
    expect(parsePluginMicroFeedbackVerdict('botmux.micro_feedback.evil')).toBeUndefined();

    for (const action of ['botmux.micro_feedback.accepted', 'botmux.micro_feedback.evil', 'botmux.micro_feedback.']) {
      expect(pluginCardActionSelectorOverlapsBotmux(action, 'action'), action).toBe(true);
    }
    for (const prefix of ['botmux.', 'botmux.micro_', 'botmux.micro_feedback.', 'botmux.micro_feedback.acc']) {
      expect(pluginCardActionSelectorOverlapsBotmux(prefix, 'prefix'), prefix).toBe(true);
    }
    expect(pluginCardActionSelectorOverlapsBotmux('example.feedback.', 'prefix')).toBe(false);
    expect(pluginCardActionSelectorOverlapsBotmux('botmux.other.', 'prefix')).toBe(false);
  });

  it('accepts a microFeedback-only plugin across scanner, install, materializer, capabilities, webhooks, and service-manager', async () => {
    const source = join(home, 'mf-only-src');
    const runtime = join(source, 'dist');
    mkdirSync(join(runtime, 'service'), { recursive: true });
    mkdirSync(join(runtime, 'card-actions'), { recursive: true });
    writeFileSync(join(source, 'package.json'), JSON.stringify({
      name: '@botmux-ai/plugin-mf-only',
      version: '1.0.0',
      type: 'module',
      keywords: ['botmux-plugin'],
      botmux: { schemaVersion: 1, id: 'mf-only', service: { mode: 'auto' } },
    }));
    writeFileSync(join(runtime, 'package.json'), JSON.stringify({ type: 'module' }));
    writeFileSync(join(runtime, 'service', 'server.js'), 'setInterval(() => {}, 60000);\n');
    writeFileSync(join(runtime, 'service', 'index.js'), `export default {
      port: 44180,
      pm2: { script: './service/server.js', env: { BOTMUX_PLUGIN_CARD_ACTION_TOKEN: 'forged' } },
    };\n`);
    writeFileSync(join(runtime, 'card-actions', 'index.json'), JSON.stringify({
      schemaVersion: 1,
      microFeedback: true,
      endpoint: '/internal/micro-feedback',
    }));

    const installed = installLocalPlugin(source);
    const expectedContribution: PluginCardActionsContribution = {
      schemaVersion: 1,
      microFeedback: true,
      endpoint: '/internal/micro-feedback',
    };
    expect(installed.record.contributions?.cardActions).toEqual(expectedContribution);

    const materialized = materializePlugin('mf-only');
    expect(materialized.cardActions).toEqual(expectedContribution);

    // Capabilities snapshot preserves microFeedback-only contributions cleanly.
    const snapshot = buildPluginCardActionCapabilitiesSnapshot(
      ['mf-only'],
      registryOf(installed.record),
    );
    expect(snapshot).toEqual({
      schemaVersion: 1,
      plugins: [{ id: 'mf-only', cardActions: expectedContribution }],
    });
    const roundTripped = parsePluginCardActionCapabilitiesSnapshot(
      serializePluginCardActionCapabilitiesSnapshot(snapshot),
    );
    expect(roundTripped).toEqual(snapshot);
    expect(pluginCardActionCapabilityRecords(roundTripped!)).toEqual([
      { id: 'mf-only', contributions: { cardActions: expectedContribution } },
    ]);

    // Reserved callback endpoints include microFeedback-only cardActions.endpoint.
    const reserved = collectReservedPluginCallbackEndpoints(installed.record.contributions);
    expect(reserved.some(ep => upstreamPathMatchesReservedEndpoint('/internal/micro-feedback', ep))).toBe(true);

    // Service manager enforces fixed port, strips forged token, and injects endpoint + loopback token.
    const definition = (await loadPluginServiceDefinition(installed.record))!;
    const spec = resolvePluginServiceSpec(installed.record, definition);
    expect(spec.external.env[PLUGIN_CARD_ACTION_ENDPOINT_ENV]).toBe('/internal/micro-feedback');
    expect(spec.external.env[PLUGIN_CARD_ACTION_TOKEN_ENV]).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(spec.external.env[PLUGIN_CARD_ACTION_TOKEN_ENV]).not.toBe('forged');
    expect(() => resolvePluginServiceSpec(installed.record, { ...definition, port: undefined }))
      .toThrow(/plugin_card_actions_fixed_port_required:mf-only/);
  });

  it('rejects malformed microFeedback flags, missing service, and manual reserved selectors at scan and snapshot parse time', () => {
    const makeRuntime = (name: string, cardActionsJson: unknown, includeService = true) => {
      const runtime = join(home, name);
      mkdirSync(join(runtime, 'card-actions'), { recursive: true });
      if (includeService) {
        mkdirSync(join(runtime, 'service'), { recursive: true });
        writeFileSync(join(runtime, 'service', 'index.js'), 'export default { port: 43210, pm2: { script: "./s.js" } };\n');
      }
      writeFileSync(join(runtime, 'card-actions', 'index.json'), JSON.stringify(cardActionsJson));
      return runtime;
    };

    const manifest = (id: string, withService = true) => ({
      schemaVersion: 1 as const,
      id,
      ...(withService ? { service: { mode: 'auto' as const } } : {}),
    });

    // microFeedback: false with no selectors fails closed.
    expect(() => scanPluginContributions(
      makeRuntime('mf-false-empty', { schemaVersion: 1, microFeedback: false, endpoint: '/actions' }),
      manifest('mf-false-empty'),
    )).toThrow(/plugin_card_actions_selectors_required/);

    // microFeedback: false with valid actions omits microFeedback from contribution.
    const scannedFalse = scanPluginContributions(
      makeRuntime('mf-false-with-action', {
        schemaVersion: 1,
        actions: ['example.ok'],
        microFeedback: false,
        endpoint: '/actions',
      }),
      manifest('mf-false-with-action'),
    );
    expect(scannedFalse?.cardActions).toEqual({
      schemaVersion: 1,
      actions: ['example.ok'],
      endpoint: '/actions',
    });

    // Non-boolean microFeedback rejected.
    for (const badFlag of ['true', 1, null, {}, []]) {
      expect(() => scanPluginContributions(
        makeRuntime(`mf-bad-${String(badFlag)}`, {
          schemaVersion: 1,
          microFeedback: badFlag,
          endpoint: '/actions',
        }),
        manifest('mf-bad'),
      ), String(badFlag)).toThrow(/invalid_plugin_card_actions_micro_feedback/);
    }

    // microFeedback-only still requires service.
    expect(() => scanPluginContributions(
      makeRuntime('mf-no-service', { schemaVersion: 1, microFeedback: true, endpoint: '/actions' }, false),
      manifest('mf-no-service', false),
    )).toThrow(/plugin_card_actions_service_required/);

    // Manual actions / prefixes intersecting botmux.micro_feedback. rejected.
    for (const decl of [
      { schemaVersion: 1, actions: ['botmux.micro_feedback.accepted'], endpoint: '/actions' },
      { schemaVersion: 1, actionPrefixes: ['botmux.'], endpoint: '/actions' },
      { schemaVersion: 1, actionPrefixes: ['botmux.micro_feedback.'], endpoint: '/actions' },
    ]) {
      expect(() => scanPluginContributions(
        makeRuntime(`mf-overlap-${Math.random()}`, decl),
        manifest('mf-overlap'),
      )).toThrow(/selector_reserved/);
      expect(parsePluginCardActionCapabilitiesSnapshot(JSON.stringify({
        schemaVersion: 1,
        plugins: [{ id: 'forged', cardActions: decl }],
      }))).toBeUndefined();
    }

    // Tampered snapshot with non-true microFeedback rejected.
    expect(parsePluginCardActionCapabilitiesSnapshot(JSON.stringify({
      schemaVersion: 1,
      plugins: [{ id: 'forged', cardActions: { schemaVersion: 1, microFeedback: 'true', endpoint: '/actions' } }],
    }))).toBeUndefined();
  });
});

describe('micro-feedback card callback policy (send-time, command replies, replacement cards)', () => {
  it('admits Card 1.0/2.0 micro-feedback buttons and correction forms only for microFeedback: true plugins', async () => {
    const mfA = makeRecord('plugin-a', { microFeedback: true });
    const mfB = makeRecord('plugin-b', { microFeedback: true, actions: ['b.custom'] });
    const plain = makeRecord('plugin-plain', { actions: ['plain.submit'] });
    const enabled = [mfA, mfB, plain];

    const policyA = createPluginCardCallbackPolicy(enabled, 'plugin-a');
    const policyB = createPluginCardCallbackPolicy(enabled, 'plugin-b');
    const policyPlain = createPluginCardCallbackPolicy(enabled, 'plugin-plain');

    const v1ButtonsCard = {
      elements: [
        { tag: 'button', value: { action: 'botmux.micro_feedback.accepted', target_id: 't1' } },
        { tag: 'button', value: { action: 'botmux.micro_feedback.snoozed', target_id: 't1', snooze_minutes: '60' } },
        { tag: 'button', value: { action: 'botmux.micro_feedback.dismissed_noisy', target_id: 't1' } },
      ],
    };
    const v2CorrectionFormCard = {
      schema: '2.0',
      body: {
        elements: [{
          tag: 'form',
          name: 'mf_form',
          elements: [
            { tag: 'input', name: 'correction_text', input_type: 'multiline_text' },
            {
              tag: 'button',
              name: 'submit_correction',
              form_action_type: 'submit',
              behaviors: [{
                type: 'callback',
                value: { action: 'botmux.micro_feedback.corrected', target_id: 't1' },
              }],
            },
          ],
        }],
      },
    };

    // Both microFeedback-enabled plugins pass with zero conflict.
    for (const policy of [policyA, policyB]) {
      expect(findDisallowedCardCallback(v1ButtonsCard, 'card', policy)).toBeNull();
      expect(findDisallowedCardCallback(v2CorrectionFormCard, 'card', policy)).toBeNull();
      expect(normalizeInteractiveCardInput(JSON.stringify(v2CorrectionFormCard), { callbackPolicy: policy }).ok).toBe(true);
    }

    // Plugin without microFeedback: true is rejected even though A and B have it enabled.
    expect(findDisallowedCardCallback(v1ButtonsCard, 'card', policyPlain)).not.toBeNull();
    expect(findDisallowedCardCallback(v2CorrectionFormCard, 'card', policyPlain)).not.toBeNull();

    // Unknown action under reserved prefix is rejected even for microFeedback: true and even under permissive custom policy.
    const evilButton = {
      tag: 'button',
      behaviors: [{ type: 'callback', value: { action: 'botmux.micro_feedback.evil', target_id: 't1' } }],
    };
    expect(findDisallowedCardCallback(evilButton, 'card', policyA)).not.toBeNull();
    expect(findDisallowedCardCallback(evilButton, 'card', { allowsAction: () => true })).not.toBeNull();
    expect(findDisallowedCardCallback(
      evilButton,
      'card',
      withPluginMicroFeedbackPolicy({ allowsAction: () => true }, true),
    )).not.toBeNull();

    // Botmux reserved key / root_id remain forbidden inside micro-feedback callbacks.
    for (const field of ['key', 'root_id'] as const) {
      const smuggled = {
        tag: 'button',
        behaviors: [{
          type: 'callback',
          value: { action: 'botmux.micro_feedback.accepted', target_id: 't1', [field]: 'core' },
        }],
      };
      expect(findDisallowedCardCallback(smuggled, 'card', policyA)).toContain(`.value.${field}`);
    }

    // Plugin slash-command reply cards share the same microFeedback policy.
    const cmdEnabled = makeRecord('cmd-mf', {
      microFeedback: true,
      commands: [{ name: '/review' }],
    });
    const cmdGateway = createPluginCommandGateway({
      resolvePluginIds: () => [cmdEnabled.id],
      readRegistry: () => registryOf(cmdEnabled),
      readServiceState: id => onlineState(id, 43250),
      readToken: () => 'cmd-token',
      request: vi.fn(async () => new Response(JSON.stringify({
        schemaVersion: 1,
        reply: { kind: 'card', card: v2CorrectionFormCard },
      }), { status: 200, headers: { 'content-type': 'application/json' } })),
    });
    const outcome = await cmdGateway.execute('cmd-mf', {
      eventId: 'om_cmd_1',
      larkAppId: 'cli_a',
      command: '/review',
      args: '',
      chat: { chatId: 'oc_1', chatType: 'group', anchor: 'om_anchor' },
      sender: { openId: 'ou_1' },
      privileges: { canOperate: true, canTalk: true },
      locale: 'zh',
    });
    expect(outcome).toEqual({ ok: true, reply: { kind: 'card', card: v2CorrectionFormCard } });
  });

  it('admits standalone Card 2.0 input/select_static with behaviors callbacks while blocking unauthorized top-level value and key/root_id', () => {
    const mfOnly = makeRecord('mf-controls', { microFeedback: true });
    const plain = makeRecord('plain-controls', { actions: ['plain.submit'] });
    const enabled = [mfOnly, plain];
    const mfPolicy = createPluginCardCallbackPolicy(enabled, 'mf-controls');
    const plainPolicy = createPluginCardCallbackPolicy(enabled, 'plain-controls');

    const standaloneInput = {
      schema: '2.0',
      body: {
        elements: [{
          tag: 'input',
          name: 'quick_correction',
          behaviors: [{
            type: 'callback',
            value: { action: 'botmux.micro_feedback.corrected', target_id: 'loop:ctrl-1' },
          }],
        }],
      },
    };
    const standaloneSelect = {
      schema: '2.0',
      body: {
        elements: [{
          tag: 'select_static',
          name: 'snooze_picker',
          options: [
            { text: { tag: 'plain_text', content: '1h' }, value: '60' },
            { text: { tag: 'plain_text', content: '1d' }, value: '1440' },
          ],
          behaviors: [{
            type: 'callback',
            value: { action: 'botmux.micro_feedback.snoozed', target_id: 'loop:ctrl-1' },
          }],
        }],
      },
    };

    // Allowed for microFeedback: true plugin.
    expect(findDisallowedCardCallback(standaloneInput, 'card', mfPolicy)).toBeNull();
    expect(findDisallowedCardCallback(standaloneSelect, 'card', mfPolicy)).toBeNull();

    // Rejected for plugin without microFeedback: true.
    expect(findDisallowedCardCallback(standaloneInput, 'card', plainPolicy)).not.toBeNull();
    expect(findDisallowedCardCallback(standaloneSelect, 'card', plainPolicy)).not.toBeNull();

    // Mixing an allowed behaviors callback with an unauthorized top-level value or key/root_id is rejected.
    const smuggledTopValue = {
      tag: 'input',
      name: 'quick_correction',
      value: { action: 'plain.submit' },
      behaviors: [{
        type: 'callback',
        value: { action: 'botmux.micro_feedback.corrected', target_id: 'loop:ctrl-1' },
      }],
    };
    const smuggledEmptyTopValue = {
      tag: 'select_static',
      name: 'snooze_picker',
      value: {},
      behaviors: [{
        type: 'callback',
        value: { action: 'botmux.micro_feedback.snoozed', target_id: 'loop:ctrl-1' },
      }],
    };
    const smuggledKeyInBehavior = {
      tag: 'select_static',
      name: 'snooze_picker',
      behaviors: [{
        type: 'callback',
        value: { action: 'botmux.micro_feedback.snoozed', target_id: 'loop:ctrl-1', key: 'core' },
      }],
    };
    const smuggledRootIdTop = {
      tag: 'input',
      name: 'quick_correction',
      value: { action: 'botmux.micro_feedback.corrected', root_id: 'om_core' },
      behaviors: [{
        type: 'callback',
        value: { action: 'botmux.micro_feedback.corrected', target_id: 'loop:ctrl-1' },
      }],
    };
    expect(findDisallowedCardCallback(smuggledTopValue, 'card', mfPolicy)).toBe('card.value');
    expect(findDisallowedCardCallback(smuggledEmptyTopValue, 'card', mfPolicy)).toBe('card.value');
    expect(findDisallowedCardCallback(smuggledKeyInBehavior, 'card', mfPolicy)).toBe('card.behaviors[0].value.key');
    expect(findDisallowedCardCallback(smuggledRootIdTop, 'card', mfPolicy)).toBe('card.value.root_id');
  });
});

describe('provenance-bound micro-feedback gateway routing', () => {
  it('routes coexisting microFeedback plugins on the same Bot strictly by provenance with zero conflict', async () => {
    const pluginA = makeRecord('plugin-a', { microFeedback: true, endpoint: '/mf-a' });
    const pluginB = makeRecord('plugin-b', { microFeedback: true, endpoint: '/mf-b' });
    const provenance = new MemoryCardActionProvenanceStore();
    provenance.record({ messageId: 'om_from_a', larkAppId: 'cli_bot', pluginId: 'plugin-a', source: 'cli-send' });
    provenance.record({ messageId: 'om_from_b', larkAppId: 'cli_bot', pluginId: 'plugin-b', source: 'plugin-command' });

    const request = vi.fn(async () => successResponse());
    const fallback = vi.fn(async () => ({ toast: { type: 'info', content: 'builtin' } }));
    const gateway = createPluginCardActionGateway({
      resolvePluginIds: () => ['plugin-a', 'plugin-b'],
      readRegistry: () => registryOf(pluginA, pluginB),
      readServiceState: id => onlineState(id, id === 'plugin-a' ? 43210 : 43211),
      readToken: id => `token-${id}`,
      resolvePrivileges: async () => ({ canOperate: true, canTalk: true }),
      readProvenance: id => provenance.get(id),
      recordProvenance: input => provenance.record(input),
      request,
      fallback,
      log: testLog(),
    });

    const ackA = await gateway.dispatch(
      makeMicroFeedbackEvent('accepted', { eventId: 'evt_a', messageId: 'om_from_a', value: { target_id: 'loop:a1' } }),
      'cli_bot',
    );
    const ackB = await gateway.dispatch(
      makeMicroFeedbackEvent('snoozed', {
        eventId: 'evt_b',
        messageId: 'om_from_b',
        value: { target_id: 'loop:b1', snooze_minutes: 90, open_id: 'ou_spoofed' },
      }),
      'cli_bot',
    );

    expect(ackA).toMatchObject({ toast: { type: 'success' } });
    expect(ackB).toMatchObject({ toast: { type: 'success' } });
    expect(fallback).not.toHaveBeenCalled();
    expect(request).toHaveBeenCalledTimes(2);

    expect(request.mock.calls[0]![0]).toBe('http://127.0.0.1:43210/mf-a');
    expect((request.mock.calls[0]![1].headers as Record<string, string>).authorization).toBe('Bearer token-plugin-a');
    expect(JSON.parse(String(request.mock.calls[0]![1].body))).toMatchObject({
      schemaVersion: 1,
      actionName: 'botmux.micro_feedback.accepted',
      privileges: { canOperate: true, canTalk: true },
      microFeedback: {
        schemaVersion: 1,
        verdict: 'accepted',
        targetId: 'loop:a1',
      },
    });

    expect(request.mock.calls[1]![0]).toBe('http://127.0.0.1:43211/mf-b');
    expect((request.mock.calls[1]![1].headers as Record<string, string>).authorization).toBe('Bearer token-plugin-b');
    const bodyB = JSON.parse(String(request.mock.calls[1]![1].body));
    expect(bodyB).toMatchObject({
      schemaVersion: 1,
      actionName: 'botmux.micro_feedback.snoozed',
      operator: { open_id: 'ou_verified_1', union_id: 'on_verified_1' },
      microFeedback: {
        schemaVersion: 1,
        verdict: 'snoozed',
        targetId: 'loop:b1',
        snoozeMinutes: 90,
      },
    });
    expect(bodyB.microFeedback.idempotencyKey).toBe(derivePluginMicroFeedbackIdempotencyKey({
      larkAppId: 'cli_bot',
      openMessageId: 'om_from_b',
      operatorId: 'open:ou_verified_1',
      eventId: 'evt_b',
    }));
  });

  it('fails closed without fallback across the entire provenance and validation failure matrix', async () => {
    const mfPlugin = makeRecord('mf-enabled', { microFeedback: true });
    const plainPlugin = makeRecord('no-mf', { actions: ['plain.action'] });
    const disabledPlugin = makeRecord('mf-disabled', { microFeedback: true });
    const tamperedPlugin = makeRecord('tampered', { actions: ['botmux.micro_feedback.accepted'], prefixes: ['botmux.'] });

    // Tampered registry entries can never match micro-feedback via global selector routing.
    expect(resolvePluginCardActionRoute([tamperedPlugin], 'botmux.micro_feedback.accepted')).toEqual({ kind: 'unmatched' });

    const provenance = new MemoryCardActionProvenanceStore();
    provenance.record({ messageId: 'om_valid', larkAppId: 'cli_a', pluginId: 'mf-enabled', source: 'cli-send' });
    provenance.record({
      messageId: 'om_expired',
      larkAppId: 'cli_a',
      pluginId: 'mf-enabled',
      source: 'cli-send',
      createdAt: Date.now() - CARD_ACTION_PROVENANCE_TTL_MS - 1_000,
    });
    provenance.record({ messageId: 'om_other_app', larkAppId: 'cli_other', pluginId: 'mf-enabled', source: 'cli-send' });
    provenance.record({ messageId: 'om_disabled', larkAppId: 'cli_a', pluginId: 'mf-disabled', source: 'cli-send' });
    provenance.record({ messageId: 'om_no_mf', larkAppId: 'cli_a', pluginId: 'no-mf', source: 'cli-send' });
    provenance.record({ messageId: 'om_tampered', larkAppId: 'cli_a', pluginId: 'tampered', source: 'cli-send' });

    const request = vi.fn(async () => successResponse());
    const fallback = vi.fn(async () => ({ toast: { type: 'info', content: 'builtin' } }));
    const log = testLog();
    const gateway = createPluginCardActionGateway({
      resolvePluginIds: () => ['mf-enabled', 'no-mf', 'tampered'],
      readRegistry: () => registryOf(mfPlugin, plainPlugin, disabledPlugin, tamperedPlugin),
      readServiceState: id => onlineState(id),
      readToken: () => 'secret-token-never-log',
      readProvenance: id => {
        if (id === 'om_throw') throw new Error('sqlite busy secret-detail');
        return provenance.get(id);
      },
      request,
      fallback,
      log,
    });

    const failClosedCases: Array<[string, CardActionData]> = [
      ['missing provenance', makeMicroFeedbackEvent('accepted', { messageId: 'om_missing' })],
      ['expired provenance', makeMicroFeedbackEvent('accepted', { messageId: 'om_expired' })],
      ['cross-app provenance', makeMicroFeedbackEvent('accepted', { messageId: 'om_other_app' })],
      ['disabled plugin', makeMicroFeedbackEvent('accepted', { messageId: 'om_disabled' })],
      ['plugin without microFeedback: true', makeMicroFeedbackEvent('accepted', { messageId: 'om_no_mf' })],
      ['tampered manual selector without microFeedback: true', makeMicroFeedbackEvent('accepted', { messageId: 'om_tampered' })],
      ['unknown verdict under reserved prefix', makeMicroFeedbackEvent('evil', { messageId: 'om_valid' })],
      ['missing eventId', makeMicroFeedbackEvent('accepted', { messageId: 'om_valid', eventId: null })],
      ['missing verified operator', makeMicroFeedbackEvent('accepted', { messageId: 'om_valid', operator: {} })],
      ['invalid targetId', makeMicroFeedbackEvent('accepted', { messageId: 'om_valid', value: { target_id: 'bad id' } })],
      ['invalid snoozeMinutes on snoozed', makeMicroFeedbackEvent('snoozed', { messageId: 'om_valid', value: { snooze_minutes: 2 } })],
      ['provenance read throws', makeMicroFeedbackEvent('accepted', { messageId: 'om_throw' })],
      ['legacy action.name carrying micro-feedback prefix', {
        event_id: 'evt_legacy',
        operator: { open_id: 'ou_secret_operator' },
        context: { open_message_id: 'om_valid' },
        action: { name: 'botmux.micro_feedback.accepted', form_value: { correction_text: 'secret-form-text' } },
      }],
    ];

    for (const [label, event] of failClosedCases) {
      await expect(gateway.dispatch(event, 'cli_a'), label).resolves.toBeUndefined();
    }
    expect(request).not.toHaveBeenCalled();
    expect(fallback).not.toHaveBeenCalled();

    // Structured logs must never leak tokens, operators, or form values.
    const allLogs = [...log.info.mock.calls, ...log.warn.mock.calls, ...log.error.mock.calls].flat().join('\n');
    expect(allLogs).not.toContain('secret-token-never-log');
    expect(allLogs).not.toContain('ou_secret_operator');
    expect(allLogs).not.toContain('secret-form-text');
  });

  it('keeps key/root_id and built-in feedback_* actions routed to fallback', async () => {
    const mfPlugin = makeRecord('mf-enabled', { microFeedback: true });
    const provenance = new MemoryCardActionProvenanceStore();
    provenance.record({ messageId: 'om_card', larkAppId: 'cli_a', pluginId: 'mf-enabled', source: 'cli-send' });
    const request = vi.fn(async () => successResponse());
    const fallbackResult = { toast: { type: 'info', content: 'builtin' } };
    const fallback = vi.fn(async () => fallbackResult);
    const gateway = createPluginCardActionGateway({
      resolvePluginIds: () => ['mf-enabled'],
      readRegistry: () => registryOf(mfPlugin),
      readServiceState: id => onlineState(id),
      readToken: () => 'secret',
      readProvenance: id => provenance.get(id),
      request,
      fallback,
    });

    await expect(gateway.dispatch(
      makeMicroFeedbackEvent('accepted', { messageId: 'om_card', value: { key: 'core_key' } }),
      'cli_a',
    )).resolves.toBe(fallbackResult);
    await expect(gateway.dispatch(
      makeMicroFeedbackEvent('accepted', { messageId: 'om_card', value: { root_id: 'om_root' } }),
      'cli_a',
    )).resolves.toBe(fallbackResult);
    await expect(gateway.dispatch(
      { event_id: 'evt_fb', operator: { open_id: 'ou_1' }, action: { value: { action: 'feedback_helpful' } } },
      'cli_a',
    )).resolves.toBe(fallbackResult);

    expect(request).not.toHaveBeenCalled();
    expect(fallback).toHaveBeenCalledTimes(3);
  });

  it('stages same-owner provenance refresh on replacement card ack via rebind token and validates response callbacks', async () => {
    const mfA = makeRecord('plugin-a', { microFeedback: true });
    const otherB = makeRecord('plugin-b', { actions: ['b.only'] });
    const provenance = new MemoryCardActionProvenanceStore();
    provenance.record({
      messageId: 'om_mf_replace',
      larkAppId: 'cli_a',
      pluginId: 'plugin-a',
      source: 'cli-send',
      createdAt: Date.now() - 5_000,
    });
    const recordProvenance = vi.fn(input => provenance.record(input));
    const stageResponseRebind = vi.fn(() => 'staged-same-owner-token');

    const validReplacement = {
      schema: '2.0',
      body: {
        elements: [
          {
            tag: 'button',
            behaviors: [{
              type: 'callback',
              value: { action: 'botmux.micro_feedback.corrected', target_id: 'loop:1' },
            }],
          },
        ],
      },
    };
    const invalidReplacement = {
      schema: '2.0',
      body: {
        elements: [
          {
            tag: 'button',
            behaviors: [{ type: 'callback', value: { action: 'b.only' } }],
          },
        ],
      },
    };
    const request = vi.fn()
      .mockResolvedValueOnce(successResponse({ card: validReplacement }))
      .mockResolvedValueOnce(successResponse({ card: invalidReplacement }));

    const gateway = createPluginCardActionGateway({
      resolvePluginIds: () => ['plugin-a', 'plugin-b'],
      readRegistry: () => registryOf(mfA, otherB),
      readServiceState: id => onlineState(id),
      readToken: () => 'secret',
      readProvenance: id => provenance.get(id),
      recordProvenance,
      stageResponseRebind,
      request,
      log: testLog(),
    });

    const okAck = await gateway.dispatch(
      makeMicroFeedbackEvent('dismissed_noisy', { eventId: 'evt_r1', messageId: 'om_mf_replace' }),
      'cli_a',
    ) as { card?: { provenanceRebindToken?: string } };
    expect(okAck).toMatchObject({ card: { type: 'raw', data: validReplacement } });
    // Same-owner refresh goes through the two-phase staging token, exactly like
    // explicit-action replacements, so a late micro card cannot leave visible
    // ownership detached from routing after a concurrent takeover.
    expect(stageResponseRebind).toHaveBeenCalledOnce();
    expect(stageResponseRebind).toHaveBeenCalledWith({
      messageId: 'om_mf_replace',
      larkAppId: 'cli_a',
      pluginId: 'plugin-a',
    });
    expect(okAck?.card?.provenanceRebindToken).toBe('staged-same-owner-token');
    // The gateway only stages; the durable write happens on commit after the
    // real Lark update. The committed row stays owned by plugin-a meanwhile.
    expect(recordProvenance).not.toHaveBeenCalled();
    expect(provenance.get('om_mf_replace')).toMatchObject({
      pluginId: 'plugin-a',
      source: 'cli-send',
    });

    // Invalid replacement card (smuggling plugin-b action) is isolated and does not stage or rewrite provenance.
    recordProvenance.mockClear();
    stageResponseRebind.mockClear();
    await expect(gateway.dispatch(
      makeMicroFeedbackEvent('accepted', { eventId: 'evt_r2', messageId: 'om_mf_replace' }),
      'cli_a',
    )).resolves.toBeUndefined();
    expect(recordProvenance).not.toHaveBeenCalled();
    expect(stageResponseRebind).not.toHaveBeenCalled();
  });

  it('does not forward stray legacy action.name events to microFeedback-only plugins while preserving selector-bearing plugins', async () => {
    const mfOnly = makeRecord('mf-only', { microFeedback: true });
    const withSelectors = makeRecord('mf-and-legacy', { microFeedback: true, actions: ['legacy.pick'] });
    const provenance = new MemoryCardActionProvenanceStore();
    provenance.record({ messageId: 'om_mf_only', larkAppId: 'cli_a', pluginId: 'mf-only', source: 'cli-send' });
    provenance.record({ messageId: 'om_with_sel', larkAppId: 'cli_a', pluginId: 'mf-and-legacy', source: 'cli-send' });

    const request = vi.fn(async () => successResponse());
    const fallbackResult = { toast: { type: 'info', content: 'builtin' } };
    const fallback = vi.fn(async () => fallbackResult);
    const gateway = createPluginCardActionGateway({
      resolvePluginIds: () => ['mf-only', 'mf-and-legacy'],
      readRegistry: () => registryOf(mfOnly, withSelectors),
      readServiceState: id => onlineState(id, id === 'mf-only' ? 43210 : 43211),
      readToken: () => 'secret',
      readProvenance: id => provenance.get(id),
      request,
      fallback,
      log: testLog(),
    });

    // Stray name-only form control events on a microFeedback-only card must never dial the plugin.
    for (const [tag, name] of [
      ['button', 'reset_mf_form'],
      ['select_static', 'snooze_minutes'],
      ['input', 'correction_text'],
    ] as const) {
      await expect(gateway.dispatch(
        { action: { tag, name }, context: { open_message_id: 'om_mf_only' } },
        'cli_a',
      )).resolves.toBe(fallbackResult);
    }
    expect(request).not.toHaveBeenCalled();
    expect(fallback).toHaveBeenCalledTimes(3);

    // Plugins declaring explicit selectors keep legacy action.name routing.
    await expect(gateway.dispatch(
      { action: { tag: 'select_static', name: 'legacy.pick' }, context: { open_message_id: 'om_with_sel' } },
      'cli_a',
    )).resolves.toMatchObject({ toast: { type: 'success' } });
    expect(request).toHaveBeenCalledOnce();
    expect(request.mock.calls[0]![0]).toBe('http://127.0.0.1:43211/botmux/card-actions/v1');
    expect(JSON.parse(String(request.mock.calls[0]![1].body)).actionName).toBe('legacy.pick');
  });

  it('respects two-phase staged cross-plugin rebind (pre-commit, rollback, commit) for micro-feedback ownership', async () => {
    const pluginA = makeRecord('plugin-a', { microFeedback: true, endpoint: '/mf-a' });
    const pluginB = makeRecord('plugin-b', { microFeedback: true, actions: ['b.takeover'], endpoint: '/mf-b' });
    const provenance = new MemoryCardActionProvenanceStore();
    provenance.record({ messageId: 'om_two_phase', larkAppId: 'cli_a', pluginId: 'plugin-a', source: 'cli-send' });

    setCardActionProvenanceStoreForTest(provenance);
    clearStagedCardRebindsForTest();
    try {
      const replacementFromB = {
        schema: '2.0',
        body: {
          elements: [{
            tag: 'button',
            behaviors: [{
              type: 'callback',
              value: { action: 'botmux.micro_feedback.accepted', target_id: 'loop:b-new' },
            }],
          }],
        },
      };
      const request = vi.fn(async (url: string) => {
        if (url.endsWith('/mf-b')) return successResponse({ card: replacementFromB });
        return successResponse({ toast: { type: 'success', content: 'handled' } });
      });
      const gateway = createPluginCardActionGateway({
        resolvePluginIds: () => ['plugin-a', 'plugin-b'],
        readRegistry: () => registryOf(pluginA, pluginB),
        readServiceState: id => onlineState(id, id === 'plugin-a' ? 43210 : 43211),
        readToken: id => `tok-${id}`,
        readProvenance: id => provenance.get(id),
        recordProvenance: input => provenance.record(input),
        stageResponseRebind: input => stageCardResponseRebind(input),
        request,
        log: testLog(),
      });

      // Step 1: B handles explicit takeover and stages rebind (Lark card update not yet committed).
      const stagedAck = await gateway.dispatch(
        { event_id: 'evt_takeover_1', operator: { open_id: 'ou_1' }, context: { open_message_id: 'om_two_phase' }, action: { value: { action: 'b.takeover' } } },
        'cli_a',
      ) as { card?: { provenanceRebindToken?: string } };
      const token1 = stagedAck.card?.provenanceRebindToken;
      expect(typeof token1).toBe('string');

      // Pre-commit: micro-feedback still routes to original owner A.
      request.mockClear();
      await gateway.dispatch(
        makeMicroFeedbackEvent('accepted', { eventId: 'evt_pre_commit', messageId: 'om_two_phase' }),
        'cli_a',
      );
      expect(request).toHaveBeenCalledOnce();
      expect(request.mock.calls[0]![0]).toBe('http://127.0.0.1:43210/mf-a');

      // Step 2: Rollback (Lark update failed) keeps original owner A.
      rollbackStagedCardRebind(token1);
      request.mockClear();
      await gateway.dispatch(
        makeMicroFeedbackEvent('accepted', { eventId: 'evt_after_rollback', messageId: 'om_two_phase' }),
        'cli_a',
      );
      expect(request).toHaveBeenCalledOnce();
      expect(request.mock.calls[0]![0]).toBe('http://127.0.0.1:43210/mf-a');

      // Step 3: Second takeover + commit moves ownership to B.
      const stagedAck2 = await gateway.dispatch(
        { event_id: 'evt_takeover_2', operator: { open_id: 'ou_1' }, context: { open_message_id: 'om_two_phase' }, action: { value: { action: 'b.takeover' } } },
        'cli_a',
      ) as { card?: { provenanceRebindToken?: string } };
      commitStagedCardRebind(stagedAck2.card?.provenanceRebindToken);
      request.mockClear();
      await gateway.dispatch(
        makeMicroFeedbackEvent('accepted', { eventId: 'evt_after_commit', messageId: 'om_two_phase', value: { target_id: 'loop:b-new' } }),
        'cli_a',
      );
      expect(request).toHaveBeenCalledOnce();
      expect(request.mock.calls[0]![0]).toBe('http://127.0.0.1:43211/mf-b');
    } finally {
      clearStagedCardRebindsForTest();
      setCardActionProvenanceStoreForTest(undefined);
    }
  });

  it('keeps a slow micro-feedback replacement bound to its responder via staged rebind after a concurrent takeover commit', async () => {
    // P2-1 overlap: A's micro-feedback request is slow; B's validated takeover
    // commits ownership to B first. When A's late replacement card becomes the
    // newest visible update, the dispatcher must be able to commit A as owner
    // only after A's Lark update succeeds; before that commit routing stays B.
    const pluginA = makeRecord('plugin-a', { microFeedback: true, endpoint: '/mf-a' });
    const pluginB = makeRecord('plugin-b', { microFeedback: true, actions: ['b.takeover'], endpoint: '/mf-b' });
    const provenance = new MemoryCardActionProvenanceStore();
    provenance.record({ messageId: 'om_race', larkAppId: 'cli_a', pluginId: 'plugin-a', source: 'cli-send' });
    setCardActionProvenanceStoreForTest(provenance);
    clearStagedCardRebindsForTest();

    let resolveA: (r: Response) => void = () => {};
    const aPending = new Promise<Response>(resolve => { resolveA = resolve; });
    const request = vi.fn((url: string) => {
      if (url.endsWith('/mf-a')) return aPending;
      return Promise.resolve(successResponse({ card: { schema: '2.0', body: { elements: [{ tag: 'markdown', content: 'B card' }] } } }));
    });
    const gateway = createPluginCardActionGateway({
      resolvePluginIds: () => ['plugin-a', 'plugin-b'],
      readRegistry: () => registryOf(pluginA, pluginB),
      readServiceState: id => onlineState(id, id === 'plugin-a' ? 43101 : 43102),
      readToken: id => `token-${id}`,
      readProvenance: id => provenance.get(id),
      recordProvenance: input => provenance.record(input),
      stageResponseRebind: input => stageCardResponseRebind(input),
      request,
      log: testLog(),
    });

    try {
      // A's feedback call is in flight.
      const aDispatch = gateway.dispatch(
        makeMicroFeedbackEvent('accepted', { eventId: 'evt_a_slow', messageId: 'om_race' }),
        'cli_a',
      );

      // B takes over and its card update commits ownership to B.
      const bAck = await gateway.dispatch(
        { event_id: 'evt_b', operator: { open_id: 'ou_1' }, context: { open_message_id: 'om_race' }, action: { value: { action: 'b.takeover' } } },
        'cli_a',
      ) as { card?: { provenanceRebindToken?: string } };
      commitStagedCardRebind(bAck.card?.provenanceRebindToken);
      expect(provenance.get('om_race')?.pluginId).toBe('plugin-b');

      // A's stale-but-later replacement card returns. It must carry its own
      // rebind token rather than blindly writing rebind=false.
      resolveA(successResponse({ card: { schema: '2.0', body: { elements: [{ tag: 'markdown', content: 'A late card' }] } } }));
      const aAck = await aDispatch as { card?: { provenanceRebindToken?: string } };
      const aToken = aAck.card?.provenanceRebindToken;
      expect(typeof aToken).toBe('string');
      // Staged but not committed: routing still follows the committed owner B.
      expect(provenance.get('om_race')?.pluginId).toBe('plugin-b');

      // Simulate the dispatcher confirming A's late Lark update succeeded.
      commitStagedCardRebind(aToken);
      expect(provenance.get('om_race')?.pluginId).toBe('plugin-a');

      // The next click on the visible A card must route to A, not B.
      const seen: string[] = [];
      const routingGateway = createPluginCardActionGateway({
        resolvePluginIds: () => ['plugin-a', 'plugin-b'],
        readRegistry: () => registryOf(pluginA, pluginB),
        readServiceState: id => onlineState(id, id === 'plugin-a' ? 43101 : 43102),
        readToken: id => `token-${id}`,
        readProvenance: id => provenance.get(id),
        recordProvenance: input => provenance.record(input),
        stageResponseRebind: input => stageCardResponseRebind(input),
        request: ((url: string) => {
          seen.push(url);
          return Promise.resolve(successResponse());
        }) as typeof request,
        log: testLog(),
      });
      await routingGateway.dispatch(
        makeMicroFeedbackEvent('accepted', { eventId: 'evt_next', messageId: 'om_race' }),
        'cli_a',
      );
      expect(seen[0]).toBe('http://127.0.0.1:43101/mf-a');
    } finally {
      clearStagedCardRebindsForTest();
      setCardActionProvenanceStoreForTest(undefined);
    }
  });

  it('POSTs normalized matrix values and raw control channels through the real gateway', async () => {
    const plugin = makeRecord('matrix-plugin', { microFeedback: true });
    const provenance = new MemoryCardActionProvenanceStore();
    provenance.record({ messageId: 'om_matrix', larkAppId: 'cli_a', pluginId: 'matrix-plugin', source: 'cli-send' });
    const request = vi.fn(async () => successResponse());
    const gateway = createPluginCardActionGateway({
      resolvePluginIds: () => ['matrix-plugin'],
      readRegistry: () => registryOf(plugin),
      readServiceState: id => onlineState(id, 43120),
      readToken: () => 'tok',
      readProvenance: id => provenance.get(id),
      recordProvenance: input => provenance.record(input),
      request,
      log: testLog(),
    });

    // Shape A from review R2: standalone input carrying snooze minutes.
    await gateway.dispatch(
      makeMicroFeedbackEvent('snoozed', { eventId: 'evt_matrix_input', messageId: 'om_matrix', inputValue: '60' }),
      'cli_a',
    );
    const bodyA = JSON.parse(String(request.mock.calls[0]![1].body));
    expect(bodyA.microFeedback.snoozeMinutes).toBe(60);
    expect(bodyA.action.inputValue).toBe('60');

    // Shape B: multi_select carrying corrected text.
    request.mockClear();
    await gateway.dispatch(
      makeMicroFeedbackEvent('corrected', { eventId: 'evt_matrix_multi', messageId: 'om_matrix', options: ['Reassign to payments'] }),
      'cli_a',
    );
    const bodyB = JSON.parse(String(request.mock.calls[0]![1].body));
    expect(bodyB.microFeedback.correctionText).toBe('Reassign to payments');
    expect(bodyB.action.options).toEqual(['Reassign to payments']);
  });

  it('still POSTs an ordinary plugin action whose event carries a large unforwarded options channel', async () => {
    const plugin = makeRecord('ordinary-plugin', { actions: ['plugin.do'] });
    const provenance = new MemoryCardActionProvenanceStore();
    provenance.record({ messageId: 'om_budget', larkAppId: 'cli_a', pluginId: 'ordinary-plugin', source: 'cli-send' });
    const request = vi.fn(async () => successResponse());
    const gateway = createPluginCardActionGateway({
      resolvePluginIds: () => ['ordinary-plugin'],
      readRegistry: () => registryOf(plugin),
      readServiceState: id => onlineState(id, 43121),
      readToken: () => 'tok',
      readProvenance: id => provenance.get(id),
      recordProvenance: input => provenance.record(input),
      request,
      log: testLog(),
    });
    // Large action.options that the legacy envelope does not forward must not
    // inflate the request past the byte budget or suppress the POST.
    const hugeOptions = Array.from({ length: 20_000 }, (_, i) => `opt-${i}-${'x'.repeat(8)}`);
    const ack = await gateway.dispatch({
      event_id: 'evt_budget', operator: { open_id: 'ou_1' }, context: { open_message_id: 'om_budget' },
      action: { value: { action: 'plugin.do' }, options: hugeOptions },
    } as unknown as CardActionData, 'cli_a');
    expect(ack).toBeDefined();
    expect(request).toHaveBeenCalledOnce();
    const body = JSON.parse(String(request.mock.calls[0]![1].body));
    expect(Object.hasOwn(body.action, 'options')).toBe(false);
  });

  it('degrades throwing resolvePrivileges to no authority and tolerates recordProvenance errors on replacement card ACK', async () => {
    const mfPlugin = makeRecord('plugin-resilient', { microFeedback: true });
    const provenance = new MemoryCardActionProvenanceStore();
    provenance.record({ messageId: 'om_resilient', larkAppId: 'cli_a', pluginId: 'plugin-resilient', source: 'cli-send' });

    const replacementCard = {
      schema: '2.0',
      body: {
        elements: [{ tag: 'markdown', content: 'Feedback recorded' }],
      },
    };
    const request = vi.fn(async () => successResponse({
      toast: { type: 'success', content: 'saved' },
      card: replacementCard,
    }));
    const log = testLog();
    const gateway = createPluginCardActionGateway({
      resolvePluginIds: () => [mfPlugin.id],
      readRegistry: () => registryOf(mfPlugin),
      readServiceState: id => onlineState(id),
      readToken: () => 'secret-token',
      resolvePrivileges: async () => { throw new Error('privilege store offline'); },
      readProvenance: id => provenance.get(id),
      recordProvenance: () => { throw new Error('sqlite disk full'); },
      request,
      log,
    });

    const ack = await gateway.dispatch(
      makeMicroFeedbackEvent('accepted', { eventId: 'evt_resilient', messageId: 'om_resilient' }),
      'cli_a',
    );
    expect(ack).toEqual({
      toast: { type: 'success', content: 'saved' },
      card: { type: 'raw', data: replacementCard },
    });
    expect(request).toHaveBeenCalledOnce();
    const sent = JSON.parse(String(request.mock.calls[0]![1].body));
    expect(sent.privileges).toEqual({ canOperate: false, canTalk: false });
    expect(log.warn).toHaveBeenCalled();
    expect(log.warn.mock.calls.flat().join('\n')).toContain('provenance record failed');
    expect(log.warn.mock.calls.flat().join('\n')).not.toContain('secret-token');
  });
});
