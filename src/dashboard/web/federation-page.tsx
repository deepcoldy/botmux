import { useEffect, useState } from 'react';
import { mountReactPage, type PageDisposer } from './react-mount.js';
import { useT } from './react-hooks.js';
import { startVisibilityAwarePolling } from './visibility-poll.js';

export interface FederationIdentityStatus { teamId: string; teamName: string; hubDeploymentId?: string; hubIdentityConflict: boolean }
export function FederationIdentityList({ memberships }: { memberships: FederationIdentityStatus[] }) {
  const tr = useT();
  return <section><h1>{tr('federation.title')}</h1>{!memberships.length && <p>{tr('federation.empty')}</p>}
    {memberships.map(member => <article className="card" key={member.teamId}>
      <h2>{member.teamName}</h2>
      {member.hubIdentityConflict ? <p role="alert">{tr('federation.identityConflict')}</p>
        : <p>{member.hubDeploymentId ? tr('federation.identityPinned') : tr('federation.identityUnconfirmed')}</p>}
    </article>)}
  </section>;
}
function FederationPage() {
  const tr = useT();
  const [memberships, setMemberships] = useState<FederationIdentityStatus[]>([]);
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    const load = async () => {
      try {
        const response = await fetch('/api/team/federation-status', { signal: controller.signal });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const body = await response.json();
        if (!controller.signal.aborted) { setMemberships(body.memberships); setError(''); }
      } catch { if (!controller.signal.aborted) setError(tr('federation.loadError')); }
    };
    const stopPolling = startVisibilityAwarePolling(load, 15_000, {
      immediate: true,
      refreshOnVisible: true,
    });
    return () => { controller.abort(); stopPolling(); };
  }, [tr]);
  return <>{error && <p role="alert">{error}</p>}<FederationIdentityList memberships={memberships} /></>;
}
export function renderFederationPage(root: HTMLElement): PageDisposer { return mountReactPage(root, <FederationPage />); }
