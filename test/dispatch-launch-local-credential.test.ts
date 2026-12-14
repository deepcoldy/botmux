import { expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BotConfig } from '../src/bot-registry.js';
import { dispatchLaunchLocalSourceCredential } from '../src/core/dispatch-launch-local-credential.js';
import { signDispatchLaunchIpcSourceProof, verifyDispatchLaunchIpcSourceProof } from '../src/core/dispatch-launch-ipc-auth.js';

it('keeps direct source credentials unchanged and refuses a missing direct secret', () => {
  expect(dispatchLaunchLocalSourceCredential({ larkAppId: 'cli_direct', larkAppSecret: 'direct-secret' }, '/unused'))
    .toEqual({ larkAppId: 'cli_direct', secret: 'direct-secret' });
  expect(dispatchLaunchLocalSourceCredential({ larkAppId: 'cli_direct', larkAppSecret: '' }, '/unused')).toBeUndefined();
});

it('derives the same hosted source proof on both sides without using a residual AppSecret', () => {
  const root = mkdtempSync(join(tmpdir(), 'dispatch-hosted-source-'));
  try {
    const dataDir = join(root, 'data');
    const credentialRef = join(root, 'hosted.json');
    writeFileSync(credentialRef, JSON.stringify({
      hbt: 'hosted-machine-token', hostedBotId: 'hb_source', generation: 1, incarnation: 1,
    }), { mode: 0o600 });
    const bot = {
      larkAppId: 'cli_hosted', larkAppSecret: 'residual-direct-secret',
      larkTransport: { mode: 'hosted', platformUrl: 'https://platform.example.test', credentialRef, hostedBotId: 'hb_source' },
    } as BotConfig;
    const source = dispatchLaunchLocalSourceCredential(bot, dataDir);
    expect(source?.larkAppId).toBe('cli_hosted');
    expect(source?.secret).toBeTruthy();
    expect(source?.secret).not.toBe(bot.larkAppSecret);

    const input = {
      timestamp: '1700000000000', nonce: 'A'.repeat(43), method: 'POST',
      pathWithQuery: '/__dispatch-launch-ipc/v1/operations/dl_test/prepare', body: '{}',
      target: { larkAppId: 'cli_target', ipcPort: 7950, bootInstanceId: 'B'.repeat(43) },
      sourceLarkAppId: 'cli_hosted',
    };
    const signature = signDispatchLaunchIpcSourceProof({ ...input, secret: source!.secret });
    const target = dispatchLaunchLocalSourceCredential({ ...bot, larkAppSecret: '' }, dataDir);
    expect(verifyDispatchLaunchIpcSourceProof({ ...input, secret: target!.secret, signature })).toBe(true);
    expect(verifyDispatchLaunchIpcSourceProof({ ...input, secret: bot.larkAppSecret, signature })).toBe(false);

    rmSync(credentialRef);
    expect(dispatchLaunchLocalSourceCredential(bot, dataDir)).toBeUndefined();
    expect(dispatchLaunchLocalSourceCredential({
      ...bot, larkTransport: { mode: 'hosted', platformUrl: 'https://platform.example.test' },
    }, dataDir)).toBeUndefined();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
