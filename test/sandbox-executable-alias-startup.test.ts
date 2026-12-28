import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { prepareDirectSandbox } from '../src/adapters/backend/sandbox.js';
import type { FsPolicy } from '../src/adapters/cli/fs-policy.js';
import { rmSandboxScratch } from './helpers/rm-sandbox-scratch.js';

const canRunBwrap = process.platform === 'linux' && spawnSync('bwrap', [
  '--ro-bind', '/', '/', '--unshare-user', '--unshare-pid', '--proc', '/proc', '--', '/bin/true',
], { stdio: 'ignore', timeout: 5000 }).status === 0;

describe.skipIf(!canRunBwrap)('sandbox startup with an executable under a home alias', () => {
  it.each([false, true])('mounts the readonly tool directory before any incidental home mount (args file: %s)', useBwrapArgsFile => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'sbx-alias-startup-')));
    let plan: ReturnType<typeof prepareDirectSandbox> = null;
    try {
      const home = join(root, 'disk', 'relocated', 'user');
      const alias = join(root, 'home');
      const tools = join(home, '.local', 'bin');
      const lexicalTools = join(alias, '.local', 'bin');
      const workspace = join(root, 'workspace');
      mkdirSync(tools, { recursive: true });
      mkdirSync(workspace);
      symlinkSync(home, alias);
      const secret = join(home, 'private.txt');
      writeFileSync(secret, 'PRIVATE-HOST-DATA');
      const nestedSecret = join(tools, 'private.txt');
      writeFileSync(nestedSecret, 'DENIED-NESTED-DATA');
      const tool = join(tools, 'fakecli');
      writeFileSync(tool, `#!/bin/sh
echo CLI-STARTED
# 按读到的内容判定，而不是 cat 退出码：root 在 user namespace 内仍有
# CAP_DAC_OVERRIDE，能读 mode 000 的空遮罩文件（退出码 0、内容为空）；
# 非 root 则 EACCES。遮罩生效时两种 uid 下捕获到的内容都为空。
home_out=$(cat '${secret}' 2>/dev/null || true)
if [ -n "$home_out" ]; then echo SECRET-READ; else echo SECRET-DENIED; fi
nested_out=$(cat '${lexicalTools}/private.txt' 2>/dev/null || true)
if [ -n "$nested_out" ]; then echo NESTED-SECRET-READ; else echo NESTED-SECRET-DENIED; fi
if touch '${lexicalTools}/unexpected' 2>/dev/null; then echo TOOL-WRITE; else echo TOOL-READONLY; fi
`);
      chmodSync(tool, 0o755);
      // The lexical readonly root is shallower than the canonical root. Both
      // are supplied by the host executable policy; no whole-home bind exists.
      const policy: FsPolicy = { rules: [
        { path: '/usr', access: 'readOnly', source: 'baseline' },
        // The fixture CLI uses `#!/bin/sh`. On non-usrmerge hosts /bin is a real
        // directory (not a /bin -> usr/bin symlink), so the compiler neither
        // relocates it nor recreates a link; the production Linux baseline always
        // grants /bin read-only (fs-policy system baseline), mirror that here.
        { path: '/bin', access: 'readOnly', source: 'baseline' },
        { path: workspace, access: 'readWrite', source: 'internal' },
        { path: lexicalTools, access: 'readOnly', source: 'mandatory' },
        { path: join(lexicalTools, 'private.txt'), access: 'deny', source: 'mandatory' },
        { path: tools, access: 'readOnly', source: 'mandatory' },
      ], net: true, writeRegexes: [] };
      const lexicalTool = join(lexicalTools, 'fakecli');
      plan = prepareDirectSandbox({ sessionId: 'alias-startup', dataDir: join(root, 'data'),
        policy, chdir: workspace, home, cliBin: lexicalTool, cliArgs: [],
        extraExecEntries: [lexicalTool], useBwrapArgsFile });
      expect(plan).not.toBeNull();
      const result = spawnSync(plan!.bin, plan!.args, { encoding: 'utf8', timeout: 10000 });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain('CLI-STARTED');
      expect(result.stdout).toContain('SECRET-DENIED');
      expect(result.stdout).toContain('TOOL-READONLY');
      expect(result.stdout).toContain('NESTED-SECRET-DENIED');
      expect(result.stdout).not.toContain('SECRET-READ');
      expect(result.stdout).not.toContain('TOOL-WRITE');
      expect(result.stdout).not.toContain('NESTED-SECRET-READ');
      expect(readFileSync(secret, 'utf8')).toBe('PRIVATE-HOST-DATA');
      expect(readFileSync(nestedSecret, 'utf8')).toBe('DENIED-NESTED-DATA');
    } finally {
      plan?.cleanup();
      rmSandboxScratch(root);
    }
  });

  it('resolves a relative effective PATH at the sandbox chdir', () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'sbx-relative-path-cwd-')));
    const previousCwd = process.cwd();
    let plan: ReturnType<typeof prepareDirectSandbox> = null;
    try {
      const daemon = join(root, 'daemon');
      const project = join(root, 'project');
      const home = join(root, 'home');
      const cmd = 'sbx-relative-path-target';
      for (const [cwd, output] of [[daemon, 'daemon-target'], [project, 'project-target']]) {
        mkdirSync(join(cwd, 'vendor', 'bin'), { recursive: true });
        writeFileSync(join(cwd, 'vendor', 'bin', cmd), `#!/bin/sh\necho ${output}\n`, { mode: 0o755 });
      }
      mkdirSync(home, { recursive: true });
      const projectTool = join(project, 'vendor', 'bin', cmd);
      const daemonTool = join(daemon, 'vendor', 'bin', cmd);
      const policy: FsPolicy = { rules: [
        { path: '/usr', access: 'readOnly', source: 'baseline' },
        { path: '/bin', access: 'readOnly', source: 'baseline' },
        { path: project, access: 'readWrite', source: 'internal' },
        { path: join(project, 'vendor', 'bin'), access: 'readOnly', source: 'mandatory' },
        { path: join(daemon, 'vendor', 'bin'), access: 'readOnly', source: 'mandatory' },
      ], net: true, writeRegexes: [] };
      // Preparing from the daemon cwd reproduces the production boundary:
      // effective PATH must nevertheless be interpreted at the session chdir.
      process.chdir(daemon);
      plan = prepareDirectSandbox({ sessionId: 'relative-path-cwd', dataDir: join(root, 'data'),
        policy, chdir: project, home, cliBin: '/bin/sh',
        cliArgs: ['-c', 'exec "$1"', 'sh', cmd],
        extraExecEntries: [projectTool, daemonTool], effectivePath: 'vendor/bin:/usr/bin:/bin' });
      expect(plan).not.toBeNull();
      const result = spawnSync(plan!.bin, plan!.args, { encoding: 'utf8', timeout: 10000 });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout.trim()).toBe('project-target');
    } finally {
      process.chdir(previousCwd);
      plan?.cleanup();
      rmSandboxScratch(root);
    }
  });
});
