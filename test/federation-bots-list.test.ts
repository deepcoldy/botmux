import { expect, it, vi } from 'vitest';
import { federationBotsList } from '../src/cli/federation-bots-list.js';
import { federationBotCandidates } from '../src/services/federation-bot-candidates.js';

vi.mock('../src/services/federation-bot-candidates.js', () => ({ federationBotCandidates: vi.fn(async () => [
  { larkAppId: 'cli_remote', name: 'worker', machineId: 'remote', machineName: 'remote', capability: null, online: false, inChat: false },
]) }));

it('lists the credential-free federation projection without a chat identity', async () => {
  const result = await federationBotsList('/fixture');
  expect(federationBotCandidates).toHaveBeenCalledWith('/fixture', '', { federationOnly: true, limit: 5000 });
  expect(result).toEqual({ scope: 'federation', total: 1, bots: [expect.objectContaining({ larkAppId: 'cli_remote', online: false })] });
});
