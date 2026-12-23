import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { planRemediation } from '../src/services/bugfix-bot/remediation-policy.js';
import { checkStaticGates, parseChangedFiles, parseUnsafeModes } from '../src/services/bugfix-bot/code-fix/gates.js';
import { runCodeFix, type CodeFixResult } from '../src/services/bugfix-bot/code-fix/pipeline.js';
import { spawnRunner } from '../src/services/bugfix-bot/code-fix/runner.js';
import { DEFAULT_REMEDIATOR_LIMITS, emptyRemediationState, Remediator } from '../src/services/bugfix-bot/remediator.js';
import type { BugfixIncident } from '../src/services/bugfix-bot/protocol.js';
import type { BugfixCodeFixConfig } from '../src/global-config.js';

const crashIncident = (overrides: Partial<BugfixIncident> = {}): BugfixIncident => ({
  id: 'c0ffee0123456789abcdef01',
  category: 'unhandled_rejection',
  disposition: 'diagnose',
  ruleId: 'unhandled-rejection',
  source: 'daemon-2',
  botAppId: 'cli_bot2',
  firstSeenAt: '2026-12-10T08:00:00.000Z',
  lastSeenAt: '2026-12-10T08:01:00.000Z',
  count: 3,
  samples: ['Unhandled promise rejection in daemon: TypeError: x is undefined\n    at parse (dist/services/a.js:10:5)'],
  ...overrides,
});

/** Real git and child processes: generous bound for slow disks and loaded hosts. */
const SLOW_MS = 60_000;

const codeFixConfig = { enabled: true, repoDir: '/repo', agentCommand: ['agent'], agentIsolation: 'external', confinedRunnerCommand: ['env'] } as const;

describe('remediation policy: automate the deterministic, escalate the uncertain', () => {
  it('does not restart a stalled daemon by default; explicit `auto on` opts in', () => {
    // §3.2(c): an autonomous process restart ships default-off.
    expect(planRemediation({ category: 'daemon_stalled', samples: [], config: undefined }).action).toBe('human');
    expect(planRemediation({ category: 'daemon_stalled', samples: [], config: {} }).action).toBe('human');
    expect(planRemediation({ category: 'daemon_stalled', samples: [], config: { enabled: true } }).action).toBe('restart_bot');
    expect(planRemediation({ category: 'daemon_stalled', samples: [], config: { enabled: true, restartStalledDaemon: false } }).action).toBe('human');
    expect(planRemediation({ category: 'daemon_stalled', samples: [], config: { enabled: false } }).action).toBe('human');
  });

  it('takes no action and asks no one for upstream overload', () => {
    expect(planRemediation({ category: 'upstream_overload', samples: [], config: undefined }).action).toBe('none');
  });

  it('auto-fixes code defects only with a BotMux stack frame and a configured pipeline', () => {
    const samples = crashIncident().samples;
    // A path echoed from user text is not a stack frame.
    expect(planRemediation({ category: 'unknown_error', samples: ['[ERROR] user said see src/x.ts:12 please'], config: { codeFix: codeFixConfig } }).action).toBe('human');
    // Samples are whitespace-collapsed by redaction: frames still match inline.
    expect(planRemediation({ category: 'daemon_crash', samples: ['[FATAL] uncaughtException TypeError: x at Object.run (dist/core/a.js:10:5) at y'], config: { codeFix: codeFixConfig } }).action).toBe('code_fix');
    expect(planRemediation({ category: 'unhandled_rejection', samples, config: { codeFix: codeFixConfig } }).action).toBe('code_fix');
    expect(planRemediation({ category: 'daemon_crash', samples, config: { codeFix: codeFixConfig } }).action).toBe('code_fix');
    expect(planRemediation({ category: 'unhandled_rejection', samples: ['TypeError: x without a stack'], config: { codeFix: codeFixConfig } }).action).toBe('human');
    expect(planRemediation({ category: 'unhandled_rejection', samples, config: undefined }).action).toBe('human');
    expect(planRemediation({ category: 'unhandled_rejection', samples, config: { enabled: false, codeFix: codeFixConfig } }).action).toBe('human');
    const { agentIsolation: _external, ...legacyCodeFix } = codeFixConfig;
    expect(planRemediation({ category: 'unhandled_rejection', samples, config: { codeFix: legacyCodeFix } }).action).toBe('human');
    const { confinedRunnerCommand: _runner, ...withoutRunner } = codeFixConfig;
    expect(planRemediation({ category: 'unhandled_rejection', samples, config: { codeFix: withoutRunner } }).action).toBe('human');
  });

  it('requires the real `at` frame anchor even when a bare path has line:col', () => {
    // A well-formed location echoed in arbitrary text (e.g. injected content
    // that happens to contain src/x.ts:12:34) must not route into the
    // autonomous code-fix pipeline: the `at` frame keyword is mandatory.
    const bareNoAt = ['[ERROR] user text references src/x.ts:12:34 in a message'];
    expect(planRemediation({ category: 'unhandled_rejection', samples: bareNoAt, config: { codeFix: codeFixConfig } }).action).toBe('human');
    // Positive control: the same location inside a real frame is accepted.
    const realFrame = ['TypeError: x is undefined\n    at parse (src/x.ts:12:34)'];
    expect(planRemediation({ category: 'unhandled_rejection', samples: realFrame, config: { codeFix: codeFixConfig } }).action).toBe('code_fix');
  });

  it.each(['submit_unconfirmed', 'permission', 'host_disk', 'fixed_upstream'] as const)('escalates %s with a concrete next step', category => {
    const plan = planRemediation({ category, samples: [], config: { codeFix: codeFixConfig } });
    expect(plan.action).toBe('human');
    expect(plan.humanStep).toBeTruthy();
  });
});

