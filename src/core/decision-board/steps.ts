/**
 * 决策看板的分步骤进度：纯类型、校验、CLI spec 解析与局部更新。
 * 不依赖服务端模块，Dashboard 浏览器 bundle 也可以直接复用。
 */

export const BOARD_STEP_STATUSES = ['pending', 'active', 'done', 'blocked', 'skipped'] as const;
export type BoardStepStatus = typeof BOARD_STEP_STATUSES[number];

export interface BoardStep {
  /** 可选的稳定标识；局部更新优先按它匹配。 */
  id?: string;
  label: string;
  status: BoardStepStatus;
  note?: string;
}

export interface BoardStepUpdate {
  /** 步骤 id、精确标题，或从 1 开始的序号。 */
  target: string;
  status: BoardStepStatus;
  /** undefined = 不改；null / 空串 = 清除。 */
  note?: string | null;
}

export const BOARD_STEP_LIMITS = {
  count: 20,
  id: 64,
  label: 80,
  note: 200,
} as const;

const STEP_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

export function isBoardStepStatus(value: unknown): value is BoardStepStatus {
  return typeof value === 'string' && (BOARD_STEP_STATUSES as readonly string[]).includes(value);
}

export type BoardStepsParseResult = { ok: true; value: BoardStep[] | null } | { ok: false; error: string };

/** null / 空数组都表示没有显式步骤；其余输入必须完整通过校验，不做静默截断。 */
export function normalizeBoardSteps(raw: unknown): BoardStepsParseResult {
  if (raw === null) return { ok: true, value: null };
  if (!Array.isArray(raw)) return { ok: false, error: 'steps 必须是数组或 null' };
  if (!raw.length) return { ok: true, value: null };
  if (raw.length > BOARD_STEP_LIMITS.count) return { ok: false, error: `步骤最多 ${BOARD_STEP_LIMITS.count} 个` };
  const out: BoardStep[] = [];
  const ids = new Set<string>();
  for (let index = 0; index < raw.length; index++) {
    const value = raw[index];
    if (!value || typeof value !== 'object' || Array.isArray(value)) return { ok: false, error: `第 ${index + 1} 步必须是对象` };
    const step = value as Record<string, unknown>;
    if (typeof step.label !== 'string') return { ok: false, error: `第 ${index + 1} 步缺少标题` };
    const label = step.label.trim();
    if (!label || label.length > BOARD_STEP_LIMITS.label) return { ok: false, error: `第 ${index + 1} 步标题应为 1–${BOARD_STEP_LIMITS.label} 字符` };
    if (!isBoardStepStatus(step.status)) return { ok: false, error: `第 ${index + 1} 步状态只能是 ${BOARD_STEP_STATUSES.join(' / ')}` };
    let id: string | undefined;
    if (step.id !== undefined && step.id !== null) {
      if (typeof step.id !== 'string') return { ok: false, error: `第 ${index + 1} 步 id 必须是字符串` };
      id = step.id.trim();
      if (!STEP_ID_RE.test(id)) return { ok: false, error: `第 ${index + 1} 步 id 只能是 1–${BOARD_STEP_LIMITS.id} 个字母、数字、_ 或 -，且以字母或数字开头` };
      if (ids.has(id)) return { ok: false, error: `步骤 id ${id} 重复` };
      ids.add(id);
    }
    let note: string | undefined;
    if (step.note !== undefined && step.note !== null) {
      if (typeof step.note !== 'string') return { ok: false, error: `第 ${index + 1} 步备注必须是字符串` };
      note = step.note.trim();
      if (note.length > BOARD_STEP_LIMITS.note) return { ok: false, error: `第 ${index + 1} 步备注最多 ${BOARD_STEP_LIMITS.note} 字符` };
      if (!note) note = undefined;
    }
    out.push({ ...(id ? { id } : {}), label, status: step.status, ...(note ? { note } : {}) });
  }
  return { ok: true, value: out };
}

/** 数据库存的是 JSON 文本；坏数据按没有显式步骤处理，不让整项详情打不开。 */
export function boardStepsFromJson(json: string | null | undefined): BoardStep[] | undefined {
  if (!json) return undefined;
  try {
    const parsed = normalizeBoardSteps(JSON.parse(json));
    return parsed.ok ? parsed.value ?? undefined : undefined;
  } catch {
    return undefined;
  }
}

/** `--step "标题[=状态[:备注]]"`；缺省状态 pending。 */
export function parseBoardStepSpec(raw: string): { ok: true; value: BoardStep } | { ok: false; error: string } {
  const eq = raw.indexOf('=');
  const label = (eq < 0 ? raw : raw.slice(0, eq)).trim();
  let status: unknown = 'pending';
  let note: string | undefined;
  if (eq >= 0) {
    const rest = raw.slice(eq + 1);
    const colon = rest.indexOf(':');
    status = (colon < 0 ? rest : rest.slice(0, colon)).trim() || 'pending';
    if (colon >= 0) note = rest.slice(colon + 1);
  }
  const parsed = normalizeBoardSteps([{ label, status, ...(note !== undefined ? { note } : {}) }]);
  return parsed.ok ? { ok: true, value: parsed.value![0]! } : parsed;
}

