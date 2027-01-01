import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { gateFeedbackButtonVariant, gateFeedbackFooterPlacement } from '../src/services/feedback-footer-placement.js';
import { normalizeFeedbackPolicy } from '../src/services/feedback-policy.js';
import { closeAllFeedbackStorage } from '../src/services/feedback-storage.js';
import { FEEDBACK_BUTTON_VARIANT_CAPABILITY, FEEDBACK_FOOTER_PLACEMENT_CAPABILITY } from '../src/services/feedback-storage-types.js';

const directories: string[] = [];
afterEach(async () => {
  await closeAllFeedbackStorage();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe('feedback footer placement storage capability gate', () => {
  it('does not open or query storage for disabled and standalone policies', async () => {
    let calls = 0;
    const hasFooterPlacement = async () => { calls++; return false; };
    const standalone = normalizeFeedbackPolicy({ enabled: true });
    expect((await gateFeedbackFooterPlacement({ dataDir: '/not/read', policy: undefined, hasFooterPlacement })).policy).toBeUndefined();
    const result = await gateFeedbackFooterPlacement({ dataDir: '/not/read', policy: standalone, hasFooterPlacement });
    expect(result).toEqual({ policy: standalone, downgraded: false });
    expect(result.policy).toBe(standalone);
    expect(calls).toBe(0);
  });

  it('keeps the identical policy object when the installed backend advertises footer support', async () => {
    const footer = normalizeFeedbackPolicy({ enabled: true, buttonPlacement: 'footer' });
    const result = await gateFeedbackFooterPlacement({ dataDir: 'unused', policy: footer, hasFooterPlacement: async () => true });
    expect(result).toEqual({ policy: footer, downgraded: false });
    expect(result.policy).toBe(footer);
  });

  it('degrades only placement when the RPC is old or the capability check fails', async () => {
    const footer = normalizeFeedbackPolicy({ enabled: true, buttonPlacement: 'footer', allowReselect: true });
    const standalone = normalizeFeedbackPolicy({ enabled: true, allowReselect: true });
    const missing = await gateFeedbackFooterPlacement({ dataDir: 'unused', policy: footer, hasFooterPlacement: async () => false });
    expect(missing).toEqual({ policy: standalone, downgraded: true, reason: 'capability_missing' });
    expect(missing.policy).not.toBe(footer);
    expect('buttonPlacement' in missing.policy!).toBe(false);

    const failed = await gateFeedbackFooterPlacement({
      dataDir: 'unused', policy: footer, hasFooterPlacement: async () => { throw new Error('network unavailable'); },
    });
    expect(failed).toEqual({ policy: standalone, downgraded: true, reason: 'capability_check_failed' });
  });

  it('uses the production selector and keeps footer enabled on a fresh SQLite backend', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'feedback-footer-capability-'));
    directories.push(dataDir);
    const footer = normalizeFeedbackPolicy({ enabled: true, buttonPlacement: 'footer' });
    const result = await gateFeedbackFooterPlacement({ dataDir, policy: footer });
    expect(result).toEqual({ policy: footer, downgraded: false });
    const { getFeedbackStorage } = await import('../src/services/feedback-storage.js');
    expect((await getFeedbackStorage(dataDir)).capabilities).toContain(FEEDBACK_FOOTER_PLACEMENT_CAPABILITY);
  });
});

describe('feedback button variant storage capability gate', () => {
  const plain = normalizeFeedbackPolicy({ enabled: true, buttonPlacement: 'footer', buttonVariant: 'plain' });
  const gate = (hasButtonVariant: () => Promise<boolean>, policy: typeof plain | undefined = plain) =>
    gateFeedbackButtonVariant({ dataDir: '/not/read', policy, hasButtonVariant });

  it('does not query storage for bordered buttons', async () => {
    const bordered = normalizeFeedbackPolicy({ enabled: true, buttonPlacement: 'footer' });
    const result = await gate(async () => { throw new Error('must not be called'); }, bordered);
    expect(result).toEqual({ policy: bordered, downgraded: false });
  });

  it('keeps the policy when supported and drops only the variant otherwise', async () => {
    expect((await gate(async () => true)).policy).toBe(plain);
    const bordered = normalizeFeedbackPolicy({ enabled: true, buttonPlacement: 'footer' });
    expect(await gate(async () => false)).toEqual({ policy: bordered, downgraded: true, reason: 'capability_missing' });
    expect(await gate(async () => { throw new Error('offline'); })).toEqual({ policy: bordered, downgraded: true, reason: 'capability_check_failed' });
  });

  it('is advertised by a fresh SQLite backend', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'feedback-variant-capability-'));
    directories.push(dataDir);
    expect(await gateFeedbackButtonVariant({ dataDir, policy: plain })).toEqual({ policy: plain, downgraded: false });
    const { getFeedbackStorage } = await import('../src/services/feedback-storage.js');
    expect((await getFeedbackStorage(dataDir)).capabilities).toContain(FEEDBACK_BUTTON_VARIANT_CAPABILITY);
  });
});
