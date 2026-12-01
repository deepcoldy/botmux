import { once } from 'node:events';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { spawnTsScript } from './helpers/ts-runner.js';

let home: string;
let inventory: string;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'botmux-headless-list-'));
  inventory = join(home, 'headless-sessions');
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

async function list(args: string[]) {
  const child = spawnTsScript('src/cli.ts', ['headless', 'list', ...args], {
    env: { ...process.env, HOME: home, USERPROFILE: home, SESSION_DATA_DIR: home }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '', stderr = '';
  child.stdout!.on('data', chunk => { stdout += chunk.toString(); });
  child.stderr!.on('data', chunk => { stderr += chunk.toString(); });
  const [code] = await once(child, 'close');
  return { code, stdout, stderr };
}

it('distinguishes a nonexistent inventory from a directory read failure', async () => {
  const empty = await list(['--json']);
  expect(empty.code).toBe(0);
  expect(JSON.parse(empty.stdout)).toEqual({ ok: true, sessions: [] });
  writeFileSync(inventory, 'broken storage layout');
  const failed = await list(['--json']);
  expect(failed.code).toBe(1);
  expect(JSON.parse(failed.stdout)).toEqual({ ok: false, error: 'headless_inventory_unavailable', sessions: [] });
}, 30_000);

it('preserves healthy sessions when an existing record is corrupt, including in text output', async () => {
  mkdirSync(inventory);
  const good = 'hl_healthy123';
  const corrupt = 'hl_corrupt123';
  writeFileSync(join(inventory, good + '.json'), JSON.stringify({
    schemaVersion: 1, id: good, sessionId: 'session-healthy', larkAppId: 'cli_a',
    title: 'working', createdAt: '2026-01-01', updatedAt: '2026-01-01',
  }));
  writeFileSync(join(inventory, corrupt + '.json'), '{"lost":');
  const partial = await list(['--json']);
  expect(partial.code).toBe(1);
  expect(JSON.parse(partial.stdout)).toMatchObject({ ok: false, error: 'headless_inventory_partial', sessions: [{ id: good }] });
  const text = await list([]);
  expect(text.code).toBe(1);
  expect(text.stdout).toContain(good);
  expect(text.stderr).toContain('incomplete');
  expect(partial.stdout + text.stderr).not.toContain(corrupt);
}, 30_000);

it('only reports incomplete rows attributable to a selected bot', async () => {
  mkdirSync(inventory);
  const good = 'hl_healthy123';
  writeFileSync(join(inventory, good + '.json'), JSON.stringify({
    schemaVersion: 1, id: good, sessionId: 'session-healthy', larkAppId: 'cli_a',
    title: 'visible', createdAt: '2026-01-01', updatedAt: '2026-01-01',
  }));
  writeFileSync(join(inventory, 'hl_badshape123.json'), JSON.stringify({ larkAppId: 'cli_b' }));
  writeFileSync(join(inventory, 'hl_noowner123.json'), '{');
  writeFileSync(join(inventory, 'unrelated.json'), 'not a session');
  const first = await list(['--bot', 'cli_a', '--json']);
  expect(first.code).toBe(0);
  expect(JSON.parse(first.stdout)).toMatchObject({ ok: true, sessions: [{ id: good }] });
  const second = await list(['--bot', 'cli_b', '--json']);
  expect(second.code).toBe(1);
  expect(JSON.parse(second.stdout)).toEqual({ ok: false, error: 'headless_inventory_partial', sessions: [] });
  expect(first.stdout + second.stdout).not.toMatch(/hl_badshape123|hl_noowner123/);
}, 30_000);
