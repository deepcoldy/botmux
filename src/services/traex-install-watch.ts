import type { DaemonSession } from '../core/types.js';
import {
  compareRunningToInstall,
  resolveInstallIdentity,
  sameExecutableObject,
  type ExecutableIdentity,
} from './cli-install-identity.js';
import {
  captureTraexReleaseIdentity,
  readTraexSnapshotProvenance,
  releaseDirForExecutable,
  traexManifestComboIsConsistent,
  traexReleaseSignature,
  traexReleaseStabilityStamp,
} from './traex-runtime-snapshot.js';
import { observeTraexSnapshotSource } from './traex-snapshot-install.js';

/**
 * Per-install-entry observation shared by every worker of this daemon.
 *
 * The configured install entry comes from the worker's own attestation, so
 * detection never runs a version probe and never depends on the daemon's PATH
 * or shell environment. The stat result is cached for a short TTL: a periodic
 * sweep of N idle workers must not hit the filesystem N times per tick, and a
 * running upgrade becomes visible within one TTL anyway.
 */
const INSTALL_IDENTITY_TTL_MS = 15_000;

interface CachedInstallIdentity {
  identity: ExecutableIdentity | undefined;
  checkedAt: number;
}

const installIdentityCache = new Map<string, CachedInstallIdentity>();

export type TraexInstallUnknownReason =
  | 'no-attestation'
  | 'running-identity-unknown'
  | 'install-entry-unknown'
  /** The worker did not record what the entry resolved to at spawn. */
  | 'install-at-spawn-unknown'
  /** The process is not proven to run the object this generation exec'd (a
   *  wrapper-script / launcher layout, or an attestation from before the
   *  launch-target identity was recorded). */
  | 'launch-unproven'
  | 'install-entry-missing'
  | 'content-identity-pending'
  /** The two stats are not provably the same physical object (different
   *  device / unproven bind or overlay mapping). Never auto-reclaim. */
  | 'identity-unprovable';

export type TraexInstallObservation =
  | { state: 'not-traex' }
  | { state: 'unknown'; reason: TraexInstallUnknownReason; entry?: string }
  | {
      state: 'current' | 'stale';
      entry: string;
      running: ExecutableIdentity;
      installAtSpawn: ExecutableIdentity;
      launchTargetIdentity?: ExecutableIdentity;
      sourceReleaseDir?: string;
      sourceSignature?: string;
      /** Reattached snapshot: compare selected content again before retiring. */
      snapshotContentKey?: string;
      install: ExecutableIdentity;
    };

function cachedInstallIdentity(entry: string, now: number): ExecutableIdentity | undefined {
  const cached = installIdentityCache.get(entry);
  if (cached && now - cached.checkedAt < INSTALL_IDENTITY_TTL_MS) return cached.identity;
  const identity = resolveInstallIdentity(entry);
  installIdentityCache.set(entry, { identity, checkedAt: now });
  return identity;
}

interface InstallContentCheck {
  signature: string;
  checkedAt: number;
  comboKey?: string;
  pending?: Promise<void>;
}

const installContentChecks = new Map<string, InstallContentCheck>();

/**
 * Generation counter per resolved install path for last-moment fresh proofs.
 * Concurrent fresh verifications of the same install (for example two sessions
 * reattached to snapshots of the same release) can complete out of order. Only
 * the newest generation may publish its combo into the shared cache or return
 * a decisive verdict; a stale completion returns `unknown` and must not
 * overwrite the newer proof.
 */
const freshProofEpochs = new Map<string, number>();
let freshProofEpochSeq = 0;

/** Reattach did not launch the CLI, so its source-at-spawn observation cannot
 * prove which source built the running snapshot. The manifest's original
 * source inode cannot either: byte-identical releases reuse the same snapshot.
 * Verify the selected CONTENT asynchronously and share the result per install;
 * the daemon stays responsive while hashing large binaries. Until it completes
 * the periodic sweep leaves the runtime alone and retries on its next tick. */
