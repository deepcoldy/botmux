#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);

let apply = false;
let link = false;
let botmuxBin = process.env.BOTMUX_BIN || 'botmux';

for (let i = 0; i < args.length; i += 1) {
  const arg = args[i];
  if (arg === '--apply') apply = true;
  else if (arg === '--link') link = true;
  else if (arg === '--botmux-bin' && args[i + 1]) {
    botmuxBin = args[i + 1];
    i += 1;
  } else if (arg === '--help' || arg === '-h') {
    console.log([
      'Usage: node install-plugin.mjs [--apply] [--link] [--botmux-bin <path>]',
      '',
      'Builds dist/ via build.mjs. Without --apply, prints the install command without modifying ~/.botmux.',
    ].join('\n'));
    process.exit(0);
  }
}

const EXEC_TIMEOUT_MS = 120_000;

execFileSync(process.execPath, [join(root, 'build.mjs')], {
  stdio: 'inherit',
  shell: false,
  timeout: EXEC_TIMEOUT_MS,
});

const installArgs = ['plugin', 'install', root, ...(link ? ['--link'] : [])];
if (!apply) {
  console.log('Build complete. Plugin was NOT installed automatically.');
  console.log(`Run with --apply or execute: ${botmuxBin} ${installArgs.join(' ')}`);
  process.exit(0);
}

execFileSync(botmuxBin, installArgs, {
  stdio: 'inherit',
  shell: false,
  timeout: EXEC_TIMEOUT_MS,
});
