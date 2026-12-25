/**
 * Pinned herdr-core release used by both the runtime installer and the
 * standalone-binary build. Linux artifacts are static, so the glibc and musl
 * Botmux targets deliberately share the same archive.
 *
 * Archive hashes come from releases.herdr.dev/core/0.1.23/manifest.json.
 * Binary hashes and sizes were measured after extracting the single top-level
 * `herdr-core` regular file from the verified archives (2026-12-20).
 */
export const HC_PREBUILT_VERSION = '0.1.23';

export interface HcPrebuiltTarget {
  readonly releaseTarget: 'linux-x86_64' | 'linux-aarch64' | 'macos-x86_64' | 'macos-aarch64';
  readonly url: string;
  readonly archiveBytes: number;
  readonly archiveSha256: string;
  readonly binaryBytes: number;
  readonly binarySha256: string;
}

const release = (target: HcPrebuiltTarget['releaseTarget']): string =>
  `https://releases.herdr.dev/core/${HC_PREBUILT_VERSION}/herdr-core-${target}.tar.gz`;

export const HC_PREBUILT_TARGETS = {
  'linux-x64': {
    releaseTarget: 'linux-x86_64',
    url: release('linux-x86_64'),
    archiveBytes: 3_407_044,
    archiveSha256: 'c2779a183d8dae5183e08a3492b7fcb24e95d5da26386428365a884a9c02066d',
    binaryBytes: 8_598_744,
    binarySha256: '10efdba04b80f46be9c13a68fc28f9293084456f778f60c49f1ed0e4e6eedbee',
  },
  'linux-arm64': {
    releaseTarget: 'linux-aarch64',
    url: release('linux-aarch64'),
    archiveBytes: 3_132_165,
    archiveSha256: '7ea2d4a3ed1d5b8b93331f72666aabf6e219dc73c1791a84ab4ff4a6ef93483d',
    binaryBytes: 7_324_336,
    binarySha256: '87417ce9148f3d6fe9e9da0db11e8f43281d5b4e7ec499cb23a940b16d203054',
  },
  'darwin-x64': {
    releaseTarget: 'macos-x86_64',
    url: release('macos-x86_64'),
    archiveBytes: 6_212_873,
    archiveSha256: 'e0fb56a1ed6209bfff082ad78344e2b5847fbe3122db55df355d5bbb4c2a8e33',
    binaryBytes: 7_805_136,
    binarySha256: '0827660faee1324331b96013bdf6f9aed57b5e802fd9d344ab5933c9230c0f2a',
  },
  'darwin-arm64': {
    releaseTarget: 'macos-aarch64',
    url: release('macos-aarch64'),
    archiveBytes: 5_610_084,
    archiveSha256: '42627cb9328d181b80aaa82f64e4f404fd7df12f9f8c723269d7208d5ea76d09',
    binaryBytes: 6_884_400,
    binarySha256: 'afd6f11c0ba7cc84ed69b5dd4eced3d997d72e8db2ed527b8bacc1fa5064f66d',
  },
} as const satisfies Record<string, HcPrebuiltTarget>;

export type HcPrebuiltPlatformKey = keyof typeof HC_PREBUILT_TARGETS;

export function hcPrebuiltFor(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): HcPrebuiltTarget | undefined {
  if (platform !== 'linux' && platform !== 'darwin') return undefined;
  if (arch !== 'x64' && arch !== 'arm64') return undefined;
  return HC_PREBUILT_TARGETS[`${platform}-${arch}` as HcPrebuiltPlatformKey];
}

export function pinnedHcTargetForBuild(platform: NodeJS.Platform, arch: string): HcPrebuiltTarget {
  const target = hcPrebuiltFor(platform, arch);
  if (!target) throw new Error(`No pinned herdr-core for ${platform}-${arch}`);
  return target;
}
