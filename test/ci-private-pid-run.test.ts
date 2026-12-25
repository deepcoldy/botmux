import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { once } from 'node:events';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const SCRIPT = resolve(import.meta.dirname, '../scripts/ci-private-pid-run.sh');

describe.skipIf(process.platform !== 'linux')('CI private PID launcher', () => {
  it('ships an executable launcher', () => {
    expect(existsSync(SCRIPT)).toBe(true);
  });

  const runtime = existsSync(SCRIPT)
    && spawnSync('bash', [SCRIPT, 'true'], { stdio: 'ignore', timeout: 10_000 }).status === 0;

  describe.skipIf(!runtime)('real namespace behavior', () => {
    it('hides a process from the outer PID namespace and preserves the inner command result', () => {
      const outside = spawn('sleep', ['30'], { stdio: 'ignore' });
      try {
        const result = spawnSync('bash', [
          SCRIPT,
          '/bin/sh',
          '-c',
          'test ! -e "/proc/$1" && printf "outer-pid-hidden:%s\\n" "$(id -u)"',
          'probe',
          String(outside.pid),
        ], { encoding: 'utf8', timeout: 10_000 });
        expect(result.error).toBeUndefined();
        expect(result.status, result.stderr).toBe(0);
        expect(result.stdout).toContain(`outer-pid-hidden:${process.getuid?.() ?? 0}`);
      } finally {
        outside.kill('SIGKILL');
      }

      const failure = spawnSync('bash', [SCRIPT, '/bin/sh', '-c', 'exit 42'], {
        encoding: 'utf8',
        timeout: 10_000,
      });
      expect(failure.status).toBe(42);
    });

    it('exits promptly on SIGTERM and reaps the actual inner process', async () => {
      const child = spawn('bash', [SCRIPT, 'sleep', '30'], { stdio: 'ignore' });
      const exited = once(child, 'exit');
      let innerPid = 0;
      const childrenOf = (pid: number): Array<{ pid: number; args: string }> => {
        const result = spawnSync('ps', ['-o', 'pid=,args=', '--ppid', String(pid)], { encoding: 'utf8' });
        return String(result.stdout ?? '').split('\n').flatMap(line => {
          const match = /^\s*(\d+)\s+(.*)$/.exec(line);
          return match ? [{ pid: Number(match[1]), args: match[2]! }] : [];
        });
      };
      const deepestSleep = (): number => {
        let frontier = [child.pid!];
        let deepest = 0;
        // The namespace tools' own argv also contains "sleep 30"; selecting the
        // deepest match in OUR child tree excludes both launcher and other jobs.
        for (let depth = 0; depth < 16 && frontier.length > 0; depth += 1) {
          const next: number[] = [];
          for (const parent of frontier) {
            for (const row of childrenOf(parent)) {
              if (row.args.includes('sleep 30')) deepest = row.pid;
              next.push(row.pid);
            }
          }
          frontier = next;
        }
        return deepest;
      };
      const innerGone = () => {
        if (innerPid <= 1) return false;
        try {
          const stat = readFileSync(`/proc/${innerPid}/stat`, 'utf8');
          const state = stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3);
          return state === 'Z';
        } catch (error) {
          return (error as NodeJS.ErrnoException).code === 'ENOENT'
            || (error as NodeJS.ErrnoException).code === 'ESRCH';
        }
      };
      try {
        const startDeadline = Date.now() + 2_000;
        while (innerPid <= 1 && Date.now() < startDeadline) {
          innerPid = deepestSleep();
          if (innerPid <= 1) await new Promise(resolve => setTimeout(resolve, 20));
        }
        expect(innerPid).toBeGreaterThan(1);
        child.kill('SIGTERM');
        const outcome = await Promise.race([
          exited.then(([code, signal]) => ({ code, signal, timedOut: false })),
          new Promise<{ timedOut: true }>(resolve => setTimeout(() => resolve({ timedOut: true }), 2_000)),
        ]);
        expect(outcome.timedOut).toBe(false);
        expect(outcome.code).toBe(143);
        const goneDeadline = Date.now() + 2_000;
        while (!innerGone() && Date.now() < goneDeadline) {
          await new Promise(resolve => setTimeout(resolve, 20));
        }
        expect(innerGone()).toBe(true);
      } finally {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill('SIGKILL');
          await exited;
        }
        if (innerPid > 1 && !innerGone()) {
          try { process.kill(innerPid, 'SIGKILL'); } catch { /* already gone */ }
        }
      }
    });
  });
});
