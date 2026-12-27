/**
 * Transient snapshot helper for tmux pipe-pane sessions.
 *
 * Instead of accumulating PTY data into a long-lived xterm-headless instance
 * (the legacy renderer path), we ask tmux for a fresh ANSI snapshot of the
 * current pane viewport and feed it to a throwaway xterm-headless that gets
 * disposed immediately after we read it.
 *
 * Why: the long-lived buffer accumulates errors over time —
 *   - drift if the headless cols/rows don't match the real pane (web client
 *     resize changes the real pane via tmux resize-window, but the headless
 *     stays at spawn-time dimensions),
 *   - leftover history from before alt-buffer switches that the long buffer
 *     never strictly cleared,
 *   - cursor-positioning sequences emitted by the CLI landing at the wrong
 *     coordinates when the headless terminal is narrower than the real pane.
 *
 * Tmux's own state IS the authoritative current screen — capture-pane returns
 * what the user actually sees in their terminal. Seeding a fresh xterm-headless
 * with this snapshot every screenshot/screen-update means there is no
 * accumulated state to drift.
 */
import { createHash } from 'node:crypto';
import xtermHeadless from '@xterm/headless';
const { Terminal } = xtermHeadless;
import { isObserveBackend } from '../adapters/backend/types.js';
import { filterViewportText, readViewportText } from './terminal-renderer.js';
import { readViewportCells, type ScreenRow } from './terminal-cells.js';
import { clamp, MIN_RENDER_COLS, MAX_RENDER_COLS, MIN_RENDER_ROWS, MAX_RENDER_ROWS } from './render-dimensions.js';

export interface TransientSnapshot {
  cols: number;
  rows: number;
  /** Raw ANSI captured from tmux capture-pane. Useful for hashing/dedup. */
  ansi: string;
}

export interface RenderedSnapshotPng extends TransientSnapshot {
  png: Buffer;
  content: string;
}

/** Compact dedup fingerprint for a captured viewport snapshot.
 *  Includes dimensions (same ANSI on a resized canvas renders a different frame)
 *  and an MD5 digest of the raw ANSI payload. */
export function snapshotFingerprint(snap: TransientSnapshot): string {
  return `${snap.cols}x${snap.rows}:${createHash('md5').update(snap.ansi).digest('hex')}`;
}

/** Attempt to capture a fresh ANSI snapshot from an observe backend. Returns
 *  null if the backend isn't observe-capable, the pane has gone away, or
 *  the external backend refuses to answer. Callers should fall back to the legacy renderer
 *  path on null. */
export function tryCapturePipeSnapshot(
  backend: unknown,
  fallbackCols: number,
  fallbackRows: number,
): TransientSnapshot | null {
  if (!isObserveBackend(backend)) return null;
  const live = backend.getPaneSize();
  const cols = clamp(live?.cols ?? fallbackCols, MIN_RENDER_COLS, MAX_RENDER_COLS);
  const rows = clamp(live?.rows ?? fallbackRows, MIN_RENDER_ROWS, MAX_RENDER_ROWS);
  // Viewport-only capture: same number of rows as the transient terminal,
  // so the snapshot never overflows and triggers a normal-buffer scroll.
  const ansi = backend.captureViewport();
  if (!ansi) return null;
  return { cols, rows, ansi };
}

/**
 * True when the backend's screen can change WITHOUT bumping the worker's
 * onPtyData activity watermark — i.e. an observe backend that has paused its
 * change-emission poller for a live web-attach (ZellijObserveBackend). In that
 * window the watermark is not a sound snapshot-invalidation source.
 */
export function isScreenSelfDriven(backend: unknown): boolean {
  return (
    isObserveBackend(backend) &&
    typeof backend.isLiveAttachActive === 'function' &&
    backend.isLiveAttachActive()
  );
}

/**
 * Whether startScreenUpdates must (re)capture the pane this tick.
 *
 * Steady state: the screen is reconstructed only when `lastPtyActivityAtMs`
 * advances — onPtyData is the single point that both bumps it and feeds the
 * renderer, so an unchanged watermark means a byte-identical screen and a
 * capture would be pure waste. That invariant fails when `screenSelfDriven` is
 * true (observe backend with emission paused for a live attach): the pane keeps
 * changing but the watermark is frozen, so we must capture unconditionally —
 * the pre-optimization behaviour — until the attach drops and the poller (hence
 * the watermark) resumes.
 */
