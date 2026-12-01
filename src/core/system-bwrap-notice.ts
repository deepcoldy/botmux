import { t, type Locale } from '../i18n/index.js';
import { bwrapNamespaceDocUrl, type BwrapNamespaceFailure } from './system-bwrap.js';

/** Startup-failure line for a host whose bwrap cannot create a namespace. */
export function sandboxNamespaceNotice(kind: BwrapNamespaceFailure, locale: Locale): string {
  return t('worker.sandbox_namespace_unsupported', {
    kind: kind === 'pid' ? 'PID' : 'user',
    docUrl: bwrapNamespaceDocUrl(locale === 'en' ? 'en' : 'zh'),
  }, locale);
}