describe('static robustness gates', () => {
  const file = (path: string, status: 'A' | 'M' | 'D' = 'M', added = 5, deleted = 1) => ({ path, status, added, deleted });

  it('passes a small src fix that adds a regression test', () => {
    expect(checkStaticGates([file('src/a.ts'), file('test/a.test.ts', 'A')], ['const ok = 1;'])).toMatchObject({ ok: true, testFiles: ['test/a.test.ts'], sourceFiles: ['src/a.ts'] });
  });

  it.each([
    [[file('src/a.ts')], 'no_regression_test'],
    [[file('test/a.test.ts', 'A')], 'no_source_change'],
    [[file('src/a.ts'), file('test/a.test.ts', 'A'), file('package.json')], 'forbidden_path:package.json'],
    [[file('src/a.ts'), file('test/a.test.ts', 'A'), file('bun.lock')], 'forbidden_path:bun.lock'],
    [[file('src/a.ts'), file('test/a.test.ts', 'A'), file('.github/workflows/ci.yml')], 'forbidden_path:.github/workflows/ci.yml'],
    [[file('src/a.ts'), file('test/a.test.ts', 'A'), file('README.md')], 'outside_allowed_paths:README.md'],
    [[file('src/a.ts', 'M', 500, 0), file('test/a.test.ts', 'A')], 'too_many_lines:506>400'],
    [[file('src/a.ts', 'D'), file('src/b.ts'), file('test/a.test.ts', 'A')], 'deletes_source:src/a.ts'],
  ])('rejects %#: %s', (files, failure) => {
    const result = checkStaticGates(files, []);
    expect(result.ok).toBe(false);
    expect(result.failures).toContain(failure);
  });

  it('requires a NEW test: weakening an existing test is not a regression test', () => {
    expect(checkStaticGates([file('src/a.ts'), file('test/a.test.ts', 'M')], ['expect(x).toBeDefined();']).failures).toContain('no_regression_test');
    expect(checkStaticGates([file('src/a.ts'), file('test/a.test.ts', 'M')], ["  it('keeps the first line', () => {"]).ok).toBe(true);
  });

  it('rejects symlinks, submodules and paths escaping the tree', () => {
    expect(parseUnsafeModes(':000000 120000 0000000 abcdef1 A\tsrc/link.ts\n:100644 100644 1111111 2222222 M\tsrc/a.ts\n')).toEqual(['src/link.ts']);
    const result = checkStaticGates([file('src/a.ts'), file('test/a.test.ts', 'A'), file('src/node_modules/x.ts', 'A')], [], undefined, ['src/link.ts']);
    expect(result.failures).toEqual(expect.arrayContaining(['unsafe_mode:src/link.ts', 'forbidden_path:src/node_modules/x.ts']));
  });

  it('rejects added lines that look like secrets', () => {
    const result = checkStaticGates([file('src/a.ts'), file('test/a.test.ts', 'A')], ['const appSecret = "abcdefghijklmnop";']);
    expect(result.failures).toContain('possible_secret:1');
  });

  it('parses git numstat / name-status, counting binary files as oversized', () => {
    const files = parseChangedFiles('3\t1\tsrc/a.ts\n-\t-\tsrc/img.png\n', 'M\tsrc/a.ts\nA\tsrc/img.png\n');
    expect(files[0]).toEqual({ path: 'src/a.ts', status: 'M', added: 3, deleted: 1 });
    expect(checkStaticGates([...files, { path: 'test/a.test.ts', status: 'A', added: 1, deleted: 0 }], []).failures.some(f => f.startsWith('too_many_lines'))).toBe(true);
  });
});

