import { describe, expect, it } from 'vitest';
import {
  createProviderStderrForwarder,
  redactProviderStderrLine,
} from '../src/services/provider-stderr-forwarder.js';

describe('provider stderr forwarder', () => {
  it.each([
    ['connect postgres://botmux:hunter2@db.example.com:5432/coord failed', 'hunter2'],
    ['retry https://user:s3cret@proxy.example.com/path', 's3cret'],
    ['config password=hunter2 host=db', 'hunter2'],
    ['tenant_access_token=hunter2', 'hunter2'],
    ['?access_token=hunter2&refresh_token=hunter2', 'hunter2'],
    ['{"tenant_access_token":"hunter2","user":"botmux"}', 'hunter2'],
    ['sk-liveSecret1234567890abcdef', 'sk-liveSecret1234567890abcdef'],
    ['PGPASSWORD: "hunter2"', 'hunter2'],
    ['{"password":"hunter2","user":"botmux"}', 'hunter2'],
    ['Authorization: Bearer abc.def.ghi', 'abc.def.ghi'],
    ['token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4In0.c2lnbmF0dXJl', 'eyJzdWIiOiJ4In0'],
  ])('redacts secrets from %s', (line, secret) => {
    const redacted = redactProviderStderrLine(line);
    expect(redacted).not.toContain(secret);
    expect(redacted).toContain('[');
  });

  it('keeps ordinary diagnostics readable and strips control sequences', () => {
    expect(redactProviderStderrLine('\u001b[31m[coord-provider] pool error code=57P01 retryable=true\u0007'))
      .toBe('[coord-provider] pool error code=57P01 retryable=true');
  });

  it('splits chunks into lines, truncates long lines and bounds an unterminated write', () => {
    const lines: string[] = [];
    const forwarder = createProviderStderrForwarder({ onLine: line => lines.push(line), maxLineChars: 10 });
    forwarder.push('first li');
    forwarder.push('ne\nsecond\n\npartial');
    expect(lines).toEqual(['first line', 'second']);
    forwarder.push('x'.repeat(50));
    expect(lines).toHaveLength(3);
    expect(lines[2]).toBe(`partial${'x'.repeat(3)}…`);
    forwarder.push('tail');
    forwarder.flush();
    expect(lines.at(-1)).toBe('tail');
  });

  it('rate limits a flood and reports how many lines it dropped', () => {
    let clock = 0;
    const lines: string[] = [];
    const forwarder = createProviderStderrForwarder({
      onLine: line => lines.push(line),
      maxLinesPerWindow: 2,
      windowMs: 1_000,
      now: () => clock,
    });
    forwarder.push('a\nb\nc\nd\n');
    expect(lines).toEqual(['a', 'b']);
    clock = 1_000;
    forwarder.push('e\n');
    expect(lines).toEqual(['a', 'b', '(suppressed 2 provider stderr lines)', 'e']);
  });
});
