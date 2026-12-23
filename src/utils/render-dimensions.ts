/**
 * Render-dimension policy for the headless xterm + screenshot canvas.
 *
 * Lives in its own file (not inside worker.ts) so tests can exercise the
 * pure resolver without importing the worker entrypoint, which has
 * module-load side effects (logger init, ipc-listener registration).
 */

/** Default render width for botmux-spawned CLIs — narrow enough for the
 *  web terminal to render comfortably and the card PNG to fit Lark's
 *  typical card width. */
export const DEFAULT_RENDER_COLS = 160;
export const DEFAULT_RENDER_ROWS = 50;
/** ZMX creates botmux-owned sessions without a TTY, so upstream falls back to
 * a fixed 120x24 until a human `zmx attach` becomes leader. Use that leaderless
 * default for the display projection only: a local attach can persist a
 * different geometry, so ZMX history is never authoritative enough to drive
 * state changes or synthetic keys. */
export const ZMX_RENDER_COLS = 120;
export const ZMX_RENDER_ROWS = 24;

/** Hard upper bound on render dimensions — protects snapshot/PNG memory
 *  if a pane is reported as unreasonably wide (or a malformed init
 *  payload sneaks past). 320 covers all real-world tmux pane widths
 *  including ultrawide monitors; beyond this the canvas balloons and
 *  Lark cards stop looking sensible. */
export const MAX_RENDER_COLS = 320;
export const MAX_RENDER_ROWS = 100;
/** Lower bound — keeps a degenerate 1-col pane from producing a
 *  near-empty canvas. */
export const MIN_RENDER_COLS = 80;
export const MIN_RENDER_ROWS = 24;

/** Numeric clamp with NaN/Infinity guards. NaN snaps to the lower bound
 *  (safe default), ±Infinity to the matching bound. */
export function clamp(value: number, lo: number, hi: number): number {
  if (Number.isNaN(value)) return lo;
  if (value === Infinity) return hi;
  if (value === -Infinity) return lo;
  return Math.max(lo, Math.min(hi, Math.round(value)));
}

export interface RenderDimensions {
  cols: number;
  rows: number;
}

export interface RenderDimensionConfig {
  adoptMode?: boolean;
  adoptPaneCols?: number;
  adoptPaneRows?: number;
  backendType?: string;
}

/** Compute the render dimensions for a session. Adopt mode pegs to the
 *  source pane (clamped to safe bounds); everything else uses the
 *  defaults so the web terminal + card stay narrow.
 *
 *  Why this matters: when the renderer is narrower than the source pane,
 *  ANSI meant for col 270 wraps to row 2 in the renderer's xterm. The
 *  snapshot then reads "row 2's first 160 cols" as the wrap target +
 *  whatever Claude actually wrote on row 2 — producing the duplicated /
 *  stair-stepped screenshot the live failure showed. Picking the correct
 *  width up-front (in `init` BEFORE startScreenUpdates) is the only fix
 *  that doesn't leave wrapped state in xterm's buffer. */
export function resolveRenderDimensions(cfg: RenderDimensionConfig): RenderDimensions {
  if (cfg.adoptMode) {
    return {
      cols: clamp(cfg.adoptPaneCols ?? DEFAULT_RENDER_COLS, MIN_RENDER_COLS, MAX_RENDER_COLS),
      rows: clamp(cfg.adoptPaneRows ?? DEFAULT_RENDER_ROWS, MIN_RENDER_ROWS, MAX_RENDER_ROWS),
    };
  }
  if (cfg.backendType === 'zmx') {
    return { cols: ZMX_RENDER_COLS, rows: ZMX_RENDER_ROWS };
  }
  return { cols: DEFAULT_RENDER_COLS, rows: DEFAULT_RENDER_ROWS };
}

/**
 * Select the grid a re-spawned owned PTY should start at. An in-worker CLI
 * restart builds a fresh terminal backend; without inheriting the last web resize
 * the replacement PTY comes back at the 160x50 spawn default while the
 * long-lived renderer and read-only follower pins still advertise the browser
 * grid, reintroducing the wrap/stack mismatch. Returns null when there is no
 * usable saved grid so callers fall back to the default spawn dimensions.
 *
 * Identity is intentionally NOT checked here: the saved record may point at
 * the previous backend instance. Callers re-bind the record to the new backend
 * after spawn. The same resize validation applies so a stored/oversized grid
 * cannot reach a fresh PTY or renderer.
 */
export function resolveInheritedSpawnGrid(saved: RenderDimensions | null | undefined): RenderDimensions | null {
  if (!saved || !isValidTerminalGrid(saved.cols, saved.rows)) return null;
  return { cols: saved.cols, rows: saved.rows };
}

/**
 * Hard safety ceiling for a browser-supplied terminal resize before it reaches
 * a PTY or the long-lived headless renderer. Every real terminal stays far
 * below this; the bound exists so an authenticated-but-malformed/oversized
 * resize (e.g. 1,000,000x1000) cannot make xterm-headless allocate a grid big
 * enough to V8-OOM the worker — a fatal exit 134 that try/catch cannot recover.
 * Matches the 1..1000 sanity range RemoteRunnerBackend already enforces. This
 * is independent of MAX_RENDER_COLS/ROWS, which bound the Lark PNG canvas.
 */
export const MAX_TERMINAL_RESIZE_COLS = 1000;
export const MAX_TERMINAL_RESIZE_ROWS = 1000;

/** Validate an untrusted resize payload: finite safe integers within bounds. */
export function isValidTerminalGrid(cols: unknown, rows: unknown): boolean {
  return typeof cols === 'number' && typeof rows === 'number'
    && Number.isSafeInteger(cols) && Number.isSafeInteger(rows)
    && cols >= 1 && rows >= 1
    && cols <= MAX_TERMINAL_RESIZE_COLS && rows <= MAX_TERMINAL_RESIZE_ROWS;
}
