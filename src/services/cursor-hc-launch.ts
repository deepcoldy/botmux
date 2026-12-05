import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute } from 'node:path';

const CURSOR_HC_BUILDS = new Set(['2026.12.02-8b70b6c']);

export async function prepareCursorHcLaunch(input: {
  bin: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  unsetEnv?: readonly string[];
}): Promise<{ chatId: string } | undefined> {
  if (!isAbsolute(input.bin) || !isAbsolute(input.cwd)) return undefined;
  if (input.unsetEnv?.includes('HOME') || input.env.CURSOR_DATA_DIR?.trim()
    || input.env.XDG_DATA_HOME?.trim() || (input.env.HOME && input.env.HOME !== homedir())) return undefined;
  let executable: string;
  try { executable = realpathSync(input.bin); } catch { return undefined; }
  if (!['cursor-agent', 'agent'].includes(basename(executable))) return undefined;
  const supported = await new Promise<boolean>(resolve => {
    const child = execFile(input.bin, ['--version'], {
      cwd: input.cwd, env: { PATH: '/usr/bin:/bin' },
      encoding: 'utf8', timeout: 2_000, killSignal: 'SIGKILL', maxBuffer: 16 * 1024,
    }, (error, stdout) => resolve(!error && CURSOR_HC_BUILDS.has(stdout.trim())));
    child.stdin?.end();
  });
  if (!supported) return undefined;
  return { chatId: randomUUID() };
}
