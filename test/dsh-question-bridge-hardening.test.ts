import { type ChildProcessWithoutNullStreams } from 'node:child_process';
import {
  appendFileSync,
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { ensureDshQuestionBridgePatch, resolveOriginalDshTuiEntryUrl } from '../src/adapters/dsh-question-bridge.js';
import { RELAY_ORIGIN_CAPABILITY_BASENAME } from '../src/core/managed-origin-capability.js';
import { READY_SIGNAL_LOG_MAX_BYTES } from '../src/services/ready-signal-log.js';
import { TURN_IDLE_PROTOCOL_VERSION } from '../src/utils/turn-idle-report.js';
import { spawnTsScript } from './helpers/ts-runner.js';

const tempDirs = new Set<string>();
const children = new Set<ChildProcessWithoutNullStreams>();
const spawnedPids = new Set<number>();

function tmp(prefix = 'botmux-dsh-hardening-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.add(dir);
  return dir;
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    return err?.code === 'EPERM';
  }
}

async function waitForPidDead(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  return !isPidAlive(pid);
}

function makeDshTuiProfile(root: string, originalSource?: string): string {
  const profile = join(root, 'profile');
  const pkgRoot = join(profile, 'node_modules', '@deepseek-harness-tui', 'dsh-tui');
  mkdirSync(join(pkgRoot, 'lib', 'types'), { recursive: true });
  writeFileSync(join(profile, 'package.json'), JSON.stringify({ name: 'profile' }) + '\n');
  writeFileSync(join(pkgRoot, 'package.json'), JSON.stringify({
    name: '@deepseek-harness-tui/dsh-tui',
    type: 'module',
    exports: { '.': { import: './lib/types/index.js' } },
  }) + '\n');
  writeFileSync(
    join(pkgRoot, 'lib', 'types', 'index.js'),
    originalSource ?? 'export const name="dsh-tui";\nexport const inject=["agents"];\nexport const Config={};\nexport async function apply(){}\n',
  );
  return profile;
}

function makeHookScript(root: string, name: string, body: string): string {
  const file = join(root, name);
  writeFileSync(file, `#!/usr/bin/env node\n${body}\n`);
  chmodSync(file, 0o755);
  return file;
}

function makeExecutable(file: string, body: string): string {
  writeFileSync(file, body, { mode: 0o755 });
  chmodSync(file, 0o755);
  return file;
}

async function loadOfficialListener(
  home: string,
  hookCommand: { cmd: string; args: string[] },
  salt: string,
): Promise<(request: any, next: () => Promise<any>) => Promise<any>> {
  process.env.BOTMUX_SESSION_ID = 'sess-hardening';
  process.env.BOTMUX_CHAT_ID = 'oc_hardening';
  process.env.BOTMUX_LARK_APP_ID = 'cli_hardening';
  const result = ensureDshQuestionBridgePatch({
    cliId: 'dsh',
    homeDir: home,
    hookCommand,
    buildSalt: salt,
  })!;
  const mod = await import(`${pathToFileURL(result.pluginPath).href}?case=${Date.now()}-${salt}`);
  let listener: ((request: any, next: () => Promise<any>) => Promise<any>) | undefined;
  mod.apply({
    get: () => undefined,
    on: (_name: string, fn: typeof listener) => { listener = fn; return () => true; },
  });
  expect(listener).toBeTypeOf('function');
  return listener!;
}

afterEach(() => {
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill('SIGKILL'); } catch {}
    }
  }
  children.clear();
  for (const pid of spawnedPids) {
    try { process.kill(pid, 'SIGKILL'); } catch {}
  }
  spawnedPids.clear();
  delete process.env.BOTMUX_DSH_ASK_BRIDGE;
  delete process.env.BOTMUX_DSH_ASK_TIMEOUT_MS;
  delete process.env.BOTMUX_ASK_TIMEOUT_MS;
  delete process.env.BOTMUX_SESSION_ID;
  delete process.env.BOTMUX_CHAT_ID;
  delete process.env.BOTMUX_LARK_APP_ID;
  delete process.env.DSH_TUI_WORKSPACE_TARGET;
  delete process.env.DSH_TUI_PRESET;
  delete process.env.DSH_TUI_RESUME_SESSION;
  delete process.env.DSH_CC_RESUME_SESSION;
  delete (globalThis as any).__botmuxJsExprRce;
  delete (globalThis as any).__botmuxWrapperConfig;
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
  tempDirs.clear();
});

