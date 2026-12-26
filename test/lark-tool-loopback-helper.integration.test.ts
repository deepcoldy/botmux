import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

import { spawnBunScript } from './helpers/ts-runner.js';

interface ProbeBody {
  peer: { ok: boolean; peer?: { pid: number } };
  details: string[];
  turnId?: string;
  proofRefusal?: string;
}
interface HarnessResult {
  dumpable: number;
  runnerPid: number;
  direct: ProbeBody & { status: number };
  helper: ProbeBody & { status: number };
  cross: ProbeBody & { status: number };
  protocol: Array<{ id?: unknown; type?: unknown }>;
  concurrent: Array<ProbeBody & { status: number }>;
}

describe.skipIf(process.platform !== 'linux')('non-dumpable lark-tool runner loopback transport', () => {
  it('restores the existing holder proof through a real dumpable child, without bypassing lineage', async () => {
    const fixture = resolve('test/fixtures/lark-tool-non-dumpable-helper.ts');
    const dropPrivileges = typeof process.getuid === 'function' && process.getuid() === 0;
    const child = spawnBunScript(fixture, [], {
      env: { ...process.env, HOME: '/tmp', TMPDIR: '/tmp', BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0' },
      stdio: ['ignore', 'pipe', 'pipe'],
      ...(dropPrivileges ? { uid: 65_534, gid: 65_534 } : {}),
    });
    let stdout = '', stderr = '';
    child.stdout!.on('data', chunk => { stdout += chunk; });
    child.stderr!.on('data', chunk => { stderr += chunk; });
    const timer = setTimeout(() => child.kill('SIGKILL'), 60_000);
    try {
      const code = await new Promise<number | null>((resolveCode, reject) => {
        child.once('error', reject);
        child.once('exit', resolveCode);
      });
      expect(code, stdout + stderr).toBe(0);
      const result = JSON.parse(stdout.trim().split('\n').at(-1)!) as HarnessResult;
      expect(result.dumpable).toBe(0);
      expect(result.direct.status).toBe(403);
      expect(result.direct.peer.ok).toBe(false);
      expect(result.direct.details.join()).toMatch(/^no_socket_holder\(fd_eacces=\d+\)$/);
      expect(result.helper.status).toBe(200);
      expect(result.helper.peer.ok).toBe(true);
      expect(result.helper.turnId).toBe('om_helper_turn');
      expect(result.helper.peer.peer?.pid).not.toBe(result.runnerPid);
      expect(result.protocol.filter(message => message.id === 1).map(message => message.type))
        .toEqual(['response-start', 'response']);
      expect(result.cross.status).toBe(403);
      expect(result.cross.peer.ok).toBe(true);
      expect(result.cross.proofRefusal).toContain('no trusted root reached');
      expect(result.concurrent).toHaveLength(4);
      for (const response of result.concurrent) {
        expect(response.status).toBe(200);
        expect(response.turnId).toBe('om_helper_turn');
      }
    } finally {
      clearTimeout(timer);
      child.kill('SIGKILL');
    }
  }, 70_000);
});
