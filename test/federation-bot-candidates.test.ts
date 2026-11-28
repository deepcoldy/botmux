import { expect, it } from 'vitest';
import { selectFederationBotCandidates } from '../src/services/federation-bot-candidates.js';

const bot = (appId: string, overrides = {}) => ({ larkAppId: appId, name: appId, machineId: 'machine',
  machineName: 'host', capability: 'coding', online: false, inChat: false, ...overrides });

it('projects only public fields, excludes self, disabled transport and opted-out bots', () => {
  const result = selectFederationBotCandidates([
    bot('cli_self'), bot('cli_worker', { secret: 'private', adminUnionIds: ['on_private'] }),
    bot('cli_excluded', { dispatchExcluded: true }), bot('cli_core', { larkTransportEnabled: false }),
  ], 'cli_self');
  expect(result).toEqual([bot('cli_worker')]);
});
it('deduplicates replicas, preserves ambiguous deployment identity and bounds online-first output', () => {
  const input = Array.from({ length: 40 }, (_, index) => bot(`cli_${index}`, { online: index > 29 }));
  input.push(bot('cli_39'), bot('cli_other', { machineId: 'other' }), bot('cli_other'));
  const result = selectFederationBotCandidates(input, 'cli_self');
  expect(result).toHaveLength(30);
  expect(result.slice(0, 10).every(entry => entry.online)).toBe(true);
  expect(new Set(result.map(entry => entry.larkAppId)).size).toBe(30);
  expect(selectFederationBotCandidates(input.slice(-2), 'cli_self')).toEqual([]);
});
it('an excluded replica cannot be reintroduced by an older federation snapshot', () => {
  expect(selectFederationBotCandidates([bot('cli_worker'), bot('cli_worker', { dispatchExcluded: true })], 'cli_self')).toEqual([]);
});