describe('code-fix pipeline (real git, scripted agent)', () => {
  let root: string;
  let repo: string;
  let confinedRunner: string;
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' });

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'bugfix-autofix-'));
    repo = join(root, 'repo');
    mkdirSync(join(repo, 'src'), { recursive: true });
    mkdirSync(join(repo, 'test'), { recursive: true });
    writeFileSync(join(repo, 'src/a.ts'), 'export const value = "broken";\n');
    writeFileSync(join(repo, 'package.json'), '{"name":"fixture"}\n');
    writeFileSync(join(repo, 'test/existing.test.ts'), '// existing suite\n');
    git('init', '-q', '-b', 'master');
    git('config', 'user.name', 'fixture');
    git('config', 'user.email', 'fixture@example.com');
    git('add', '-A');
    git('commit', '-q', '-m', 'base');
    confinedRunner = join(root, 'confined-runner.sh');
    writeFileSync(confinedRunner, `#!/bin/sh\nprintf '%s\\n' "$BUGFIX_CONFINED_ROLE" >> "${root}/roles.log"\nexec "$@"\n`, { mode: 0o755 });
  }, SLOW_MS);
  afterEach(() => rmSync(root, { recursive: true, force: true }), SLOW_MS);

  /** Agent that writes `script` (sh) in the worktree. */
  const agent = (script: string) => ['sh', '-c', script];
  const FIX = `printf 'export const value = "fixed";\\n' > src/a.ts; printf 'regression for value\\n' > test/a.test.ts; printf 'fix(a): 修复取值错误\\n' > .bugfix-bot-title`;
  const referenceAgent = (atModuleLoad: boolean) => {
    const failure = 'if (value !== "fixed") throw new ReferenceError("foo is not defined");';
    const lines = [
      'import { expect, it } from "bun:test";',
      'import { value } from "../src/a";',
      ...(atModuleLoad ? [failure] : []),
      'it("fixed value", () => {',
      ...(atModuleLoad ? [] : [failure]),
      '  expect(value).toBe("fixed");',
      '});',
    ];
    return agent(String.raw`printf 'export const value = "fixed";\n' > src/a.ts; printf '%s\n' ${lines.map(line => `'${line}'`).join(' ')} > test/a.test.ts; printf 'fix(a): reference regression\n' > .bugfix-bot-title`);
  };
  const dynamicImportAgent = agent(String.raw`printf 'export const value = "fixed";\n' > src/a.ts; printf '%s\n' 'import { expect, it } from "bun:test";' 'import { value } from "../src/a";' 'it("dynamic missing module", async () => {' '  if (value !== "fixed") {' '    const missing = "./definitely-" + "missing";' '    await import(missing);' '  }' '  expect(value).toBe("fixed");' '});' > test/a.test.ts; printf 'fix(a): dynamic import regression\n' > .bugfix-bot-title`);
  // The "test" passes only when the source is fixed and the test file exists.
  const TEST = ['sh', '-c', 'test -f test/a.test.ts && grep -q fixed src/a.ts', 'gate', '{files}'];
  const config = (overrides: Partial<BugfixCodeFixConfig>): BugfixCodeFixConfig => ({
    enabled: true, repoDir: repo, baseRef: 'master', agentCommand: agent(FIX), agentIsolation: 'external', confinedRunnerCommand: [confinedRunner], testCommand: TEST, typecheckCommand: ['true'],
    submitCommand: ['sh', '-c', 'test -n "$BUGFIX_BRANCH" && test -s "$BUGFIX_PR_BODY_FILE" && echo "pushed $BUGFIX_BRANCH" && echo https://example.test/pr/42'],
    ...overrides,
  });
  const run = (overrides: Partial<BugfixCodeFixConfig> = {}): Promise<CodeFixResult> =>
    runCodeFix({ incident: crashIncident(), config: config(overrides), workRoot: join(root, 'work') }, { run: spawnRunner, log: () => undefined, commandTimeoutMs: 30_000, agentTimeoutMs: 30_000 });

  it('opens a PR only after static, green, typecheck and red gates pass', async () => {
    const result = await run();
    expect(result).toMatchObject({ outcome: 'pr_opened', url: 'https://example.test/pr/42' });
    expect(result.gates.map(gate => [gate.name, gate.ok])).toEqual([['agent', true], ['static', true], ['green', true], ['typecheck', true], ['red', true], ['submit', true]]);
    expect(git('log', '-1', '--format=%s', result.branch!).trim()).toBe('fix(a): 修复取值错误');
    // The main checkout is untouched and the disposable worktree is gone.
    expect(readFileSync(join(repo, 'src/a.ts'), 'utf8')).toContain('broken');
    expect(existsSync(join(root, 'work', crashIncident().id))).toBe(false);
  }, SLOW_MS);

  it('recovers a non-empty leftover worktree from a hard-killed attempt', async () => {
    const stalePath = join(root, 'work', crashIncident().id);
    mkdirSync(join(root, 'work'), { recursive: true });
    execFileSync('git', ['worktree', 'add', '--force', '-B', 'bugfix-bot/unhandled-rejection-c0ffee012345', stalePath, 'master'], { cwd: repo });
    writeFileSync(join(stalePath, 'leftover.txt'), 'half-written');
    const result = await run();
    expect(result.outcome).toBe('pr_opened');
  }, SLOW_MS);

  it('refuses a test that passes without the fix (red gate)', async () => {
    const result = await run({ testCommand: ['sh', '-c', 'true', 'gate', '{files}'] });
    expect(result.outcome).toBe('gate_failed');
    expect(result.gates.find(gate => gate.name === 'red')).toMatchObject({ ok: false });
  }, SLOW_MS);

  it('refuses a fix that touches build surfaces, keeping the attempt on its branch', async () => {
    const result = await run({ agentCommand: agent(`${FIX}; printf '{"name":"changed"}\\n' > package.json`) });
    expect(result.outcome).toBe('gate_failed');
    expect(result.detail).toContain('forbidden_path:package.json');
    expect(git('branch', '--list', result.branch!).trim()).not.toBe('');
  }, SLOW_MS);

  it('cannot hide a forbidden file by renaming it into src/', async () => {
    const result = await run({ agentCommand: agent(`${FIX}; git mv package.json src/pkg.ts`) });
    expect(result.outcome).toBe('gate_failed');
    expect(result.detail).toContain('forbidden_path:package.json');
  }, SLOW_MS);

  it('does not accept a red run that failed only because an import broke', async () => {
    const result = await run({ testCommand: ['sh', '-c', 'grep -q fixed src/a.ts || { echo "error: Cannot find module ../src/a.js" >&2; exit 1; }', 'gate', '{files}'] });
    expect(result.outcome).toBe('gate_failed');
    expect(result.gates.find(gate => gate.name === 'red')).toMatchObject({ ok: false, detail: expect.stringContaining('load/syntax') });
  }, SLOW_MS);

  it('runs agent-written tests without the supervisor environment', async () => {
    process.env.BUGFIX_TEST_SECRET = 'do-not-leak';
    try {
      const result = await run({ testCommand: ['sh', '-c', 'test "$BUGFIX_CONFINED_ROLE" = gate && test -z "$BUGFIX_TEST_SECRET" && test -f test/a.test.ts && grep -q fixed src/a.ts', 'gate', '{files}'] });
      expect(result.outcome).toBe('pr_opened');
    } finally {
      delete process.env.BUGFIX_TEST_SECRET;
    }
  }, SLOW_MS);

  it.each([{ agentIsolation: undefined }, { confinedRunnerCommand: undefined }])('does not start any process without the complete external confinement contract', async override => {
    let processCalls = 0;
    const workRoot = join(root, 'unconfined-work');
    const result = await runCodeFix(
      { incident: crashIncident(), config: config(override), workRoot },
      { run: async () => { processCalls += 1; throw new Error('must not execute'); }, log: () => undefined },
    );
    expect(result.outcome).toBe('failed');
    expect(processCalls).toBe(0);
    expect(existsSync(workRoot)).toBe(false);
  }, SLOW_MS);

  it('gives the external runner clean env and a disposable per-attempt HOME', async () => {
    process.env.BUGFIX_TEST_SECRET = 'do-not-leak';
    try {
      const promptFile = join(root, 'work', `${crashIncident().id}.prompt.md`);
      const result = await run({
        agentCommand: agent(`printf '%s' "$BUGFIX_TEST_SECRET" > "$BUGFIX_PROMPT_FILE.secret"; printf '%s' "$HOME" > "$BUGFIX_PROMPT_FILE.home"; ${FIX}`),
      });
      expect(result.outcome).toBe('pr_opened');
      const roles = readFileSync(join(root, 'roles.log'), 'utf8').trim().split('\n');
      expect(roles).toEqual(['agent', 'gate', 'gate', 'gate']);
      expect(readFileSync(`${promptFile}.secret`, 'utf8')).toBe('');
      const agentHome = readFileSync(`${promptFile}.home`, 'utf8');
      expect(agentHome).not.toBe(process.env.HOME);
      expect(agentHome).toContain('.agent-home');
      expect(existsSync(agentHome)).toBe(false);
    } finally {
      delete process.env.BUGFIX_TEST_SECRET;
    }
  }, SLOW_MS);

  it('submits the reviewed commit from a clean host worktree without Agent leftovers', async () => {
    writeFileSync(join(repo, '.git', 'info', 'exclude'), 'agent-only.marker\n');
    const result = await run({
      agentCommand: agent(`${FIX}; printf 'not for submit' > agent-only.marker`),
      submitCommand: ['sh', '-c', 'test "$(cd "$BUGFIX_WORKTREE" && pwd -P)" = "$(pwd -P)" && test "$(git rev-parse "$BUGFIX_BRANCH")" = "$(git rev-parse HEAD)" && test ! -e agent-only.marker && echo https://example.test/pr/clean'],
    });
    expect(result.outcome).toBe('pr_opened');
    expect(result.url).toBe('https://example.test/pr/clean');
    expect(result.gates.find(gate => gate.name === 'submit')).toMatchObject({ ok: true });
  }, SLOW_MS);

  it.each(['agent', 'gate'] as const)('refuses host git after an %s command rewrites the worktree .git pointer', async where => {
    const rewrite = `printf 'gitdir: /nonexistent\\n' > .git`;
    const workRoot = join(root, 'work');
    const agentWorktree = join(workRoot, crashIncident().id);
    let rewriteFinished = false;
    let unsafeHostGitCalls = 0;
    const result = await runCodeFix(
      {
        incident: crashIncident(),
        config: config({
          agentCommand: agent(where === 'agent' ? `${FIX}; ${rewrite}` : FIX),
          ...(where === 'gate' ? { testCommand: ['sh', '-c', rewrite, 'gate', '{files}'] } : {}),
        }),
        workRoot,
      },
      {
        run: async (argv, options) => {
          const rewrites = argv.some(arg => arg.includes('gitdir: /nonexistent'));
          const out = await spawnRunner(argv, options);
          if (rewrites) rewriteFinished = true;
          else if (rewriteFinished && argv[0] === 'git' && options.cwd === agentWorktree) unsafeHostGitCalls += 1;
          return out;
        },
        log: () => undefined,
        commandTimeoutMs: 30_000,
      },
    );
    expect(result.outcome).toBe('failed');
    expect(unsafeHostGitCalls).toBe(0);
  }, SLOW_MS);

  it('stops before submitting when auto-fix is turned off during the run', async () => {
    let enabled = true;
    const result = await runCodeFix(
      { incident: crashIncident(), config: config({ agentCommand: agent(FIX) }), workRoot: join(root, 'work') },
      { run: async (argv, options) => { if (argv.includes(FIX)) enabled = false; return spawnRunner(argv, options); }, stillEnabled: () => enabled, log: () => undefined, commandTimeoutMs: 30_000 },
    );
    expect(result.outcome).toBe('gate_failed');
    expect(result.gates.some(gate => gate.name === 'submit')).toBe(false);
  }, SLOW_MS);

  it('stops right before submitting when auto-fix is turned off after the gates passed', async () => {
    let enabled = true;
    let testRuns = 0;
    const result = await runCodeFix(
      { incident: crashIncident(), config: config({}), workRoot: join(root, 'work') },
      {
        run: async (argv, options) => {
          const out = await spawnRunner(argv, options);
          if (argv.includes('gate') && ++testRuns === 2) enabled = false; // after the red run
          return out;
        },
        stillEnabled: () => enabled,
        log: () => undefined,
        commandTimeoutMs: 30_000,
      },
    );
    expect(result).toMatchObject({ outcome: 'ready_for_review', detail: expect.stringContaining('运行期间自动修复被关闭') });
    expect(result.gates.some(gate => gate.name === 'submit')).toBe(false);
  }, SLOW_MS);

  it('refuses a title carrying shell metacharacters and falls back to a safe one', async () => {
    const result = await run({ agentCommand: agent(`${FIX}; printf 'fix(a): $(touch /tmp/pwned) x\\n' > .bugfix-bot-title`) });
    expect(result.outcome).toBe('pr_opened');
    expect(git('log', '-1', '--format=%s', result.branch!).trim()).toMatch(/^fix\(bugfix-bot\): /);
  }, SLOW_MS);

  it('never submits the work of an agent that crashed or timed out', async () => {
    const result = await run({ agentCommand: agent(`${FIX}; exit 3`) });
    expect(result.outcome).toBe('gate_failed');
    expect(result.gates[0]).toMatchObject({ name: 'agent', ok: false });
    expect(result.gates.some(gate => gate.name === 'submit')).toBe(false);
  }, SLOW_MS);

  it('does not accept a red run that died by signal with no assertion as a real failure', async () => {
    // Green passes once the source is fixed; with the fix reverted the test
    // kills itself with SIGKILL (exit code null). A signal death proves nothing
    // about the defect and must not count as a valid red gate.
    const signalTest = ['sh', '-c', 'if grep -q fixed src/a.ts; then exit 0; else kill -9 $$; fi', 'gate', '{files}'];
    const result = await run({ testCommand: signalTest });
    expect(result.outcome).toBe('gate_failed');
    expect(result.gates.find(gate => gate.name === 'red')).toMatchObject({ ok: false });
  }, SLOW_MS);

  it('accepts a ReferenceError thrown by a red test body after a load-only probe', async () => {
    const result = await run({ agentCommand: referenceAgent(false), testCommand: ['bun', 'test', '{files}'] });
    expect(result.outcome).toBe('pr_opened');
    expect(result.gates.find(gate => gate.name === 'red-load')).toMatchObject({ ok: true });
    expect(result.gates.find(gate => gate.name === 'red')).toMatchObject({ ok: true });
  }, SLOW_MS);

  it('rejects a ReferenceError at module load even when it appears only in the red source state', async () => {
    const result = await run({ agentCommand: referenceAgent(true), testCommand: ['bun', 'test', '{files}'] });
    expect(result.outcome).toBe('gate_failed');
    expect(result.gates).toEqual(expect.arrayContaining([
      { name: 'agent', ok: true },
      { name: 'static', ok: true },
      { name: 'green', ok: true },
      { name: 'typecheck', ok: true },
    ]));
    expect(result.gates.find(gate => gate.name === 'red-load')).toMatchObject({ ok: false });
    expect(result.gates.some(gate => gate.name === 'red')).toBe(false);
  }, SLOW_MS);

  it('rejects a dynamic module-resolution failure after the static load-only probe', async () => {
    const result = await run({ agentCommand: dynamicImportAgent, testCommand: ['bun', 'test', '{files}'] });
    expect(result.outcome).toBe('gate_failed');
    expect(result.gates.find(gate => gate.name === 'red-load')).toMatchObject({ ok: true });
    expect(result.gates.find(gate => gate.name === 'red')).toMatchObject({ ok: false, detail: expect.stringContaining('load/syntax') });
    expect(result.gates.some(gate => gate.name === 'submit')).toBe(false);
  }, SLOW_MS);

  it('reports an abstaining agent without producing a branch commit', async () => {
    const result = await run({ agentCommand: agent(`printf 'cannot reproduce' > .bugfix-bot-abstain`) });
    expect(result).toMatchObject({ outcome: 'abstained' });
    expect(result.detail).toContain('cannot reproduce');
  }, SLOW_MS);

  it('stops at ready_for_review when no submit command is configured', async () => {
    const result = await run({ submitCommand: undefined });
    expect(result.outcome).toBe('ready_for_review');
    expect(result.url).toBeUndefined();
  }, SLOW_MS);

  it('does not report a PR when the submit command prints no URL', async () => {
    const result = await run({ submitCommand: ['sh', '-c', 'echo pushed only'] });
    expect(result.outcome).toBe('ready_for_review');
    expect(result.gates.at(-1)).toMatchObject({ name: 'submit', ok: false });
  }, SLOW_MS);
});

