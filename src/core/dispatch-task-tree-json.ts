/**
 * Structured JSON view of an orchestrating session's task tree.
 *
 * `buildDispatchTaskTree` already produces the nodes; this module only shapes a
 * stable, script-friendly payload (session, requirement, per-state counts,
 * nodes) and the `--root` filter. It is deliberately pure and free of any
 * host-config / credential access: callers hand in a tree and get plain data.
 */
import type { TaskTree, TaskTreeNode, TaskTreeNodeState } from './dispatch-task-tree.js';

export interface DispatchTaskTreeSummary {
  total: number;
  running: number;
  waiting: number;
  done: number;
  failed: number;
  dispatched: number;
  closed: number;
}

/** The JSON contract: `sessionId` is the tree's orchestrating session. */
export interface DispatchTaskTreeJsonView {
  sessionId: string;
  title: string;
  requirement?: { id?: string; url?: string };
  summary: DispatchTaskTreeSummary;
  nodes: TaskTreeNode[];
}

const STATES: readonly TaskTreeNodeState[] = ['running', 'waiting', 'done', 'failed', 'dispatched', 'closed'];

/** Count every state (including zeros) so a consumer never has to guess a
 *  missing key's meaning. `total` equals the node count. */
export function summarizeDispatchTaskTree(nodes: readonly TaskTreeNode[]): DispatchTaskTreeSummary {
  const summary: DispatchTaskTreeSummary = {
    total: nodes.length,
    running: 0,
    waiting: 0,
    done: 0,
    failed: 0,
    dispatched: 0,
    closed: 0,
  };
  for (const node of nodes) {
    if (STATES.includes(node.state)) summary[node.state] += 1;
  }
  return summary;
}

/** Keep only one child task (a dispatch root message id). The rest of the tree
 *  metadata — session id, title, requirement — is preserved. */
export function filterDispatchTaskTree(tree: TaskTree, dispatchRoot: string): TaskTree {
  return { ...tree, nodes: tree.nodes.filter(node => node.dispatchRoot === dispatchRoot) };
}

/** Project only the documented node fields. `buildDispatchTaskTree` already
 *  constructs nodes from a whitelist; repeating it here keeps the JSON contract
 *  stable even if the node type grows a field later. */
function jsonNode(node: TaskTreeNode): TaskTreeNode {
  return {
    dispatchRoot: node.dispatchRoot,
    title: node.title,
    kind: node.kind,
    state: node.state,
    otherMachine: node.otherMachine,
    ...(node.lastLine !== undefined ? { lastLine: node.lastLine } : {}),
    ...(node.updatedAt !== undefined ? { updatedAt: node.updatedAt } : {}),
    ...(node.targetChatId !== undefined ? { targetChatId: node.targetChatId } : {}),
    ...(node.threadId !== undefined ? { threadId: node.threadId } : {}),
  };
}

function jsonRequirement(requirement: { id?: string; url?: string }): { id?: string; url?: string } | undefined {
  const id = typeof requirement.id === 'string' && requirement.id ? requirement.id : undefined;
  const url = typeof requirement.url === 'string' && requirement.url ? requirement.url : undefined;
  return id || url ? { ...(id ? { id } : {}), ...(url ? { url } : {}) } : undefined;
}

export function buildDispatchTaskTreeJsonView(tree: TaskTree): DispatchTaskTreeJsonView {
  const requirement = tree.requirement ? jsonRequirement(tree.requirement) : undefined;
  return {
    sessionId: tree.orchSessionId,
    title: tree.title,
    ...(requirement ? { requirement } : {}),
    summary: summarizeDispatchTaskTree(tree.nodes),
    nodes: tree.nodes.map(jsonNode),
  };
}

/** Shape guard for a daemon response: an older daemon may omit `tree`
 *  entirely, and a malformed value must never be echoed as structured data. */
export function isDispatchTaskTree(value: unknown): value is TaskTree {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const tree = value as Partial<TaskTree>;
  if (typeof tree.orchSessionId !== 'string' || typeof tree.title !== 'string') return false;
  if (!Array.isArray(tree.nodes)) return false;
  return tree.nodes.every(node => !!node && typeof node === 'object'
    && typeof (node as TaskTreeNode).dispatchRoot === 'string'
    && typeof (node as TaskTreeNode).title === 'string'
    && STATES.includes((node as TaskTreeNode).state)
    && typeof (node as TaskTreeNode).otherMachine === 'boolean');
}
