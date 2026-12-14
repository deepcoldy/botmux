import { expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BotConfig } from '../src/bot-registry.js';
import { localSignalPeer } from '../src/services/internal-task-local-bot.js';

type HostedBot = BotConfig & { larkTransport: {
  mode: 'hosted'; platformUrl: string; credentialRef: string; hostedBotId: string;
} };

it('derives hosted peer secrets from independent local keys and rejects stale hosted identities', () => {
  const dir = mkdtempSync(join(tmpdir(), 'internal-hosted-local-'));
  try {
    const config = (id: string, other: string) => ({
      larkAppId: id, larkAppSecret: `residual-${id}`,
      larkTransport: {
        mode: 'hosted', platformUrl: 'https://platform.example.test',
        credentialRef: join(dir, `${id}.json`), hostedBotId: `hb_${id}`,
      },
      internalTaskIngress: { enabled: true, presentation: 'card', fixedChatId: 'oc_fixed', peers: [{ appId: other, receiverOpenId: 'ou_peer' }] },
      internalTaskExecution: { enabled: true, hostId: 'host', agents: [{ appId: other, enabled: true, hostId: 'host' }] },
    }) as unknown as HostedBot;
    const parent = config('parent', 'child'), child = config('child', 'parent');
    for (const bot of [parent, child]) {
      writeFileSync(bot.larkTransport.credentialRef, JSON.stringify({
        hbt: `hbt-${bot.larkAppId}`, hostedBotId: bot.larkTransport.hostedBotId, generation: 1, incarnation: 1,
      }), { mode: 0o600 });
    }
    const running = structuredClone(parent);
    running.larkAppSecret = 'stale-running-secret';
    const options = { dataDir: join(dir, 'sessions'), inventory: [parent, child] };
    const resolve = () => localSignalPeer(running, 'child', options);
    const first = resolve();
    expect(first?.appId).toBe('child');
    expect(first?.secret).toBeTruthy();
    expect(first?.secret).not.toBe(child.larkAppSecret);
    expect(resolve()).toEqual(first);
    const parentSourceKey = localSignalPeer(running, 'parent', options)?.secret;
    expect(localSignalPeer(child, 'parent', options)?.secret).toBe(parentSourceKey);

    parent.larkTransport.platformUrl = 'https://replacement.example.test';
    expect(resolve()).toBeUndefined();
    parent.larkTransport.platformUrl = 'https://platform.example.test';
    rmSync(child.larkTransport.credentialRef);
    expect(resolve()).toBeUndefined();

    writeFileSync(child.larkTransport.credentialRef, JSON.stringify({
      hbt: 'hbt-child', hostedBotId: 'hb_child', generation: 1, incarnation: 1,
    }), { mode: 0o600 });
    expect(resolve()).toEqual(first);
    writeFileSync(join(dir, 'bots', 'parent', 'signed-chat-defaults-key.json'), '{broken');
    expect(resolve()).toBeUndefined();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
