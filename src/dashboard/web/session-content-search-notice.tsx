import type { KeyboardEventHandler, Ref } from 'react';
import { t } from './ui.js';

export function SessionContentSearchNotice(props: {
  onRetry(): void;
  buttonRef?: Ref<HTMLButtonElement>;
  onRetryKeyDown?: KeyboardEventHandler<HTMLButtonElement>;
}) {
  return <div className="session-content-search-notice">
    <span role="status">{t('sessions.contentSearch.unavailable')}</span>
    <button type="button" ref={props.buttonRef} onClick={props.onRetry} onKeyDown={props.onRetryKeyDown}>{t('sessions.contentSearch.retry')}</button>
  </div>;
}
