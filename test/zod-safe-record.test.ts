import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { safeRecord } from '../src/utils/zod-safe-record.js';
import { stateSchema as dingtalkStateSchema } from '../src/im/dingtalk/contract/state.js';

describe('safeRecord zod4 __proto__ parity', () => {
  const keySchema = z.string().regex(/^[a-f0-9]{64}$/);
  const valueSchema = z.object({ ok: z.boolean() });
  const schema = safeRecord(keySchema, valueSchema);
  const hex = 'a'.repeat(64);

  it('accepts ordinary keys', () => {
    expect(schema.parse({ [hex]: { ok: true } })).toEqual({ [hex]: { ok: true } });
  });

  it('rejects an own __proto__ key instead of silently dropping it (zod4 parity)', () => {
    const raw = JSON.parse(`{"${hex}":{"ok":true},"__proto__":{"ok":false}}`);
    const result = schema.safeParse(raw);
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues.some(i => i.path[0] === '__proto__')).toBe(true);
    }
  });

  it('honors a custom proto message', () => {
    const custom = safeRecord(keySchema, valueSchema, { protoMessage: 'reserved prototype key' });
    const raw = JSON.parse(`{"__proto__":{"ok":true}}`);
    const result = custom.safeParse(raw);
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error.issues[0]?.message).toBe('reserved prototype key');
  });

  it('still rejects non-record input', () => {
    expect(schema.safeParse('nope').success).toBe(false);
    expect(schema.safeParse([]).success).toBe(false);
  });

  it('does not pollute Object.prototype', () => {
    const raw = JSON.parse(`{"__proto__":{"polluted":true}}`);
    schema.safeParse(raw);
    expect(Object.prototype).not.toHaveProperty('polluted');
  });

  it('restores Zod 3 rejection for dingtalk tasks hex-key records', () => {
    const hex = 'a'.repeat(64);
    const raw = JSON.parse(`{"version":1,"binding":"b","tasks":{"${hex}":{},"__proto__":{}}}`);
    const result = dingtalkStateSchema.safeParse(raw);
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues.some(i => i.path.join('.') === 'tasks.__proto__')).toBe(true);
    }
  });
});
