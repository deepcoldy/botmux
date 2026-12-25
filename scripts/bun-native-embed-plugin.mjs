// Bun build plugin: make botmux's native/file assets AND the Dashboard frontend
// survive `bun build --compile`.
//
// @napi-rs/canvas resolves its native binding dynamically, so the build injects
// the exact target .node as an embedded asset. herdr-core is likewise embedded
// as a pinned file asset, replacing src/setup/hc-embedded-asset.js with its
// target-specific path, hash and license texts. The Dashboard's static files
// receive the same treatment. No native PTY loader or sidecar remains.

import { readFileSync } from 'node:fs';
import { buildDashboardEmbedPreamble } from './generate-dashboard-embed.mjs';

/**
 * @param {{ hcAsset: { path: string, sha256: string, license: string,
 *           thirdPartyNotices: string }, skiaNode?: string|null,
 *           nativeStatusRelay?: { path: string, sha256: string } }} opts
 */
export function makeNativeEmbedPlugin({ hcAsset, skiaNode = null, nativeStatusRelay }) {
  return {
    name: 'botmux-native-embed',
    setup(build) {
      if (nativeStatusRelay) {
        // A file asset remains inside the standalone binary. Linux executes
        // the verified bytes from a sealed memfd, never from a cache path.
        build.onLoad({ filter: /[\\/]dist[\\/]core[\\/]program-status-native-asset\.js$/ }, () => ({
          contents: `import path from ${JSON.stringify(nativeStatusRelay.path)} with { type: 'file' };
            export const nativeStatusRelayAsset = { path, sha256: ${JSON.stringify(nativeStatusRelay.sha256)} };`,
          loader: 'js',
        }));
      }

      build.onLoad({ filter: /[\\/]dist[\\/]setup[\\/]hc-embedded-asset\.js$/ }, () => ({
        contents: `import path from ${JSON.stringify(hcAsset.path)} with { type: 'file' };
          export const hcEmbeddedAsset = {
            path,
            sha256: ${JSON.stringify(hcAsset.sha256)},
            license: ${JSON.stringify(hcAsset.license)},
            thirdPartyNotices: ${JSON.stringify(hcAsset.thirdPartyNotices)},
          };`,
        loader: 'js',
      }));

      // @napi-rs/canvas honors NAPI_RS_NATIVE_LIBRARY_PATH. Its loader has no
      // later fallback once that variable is set, so the embedded binding is
      // authoritative and fail-closed. Screenshot capture imports canvas lazily:
      // a missing optional native degrades only image rendering, not startup.
      if (skiaNode) {
        build.onLoad({ filter: /@napi-rs[\\/]canvas[\\/]js-binding\.js$/ }, (args) => {
          const original = readFileSync(args.path, 'utf8');
          // This file is CommonJS (`module` / `require` below). An ESM file
          // import here worked in JIT bundles but AOT rejects the mixed module
          // systems (TS100106). Static require embeds the native, while
          // require.resolve yields its runtime /$bunfs path for canvas's loader.
          const preamble = `
            const embeddedSkiaPath = require.resolve(${JSON.stringify(skiaNode)});
            require(${JSON.stringify(skiaNode)});
            if (!process.env.NAPI_RS_NATIVE_LIBRARY_PATH) {
              process.env.NAPI_RS_NATIVE_LIBRARY_PATH = embeddedSkiaPath;
            }
          `;
          return { contents: preamble + '\n' + original, loader: 'js' };
        });
      }

      // The Dashboard resolves its frontend through __dirname, which is virtual
      // in a compiled binary. Prepend embedded-file imports and the request map.
      build.onLoad({ filter: /[\\/]dist[\\/]dashboard\.js$/ }, (args) => {
        const original = readFileSync(args.path, 'utf8');
        return { contents: buildDashboardEmbedPreamble() + '\n' + original, loader: 'js' };
      });
    },
  };
}
