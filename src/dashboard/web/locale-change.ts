import type { DashboardLocale } from './i18n.js';

interface DashboardLocaleChangeDeps {
  ensure(locale: DashboardLocale): Promise<void>;
  commit(locale: DashboardLocale): void;
  persist?(locale: DashboardLocale): void | Promise<void>;
  onError?(error: unknown): void;
}

/** Keep the rendered locale unchanged until its dictionary is available. A newer
 * request owns both the UI commit and persistence; failed loads remain retryable. */
export function createDashboardLocaleChanger(deps: DashboardLocaleChangeDeps) {
  let sequence = 0;
  let persistence: Promise<void> = Promise.resolve();

  function persistLatest(own: number, locale: DashboardLocale): void {
    if (!deps.persist) return;
    // A slow older HTTP write must not finish after a newer language choice and
    // become the saved preference. Serialize writes and recheck the owner when
    // each queued write actually starts.
    persistence = persistence.then(async () => {
      if (own !== sequence) return;
      try {
        await deps.persist!(locale);
      } catch (error) {
        if (own === sequence) deps.onError?.(error);
      }
    });
  }

  return async function changeDashboardLocale(
    locale: DashboardLocale,
    options: { persist?: boolean } = {},
  ): Promise<boolean> {
    const own = ++sequence;
    try {
      await deps.ensure(locale);
    } catch (error) {
      if (own === sequence) deps.onError?.(error);
      return false;
    }
    if (own !== sequence) return false;

    deps.commit(locale);
    if (options.persist) persistLatest(own, locale);
    return true;
  };
}