/** `--step-status "序号或标题或id=状态[:备注]"`。 */
export function parseBoardStepUpdateSpec(raw: string): { ok: true; value: BoardStepUpdate } | { ok: false; error: string } {
  const eq = raw.indexOf('=');
  if (eq <= 0) return { ok: false, error: `步骤更新格式应为 "序号或标题或id=状态[:备注]"：${raw}` };
  const target = raw.slice(0, eq).trim();
  const rest = raw.slice(eq + 1);
  const colon = rest.indexOf(':');
  const status = (colon < 0 ? rest : rest.slice(0, colon)).trim();
  if (!target) return { ok: false, error: '步骤更新缺少序号、标题或 id' };
  if (!isBoardStepStatus(status)) return { ok: false, error: `步骤状态只能是 ${BOARD_STEP_STATUSES.join(' / ')}` };
  const note = colon >= 0 ? rest.slice(colon + 1) : undefined;
  if (note !== undefined && note.trim().length > BOARD_STEP_LIMITS.note) return { ok: false, error: `步骤备注最多 ${BOARD_STEP_LIMITS.note} 字符` };
  return { ok: true, value: { target, status, ...(note !== undefined ? { note } : {}) } };
}

export type BoardStepUpdatesResult = { ok: true; value: BoardStep[] } | { ok: false; error: string };

/**
 * 顺序应用局部更新。id 优先，其次 1-based 序号，最后精确标题；重复标题不匹配，
 * 未匹配或一次请求后面的更新失败时调用方应回滚整次写入。
 */
export function applyBoardStepUpdates(current: readonly BoardStep[] | null | undefined, updates: readonly BoardStepUpdate[]): BoardStepUpdatesResult {
  const normalized = normalizeBoardSteps(current ?? []);
  if (!normalized.ok) return { ok: false, error: normalized.error };
  const steps = (normalized.value ?? []).map(step => ({ ...step }));
  for (const update of updates) {
    if (!update || typeof update !== 'object' || typeof update.target !== 'string' || !update.target.trim()) {
      return { ok: false, error: '步骤更新缺少序号、标题或 id' };
    }
    if (!isBoardStepStatus(update.status)) return { ok: false, error: `步骤状态只能是 ${BOARD_STEP_STATUSES.join(' / ')}` };
    if (update.note !== undefined && update.note !== null && typeof update.note !== 'string') return { ok: false, error: '步骤备注必须是字符串或 null' };
    if (typeof update.note === 'string' && update.note.trim().length > BOARD_STEP_LIMITS.note) {
      return { ok: false, error: `步骤备注最多 ${BOARD_STEP_LIMITS.note} 字符` };
    }
    const target = update.target.trim();
    let index = steps.findIndex(step => step.id === target);
    if (index < 0 && /^[1-9]\d*$/.test(target)) {
      const ordinal = Number(target);
      if (Number.isSafeInteger(ordinal) && ordinal <= steps.length) index = ordinal - 1;
    }
    if (index < 0) {
      const matches = steps.map((step, i) => step.label === target ? i : -1).filter(i => i >= 0);
      if (matches.length > 1) return { ok: false, error: `步骤标题「${target}」重复，请改用序号或 id` };
      index = matches[0] ?? -1;
    }
    if (index < 0) return { ok: false, error: `没有找到步骤「${target}」（可写 id、精确标题或 1-based 序号）` };
    const before = steps[index]!;
    const note = update.note === undefined ? before.note : update.note?.trim() || undefined;
    steps[index] = { ...before, status: update.status, ...(note ? { note } : {}) };
    if (!note) delete steps[index]!.note;
  }
  return { ok: true, value: steps };
}

export interface BoardStepSummary {
  total: number;
  /** done 的步数（skipped 不算完成）。 */
  completed: number;
  /** done + skipped：不再需要执行的步数。 */
  finished: number;
  allDone: boolean;
  allFinished: boolean;
  current?: BoardStep;
  blocked?: BoardStep;
}

export function summarizeBoardSteps(steps: readonly BoardStep[]): BoardStepSummary {
  const completed = steps.filter(step => step.status === 'done').length;
  const finished = steps.filter(step => step.status === 'done' || step.status === 'skipped').length;
  return {
    total: steps.length,
    completed,
    finished,
    allDone: steps.length > 0 && completed === steps.length,
    allFinished: steps.length > 0 && finished === steps.length,
    ...(steps.find(step => step.status === 'active') ? { current: steps.find(step => step.status === 'active') } : {}),
    ...(steps.find(step => step.status === 'blocked') ? { blocked: steps.find(step => step.status === 'blocked') } : {}),
  };
}
