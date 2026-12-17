import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { isAtomicWriteTempName } from '../../utils/atomic-write.js';
import { FileLockTimeoutError, isFileLockArtifactName, withFileLock } from '../../utils/file-lock.js';
import { hashTraceSkill } from '../oncall-trace-skills.js';
import { publicationSnapshot } from './apply.js';
import { runNative } from './review-process.js';
import { publicationPending, stableVersion, type SkillPublication, type SkillRegistry } from './skill-source.js';
import { sha256, type ImprovementProposal, type ImprovementStore } from './store.js';

function command(template: string[], job: SkillPublication, workspace: string, directory: string): Promise<string> {
  const values = { ...job, directory };
  const args = template.slice(1).map(arg => arg.replace(/\{(name|directory|baseVersion|version)\}/g,
    (_, key: 'name' | 'directory' | 'baseVersion' | 'version') => values[key]));
  return runNative(template[0]!, args, '', AbortSignal.timeout(60_000), undefined,
    { cwd: workspace, env: process.env, maxOutputBytes: 16 * 1024,
      diagnosticLabel: '[oncall-improvement] skill publication command' });
}

function snapshotDirectory(job: SkillPublication, path: string) {
  const contents = new Map<string, Buffer>();
  const executableFiles = new Set<string>();
  const hash = hashTraceSkill(job.name, path, undefined, contents, {
    executableFiles,
    skip: name => isFileLockArtifactName(name, 'SKILL.md') || isAtomicWriteTempName(name),
  });
  if (!('dirSha256' in hash)) return;
  const companions = createHash('sha256');
  for (const [name, bytes] of contents) {
    if (name !== 'SKILL.md') companions.update(JSON.stringify([name, bytes.length, executableFiles.has(name)]) + '\0').update(bytes);
  }
  return { contents, executableFiles, companionSha256: companions.digest('hex') };
}

type PublicationOptions = {
  store: ImprovementStore;
  trace: (proposal: ImprovementProposal) => boolean;
  current: (proposal: ImprovementProposal, job: SkillPublication) => SkillRegistry | undefined;
};

export async function processSkillPublications(options: PublicationOptions, id: string): Promise<void> {
  const { store } = options;
  await withFileLock(store.path + '.skill-publish', async () => {
    const proposal = store.readProposal(id);
    if (!proposal) return;
    for (const job of proposal.publications?.filter(publicationPending) ?? []) {
      const update = (status: SkillPublication['status'], extra?: Partial<Pick<SkillPublication, 'latestVersion' | 'reason' | 'companionSha256' | 'syncFailures'>>) =>
        store.transaction(state => {
          const index = state.proposals.find(p => p.id === id);
          const item = index?.publications?.find(p => p.targetId === job.targetId);
          if (!index || !item || item.status !== job.status
            || status === 'publishing' && index.state !== 'applied') return { value: false, changed: false };
          Object.assign(item, extra, { status });
          if (!publicationPending(item)) index.publicationTracePending = true;
          if (['source_updated', 'failed', 'interrupted', 'local_changed'].includes(status)) {
            (state.resultNotices ??= []).push({ runId: `skill-${sha256(JSON.stringify([id, job.targetId])).slice(0, 32)}`, owner: proposal.owner, publication: item });
          }
          return { value: true };
        });
      const synchronize = () => {
        try {
          const snapshot = publicationSnapshot(proposal, job);
          const committed = snapshot.commit(() => {
            const current = snapshotDirectory(job, snapshot.path);
            return !!current && current.companionSha256 === job.companionSha256;
          });
          update(committed ? 'published' : 'local_changed');
        } catch (error) {
          if (error instanceof FileLockTimeoutError) return;
          const syncFailures = (job.syncFailures ?? 0) + 1;
          update(syncFailures >= 3 ? 'local_changed' : 'syncing', { syncFailures });
        }
      };
      if (job.status === 'publishing') {
        // A previous process may have sent the publish request. Do not replay an uncertain write.
        update('interrupted');
        continue;
      }
      if (job.status === 'syncing') {
        synchronize();
        continue;
      }
      const registry = proposal.state === 'applied' && options.current(proposal, job);
      if (!registry) {
        update('canceled');
        continue;
      }
      const isCurrent = () => !!options.current(proposal, job) && store.readProposal(id)?.state === 'applied';
      let workspace: string | undefined;
      let remoteConfirmed = false;
      let reason: NonNullable<SkillPublication['reason']> = 'snapshot_unavailable';
      try {
        const snapshot = publicationSnapshot(proposal, job);
        workspace = mkdtempSync(join(tmpdir(), 'botmux-skill-publish-'));
        const directory = join(workspace, job.name);
        reason = 'lookup_failed';
        const latest = (await command(registry.latest, job, workspace, directory)).trim();
        if (!isCurrent()) {
          update('canceled');
          continue;
        }
        if (!stableVersion.test(latest)) throw new Error('invalid_registry_version');
        if (latest !== job.baseVersion) {
          update('source_updated', { latestVersion: latest });
          continue;
        }
        reason = 'snapshot_unavailable';
        const packageFiles = snapshotDirectory(job, snapshot.path);
        if (!packageFiles?.contents.get('SKILL.md')?.equals(snapshot.after) || !snapshot.isCurrent()) {
          throw new Error('skill_snapshot_changed');
        }
        const { contents, executableFiles, companionSha256 } = packageFiles;
        contents.set('SKILL.md', snapshot.release);
        for (const [relative, bytes] of contents) {
          const file = join(directory, relative);
          mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
          writeFileSync(file, bytes, { mode: executableFiles.has(relative) ? 0o700 : 0o600, flag: 'wx' });
        }
        if (!isCurrent() || !update('publishing', { companionSha256 })) {
          update('canceled');
          continue;
        }
        job.status = 'publishing';
        job.companionSha256 = companionSha256;
        reason = 'publish_failed';
        await command(registry.publish, job, workspace, directory);
        remoteConfirmed = true;
        update('syncing');
        job.status = 'syncing';
        synchronize();
      } catch {
        // Once the remote response is confirmed, durable syncing can be resumed
        // without issuing another publish. A failed command may require a manual source check.
        if (!remoteConfirmed) {
          if (job.status === 'pending' && !isCurrent()) update('canceled');
          else update('failed', { reason });
        }
      } finally {
        if (workspace) rmSync(workspace, { recursive: true, force: true });
      }
    }
    const fresh = store.readProposal(id);
    if (fresh?.publicationTracePending && options.trace(fresh)) {
      store.transaction(state => {
        const index = state.proposals.find(p => p.id === id);
        if (index) delete index.publicationTracePending;
        return { value: undefined, changed: !!index };
      });
    }
  }, { maxWaitMs: 0 });
}
