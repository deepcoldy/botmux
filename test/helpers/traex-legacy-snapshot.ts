import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  captureTraexReleaseIdentity,
  TRAEX_SNAPSHOT_COMPLETE,
  TRAEX_SNAPSHOT_MANIFEST,
  type TraexSnapshotManifest,
} from '../../src/services/traex-runtime-snapshot.js';

export interface LegacyTraexSnapshotFixture {
  dir: string;
  traexPath: string;
  helperPath?: string;
  installationPath?: string;
  comboKey: string;
  reused: boolean;
  manifest: TraexSnapshotManifest;
}

function publishedIdentity(file: string) {
  const stat = statSync(file, { bigint: true });
  return {
    devIno: `${stat.dev}:${stat.ino}`,
    size: Number(stat.size),
    mtimeNs: stat.mtimeNs.toString(),
  };
}

/** Build the on-disk shape written by older releases, exclusively inside a
 *  test's temporary directory. This is a fixture, not a production launcher. */
export async function writeLegacyTraexSnapshot(input: {
  releaseDir: string;
  executablePath?: string;
  snapshotsRoot: string;
}): Promise<LegacyTraexSnapshotFixture> {
  const identity = await captureTraexReleaseIdentity(input.releaseDir, input.executablePath);
  const dir = join(input.snapshotsRoot, identity.comboKey);
  const traexPath = join(dir, 'traex');
  const manifestPath = join(dir, TRAEX_SNAPSHOT_MANIFEST);
  if (existsSync(join(dir, TRAEX_SNAPSHOT_COMPLETE)) && existsSync(manifestPath)) {
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as TraexSnapshotManifest;
    return {
      dir,
      traexPath,
      ...(manifest.helper ? { helperPath: join(dir, 'traex-code-mode-host') } : {}),
      ...(manifest.installation ? { installationPath: join(dir, 'trae-installation.json') } : {}),
      comboKey: manifest.comboKey,
      reused: true,
      manifest,
    };
  }

  mkdirSync(dir, { recursive: true });
  copyFileSync(identity.traex, traexPath);
  chmodSync(traexPath, 0o755);
  if (identity.helper) {
    copyFileSync(identity.helper, join(dir, 'traex-code-mode-host'));
    chmodSync(join(dir, 'traex-code-mode-host'), 0o755);
  }
  if (identity.installation) copyFileSync(identity.installation, join(dir, 'trae-installation.json'));
  const manifest: TraexSnapshotManifest = {
    version: 1,
    comboKey: identity.comboKey,
    sourceReleaseDir: identity.releaseDir,
    ...(identity.sourceSignature ? { sourceSignature: identity.sourceSignature } : {}),
    traex: { sha256: identity.hashes.traex, ...publishedIdentity(traexPath) },
    ...(identity.helper ? {
      helper: { sha256: identity.hashes.helper!, ...publishedIdentity(join(dir, 'traex-code-mode-host')) },
    } : {}),
    ...(identity.installation ? {
      installation: { sha256: identity.hashes.installation!, ...publishedIdentity(join(dir, 'trae-installation.json')) },
    } : {}),
    createdAt: new Date().toISOString(),
    verified: true,
  };
  writeFileSync(manifestPath, JSON.stringify(manifest));
  writeFileSync(join(dir, TRAEX_SNAPSHOT_COMPLETE), `${identity.comboKey}\n`);
  return {
    dir,
    traexPath,
    ...(identity.helper ? { helperPath: join(dir, 'traex-code-mode-host') } : {}),
    ...(identity.installation ? { installationPath: join(dir, 'trae-installation.json') } : {}),
    comboKey: identity.comboKey,
    reused: false,
    manifest,
  };
}
