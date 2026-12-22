import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { bytedcliHomeFor } from '../src/services/bytedcli-auth.js';
import { queryTriggerUserAuthStatus } from '../src/services/trigger-user-auth-status.js';

describe.skipIf(process.platform === 'win32')('cancelling a real provider status subprocess', () => {
  it('terminates its own provider process and preserves the person’s login directory', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'auth-read-cancel-'));
    const openId = 'ou_read_cancel_person';
    const home = bytedcliHomeFor(openId), pidFile = join(home, 'provider.pid');
    mkdirSync(home, { recursive: true });
    writeFileSync(join(dir, 'bytedcli'), '#!/bin/sh\nprintf "%s" "$$" > "$HOME/provider.pid"\nexec /bin/sleep 60\n', { mode: 0o755 });
    const oldPath = process.env.PATH; process.env.PATH = dir;
    const controller = new AbortController();
    let pid = 0, settled = false;
    const outcome = queryTriggerUserAuthStatus({ appId: 'cli_cancel_probe', brand: 'feishu', openId, signal: controller.signal })
      .then(value => { settled = true; return { value }; }, error => { settled = true; return { error }; });
    try {
      await vi.waitFor(() => expect(existsSync(pidFile)).toBe(true));
      pid = Number(readFileSync(pidFile, 'utf8'));
      controller.abort();
      await vi.waitFor(() => expect(settled).toBe(true), { timeout: 1500 });
      expect(await outcome).toMatchObject({ error: { name: 'AbortError' } });
      await vi.waitFor(() => {
        let live = true;
        try { process.kill(pid, 0); } catch { live = false; }
        expect(live).toBe(false);
      }, { timeout: 5_000, interval: 50 });
      expect(existsSync(home)).toBe(true);
    } finally {
      controller.abort();
      if (pid) { try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ } }
      await outcome;
      if (oldPath === undefined) delete process.env.PATH; else process.env.PATH = oldPath;
      rmSync(home, { recursive: true, force: true }); rmSync(dir, { recursive: true, force: true });
    }
  });
});
