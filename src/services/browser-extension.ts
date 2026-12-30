import { spawn } from 'node:child_process';
import type { BrowserExtensionConfig } from '../core/codex-browser-config.js';

export interface ExtensionProcess {
  ready: Promise<void>;
  /** Resolves when a ready provider exits before cleanup was requested. */
  unexpectedExit: Promise<void>;
  close(): Promise<void>;
}

// One process owns one temporary change. EOF also requests cleanup if the
// parent disappears. Neither the provider's output nor its path is tool data.
export function launchExtension(config: BrowserExtensionConfig, tabId: string): ExtensionProcess {
  const { executable, id, origin } = config;
  const child = spawn(executable, [], {
    stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true,
    env: { PATH: process.env.PATH, HOME: process.env.HOME, SystemRoot: process.env.SystemRoot },
  });
  let closing: Promise<void> | undefined;
  let failed = false;
  let started = false;
  let reportUnexpectedExit!: () => void;
  const unexpectedExit = new Promise<void>(resolve => { reportUnexpectedExit = resolve; });
  const exited = new Promise<boolean>(resolve => {
    child.once('error', () => resolve(child.pid === undefined));
    child.once('close', code => {
      if (started && !closing) reportUnexpectedExit();
      resolve((!!closing || !started) && code === 0 && !failed);
    });
  });
  const ready = new Promise<void>((resolve, reject) => {
    const fail = () => reject(new Error('Browser extension failed to start'));
    const timer = setTimeout(fail, 30_000);
    let response = '';
    child.stdout.on('data', (chunk: Buffer) => {
      // Bound untrusted output even if a provider never sends a newline.
      if (response.length + chunk.length > 6) {
        failed = true;
        fail();
        child.stdin.end();
        return;
      }
      response += chunk.toString('utf8');
      if (response === 'ready\n') {
        clearTimeout(timer);
        started = true;
        resolve();
      }
    });
    child.stdin.on('error', fail);
    child.stdout.on('error', fail);
    void exited.then(() => { clearTimeout(timer); fail(); });
    child.stdin.write(JSON.stringify({ version: 1, id, origin, tabId }) + '\n');
  });
  return {
    ready,
    unexpectedExit,
    close() {
      return closing ??= new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          child.kill('SIGKILL');
          reject(new Error('Browser extension cleanup timed out'));
        }, 10_000);
        child.stdin.end();
        void exited.then(ok => {
          clearTimeout(timer);
          if (ok) resolve();
          else reject(new Error('Browser extension cleanup not confirmed'));
        });
      });
    },
  };
}
