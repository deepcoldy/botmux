import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { atomicWriteFileSync } from '../utils/atomic-write.js';

export interface TakeoverResource {
  type: 'image' | 'file' | 'video';
  key: string;
  name: string;
  messageId?: string;
  fallbackMessageIds?: string[];
}
export interface TakeoverAttachmentInput {
  appId: string;
  sessionKey: string;
  messageId: string;
  expiresAtMs: number;
  resources: readonly TakeoverResource[];
}
export type TakeoverDownload = (resource: TakeoverResource, path: string, signal: AbortSignal) => Promise<void>;

/** Separate from ordinary turn attachments: the queue, not Session, owns these
 * bytes. No provider key/name is ever used as a local path component. */
export class TakeoverAttachments {
  private readonly inFlight = new Map<string, { expiresAtMs: number; abort: AbortController }>();
  constructor(private readonly root: string, private readonly now = Date.now) {}

  private directory(input: Pick<TakeoverAttachmentInput, 'appId' | 'sessionKey' | 'messageId'>): string {
    return join(this.root, createHash('sha256').update(JSON.stringify([
      input.appId, input.sessionKey, input.messageId,
    ])).digest('hex'));
  }

  async retain(input: TakeoverAttachmentInput, download: TakeoverDownload): Promise<void> {
    const directory = this.directory(input);
    if (!input.resources.length || this.now() >= input.expiresAtMs || this.inFlight.has(directory)) return;
    const lifetime = new AbortController();
    this.inFlight.set(directory, { expiresAtMs: input.expiresAtMs, abort: lifetime });
    try {
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      atomicWriteFileSync(join(directory, 'expiry.json'), JSON.stringify({ expiresAtMs: input.expiresAtMs }),
        { mode: 0o600, durable: true, followTargetSymlink: false });
      for (let i = 0; i < input.resources.length; i++) {
        if (lifetime.signal.aborted || this.now() >= input.expiresAtMs) break;
        const target = join(directory, `${i}.bin`);
        try { if (lstatSync(target).isFile()) continue; } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
        const temporary = join(directory, `${i}.${randomUUID()}.partial`);
        const abort = new AbortController();
        const signal = AbortSignal.any([abort.signal, lifetime.signal]);
        const timeout = setTimeout(() => abort.abort(), Math.min(30_000, input.expiresAtMs - this.now()));
        timeout.unref?.();
        try {
          await download(input.resources[i], temporary, signal);
          if (!signal.aborted && this.now() < input.expiresAtMs) renameSync(temporary, target);
        } finally {
          clearTimeout(timeout);
          rmSync(temporary, { force: true });
        }
      }
    } finally {
      this.inFlight.delete(directory);
      if (lifetime.signal.aborted || this.now() >= input.expiresAtMs) rmSync(directory, { recursive: true, force: true });
    }
  }

  /** Failed downloads remain visibly incomplete and are retried by maintenance.
   * No local path or original filename is included in a status response. */
  complete(input: TakeoverAttachmentInput): boolean {
    if (this.now() >= input.expiresAtMs) return false;
    return input.resources.every((_resource, i) => {
      try { return lstatSync(join(this.directory(input), `${i}.bin`)).isFile(); } catch { return false; }
    });
  }

  expire(): void {
    let entries;
    try { entries = readdirSync(this.root, { withFileTypes: true }); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    let failed = false;
    for (const entry of entries) {
      if (!entry.isDirectory() || !/^[a-f0-9]{64}$/.test(entry.name)) continue;
      const directory = join(this.root, entry.name);
      const active = this.inFlight.get(directory);
      try {
        // A live owner knows the immutable retention time even if the staged
        // download never settles. Revoke publication and remove the named
        // bytes now; keep its in-flight exclusion until the callback unwinds.
        if (active) {
          if (this.now() >= active.expiresAtMs) {
            active.abort.abort();
            rmSync(directory, { recursive: true, force: true });
          }
          continue;
        }
        const record: unknown = JSON.parse(readFileSync(join(directory, 'expiry.json'), 'utf8'));
        const expiresAtMs = (record as { expiresAtMs?: unknown })?.expiresAtMs;
        if (typeof expiresAtMs !== 'number' || !Number.isSafeInteger(expiresAtMs)) throw new Error('Invalid takeover attachment expiry');
        if (this.now() >= expiresAtMs) rmSync(directory, { recursive: true, force: true });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
          // A crash before the durable marker can leave an empty directory.
          // Never recursively delete data whose retention window is unknown.
          try { rmdirSync(directory); continue; } catch { /* Report and continue other duties. */ }
        }
        failed = true;
      }
    }
    if (failed) throw new Error('takeover_attachment_expiry_failed');
  }
}