export function observeReattachedTraexSnapshot(
  running: ExecutableIdentity,
  entry: string,
  now = Date.now(),
): TraexInstallObservation | undefined {
  const provenance = readTraexSnapshotProvenance(running.path);
  if (!provenance) return undefined;
  const published = provenance.manifest.traex;
  if (!published || published.devIno !== `${running.dev}:${running.ino}`
    || String(published.size) !== running.size || published.mtimeNs !== running.mtimeNs
    || !sameExecutableObject(running, resolveInstallIdentity(running.path))) return undefined;
  // The stat fields bind the running copy's object; the comboKey must also be
  // derivable from the hashes the manifest records. A parseable but internally
  // inconsistent manifest (tampered comboKey) must not forge a stale proof.
  if (!traexManifestComboIsConsistent(provenance.manifest)) {
    return { state: 'unknown', reason: 'identity-unprovable', entry };
  }
  const install = resolveInstallIdentity(entry);
  if (!install) return { state: 'unknown', reason: 'install-entry-missing', entry };
  const releaseDir = releaseDirForExecutable(install.path);
  const signature = traexReleaseSignature(releaseDir, install.path);
  if (!signature) return { state: 'unknown', reason: 'identity-unprovable', entry };
  let check = installContentChecks.get(install.path);
  if (!check || check.signature !== signature
    || (!check.pending && !check.comboKey && now - check.checkedAt >= INSTALL_IDENTITY_TTL_MS)) {
    const next: InstallContentCheck = { signature, checkedAt: now };
    installContentChecks.set(install.path, next);
    next.pending = captureTraexReleaseIdentity(releaseDir, install.path).then(content => {
      // A changed source/alias cannot finish a check for the previous install.
      if (installContentChecks.get(install.path) !== next
        || content.sourceSignature !== signature
        || traexReleaseSignature(releaseDir, install.path) !== signature) return;
      next.comboKey = content.comboKey;
    }).catch(() => { /* Unknown identities never authorize a reclaim. */ })
      .finally(() => { next.pending = undefined; });
    check = next;
  }
  if (!check.comboKey) return { state: 'unknown', reason: 'content-identity-pending', entry };
  return {
    state: check.comboKey === provenance.manifest.comboKey ? 'current' : 'stale',
    entry, running, installAtSpawn: running, launchTargetIdentity: running,
    snapshotContentKey: provenance.manifest.comboKey, install,
  };
}

/**
 * Last-moment content proof for a queued reclaim claim. The synchronous
 * observer reuses a completed per-install comboKey while its stat signature
 * stays equal; a same-size rewrite with restored timestamps can keep that
 * signature identical (the documented coarse-timestamp collision). Cashing a
 * destructive suspend on that cached proof is unsafe, so the settlement
 * checkpoint calls this helper to re-hash the selected install with the
 * stat-keyed release cache bypassed, publishes the fresh combo into the shared
 * per-path cache so the synchronous revalidation reads the new proof, and
 * returns the fresh observation. Any unprovable result is `unknown`: the
 * caller keeps the claim and retries on a later checkpoint or sweep tick.
 */
