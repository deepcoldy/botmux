import './helpers/require-fenced-data-dir.js';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const fakePid = 603_134;
const proc = vi.hoisted(() => ({ path: '/proc/603134/environ' }));
vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    readFileSync: (path: Parameters<typeof actual.readFileSync>[0], options?: any) =>
      path === proc.path ? 'SHARED_KEY=same\0ONLY_BOT=value\0REMOVE_ME=old\0' : actual.readFileSync(path, options),
  };
});
vi.mock('../src/utils/process-identity.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/utils/process-identity.js')>(),
  readProcessStartIdentity: () => 'fixture-start',
}));
vi.mock('../src/bot-registry.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/bot-registry.js')>(),
  getBot: () => ({
    config: {
      larkAppId: 'app_env_source',
      cliId: 'codex',
      larkToolBinding: false,
      env: { SHARED_KEY: 'same', ONLY_BOT: 'value' },
      envUnset: ['REMOVE_ME'],
    },
  }),
}));

import { liveSessionEnvView } from '../src/core/session-env-host.js';
import type { DaemonSession } from '../src/core/types.js';

describe('live session environment reports the layers used by the launch', () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  afterEach(() => {
    Object.defineProperty(process, 'platform', platform);
    vi.unstubAllEnvs();
  });

  it.each([
    { label: 'ordinary', facts: {}, source: 'bot' },
    { label: 'CLI launch snapshot', facts: { cliLaunchSnapshot: {} }, source: 'global' },
    { label: 'Codex instance binding', facts: { cliInstanceBinding: {} }, source: 'global' },
  ])('attributes the shared value for a $label session', ({ facts, source }) => {
    const dir = mkdtempSync(join(tmpdir(), 'botmux-session-env-source-'));
    try {
      Object.defineProperty(process, 'platform', { value: 'linux' });
      const path = join(dir, 'config.json');
      writeFileSync(path, JSON.stringify({ sessionEnv: { set: { SHARED_KEY: 'same' } } }));
      vi.stubEnv('BOTMUX_GLOBAL_CONFIG_FILE', path);
      const session = {
        larkAppId: 'app_env_source',
        chatId: 'oc_fixture',
        session: { sessionId: 'sess-env-source', backendType: 'pty', ...facts },
        worker: { killed: false },
        localProcessAttestation: { backendType: 'pty', cliPid: fakePid, cliProcStart: 'fixture-start' },
      } as DaemonSession;
      const view = liveSessionEnvView(session, { maskAll: true });
      expect(view.ok && view.rows.find(row => row.key === 'SHARED_KEY'))
        .toMatchObject({ source, masked: true });
      expect(view.ok && view.rows.find(row => row.key === 'ONLY_BOT'))
        .toMatchObject({ source: source === 'bot' ? 'bot' : 'other' });
      expect(view.ok && view.rows.find(row => row.key === 'REMOVE_ME'))
        .toMatchObject({ drift: 'unset' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
