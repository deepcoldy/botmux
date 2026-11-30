import { spawn } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { atomicWriteFileSync } from '../utils/atomic-write.js';
import { doubaoExportAnswer, doubaoExportFrontier } from './doubao-transcript.js';
import type { CodexPendingTurn } from './codex-bridge-queue.js';

// A terminal-less log cannot disambiguate a late final from the next turn's
// final. Once export owns a native log, keep it as its only terminal source,
// including after reattach. This is NOT a delivered marker: publication still
// uses the existing queue, output journal and daemon delivery deduper.
function modePath(dataDir: string, path: string): string {
  return join(dataDir, 'doubao-export', createHash('sha256').update(path).digest('hex'));
}

export function doubaoExportOwnsTerminals(dataDir: string, path: string): boolean {
  return existsSync(modePath(dataDir, path));
}

export function commitDoubaoExportMode(dataDir: string, path: string): void {
  const marker = modePath(dataDir, path);
  mkdirSync(join(dataDir, 'doubao-export'), { recursive: true });
  atomicWriteFileSync(marker, 'export-only\n', { mode: 0o600, durable: true, followTargetSymlink: false });
}

export function exportDoubaoSession(bin: string, sessionId: string, options: {
  cwd?: string; env?: NodeJS.ProcessEnv;
}): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let directory: string | undefined;
    let inputFd: number | undefined;
    let outputFd: number | undefined;
    let outputPath: string | undefined;
    let child: ReturnType<typeof spawn> | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let settled = false;
    let stderrBytes = 0;
    const cleanup = () => {
      if (directory) { try { rmSync(directory, { recursive: true, force: true }); } catch { } }
    };
    const finish = (error?: Error, value?: unknown) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      child?.stderr?.destroy();
      cleanup();
      if (error) reject(error); else resolve(value);
    };
    const abort = () => {
      if (settled) return;
      if (child?.pid) {
        try {
          if (process.platform !== 'win32') process.kill(-child.pid, 'SIGKILL');
          else child.kill('SIGKILL');
        } catch { try { child.kill('SIGKILL'); } catch { } }
      }
      // A descendant may keep the pipe open after its launcher exits. The
      // deadline settles this read independently of stdio close.
      finish(new Error('doubao_export_unavailable'));
    };
    try {
      // Node's default child stdin is a socket, which the native CLI rejects
      // even for --export. An empty regular file supplies no task input.
      directory = mkdtempSync(join(tmpdir(), 'botmux-doubao-export-'));
      inputFd = openSync(join(directory, 'stdin'), 'wx+', 0o600);
      // Capture stdout in a regular file rather than a pipe: on some Node
      // releases a child that writes a large (>128KiB) JSON snapshot and exits
      // immediately can leave the pipe reader with only the first pipe buffer,
      // so a valid multi-turn export would parse as truncated. File output is
      // complete when the process exits and is bounded by the same 4MiB cap.
      outputPath = join(directory, 'export.json');
      outputFd = openSync(outputPath, 'wx', 0o600);
      child = spawn(bin, ['--export', sessionId], {
        ...options, detached: process.platform !== 'win32',
        stdio: [inputFd, outputFd, 'pipe'], windowsHide: true
      });
      closeSync(inputFd); inputFd = undefined;
      closeSync(outputFd); outputFd = undefined;
      child.stderr?.on('data', (chunk: Buffer) => {
        if (settled) return;
        stderrBytes += chunk.length;
        if (stderrBytes > 4 * 1024 * 1024) abort();
      });
      child.once('error', abort);
      child.once('close', (code, signal) => {
        if (settled) return;
        if (code !== 0 || signal || child?.killed) { finish(new Error('doubao_export_unavailable')); return; }
        let raw: Buffer;
        try {
          if (stderrBytes > 4 * 1024 * 1024 || statSync(outputPath!).size > 4 * 1024 * 1024) {
            finish(new Error('doubao_export_unavailable')); return;
          }
          raw = readFileSync(outputPath!);
        } catch { finish(new Error('doubao_export_unavailable')); return; }
        try { finish(undefined, JSON.parse(raw.toString('utf8'))); }
        catch { finish(new Error('doubao_export_invalid')); }
      });
      timer = setTimeout(abort, 8_000);
    } catch {
      if (inputFd !== undefined) { try { closeSync(inputFd); } catch { } }
      if (outputFd !== undefined) { try { closeSync(outputFd); } catch { } }
      abort();
    }
  });
}

export interface DoubaoRecoveryView {
  path: string;
  sessionId: string;
  generation: string;
  idle: boolean;
  syncLocalTurns?: boolean;
  turns: readonly CodexPendingTurn[];
}

/** Single-flight export, bounded by observed native idle, not the submit time.
 * Re-read all authority after IO; stopping, new input or a rewritten log must
 * never let an old callback publish into the new execution. */
export class DoubaoExportRecovery {
  private flight = false;
  private waits = new Map<CodexPendingTurn, { generation: string; since: number; retryAt: number }>();

  constructor(private readonly hooks: {
    view: () => DoubaoRecoveryView | undefined;
    readExport: (sessionId: string) => Promise<unknown>;
    commitMode: (path: string) => void;
    settle: (turn: CodexPendingTurn, answer: string | undefined) => void;
    now?: () => number;
    graceMs?: number;
    deadlineMs?: number;
  }) { }

  async tick(): Promise<void> {
    const now = this.hooks.now?.() ?? Date.now();
    let view: DoubaoRecoveryView | undefined;
    try { view = this.hooks.view(); } catch { view = undefined; }
    const pending = view?.turns.filter(turn => turn.started && turn.finalText === undefined
      && (!turn.isLocal || view.syncLocalTurns === true)) ?? [];
    for (const turn of this.waits.keys()) {
      if (!view?.idle || !pending.includes(turn) || this.waits.get(turn)!.generation !== view.generation) this.waits.delete(turn);
    }
    if (!view?.idle) return;
    for (const turn of pending) {
      const wait = this.waits.get(turn) ?? { generation: view.generation, since: now, retryAt: now };
      this.waits.set(turn, wait);
      if (now - wait.since >= (this.hooks.deadlineMs ?? 60_000)) {
        try {
          this.hooks.commitMode(view.path);
          this.hooks.settle(turn, undefined);
          this.waits.delete(turn);
        } catch { /* A failed durable barrier/publication is retried, never acknowledged. */ }
        continue;
      }
      if (this.flight || now < wait.retryAt || now - wait.since < (this.hooks.graceMs ?? 5_000)) continue;
      const frontier = doubaoExportFrontier(view.path, turn);
      if (!frontier || frontier.sessionId !== view.sessionId) continue;
      this.flight = true;
      wait.retryAt = now + 5_000;
      try {
        const exported = await this.hooks.readExport(view.sessionId);
        const current = this.hooks.view();
        if (!current?.idle || current.path !== view.path || current.sessionId !== view.sessionId
          || current.generation !== view.generation || !current.turns.includes(turn) || turn.finalText !== undefined
          || turn.isLocal && current.syncLocalTurns !== true) continue;
        const rechecked = doubaoExportFrontier(current.path, turn);
        if (!rechecked || rechecked.assignmentHash !== frontier.assignmentHash || rechecked.index !== frontier.index) continue;
        const answer = doubaoExportAnswer(frontier, exported);
        if (answer === undefined) continue;
        this.hooks.commitMode(view.path);
        this.hooks.settle(turn, answer);
        this.waits.delete(turn);
      } catch { /* Export errors contain no provider payloads; bounded notice owns failure. */ }
      finally { this.flight = false; }
    }
  }
}