export function shouldCaptureScreen(opts: {
  ptyActivity: number;
  lastCapturedPtyActivity: number;
  screenSelfDriven: boolean;
}): boolean {
  return opts.screenSelfDriven || opts.ptyActivity !== opts.lastCapturedPtyActivity;
}

/** Feed an ANSI snapshot into a transient xterm-headless and yield the
 *  terminal once tmux's bytes have been consumed by the parser. Caller MUST
 *  dispose() the terminal when done. */
export async function buildTransientTerminal(snap: TransientSnapshot): Promise<InstanceType<typeof Terminal>> {
  // Single-frame viewport snapshots never need xterm's default 1000-row
  // scrollback ring buffer. Strip the single trailing line terminator that
  // tmux capture-pane appends after the last row so seeding a full-height
  // viewport does not scroll row 0 out of a zero-scrollback buffer.
  const terminal = new Terminal({ cols: snap.cols, rows: snap.rows, scrollback: 0, allowProposedApi: true });
  const seed = snap.ansi.replace(/\r?\n$/, '');
  // xterm.write() with a callback resolves after the async parser has fully
  // consumed the chunk. Without awaiting this, reading the buffer can race
  // and pick up partial state mid-parse.
  await new Promise<void>(resolve => terminal.write(seed, () => resolve()));
  return terminal;
}

/** Render an already-captured viewport snapshot to a PNG buffer and filtered
 *  text. Callers can deduplicate via `snapshotFingerprint(snap)` before
 *  allocating the transient terminal and canvas. */
export async function renderSnapshotToPng(snap: TransientSnapshot): Promise<RenderedSnapshotPng> {
  const terminal = await buildTransientTerminal(snap);
  try {
    // This is already a viewport snapshot, not a live output stream. Trailing
    // blank rows may move baseY while seeding; that is an artifact, not a new
    // viewport. Rows 0..snap.rows still hold the captured pane.
    const startY = 0;
    // Loaded lazily: @napi-rs/canvas is a native addon that a compiled binary may
    // lack. A static import here would fail the worker at module init instead of
    // only failing this screenshot.
    const { captureToPng } = await import('./screenshot-renderer.js');
    const png = await captureToPng(terminal, { cols: snap.cols, rows: snap.rows, startY });
    const content = readViewportText(terminal, { filter: true, startY, rows: snap.rows });
    return { png, ansi: snap.ansi, content, cols: snap.cols, rows: snap.rows };
  } finally {
    terminal.dispose();
  }
}

/** Render a tmux pipe-pane snapshot to a PNG buffer. Returns null when the
 *  backend can't provide a snapshot — caller falls back to the legacy
 *  long-lived-renderer path. */
export async function snapshotToPng(
  backend: unknown,
  fallbackCols: number,
  fallbackRows: number,
): Promise<RenderedSnapshotPng | null> {
  const snap = tryCapturePipeSnapshot(backend, fallbackCols, fallbackRows);
  if (!snap) return null;
  return renderSnapshotToPng(snap);
}

/** Render a tmux pipe-pane snapshot to filtered text (drops the bare prompt
 *  + input echo lines, same rules as TerminalRenderer.snapshot()). Returns
 *  null when the backend can't provide a snapshot. */
export async function snapshotToText(
  backend: unknown,
  fallbackCols: number,
  fallbackRows: number,
  opts: { filter: boolean; cells?: boolean; includeUnfiltered?: boolean },
): Promise<(TransientSnapshot & { content: string; cells?: ScreenRow[]; unfilteredContent?: string }) | null> {
  const snap = tryCapturePipeSnapshot(backend, fallbackCols, fallbackRows);
  if (!snap) return null;
  const terminal = await buildTransientTerminal(snap);
  try {
    // Never follow a baseY produced by trailing blank rows in the seed.
    const startY = 0;
    const text = readViewportText(terminal, { filter: opts.filter && !opts.includeUnfiltered, startY, rows: snap.rows });
    return {
      ...snap,
      content: opts.filter && opts.includeUnfiltered ? filterViewportText(text) : text,
      // Both views use the same pane capture, xterm parse and viewport read.
      ...(opts.includeUnfiltered ? { unfilteredContent: text } : {}),
      ...(opts.cells ? { cells: readViewportCells(terminal, { startY, rows: snap.rows }) } : {}),
    };
  } finally {
    terminal.dispose();
  }
}
