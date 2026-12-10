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
  private waiters = new Set<(ok: boolean) => void>();

  getSnapshot = (): VersionSnapshot => this.snapshot;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  refresh(force = false): Promise<boolean> {
    const seq = ++this.requestSeq;
    // A newer request settles all waiting refreshes, even if a superseded
    // request hangs. Older responses cannot overwrite either consumer.
    const result = new Promise<boolean>(resolve => { this.waiters.add(resolve); });
    void this.read(seq, force);
    return result;
  }

  private async read(seq: number, force: boolean): Promise<void> {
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
    if (seq !== this.requestSeq) return;
    this.snapshot = {
      status: status ?? (this.snapshot.status ? {
        ...this.snapshot.status, readFailed: true, updateSupported: false, rollbackSupported: false,
      } : null),
      error,
    };
    const ok = status !== null && status.versionLookupOk !== false;
    // 先结算等待者：UI 监听器（顶部渲染）即使抛错也不能把 refresh() 调用方永久
    // 挂住。重构前 runBadgeCheck 的结算位于渲染 try/catch 之后仍会执行，这里
    // 必须保住同一条保证。
    for (const resolve of this.waiters) resolve(ok);
    this.waiters.clear();
    // 顶部与设置页共用本 store；单个监听器抛错不能阻断其它消费者的通知。
    for (const listener of this.listeners) {
      try {
        listener();
      } catch (error) {
        console.error('botmux dashboard version status listener failed', error);
      }
    }
  }
}

export const dashboardVersionStatus = new DashboardVersionStatus();
