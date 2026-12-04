import { lstatSync, readlinkSync, realpathSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { resolveInstallIdentity, type ExecutableIdentity } from './cli-install-identity.js';
import { traexReleaseSignature } from './traex-runtime-snapshot.js';

/**
 * Legacy snapshots know the versioned source directory, but that directory
 * may be removed by the installer. For a managed, unpinned launch in TRAE's
 * releases/<version> layout, follow its own sibling current link rather than
 * the daemon's PATH. Explicit pins and other layouts keep following the source.
 */
export function observeTraexSnapshotSource(
  sourceReleaseDir: string,
  sourceSignature: string,
  followCurrent: boolean,
): { entry: string; signature: string; install: ExecutableIdentity } | undefined {
  let releaseDir = sourceReleaseDir;
  let entry = join(sourceReleaseDir, 'traex');
  let currentLink: string | undefined;
  if (followCurrent && basename(dirname(sourceReleaseDir)) === 'releases') {
    const releases = dirname(sourceReleaseDir);
    releaseDir = join(dirname(releases), 'current');
    try {
      if (!lstatSync(releaseDir).isSymbolicLink()) return undefined;
      // The selected release must stay in this install's own releases pool.
      const target = resolve(dirname(releaseDir), readlinkSync(releaseDir));
      const physicalTarget = realpathSync(target);
      if (dirname(target) !== releases || realpathSync(releases) !== dirname(physicalTarget)) return undefined;
      currentLink = releaseDir;
      entry = join(currentLink, 'traex');
      // Stat the same physical path that passed containment. Resolving target
      // again could follow a replacement symlink created after that check.
      releaseDir = physicalTarget;
    } catch { return undefined; }
  }
  const physicalEntry = join(releaseDir, 'traex');
  const before = resolveInstallIdentity(physicalEntry);
  const signature = traexReleaseSignature(releaseDir);
  const after = resolveInstallIdentity(physicalEntry);
  const afterSignature = traexReleaseSignature(releaseDir);
  if (!before || !after || !signature || signature !== afterSignature) return undefined;
  // Do not retire a working bundle for a release still being extracted:
  // every component present in the admitted source must also be published.
  const expected = sourceSignature.split('|');
  const published = signature.split('|');
  if (expected.some((part, index) => part !== '-' && (!published[index] || published[index] === '-'))) return undefined;
  // Do not combine a signature from one selection with another selection's
  // identity, or infer equality across an unproven filesystem mapping.
  if (before.dev !== after.dev || before.ino !== after.ino
    || before.size !== after.size || before.mtimeNs !== after.mtimeNs
    || after.dev !== sourceSignature.split(':', 1)[0]) return undefined;
  if (currentLink) {
    try {
      if (!lstatSync(currentLink).isSymbolicLink() || realpathSync(currentLink) !== releaseDir) return undefined;
    } catch { return undefined; }
  }
  return { entry, signature, install: after };
}
