import { vi } from 'vitest';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** Two independent, real rollout stores. Only the second belongs to the Bot. */
export async function codexAdoptHomes() {
  const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = await vi.importActual<typeof import('node:fs')>('node:fs');
  const root = mkdtempSync(join(tmpdir(), 'codex-adopt-'));
  const previous = process.env.CODEX_HOME;
  function store(name: string, id: string) {
    const home = join(root, name);
    const dir = join(home, 'sessions', '2026', '12', '01');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, `rollout-${id}.jsonl`), [
      { type: 'session_meta', payload: { id, cwd: home } },
      { type: 'event_msg', payload: { type: 'user_message', message: name } },
    ].map(row => JSON.stringify(row)).join('\n') + '\n');
    return { home, id };
  }
  const daemon = store('daemon', '019ebfca-4b59-7131-a924-440904afaff1');
  const bot = store('bot', '019ebfca-4b59-7131-a924-440904afaff2');
  process.env.CODEX_HOME = daemon.home;
  return { daemon, bot, cleanup() {
    if (previous === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previous;
    rmSync(root, { recursive: true, force: true });
  } };
}
