import { z } from 'zod';

// Shared by the steward settings form and the server-side card renderer.
export const BOARD_CARD_COLUMNS = ['task', 'status', 'time', 'threads', 'done'] as const;
export const TASK_BOARD_STATES = ['decide', 'accept', 'active', 'waiting'] as const;
export const BOARD_CARD_SORTS = ['updatedDesc', 'updatedAsc', 'createdDesc', 'createdAsc'] as const;
export const BOARD_CARD_GROUP_BYS = ['state', 'stateAndOriginThread', 'originThread'] as const;
export type BoardCardGroupBy = (typeof BOARD_CARD_GROUP_BYS)[number];
export const BOARD_CARD_TIP_MAX_LENGTH = 500;

export interface BoardCardConfig {
  layout?: 'compact' | 'table';
  groupBy?: BoardCardGroupBy;
  /** Legacy compatibility only; rendered cards no longer use this option. */
  collapseSubtasks?: boolean;
  columns?: readonly (typeof BOARD_CARD_COLUMNS)[number][];
  collapsedStates?: readonly (typeof TASK_BOARD_STATES)[number][];
  sort?: (typeof BOARD_CARD_SORTS)[number];
  threadJumpMode?: 'latest' | 'top';
  showStats?: boolean;
  showAll?: boolean;
  headerTip?: string;
  footerTip?: string;
}

export type ResolvedBoardCardConfig = Omit<Required<BoardCardConfig>, 'collapseSubtasks'>;

export function resolveBoardCardConfig(config: BoardCardConfig = {}): ResolvedBoardCardConfig {
  const layout = config.layout ?? 'compact';
  const table = layout === 'table';
  return {
    layout,
    groupBy: config.groupBy ?? 'state',
    columns: config.columns ?? BOARD_CARD_COLUMNS,
    collapsedStates: config.collapsedStates ?? ['active', 'waiting'],
    sort: config.sort ?? 'updatedDesc',
    threadJumpMode: config.threadJumpMode ?? (table ? 'latest' : 'top'),
    showStats: config.showStats ?? table,
    showAll: config.showAll ?? true,
    headerTip: config.headerTip ?? '',
    footerTip: config.footerTip ?? '',
  };
}

export function normalizeBoardCardConfig(raw: unknown):
  | { ok: true; value?: BoardCardConfig }
  | { ok: false; reason: string } {
  if (raw === undefined || raw === null) return { ok: true };
  const unique = (values: readonly string[]): boolean => new Set(values).size === values.length;
  const tip = z.string().trim().max(BOARD_CARD_TIP_MAX_LENGTH).optional();
  const parsed = z.object({
    layout: z.enum(['compact', 'table']).optional(),
    groupBy: z.enum(BOARD_CARD_GROUP_BYS).optional(),
    collapseSubtasks: z.boolean().optional(),
    columns: z.array(z.enum(BOARD_CARD_COLUMNS)).min(1).refine(unique).optional(),
    collapsedStates: z.array(z.enum(TASK_BOARD_STATES)).refine(unique).optional(),
    sort: z.enum(BOARD_CARD_SORTS).optional(),
    threadJumpMode: z.enum(['latest', 'top']).optional(),
    showStats: z.boolean().optional(),
    showAll: z.boolean().optional(),
    headerTip: tip,
    footerTip: tip,
  }).strict().safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    const path = ['steward', 'boardCard', ...issue.path].join('.');
    return { ok: false, reason: `${path}: ${issue.message}` };
  }
  if (!parsed.data.collapseSubtasks) delete parsed.data.collapseSubtasks;
  if (!parsed.data.headerTip) delete parsed.data.headerTip;
  if (!parsed.data.footerTip) delete parsed.data.footerTip;
  return Object.keys(parsed.data).length ? { ok: true, value: parsed.data } : { ok: true };
}
