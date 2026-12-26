import { describe, expect, it } from 'vitest';
import { hookEnvelopeFits } from '../src/core/hook-envelope-budget.js';

describe('hookEnvelopeFits', () => {
  it('Codex 只按字节判断：8,000 字符以上的 ASCII 信封在 10,000 字节内仍放得下', () => {
    expect(hookEnvelopeFits('a'.repeat(8_001), 'codex')).toBe(true);
    expect(hookEnvelopeFits('a'.repeat(10_000), 'codex')).toBe(true);
    expect(hookEnvelopeFits('a'.repeat(10_001), 'codex')).toBe(false);
    expect(hookEnvelopeFits('字'.repeat(3_333), 'codex')).toBe(true);
    expect(hookEnvelopeFits('字'.repeat(3_334), 'codex')).toBe(false);
  });

  it.each(['claude-code', undefined])('%s 按 8,000 字符判断，与字节数无关', cliId => {
    expect(hookEnvelopeFits('字'.repeat(8_000), cliId)).toBe(true);
    expect(hookEnvelopeFits('a'.repeat(8_001), cliId)).toBe(false);
  });
});
