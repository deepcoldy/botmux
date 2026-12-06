import type React from 'react';
import { t } from './ui.js';

export function SessionSnapshotBadge({ stale }: { stale?: boolean }): React.JSX.Element | null {
  return stale ? (
    <span className="badge" data-snapshot-stale="" title={t('sessions.snapshotStaleHint')}>
      {t('sessions.snapshotStale')}
    </span>
  ) : null;
}
