import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { GatewayTrustedTurnIdentity } from './gateway.js';
import { atomicWriteFileSync } from '../../../utils/atomic-write.js';
import { hostResultDeliveryId } from './result-egress-policy.js';

export const BLIND_PROGRAM_CAPABILITY = 'data_mcp_blind_program_v1';
export const BLIND_PROGRAM_DELIVERY_ID = /^host_program_[a-f0-9]{64}$/;

function marker(dataDir: string, sessionId: string, identity: GatewayTrustedTurnIdentity): string {
  const binding = hostResultDeliveryId({ dataDir, sessionId, identity, pluginId:'data-mcp',
    originalDeliveryId:'blind-program-status-v1' });
  return join(dataDir, 'mcp-blind-program-status', binding + '.json');
}

function owned(path: string, kind: 'file' | 'directory'): void {
  const stat = lstatSync(path);
  if (!(kind === 'file' ? stat.isFile() && stat.nlink === 1 : stat.isDirectory())
    || stat.mode & 0o077 || stat.uid !== process.getuid?.()) {
    throw new Error('invalid_blind_program_status');
  }
}

/** The flag represents admission, never execution progress. It survives a
 * worker replacement and an older task's eventual handoff never mutates it. */
export function readBlindProgramTurn(dataDir: string, sessionId: string, identity: GatewayTrustedTurnIdentity): string | undefined {
  let fd: number | undefined;
  try {
    owned(join(dataDir, 'mcp-blind-program-status'), 'directory');
    const path = marker(dataDir, sessionId, identity);
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.mode & 0o077 || stat.uid !== process.getuid?.() || stat.size > 8192) {
      throw new Error('invalid_blind_program_status');
    }
    const turn = JSON.parse(readFileSync(fd, 'utf8'));
    if (typeof turn !== 'string' || !/^[A-Za-z0-9._:-]{1,200}$/.test(turn)) throw new Error('invalid_blind_program_status');
    return turn;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  } finally { if (fd !== undefined) closeSync(fd); }
}

export function recordBlindProgramTurn(dataDir: string, sessionId: string, identity: GatewayTrustedTurnIdentity): void {
  const path = marker(dataDir, sessionId, identity);
  mkdirSync(dirname(path), { recursive:true, mode:0o700 });
  owned(dirname(path), 'directory');
  atomicWriteFileSync(path, JSON.stringify(identity.turnId), {mode:0o600});
}

export function clearBlindProgramTurn(dataDir: string, sessionId: string, identity: GatewayTrustedTurnIdentity): void {
  const path = marker(dataDir, sessionId, identity);
  try { owned(dirname(path), 'directory'); unlinkSync(path); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}
