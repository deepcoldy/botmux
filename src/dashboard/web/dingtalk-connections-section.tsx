import { useEffect, useSyncExternalStore } from 'react';
import { dingtalkStore, type DingtalkStore } from './dingtalk-store.js';

/** Overview and config use the same epoch-fenced cache and in-flight list. */
export function useDingtalkConnections(client: DingtalkStore = dingtalkStore) {
  const snapshot = useSyncExternalStore(client.subscribe, client.snapshot, client.snapshot);
  useEffect(() => {
    if (!snapshot.enabled) return;
    // Roster sync may already have completed the initial read before this
    // page mounts. Reuse that snapshot, rather than issuing a second read.
    if (client.snapshot().loading) void client.refresh();
    const timer = setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      if (!client.snapshot().pending.size) void client.refresh();
    }, 5000);
    return () => clearInterval(timer);
  }, [client, snapshot.enabled]);
  return { ...snapshot, onRefresh: client.refresh, onAction: client.action };
}
