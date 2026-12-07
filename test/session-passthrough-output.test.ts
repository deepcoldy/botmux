import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { expect, it } from 'vitest';
import { spawnTsScript } from './helpers/ts-runner.js';

it('preserves the complete headless inventory and exit status through session list', async () => {
  const home = mkdtempSync(join(tmpdir(), 'botmux-session-output-'));
  const inventory = join(home, 'headless-sessions');
  mkdirSync(inventory);
  try {
    for (let i = 0; i < 1200; i++) {
      const id = 'hl_' + i.toString().padStart(12, '0');
      writeFileSync(join(inventory, id + '.json'), JSON.stringify({
        id, schemaVersion: 1, sessionId: 's-' + i, larkAppId: 'cli_fixture',
        title: '项目工作记录 '.repeat(50) + i, createdAt: '2026-01-01', updatedAt: '2026-01-01',
      }));
    }
    const read = async (args: string[]) => {
      const child = spawnTsScript('src/cli.ts', args, {
        // The alias launches the same CLI in a second process. Source checkouts need
        // the TS loader in that process as well as in the outer test invocation.
        env: { ...process.env, NODE_OPTIONS: [process.env.NODE_OPTIONS, '--import=tsx'].filter(Boolean).join(' '),
          HOME: home, USERPROFILE: home, SESSION_DATA_DIR: home },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const chunks: Buffer[] = [];
      child.stdout!.on('data', chunk => chunks.push(Buffer.from(chunk)));
      let stderr = '';
      child.stderr!.on('data', chunk => { stderr += chunk.toString(); });
      const [code] = await once(child, 'close');
      return { code, stdout: Buffer.concat(chunks), stderr };
    };
    const direct = await read(['headless', 'list', '--json']);
    expect(direct.code).toBe(0);
    expect(direct.stdout.length).toBeGreaterThan(1024 * 1024);
    expect(JSON.parse(direct.stdout.toString()).sessions).toHaveLength(1200);
    const viaSession = await read(['session', 'list', '--json']);
    expect(viaSession.code, viaSession.stderr).toBe(0);
    expect(viaSession.stdout.equals(direct.stdout)).toBe(true);
    const directBad = await read(['headless', 'result', '--unknown-option']);
    const bad = await read(['session', 'result', '--unknown-option']);
    expect(bad.code).toBe(2);
    expect(bad.stderr).toContain('--unknown-option');
    expect(bad.stderr).toBe(directBad.stderr);
    expect(bad.stdout.length).toBe(0);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}, 60_000);