export async function verifyReattachedTraexSnapshotFresh(
  running: ExecutableIdentity,
  entry: string,
): Promise<TraexInstallObservation | undefined> {
  const provenance = readTraexSnapshotProvenance(running.path);
  if (!provenance) return undefined;
  const published = provenance.manifest.traex;
  if (!published || published.devIno !== `${running.dev}:${running.ino}`
    || String(published.size) !== running.size || published.mtimeNs !== running.mtimeNs
    || !sameExecutableObject(running, resolveInstallIdentity(running.path))) {
    return undefined;
  }
  if (!traexManifestComboIsConsistent(provenance.manifest)) {
    return { state: 'unknown', reason: 'identity-unprovable', entry };
  }
  const install = resolveInstallIdentity(entry);
  if (!install) return { state: 'unknown', reason: 'install-entry-missing', entry };
  const releaseDir = releaseDirForExecutable(install.path);
  const signature = traexReleaseSignature(releaseDir, install.path);
  if (!signature) return { state: 'unknown', reason: 'identity-unprovable', entry };
  // Register this proof as the newest generation for the install path BEFORE
  // the async capture; a concurrent newer proof will advance the epoch.
  const epoch = ++freshProofEpochSeq;
  freshProofEpochs.set(install.path, epoch);
  // Strong before-stamp (includes ctimeNs) so a stat-preserving rewrite during
  // the capture window is visible even though the mtime-only signature is not.
  const stampBefore = traexReleaseStabilityStamp(releaseDir, install.path);
  if (!stampBefore) return { state: 'unknown', reason: 'identity-unprovable', entry };
  let content: Awaited<ReturnType<typeof captureTraexReleaseIdentity>>;
  try {
    content = await captureTraexReleaseIdentity(releaseDir, install.path, { skipCache: true });
  } catch {
    return { state: 'unknown', reason: 'identity-unprovable', entry };
  }
  // The source must not have switched while the hashes were being taken:
  // compare the capture's own mtime signature and the ctime-bearing stamp.
  const stampAfter = traexReleaseStabilityStamp(releaseDir, install.path);
  if (content.sourceSignature !== signature
    || traexReleaseSignature(releaseDir, install.path) !== signature
    || stampAfter !== stampBefore) {
    return { state: 'unknown', reason: 'content-identity-pending', entry };
  }
  // Out-of-order completion: a newer fresh proof for this install path has
  // started. This stale result must neither overwrite the shared cache nor
  // return a decisive verdict; the caller keeps the claim and retries.
  if (freshProofEpochs.get(install.path) !== epoch) {
    return { state: 'unknown', reason: 'content-identity-pending', entry };
  }
  installContentChecks.set(install.path, {
    signature,
    checkedAt: Date.now(),
    comboKey: content.comboKey,
  });
  return {
    state: content.comboKey === provenance.manifest.comboKey ? 'current' : 'stale',
    entry, running, installAtSpawn: running, launchTargetIdentity: running,
    snapshotContentKey: provenance.manifest.comboKey, install,
  };
}

/**
 * Compare the process's actual running executable with the install entry it
 * was launched from.
 *
 * Only `stale` may drive an automatic reclaim. Every unavailable input is
 * `unknown`: macOS (no proven running-identity source), a worker that has not
 * attested yet, an adopted/launcher process, an install entry that no longer
 * resolves, or an entry that did not name the running image at spawn.
 *
 * A managed launch now execs a frozen snapshot, so `cliExe` (the snapshot) and
 * the configured entry are different objects even when nothing changed. The
 * launch is proven by `cliLaunchTargetIdentity`, and the upgrade comparison is
 * made between the configured entry's resolution at spawn and its current
 * resolution. Attestations produced before that split (the entry itself is a
 * snapshot path) are resolved through the snapshot's manifest provenance.
 */
