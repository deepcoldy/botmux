import { statSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';

export interface RuntimeFileHealth { status: 'healthy' | 'missing'; paths: string[] }
export function inspectRuntimeFiles(entry: string): RuntimeFileHealth {
  const source = /^index-supervisor\.(js|ts)$/.exec(basename(entry));
  const paths = source
    ? ['cli', 'index-supervisor', 'index-daemon', 'worker', 'worker-ipc-preload'].map(name => join(dirname(entry), name + '.' + source[1]))
    : [entry];
  const missing = paths.filter(path => { try { return !statSync(path).isFile(); } catch { return true; } });
  return { status: missing.length ? 'missing' : 'healthy', paths: missing };
}

export function watchRuntimeFiles(options: { entry: string; intervalMs?: number; onChange: (health: RuntimeFileHealth) => void }): { stop(): void } {
  let previous = JSON.stringify(inspectRuntimeFiles(options.entry));
  const timer = setInterval(() => {
    const health = inspectRuntimeFiles(options.entry);
    const current = JSON.stringify(health);
    if (previous !== current) { previous = current; options.onChange(health); }
  }, options.intervalMs ?? 30_000);
  timer.unref();
  return { stop: () => clearInterval(timer) };
}
