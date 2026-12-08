import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { runTraexRuntimeStatusCommand } from '../src/cli/traex-runtime-status.js';
import { acquireTraexRuntimeLease } from '../src/services/traex-runtime-gate.js';

// 非文本断言：通过导出的命令函数跑真实域解析与 registry，断言输出内容与退出码，
// 不读 src 文本、不钉文案措辞。
describe('botmux traex-runtime status', () => {
  const dirs: string[] = [];

  afterEach(() => {
    vi.restoreAllMocks();
    while (dirs.length > 0) {
      const dir = dirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  function tempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    dirs.push(dir);
    return dir;
  }

  /** Minimal TRAE release layout consumed by the snapshot materialiser. */
  function release(content: string): string {
    const dir = tempDir('botmux-status-release-');
    writeFileSync(join(dir, 'traex'), `traex-${content}`);
    writeFileSync(join(dir, 'traex-code-mode-host'), `helper-${content}`);
    writeFileSync(join(dir, 'trae-installation.json'), `{"version":"${content}"}`);
    return dir;
  }

  function captureStreams(): { stdout: () => string; stderr: () => string } {
    const out: string[] = [];
    const err: string[] = [];
    vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: unknown) => {
      out.push(String(chunk));
      return true;
    }) as typeof process.stdout.write);
    vi.spyOn(process.stderr, 'write').mockImplementation(((chunk: unknown) => {
      err.push(String(chunk));
      return true;
    }) as typeof process.stderr.write);
    return { stdout: () => out.join(''), stderr: () => err.join('') };
  }

  it('prints usage for --help and exits 0', async () => {
    const streams = captureStreams();
    const code = await runTraexRuntimeStatusCommand(['--help']);
    expect(code).toBe(0);
    expect(streams.stdout()).toContain('usage: botmux traex-runtime status');
  });

  it('rejects unknown arguments with exit 2 and a usage error', async () => {
    const streams = captureStreams();
    const code = await runTraexRuntimeStatusCommand(['--bogus']);
    expect(code).toBe(2);
    expect(streams.stderr()).toContain('unknown argument --bogus');
    expect(streams.stderr()).toContain('usage: botmux traex-runtime status');
  });

  it('reports an empty domain as JSON with no occupants', async () => {
    const home = tempDir('botmux-status-home-empty-');
    const streams = captureStreams();
    const code = await runTraexRuntimeStatusCommand(['--json', '--trae-home', home]);
    expect(code).toBe(0);
    const payload = JSON.parse(streams.stdout()) as {
      domainKey: string;
      registryPath: string;
      occupants: unknown[];
    };
    expect(payload.domainKey).toBeTruthy();
    expect(payload.registryPath).toContain('.botmux-traex-runtime');
    expect(payload.occupants).toEqual([]);
  });

  it('lists the live occupying session with owner fingerprints in JSON and text', async () => {
    const home = tempDir('botmux-status-home-');
    const snapshotsRoot = tempDir('botmux-status-snapshots-');
    const lease = await acquireTraexRuntimeLease({
      traeHome: home,
      releaseDir: release('old'),
      workerPid: process.pid,
      daemonPid: process.pid,
      snapshotsRoot,
      sessionId: 'sess-status-1',
      larkAppId: 'cli_status_test',
    });
    expect(lease.kind).toBe('granted');
    if (lease.kind !== 'granted') return;

    const jsonStreams = captureStreams();
    const jsonCode = await runTraexRuntimeStatusCommand(['--json', '--trae-home', home]);
    expect(jsonCode).toBe(0);
    const payload = JSON.parse(jsonStreams.stdout()) as {
      occupants: Array<{
        comboKey: string;
        phase: string;
        liveness: string;
        sessionId?: string;
        larkAppId?: string;
      }>;
    };
    expect(payload.occupants).toHaveLength(1);
    // The status command renders the content key as its 12-char display prefix.
    expect(payload.occupants[0].comboKey).toMatch(/^[0-9a-f]{12}$/);
    expect(payload.occupants[0].sessionId).toBe('sess-status-1');
    expect(payload.occupants[0].larkAppId).toBe('cli_status_test');
    expect(payload.occupants[0].liveness).not.toBe('dead');

    // Text mode renders one occupant line with the content prefix, phase, pid,
    // owner (app/session) and liveness for an operator reading a terminal.
    vi.restoreAllMocks();
    const textStreams = captureStreams();
    const textCode = await runTraexRuntimeStatusCommand(['--trae-home', home]);
    expect(textCode).toBe(0);
    const text = textStreams.stdout();
    expect(text).toContain('cli_status_test/sess-status-1');
    expect(text).toMatch(/^  - [0-9a-f]{12} starting pid=\d+ cli_status_test\/sess-status-1 alive$/m);
  });
});
