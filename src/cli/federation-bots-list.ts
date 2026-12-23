import { federationBotCandidates } from '../services/federation-bot-candidates.js';

export async function federationBotsList(dataDir: string) {
  const bots = await federationBotCandidates(dataDir, '', { federationOnly: true, limit: 5000 });
  return { scope: 'federation', total: bots.length, bots };
}
