import { describe, expect, it } from 'vitest';
import { resolveOncallTraceMode } from '../src/services/oncall-trace.js';
import {
  DEFAULT_TRACE_GROUP_NAME_REGEX, applyTraceScopePatch, hasConflictingTraceScope, hasExplicitOncallMetaMarker,
  hasInvalidTraceScope, hasTraceRecordingConfigured, inspectTraceScope, isTraceDisplayMode, isTraceScope,
  matchesTraceGroupNameRegex, needsGroupNameForTraceScope, normalizeTraceGroupSettings, resolveEffectiveTraceScope,
  resolveStoredTraceMode, validateTraceGroupNameRegex,
} from '../src/utils/trace-group-regex.js';

describe('group-name trace filter', () => {
  const traceOnly = { enabled: false, workingDir: '', since: 1, traceDir: '/trace',
    traceGroupNameRegexEnabled: true, traceGroupNameRegex: DEFAULT_TRACE_GROUP_NAME_REGEX };

  it('matches the default keywords and honors custom anchors case-insensitively', () => {
    for (const name of ['服务 OnCall', 'P0', 'P1 群', '告警', '报警', '值班', '故障', '应急', 'INCIDENT']) {
      expect(matchesTraceGroupNameRegex(DEFAULT_TRACE_GROUP_NAME_REGEX, name), name).toBe(true);
    }
    expect(matchesTraceGroupNameRegex('^ops-\\d+$', 'OPS-42')).toBe(true);
    expect(matchesTraceGroupNameRegex('^ops-\\d+$', 'dev-ops-42')).toBe(false);
    expect(matchesTraceGroupNameRegex('.*', undefined)).toBe(false);
    expect(matchesTraceGroupNameRegex('.*', '  ')).toBe(false);
  });

  it('checks length after trimming and rejects unsafe patterns before any matching', () => {
    expect(validateTraceGroupNameRegex('  ' + 'a'.repeat(256) + '  ')).toBe(true);
    for (const pattern of [undefined, 1, '', '   ', 'a'.repeat(257), '[', '(a+)+$', '(a|aa)+', '(a)\\1']) {
      expect(validateTraceGroupNameRegex(pattern)).toBe(false);
      expect(matchesTraceGroupNameRegex(pattern, 'aaaa')).toBe(false);
    }
  });

  it('requires explicit opt-in and a usable directory, preserving legacy Oncall access', () => {
    expect(hasTraceRecordingConfigured(undefined)).toBe(false);
    expect(hasTraceRecordingConfigured(traceOnly)).toBe(true);
    expect(hasTraceRecordingConfigured({ ...traceOnly, traceDir: ' ' })).toBe(false);
    expect(hasTraceRecordingConfigured({ ...traceOnly, traceGroupNameRegexEnabled: undefined })).toBe(false);
    expect(hasTraceRecordingConfigured({ ...traceOnly, traceGroupNameRegex: '(a+)+$' })).toBe(false);
    expect(hasTraceRecordingConfigured({ ...traceOnly, enabled: true, workingDir: '/repo', traceGroupNameRegex: '[' })).toBe(true);
  });

  it('derives traceScope backward-compatibly and validates scope and traceIncludePrivate', () => {
    expect(isTraceScope('oncall_only')).toBe(true);
    expect(isTraceScope('group_regex')).toBe(true);
    expect(isTraceScope('all_chats')).toBe(true);
    expect(isTraceScope('invalid')).toBe(false);
    expect(resolveEffectiveTraceScope(undefined)).toBe('oncall_only');
    expect(resolveEffectiveTraceScope({ traceGroupNameRegexEnabled: true })).toBe('group_regex');
    expect(resolveEffectiveTraceScope({ traceScope: 'oncall_only', traceGroupNameRegexEnabled: true })).toBe('oncall_only');
    expect(resolveEffectiveTraceScope({ traceScope: 'all_chats', traceGroupNameRegexEnabled: false })).toBe('all_chats');
    expect(resolveEffectiveTraceScope({ traceScope: 'group_regex' })).toBe('group_regex');
    expect(normalizeTraceGroupSettings({ enabled: false, workingDir: '', since: 1, traceScope: 'all_chats', traceIncludePrivate: true }))
      .toEqual({ traceScope: 'all_chats', traceIncludePrivate: true });
    const invalidPrivate = { enabled: false, workingDir: '', since: 1, traceDir: '/trace', traceScope: 'all_chats', traceIncludePrivate: 'yes' as any };
    expect(inspectTraceScope(invalidPrivate)).toMatchObject({
      scope: 'oncall_only', valid: false, diagnostic: 'invalid_trace_include_private',
    });
    expect(hasInvalidTraceScope(invalidPrivate)).toBe(true);
    expect(normalizeTraceGroupSettings(invalidPrivate)).toEqual({ traceScopeInvalid: true });
    const unrepaired: any = { enabled: false, workingDir: '', since: 1, traceDir: '/trace', traceScopeInvalid: true };
    expect(applyTraceScopePatch({ ...unrepaired }, unrepaired, {
      requireRegexIfGroupScope: false,
      rejectUnrepairedInvalidPrior: true,
    })).toEqual({ ok: false, error: 'invalid_trace_scope' });
    const repaired: any = { ...unrepaired };
    expect(applyTraceScopePatch(repaired, unrepaired, {
      traceScope: 'oncall_only', traceIncludePrivate: false,
      requireRegexIfGroupScope: false, rejectUnrepairedInvalidPrior: true,
    })).toEqual({ ok: true });
    expect(repaired).not.toHaveProperty('traceScopeInvalid');
    const diagnostics: Array<[string, unknown]> = [];
    expect(normalizeTraceGroupSettings(
      { enabled: false, workingDir: '', since: 1, traceScope: 'bogus' as any, traceIncludePrivate: 'yes' as any, traceGroupNameRegexEnabled: true, traceGroupNameRegex: '^ops' },
      (diag, raw) => diagnostics.push([diag, raw]),
    )).toEqual({ traceGroupNameRegex: '^ops', traceScopeInvalid: true });
    expect(diagnostics).toEqual([['invalid_trace_scope', 'bogus'], ['invalid_trace_include_private', 'yes']]);
    expect(hasTraceRecordingConfigured({ enabled: false, workingDir: '', since: 1, traceDir: '/trace', traceScope: 'all_chats' })).toBe(true);
    expect(hasTraceRecordingConfigured({ enabled: false, workingDir: '', since: 1, traceDir: '/trace', traceScope: 'oncall_only', traceIncludePrivate: true })).toBe(false);
    // group_regex without a valid regex must fail closed even when traceIncludePrivate is true.
    expect(hasTraceRecordingConfigured({ enabled: false, workingDir: '', since: 1, traceDir: '/trace', traceScope: 'group_regex', traceIncludePrivate: true })).toBe(false);
    expect(hasTraceRecordingConfigured({ enabled: false, workingDir: '', since: 1, traceDir: '/trace', traceScope: 'group_regex', traceGroupNameRegex: '^ops', traceIncludePrivate: true })).toBe(true);
  });

  it('distinguishes omitted vs invalid traceScope, detects conflicts, and infers stored trace modes consistently', () => {
    const invalidMixed = {
      enabled: false, workingDir: '', since: 1, traceDir: '/trace',
      traceScope: 'invalid' as any, traceGroupNameRegexEnabled: true, traceGroupNameRegex: '^ops', traceIncludePrivate: true,
    };
    expect(hasInvalidTraceScope(invalidMixed)).toBe(true);
    expect(inspectTraceScope(invalidMixed)).toMatchObject({ scope: 'oncall_only', valid: false, diagnostic: 'invalid_trace_scope' });
    expect(resolveEffectiveTraceScope(invalidMixed)).toBe('oncall_only');
    expect(hasTraceRecordingConfigured(invalidMixed)).toBe(false);
    expect(hasTraceRecordingConfigured({ ...invalidMixed, enabled: true })).toBe(true);
    expect(needsGroupNameForTraceScope(invalidMixed)).toBe(false);
    expect(needsGroupNameForTraceScope({ traceScope: 'group_regex', traceGroupNameRegex: '^ops' })).toBe(true);
    expect(needsGroupNameForTraceScope({ traceScope: 'group_regex' })).toBe(false);
    expect(needsGroupNameForTraceScope({ traceScope: 'all_chats', traceGroupNameRegex: '^ops' })).toBe(false);

    expect(hasConflictingTraceScope('group_regex', false)).toBe(true);
    expect(hasConflictingTraceScope('oncall_only', true)).toBe(true);
    expect(hasConflictingTraceScope('all_chats', true)).toBe(true);
    expect(hasConflictingTraceScope('all_chats', false)).toBe(false);
    expect(hasConflictingTraceScope('group_regex', true)).toBe(false);

    // Legacy client toggling on all_chats must narrow rather than silently keep all_chats.
    const narrowedToRegex: any = { enabled: false, workingDir: '', since: 1, traceScope: 'all_chats', traceIncludePrivate: true };
    expect(applyTraceScopePatch(narrowedToRegex, { ...narrowedToRegex }, {
      traceGroupNameRegexEnabled: true, traceGroupNameRegex: '^ops', requireRegexIfGroupScope: true,
    })).toEqual({ ok: true });
    expect(narrowedToRegex).toMatchObject({ traceScope: 'group_regex', traceGroupNameRegexEnabled: true, traceGroupNameRegex: '^ops' });
    expect(narrowedToRegex).not.toHaveProperty('traceIncludePrivate');
    expect(resolveOncallTraceMode({
      larkAppId: 'cli_legacy', defaultOncall: { ...narrowedToRegex, traceDir: '/trace' },
    } as any, { chatId: 'oc_dm', chatType: 'p2p' })).toBeUndefined();

    const narrowedToOncall: any = { enabled: false, workingDir: '', since: 1, traceScope: 'all_chats' };
    expect(applyTraceScopePatch(narrowedToOncall, { ...narrowedToOncall }, {
      traceGroupNameRegexEnabled: false, requireRegexIfGroupScope: true,
    })).toEqual({ ok: true });
    expect(narrowedToOncall).toMatchObject({ traceScope: 'oncall_only', traceGroupNameRegexEnabled: false });

    expect(isTraceDisplayMode('unknown')).toBe(true);
    expect(hasExplicitOncallMetaMarker({ oncallBound: true })).toBe(true);
    expect(resolveStoredTraceMode({ traceMode: 'general', isBoundOncallChat: true })).toBe('general');
    expect(resolveStoredTraceMode({ chatType: 'p2p' })).toBe('general');
    expect(resolveStoredTraceMode({ scope: 'p2p' })).toBe('general');
    expect(resolveStoredTraceMode({ chatType: 'group', isBoundOncallChat: true })).toBe('oncall');
    expect(resolveStoredTraceMode({ hasExplicitOncallMarker: true })).toBe('oncall');
    expect(resolveStoredTraceMode({ chatType: 'group' })).toBe('unknown');
    expect(resolveStoredTraceMode({})).toBe('unknown');

    // Unified with the trace.settled resolver: explicit values are authoritative
    // and must not be overridden by the chat's current binding/topology.
    expect(resolveStoredTraceMode({ traceMode: 'unknown', chatType: 'group', isBoundOncallChat: true })).toBe('unknown');
    expect(resolveStoredTraceMode({ traceMode: 'unknown', chatType: 'p2p' })).toBe('unknown');
    expect(resolveStoredTraceMode({ traceMode: 'future_mode', isBoundOncallChat: true })).toBe('unknown');
    expect(resolveStoredTraceMode({ traceMode: 42, isBoundOncallChat: true })).toBe('unknown');
    // Legacy `mode` field is consulted after traceMode.
    expect(resolveStoredTraceMode({ mode: 'oncall', chatType: 'group' })).toBe('oncall');
    expect(resolveStoredTraceMode({ mode: 'general', chatType: 'group' })).toBe('general');
    expect(resolveStoredTraceMode({ mode: 'bogus', isBoundOncallChat: true })).toBe('unknown');
    expect(resolveStoredTraceMode({ traceMode: 'general', mode: 'oncall', isBoundOncallChat: true })).toBe('general');
    expect(resolveStoredTraceMode({ traceMode: 'oncall', mode: 'general', isBoundOncallChat: false })).toBe('oncall');
  });
});
