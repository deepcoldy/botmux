import { readFileSync, rmSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { createFixture, readdirLedger } from './helpers/cli-send-turn-idempotency-fixture.js';

describe('botmux send per-turn final idempotency', () => {
  it.each([false, true])('replays an identical mention-conversion mode and refuses changing it (explicitOnly=%s)', explicitOnly => {
    const f = createFixture();
    const content = '请 @Reviewer 看这里。';
    function send(disableConversion: boolean) {
      return f.run('final', content, ['--mention', 'ou_fedcba9876543210fedcba9876543210:Reviewer', ...(disableConversion ? ['--no-auto-mention'] : [])]);
    }
    try {
      const first = send(explicitOnly);
      expect(first.result.status, String(first.result.stderr)).toBe(0);
      expect(first.requests).toHaveLength(1);
      expect(first.requests[0]?.includes(content)).toBe(explicitOnly);

      const retry = send(explicitOnly);
      expect(retry.result.status, String(retry.result.stderr)).toBe(0);
      expect(retry.requests).toEqual([]);
      expect(JSON.parse(String(retry.result.stdout).trim())).toMatchObject({ replayed: true });

      const changed = send(!explicitOnly);
      expect(String(changed.result.stderr)).toContain('本次请求的目标、提及或附件与已投递请求不同');
      expect(changed.result.status).toBe(2);
      expect(changed.requests).toEqual([]);
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  }, 40_000);

  it('reuses the original id for the same final and blocks final/progress changes', () => {
    const f = createFixture();
    try {
      const first = f.run('final', 'authoritative answer');
      expect(first.result.status, String(first.result.stderr)).toBe(0);
      expect(first.requests).toHaveLength(1);
      expect(String(first.result.stderr)).toContain('--response-kind auxiliary');

      const retry = f.run('final', 'authoritative answer');
      expect(retry.result.status, String(retry.result.stderr)).toBe(0);
      expect(retry.requests).toHaveLength(0);
      expect(JSON.parse(String(retry.result.stdout).trim())).toMatchObject({
        messageId: 'om_separate_message', replayed: true,
      });

      const changed = f.run('final', 'changed answer');
      expect(changed.result.status).toBe(2);
      expect(String(changed.result.stderr)).toContain('本次请求的目标、提及或附件与已投递请求不同');
      expect(String(changed.result.stderr)).toContain('--response-kind auxiliary');
      expect(changed.requests).toHaveLength(0);

      const progress = f.run('progress', 'late progress');
      expect(progress.result.status).toBe(2);
      expect(String(progress.result.stderr)).toContain('本轮 final 已完成');
      expect(String(progress.result.stderr)).toContain('--response-kind auxiliary');
      expect(progress.requests).toHaveLength(0);

      const record = JSON.parse(readFileSync(readdirLedger(f.dataDir), 'utf8'));
      expect(record.final.messageId).toBe('om_separate_message');
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  }, 40_000);

  it('still permits an explicit auxiliary message after final', () => {
    const f = createFixture();
    try {
      expect(f.run('final', 'answer').result.status).toBe(0);
      const auxiliary = f.run('auxiliary', 'supplement');
      expect(auxiliary.result.status, String(auxiliary.result.stderr)).toBe(0);
      expect(auxiliary.requests).toHaveLength(1);
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  }, 30_000);

  it.each([
    ['another chat', ['--top-level', '--chat-id', 'oc_other']],
    ['another mention target', ['--mention', 'ou_bbb8a7001a23792d9ecee879da159939:Other']],
    ['voice instead of text', ['--voice']],
  ] as const)('refuses the same final body sent with %s instead of replaying success', (_label, args) => {
    const f = createFixture();
    try {
      expect(f.run('final', 'same visible answer').result.status).toBe(0);

      const changed = f.run('final', 'same visible answer', [...args]);
      expect(changed.result.status).toBe(2);
      expect(String(changed.result.stderr)).toContain('本次请求的目标、提及或附件与已投递请求不同');
      expect(String(changed.result.stderr)).toContain('--response-kind auxiliary');
      expect(changed.requests).toHaveLength(0);
    } finally { rmSync(f.root, { recursive: true, force: true }); }
  }, 30_000);
});
