/** Multi-Bot ownership must not count duplicate real daemon descriptors twice. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

vi.mock('../src/bot-registry.js', () => ({ getBotClient: () => ({}) }));
vi.mock('../src/config.js', () => ({
  config: { session: { get dataDir() { return h.dataDir; } } },
}));
vi.mock('../src/im/lark/client.js', () => ({
  larkGet: vi.fn(),
  getLarkErrorCode: () => undefined,
}));
vi.mock('../src/core/daemon-ipc-auth.js', () => ({ fetchDaemonIpc: vi.fn() }));

import { proveLocalBotOnlyChat } from '../src/services/groups-store.js';
import { listOnlineDaemons } from '../src/utils/daemon-discovery.js';
import { larkGet } from '../src/im/lark/client.js';
import { fetchDaemonIpc } from '../src/core/daemon-ipc-auth.js';

const h = {
  dataDir: '',
  get: vi.mocked(larkGet),
  ipc: vi.mocked(fetchDaemonIpc),
};

const APP = 'cli_current';
const CHAT = 'oc_duplicate';
const ORIGINAL_BOTS_CONFIG = process.env.BOTS_CONFIG;
let dataDir: string;

beforeEach(() => {
  vi.clearAllMocks();
  dataDir = mkdtempSync(join(tmpdir(), 'botmux-duplicate-daemons-'));
  h.dataDir = dataDir;
  mkdirSync(join(dataDir, 'dashboard-daemons'));
  process.env.BOTS_CONFIG = join(dataDir, 'bots.json');
  writeFileSync(process.env.BOTS_CONFIG, JSON.stringify([{ larkAppId: 'cli_peer' }]));
  h.get.mockImplementation(async (_client: unknown, path: string) => {
    if (path.endsWith('/members/is_in_chat')) return { code: 0, data: { is_in_chat: true } };
    return {
      code: 0,
      data: {
        chat_mode: 'group', chat_status: 'normal', bot_count: '3', agent_count: '0',
      },
    };
  });
  h.ipc.mockResolvedValue({ ok: true, json: async () => ({ inChat: true }) });
});

afterEach(() => {
  if (ORIGINAL_BOTS_CONFIG === undefined) delete process.env.BOTS_CONFIG;
  else process.env.BOTS_CONFIG = ORIGINAL_BOTS_CONFIG;
  rmSync(dataDir, { recursive: true, force: true });
});

describe('proveLocalBotOnlyChat with real daemon discovery', () => {
  it('rejects duplicate same-app descriptors instead of hiding an unknown third Bot', async () => {
    const descriptor = JSON.stringify({
      larkAppId: 'cli_peer', ipcPort: 4101, pid: 12345, lastHeartbeat: Date.now(),
    });
    writeFileSync(join(dataDir, 'dashboard-daemons', 'cli_peer.json'), descriptor);
    writeFileSync(join(dataDir, 'dashboard-daemons', 'stale-alias.json'), descriptor);
    expect(listOnlineDaemons(dataDir)).toHaveLength(2);

    await expect(proveLocalBotOnlyChat(APP, CHAT)).resolves.toEqual({
      ok: false, reason: 'multi_bot_unverified',
    });
    expect(h.ipc).not.toHaveBeenCalled();
  });
});