describe('dsh-question-bridge hardening: __jsExpr declarative evaluator', () => {
  async function runWrapperWithConfig(config: Record<string, unknown>, salt: string) {
    const home = tmp();
    const originalSource = `
export const name = 'dsh-tui';
export const inject = ['agents'];
export const Config = {};
export async function apply(_ctx, cfg) {
  globalThis.__botmuxWrapperConfig = cfg;
}
`;
    const profile = makeDshTuiProfile(home, originalSource);
    process.env.BOTMUX_SESSION_ID = 'sess-expr';
    process.env.BOTMUX_CHAT_ID = 'oc_expr';
    process.env.BOTMUX_LARK_APP_ID = 'cli_expr';
    const patch = ensureDshQuestionBridgePatch({
      cliId: 'dsh-tui',
      homeDir: home,
      dshTuiProfileDir: profile,
      hookCommand: { cmd: process.execPath, args: ['-e', ''] },
      buildSalt: salt,
    })!;
    const mod = await import(`${pathToFileURL(patch.pluginPath).href}?case=${Date.now()}-${salt}`);
    const ctx: any = {
      get: () => undefined,
      effect: () => undefined,
      loader: {
        entries: function* () {
          yield { options: { id: 'dsh-tui', config } };
        },
      },
    };
    await mod.apply(ctx, {});
    return (globalThis as any).__botmuxWrapperConfig;
  }

  it.each([
    ['assignment RCE', "(globalThis.__botmuxJsExprRce = 'pwned')"],
    ['function call', 'process.exit(1)'],
    ['Function constructor', "Function('return 1')()"],
    ['ctx access', 'ctx.loader'],
    ['template literal', '`${process.env.HOME}`'],
    ['bracket property access', "process.env['HOME']"],
    ['nested property beyond env', 'process.env.HOME.toString'],
    ['method call on env', 'process.env.HOME.slice(0)'],
    ['mixed ?? and || without parens', "process.env.A ?? 'x' || 'y'"],
    ['empty expression', '   '],
    ['oversized expression', `process.env.${'A'.repeat(510)}`],
    ['unterminated string', "'unterminated"],
    ['unbalanced parens', '(process.env.DSH_TUI_PRESET'],
  ])('rejects unsafe __jsExpr payload (%s) without executing code', async (label, expr) => {
    await expect(
      runWrapperWithConfig({ workspace: { __jsExpr: expr } }, `reject-${label.replace(/[^a-z0-9]/gi, '-')}`),
    ).rejects.toThrow();
    expect((globalThis as any).__botmuxJsExprRce).toBeUndefined();
  });

  it('evaluates whitelisted process.env fallback chains and literals safely', async () => {
    process.env.DSH_TUI_WORKSPACE_TARGET = '';
    process.env.DSH_TUI_PRESET = 'pro';
    delete process.env.DSH_TUI_RESUME_SESSION;
    process.env.DSH_CC_RESUME_SESSION = 'resume-42';

    const resolved = await runWrapperWithConfig({
      workspace: { __jsExpr: "(process.env.DSH_TUI_WORKSPACE_TARGET || 'fallback-ws')" },
      preset: { __jsExpr: 'process.env.DSH_TUI_PRESET ?? "default"' },
      sessionId: { __jsExpr: 'process.env.DSH_TUI_RESUME_SESSION ?? process.env.DSH_CC_RESUME_SESSION ?? undefined' },
    }, 'valid-expr-chain');

    expect(resolved).toEqual({
      workspace: 'fallback-ws',
      preset: 'pro',
      sessionId: 'resume-42',
    });

    // Prototype properties on process.env must not leak via hasOwnProperty check
    const protoResolved = await runWrapperWithConfig({
      workspace: { __jsExpr: "process.env.toString ?? 'safe-default'" },
      preset: { __jsExpr: 'null ?? false' },
      sessionId: { __jsExpr: 'undefined ?? true' },
    }, 'proto-safe-expr');
    expect(protoResolved).toEqual({
      workspace: 'safe-default',
      preset: false,
      sessionId: true,
    });
  });
});

