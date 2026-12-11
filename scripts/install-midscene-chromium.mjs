#!/usr/bin/env node
/** Resilient Chromium installation for the two Midscene jobs. */
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { runWithRetry } from './ci-net-retry.mjs';

// Playwright's ubuntu24.04 Chromium list. Kept free of its deprecated font and
// X11 tool packages: CI runs headless Chromium and installs Noto separately.
export const CHROMIUM_CORE_PACKAGES = Object.freeze([
  'libasound2t64',
  'libatk-bridge2.0-0t64',
  'libatk1.0-0t64',
  'libatspi2.0-0t64',
  'libcairo2',
  'libcups2t64',
  'libdbus-1-3',
  'libdrm2',
  'libfontconfig1',
  'libfreetype6',
  'libgbm1',
  'libglib2.0-0t64',
  'libnspr4',
  'libnss3',
  'libpango-1.0-0',
  'libx11-6',
  'libxcb1',
  'libxcomposite1',
  'libxdamage1',
  'libxext6',
  'libxfixes3',
  'libxkbcommon0',
  'libxrandr2',
]);

export async function installMidsceneChromium(deps = {}) {
  const run = deps.run ?? runWithRetry;
  let code = await run('sudo', ['apt-get', 'update', '-qq']);
  if (code !== 0) return code;

  // Download the browser independently: a system-package problem must not
  // discard a successful Playwright download or turn it into an apt failure.
  code = await run('bun', ['x', 'playwright', 'install', 'chromium']);
  if (code !== 0) return code;

  code = await run('bun', ['x', 'playwright', 'install-deps', 'chromium']);
  if (code !== 0) {
    console.warn(
      'playwright install-deps failed (Ubuntu 24.04 may reject the removed ' +
      'fonts-freefont-ttf package); installing the core Chromium libraries without that font.',
    );
    code = await run('sudo', [
      'apt-get', 'install', '-y', '--no-install-recommends',
      ...CHROMIUM_CORE_PACKAGES,
    ]);
    if (code !== 0) return code;
  }

  // The E2E prerequisite check explicitly looks for CJK and emoji fonts.
  return run('sudo', [
    'apt-get', 'install', '-y', '--no-install-recommends',
    'fonts-noto-cjk', 'fonts-noto-color-emoji',
  ]);
}

function invokedDirectly() {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
}

if (invokedDirectly()) {
  process.exitCode = await installMidsceneChromium();
}
