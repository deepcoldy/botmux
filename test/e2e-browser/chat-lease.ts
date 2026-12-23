/**
 * Chat leases: lanes run concurrently in one process, but some Feishu state is
 * shared across them.
 *
 * - A bot's private-chat mode (`/reply-mode chat|topic|group` in the DM) is
 *   per bot, not per DM. Ordinary DM cases hold `dm:<bot>` shared; a case that
 *   switches the mode holds it exclusively, so no other lane talks to that bot
 *   in a mode it does not expect.
 * - A group chat is held exclusively for the whole case: group modes are per
 *   group, and the no-reply assertions break if another case talks there.
 *
 * Leases are writer-preferring (a waiting exclusive holder stops new shared
 * holders) and FIFO, so a mode case waits for the DM cases already running and
 * then runs before later ones. A lease is bound to the page that took it and
 * released when that page closes, which every case teardown does.
 */
import type { Page } from 'playwright';

export type LeaseMode = 'shared' | 'exclusive';

interface Waiter {
  mode: LeaseMode;
  grant: () => void;
}

interface LeaseState {
  readers: number;
  writer: boolean;
  queue: Waiter[];
}

const leases = new Map<string, LeaseState>();

function stateFor(key: string): LeaseState {
  let state = leases.get(key);
  if (!state) {
    state = { readers: 0, writer: false, queue: [] };
    leases.set(key, state);
  }
  return state;
}

function pump(state: LeaseState): void {
  while (state.queue.length > 0) {
    const head = state.queue[0];
    if (head.mode === 'exclusive') {
      if (state.writer || state.readers > 0) return;
      state.queue.shift();
      state.writer = true;
      head.grant();
      return;
    }
    if (state.writer) return;
    state.queue.shift();
    state.readers += 1;
    head.grant();
  }
}

// Longer than any single case, so a wait only times out when a holder leaked.
const LEASE_TIMEOUT_MS = 25 * 60_000;

/** Acquire `key` and resolve with its release function. */
export function acquireLease(
  key: string,
  mode: LeaseMode,
  timeoutMs = LEASE_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<() => void> {
  signal?.throwIfAborted();
  const state = stateFor(key);
  return new Promise((resolve, reject) => {
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      if (mode === 'exclusive') state.writer = false;
      else state.readers -= 1;
      pump(state);
    };
    const waiter: Waiter = {
      mode,
      grant: () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', abort);
        resolve(release);
      },
    };
    const cancel = (error: unknown) => {
      const index = state.queue.indexOf(waiter);
      if (index < 0) return;
      state.queue.splice(index, 1);
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      pump(state);
      reject(error);
    };
    const abort = () => cancel(signal?.reason);
    const timer = setTimeout(() => cancel(new Error(`Timed out after ${timeoutMs}ms waiting for ${mode} chat lease ${key}`)), timeoutMs);
    signal?.addEventListener('abort', abort, { once: true });
    state.queue.push(waiter);
    pump(state);
  });
}

const pageLeases = new WeakMap<Page, Map<string, Promise<void>>>();

/** Await the same pending acquisition on repeated calls. A closed page cancels
 * its waiter immediately, so it cannot starve another lane for 25 minutes. */
export function holdLeaseForPage(page: Page, key: string, mode: LeaseMode): Promise<void> {
  if (page.isClosed()) return Promise.reject(new Error('Cannot acquire a chat lease for a closed page'));
  const held = pageLeases.get(page) ?? new Map<string, Promise<void>>();
  pageLeases.set(page, held);
  const existing = held.get(key);
  if (existing) return existing;
  const controller = new AbortController();
  const close = () => controller.abort(new Error('Page closed while waiting for a chat lease'));
  page.once('close', close);
  const acquisition = acquireLease(key, mode, LEASE_TIMEOUT_MS, controller.signal).then(release => {
    page.removeListener?.('close', close);
    if (page.isClosed()) {
      release();
      throw new Error('Page closed while acquiring a chat lease');
    }
    page.once('close', release);
  }).catch(error => {
    // A timeout (page still open) leaves the once-close listener attached; drop
    // it so a long-lived page does not accumulate dead waiters. A close-driven
    // abort already auto-removed the once listener; this remove is then a no-op.
    page.removeListener?.('close', close);
    held.delete(key);
    throw error;
  });
  held.set(key, acquisition);
  return acquisition;
}

export function dmLeaseKey(botName: string): string {
  return `dm:${botName}`;
}

export function chatLeaseKey(chatName: string): string {
  return `chat:${chatName}`;
}
