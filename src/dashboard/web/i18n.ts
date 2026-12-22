export type DashboardLocale = 'zh' | 'en';
export type DashboardMessages = Record<string, string>;

export const DASHBOARD_LOCALE_STORAGE_KEY = 'botmux.dashboard.locale';

const dictionaries: Partial<Record<DashboardLocale, DashboardMessages>> = {};
const pending: Partial<Record<DashboardLocale, Promise<void>>> = {};

const loaders: Record<DashboardLocale, () => Promise<DashboardMessages>> = {
  zh: async () => (await import('./i18n-zh.js')).zh,
  en: async () => (await import('./i18n-en.js')).en,
};

/** Register an already loaded dictionary. The application uses the lazy loaders;
 * synchronous test fixtures can opt into the same call-time registry directly. */
export function registerDashboardDictionary(locale: DashboardLocale, messages: DashboardMessages): void {
  dictionaries[locale] = messages;
}

/** Load a locale once. Failed imports are evicted so a later user action retries. */
export function ensureDashboardLocale(locale: DashboardLocale): Promise<void> {
  if (dictionaries[locale]) return Promise.resolve();
  const existing = pending[locale];
  if (existing) return existing;
  const request = loaders[locale]().then(
    messages => {
      registerDashboardDictionary(locale, messages);
      delete pending[locale];
    },
    error => {
      delete pending[locale];
      throw error;
    },
  );
  pending[locale] = request;
  return request;
}

export async function ensureDashboardLocales(locales: readonly DashboardLocale[]): Promise<void> {
  await Promise.all([...new Set(locales)].map(ensureDashboardLocale));
}

/** Bilingual search deliberately loads the secondary dictionary only when used. */
export function ensureDashboardBilingual(): Promise<void> {
  return ensureDashboardLocales(['zh', 'en']);
}

export function normalizeDashboardLocale(value: unknown): DashboardLocale | null {
  if (typeof value !== 'string') return null;
  const lower = value.trim().toLowerCase();
  if (lower === 'zh' || lower.startsWith('zh-')) return 'zh';
  if (lower === 'en' || lower.startsWith('en-')) return 'en';
  return null;
}

export function detectDashboardLocale(languages: readonly string[] = []): DashboardLocale {
  for (const lang of languages) {
    const normalized = normalizeDashboardLocale(lang);
    if (normalized) return normalized;
  }
  return 'zh';
}

/** The returned closure resolves the registry at call time, so translators made
 * before an async bootstrap become localized as soon as that dictionary commits. */
export function createDashboardTranslator(locale: DashboardLocale): (key: string, params?: Record<string, string | number>) => string {
  return (key, params) => {
    const template = dictionaries[locale]?.[key] ?? dictionaries.zh?.[key] ?? key;
    if (!params) return template;
    return template.replace(/\{(\w+)\}/g, (_, name) => {
      const value = params[name];
      return value === undefined || value === null ? `{${name}}` : String(value);
    });
  };
}

export function readStoredDashboardLocale(storage: Storage | undefined, languages: readonly string[]): DashboardLocale {
  const stored = storage ? normalizeDashboardLocale(storage.getItem(DASHBOARD_LOCALE_STORAGE_KEY)) : null;
  return stored ?? detectDashboardLocale(languages);
}
