/** Dashboard presentation only. Changing this never renames the underlying session. */
export const SESSION_TITLE_MODES = ['original', 'summary', 'task'] as const;
export type SessionTitleMode = typeof SESSION_TITLE_MODES[number];
export const DEFAULT_SESSION_TITLE_MODE: SessionTitleMode = 'task';

export function isSessionTitleMode(value: unknown): value is SessionTitleMode {
  return SESSION_TITLE_MODES.some(mode => mode === value);
}
