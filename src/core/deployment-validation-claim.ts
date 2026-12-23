import { randomUUID } from 'node:crypto';
import { closeSync, constants, lstatSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { withFileLockSync } from '../utils/file-lock.js';
import type { DeploymentValidationReport } from './deployment-validation.js';

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** One claim -> one activation. Cache failures fall back to running the gate. */
export class DeploymentValidationClaim {
  private readonly path: string;
  private generationIdentity: string | undefined;

  constructor(configFile: string) {
    this.path = realpathSync(configFile) + '.deployment-claim.json';
  }

  private read(path = this.path): Record<string, unknown> | undefined {
    try {
      const stat = lstatSync(path);
      if (!stat.isFile() || stat.size > 256 * 1024) return;
      if (process.platform !== 'win32' && ((stat.mode & 0o077) !== 0
        || process.getuid && stat.uid !== process.getuid())) return;
      const value: unknown = JSON.parse(readFileSync(path, 'utf8'));
      return record(value) && value.schemaVersion === 1 ? value : undefined;
    } catch { return; }
  }

  private write(value: unknown, path = this.path): void {
    const temp = path + '.' + randomUUID() + '.tmp';
    try {
      writeFileSync(temp, JSON.stringify(value), { flag: 'wx', mode: 0o600 });
      renameSync(temp, path);
    } finally { try { unlinkSync(temp); } catch { /* renamed or not created */ } }
  }

  private identity(): string | undefined {
    try {
      const stat = lstatSync(this.path + '.generation', { bigint: true });
      if (!stat.isFile()) return;
      return [stat.dev, stat.ino, stat.ctimeNs, stat.mtimeNs, stat.mode, stat.uid, stat.size].join(':');
    } catch { return; }
  }

  begin(runId: string): void {
    try {
      // Invalidation must not wait for a busy receipt lock. An atomic separate
      // generation makes old publishers/consumers harmless even if they race it.
      this.write({ schemaVersion: 1, generation: runId }, this.path + '.generation');
      this.generationIdentity = this.identity();
    } catch {
      // Directory permissions or a full disk can prevent atomic replacement
      // while the existing private inode is still writable. Empty it in place
      // so a long-running old publisher cannot return after permissions recover.
      try {
        const fd = openSync(this.path + '.generation', constants.O_WRONLY | constants.O_TRUNC | (constants.O_NOFOLLOW ?? 0));
        closeSync(fd);
      } catch { /* inode/permission changes also invalidate its saved identity */ }
      try { unlinkSync(this.path); } catch { /* fail closed if invalidation cannot persist */ }
      throw new Error('deployment_validation_claim_unavailable');
    }
  }

  isCurrent(runId: string, identity = this.generationIdentity): boolean {
    return identity !== undefined && this.identity() === identity
      && this.read(this.path + '.generation')?.generation === runId;
  }

  complete(runId: string, key: string, report: DeploymentValidationReport): void {
    try {
      withFileLockSync(this.path, () => {
        // A later validation or consumer supersedes this generation, even if
        // the old long-running claim finishes after it.
        if (!this.isCurrent(runId)) return;
        this.write({ schemaVersion: 1, generation: runId, generationIdentity: this.generationIdentity,
          key, completedAt: Date.now(), report });
      });
    } catch { /* successful validation remains valid without a handoff */ }
  }

  take(key: string, maxAgeMs: number, providerIds: readonly string[]): {
    report: DeploymentValidationReport; completedAt: number; expiresAt: number; generationIdentity: string;
  } | undefined {
    try {
      return withFileLockSync(this.path, () => {
        const value = this.read();
        // Consume before returning, including malformed, stale and running
        // generations. A crash cannot turn one claim into repeated approvals.
        try { unlinkSync(this.path); } catch { return; }
        if (!value || typeof value.generation !== 'string' || typeof value.generationIdentity !== 'string'
          || !this.isCurrent(value.generation, value.generationIdentity)
          || value.key !== key || typeof value.completedAt !== 'number'
          || !Number.isSafeInteger(value.completedAt)) return;
        const age = Date.now() - value.completedAt;
        if (age < 0 || age >= maxAgeMs) return;
        const report = value.report;
        if (!record(report) || report.schemaVersion !== 1 || report.status !== 'passed'
          || report.runId !== value.generation || typeof report.runId !== 'string'
          || !Array.isArray(report.providers) || report.providers.length !== providerIds.length
          || report.reusedFromRunId !== undefined
          || report.providers.some((p, i) => !record(p) || p.id !== providerIds[i] || p.status !== 'passed')) return;
        return { report: report as unknown as DeploymentValidationReport,
          completedAt: value.completedAt, expiresAt: value.completedAt + maxAgeMs,
          generationIdentity: value.generationIdentity };
      });
    } catch { return; }
  }
}
