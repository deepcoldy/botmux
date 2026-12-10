import { hasDashboardVersionData } from './update-action.js';

interface VersionData extends Record<string, unknown> {
  current: string;
  latest: string | null;
  behind: boolean;
  readFailed?: boolean;
}

interface VersionSnapshot {
  status: VersionData | null;
  error: string | null;
}

/** One status snapshot for the shell and settings, ordered by request start. */
class DashboardVersionStatus {
  private snapshot: VersionSnapshot = { status: null, error: null };
  private requestSeq = 0;
  private listeners = new Set<() => void>();

  getSnapshot = (): VersionSnapshot => this.snapshot;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  /**
   * Runs one status read and resolves with its own outcome when that read
   * settles. State writes are still generation-guarded (only the newest request
   * commits a snapshot), but the promise is per-call: an earlier successful
   * caller must not stay pending behind a newer request that never returns
   * (the settings update-tail awaits this, so a hung later refresh would wedge
   * its restart confirmation).
   */
  refresh(force = false): Promise<boolean> {
    const seq = ++this.requestSeq;
    return this.read(seq, force);
  }

  private async read(seq: number, force: boolean): Promise<boolean> {
    let status: VersionData | null = null;
    let error: string | null = null;
    try {
      const response = await fetch(`/api/update/status${force ? '?refresh=1' : ''}`, { cache: 'no-store' });
      const body = await response.json().catch(() => null);
      if (!response.ok) {
        error = [body?.error, body?.detail].find(
          (value: unknown): value is string => typeof value === 'string' && value.trim().length > 0,
        ) ?? `HTTP ${response.status}`;
      } else if (!hasDashboardVersionData(body)) {
        error = 'update.invalidStatusResponse';
      } else {
        status = { ...body, readFailed: false } as VersionData;
      }
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
    const ok = status !== null && status.versionLookupOk !== false;
    // A superseded response must not overwrite the newest snapshot, but its own
    // caller still gets its result below.
    if (seq === this.requestSeq) {
      this.snapshot = {
        status: status ?? (this.snapshot.status ? {
          ...this.snapshot.status, readFailed: true, updateSupported: false, rollbackSupported: false,
        } : null),
        error,
      };
      // 单个监听器抛错不能阻断其它消费者（顶部与设置页共用本 store）。
      for (const listener of this.listeners) {
        try {
          listener();
        } catch (listenerError) {
          console.error('botmux dashboard version status listener failed', listenerError);
        }
      }
    }
    return ok;
  }
}

export const dashboardVersionStatus = new DashboardVersionStatus();
