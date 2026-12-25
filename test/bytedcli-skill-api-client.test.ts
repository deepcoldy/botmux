import { expect, it } from 'vitest';
import { callManagedSkillApi } from '../src/cli/bytedcli-skill-api-client.js';

it('preserves only verified broker diagnostics when the managed CLI fails', () => {
  const run: any = () => ({ status: 77, stdout: '', stderr:
    'bytedcli: upstream_failed (requestId=request-1)\n' +
    'bytedcli: stage=proxy_initialize httpStatus=403 businessCode=ACCESS_DENIED logId=20261224RECALL proxyExitCode=1\n' +
    'Authorization: Bearer private-secret\n' });
  let failure: any;
  try { callManagedSkillApi('oncall.knowledge.search', { query: 'test', directory: 69 }, run); }
  catch (error) { failure = error; }
  expect(failure).toMatchObject({ code: 'upstream_failed', requestId: 'request-1', upstream: {
    stage: 'proxy_initialize', httpStatus: 403, businessCode: 'ACCESS_DENIED', logId: '20261224RECALL', proxyExitCode: 1,
  } });
  expect(failure.message).not.toContain('private-secret');
});

it('does not echo malformed provider output or diagnostics containing credentials', () => {
  const run: any = () => ({ status: 77, stdout: 'private provider body', stderr:
    'bytedcli: upstream_failed (requestId=request-2)\nbytedcli: logId=eyJabc.eyJdef.signature\n' });
  let failure: any;
  try { callManagedSkillApi('oncall.knowledge.search', {}, run); } catch (error) { failure = error; }
  expect(failure.message).not.toMatch(/private provider|eyJabc/);
  expect(failure.upstream?.logId).toBeUndefined();
});
