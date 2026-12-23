import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { CLAUDE_NATIVE_WAKE_MARKER } from '../services/claude-native-wake.js';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { logger } from '../utils/logger.js';

// Installed as a session-scoped Claude Mod. prompt.submit exposes the engine's
// immutable origin before classic hooks execute. A marker names only that
// invocation; the corresponding transcript is still validated by the worker.
const REGISTER = `
let sequence = 0;
let owner;
let envWork = Promise.resolve();

function updateEnv(work) {
  envWork = envWork.then(work).catch(() => {});
  return envWork;
}

export function register(on) {
  on('prompt.submit', async ($, event, next) => {
    const submission = ++sequence;
    const wake = event.origin.kind === 'task-notification' && event.turnId === undefined
      && event.text.trimStart().startsWith('<task-notification>');
    await updateEnv(async () => {
      // Don't carry an earlier wake's marker into another submission. The
      // classic hook also requires equality with its own native prompt ID.
      if (owner !== undefined) {
        const result = await $.env.set('${CLAUDE_NATIVE_WAKE_MARKER}', undefined);
        if (result.deny) return;
        owner = undefined;
      }
      if (!wake || submission !== sequence) return;
      const { promptId } = await $.session.info();
      if (!promptId || submission !== sequence) return;
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(event.text));
      const current = await $.session.info();
      if (submission !== sequence || current.promptId !== promptId) return;
      const fingerprint = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
      const result = await $.env.set('${CLAUDE_NATIVE_WAKE_MARKER}', promptId + ':' + fingerprint);
      if (!result.deny) owner = submission;
    });
    try {
      return await next(event);
    } finally {
      await updateEnv(async () => {
        if (owner !== submission) return;
        const result = await $.env.set('${CLAUDE_NATIVE_WAKE_MARKER}', undefined);
        if (!result.deny) owner = undefined;
      });
    }
  });
}
`;

/** The dedicated subdirectory is visible through the existing read-only
 * claude-plugin mount, including in sandboxed sessions. */
export function ensureClaudeWakeMod(pluginDir: string): string | undefined {
  const root = join(pluginDir, 'native-wake');
  try {
    mkdirSync(join(root, '.claude-plugin'), { recursive: true });
    mkdirSync(join(root, 'hooks'), { recursive: true });
    for (const [file, content] of [
      ['.claude-plugin/plugin.json', JSON.stringify({ name: 'botmux-native-wake', version: '1.0.0' }) + '\n'],
      ['hooks/hooks.json', JSON.stringify({ modules: ['./register.js'] }) + '\n'],
      ['hooks/register.js', REGISTER],
    ] as const) {
      const path = join(root, file);
      let current: string | undefined;
      try { current = readFileSync(path, 'utf8'); } catch { /* install below */ }
      if (current !== content) atomicWriteFileSync(path, content, { followTargetSymlink: false });
    }
    return root;
  } catch (error) {
    logger.warn(`[hooks] Claude native wake Mod unavailable: ${String(error)}`);
    return undefined;
  }
}
