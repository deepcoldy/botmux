export interface NativeStatusRelayAsset {
  readonly path: string;
  readonly sha256: string;
}

// Only an explicit, native Linux/glibc build embeds the ELF. The normal
// source, cross-compiled and release paths keep the JavaScript relay.
export const nativeStatusRelayAsset: NativeStatusRelayAsset | undefined = undefined;
