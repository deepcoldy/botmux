# Third-party notices

Botmux embeds and distributes **herdr-core 0.1.23** as the integrated `hc`
persistent-session backend and the automatic fallback when tmux is unavailable.
Upstream: <https://github.com/herdrdev/herdr-core>. herdr-core is licensed under
**Apache-2.0**.

The build accepts only the exact upstream archives and SHA256 digests pinned in
`src/setup/hc-prebuilt-manifest.ts`; Linux binaries are static, and macOS uses
the official signed release. The corresponding license and upstream third-party
notices are included verbatim:

- [`licenses/herdr-core-LICENSE`](licenses/herdr-core-LICENSE)
- [`licenses/herdr-core-THIRD-PARTY-NOTICES`](licenses/herdr-core-THIRD-PARTY-NOTICES)

At runtime, source installations extract these files beside the managed binary
as `herdr-core.LICENSE` and `herdr-core.THIRD-PARTY-NOTICES`. Standalone builds
carry the same texts in their embedded asset and write them when releasing the
binary into Botmux's data-root `bin/` directory. Platform npm subpackages also
ship them as `LICENSE-herdr-core` and `THIRD-PARTY-NOTICES-herdr-core`.

Botmux itself remains MIT-licensed; see [`LICENSE`](LICENSE).