describe('remediator: actions, verification and circuit breakers', () => {
  const T0 = Date.parse('2026-12-10T08:00:00.000Z');
  const stalled = (id = 'feed00000000000000000001'): BugfixIncident => crashIncident({ id, category: 'daemon_stalled', disposition: 'notify', ruleId: 'daemon-stalled', botAppId: 'cli_stuck', samples: ['stalled'] });

  function setup(restart: () => Promise<void> = async () => undefined, codeFix?: () => Promise<CodeFixResult>) {
    let now = T0;
    const restarts: string[] = [];
    const remediator = new Remediator({
      now: () => now,
      log: () => undefined,
      restartBot: async bot => { restarts.push(bot); await restart(); },
      runCodeFix: codeFix ?? (async () => ({ outcome: 'pr_opened', detail: 'ok', url: 'https://example.test/pr/1', branch: 'bugfix-bot/x', gates: [] })),
    }, DEFAULT_REMEDIATOR_LIMITS, new AbortController().signal);
    return { remediator, state: emptyRemediationState(), restarts, advance: (ms: number) => { now += ms; }, now: () => now };
  }

  it('restarts once and reports resolved when the heartbeat comes back', async () => {
    const h = setup();
    expect(h.remediator.start(h.state, { action: 'restart_bot', reason: '' }, stalled(), 'sig', h.now())).toEqual({ started: true });
    expect(h.remediator.isRestarting(h.state, 'cli_stuck')).toBe(true);
    await h.remediator.settle();
    expect(h.remediator.poll(h.state, [{ larkAppId: 'cli_stuck', ipcPort: 1, lastHeartbeat: T0 - 1 }], h.now())).toEqual([]);
    h.advance(30_000);
    const done = h.remediator.poll(h.state, [{ larkAppId: 'cli_stuck', ipcPort: 1, lastHeartbeat: h.now() }], h.now());
    expect(done).toHaveLength(1);
    expect(done[0]!.result).toMatchObject({ outcome: 'resolved' });
    expect(h.restarts).toEqual(['cli_stuck']);
  });

  it('does not count a heartbeat written before the restart finished', async () => {
    let finish!: () => void;
    const h = setup(() => new Promise<void>(resolve => { finish = resolve; }));
    h.remediator.start(h.state, { action: 'restart_bot', reason: '' }, stalled(), 'sig', h.now());
    h.advance(5_000);
    const resumedOldProcess = h.now(); // the stalled daemon un-stuck itself before stop-bot ran
    h.advance(5_000);
    finish();
    await h.remediator.settle();
    expect(h.remediator.poll(h.state, [{ larkAppId: 'cli_stuck', ipcPort: 1, lastHeartbeat: resumedOldProcess }], h.now())).toEqual([]);
  });

  it('persists as soon as an action settles', async () => {
    let saves = 0;
    const remediator = new Remediator({
      now: () => T0, log: () => undefined, restartBot: async () => undefined,
      runCodeFix: async () => ({ outcome: 'pr_opened', detail: 'ok', url: 'https://example.test/pr/3', gates: [] }),
      onSettled: () => { saves += 1; },
    }, DEFAULT_REMEDIATOR_LIMITS, new AbortController().signal);
    remediator.start(emptyRemediationState(), { action: 'code_fix', reason: '' }, crashIncident(), 'sig', T0);
    await remediator.settle();
    expect(saves).toBe(1);
  });

  it('escalates when the restarted daemon never heartbeats', async () => {
    const h = setup();
    h.remediator.start(h.state, { action: 'restart_bot', reason: '' }, stalled(), 'sig', h.now());
    await h.remediator.settle();
    h.advance(DEFAULT_REMEDIATOR_LIMITS.restartVerifyMs + 1_000);
    expect(h.remediator.poll(h.state, [], h.now())[0]!.result).toMatchObject({ outcome: 'escalated' });
  });

  it('escalates when the restart itself fails', async () => {
    const h = setup(async () => { throw new Error('spawn failed'); });
    h.remediator.start(h.state, { action: 'restart_bot', reason: '' }, stalled(), 'sig', h.now());
    await h.remediator.settle();
    expect(h.remediator.poll(h.state, [], h.now())[0]!.result).toMatchObject({ outcome: 'escalated' });
  });

  it('retains the breaker record for a non-authorization restart failure', async () => {
    const h = setup(async () => { throw new Error('drain failed after dispatch'); });
    h.remediator.start(h.state, { action: 'restart_bot', reason: '' }, stalled(), 'sig', h.now());
    await h.remediator.settle();
    // Unlike a pre-execution authorization veto, this failure may follow real
    // stop/start side effects and must still consume circuit-breaker budget.
    expect(h.state.restarts).toHaveLength(1);
  });

  it('trips the per-bot breaker: a bot that keeps stalling goes to a human', () => {
    const h = setup();
    for (let i = 0; i < DEFAULT_REMEDIATOR_LIMITS.maxRestartsPerBotWindow; i += 1) {
      expect(h.remediator.start(h.state, { action: 'restart_bot', reason: '' }, stalled(`feed0000000000000000000${i}`), 'sig', h.now()).started).toBe(true);
      h.advance(60_000);
    }
    const third = h.remediator.start(h.state, { action: 'restart_bot', reason: '' }, stalled('feed00000000000000000009'), 'sig', h.now());
    expect(third).toMatchObject({ started: false, remediation: { outcome: 'needs_human' } });
    expect(h.restarts).toHaveLength(DEFAULT_REMEDIATOR_LIMITS.maxRestartsPerBotWindow);
  });

  it('never attempts the same code defect twice within the dedupe window, and caps per day', async () => {
    const h = setup();
    expect(h.remediator.start(h.state, { action: 'code_fix', reason: '' }, crashIncident(), 'sig-a', h.now()).started).toBe(true);
    await h.remediator.settle();
    h.remediator.poll(h.state, [], h.now()).forEach(task => { task.reported = true; });
    const again = h.remediator.start(h.state, { action: 'code_fix', reason: '' }, crashIncident({ id: 'c0ffee0000000000000000aa' }), 'sig-a', h.now());
    expect(again).toMatchObject({ started: false, remediation: { url: 'https://example.test/pr/1' } });
    expect(h.remediator.start(h.state, { action: 'code_fix', reason: '' }, crashIncident({ id: 'c0ffee0000000000000000bb' }), 'sig-b', h.now()).started).toBe(true);
    await h.remediator.settle();
    const capped = h.remediator.start(h.state, { action: 'code_fix', reason: '' }, crashIncident({ id: 'c0ffee0000000000000000cc' }), 'sig-c', h.now());
    expect(capped).toMatchObject({ started: false, remediation: { outcome: 'needs_human' } });
  });

  it('reports a task interrupted by a supervisor restart instead of dropping it', () => {
    const h = setup();
    h.state.tasks.t1 = { id: 't1', signature: 's', category: 'daemon_stalled', action: 'restart_bot', status: 'running', startedAt: T0, botAppId: 'cli_stuck', incident: stalled() };
    h.remediator.recoverInterrupted(h.state);
    expect(h.remediator.poll(h.state, [], h.now())[0]!.result).toMatchObject({ outcome: 'failed' });
  });
});

