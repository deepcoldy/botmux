import { describe, expect, it } from 'vitest';
import {
  DEFAULT_TRACE_GROUP_NAME_REGEX, hasTraceRecordingConfigured, matchesTraceGroupNameRegex, validateTraceGroupNameRegex,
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
});
