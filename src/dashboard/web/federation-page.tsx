import { useEffect, useState } from 'react';
import { mountReactPage, type PageDisposer } from './react-mount.js';

export interface FederationIdentityStatus { teamId: string; teamName: string; hubDeploymentId?: string; hubIdentityConflict: boolean }
export function FederationIdentityList({ memberships }: { memberships: FederationIdentityStatus[] }) {
  return <section><h1>跨机团队</h1>{!memberships.length && <p>尚未加入跨机团队。</p>}
    {memberships.map(member => <article className="card" key={member.teamId}>
      <h2>{member.teamName}</h2>
      {member.hubIdentityConflict ? <p role="alert">身份冲突（hub_identity_conflict）：已拒绝跨机写入。请核对团队身份；不会自动覆盖固定身份。</p>
        : <p>{member.hubDeploymentId ? '团队身份已固定' : '尚未确认团队身份，跨机写入不可用'}</p>}
    </article>)}
  </section>;
}
function FederationPage() {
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
      } catch { if (!controller.signal.aborted) setError('团队身份状态暂时无法读取'); }
    };
    void load(); const timer = setInterval(() => { void load(); }, 15_000);
    return () => { controller.abort(); clearInterval(timer); };
  }, []);
  return <>{error && <p role="alert">{error}</p>}<FederationIdentityList memberships={memberships} /></>;
}
export function renderFederationPage(root: HTMLElement): PageDisposer { return mountReactPage(root, <FederationPage />); }