describe('reference submit script (local mode, fake gh)', () => {
  let root: string;
  beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'bugfix-submit-')); }, SLOW_MS);
  afterEach(() => rmSync(root, { recursive: true, force: true }), SLOW_MS);

  it('pushes the fix branch, opens one PR, and is idempotent on re-run', () => {
    const remote = join(root, 'remote.git');
    const work = join(root, 'work');
    const bin = join(root, 'bin');
    execFileSync('git', ['init', '-q', '--bare', remote]);
    execFileSync('git', ['init', '-q', '-b', 'master', work]);
    const git = (...args: string[]) => execFileSync('git', args, { cwd: work, encoding: 'utf8' });
    git('config', 'user.name', 'f'); git('config', 'user.email', 'f@example.com');
    writeFileSync(join(work, 'a.txt'), 'a\n'); git('add', '-A'); git('commit', '-q', '-m', 'base');
    git('remote', 'add', 'origin', remote);
    git('checkout', '-q', '-b', 'bugfix-bot/x');
    mkdirSync(bin);
    // gh shim: `pr list` reports the PR recorded by a previous `pr create`.
    writeFileSync(join(bin, 'gh'), `#!/bin/sh\nstate="${root}/pr-url"\ncase "$1 $2" in\n  "pr list") [ -f "$state" ] && cat "$state"; exit 0 ;;\n  "pr create") echo "https://example.test/pr/9" > "$state"; echo "$@" > "${root}/create-args"; cat "$state" ;;\nesac\n`, { mode: 0o755 });
    writeFileSync(join(root, 'body.md'), 'body');
    const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, BUGFIX_WORKTREE: work, BUGFIX_BRANCH: 'bugfix-bot/x', BUGFIX_PR_TITLE: 'fix(a): t', BUGFIX_PR_BODY_FILE: join(root, 'body.md') };
    const script = join(process.cwd(), 'scripts/bugfix-bot-submit.sh');
    const first = execFileSync('bash', [script, '--repo', 'owner/botmux', '--head-owner', 'me'], { env, encoding: 'utf8' }).trim();
    expect(first).toBe('https://example.test/pr/9');
    expect(execFileSync('git', ['--git-dir', remote, 'rev-parse', '--verify', 'bugfix-bot/x'], { encoding: 'utf8' }).trim()).toBe(git('rev-parse', 'HEAD').trim());
    expect(readFileSync(join(root, 'create-args'), 'utf8')).toContain('--head me:bugfix-bot/x');
    rmSync(join(root, 'create-args'));
    // A reviewer may add a corrective commit after the automatic PR opens.
    // An idempotent retry must return that PR without rewinding their work.
    const human = join(root, 'human');
    execFileSync('git', ['init', '-q', human]);
    const humanGit = (...args: string[]) => execFileSync('git', args, { cwd: human, encoding: 'utf8' });
    humanGit('config', 'user.name', 'reviewer'); humanGit('config', 'user.email', 'reviewer@example.com');
    humanGit('remote', 'add', 'origin', remote);
    humanGit('fetch', '-q', 'origin', 'bugfix-bot/x');
    humanGit('checkout', '-q', 'bugfix-bot/x');
    writeFileSync(join(human, 'reviewer.txt'), 'keep this correction\n');
    humanGit('add', '-A'); humanGit('commit', '-q', '-m', 'reviewer correction');
    const humanHead = humanGit('rev-parse', 'HEAD').trim();
    humanGit('push', '-q', 'origin', 'bugfix-bot/x');
    const second = execFileSync('bash', [script, '--repo', 'owner/botmux', '--head-owner', 'me'], { env, encoding: 'utf8' }).trim();
    expect(second).toBe('https://example.test/pr/9');
    expect(existsSync(join(root, 'create-args'))).toBe(false);
    expect(execFileSync('git', ['--git-dir', remote, 'rev-parse', 'bugfix-bot/x'], { encoding: 'utf8' }).trim()).toBe(humanHead);
  }, SLOW_MS);
  it('ssh mode: a hostile title is data on the jump host, never executed', () => {
    // Fake ssh/scp with real remote-shell semantics: ssh joins its arguments
    // and hands them to `sh -c`, exactly like sshd does.
    const remote = join(root, 'remote.git');
    const work = join(root, 'work');
    const home = join(root, 'home');
    const bin = join(root, 'bin');
    mkdirSync(home); mkdirSync(bin);
    execFileSync('git', ['init', '-q', '--bare', remote]);
    execFileSync('git', ['clone', '-q', remote, join(home, 'botmux')]);
    execFileSync('git', ['init', '-q', '-b', 'master', work]);
    const git = (...args: string[]) => execFileSync('git', args, { cwd: work, encoding: 'utf8' });
    git('config', 'user.name', 'f'); git('config', 'user.email', 'f@example.com');
    writeFileSync(join(work, 'a.txt'), 'a\n'); git('add', '-A'); git('commit', '-q', '-m', 'base');
    git('checkout', '-q', '-b', 'bugfix-bot/y');
    writeFileSync(join(bin, 'ssh'), '#!/bin/sh\nwhile [ "$1" = "-o" ]; do shift 2; done\nshift\nexec sh -c "$*"\n', { mode: 0o755 });
    writeFileSync(join(bin, 'scp'), '#!/bin/sh\n[ "$1" = "-q" ] && shift\nfor last; do :; done\nn=$#; i=0; for f; do i=$((i+1)); [ $i -lt $n ] && cp "$f" "${last#*:}"; done; exit 0\n', { mode: 0o755 });
    writeFileSync(join(bin, 'gh'), `#!/bin/sh\ncase "$1 $2" in\n  "pr list") [ -f "${root}/pr-url" ] && cat "${root}/pr-url"; exit 0 ;;\n  "pr create") shift 2; while [ $# -gt 0 ]; do [ "$1" = "--title" ] && printf '%s' "$2" > "${root}/seen-title"; shift; done; echo https://example.test/pr/11 > "${root}/pr-url"; echo https://example.test/pr/11 ;;\nesac\n`, { mode: 0o755 });
    writeFileSync(join(root, 'body.md'), 'body');
    const hostile = `fix(a): $(touch ${root}/pwned) \`touch ${root}/pwned2\` "; touch ${root}/pwned3`;
    const env = { ...process.env, HOME: home, PATH: `${bin}:${process.env.PATH}`, BUGFIX_WORKTREE: work, BUGFIX_BRANCH: 'bugfix-bot/y', BUGFIX_PR_TITLE: hostile, BUGFIX_PR_BODY_FILE: join(root, 'body.md') };
    const out = execFileSync('bash', [join(process.cwd(), 'scripts/bugfix-bot-submit.sh'), '--repo', 'owner/botmux', '--ssh', 'jump', '--remote-dir', '~/botmux'], { env, encoding: 'utf8' }).trim();
    expect(out).toBe('https://example.test/pr/11');
    expect(existsSync(join(root, 'pwned')) || existsSync(join(root, 'pwned2')) || existsSync(join(root, 'pwned3'))).toBe(false);
    expect(readFileSync(join(root, 'seen-title'), 'utf8')).toBe(hostile);
    expect(execFileSync('git', ['--git-dir', remote, 'rev-parse', '--verify', 'bugfix-bot/y'], { encoding: 'utf8' }).trim()).toBe(git('rev-parse', 'HEAD').trim());

    const remoteWork = join(home, 'botmux');
    const humanGit = (...args: string[]) => execFileSync('git', args, { cwd: remoteWork, encoding: 'utf8' });
    humanGit('config', 'user.name', 'reviewer'); humanGit('config', 'user.email', 'reviewer@example.com');
    humanGit('fetch', '-q', 'origin', 'bugfix-bot/y');
    humanGit('checkout', '-q', 'bugfix-bot/y');
    writeFileSync(join(remoteWork, 'reviewer.txt'), 'keep this SSH-side correction\n');
    humanGit('add', '-A'); humanGit('commit', '-q', '-m', 'reviewer correction');
    const humanHead = humanGit('rev-parse', 'HEAD').trim();
    humanGit('push', '-q', 'origin', 'bugfix-bot/y');
    const second = execFileSync('bash', [join(process.cwd(), 'scripts/bugfix-bot-submit.sh'), '--repo', 'owner/botmux', '--ssh', 'jump', '--remote-dir', '~/botmux'], { env, encoding: 'utf8' }).trim();
    expect(second).toBe('https://example.test/pr/11');
    expect(execFileSync('git', ['--git-dir', remote, 'rev-parse', 'bugfix-bot/y'], { encoding: 'utf8' }).trim()).toBe(humanHead);
  }, SLOW_MS);
});
