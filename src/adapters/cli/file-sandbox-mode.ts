import type { SandboxMode } from './sandbox-mode.js';

/** Narrow the public four-mode config to the three values accepted by the OS
 * file-sandbox stack. Kept in a dependency-free module so partial mocks of the
 * broader sandbox-mode helpers cannot accidentally erase this safety boundary. */
export function fileSandboxOnlyMode(mode: SandboxMode): 'off' | 'oncall' | 'scratch' {
  return mode === 'readonly' ? 'off' : mode;
}
