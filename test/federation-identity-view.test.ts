import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { FederationIdentityList } from '../src/dashboard/web/federation-page.js';

it('renders the persisted conflict as a visible alert and escapes untrusted team names', () => {
  const html = renderToStaticMarkup(createElement(FederationIdentityList, { memberships: [
    { teamId: 'team', teamName: '<script>untrusted</script>', hubIdentityConflict: true },
    { teamId: 'pinned', teamName: 'Pinned', hubDeploymentId: 'hub', hubIdentityConflict: false },
    { teamId: 'unknown', teamName: 'Unknown', hubIdentityConflict: false },
  ] }));
  expect(html).toContain('role="alert"');
  expect(html).toContain('hub_identity_conflict');
  expect(html).toContain('已拒绝跨机写入');
  expect(html).toContain('团队身份已固定');
  expect(html).toContain('尚未确认团队身份');
  expect(html).not.toContain('<script>');
});
