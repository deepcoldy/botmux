import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

import { resolveBunExecutable, spawnSyncTsEvalWithRepoImports } from './helpers/ts-runner.js';

const SERVER_PORT = 7_951;
const hex = (n: number) => n.toString(16).toUpperCase().padStart(4, '0');
const stat = (pid: number) => `${pid} (proc ${pid}) S 1 1 1 0 -1 0 0 0 0 0 0 0 0 0 0 0 0 0 ${pid * 10}\n`;

describe('loopback peer scan across runtime shapes', () => {
  it('resolves through the real source-runtime child (Node+tsx or Bun)', () => {
    const root = mkdtempSync(join(tmpdir(), 'peer-scan-source-runtime-'));
    const procRoot = join(root, 'proc');
    try {
      mkdirSync(join(procRoot, '1001', 'fd'), { recursive: true });
      mkdirSync(join(procRoot, 'net'), { recursive: true });
      writeFileSync(join(procRoot, '1001', 'stat'), stat(1_001));
      symlinkSync('socket:[9100001]', join(procRoot, '1001', 'fd', '3'));
      writeFileSync(join(procRoot, 'net', 'tcp'), [
        'header',
        `0: 0100007F:${hex(50_200)} 0100007F:${hex(SERVER_PORT)} 01 00000000:00000000 00:00000000 00000000 1000 0 9100001`,
      ].join('\n'));
      writeFileSync(join(procRoot, 'net', 'tcp6'), '');
      const child = spawnSyncTsEvalWithRepoImports(`
        import { resolveLoopbackPeerProcesses } from ${JSON.stringify(resolve('src/core/loopback-peer-process.ts'))};
        console.log(JSON.stringify(await resolveLoopbackPeerProcesses({
          remoteAddress: '127.0.0.1', remotePort: 50_200, localPort: ${SERVER_PORT}, procRoot: ${JSON.stringify(procRoot)},
        })));
      `, { cwd: resolve('.'), env: process.env, encoding: 'utf8', timeout: 30_000 });
      expect(child.error).toBeUndefined();
      expect(child.status, child.stdout + child.stderr).toBe(0);
      expect(JSON.parse(child.stdout)).toEqual({ ok: true, peer: { pid: 1_001, procStart: '10010' } });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 40_000);

  it('keeps sole-holder and fail-closed semantics after minified compilation', () => {
    // The harness TMPDIR can deliberately be 0700. A privilege-dropping exec
    // needs a fresh world-traversable parent; /tmp itself remains the fence.
    const root = mkdtempSync('/tmp/botmux-peer-scan-compiled-');
    const procRoot = join(root, 'proc');
    const entry = join(root, 'entry.ts');
    const binary = join(root, 'peer-scan-probe');
    try {
      mkdirSync(join(procRoot, 'net'), { recursive: true });
      for (const pid of [1_001, 1_002, 1_003, 1_004, 1_005, 1_006]) {
        mkdirSync(join(procRoot, String(pid), 'fd'), { recursive: true });
        if (pid !== 1_005) writeFileSync(join(procRoot, String(pid), 'stat'), stat(pid));
      }
      const rows = [9_100_001, 9_100_002, 9_100_003, 9_100_004, 9_100_005].map((inode, index) =>
        `${index}: 0100007F:${hex(50_201 + index)} 0100007F:${hex(SERVER_PORT)} 01 00000000:00000000 00:00000000 00000000 1000 0 ${inode}`);
      writeFileSync(join(procRoot, 'net', 'tcp'), ['header', ...rows].join('\n'));
      writeFileSync(join(procRoot, 'net', 'tcp6'), '');
      symlinkSync('socket:[9100001]', join(procRoot, '1001', 'fd', '3'));
      symlinkSync('socket:[9100002]', join(procRoot, '1002', 'fd', '3'));
      symlinkSync('socket:[9100002]', join(procRoot, '1003', 'fd', '3'));
      symlinkSync('socket:[9100003]', join(procRoot, '1004', 'fd', '3'));
      symlinkSync('socket:[9100003]', join(procRoot, '1004', 'fd', '4'));
      symlinkSync('socket:[9100004]', join(procRoot, '1005', 'fd', '3'));
      symlinkSync('socket:[9100005]', join(procRoot, '1006', 'fd', '3'));
      chmodSync(join(procRoot, '1006', 'fd'), 0o000);
      chmodSync(root, 0o755);
      writeFileSync(entry, `
        import { resolveLoopbackPeerProcesses } from ${JSON.stringify(resolve('src/core/loopback-peer-process.ts'))};
        const procRoot = process.argv[2];
        const details: string[] = [];
        const resolvePeer = (remotePort: number) => resolveLoopbackPeerProcesses({
          remoteAddress: '127.0.0.1', remotePort, localPort: ${SERVER_PORT}, procRoot,
          onRefusal: detail => { details.push(String(remotePort) + ':' + detail); },
        });
        console.log(JSON.stringify({
          standalone: process.argv[1]?.startsWith('/$bunfs/') || (globalThis as { Bun?: { isStandaloneExecutable?: boolean } }).Bun?.isStandaloneExecutable === true,
          sole: await resolvePeer(50_201),
          shared: await resolvePeer(50_202),
          duplicate: await resolvePeer(50_203),
          unreadable: await resolvePeer(50_204),
          denied: await resolvePeer(50_205),
          details,
        }));
      `);
      const bun = resolveBunExecutable();
      expect(bun).toBeDefined();
      const built = spawnSync(bun!, ['build', '--compile', '--minify', entry, '--outfile', binary], {
        cwd: resolve('.'), env: process.env, encoding: 'utf8', timeout: 60_000,
      });
      expect(built.error).toBeUndefined();
      expect(built.status, built.stdout + built.stderr).toBe(0);
      rmSync(entry);
      const executed = spawnSync(binary, [procRoot], {
        cwd: root, env: process.env, encoding: 'utf8', timeout: 30_000,
        // Root can read chmod(000), which would bypass the EACCES branch. Run
        // the already-compiled probe as nobody there; non-root CI runs as-is.
        ...(typeof process.getuid === 'function' && process.getuid() === 0 ? { uid: 65_534, gid: 65_534 } : {}),
      });
      expect(executed.error).toBeUndefined();
      expect(executed.status, executed.stdout + executed.stderr).toBe(0);
      expect(JSON.parse(executed.stdout)).toEqual({
        standalone: true,
        sole: { ok: true, peer: { pid: 1_001, procStart: '10010' } },
        shared: { ok: false, reason: 'peer_unresolved' },
        duplicate: { ok: true, peer: { pid: 1_004, procStart: '10040' } },
        unreadable: { ok: false, reason: 'peer_unresolved' },
        denied: { ok: false, reason: 'peer_unresolved' },
        details: [
          '50202:multiple_socket_holders(2)',
          '50204:holder_proc_start_unreadable(pid=1005)',
          '50205:no_socket_holder(fd_eacces=1)',
        ],
      });
    } finally {
      try { chmodSync(join(procRoot, '1006', 'fd'), 0o755); } catch { /* setup may have failed early */ }
      rmSync(root, { recursive: true, force: true });
    }
  }, 90_000);
});
