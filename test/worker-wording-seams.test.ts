import { describe, expect, it } from 'vitest';
import { messages as enMessages } from '../src/i18n/en.js';
import { messages as zhMessages } from '../src/i18n/zh.js';
import { t } from '../src/i18n/index.js';

describe('submit_unconfirmed wording seam', () => {
  const UNCONFIRMED_KEYS = ['worker.submit_unconfirmed', 'worker.submit_unconfirmed_zmx'] as const;
  const WORKER_PASSED_PARAMS = ['{cliName}', '{transcriptLabel}', '{preview}'] as const;
  const OVERCLAIM_PHRASES = [
    '尚无请求到达模型的证据',
    'no evidence that the request reached the model',
    'There is no evidence that the request reached the model',
  ] as const;

  it.each(UNCONFIRMED_KEYS)('both locales define %s with required params and without overclaims', (key) => {
    expect(Object.prototype.hasOwnProperty.call(zhMessages, key)).toBe(true);
    expect(Object.prototype.hasOwnProperty.call(enMessages, key)).toBe(true);
    const zh = zhMessages[key];
    const en = enMessages[key];
    expect(zh).toBeTruthy();
    expect(en).toBeTruthy();
    for (const param of WORKER_PASSED_PARAMS) {
      expect(zh).toContain(param);
      expect(en).toContain(param);
    }
    for (const phrase of OVERCLAIM_PHRASES) {
      expect(zh).not.toContain(phrase);
      expect(en).not.toContain(phrase);
    }
    for (const forbidden of ['JSONL', 'jsonl', '{secs}']) {
      expect(zh).not.toContain(forbidden);
      expect(en).not.toContain(forbidden);
    }
    expect(zh).not.toContain('重试 Enter');
    expect(en).not.toContain('retried Enter');
  });

  it('localizes worker.transcriptLabel cleanly across zh and en templates', () => {
    expect(Object.prototype.hasOwnProperty.call(zhMessages, 'worker.transcriptLabel')).toBe(true);
    expect(Object.prototype.hasOwnProperty.call(enMessages, 'worker.transcriptLabel')).toBe(true);
    expect(enMessages['worker.transcriptLabel']).not.toMatch(/[一-鿿]/);
    const enLabel = t('worker.transcriptLabel', {}, 'en');
    const zhLabel = t('worker.transcriptLabel', {}, 'zh');
    expect(zhLabel).toContain('会话存储');
    for (const key of UNCONFIRMED_KEYS) {
      expect(t(key, { cliName: 'OpenCode', transcriptLabel: enLabel, preview: 'p' }, 'en')).not.toMatch(/[一-鿿]/);
      expect(t(key, { cliName: 'OpenCode', transcriptLabel: zhLabel, preview: 'p' }, 'zh')).toContain('会话存储');
    }
  });
});

describe('pre-admission rejection wording seam', () => {
  const KEY = 'worker.input_rejected_before_admission';

  it('defines deterministic rejection wording with required params and keeps ambiguous delivery wording distinct', () => {
    expect(Object.prototype.hasOwnProperty.call(zhMessages, KEY)).toBe(true);
    expect(Object.prototype.hasOwnProperty.call(enMessages, KEY)).toBe(true);
    const zh = zhMessages[KEY];
    const en = enMessages[KEY];
    for (const param of ['{turnId}', '{reason}']) {
      expect(zh).toContain(param);
      expect(en).toContain(param);
    }
    for (const phrase of ['无法确认', 'could not confirm', '不要直接重发', 'do not resend']) {
      expect(zh).not.toContain(phrase);
      expect(en).not.toContain(phrase);
    }
    expect(en).not.toMatch(/[一-鿿]/);
    expect(zhMessages['worker.input_delivery_failed']).toContain('无法确认');
    expect(enMessages['worker.input_delivery_failed']).toContain('could not confirm');
  });
});
