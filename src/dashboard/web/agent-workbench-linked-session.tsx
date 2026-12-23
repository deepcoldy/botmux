import { useEffect, useState } from 'react';
import { store, type StoreSnapshot } from './store.js';
import { t } from './ui.js';

type LookupPhase = 'loading' | 'found' | 'missing' | 'failed';

export interface WorkbenchLinkedSession {
  id: string;
  phase: LookupPhase;
  retry(): void;
}

/** A bookmark can refer to a row older than the bounded board snapshot. */
export function useWorkbenchLinkedSession(id: string | null, snapshot: StoreSnapshot): WorkbenchLinkedSession | null {
  const present = id !== null && snapshot.sessions.has(id);
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{ id: string; phase: 'missing' | 'failed'; attempt: number; version: number } | null>(null);
  const { bootstrapped, sessionSnapshotVersion: version } = snapshot;
  useEffect(() => {
    if (!id || present || !bootstrapped) return;
    let active = true;
    const finish = (phase: 'missing' | 'failed') => {
      if (active && !store.getSnapshot().sessions.has(id)) setResult({ id, phase, attempt, version });
    };
    void store.ensureSession(id).then(() => finish('missing'), () => finish('failed'));
    return () => { active = false; };
  }, [id, present, bootstrapped, attempt, version]);

  if (!id) return null;
  const phase = present ? 'found'
    : result?.id === id && result.attempt === attempt && result.version === version ? result.phase : 'loading';
  return { id, phase, retry: () => setAttempt(current => current + 1) };
}

export function WorkbenchLinkedSessionNotice({ link }: { link: WorkbenchLinkedSession }) {
  if (link.phase === 'found') return null;
  return <>
    <p role="status">{t(`workbench.link.${link.phase}`)}</p>
    {link.phase === 'missing' || link.phase === 'failed' ? (
      <button className="wb-primary-action" type="button" onClick={link.retry}>{t('workbench.link.retry')}</button>
    ) : null}
  </>;
}
