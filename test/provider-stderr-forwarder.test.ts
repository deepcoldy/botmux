import { describe, expect, it } from 'vitest';
import {
  createProviderStderrForwarder,
  redactProviderStderrLine,
} from '../src/services/provider-stderr-forwarder.js';

describe('provider stderr forwarder', () => {
  it('redacts connection strings, bearer tokens, secrets, JWTs, and ANSI sequences', () => {
    const raw = '\u001b[31mERROR\u001b[0m postgres://admin:s3cr3t@db.internal:5432/prod Bearer tok_abc123 api_key=my_key_99 {"password":"p@ss"} eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig';
    const cleaned = redactProviderStderrLine(raw);
    expect(cleaned).not.toContain('s3cr3t');
    expect(cleaned).not.toContain('tok_abc123');
    expect(cleaned).not.toContain('my_key_99');
    expect(cleaned).not.toContain('p@ss');
    expect(cleaned).not.toContain('eyJhbGci');
    expect(cleaned).not.toContain('\u001b[');
    expect(cleaned).toContain('postgres://[redacted]');
    expect(cleaned).toContain('Bearer [redacted]');
    expect(cleaned).toContain('[jwt]');
  });

  it('splits chunks into lines, truncates long lines, rate-limits per window, and flushes remainder', () => {
    let clock = 1_000;
    const lines: string[] = [];
    const forwarder = createProviderStderrForwarder({
      onLine: line => lines.push(line),
      maxLineChars: 20,
      maxLinesPerWindow: 2,
      windowMs: 10_000,
      now: () => clock,
    });

    forwarder.push('first ');
    forwarder.push('line\n' + 'x'.repeat(30) + '\nthird\nfourth\n');
    expect(lines).toEqual(['first line', `${'x'.repeat(20)}…`]);

    clock += 10_000;
    forwarder.push('fifth\npartial');
    expect(lines).toEqual([
      'first line',
      `${'x'.repeat(20)}…`,
      '(suppressed 2 provider stderr lines)',
      'fifth',
    ]);

    forwarder.flush();
    expect(lines.at(-1)).toBe('partial');
  });
});