export function observeTraexInstall(
  ds: DaemonSession,
  cliId: string,
  now = Date.now(),
): TraexInstallObservation {
  if (cliId !== 'traex') return { state: 'not-traex' };
  const attestation = ds.localProcessAttestation;
  if (!attestation) return { state: 'unknown', reason: 'no-attestation' };
  const running = attestation.cliExe;
  if (!running) return { state: 'unknown', reason: 'running-identity-unknown' };
  const entry = attestation.cliInstallEntry;
  if (!entry) return { state: 'unknown', reason: 'install-entry-unknown' };

  // Legacy attestation: the entry may already point at the snapshot the
  // process runs. Read the manifest to recover the recorded source install.
  const provenance = readTraexSnapshotProvenance(entry);
  // Preferred path: the worker recorded both the configured entry's spawn
  // identity and the exact object it exec'd. The configured entry is this
  // session's own install path (including any `current` symlink), so resolving
  // it fresh follows the correct install even when snapshots are shared.
  const installAtSpawn = attestation.cliInstallAtSpawn;
  const launchTargetIdentity = attestation.cliLaunchTargetIdentity;
  if (installAtSpawn && launchTargetIdentity) {
    if (!sameExecutableObject(running, launchTargetIdentity)) {
      return { state: 'unknown', reason: 'launch-unproven', entry };
    }
    const install = cachedInstallIdentity(entry, now);
    if (!install) return { state: 'unknown', reason: 'install-entry-missing', entry };
    const comparison = compareRunningToInstall(installAtSpawn, install);
    if (comparison === 'unknown') return { state: 'unknown', reason: 'identity-unprovable', entry };
    return { state: comparison, entry, running, installAtSpawn, launchTargetIdentity, install };
  }

  if (provenance) {
    const snapshotInstall = cachedInstallIdentity(entry, now);
    if (!snapshotInstall) return { state: 'unknown', reason: 'install-entry-missing', entry };
    if (!sameExecutableObject(running, snapshotInstall)) {
      return { state: 'unknown', reason: 'launch-unproven', entry };
    }
    if (!provenance.sourceSignature) {
      return { state: 'unknown', reason: 'identity-unprovable', entry };
    }
    // Legacy attestations name the shared snapshot as their entry; the
    // manifest's sourceReleaseDir is only the first creator's install and a
    // content-addressed snapshot may be shared by several installs. Re-validate
    // that exact recorded directory directly; never chase its sibling current
    // link, which would follow another install. A missing/half-published source
    // stays unknown and never authorizes a reclaim.
    const source = observeTraexSnapshotSource(
      provenance.sourceReleaseDir, provenance.sourceSignature,
    );
    if (!source) return { state: 'unknown', reason: 'install-entry-missing', entry };
    return {
      state: source.signature === provenance.sourceSignature ? 'current' : 'stale',
      entry, running,
      installAtSpawn: snapshotInstall, launchTargetIdentity: snapshotInstall,
      sourceReleaseDir: provenance.sourceReleaseDir, sourceSignature: provenance.sourceSignature,
      install: source.install,
    };
  }

  // A cohort follower records the exact snapshot it exec'd but deliberately
  // leaves `cliInstallAtSpawn` unset (the disk install is newer). Before the
  // content-based reattach proof, the process must still be proven to run that
  // recorded launch target; otherwise an unlinked/replaced image could be
  // mislabelled as the old snapshot.
  if (!installAtSpawn && launchTargetIdentity && !sameExecutableObject(running, launchTargetIdentity)) {
    return { state: 'unknown', reason: 'launch-unproven', entry };
  }

  // Persistent reattach has no launch-target attestation: its "install at
  // spawn" was read while attaching, possibly AFTER the upgrade. Recover the
  // actual running content from the verified snapshot instead. Keep
  // following this worker's configured entry, so explicit old-release pins
  // stay current and a rollback cancels a queued reclaim normally.
  const snapshotObservation = observeReattachedTraexSnapshot(running, entry, now);
  if (snapshotObservation) return snapshotObservation;

  // Direct (non-snapshot) launch: the process must run the very object the
  // configured entry named at spawn, and the entry must still name it.
  if (!installAtSpawn) return { state: 'unknown', reason: 'install-at-spawn-unknown', entry };
  if (!sameExecutableObject(running, installAtSpawn)) return { state: 'unknown', reason: 'launch-unproven', entry };
  const install = cachedInstallIdentity(entry, now);
  if (!install) return { state: 'unknown', reason: 'install-entry-missing', entry };
  const comparison = compareRunningToInstall(installAtSpawn, install);
  if (comparison === 'unknown') return { state: 'unknown', reason: 'identity-unprovable', entry };
  return { state: comparison, entry, running, installAtSpawn, install };
}

/** Unit-test seam: the cache is daemon-wide by design, so tests that change a
 *  fixture install entry need a deterministic reset. */
export function __testOnly_resetTraexInstallWatch(): void {
  installIdentityCache.clear();
  installContentChecks.clear();
  freshProofEpochs.clear();
  freshProofEpochSeq = 0;
}
