import { join } from 'node:path';
import { resolveInstallIdentity, type ExecutableIdentity } from './cli-install-identity.js';
import { traexReleaseSignature } from './traex-runtime-snapshot.js';

/**
 * Re-validate the EXACT legacy snapshot source directory recorded in a
 * snapshot manifest.
 *
 * A content-addressed snapshot may be shared by several installs whose release
 * files are byte-identical; the manifest's `sourceReleaseDir` names only the
 * first creator. This observer therefore never chases a sibling `current`
 * link from that recorded path: doing so would follow the snapshot creator's
 * install instead of the current session's own install, which can either
 * authorize a reclaim of an unrelated worker (creator upgraded, this session
 * did not) or mask this session's own upgrade (this session upgraded, the
 * creator's source still resolves). Sessions that carry a per-session attested
 * configured entry go through the preferred launched-from-entry path in
 * traex-install-watch, which resolves that session's own symlink.
 *
 * The stat checks below keep the direct comparison fail-closed against a
 * release directory that is being rewritten or only partially published.
 */
export function observeTraexSnapshotSource(
  sourceReleaseDir: string,
  sourceSignature: string,
): { entry: string; signature: string; install: ExecutableIdentity } | undefined {
  const entry = join(sourceReleaseDir, 'traex');
  const before = resolveInstallIdentity(entry);
  const signature = traexReleaseSignature(sourceReleaseDir);
  const after = resolveInstallIdentity(entry);
  const afterSignature = traexReleaseSignature(sourceReleaseDir);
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
  return { entry, signature, install: after };
}
