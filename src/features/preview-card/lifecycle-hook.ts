import { execFile } from 'node:child_process';
import { isAbsolute } from 'node:path';
import { promisify } from 'node:util';
import { logger } from '../../utils/logger.js';

const execute = promisify(execFile);

// Both hook paths are daemon configuration. Callback data travels only in argv.
export async function runPreviewHook(executable: string, args: string[]) {
  if (!isAbsolute(executable)) throw new Error('Preview hook must be an absolute executable path');
  await execute(executable, args, { shell: false, timeout: 10_000, maxBuffer: 64 * 1024 });
}

export function notifySessionClose(sessionId: string, reason: 'closed' | 'suspended',
  hook = process.env.BOTMUX_ON_SESSION_CLOSE_HOOK): void {
  if (!hook) return;
  void runPreviewHook(hook, [sessionId, reason]).catch(() => logger.warn('Preview session cleanup hook failed'));
}
