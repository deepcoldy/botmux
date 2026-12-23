import { describe, expect, it, vi } from 'vitest';
import { resolve } from 'node:path';
import { createDashboardLocaleChanger } from '../src/dashboard/web/locale-change.js';
import type { DashboardLocale } from '../src/dashboard/web/i18n.js';
import { spawnSyncBunTsEvalWithRepoImports } from './helpers/ts-runner.js';

const ROOT = resolve(import.meta.dirname, '..');

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

describe('dashboard production locale bootstrap', () => {
  it('loads only the requested dictionary and updates pre-created translators at call time', async () => {
    // The shared setup registers both dictionaries for synchronous legacy test
    // fixtures. Reset the registry to exercise the real production import path.
    vi.resetModules();
    const runtime = await import('../src/dashboard/web/i18n.js');
    const zh = runtime.createDashboardTranslator('zh');
    const en = runtime.createDashboardTranslator('en');
    expect(zh('nav.workflows')).toBe('nav.workflows');

    const first = runtime.ensureDashboardLocale('zh');
    const deduped = runtime.ensureDashboardLocale('zh');
    expect(deduped).toBe(first);
    await first;

    expect(zh('nav.workflows')).toBe('工作流');
    // English is not registered yet: the existing Chinese fallback is still in
    // effect. It must switch only when its own lazy dictionary arrives.
    expect(en('nav.workflows')).toBe('工作流');
    await runtime.ensureDashboardLocale('en');
    expect(en('nav.workflows')).toBe('Workflows');
    expect(zh('nav.workflows')).toBe('工作流');
  });

  it('evicts a failed dictionary import so the same locale can retry', async () => {
    // Bun caches static mock factories across resetModules. Keep the original
    // module-evaluation rejection in a fresh process, where the failed dynamic
    // import itself must be evicted before the second attempt can succeed.
    const result = spawnSyncBunTsEvalWithRepoImports(`
      import { mock } from 'bun:test';
      let attempts = 0;
      mock.module('./src/dashboard/web/i18n-en.js', () => {
        attempts += 1;
        if (attempts === 1) throw new Error('temporary dictionary failure');
        return { en: { 'test.localeRetry': 'loaded' } };
      });
      const runtime = await import('./src/dashboard/web/i18n.js');
      let firstRejected = false;
      try { await runtime.ensureDashboardLocale('en'); } catch { firstRejected = true; }
      let secondResolved = false;
      try { await runtime.ensureDashboardLocale('en'); secondResolved = true; } catch {}
      const translated = runtime.createDashboardTranslator('en')('test.localeRetry');
      process.stdout.write('LOCALE_RESULT=' + JSON.stringify({ firstRejected, secondResolved, attempts, translated }));
    `, { cwd: ROOT, encoding: 'utf8', timeout: 30_000 });
    expect(result.status, String(result.stderr)).toBe(0);
    const marker = String(result.stdout).split('\n').find(line => line.startsWith('LOCALE_RESULT='));
    expect(marker).toBeDefined();
    expect(JSON.parse(marker!.slice('LOCALE_RESULT='.length))).toEqual({
      firstRejected: true,
      secondResolved: true,
      attempts: 2,
      translated: 'loaded',
    });
  });
});

describe('dashboard asynchronous locale changes', () => {
  it('keeps the old language while loading and lets only the latest request commit and persist', async () => {
    const loads = {
      zh: deferred<void>(),
      en: deferred<void>(),
    };
    const commits: DashboardLocale[] = ['zh'];
    const persisted: DashboardLocale[] = [];
    const change = createDashboardLocaleChanger({
      ensure: locale => loads[locale].promise,
      commit: locale => commits.push(locale),
      persist: locale => { persisted.push(locale); },
    });

    const chinese = change('zh', { persist: true });
    const english = change('en', { persist: true });
    expect(commits).toEqual(['zh']);
    expect(persisted).toEqual([]);

    loads.en.resolve();
    await expect(english).resolves.toBe(true);
    expect(commits).toEqual(['zh', 'en']);
    expect(persisted).toEqual(['en']);

    loads.zh.resolve();
    await expect(chinese).resolves.toBe(false);
    expect(commits).toEqual(['zh', 'en']);
    expect(persisted).toEqual(['en']);
  });

  it('serializes preference writes so a slow older request cannot overwrite the latest language', async () => {
    const writes = {
      zh: deferred<void>(),
      en: deferred<void>(),
    };
    const started: DashboardLocale[] = [];
    const finished: DashboardLocale[] = [];
    const change = createDashboardLocaleChanger({
      ensure: () => Promise.resolve(),
      commit: () => undefined,
      persist: locale => {
        started.push(locale);
        return writes[locale].promise.then(() => { finished.push(locale); });
      },
    });

    await change('zh', { persist: true });
    await change('en', { persist: true });
    await Promise.resolve();
    expect(started).toEqual(['zh']);
    expect(finished).toEqual([]);

    writes.zh.resolve();
    await vi.waitFor(() => expect(started).toEqual(['zh', 'en']));
    writes.en.resolve();
    await vi.waitFor(() => expect(finished).toEqual(['zh', 'en']));
  });

  it('retains the old language on failure and retries without persisting the failed request', async () => {
    const commits: DashboardLocale[] = ['zh'];
    const persisted: DashboardLocale[] = [];
    const onError = vi.fn();
    const ensure = vi.fn()
      .mockRejectedValueOnce(new Error('temporary chunk failure'))
      .mockResolvedValueOnce(undefined);
    const change = createDashboardLocaleChanger({
      ensure,
      commit: locale => commits.push(locale),
      persist: locale => { persisted.push(locale); },
      onError,
    });

    await expect(change('en', { persist: true })).resolves.toBe(false);
    expect(commits).toEqual(['zh']);
    expect(persisted).toEqual([]);
    expect(onError).toHaveBeenCalledTimes(1);

    await expect(change('en', { persist: true })).resolves.toBe(true);
    expect(ensure).toHaveBeenCalledTimes(2);
    expect(commits).toEqual(['zh', 'en']);
    expect(persisted).toEqual(['en']);
  });
});
