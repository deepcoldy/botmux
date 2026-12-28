import { execFileSync } from 'node:child_process';
import {
  mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';

/**
 * macOS's system /bin/bash is 3.2: under `set -u`, expanding an empty array
 * (`compile_mode=()` then `"${compile_mode[@]}"`) aborts with
 * `compile_mode[@]: unbound variable`. GitHub-hosted macos-15 runners default to
 * a newer bash, so ci.yml's `bun-binary-darwin` compile step stayed green while
 * silently failing whenever the step was reused with /bin/bash (3.2).
 *
 * #6314 already converted `.github/actions/build-darwin-binaries/action.yml` and
 * `scripts/prepare-macos-desktop-binaries.sh` to explicit native/cross branches,
 * but left this ci.yml step behind. These tests pin the invariant across all three
 * darwin compile sites: no empty-array expansion, and each target gets exactly
 * the right compile mode (native = AOT, cross = --no-aot).
 *
 * Parsed as text with comments stripped so prose ABOUT the guard can never satisfy
 * an assertion that the guard exists.
 */

const root = resolve(import.meta.dirname, '..');
const read = (p: string) => readFileSync(resolve(root, p), 'utf-8');
const stripComments = (yaml: string) => yaml
  .split('\n')
  .map((line) => line.replace(/(^|\s)#.*$/, '$1'))
  .join('\n');

const CI = stripComments(read('.github/workflows/ci.yml'));
const ACTION = stripComments(read('.github/actions/build-darwin-binaries/action.yml'));
const SCRIPT = stripComments(read('scripts/prepare-macos-desktop-binaries.sh'));

const workflow = parseYaml(read('.github/workflows/ci.yml')) as {
  jobs: Record<string, { steps?: Array<{ name?: string; run?: string }> }>;
};
const CI_COMPILE_RUN = workflow.jobs['bun-binary-darwin'].steps
  ?.find((step) => step.name === 'Compile both darwin binaries')?.run ?? '';

/** The step body from its `- name:` line up to the next step. */
function step(yaml: string, name: string): string {
  const start = yaml.indexOf(`- name: ${name}`);
  if (start < 0) return '';
  const rest = yaml.slice(start + 1);
  const next = rest.search(/\n\s*- name: /);
  return rest.slice(0, next < 0 ? undefined : next);
}

const COMPILE_STEP = step(CI, 'Compile both darwin binaries');

// 源码结构护栏(K2/K4)：Linux 的 Bash 5 不会复现 macOS Bash 3.2 的空数组展开错误；
// 文本检查用于防止三处编译入口回退，CI 步骤的参数映射由下面的真实 shell 执行验证。
describe('darwin compile sites — safe under macOS Bash 3.2 + nounset', () => {
  it('ci.yml has the "Compile both darwin binaries" step', () => {
    expect(COMPILE_STEP).not.toBe('');
  });

  it('never declares or expands an empty array in the darwin compile sites', () => {
    for (const [name, body] of [
      ['ci.yml compile step', COMPILE_STEP],
      ['build-darwin-binaries action', ACTION],
      ['prepare-macos-desktop-binaries.sh', SCRIPT],
    ] as const) {
      expect(body, name).not.toMatch(/compile_mode=\(\)/);
      expect(body, name).not.toMatch(/\$\{compile_mode\[@\]\}/);
      expect(body, name).not.toMatch(/=\(\)\s*$/m);
    }
  });

  it.each([
    { hostArch: 'arm64', crossArch: 'x64' },
    { hostArch: 'x64', crossArch: 'arm64' },
  ])('passes --no-aot only to the cross target on a $hostArch host', ({ hostArch, crossArch }) => {
    expect(CI_COMPILE_RUN).not.toBe('');

    const dir = mkdtempSync(join(tmpdir(), 'ci-darwin-compile-'));
    try {
      const bin = join(dir, 'bin');
      mkdirSync(bin, { recursive: true });
      const log = join(dir, 'compile.log');
      writeFileSync(
        join(bin, 'node'),
        `#!/bin/sh\nprintf '%s\\n' '${hostArch}'\n`,
        { mode: 0o755 },
      );
      writeFileSync(
        join(bin, 'bun'),
        '#!/bin/sh\nprintf \'%s\\n\' "$*" >> "$BUN_COMPILE_LOG"\n',
        { mode: 0o755 },
      );

      execFileSync('bash', ['-euc', CI_COMPILE_RUN], {
        cwd: dir,
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH ?? ''}`,
          BUN_COMPILE_LOG: log,
        },
        encoding: 'utf8',
      });

      const commands = readFileSync(log, 'utf8').trim().split('\n');
      expect(commands).toHaveLength(2);
      const nativeCommand = commands.find((command) =>
        command.includes(`--target bun-darwin-${hostArch} `));
      const crossCommand = commands.find((command) =>
        command.includes(`--target bun-darwin-${crossArch} `));
      if (!nativeCommand || !crossCommand) {
        throw new Error(`missing compile command for ${hostArch}/${crossArch}: ${commands.join('\n')}`);
      }

      expect(nativeCommand).toContain(`--out dist-bin/botmux-darwin-${hostArch}`);
      expect(crossCommand).toContain(`--out dist-bin/botmux-darwin-${crossArch}`);
      expect(nativeCommand).not.toMatch(/(?:^|\s)--no-aot(?:\s|$)/);
      expect(crossCommand).toMatch(/(?:^|\s)--no-aot(?:\s|$)/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps the darwin compile action and script consistent with ci.yml', () => {
    for (const [name, body] of [
      ['build-darwin-binaries action', ACTION],
      ['prepare-macos-desktop-binaries.sh', SCRIPT],
    ] as const) {
      expect(body, name).toMatch(/\bif\b/);
      expect(body, name).toMatch(/\belse\b/);
      expect(body, name).toContain('--no-aot');
    }
  });
});
