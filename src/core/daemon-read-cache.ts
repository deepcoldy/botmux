type Entry = {
  generation: string;
  expiresAt: number;
  promise: Promise<unknown>;
};

/** Short-lived, single-flight cache for idempotent daemon JSON reads. Callers
 * choose the route; fetchDaemonIpc invalidates the port after every mutation. */
export function createDaemonIpcReadCache(io: { now?: () => number; ttlMs?: number } = {}) {
  const now = io.now ?? Date.now;
  const ttlMs = io.ttlMs ?? 1_000;
  const entries = new Map<string, Entry>();
  const keyOf = (port: number, path: string) => `${port}:${path}`;

  return {
    read<T>(port: number, path: string, generation: string, load: () => Promise<T>): Promise<T> {
      const key = keyOf(port, path);
      const cached = entries.get(key);
      if (cached?.generation === generation && (cached.expiresAt === Infinity || now() < cached.expiresAt)) {
        return cached.promise as Promise<T>;
      }
      const entry: Entry = { generation, expiresAt: Infinity, promise: Promise.resolve(undefined) };
      entry.promise = Promise.resolve().then(load).then(value => {
        entry.expiresAt = now() + ttlMs;
        return value;
      }, error => {
        if (entries.get(key) === entry) entries.delete(key);
        throw error;
      });
      entries.set(key, entry);
      return entry.promise as Promise<T>;
    },
    invalidatePort(port: number): void {
      const prefix = `${port}:`;
      for (const key of entries.keys()) if (key.startsWith(prefix)) entries.delete(key);
    },
  };
}

export const daemonIpcReadCache = createDaemonIpcReadCache();
