// Fetch and verify the exact herdr-core archive for a compiled target.
// Runtime installation lives in src/setup/hc-prebuilt.ts; this helper only
// prepares the file asset that bun build --compile embeds.
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { defaultHcInstallIo, verifyHcArchive } from '../src/setup/hc-prebuilt.ts';
import { HC_PREBUILT_VERSION, pinnedHcTargetForBuild } from '../src/setup/hc-prebuilt-manifest.ts';

export async function resolveHcBuildAsset(platform, arch, cacheRoot) {
  const target = pinnedHcTargetForBuild(platform, arch);
  const dir = join(cacheRoot, 'hc', HC_PREBUILT_VERSION, target.releaseTarget);
  mkdirSync(dir, { recursive: true });
  const binaryPath = join(dir, 'herdr-core');
  const licensePath = join(dir, 'LICENSE');
  const noticesPath = join(dir, 'THIRD-PARTY-NOTICES');
  const downloadDir = mkdtempSync(join(cacheRoot, 'hc-download-'));
  try {
    const io = defaultHcInstallIo();
    const archive = await io.download(target.url, target.archiveBytes + 1);
    const verified = verifyHcArchive(archive, target);
    writeFileSync(binaryPath, verified.binary, { mode: 0o755 });
    writeFileSync(licensePath, verified.license, { mode: 0o600 });
    writeFileSync(noticesPath, verified.thirdPartyNotices, { mode: 0o600 });
  } finally {
    rmSync(downloadDir, { recursive: true, force: true });
  }
  return {
    path: binaryPath,
    sha256: target.binarySha256,
    license: readFileSync(licensePath, 'utf8'),
    thirdPartyNotices: readFileSync(noticesPath, 'utf8'),
  };
}
