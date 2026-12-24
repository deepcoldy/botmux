import { spawn } from 'node:child_process';
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tsRunnerPrefix } from './ts-runner.js';

// The TUI and service have the same image but disjoint ancestry. As in 2.6.4,
// only the shell below the service's PTY helper gets the invocation identity.
export function openCodeServiceFixture(
  home: string,
  dataDir: string,
  options: { ptyLayout?: 'versioned' | 'flat' } = {},
) {
  const binary = join(home, 'opencode');
  const state = join(home, '.local/state');
  const cache = join(home, '.cache');
  const ptyVersionDir = join(cache, 'opencode/bin/opencode-pty/0.6.1-test');
  // Real 2.6.4 extracts to opencode-pty/<version>-<sha>/opencode-pty. The flat
  // layout is a negative fixture: the origin checker must reject a helper that
  // sits directly in opencode-pty/ with no version segment.
  const ptyDir = options.ptyLayout === 'flat'
    ? join(cache, 'opencode/bin/opencode-pty')
    : ptyVersionDir;
  mkdirSync(join(state, 'opencode'), { recursive: true });
  mkdirSync(ptyDir, { recursive: true });
  copyFileSync('/bin/bash', binary);
  copyFileSync('/bin/bash', join(ptyDir, 'opencode-pty'));
  const ptyHelper = `$XDG_CACHE_HOME/opencode/bin/opencode-pty/${
    options.ptyLayout === 'flat' ? 'opencode-pty' : '0.6.1-test/opencode-pty'
  }`;
  writeFileSync(join(home, 'serve'), `
    printf '{"pid":%d}' "\${REGISTER_PID:-$$}" > "$XDG_STATE_HOME/opencode/service.json"
    shift
    cd "$1" || exit 1
    shift
    "${ptyHelper}" -c 'OPENCODE_SESSION_ID="$NATIVE" "$@"; exit $?' pty "$@"
    exit $?
  `);
  const base = { HOME: home, XDG_STATE_HOME: state, XDG_CACHE_HOME: cache, SESSION_DATA_DIR: dataDir };
  return {
    binary,
    thinClient(sessionId: string, clientBinary: string = binary) {
      return spawn(clientBinary, ['-c', 'read -r line'], {
        env: { ...base, BOTMUX_SESSION_ID: sessionId }, stdio: ['pipe', 'ignore', 'ignore'],
      });
    },
    tool(script: string, args: string[], env: NodeJS.ProcessEnv) {
      const { command, prefixArgs } = tsRunnerPrefix();
      return {
        command: binary,
        args: ['serve', '--service', process.cwd(), command, ...prefixArgs, script, ...args],
        options: { cwd: home, env: { ...env, ...base, NATIVE: env.OPENCODE_SESSION_ID, OPENCODE_SESSION_ID: undefined } },
      };
    },
  };
}
