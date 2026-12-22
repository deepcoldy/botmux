# Botmux Desktop

正式版本会随 `v*` tag 在 GitHub Release 中提供 Apple Developer ID 签名并完成公证的原生 Swift + WKWebView `Botmux.app` 安装包（按架构拆分为 `Botmux-<ver>-mac-arm64.dmg/.zip` 与 `Botmux-<ver>-mac-x64.dmg/.zip`，要求 macOS 13.0+）。源码 checkout 可按下面方式进行本地 ad-hoc 构建与安装。

## 正式发布

`.github/workflows/release.yml` 的 `desktop` job 在 `macos-15` runner 上复用 `sign-darwin-binaries` 已编译并 Developer ID 签好 `--identifier com.botmux.cli` 的 `botmux-darwin-arm64` / `botmux-darwin-x64`（tag push 路径；`workflow_dispatch` 刷新已有 Release 时 checkout 固定在目标 tag，由 `scripts/prepare-macos-desktop-binaries.sh` 从该 tag 源码重新编译双架构 CLI——不把可被有附件写权限者替换的 Release 资产作为 Developer ID 签名输入；早于原生 Swift 管线的旧 tag 会在该步骤明确报错拒绝），通过 `scripts/release-native-macos-desktop.sh` 与 `scripts/build-native-desktop.mjs` 完成双架构原生 Swift 外壳构建、Developer ID hardened runtime 签名、Apple `notarytool` 公证与 `stapler` 盖章，以及 `codesign --verify --deep --strict` + `spctl --assess` + `xcrun stapler validate` 校验，再由 `attach-desktop-assets` / `refresh-desktop-assets` 上传到同一个 GitHub Release。

签名 job 只接受仓库所有者发起或重新运行，并且必须通过受保护的 `macos-signing` Environment 审批。以下凭据配置为该 Environment 的 Secrets，不应配置成仓库级 Secrets：

- `MAC_CSC_LINK`
- `MAC_CSC_KEY_PASSWORD`
- `APPLE_API_KEY_P8`
- `APPLE_API_KEY_ID`
- `APPLE_API_ISSUER`

内嵌在 `Botmux.app/Contents/Resources/bin/botmux` 的单文件 CLI 固定保留 `--identifier com.botmux.cli` 与 `build/entitlements.mac.plist`（含 `disable-library-validation`，用于运行时加载内嵌的 canvas native），与 `scripts/sign-macos-cli-binaries.sh` 保持同一 designated requirement，确保首次自更新 `~/.botmux/app-runtime/botmux` 后 macOS TCC 权限不会漂移。外层 `Botmux.app` 不带 `--deep` 单独签名，保留 `com.botmux.desktop` 身份。

其他 contributor 从分支推送 canary、beta、rc 或其它 prerelease tag 时，仍会发布对应的 npm dist-tag 和 GitHub prerelease，但签名 job 会被跳过，因此不会读取签名凭据，也不会生成 macOS 附件。预览版 CLI 仍使用 ad-hoc 签名；正式版缺少成功的 CLI 签名产物时会直接拒绝发布。

需要为已有版本重新生成桌面附件时，可以手动运行 `Release` workflow 并填写 `release_tag`。该模式只覆盖对应 Release 的 macOS 附件并校验上传内容，不会再次发布 npm、修改 tag 或改写 Release 正文。

## 本地原生构建

要求 macOS 13.0+、Node.js 22+、bun，以及 Xcode 自带的 Swift 工具链。在仓库根目录执行：

```bash
bun install --frozen-lockfile
bun run build
bun scripts/build-native-desktop.mjs --arch arm64 --dmg --zip --install
```

常用参数：

- `--arch arm64|x64`：指定目标架构（默认当前宿主机架构）
- `--binary <path>`：复用已编好的 darwin 单文件二进制，跳过重新编译
- `--skip-binary`：复用上次编出的本地二进制
- `--dmg` / `--zip`：生成带 `/Applications` 软链的 `.dmg` 与 `ditto` 打包的 `.zip`
- `--install` / `--no-open`：覆盖安装到 `/Applications/Botmux.app`
- `--pack-existing`：只打包指定输出目录里已经构建并签名的 App

`scripts/build-desktop-icons.mjs` 会在需要时从 Dashboard 产品图标生成 App 与菜单栏资源。构建脚本还会校验 Mach-O 架构、内外层签名身份，并在本机架构上执行内嵌 CLI 的 `--version` 冒烟检查。

## 更新

拉取最新源码后重新执行依赖安装、`bun run build` 与上述原生构建命令即可。这个流程只更新 App 本体及其内嵌种子运行时，不会变更全局 CLI。App 首次启动会把种子植入 `~/.botmux/app-runtime/botmux`，之后由原生宿主负责运行时自更新与 fleet 协同。

App 与命令行继续共用 `~/.botmux` 中的机器人配置、会话、日志和 fleet 状态（`~/.botmux/fleet-state.json`），不会删除用户配置。

这个本地安装方式只适合本机体验和开发，产出使用 ad-hoc 签名；分发安装包请走正式发布流程。
