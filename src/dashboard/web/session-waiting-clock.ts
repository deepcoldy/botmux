import { useSyncExternalStore } from 'react';

const listeners = new Set<() => void>();
let timer: number | undefined;

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (timer === undefined && typeof window !== 'undefined') {
    timer = window.setInterval(() => {
      for (const notify of listeners) notify();
    }, 1000);
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && timer !== undefined) {
      window.clearInterval(timer);
      timer = undefined;
    }
  };
}

function noopSubscribe(): () => void {
  return () => {};
}

function secondSnapshot(): number {
  return Math.floor(Date.now() / 1000);
}

function disabledSnapshot(): number {
  return 0;
}

/** One shared clock for all mounted waiting rows; non-waiting rows never subscribe. */
export function useSessionWaitingNow(active: boolean): number | undefined {
  const seconds = useSyncExternalStore(
    active ? subscribe : noopSubscribe,
    active ? secondSnapshot : disabledSnapshot,
    disabledSnapshot,
  );
  return active ? seconds * 1000 : undefined;
}
