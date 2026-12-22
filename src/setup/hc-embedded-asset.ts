export interface HcEmbeddedAsset {
  /** Bun virtual file path for the pinned target binary. */
  readonly path: string;
  readonly sha256: string;
  readonly license: string;
  readonly thirdPartyNotices: string;
}

// Source/Node development has no embedded file. scripts/build-bun-binary.mjs
// replaces this module through the native-embed plugin with the exact pinned
// target's file asset and license texts.
export const hcEmbeddedAsset: HcEmbeddedAsset | undefined = undefined;
