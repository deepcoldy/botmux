/** Host-owned transport identity prevents writing ACP frames into a surviving native TUI. */
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { atomicWriteFileSync } from '../utils/atomic-write.js';

export type DoubaoTransport = 'terminal' | 'acp';

/** Resolve only this bot's explicit opt-in; never inherit another bot's transport. */
export function doubaoTransport(env: Readonly<Record<string, string>> | undefined): DoubaoTransport {
  const value = env?.DOUBAO_BOTMUX_TRANSPORT;
  if (value === undefined || value === 'terminal') return 'terminal';
  if (value === 'acp') return 'acp';
  throw new Error('DOUBAO_BOTMUX_TRANSPORT must be terminal or acp');
}

/** A topic keeps its native transport across cold restarts too. Although both
 * modes can open the same native Doubao conversation, a live terminal pane and
 * a live ACP runner have incompatible stdin/stdout protocols and must never be
 * reattached as one another. Manual native resume remains available through
 * `doubao --resume <id>` outside Botmux. */
export function verifyDoubaoTransport(opts: {
  dataDir: string;
  sessionId: string;
  transport: DoubaoTransport;
  reattach: boolean;
  nativeSessionId?: string;
}): void {
  const path = join(opts.dataDir, 'doubao-transport', `${encodeURIComponent(opts.sessionId)}.txt`);
  if (opts.reattach || opts.nativeSessionId || existsSync(path)) {
    const stored = existsSync(path) ? readFileSync(path, 'utf8').trim() : 'terminal';
    if (stored !== opts.transport) {
      throw new Error('Doubao transport differs from the surviving session; restore its transport setting or start a new session.');
    }
    return;
  }
  mkdirSync(dirname(path), { recursive: true });
  atomicWriteFileSync(path, opts.transport + '\n', { mode: 0o600 });
}
