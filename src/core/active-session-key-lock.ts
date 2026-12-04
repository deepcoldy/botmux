import type { DaemonSession } from './types.js';

const activeSessionKeyLocks = new WeakMap<
  Map<string, DaemonSession>,
  Map<string, Promise<void>>
>();

/** Serialize asynchronous ownership decisions for one registry key. Ordinary
 * bot turn admissions are intentionally concurrent, so a read/await/set helper
 * is not a CAS unless every contender shares this lock. */
export async function withActiveSessionKeyLock<T>(
  map: Map<string, DaemonSession>,
  key: string,
  action: () => Promise<T> | T,
): Promise<T> {
  let locks = activeSessionKeyLocks.get(map);
  if (!locks) {
    locks = new Map();
    activeSessionKeyLocks.set(map, locks);
  }
  const previous = locks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  const tail = previous.catch(() => { /* predecessor errors do not poison the lock */ }).then(() => hold);
  locks.set(key, tail);
  await previous.catch(() => { /* predecessor already reported its own error */ });
  try {
    return await action();
  } finally {
    release();
    if (locks.get(key) === tail) locks.delete(key);
  }
}
