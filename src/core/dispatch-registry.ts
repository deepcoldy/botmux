import { existsSync, readFileSync } from 'node:fs';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { withFileLock } from '../utils/file-lock.js';

export type DispatchRegistry = Record<string, unknown>;

export function readDispatchRegistry(path: string): DispatchRegistry {
  if (!existsSync(path)) return {};
  const parsed: unknown = JSON.parse(readFileSync(path, 'utf-8'));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('orchestrate-dispatch.json must contain an object');
  }
  return parsed as DispatchRegistry;
}

/**
 * Serialize a dispatch-registry read-modify-write across CLI processes.
 *
 * Atomic rename alone only prevents torn JSON; without the surrounding lock,
 * two dispatch commands can both read the same snapshot and the last rename
 * silently drops the other command's seed. Keep the mutation inside the lock
 * so report-back retains every concurrently-created thread.
 */
export async function updateDispatchRegistry(
  path: string,
  mutate: (registry: DispatchRegistry) => void | Promise<void>,
): Promise<void> {
  await withFileLock(path, async () => {
    const registry = readDispatchRegistry(path);
    await mutate(registry);
    atomicWriteFileSync(path, JSON.stringify(registry, null, 2));
  });
}

/**
 * The same lock and file as updateDispatchRegistry, for a mutation that has to
 * decide and write in one synchronous block. updateDispatchRegistry awaits its
 * callback, which lets other queued work run between a synchronous decision and
 * the write that depends on it; here the callback is synchronous and the write
 * follows it in the same block. A thrown error skips the write.
 */
export function updateDispatchRegistrySync<T>(
  path: string,
  mutate: (registry: DispatchRegistry) => T,
): Promise<T> {
  return withFileLock(path, () => {
    const registry = readDispatchRegistry(path);
    const result = mutate(registry);
    atomicWriteFileSync(path, JSON.stringify(registry, null, 2));
    return Promise.resolve(result);
  });
}

export async function recordDispatchRegistryEntry(
  path: string,
  seedId: string,
  entry: unknown,
): Promise<void> {
  await updateDispatchRegistry(path, registry => {
    const existing = registry[seedId];
    if (existing !== undefined) {
      if (JSON.stringify(existing) === JSON.stringify(entry)) return;
      throw new Error(`dispatch registry entry already exists for ${seedId}`);
    }
    registry[seedId] = entry;
  });
}
