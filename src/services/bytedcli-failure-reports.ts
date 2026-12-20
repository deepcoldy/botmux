import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { bytedcliInvocationRoot, existingBytedcliAuditRoot, queryBytedcliInvocations, type BytedcliInvocationView } from '../core/bytedcli-invocation-audit.js';
import { withBytedcliAuditCommitLockSync, withBytedcliAuditLocksSync } from '../core/bytedcli-audit-lock.js';
import { buildBytedcliFailureReport, normalizeFailureReportQuery, type BytedcliFailureReport, type FailureReportPolicySnapshot, type FailureReportItem } from '../core/bytedcli-failure-report.js';
import type { BytedcliOperationPolicy } from '../core/bytedcli-operation-policy-config.js';
import { createBytedcliFailurePolicy, failureReportTargetPolicy } from './bytedcli-failure-policy.js';
import { readSessionRowFromDisk } from './session-store.js';
import { readSessionTurn } from './session-turns.js';

export interface BytedcliFailureReportsDeps {
  scan(): readonly BytedcliInvocationView[];
  policy(): FailureReportPolicySnapshot;
  scenario(row: BytedcliInvocationView): { text: string; source?: string };
  apply(target: BytedcliOperationPolicy, expected: string, guard: () => void,
    commitSync: (commit: () => void) => void): Promise<void>;
  /** Hold every selected invocation's audit root through the final guard + rename. */
  commitEvidenceSync(items: readonly FailureReportItem[], commit: () => void): void;
  now?: () => number;
}

/** Queries have no schedule, delivery, approval ledger, or background task. */
export class BytedcliFailureReports {
  constructor(readonly botAppId: string, private readonly deps: BytedcliFailureReportsDeps) {}
  query(raw: unknown): BytedcliFailureReport {
    const now = (this.deps.now ?? Date.now)();
    const query = normalizeFailureReportQuery(raw, now), snapshot = this.deps.policy();
    const report = buildBytedcliFailureReport({ botAppId: this.botAppId, query, snapshot,
      rows: this.deps.scan(), now, scenario: this.deps.scenario });
    if (this.deps.policy().revision !== snapshot.revision) throw new Error('config_changed');
    return report;
  }
  async register(raw: unknown, expected: unknown, selected: unknown, expectedReport: unknown): Promise<{ registered: number; registeredItems: string[] }> {
    if (typeof expected !== 'string' || !expected || expected.length > 128) throw new Error('invalid_report_revision');
    if (typeof expectedReport !== 'string' || !/^[a-f0-9]{64}$/.test(expectedReport)) throw new Error('invalid_report_revision');
    if (!Array.isArray(selected) || !selected.length || selected.length > 128
      || selected.some(id => typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id))
      || new Set(selected).size !== selected.length) throw new Error('invalid_report_selection');
    const report = this.query(raw);
    if (report.policyRevision !== expected) throw new Error('config_changed');
    if (report.revision !== expectedReport) throw new Error('report_changed');
    const items = selected.map(id => report.items.find(item => item.id === id));
    if (items.some(item => !item?.change)) throw new Error('candidate_not_authorized');
    const snapshot = this.deps.policy();
    if (snapshot.revision !== expected) throw new Error('config_changed');
    const guard = () => {
      const current = this.query(raw);
      if (current.policyRevision !== expected) throw new Error('config_changed');
      if (current.revision !== expectedReport) throw new Error('report_changed');
    };
    guard();
    const target = failureReportTargetPolicy(snapshot, items as NonNullable<typeof items[number]>[]);
    await this.deps.apply(target, expected, guard,
      commit => this.deps.commitEvidenceSync(items as NonNullable<typeof items[number]>[], commit));
    const commands = new Set(items.map(item => item!.change!.operationId ?? JSON.stringify(item!.change!.declaration!.path)));
    return { registered: commands.size, registeredItems: selected };
  }
}

export function bytedcliReportAuditRoots(dataDir: string, brokerRoot: string): string[] {
  const roots = [brokerRoot];
  try {
    for (const session of readdirSync(join(dataDir, 'bytedcli-audit'))) {
      if (/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(session) && session !== '.' && session !== '..')
        roots.push(bytedcliInvocationRoot(dataDir, session));
    }
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  return roots;
}

export function withBytedcliReportEvidenceCommitSync(dataDir: string, brokerRoot: string,
  items: readonly FailureReportItem[], commit: () => void): void {
  return withBytedcliAuditCommitLockSync(dataDir, () => {
    const candidates = new Set<string>([brokerRoot]);
    for (const item of items) for (const invocation of item.invocations)
      candidates.add(bytedcliInvocationRoot(dataDir, invocation.sessionId));
    const roots = [...candidates].map(root => existingBytedcliAuditRoot(root))
      .filter((root): root is string => root !== undefined);
    return withBytedcliAuditLocksSync(roots, commit);
  });
}

/** Best-effort human context for one invocation. Any store/parse failure must
 * degrade this single scenario instead of failing the whole report (HTTP 503). */
export function readBytedcliReportScenario(dataDir: string, botAppId: string,
  row: BytedcliInvocationView): { text: string; source?: string } {
  const unavailable = { text: '场景信息不足：历史会话不可读取' };
  try {
    const session = readSessionRowFromDisk(row.sessionId, botAppId, dataDir);
    if (!session || session.larkAppId !== botAppId) return unavailable;
    const turn = row.turnId ? readSessionTurn(dataDir, row.sessionId, row.turnId) : undefined;
    if (turn?.inbound.length) return { text: turn.inbound.map(i => i.text).join(' / '),
      source: turn.inbound.map(i => `${i.via} 消息 ${i.messageId}`).join(' / ') };
    return { text: `会话标题（非轮次摘要）：${session.title}`, source: `会话 ${session.scope ?? 'thread'} · ${session.chatId}` };
  } catch {
    return unavailable;
  }
}

export function createBytedcliFailureReports(botAppId: string, dataDir: string): BytedcliFailureReports {
  const policy = createBytedcliFailurePolicy(botAppId);
  return new BytedcliFailureReports(botAppId, {
    policy: policy.read, apply: policy.apply,
    commitEvidenceSync: (items, commit) => withBytedcliReportEvidenceCommitSync(dataDir, policy.brokerAuditRoot, items, commit),
    scan: () => queryBytedcliInvocations(bytedcliReportAuditRoots(dataDir, policy.brokerAuditRoot), { botAppId, limit: null }),
    scenario: row => readBytedcliReportScenario(dataDir, botAppId, row),
  });
}
