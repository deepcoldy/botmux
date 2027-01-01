import type { CotEntry } from '../types.js';
import { isClaudeFamilyCliId } from '../adapters/cli/types.js';
import {
  classifyToolDisplayCategory,
  extractShellCommandFromArgs,
  parseToolName,
} from './cot-tool-display.js';

export function supportsTaskSummary(cli: string | undefined): boolean {
  return cli === 'codex-app' || cli === 'codex' || cli === 'traex' || isClaudeFamilyCliId(cli);
}

// Only these keys may cross the progress channel. Never forward command text,
// tool results or arguments to a card as a task description.
const labels = {
  read: ['查阅代码', 'Reading code'],
  edit: ['修改代码', 'Editing files'],
  changes: ['核对代码变更', 'Checking changes'],
  pr: ['查询 PR 状态', 'Checking PRs'],
  ci: ['核对 CI 状态', 'Checking CI'],
  build: ['构建项目', 'Building'],
  test: ['运行测试', 'Running tests'],
  search: ['检索资料', 'Searching'],
} as const;
export type ToolActivity = keyof typeof labels;

export function isToolActivity(value: unknown): value is ToolActivity {
  return typeof value === 'string' && Object.hasOwn(labels, value);
}

export function toolActivityLabel(value: unknown, en: boolean): string | undefined {
  return isToolActivity(value) ? labels[value][en ? 1 : 0] : undefined;
}

const MCP_PR_ACTIONS = new Set([
  'list_prs', 'list_pull_requests', 'get_pr', 'get_pull_request', 'view_pr', 'pr_status',
]);
const MCP_CI_ACTIONS = new Set([
  'list_workflow_runs', 'get_workflow_run', 'list_check_runs', 'get_check_runs', 'pr_checks',
]);

export function classifyToolActivity(call: Extract<CotEntry, { kind: 'tool_call' }>): ToolActivity | undefined {
  const parsed = parseToolName(call.name);
  const category = classifyToolDisplayCategory(call.name);
  if (category === 'write' || category === 'edit') return 'edit';
  if (category === 'read' || category === 'search_code' || category === 'find_files') return 'read';
  if (category === 'web_search' || category === 'web_fetch') return 'search';
  if (parsed.isMcp) {
    if (MCP_PR_ACTIONS.has(parsed.canonicalName)) return 'pr';
    if (MCP_CI_ACTIONS.has(parsed.canonicalName)) return 'ci';
  }
  if (category !== 'shell') return;
  // Match launchers as in compact progress. An invocation does not prove
  // subsequent chained commands ran, let alone that any check succeeded.
  const command = extractShellCommandFromArgs(call.args);
  if (!command) return;
  const target = /^(?:bun|npm|pnpm|yarn|cargo|go|gradle|\.\/gradlew)\s+(?:run\s+)?(\w+)/.exec(command)?.[1];
  if (target && /^(build|assemble)/.test(target)) return 'build';
  if ((target && /^(test|check)/.test(target)) || /^(?:npx\s+)?(?:pytest|vitest|jest)\b/.test(command)) return 'test';
  if (/^gh\s+(?:pr\s+checks|run\s+(?:list|view|watch))\b/.test(command)) return 'ci';
  if (/^gh\s+pr\s+(?:list|view|status)\b/.test(command)) return 'pr';
  if (/^git\s+(?:diff|log|show|status)\b/.test(command)) return 'changes';
  if (/^(?:rg|grep|cat|head|tail|find)\s/.test(command)) return 'read';
}