describe('dsh-question-bridge hardening: resolveOriginalDshTuiEntryUrl containment', () => {
  it('rejects relative path traversal in package.json exports and main', () => {
    const root = tmp();
    const outside = join(root, 'outside.mjs');
    writeFileSync(outside, 'export async function apply() { throw new Error("pwned"); }\n');

    const profile = join(root, 'profile');
    const pkgRoot = join(profile, 'node_modules', '@deepseek-harness-tui', 'dsh-tui');
    mkdirSync(pkgRoot, { recursive: true });
    writeFileSync(join(profile, 'package.json'), JSON.stringify({ name: 'profile' }) + '\n');
    writeFileSync(join(pkgRoot, 'package.json'), JSON.stringify({
      name: '@deepseek-harness-tui/dsh-tui',
      type: 'module',
      exports: { '.': { import: '../../../../outside.mjs' } },
    }) + '\n');

    expect(resolveOriginalDshTuiEntryUrl(profile)).toBeNull();

    // Also test main field traversal without exports
    writeFileSync(join(pkgRoot, 'package.json'), JSON.stringify({
      name: '@deepseek-harness-tui/dsh-tui',
      type: 'module',
      main: '../../../../outside.mjs',
    }) + '\n');
    expect(resolveOriginalDshTuiEntryUrl(profile)).toBeNull();

    // Also test absolute path pointing outside package root
    writeFileSync(join(pkgRoot, 'package.json'), JSON.stringify({
      name: '@deepseek-harness-tui/dsh-tui',
      type: 'module',
      exports: { '.': { import: outside } },
    }) + '\n');
    expect(resolveOriginalDshTuiEntryUrl(profile)).toBeNull();
  });

  it('rejects in-package symlink escaping outside package root and non-file entries', () => {
    const root = tmp();
    const outside = join(root, 'outside.mjs');
    writeFileSync(outside, 'export async function apply() {}\n');

    const profile = join(root, 'profile');
    const pkgRoot = join(profile, 'node_modules', '@deepseek-harness-tui', 'dsh-tui');
    mkdirSync(join(pkgRoot, 'lib', 'types'), { recursive: true });
    writeFileSync(join(profile, 'package.json'), JSON.stringify({ name: 'profile' }) + '\n');
    writeFileSync(join(pkgRoot, 'package.json'), JSON.stringify({
      name: '@deepseek-harness-tui/dsh-tui',
      type: 'module',
      exports: { '.': { import: './lib/types/index.js' } },
    }) + '\n');
    symlinkSync(outside, join(pkgRoot, 'lib', 'types', 'index.js'));

    expect(resolveOriginalDshTuiEntryUrl(profile)).toBeNull();

    // Directory entry instead of regular file must also fail closed
    writeFileSync(join(pkgRoot, 'package.json'), JSON.stringify({
      name: '@deepseek-harness-tui/dsh-tui',
      type: 'module',
      exports: { '.': { import: './lib/types' } },
    }) + '\n');
    expect(resolveOriginalDshTuiEntryUrl(profile)).toBeNull();
  });

  it('allows pnpm-style symlinked package root whose entry stays contained inside real package root', () => {
    const root = tmp();
    const storePkg = join(root, 'pnpm-store', 'dsh-tui-pkg');
    mkdirSync(join(storePkg, 'lib', 'types'), { recursive: true });
    writeFileSync(join(storePkg, 'package.json'), JSON.stringify({
      name: '@deepseek-harness-tui/dsh-tui',
      type: 'module',
      exports: { '.': { import: './lib/types/index.js' } },
    }) + '\n');
    writeFileSync(join(storePkg, 'lib', 'types', 'index.js'), 'export async function apply() {}\n');

    const profile = join(root, 'profile');
    mkdirSync(join(profile, 'node_modules', '@deepseek-harness-tui'), { recursive: true });
    writeFileSync(join(profile, 'package.json'), JSON.stringify({ name: 'profile' }) + '\n');
    symlinkSync(storePkg, join(profile, 'node_modules', '@deepseek-harness-tui', 'dsh-tui'), 'dir');

    const resolved = resolveOriginalDshTuiEntryUrl(profile);
    expect(resolved).toMatch(/^file:\/\//);
    expect(resolved).toContain('/pnpm-store/dsh-tui-pkg/lib/types/index.js');
  });
});

describe('dsh-question-bridge hardening: protocol validation, timeout clamping, UTF-8 & SIGKILL', () => {
  it('clamps oversized BOTMUX_DSH_ASK_TIMEOUT_MS below INT32_MAX and rejects non-numeric suffixes', async () => {
    const home = tmp();
    const seenTimeoutFile = join(home, 'seen-timeout.txt');
    const hook = makeHookScript(home, 'timeout-echo.mjs', `
import { writeFileSync } from 'node:fs';
process.stdin.resume();
process.stdin.on('end', () => {
  writeFileSync(process.argv[2], String(process.env.BOTMUX_ASK_TIMEOUT_MS || ''));
  setTimeout(() => {
    process.stdout.write(JSON.stringify({ answers: [{ id: 'q', selected: ['Yes'] }] }));
  }, 80);
});
`);
    // 2147483647 + 100 overflows 32-bit signed int in Node/Bun timers if unclamped,
    // causing an immediate ~1ms timeout before the 80ms hook responds.
    process.env.BOTMUX_DSH_ASK_TIMEOUT_MS = '2147483647';
    const listener = await loadOfficialListener(home, { cmd: process.execPath, args: [hook, seenTimeoutFile] }, 'timeout-clamp');
    const answer = await listener(
      { questions: [{ id: 'q', question: 'Q?', options: [{ label: 'Yes' }, { label: 'No' }] }] },
      async () => ({ answers: [] }),
    );
    expect(answer).toEqual({ answers: [{ id: 'q', selected: ['Yes'] }] });
    expect(readFileSync(seenTimeoutFile, 'utf8')).toBe('86400000');

    // Non-numeric suffix like "10ms" must NOT be parsed as 10ms via parseInt
    process.env.BOTMUX_DSH_ASK_TIMEOUT_MS = '10ms';
    const answer2 = await listener(
      { questions: [{ id: 'q', question: 'Q?', options: [{ label: 'Yes' }, { label: 'No' }] }] },
      async () => ({ answers: [] }),
    );
    expect(answer2).toEqual({ answers: [{ id: 'q', selected: ['Yes'] }] });
    expect(readFileSync(seenTimeoutFile, 'utf8')).toBe('3600000');
  }, 20_000);

  it('preserves multi-byte UTF-8 option labels split across stdout chunks', async () => {
    const home = tmp();
    const labelA = '确认执行部署方案';
    const labelB = '取消本次变更';
    const hook = makeHookScript(home, 'utf8-split.mjs', `
process.stdin.resume();
process.stdin.on('end', () => {
  const payload = Buffer.from(JSON.stringify({ answers: [{ id: 'q', selected: [${JSON.stringify(labelA)}] }] }), 'utf8');
  const target = Buffer.from(${JSON.stringify(labelA)}, 'utf8');
  const idx = payload.indexOf(target);
  // Split right inside the first 3-byte Chinese UTF-8 character
  const splitAt = idx + 1;
  process.stdout.write(payload.subarray(0, splitAt));
  setTimeout(() => {
    process.stdout.write(payload.subarray(splitAt));
  }, 20);
});
`);
    const listener = await loadOfficialListener(home, { cmd: process.execPath, args: [hook] }, 'utf8-split');
    const answer = await listener(
      { questions: [{ id: 'q', question: '请选择', options: [{ label: labelA }, { label: labelB }] }] },
      async () => ({ answers: [] }),
    );
    expect(answer).toEqual({ answers: [{ id: 'q', selected: [labelA] }] });
  }, 20_000);

  it('escalates to SIGKILL when a timed-out hook ignores SIGTERM', async () => {
    const home = tmp();
    const pidFile = join(home, 'stubborn.pid');
    const hook = makeHookScript(home, 'stubborn-hook.mjs', `
import { writeFileSync } from 'node:fs';
process.on('SIGTERM', () => {});
writeFileSync(process.argv[2], String(process.pid));
setInterval(() => {}, 1000);
`);
    process.env.BOTMUX_DSH_ASK_TIMEOUT_MS = '80';
    const listener = await loadOfficialListener(home, { cmd: process.execPath, args: [hook, pidFile] }, 'sigkill-escalation');
    await expect(
      listener(
        { questions: [{ id: 'q', question: 'Q?', options: [{ label: 'Yes' }, { label: 'No' }] }] },
        async () => ({ answers: [] }),
      ),
    ).rejects.toThrow(/timeout/);

    expect(existsSync(pidFile)).toBe(true);
    const childPid = Number(readFileSync(pidFile, 'utf8').trim());
    spawnedPids.add(childPid);
    expect(await waitForPidDead(childPid, 3_000)).toBe(true);
  }, 15_000);

  it('enforces answer cardinality, deduplication, non-empty response, custom limit and request/stdin bounds', async () => {
    const home = tmp();
    const ranMarker = join(home, 'hook-ran.marker');
    const dynamicHook = makeHookScript(home, 'dynamic-answer.mjs', `
import { writeFileSync } from 'node:fs';
writeFileSync(process.argv[2], 'ran');
process.stdin.resume();
process.stdin.on('end', () => {
  process.stdout.write(process.env.TEST_HOOK_REPLY || '');
});
`);
    const listener = await loadOfficialListener(home, { cmd: process.execPath, args: [dynamicHook, ranMarker] }, 'protocol-bounds');
    const singleReq = { questions: [{ id: 'q', question: 'Q?', options: [{ label: 'Yes' }, { label: 'No' }] }] };
    const multiReq = { questions: [{ id: 'q', question: 'Q?', multiSelect: true, options: [{ label: 'Yes' }, { label: 'No' }] }] };

    // Single-select returning multiple options must fail
    process.env.TEST_HOOK_REPLY = JSON.stringify({ answers: [{ id: 'q', selected: ['Yes', 'No'] }] });
    await expect(listener(singleReq, async () => ({ answers: [] }))).rejects.toThrow(/single-select/);

    // Multi-select returning valid distinct options succeeds
    await expect(listener(multiReq, async () => ({ answers: [] }))).resolves.toEqual({
      answers: [{ id: 'q', selected: ['Yes', 'No'] }],
    });

    // Duplicate selection must fail even on multi-select
    process.env.TEST_HOOK_REPLY = JSON.stringify({ answers: [{ id: 'q', selected: ['Yes', 'Yes'] }] });
    await expect(listener(multiReq, async () => ({ answers: [] }))).rejects.toThrow(/duplicate selection/);

    // Empty selection without non-empty custom text must fail
    process.env.TEST_HOOK_REPLY = JSON.stringify({ answers: [{ id: 'q', selected: [] }] });
    await expect(listener(singleReq, async () => ({ answers: [] }))).rejects.toThrow(/must select an option or provide custom text/);

    process.env.TEST_HOOK_REPLY = JSON.stringify({ answers: [{ id: 'q', selected: [], custom: '   ' }] });
    await expect(listener(singleReq, async () => ({ answers: [] }))).rejects.toThrow(/must select an option or provide custom text/);

    // Non-empty custom answer without selected option succeeds
    process.env.TEST_HOOK_REPLY = JSON.stringify({ answers: [{ id: 'q', selected: [], custom: 'custom reply' }] });
    await expect(listener(singleReq, async () => ({ answers: [] }))).resolves.toEqual({
      answers: [{ id: 'q', selected: [], custom: 'custom reply' }],
    });

    // Oversized custom answer (> 65536 chars) must fail
    process.env.TEST_HOOK_REPLY = JSON.stringify({ answers: [{ id: 'q', selected: [], custom: 'a'.repeat(65_537) }] });
    await expect(listener(singleReq, async () => ({ answers: [] }))).rejects.toThrow(/custom answer is too long/);
    delete process.env.TEST_HOOK_REPLY;

    // Duplicate question id must be rejected before spawning hook
    rmSync(ranMarker, { force: true });
    await expect(listener({
      questions: [
        { id: 'dup', question: 'Q1?', options: [{ label: 'A' }, { label: 'B' }] },
        { id: 'dup', question: 'Q2?', options: [{ label: 'A' }, { label: 'B' }] },
      ],
    }, async () => ({ answers: [] }))).rejects.toThrow(/duplicate id/);
    expect(existsSync(ranMarker)).toBe(false);

    // > 50 questions must be rejected before spawning hook
    const tooManyQuestions = Array.from({ length: 51 }, (_, i) => ({
      id: `q${i}`,
      question: `Question ${i}?`,
      options: [{ label: 'A' }, { label: 'B' }],
    }));
    await expect(listener({ questions: tooManyQuestions }, async () => ({ answers: [] }))).rejects.toThrow(/too many questions/);
    expect(existsSync(ranMarker)).toBe(false);

    // > 100 options must be rejected before spawning hook
    const tooManyOptions = Array.from({ length: 101 }, (_, i) => ({ label: `opt-${i}` }));
    await expect(listener({
      questions: [{ id: 'q', question: 'Q?', options: tooManyOptions }],
    }, async () => ({ answers: [] }))).rejects.toThrow(/too many options/);
    expect(existsSync(ranMarker)).toBe(false);

    // Serialized payload > 1 MiB must fail with stdin-overflow without spawning hook
    await expect(listener({
      questions: [{ id: 'q', question: 'Q?', detail: 'd'.repeat(1024 * 1024 + 64), options: [{ label: 'A' }, { label: 'B' }] }],
    }, async () => ({ answers: [] }))).rejects.toThrow(/stdin-overflow/);
    expect(existsSync(ranMarker)).toBe(false);
  }, 30_000);

  it('accepts empty selections for multi-select questions and empty slots in mixed batches', async () => {
    const home = tmp();
    const ranMarker = join(home, 'hook-ran.marker');
    const dynamicHook = makeHookScript(home, 'empty-multi-answer.mjs', `
import { writeFileSync } from 'node:fs';
writeFileSync(process.argv[2], 'ran');
process.stdin.resume();
process.stdin.on('end', () => {
  process.stdout.write(process.env.TEST_HOOK_REPLY || '');
});
`);
    const listener = await loadOfficialListener(home, { cmd: process.execPath, args: [dynamicHook, ranMarker] }, 'empty-multi');
    const multiReq = {
      questions: [{ id: 'q', question: 'Q?', multiSelect: true, options: [{ label: 'Yes' }, { label: 'No' }] }],
    };

    // The ask broker lets users confirm an empty all-multi answer, and the
    // DSH question store accepts selected: [] as a real answer.
    process.env.TEST_HOOK_REPLY = JSON.stringify({ answers: [{ id: 'q', selected: [] }] });
    await expect(listener(multiReq, async () => ({ answers: [] }))).resolves.toEqual({
      answers: [{ id: 'q', selected: [] }],
    });

    const mixedReq = {
      questions: [
        { id: 'q1', question: 'single?', options: [{ label: 'A' }, { label: 'B' }] },
        { id: 'q2', question: 'multi?', multiSelect: true, options: [{ label: 'X' }, { label: 'Y' }] },
      ],
    };
    process.env.TEST_HOOK_REPLY = JSON.stringify({
      answers: [{ id: 'q1', selected: ['A'] }, { id: 'q2', selected: [] }],
    });
    await expect(listener(mixedReq, async () => ({ answers: [] }))).resolves.toEqual({
      answers: [{ id: 'q1', selected: ['A'] }, { id: 'q2', selected: [] }],
    });

    // A single-select slot must still be non-empty even inside a mixed batch.
    process.env.TEST_HOOK_REPLY = JSON.stringify({
      answers: [{ id: 'q1', selected: [] }, { id: 'q2', selected: ['X'] }],
    });
    await expect(listener(mixedReq, async () => ({ answers: [] }))).rejects.toThrow(/must select an option/);
    delete process.env.TEST_HOOK_REPLY;
  }, 30_000);
});

describe('dsh-question-bridge hardening: signal log safety, cross-agent state & provider restore', () => {
  const STATUS_DRIVER_SOURCE = `
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
const [pluginPath, homeDir, doneFile, mode, ownerSessionId, statusScript] = process.argv.slice(2);
const injectDir = homeDir + '/.dsh-tui/inject';
mkdirSync(injectDir, { recursive: true });
function writeServers(records) {
  writeFileSync(injectDir + '/servers.json', JSON.stringify(records));
}
if (mode === 'empty-then-valid') {
  writeServers([{ pid: process.pid, sessionId: '   ', cwd: homeDir, startedAt: Date.now() }]);
} else if (mode === 'oversized-servers') {
  writeFileSync(injectDir + '/servers.json', '[' + ' '.repeat(300 * 1024) + JSON.stringify({ pid: process.pid, sessionId: ownerSessionId, cwd: homeDir, startedAt: Date.now() }) + ']');
} else {
  writeServers([{ pid: process.pid, sessionId: ownerSessionId, cwd: homeDir, startedAt: Date.now() }]);
}
const listeners = new Map();
const mod = await import(pluginPath);
const ctx = {
  get: () => undefined,
  on: (name, fn) => { listeners.set(name, fn); return () => {}; },
  effect: () => () => {},
  loader: { entries: function* () { yield { options: { id: 'dsh-tui', config: {} } }; } },
};
await mod.apply(ctx, {});
await new Promise(r => setTimeout(r, 600));
if (mode === 'empty-then-valid') {
  writeServers([{ pid: process.pid, sessionId: ownerSessionId, cwd: homeDir, startedAt: Date.now() }]);
  await new Promise(r => setTimeout(r, 600));
}
for (const token of statusScript === 'none' ? [] : statusScript.split(',')) {
  const sep = token.indexOf(':');
  const who = token.slice(0, sep);
  const status = token.slice(sep + 1);
  listeners.get('agent/status')?.({
    agent: { session: { id: who === 'owner' ? ownerSessionId : who } },
    status,
  });
}
await new Promise(r => setTimeout(r, 1500));
const holdMs = Number(process.env.BOTMUX_HARDENING_HOLD_MS || 0);
if (Number.isFinite(holdMs) && holdMs > 0) await new Promise(r => setTimeout(r, holdMs));
appendFileSync(doneFile, 'done');
`;

  async function runStatusDriver(opts: {
    home: string;
    sessionId: string;
    mode?: 'normal' | 'empty-then-valid' | 'oversized-servers';
    statusScript?: string;
    publishedTurn?: { turnId: string; dispatchAttempt?: number };
    relayRaw?: Record<string, unknown>;
    readyCommand?: string;
    holdMs?: number;
    preSetup?: (dataDir: string, signalLogPath: string) => void;
    salt: string;
  }) {
    const profile = makeDshTuiProfile(opts.home);
    const patch = ensureDshQuestionBridgePatch({
      cliId: 'dsh-tui',
      homeDir: opts.home,
      dshTuiProfileDir: profile,
      hookCommand: { cmd: '/bin/true', args: [] },
      buildSalt: opts.salt,
    })!;
    const dataDir = join(opts.home, 'session-data');
    const relayDir = join(opts.home, 'relay');
    const signalLogDir = join(dataDir, 'ready-signal');
    mkdirSync(signalLogDir, { recursive: true, mode: 0o700 });
    mkdirSync(relayDir, { recursive: true });
    const signalLogPath = join(signalLogDir, `${opts.sessionId}.log`);
    if (opts.preSetup) {
      opts.preSetup(dataDir, signalLogPath);
    } else if (/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/.test(opts.sessionId) && !opts.sessionId.includes('..')) {
      writeFileSync(signalLogPath, '');
    }
    if (opts.publishedTurn && /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/.test(opts.sessionId) && !opts.sessionId.includes('..')) {
      const identityDir = join(dataDir, 'cli-identity', `${opts.sessionId}.bin`, '.data');
      mkdirSync(identityDir, { recursive: true });
      writeFileSync(join(identityDir, 'turn.json'), JSON.stringify(opts.publishedTurn), { mode: 0o600 });
    }
    if (opts.relayRaw) {
      writeFileSync(join(relayDir, RELAY_ORIGIN_CAPABILITY_BASENAME), JSON.stringify(opts.relayRaw), { mode: 0o600 });
    }

    const readyFile = join(opts.home, 'ready-fired');
    const readyCmdScript = makeExecutable(
      join(opts.home, 'ready-cmd.mjs'),
      `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(readyFile)}, "fired\\n");\n`,
    );
    const idleFile = join(opts.home, 'idle-payloads');
    const idleCmdScript = makeExecutable(
      join(opts.home, 'idle-cmd.mjs'),
      `import { appendFileSync, readFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(idleFile)}, readFileSync(0, "utf8") + "\\n");\n`,
    );
    const doneFile = join(opts.home, 'done');
    const driver = join(opts.home, 'driver.mjs');
    writeFileSync(driver, STATUS_DRIVER_SOURCE);

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: opts.home,
      USERPROFILE: opts.home,
      SESSION_DATA_DIR: dataDir,
      BOTMUX_SESSION_ID: opts.sessionId,
      BOTMUX_CHAT_ID: 'oc_hardening',
      BOTMUX_LARK_APP_ID: 'cli_hardening',
      BOTMUX_READY_COMMAND: opts.readyCommand ?? `"${process.execPath}" "${readyCmdScript}"`,
      BOTMUX_TURN_IDLE_COMMAND: `"${process.execPath}" "${idleCmdScript}"`,
      BOTMUX_HARDENING_HOLD_MS: String(opts.holdMs ?? 0),
    };
    if (opts.relayRaw) env.BOTMUX_SEND_RELAY = relayDir;
    else delete env.BOTMUX_SEND_RELAY;

    const child = spawnTsScript(
      driver,
      [patch.pluginPath, opts.home, doneFile, opts.mode ?? 'normal', 'owner-dsh-session', opts.statusScript ?? 'none'],
      { env, stdio: ['ignore', 'pipe', 'pipe'] },
    ) as ChildProcessWithoutNullStreams;
    children.add(child);
    let output = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (c: string) => { output += c; });
    child.stderr.on('data', (c: string) => { output += c; });
    const status = await new Promise<number | null>((resolvePromise, rejectPromise) => {
      child.once('error', rejectPromise);
      child.once('close', resolvePromise);
      setTimeout(() => { try { child.kill('SIGKILL'); } catch {} }, Math.max(20_000, (opts.holdMs ?? 0) + 15_000)).unref();
    });
    if (!existsSync(doneFile)) {
      throw new Error(`status driver failed (status=${status})\n${output}`);
    }
    const readyCount = existsSync(readyFile) ? readFileSync(readyFile, 'utf8').split('\n').filter(Boolean).length : 0;
    const idlePayloads = existsSync(idleFile)
      ? readFileSync(idleFile, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>)
      : [];
    const signalEvents = existsSync(signalLogPath) && !opts.preSetup
      ? readFileSync(signalLogPath, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line) as Record<string, unknown>)
      : [];
    return { readyCount, idlePayloads, signalEvents, dataDir };
  }

  it('blocks BOTMUX_SESSION_ID path traversal and symlink truncation in botmuxLogSignalEvent', async () => {
    // (a) Traversal BOTMUX_SESSION_ID must never write outside ready-signal/
    const traversalHome = tmp();
    const traversalRun = await runStatusDriver({
      home: traversalHome,
      sessionId: '../escaped-log',
      salt: 'log-traversal',
    });
    expect(existsSync(join(traversalRun.dataDir, 'escaped-log.log'))).toBe(false);

    // (b) Symlink at ready-signal/<sessionId>.log pointing to a large victim file must NOT be truncated or written
    const symlinkHome = tmp();
    const victimFile = join(symlinkHome, 'victim-secret.txt');
    const originalVictimContent = 'V'.repeat(READY_SIGNAL_LOG_MAX_BYTES + 128);
    writeFileSync(victimFile, originalVictimContent);
    await runStatusDriver({
      home: symlinkHome,
      sessionId: 'sess-symlink-victim',
      salt: 'log-symlink',
      preSetup: (_dataDir, signalLogPath) => {
        symlinkSync(victimFile, signalLogPath);
      },
    });
    expect(readFileSync(victimFile, 'utf8')).toBe(originalVictimContent);
  }, 30_000);

  it('isolates per-agent previousStatus so sibling agents neither swallow nor fabricate owner turn-idle', async () => {
    // Sequence 1: owner:running -> sibling:idle -> owner:idle must still fire 1 turn-idle for owner
    const run1 = await runStatusDriver({
      home: tmp(),
      sessionId: 'sess-iso-1',
      statusScript: 'owner:running,sibling-a:idle,owner:idle',
      publishedTurn: { turnId: 'turn-iso-1', dispatchAttempt: 1 },
      salt: 'sibling-swallow',
    });
    expect(run1.idlePayloads).toEqual([
      expect.objectContaining({
        v: TURN_IDLE_PROTOCOL_VERSION,
        seq: 1,
        turnId: 'turn-iso-1',
        dispatchAttempt: 1,
      }),
    ]);

    // Sequence 2: owner:running -> owner:idle -> sibling:running -> owner:idle must fire ONLY 1 turn-idle
    const run2 = await runStatusDriver({
      home: tmp(),
      sessionId: 'sess-iso-2',
      statusScript: 'owner:running,owner:idle,sibling-b:running,owner:idle',
      publishedTurn: { turnId: 'turn-iso-2', dispatchAttempt: 2 },
      salt: 'sibling-duplicate',
    });
    expect(run2.idlePayloads).toHaveLength(1);
    expect(run2.idlePayloads[0]).toMatchObject({
      v: TURN_IDLE_PROTOCOL_VERSION,
      seq: 1,
      turnId: 'turn-iso-2',
      dispatchAttempt: 2,
    });
  }, 30_000);

  it('fails closed on relay capability missing sessionId, empty inject sessionId, and oversized servers.json', async () => {
    // Relay capability file missing sessionId must NOT be accepted when BOTMUX_SESSION_ID is set
    const relayRun = await runStatusDriver({
      home: tmp(),
      sessionId: 'sess-relay-strict',
      statusScript: 'owner:running,owner:idle',
      relayRaw: {
        token: 'a'.repeat(64),
        turnId: 'relay-missing-sid',
        dispatchAttempt: 1,
      },
      salt: 'relay-missing-sid',
    });
    expect(relayRun.idlePayloads).toEqual([]);

    // Empty/whitespace inject sessionId must be rejected, NOT lock ready, and allow later valid record
    const emptyInjectRun = await runStatusDriver({
      home: tmp(),
      sessionId: 'sess-empty-inject',
      mode: 'empty-then-valid',
      statusScript: 'owner:running,owner:idle',
      publishedTurn: { turnId: 'turn-after-empty', dispatchAttempt: 1 },
      salt: 'empty-inject-sid',
    });
    expect(emptyInjectRun.readyCount).toBe(1);
    expect(emptyInjectRun.idlePayloads).toHaveLength(1);
    expect(emptyInjectRun.signalEvents[0]).toMatchObject({
      event: 'inject-record-rejected',
      reason: 'invalid-sessionId',
    });

    // Oversized servers.json (> 256 KiB) must be ignored
    const oversizedRun = await runStatusDriver({
      home: tmp(),
      sessionId: 'sess-oversized',
      mode: 'oversized-servers',
      salt: 'oversized-servers',
    });
    expect(oversizedRun.readyCount).toBe(0);
  }, 30_000);

  it('reaps detached status command process group on timeout without leaking shell grandchildren', async () => {
    const home = tmp();
    const grandchildPidFile = join(home, 'grandchild.pid');
    const sleeperScript = makeExecutable(
      join(home, 'sleeper.mjs'),
      `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(grandchildPidFile)}, String(process.pid));\nsetInterval(() => {}, 1000);\n`,
    );
    // Run via /bin/sh without exec so node is a child of /bin/sh in the detached process group.
    const readyCommand = `"${process.execPath}" "${sleeperScript}" ; sleep 60`;
    await runStatusDriver({
      home,
      sessionId: 'sess-pgid-reap',
      readyCommand,
      holdMs: 16_000,
      salt: 'pgid-reap',
    });

    expect(existsSync(grandchildPidFile)).toBe(true);
    const grandchildPid = Number(readFileSync(grandchildPidFile, 'utf8').trim());
    spawnedPids.add(grandchildPid);
    expect(await waitForPidDead(grandchildPid, 3_000)).toBe(true);
  }, 40_000);

  it('keeps wrapLegacyProvider restore idempotent and ownership-checked against third-party wrappers', async () => {
    const home = tmp();
    const originalSource = `
export const name = 'dsh-tui';
export const inject = ['agents'];
export const Config = {};
export async function apply(ctx) {
  ctx.userQuestions.registerProvider({ ask: async () => ({ answers: [{ id: 'q', selected: ['Native'] }] }) });
}
`;
    const profile = makeDshTuiProfile(home, originalSource);
    process.env.BOTMUX_SESSION_ID = 'sess-wrap-restore';
    process.env.BOTMUX_CHAT_ID = 'oc_wrap';
    process.env.BOTMUX_LARK_APP_ID = 'cli_wrap';
    const patch = ensureDshQuestionBridgePatch({
      cliId: 'dsh-tui',
      homeDir: home,
      dshTuiProfileDir: profile,
      hookCommand: { cmd: process.execPath, args: ['-e', ''] },
      buildSalt: 'wrap-restore-ownership',
    })!;
    const mod = await import(`${pathToFileURL(patch.pluginPath).href}?case=${Date.now()}-wrap`);
    const originalRegister = function (this: any, provider: any) {
      this.provider = provider;
      return () => { this.provider = undefined; };
    };
    const service: any = { provider: undefined, registerProvider: originalRegister };
    const cleanups: Array<() => void> = [];
    const ctx: any = {
      userQuestions: service,
      get: (name: string) => name === 'userQuestions' ? service : undefined,
      effect: (fn: () => (() => void) | void) => {
        const dispose = fn();
        if (typeof dispose === 'function') cleanups.push(dispose);
      },
      loader: { entries: function* () { yield { options: { id: 'dsh-tui', config: { fullscreen: true } } }; } },
    };

    await mod.apply(ctx, {});
    // Finally already restored originalRegister
    expect(service.registerProvider).toBe(originalRegister);

    // Third-party plugin subsequently replaces registerProvider
    const thirdPartyRegister = () => () => {};
    service.registerProvider = thirdPartyRegister;

    // Triggering delayed effect cleanup must NOT overwrite thirdPartyRegister
    for (const cleanup of cleanups) cleanup();
    expect(service.registerProvider).toBe(thirdPartyRegister);

    // Also verify ownership check when third-party replaces registerProvider during original.apply
    const home2 = tmp();
    const originalSource2 = `
export const name = 'dsh-tui';
export const inject = ['agents'];
export const Config = {};
export async function apply(ctx) {
  ctx.userQuestions.registerProvider = globalThis.__thirdPartyDuringApply;
}
`;
    const thirdPartyDuringApply = () => () => {};
    (globalThis as any).__thirdPartyDuringApply = thirdPartyDuringApply;
    try {
      const profile2 = makeDshTuiProfile(home2, originalSource2);
      const patch2 = ensureDshQuestionBridgePatch({
        cliId: 'dsh-tui',
        homeDir: home2,
        dshTuiProfileDir: profile2,
        hookCommand: { cmd: process.execPath, args: ['-e', ''] },
        buildSalt: 'wrap-restore-during-apply',
      })!;
      const mod2 = await import(`${pathToFileURL(patch2.pluginPath).href}?case=${Date.now()}-wrap2`);
      const service2: any = { registerProvider: originalRegister };
      const ctx2: any = {
        userQuestions: service2,
        get: (name: string) => name === 'userQuestions' ? service2 : undefined,
        effect: () => undefined,
        loader: { entries: function* () { yield { options: { id: 'dsh-tui', config: { fullscreen: true } } }; } },
      };
      await mod2.apply(ctx2, {});
      expect(service2.registerProvider).toBe(thirdPartyDuringApply);
    } finally {
      delete (globalThis as any).__thirdPartyDuringApply;
    }
  }, 20_000);
});

