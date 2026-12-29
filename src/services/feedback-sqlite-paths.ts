import { lstatSync, mkdirSync, realpathSync, statSync } from 'node:fs';
import { join } from 'node:path';

/** 打开反馈库前规范化目录，拒绝主库和伴随文件中的软链及非普通文件。 */
export function resolveSafeFeedbackPaths(
  dataDir: string,
  database: 'botmux-feedback.sqlite' | 'feedback-extensions.sqlite',
): { dataDir: string; dbPath: string } {
  if (typeof dataDir !== 'string' || !dataDir.trim() || dataDir.includes('\0')) {
    throw new Error('skill_feedback_unsafe_path');
  }
  try {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code !== 'EEXIST' && code !== 'ENOENT' && code !== 'ENOTDIR') throw error;
  }
  let dirStat;
  try {
    dirStat = statSync(dataDir);
  } catch {
    throw new Error('skill_feedback_unsafe_path');
  }
  if (!dirStat.isDirectory()) {
    throw new Error('skill_feedback_unsafe_path');
  }
  const resolvedDir = realpathSync(dataDir);
  const dbPath = join(resolvedDir, database);
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    const candidate = `${dbPath}${suffix}`;
    try {
      const st = lstatSync(candidate);
      if (st.isSymbolicLink() || !st.isFile()) {
        throw new Error('skill_feedback_unsafe_path');
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') continue;
      throw error;
    }
  }
  return { dataDir: resolvedDir, dbPath };
}
