import { AsyncLocalStorage } from 'node:async_hooks';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

interface DurableConfigPathBinding {
  sourceDir: string;
  canonicalDir: string;
}

const activeBinding = new AsyncLocalStorage<DurableConfigPathBinding>();

/**
 * Resolve a path used inside a durable config mutation to the parent directory
 * whose identity was verified by the coordinator. Sidecars below that directory
 * follow the same binding; paths outside it are deliberately left untouched.
 */
export function resolveDurableConfigMutationPath(path: string): string {
  const binding = activeBinding.getStore();
  if (!binding) return path;
  const normalized = resolve(path);
  const suffix = relative(binding.sourceDir, normalized);
  if (suffix === '..' || suffix.startsWith(`..${sep}`) || isAbsolute(suffix)) return path;
  return join(binding.canonicalDir, suffix);
}

/** Bind both reads and atomic writes made by the mutation, including sidecars. */
export function runWithDurableConfigPathBinding<T>(
  path: string,
  canonicalPath: string,
  mutation: () => Promise<T>,
): Promise<T> {
  return activeBinding.run({
    sourceDir: dirname(resolve(path)),
    canonicalDir: dirname(canonicalPath),
  }, mutation);
}