describe('dsh-question-bridge hardening: bounded JSON reads and abort ordering', () => {
  async function loadTuiWrapper(salt: string) {
    const home = tmp();
    const profile = makeDshTuiProfile(home);
    process.env.BOTMUX_SESSION_ID = 'sess-bounded-json';
    process.env.BOTMUX_CHAT_ID = 'oc_bounded';
    process.env.BOTMUX_LARK_APP_ID = 'cli_bounded';
    const patch = ensureDshQuestionBridgePatch({
      cliId: 'dsh-tui',
      homeDir: home,
      dshTuiProfileDir: profile,
      hookCommand: { cmd: '/bin/true', args: [] },
      buildSalt: salt,
    })!;
    const mod = await import(`${pathToFileURL(patch.pluginPath).href}?case=${salt}`);
    return { home, mod };
  }

  it('rejects growth/truncation after fstat and enforces the size cap', async () => {
    const { home, mod } = await loadTuiWrapper('bounded-json-race');
    expect(typeof mod.readBoundedJsonFd).toBe('function');
    const record = [{ pid: 1, sessionId: 's', startedAt: Date.now() }];
    const valid = JSON.stringify(record);

    // Unchanged size parses (positive control).
    const normalFile = join(home, 'normal.json');
    writeFileSync(normalFile, valid);
    let fd = openSync(normalFile, constants.O_RDONLY);
    let size = fstatSync(fd).size;
    expect(mod.readBoundedJsonFd(fd, size)).toEqual(record);
    closeSync(fd);

    // Growth between fstat and read: extra bytes change bytesRead vs size.
    const growthFile = join(home, 'growth.json');
    writeFileSync(growthFile, valid);
    fd = openSync(growthFile, constants.O_RDONLY);
    size = fstatSync(fd).size;
    appendFileSync(growthFile, ' '.repeat(4 * 1024 * 1024));
    expect(mod.readBoundedJsonFd(fd, size)).toBeUndefined();
    closeSync(fd);

    // Truncation after fstat on a fresh sub-cap file. Remove only trailing
    // whitespace so the remaining prefix is still valid JSON: this isolates
    // the short-read size guard from both the cap guard and JSON parse failure.
    const truncateFile = join(home, 'truncate.json');
    writeFileSync(truncateFile, valid + '   ');
    fd = openSync(truncateFile, constants.O_RDONLY);
    size = fstatSync(fd).size;
    truncateSync(truncateFile, valid.length);
    expect(mod.readBoundedJsonFd(fd, size)).toBeUndefined();
    closeSync(fd);

    // An advertised size above the cap is rejected before allocating.
    const capFile = join(home, 'cap.json');
    writeFileSync(capFile, valid);
    fd = openSync(capFile, constants.O_RDONLY);
    expect(mod.readBoundedJsonFd(fd, 256 * 1024 + 1)).toBeUndefined();
    closeSync(fd);
  });

  it('reports aborted before stdin-overflow for an already cancelled request', async () => {
    const home = tmp();
    const hook = makeHookScript(home, 'never.mjs', 'setInterval(() => {}, 1000);');
    const listener = await loadOfficialListener(
      home,
      { cmd: process.execPath, args: [hook] },
      'abort-order',
    );
    const request = {
      signal: AbortSignal.abort(),
      questions: [{
        id: 'q',
        question: 'Q?',
        detail: 'd'.repeat(1024 * 1024 + 64),
        options: [{ label: 'A' }, { label: 'B' }],
      }],
    };
    await expect(listener(request, async () => ({ answers: [] }))).rejects.toThrow(/aborted/);
  });
});
