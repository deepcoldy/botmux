import { inject, vi } from 'vitest';
import { installSessionDataDirFence } from './helpers/session-data-dir-fence.js';
import './helpers/dashboard-i18n-register.js';

// Standalone Chromium fixtures bundle a tiny application directly with esbuild;
// they do not execute the production app's async bootstrap (or this Node setup
// inside the browser). Opt those fixtures into both dictionaries synchronously,
// without adding a static dictionary edge to the production frontend or editing
// every independent fixture. Entry-point fixtures opt in with the same helper.
vi.mock('esbuild', async importOriginal => {
  const actual = await importOriginal<typeof import('esbuild')>();
  const { join } = await import('node:path');
  return {
    ...actual,
    build: async (options: Parameters<typeof actual.build>[0]) => {
      const contents = options.stdin?.contents;
      if (
        !contents
        || !contents.includes('src/dashboard/web')
        || contents.includes('dashboard-i18n-register')
      ) return actual.build(options);
      const register = join(process.cwd(), 'test/helpers/dashboard-i18n-register.ts');
      return actual.build({
        ...options,
        stdin: {
          ...options.stdin,
          contents: `import ${JSON.stringify(register)};\n${contents}`,
        },
      });
    },
  };
});

// Per-file data-dir fence for the e2e project (the unit project gets the same
// via unit-setup.ts). Without it an e2e file inherits the invoking shell's
// SESSION_DATA_DIR — inside a Botmux session that is the live fleet's
// ~/.botmux/data — and every store it touches reads and writes real data.
//
// HOME is deliberately NOT fenced here: e2e files drive real CLIs (claude,
// codex, …) that need the developer's own credentials and config, so only the
// botmux-owned data directory is redirected.
installSessionDataDirFence(inject('testSessionDataRoot'), 'e2e-');
