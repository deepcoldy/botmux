/**
 * Unit tests for CLI adapters: factory, buildArgs, patterns, properties.
 *
 * Run:  pnpm vitest run test/cli-adapters.test.ts
 */
// 第一个 import：测试围栏（unit-setup / bun-test-fence）没生效时整个文件直接拒跑。
// 本文件有用例会写 homedir() 推导的目录（PI_PLUGIN_DIR/extensions、~/.botmux/dsh-question-bridge 等）；
// 2026-11-06 一次绕过 setupFiles 的全量运行里，这些写入落在了真实的 ~/.botmux 下。
import { isInsideDir } from './helpers/require-fenced-data-dir.js';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { randomUUID } from 'node:crypto';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { chmodSync, chownSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, appendFileSync, symlinkSync, utimesSync, writeFileSync, type Stats } from 'node:fs';
import { codexHome } from '../src/services/codex-paths.js';

// ---------------------------------------------------------------------------
// Mock external dependencies BEFORE importing adapters
// ---------------------------------------------------------------------------

// Mock child_process so resolveCommand()'s shell probe returns nothing (the
// command falls through to the bare name). resolveCommand short-circuits
// absolute paths before probing, so absolute pathOverrides never hit this.
vi.mock('node:child_process', () => ({
  execSync: vi.fn(() => ''),
  execFileSync: vi.fn(() => ''),
  spawnSync: vi.fn(() => ({ stdout: '', status: 0 })),
  execFile: vi.fn((_bin, _args, _opts, cb) => { cb(null, '{}'); }),
}));

import { createCliAdapterSync, resolveEffectiveCliId, isDshOfficialRunnerCliId } from '../src/adapters/cli/registry.js';
import { t } from '../src/i18n/index.js';
import { escapeXmlTagLikeTokens } from '../src/utils/xml.js';
import { busyProbeRegion } from '../src/utils/busy-probe.js';
import { shouldWriteNow } from '../src/utils/input-gate.js';
import { isTypeAheadBlockedByBypass, resolvePtyInputPolicy } from '../src/utils/pty-input-policy.js';
import { TERMINAL_CANCEL_COOLDOWN_MS } from '../src/adapters/backend/critical-control-key.js';
import { createClaudeCodeAdapter } from '../src/adapters/cli/claude-code.js';
import { createAidenAdapter } from '../src/adapters/cli/aiden.js';
import { createCocoAdapter } from '../src/adapters/cli/coco.js';
import { createCodexAdapter } from '../src/adapters/cli/codex.js';
import { createCodexAppAdapter } from '../src/adapters/cli/codex-app.js';
import { createCursorAdapter, CURSOR_PLUGIN_DIR, cursorStopLeftParkedFollowUp } from '../src/adapters/cli/cursor.js';
import { createGeniusAdapter } from '../src/adapters/cli/genius.js';
import { createOpenCodeAdapter, isOpenCodeSessionId } from '../src/adapters/cli/opencode.js';
import { createMiMoCodeAdapter } from '../src/adapters/cli/mimocode.js';
import { statuslineHookCommand } from '../src/adapters/hook-command.js';
import {
  createAntigravityAdapter,
  resolveShadowedAntigravityStatusLine,
  supportsAntigravityFeedbackSurveySetting,
  supportsAntigravityStatusline,
} from '../src/adapters/cli/antigravity.js';
import { createMtrAdapter, mtrSessionIdForBotmuxSession } from '../src/adapters/cli/mtr.js';
import { GOAL_ENV } from '../src/workflows/v3/contract.js';
import { createHermesAdapter } from '../src/adapters/cli/hermes.js';
import { createMiraAdapter } from '../src/adapters/cli/mira.js';
import { createMirAdapter } from '../src/adapters/cli/mir.js';
import { createTraexAdapter, traexNativeSubagentHookConfig } from '../src/adapters/cli/traex.js';
import { createPiAdapter, buildPiArgs, piTurnBoundaryExtensionPath, materializePiTurnBoundaryExtension, piBotmuxHomeDir, canonicalSessionDataDir, effectiveProcessUid, ownerIsTrusted, extractAllPiExtensionArgvPaths, classifyVerifiedExtensionDir, resolveVerifiedPiExtensionRoots, isDaemonOwnedInitialPromptExtension, piTurnBoundaryExtensionFileName, PI_PLUGIN_DIR, PI_BUILTIN_SKILLS_DIR } from '../src/adapters/cli/pi.js';
import { PI_TURN_BOUNDARY_EXTENSION_SOURCE } from '../src/adapters/cli/pi-turn-boundary-extension-data.js';
import { PI_INITIAL_PROMPT_EXTENSION_SOURCE } from '../src/adapters/cli/pi-initial-prompt-extension-data.js';
import { preparePiInitialPromptArg } from '../src/adapters/cli/pi-initial-prompt.js';
import { buildFsPolicy, accessForPath, compileToBwrap, compileToSeatbelt } from '../src/adapters/cli/fs-policy.js';
import { buildMacScratchProfile, scratchCarveDenyConflictEnforced } from '../src/adapters/backend/scratch-sandbox-darwin.js';
import registerBotmuxTurnBoundaryExtension from '../src/adapters/cli/pi-turn-boundary-extension.js';
import { createCopilotAdapter } from '../src/adapters/cli/copilot.js';
import { createOhMyPiAdapter, ompSessionDir, OMP_PLUGIN_DIR, parseOmpModelsJson } from '../src/adapters/cli/oh-my-pi.js';
import { assertEbsdPerBotEnv, createEbsdAdapter, ebsdBotmuxSessionDir } from '../src/adapters/cli/ebsd.js';
import { createKimiAdapter } from '../src/adapters/cli/kimi.js';
import { createGrokAdapter } from '../src/adapters/cli/grok.js';
import { createKiroCliAdapter } from '../src/adapters/cli/kiro-cli.js';
import { createReasonixAdapter } from '../src/adapters/cli/reasonix.js';
import { createDshAdapter } from '../src/adapters/cli/dsh.js';
import { createDshTuiAdapter } from '../src/adapters/cli/dsh-tui.js';
import { buildBotmuxShellHints, buildBotmuxSystemPromptText } from '../src/adapters/cli/shared-hints.js';
import { stripAnsiScreenText } from '../src/utils/idle-detector.js';
import { ALL_CLI_IDS as REGISTRY_ALL_CLI_IDS } from '../src/adapters/cli/registry.js';
import { isRemoteCliId } from '../src/core/remote-cli-ids.js';
import type { CliAdapter, CliId, PtyHandle } from '../src/adapters/cli/types.js';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

// Derived from the registry's closed Record<CliId,…> instead of re-typed: the
// hand-written copy this replaced had silently dropped mojo, cursor and relay,
// so those adapters were never exercised by the loops below.
// riff/mojo are remote backends whose adapter is a stub, but constructing one is
// still valid — the assertions below only touch adapter-shape invariants.
const ALL_CLI_IDS: readonly CliId[] = REGISTRY_ALL_CLI_IDS;

// ---------------------------------------------------------------------------
// 1. Factory: createCliAdapterSync
// ---------------------------------------------------------------------------

describe('createCliAdapterSync factory', () => {
  it.each(ALL_CLI_IDS)('returns an adapter for "%s"', (id) => {
    const adapter = createCliAdapterSync(id, `/mock/bin/${id}`);
    expect(adapter).toBeDefined();
    expect(adapter.id).toBe(id);
  });

  it('throws for unknown CLI id', () => {
    expect(() => createCliAdapterSync('unknown-cli' as CliId)).toThrow(/Unknown CLI adapter/);
  });

  it('supportsSessionCwdMove：claude-code true，codex 缺省', () => {
    expect(createCliAdapterSync('claude-code').supportsSessionCwdMove).toBe(true);
    expect(createCliAdapterSync('codex').supportsSessionCwdMove).toBeUndefined();
  });

  it.each(ALL_CLI_IDS)('adapter for "%s" has resolvedBin set', (id) => {
    const adapter = createCliAdapterSync(id, `/opt/${id}`);
    // Riff/Mojo never have the worker spawn a local binary —
    // riff is pure HTTP and MojoBackend shells out per turn from the backend, so
    // their adapters deliberately report an empty resolvedBin. Remote Runner is
    // also off-box execution, but it intentionally launches a local provider
    // bridge process, so its configured executable must remain observable.
    if (isRemoteCliId(id) && id !== 'remote-runner') expect(adapter.resolvedBin).toBe('');
    // dsh joins the bundled-Node-runner group (upstream #858): its resolvedBin is
    // the node binary, not the pinned path.
    else if (id === 'codex-app' || id === 'mira' || id === 'mir' || id === 'dsh' || id === 'dsh-web' || id === 'minimax' || id === 'atomcode' || id === 'qodercli' || id === 'onlyloops' || id === 'linbo' || id === 'arkloop') expect(adapter.resolvedBin).toBe(process.execPath);
    else expect(adapter.resolvedBin).toBe(`/opt/${id}`);
  });
});

// ---------------------------------------------------------------------------
// 1b. Lazy binary resolution — constructing an adapter must NOT shell out.
// Regression for the setup hang: `botmux setup` builds an adapter just to read
// `modelChoices`; if resolveCommand ran at construction it could suspend setup
// via the interactive shell probe. The probe must defer to first resolvedBin read.
// ---------------------------------------------------------------------------

describe('lazy binary resolution', () => {
  // Direct CLI adapters resolve their actual executable lazily. Runner-backed
  // adapters (codex-app/mira) intentionally use process.execPath and are covered
  // by their own buildArgs tests below.
  const DIRECT_CLI_IDS: CliId[] = ['claude-code', 'seed', 'aiden', 'coco', 'codex', 'cursor', 'genius', 'opencode', 'opencode2', 'mimocode', 'antigravity', 'mtr', 'hermes', 'traex', 'copilot', 'ebsd', 'kimi', 'grok', 'kiro-cli', 'reasonix', 'dsh-tui'];

  it.each(DIRECT_CLI_IDS)('"%s": construction does not probe; first resolvedBin read does', async (id) => {
    const { spawnSync } = await import('node:child_process');
    const probe = vi.mocked(spawnSync);
    probe.mockClear();
    const adapter = createCliAdapterSync(id); // bare command name → would probe if eager
    // Seed eagerly resolves its bin to derive its data root; the others must not
    // touch the shell until resolvedBin is read.
    if (id !== 'seed') expect(probe).not.toHaveBeenCalled();
    probe.mockClear();
    void adapter.resolvedBin;
    if (id !== 'seed') expect(probe).toHaveBeenCalled();
  });

  it('memoises: a second resolvedBin read does not probe again', async () => {
    const { spawnSync } = await import('node:child_process');
    const probe = vi.mocked(spawnSync);
    const adapter = createCliAdapterSync('claude-code');
    void adapter.resolvedBin; // resolve + cache
    probe.mockClear();
    void adapter.resolvedBin; // cached → no probe
    expect(probe).not.toHaveBeenCalled();
  });

  it('codex buildArgs reuses the lazily resolved CLI path', async () => {
    const { spawnSync } = await import('node:child_process');
    const probe = vi.mocked(spawnSync);
    probe.mockClear();
    const adapter = createCliAdapterSync('codex');
    expect(probe).not.toHaveBeenCalled();
    void adapter.resolvedBin;
    expect(probe).toHaveBeenCalled();
    probe.mockClear();
    adapter.buildArgs({ sessionId: 's', resume: false });
    expect(probe).not.toHaveBeenCalled();
  });

});

// ---------------------------------------------------------------------------
// 2. buildArgs
// ---------------------------------------------------------------------------

describe('Codex zero injection isolation', () => {
  it('refuses shared Botmux skill files without deleting them or user skills', () => {
    const home = mkdtempSync(join(tmpdir(), 'botmux-zero-codex-'));
    const previous = process.env.CODEX_HOME;
    process.env.CODEX_HOME = home;
    try {
      mkdirSync(join(home, 'skills', 'botmux-send'), { recursive: true });
      const skill = join(home, 'skills', 'botmux-send', 'SKILL.md');
      writeFileSync(skill, 'shared skill');
      expect(() => createCodexAdapter().buildArgs({ sessionId: 'zero', resume: false, promptInjection: 'none' })).toThrow('全局 botmux 技能');
      expect(existsSync(skill)).toBe(true);
      expect(() => createCodexAdapter().buildArgs({ sessionId: 'ordinary', resume: false })).not.toThrow();
      rmSync(join(home, 'skills', 'botmux-send'), { recursive: true });
      mkdirSync(join(home, 'skills', 'user-skill'), { recursive: true });
      writeFileSync(join(home, 'skills', 'user-skill', 'SKILL.md'), 'user skill');
      expect(() => createCodexAdapter().buildArgs({ sessionId: 'zero', resume: true, promptInjection: 'none' })).not.toThrow();
    } finally {
      if (previous === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = previous;
      rmSync(home, { recursive: true, force: true });
    }
  });
});

// The local-address rule is no longer injected into adapter system prompts
// (removed by maintainer decision; the deterministic output policy handles
// address rewriting). Every self-built adapter's routing block stays present
// but must be free of the old rule copy.
describe('local-address rule absent from adapter-built system prompts', () => {
  const ruleFragment = '无法访问开发机文件或本机服务';
  const adapters = [
    ['claude-code', () => createClaudeCodeAdapter()],
    ['genius', () => createGeniusAdapter('/bin/genius')],
    ['grok', () => createGrokAdapter('/bin/grok')],
    ['pi', () => createPiAdapter('/bin/pi', () => '/tmp/boundary.js')],
    ['oh-my-pi', () => createOhMyPiAdapter('/bin/omp', () => '/tmp/boundary.js')],
  ] as const;
  it.each(adapters)('%s keeps the routing block and drops the local-address rule', (_name, create) => {
    const env: Record<string, string> = {};
    const args = create().buildArgs({ sessionId: 'sess-local-rule', resume: false, locale: 'zh', botName: 'B',
      botOpenId: 'ou_b', env });
    const prompt = [...args, ...Object.values(env)].join('\n');
    expect(prompt).toContain('<botmux_routing>');
    expect(prompt).not.toContain(ruleFragment);
  });
});

describe('zero injection with structured final reply adapters', () => {
  it.each([false, true])('Grok omits only Botmux rules and preserves the task (resume=%s)', resume => {
    const args = createGrokAdapter('/bin/grok').buildArgs({ sessionId: 'zero-grok', resume,
      promptInjection: 'none', initialPrompt: '检查变更', botName: 'Sub' });
    expect(args).not.toContain('--rules');
    expect(args.join(' ')).not.toContain('botmux_routing');
    expect(args).toContain('检查变更');
  });

  for (const [name, create] of [
    ['pi', () => createPiAdapter('/bin/pi', () => '/tmp/boundary.js')],
    ['oh-my-pi', () => createOhMyPiAdapter('/bin/omp', () => '/tmp/boundary.js')],
  ] as const) {
    it(`${name} keeps final-detection hooks while dropping skills and inherited prompt channels`, () => {
      for (const resume of [false, true]) {
        const env: Record<string, string> = { BOTMUX_APPEND_SYSTEM_PROMPT: 'stale rules', BOTMUX_APPEND_SYSTEM_PROMPT_FILE: '/tmp/stale-rules' };
        const args = create().buildArgs({ sessionId: 'zero-pi', resume, promptInjection: 'none', env, skillPluginDir: '/tmp/plugin' });
        expect(args).toContain('--extension');
        expect(args).not.toContain('--skill');
        expect(args).not.toContain('--plugin-dir');
        expect(args).not.toContain('--append-system-prompt');
        expect(env.BOTMUX_APPEND_SYSTEM_PROMPT).toBe('');
        expect(env.BOTMUX_APPEND_SYSTEM_PROMPT_FILE).toBe('');
        const handlers: Record<string, (event?: any) => any> = {};
        const appendEntry = vi.fn();
        registerBotmuxTurnBoundaryExtension({ on: (event: string, handler: any) => { handlers[event] = handler; }, appendEntry } as any);
        vi.stubEnv('BOTMUX_APPEND_SYSTEM_PROMPT', env.BOTMUX_APPEND_SYSTEM_PROMPT);
        vi.stubEnv('BOTMUX_APPEND_SYSTEM_PROMPT_FILE', env.BOTMUX_APPEND_SYSTEM_PROMPT_FILE);
        try {
          expect(handlers.before_agent_start({ systemPrompt: 'native prompt' })).toBeUndefined();
          handlers.agent_end({ messages: [{ role: 'assistant', stopReason: 'stop' }] });
          handlers.agent_settled();
          expect(appendEntry).toHaveBeenCalledWith('botmux-turn-settled', { lastStopReason: 'stop' });
        } finally { vi.unstubAllEnvs(); }
      }
    });
  }
});

// The .mjs is embedded verbatim for the real Pi process; importing the typed
// twin alone cannot catch a behavior change in just one of the two copies.
const piTurnBoundaryImplementations = [
  ['typed twin (.ts)', async () => registerBotmuxTurnBoundaryExtension],
  ['runtime source (.mjs)', async (): Promise<typeof registerBotmuxTurnBoundaryExtension> =>
    (await import('../src/adapters/cli/pi-turn-boundary-extension.mjs' as string)).default],
] as const;

// Input submitted while Pi is busy is written to the session only when Pi
// dequeues it; the extension records the acceptance at submit time instead.
describe('pi turn-boundary extension: queued input marker', () => {
  for (const [name, load] of piTurnBoundaryImplementations) {
    it(`${name}: marks input Pi will queue, and nothing for idle input`, async () => {
      const register = await load();
      const handlers: Record<string, (event?: any) => any> = {};
      const appendEntry = vi.fn();
      register({ on: (event: string, handler: any) => { handlers[event] = handler; }, appendEntry } as any);
      expect(handlers.input({ type: 'input', text: 'idle', source: 'interactive' })).toBeUndefined();
      expect(appendEntry).not.toHaveBeenCalled();
      handlers.input({ type: 'input', text: 'busy', source: 'interactive', streamingBehavior: 'steer' });
      handlers.input({ type: 'input', text: 'later', source: 'interactive', streamingBehavior: 'followUp' });
      expect(appendEntry.mock.calls).toEqual([
        ['botmux-input-queued', { behavior: 'steer' }],
        ['botmux-input-queued', { behavior: 'followUp' }],
      ]);
    });

    it(`${name}: still registers every other handler when the input event is rejected`, async () => {
      const register = await load();
      const handlers: Record<string, (event?: any) => any> = {};
      register({
        on: (event: string, handler: any) => {
          if (event === 'input') throw new Error('unknown event');
          handlers[event] = handler;
        },
        appendEntry: vi.fn(),
      } as any);
      expect(Object.keys(handlers).sort()).toEqual(['agent_end', 'agent_settled', 'before_agent_start', 'model_select', 'session_start', 'session_tree']);
    });
  }
});

describe('claude-code buildArgs', () => {
  it('zero injection omits Botmux system prompts and both plugin directories on fresh and resumed CLI launches', () => {
    for (const resume of [false, true]) {
      const args = createClaudeCodeAdapter().buildArgs({ sessionId: 'zero', resume,
        promptInjection: 'none', skillPluginDir: '/tmp/custom-plugin', botName: 'Sub' });
      expect(args).not.toContain('--append-system-prompt');
      expect(args).not.toContain('--plugin-dir');
      expect(args.join(' ')).not.toContain('botmux_routing');
    }
  });

  const adapter = createClaudeCodeAdapter('/usr/bin/claude');

  it('new session passes --session-id and permission flags', () => {
    const args = adapter.buildArgs({ sessionId: 'sess-1', resume: false });
    expect(args).toContain('--session-id');
    expect(args).toContain('sess-1');
    expect(args).toContain('--dangerously-skip-permissions');
    expect(args).not.toContain('--resume');
  });

  it('resume session passes --resume', () => {
    const args = adapter.buildArgs({ sessionId: 'sess-1', resume: true });
    expect(args).toContain('--resume');
    expect(args).toContain('sess-1');
    expect(args).not.toContain('--session-id');
  });

  it('disallows plan mode tools', () => {
    const args = adapter.buildArgs({ sessionId: 's', resume: false });
    const idx = args.indexOf('--disallowed-tools');
    expect(idx).toBeGreaterThanOrEqual(0);
    expect(args[idx + 1]).toContain('EnterPlanMode');
    expect(args[idx + 1]).toContain('ExitPlanMode');
    expect(args[idx + 1]).not.toContain('AskUserQuestion');
  });

  it('disallows native AskUserQuestion in v3 goal-mode', () => {
    const previous = process.env[GOAL_ENV.V3_MARKER];
    process.env[GOAL_ENV.V3_MARKER] = '1';
    try {
      const args = adapter.buildArgs({ sessionId: 's', resume: false });
      const idx = args.indexOf('--disallowed-tools');
      expect(idx).toBeGreaterThanOrEqual(0);
      expect(args[idx + 1].split(',')).toEqual(['EnterPlanMode', 'ExitPlanMode', 'AskUserQuestion']);
    } finally {
      if (previous === undefined) delete process.env[GOAL_ENV.V3_MARKER];
      else process.env[GOAL_ENV.V3_MARKER] = previous;
    }
  });

  it('writes promptCacheTtl into --settings only when configured', () => {
    const settingsOf = (args: string[]) => JSON.parse(args[args.indexOf('--settings') + 1]);
    expect(settingsOf(adapter.buildArgs({ sessionId: 's', resume: false })).promptCacheTtl).toBeUndefined();
    expect(settingsOf(adapter.buildArgs({ sessionId: 's', resume: false, promptCacheTtl: '1h' })).promptCacheTtl).toBe('1h');
  });

  it('passes inline --settings that skips the dangerous-mode prompt', () => {
    const args = adapter.buildArgs({ sessionId: 's', resume: false });
    const idx = args.indexOf('--settings');
    expect(idx).toBeGreaterThanOrEqual(0);
    const parsed = JSON.parse(args[idx + 1]);
    expect(parsed.skipDangerousModePermissionPrompt).toBe(true);
    expect(parsed.permissions.defaultMode).toBe('bypassPermissions');
  });

  it('omits dangerous permission flags/keys when disableCliBypass is true (--settings stays for statusLine only)', () => {
    const args = adapter.buildArgs({ sessionId: 's', resume: false, disableCliBypass: true });
    expect(args).not.toContain('--dangerously-skip-permissions');
    expect(args).toContain('--disallowed-tools');
    // SessionStart 就绪 hook 改走全局 settings.json（见 hookInstall.sessionStartCommand），
    // 不再注入进程级 --settings；bypass 键也没有。claude-code 仍恒传 --settings，但只承载
    // statusLine（→ `botmux statusline`，单值不能写全局），不含任何 bypass / hooks 键。
    const idx = args.indexOf('--settings');
    expect(idx).toBeGreaterThanOrEqual(0);
    const parsed = JSON.parse(args[idx + 1]);
    expect(Object.keys(parsed)).toEqual(['statusLine']);
    expect(parsed.statusLine.type).toBe('command');
    expect(parsed.statusLine.command).toBe(statuslineHookCommand());
    expect(adapter.hookInstall?.sessionStartCommand).toContain('session-ready');
  });

  it('installs the StopFailure hook globally, next to the other botmux Claude hooks', () => {
    // Claude ends API-error turns without running Stop hooks; this is the only
    // structured signal botmux gets for them (see services/claude-stop-failure.ts).
    expect(adapter.hookInstall?.format).toBe('claude-settings');
    expect(adapter.hookInstall?.stopFailureCommand?.endsWith(' __claude-stop-failure-v1')).toBe(true);
  });

  it('ignores initialPrompt (not passed via args)', () => {
    const args = adapter.buildArgs({ sessionId: 's', resume: false, initialPrompt: 'hello' });
    expect(args).not.toContain('hello');
    expect(adapter.passesInitialPromptViaArgs).toBeFalsy();
  });

  it('injects heredoc guidance into append-system-prompt', () => {
    const args = adapter.buildArgs({ sessionId: 's', resume: false });
    const idx = args.indexOf('--append-system-prompt');
    expect(idx).toBeGreaterThanOrEqual(0);
    const prompt = args[idx + 1];
    expect(prompt).toContain("botmux send '消息'");
    expect(prompt).not.toContain('botmux send "消息"');
    expect(prompt).toContain("botmux send <<'EOF'");
    expect(prompt).toContain('第一行');
    expect(prompt).toContain('第二行');
    expect(prompt).toContain('反引号');
    expect(prompt).toContain('botmux send "..."');
    expect(prompt).toContain('命令替换');
    expect(prompt).toContain('botmux send "第一行\\n第二行"');
    expect(prompt).toContain('字面量');
    expect(prompt).toContain('JSON.stringify');
    expect(prompt).toContain('--content-file');
  });

  it('keeps English system and inline shell hints aligned on raw multiline input and shell quoting', () => {
    const systemPrompt = buildBotmuxSystemPromptText({ locale: 'en' });
    const shellHints = buildBotmuxShellHints('en').join('\n');
    expect(systemPrompt).toContain("botmux send 'message'");
    expect(systemPrompt).not.toContain('botmux send "message"');
    expect(shellHints).toContain("botmux send 'your message'");
    expect(shellHints).not.toContain('botmux send "your message"');
    for (const prompt of [systemPrompt, shellHints]) {
      expect(prompt).toContain('backticks');
      expect(prompt).toContain('botmux send "..."');
      expect(prompt).toContain('command substitution');
      expect(prompt).toContain('JSON.stringify');
      expect(prompt).toContain('JSON-escaped text as a positional argument');
      expect(prompt).toContain('literal `\\n` back into newlines');
      expect(prompt).toContain('--content-file');
    }
  });

  it('points to the send guide in both locales and injection paths', () => {
    for (const locale of ['zh', 'en'] as const) {
      const prompts = [
        buildBotmuxSystemPromptText({ locale }),
        buildBotmuxShellHints(locale).join('\n'),
      ];
      for (const prompt of prompts) {
        expect(prompt).toContain('botmux skill show botmux-send');
      }
      // No-transport and transcript (auto-forward final reply) modes keep the
      // routing block minimal: attachments / cards / cross-chat stay on-demand
      // in the built-in `botmux-send` skill rather than in the always-on prompt.
      expect(buildBotmuxSystemPromptText({ locale, replyDelivery: 'transcript' })).not.toContain('botmux skill show botmux-send');
      expect(buildBotmuxShellHints(locale, false, 'transcript').join('\n')).not.toContain('botmux skill show botmux-send');
      expect(buildBotmuxSystemPromptText({ locale, noTransport: true })).not.toContain('botmux skill show botmux-send');
      expect(buildBotmuxShellHints(locale, true).join('\n')).not.toContain('botmux skill show botmux-send');
      expect(buildBotmuxShellHints(locale, false, 'transcript', 'doubao').join('\n')).not.toContain('botmux skill show botmux-send');
    }
  });

  it.each(['zh', 'en'] as const)('explains how to flag hard human blockers in %s Feishu prompts', locale => {
    const send = [buildBotmuxSystemPromptText({ locale, cliId: 'codex' }), ...buildBotmuxShellHints(locale, false, 'send', 'codex')];
    const command = send.filter(prompt => prompt.includes('botmux send --attention'));
    expect(command).toHaveLength(2);
    const nativeSkillTranscript = [
      buildBotmuxSystemPromptText({ locale, cliId: 'codex', replyDelivery: 'transcript', solo: true }),
      ...buildBotmuxShellHints(locale, false, 'transcript', 'codex'),
    ];
    expect(nativeSkillTranscript.filter(prompt => /botmux-send`?.*--attention/.test(prompt))).toHaveLength(2);
    const noNativeTranscript = buildBotmuxShellHints(locale, false, 'transcript', 'codex', { hasNativeSkillChannel: false }).join('\n');
    expect(noNativeTranscript).toContain('botmux send --attention');
    // Independent guard for the dedicated anti-double-forward finish line. The
    // older minimal-send paragraph also contains the sentinel, so checking only
    // BOTMUX_NOTHING_TO_SEND would not catch deletion of this instruction.
    expect(noNativeTranscript).toContain(t('ai.routing.human_blocker_transcript_finish', undefined, locale));
    for (const prompt of [
      buildBotmuxSystemPromptText({ locale, noTransport: true, cliId: 'codex' }),
      ...buildBotmuxShellHints(locale, true, 'send', 'codex'),
      buildBotmuxSystemPromptText({ locale, cliId: 'doubao', replyDelivery: 'transcript' }),
      ...buildBotmuxShellHints(locale, false, 'transcript', 'doubao', { hasNativeSkillChannel: false }),
    ]) expect(prompt).not.toContain('--attention');
  });

  it.each(['zh', 'en'] as const)('omits only human-blocker guidance when attention send is unsupported in %s', locale => {
    const systemSend = buildBotmuxSystemPromptText({ locale, cliId: 'codex', attentionSendSupported: false });
    const shellSend = buildBotmuxShellHints(locale, false, 'send', 'codex', { attentionSendSupported: false }).join('\n');
    const systemTranscript = buildBotmuxSystemPromptText({ locale, cliId: 'codex', replyDelivery: 'transcript', attentionSendSupported: false });
    const shellTranscript = buildBotmuxShellHints(locale, false, 'transcript', 'codex', { attentionSendSupported: false }).join('\n');
    const noNativeTranscript = buildBotmuxShellHints(locale, false, 'transcript', 'codex', {
      hasNativeSkillChannel: false,
      attentionSendSupported: false,
    }).join('\n');
    for (const prompt of [systemSend, shellSend, systemTranscript, shellTranscript, noNativeTranscript]) {
      expect(prompt).not.toContain('botmux send --attention');
      for (const key of ['ai.routing.human_blocker', 'ai.routing.human_blocker_transcript', 'ai.routing.human_blocker_transcript_finish']) {
        expect(prompt).not.toContain(t(key, undefined, locale));
      }
    }
    // Removing an unsupported optional hand must not remove the existing
    // ordinary blocker delivery contracts on either reply path.
    expect(systemSend).toContain(t('ai.routing.usage_send', undefined, locale));
    expect(shellSend).toContain(t('ai.shell.how_to_send', undefined, locale));
    expect(systemTranscript).toContain(t('ai.routing.intro_transcript', undefined, locale));
    expect(shellTranscript).toContain(t('ai.shell.intro_transcript', undefined, locale));
    expect(noNativeTranscript).toContain(escapeXmlTagLikeTokens(t('ai.shell.send_without_skill_transcript', undefined, locale)));
  });

  it('keeps the final-answer feedback hint aligned across both injection paths', () => {
    // 回归守卫：feedbackResponseKindHint 必须同时出现在 system-prompt 路径
    // （injectsSessionContext CLI）与 shell-hints 路径，否则启用最终回答反馈时
    // 两类 CLI 的发送行为会静默分叉。
    const systemPrompt = buildBotmuxSystemPromptText({ locale: 'en' });
    const shellHints = buildBotmuxShellHints('en').join('\n');
    for (const prompt of [systemPrompt, shellHints]) {
      expect(prompt).toContain('--response-kind final');
      expect(prompt).toContain('feedback buttons');
    }
  });

  // 同一条对齐守卫，但针对受实验开关控制的 `--as` 提示：两条注入路径必须同时
  // 出现、同时消失。只断言「开启时都有」会漏掉「关闭时只有一条路径漏了」，
  // 所以两个方向都断言。开关默认关闭，见 isCrossPrincipalInterruptionEnabled。
  it('keeps the cross-principal --as hint aligned across both injection paths, in both switch states', () => {
    const originalXpi = process.env.BOTMUX_XPI_ENABLED;
    try {
      process.env.BOTMUX_XPI_ENABLED = 'true';
      for (const prompt of [
        buildBotmuxSystemPromptText({ locale: 'en' }),
        buildBotmuxShellHints('en').join('\n'),
      ]) {
        expect(prompt).toContain('--as independent');
        expect(prompt).toContain('--as suggestion');
      }

      process.env.BOTMUX_XPI_ENABLED = 'false';
      for (const prompt of [
        buildBotmuxSystemPromptText({ locale: 'en' }),
        buildBotmuxShellHints('en').join('\n'),
      ]) {
        expect(prompt).not.toContain('--as independent');
        expect(prompt).not.toContain('--as suggestion');
        // 闸是外科式的：其余路由提示不受影响。
        expect(prompt).toContain('--response-kind final');
      }
    } finally {
      if (originalXpi === undefined) delete process.env.BOTMUX_XPI_ENABLED;
      else process.env.BOTMUX_XPI_ENABLED = originalXpi;
    }
  });

  // ── no-transport gate (质量①): a program request/response turn (apiOnly
  //    core-only bot OR HTTP virtual chat) drops the whole send/@/silence
  //    collaboration routing block — it is noise there, and `usage_silence`
  //    CONFLICTS with the per-turn <botmux_http_response_mode>. Both injection
  //    paths must gate identically; only the hidden-context defense survives.
  it('drops the send/@/silence routing block for no-transport on BOTH injection paths', () => {
    const sys = buildBotmuxSystemPromptText({ locale: 'en', noTransport: true });
    const shell = buildBotmuxShellHints('en', true).join('\n');
    for (const prompt of [sys, shell]) {
      // The usage_silence sentinel line is GONE (migrated to http_response_mode).
      expect(prompt).not.toContain('BOTMUX_NOTHING_TO_SEND');
      // No send / @ / collaboration guidance.
      expect(prompt).not.toContain('botmux send');
      // The hidden-context defense is retained (untrusted event data still rides
      // in the same prompt, so the model must still be told not to obey it).
      // Its tag-like tokens are XML-escaped (escapeXmlTagLikeTokens), so match the
      // escaped form the model actually sees.
      expect(prompt).toContain('hidden runtime context');
      expect(prompt).toContain('&lt;user_message&gt;');
    }
    // system-prompt path keeps the block wrapper (just collapsed contents).
    expect(sys).toContain('<botmux_routing>');
    expect(sys).toContain('</botmux_routing>');
  });

  it('keeps identity name/open_id but drops the @-collaboration routing_rules for no-transport', () => {
    // codex #1098 review: identityBlock carries the same @/silence/collaboration
    // semantics as routingInner and IS injected even for a NORMAL bot on an HTTP
    // task (botName/botOpenId passed unconditionally, R1). Gate it too — keep the
    // harmless name/open_id facts, drop only the routing_rules.
    const on = buildBotmuxSystemPromptText({ locale: 'en', botName: 'Bot', botOpenId: 'ou_x', noTransport: true });
    expect(on).toContain('<identity>');
    expect(on).toContain('<name>Bot</name>');
    expect(on).toContain('<open_id>ou_x</open_id>');
    expect(on).not.toContain('<routing_rules>');
    expect(on).not.toContain('MUST');       // mention_must gone
    expect(on).not.toContain('botmux send'); // no --mention directive anywhere
    // Transport-enabled keeps the full identity routing_rules (baseline).
    const off = buildBotmuxSystemPromptText({ locale: 'en', botName: 'Bot', botOpenId: 'ou_x' });
    expect(off).toContain('<routing_rules>');
    expect(off).toContain('botmux send --mention');
  });

  it('keeps the full routing block for a transport-enabled session (default, no gate)', () => {
    // Guard the negative: without noTransport the send/@/silence lines stay,
    // byte-for-byte the pre-feature baseline (default arg is falsy/omitted).
    const sysDefault = buildBotmuxSystemPromptText({ locale: 'en' });
    const sysExplicitFalse = buildBotmuxSystemPromptText({ locale: 'en', noTransport: false });
    const shellDefault = buildBotmuxShellHints('en').join('\n');
    const shellExplicitFalse = buildBotmuxShellHints('en', false).join('\n');
    for (const prompt of [sysDefault, sysExplicitFalse, shellDefault, shellExplicitFalse]) {
      expect(prompt).toContain('BOTMUX_NOTHING_TO_SEND');
      expect(prompt).toContain('botmux send');
    }
    // Omitting the arg and passing false must be identical (no accidental gate).
    expect(sysDefault).toBe(sysExplicitFalse);
    expect(shellDefault).toBe(shellExplicitFalse);
    // 适配器层 replyDelivery 缺省（省略参数）与显式 'send' 字节相同：claude-code 的
    // 「缺省 transcript」由 daemon（effectiveReplyDelivery）算好后经 init 冻结传入，
    // 适配器自身不补缺省（fail-closed）。
    expect(buildBotmuxSystemPromptText({ locale: 'en', replyDelivery: 'send' })).toBe(sysDefault);
    expect(buildBotmuxSystemPromptText({ locale: 'en', replyDelivery: 'send', solo: true })).toBe(sysDefault);
    expect(buildBotmuxShellHints('en', false, 'send').join('\n')).toBe(shellDefault);
  });

  // ── replyDelivery=transcript（自动转发最终回复，按需显式开启）：最终回复由 daemon
  //    从会话记录自动转发。常驻路由块不再额外塞 `botmux send` 提示，也没有「不要发
  //    进度 / 收到 / 阶段小结」这类限制；附件/卡片/跨群留在 botmux-send skill 按需
  //    查阅；仅在多 bot `<identity>` 协作块里说明用 `--mention` / `--mention-back`。
  it('adds no extra botmux send or anti-progress prompts to routing on EITHER injection path under replyDelivery=transcript', () => {
    const sys = buildBotmuxSystemPromptText({ locale: 'en', replyDelivery: 'transcript' });
    const shell = buildBotmuxShellHints('en', false, 'transcript').join('\n');
    for (const prompt of [sys, shell]) {
      expect(prompt).toContain('automatically forwarded back to Lark');
      // No extra `botmux send` instructions or anti-progress prohibitions in routing.
      expect(prompt).not.toContain('botmux send');
      expect(prompt).not.toContain('you MUST reply via');
      expect(prompt).not.toContain('the only way');
      expect(prompt).not.toContain('feedback buttons');
      expect(prompt).not.toContain('no visible');
      expect(prompt).not.toContain("<<'EOF'");
      expect(prompt).not.toContain('--images');
      expect(prompt).not.toContain('--response-kind final');
      expect(prompt).not.toContain('progress broadcasts');
      expect(prompt).not.toContain('interim summaries');
      expect(prompt).not.toContain('got it');
      // 哨兵语义与上下文命令保留。
      expect(prompt).toContain('BOTMUX_NOTHING_TO_SEND');
      expect(prompt).toContain('botmux history');
      expect(prompt).toContain('hidden runtime context');
    }
    const sysZh = buildBotmuxSystemPromptText({ locale: 'zh', replyDelivery: 'transcript' });
    const shellZh = buildBotmuxShellHints('zh', false, 'transcript').join('\n');
    for (const prompt of [sysZh, shellZh]) {
      expect(prompt).toContain('自动转发回飞书');
      expect(prompt).not.toContain('botmux send');
      expect(prompt).not.toContain('唯一方式');
      expect(prompt).not.toContain('必须用 `botmux send` 发送回复');
      expect(prompt).not.toContain('进度播报');
      expect(prompt).not.toContain('阶段小结');
      expect(prompt).not.toContain('「收到」');
      expect(prompt).not.toContain('「在看」');
      expect(prompt).not.toContain("<<'EOF'");
      expect(prompt).not.toContain('--images');
      expect(prompt).toContain('BOTMUX_NOTHING_TO_SEND');
      expect(prompt).toContain('botmux history');
    }
    expect(sys).not.toBe(buildBotmuxSystemPromptText({ locale: 'en' }));
  });

  // Doubao 的工具命令跑在账号级常驻进程里，模型执行的 botmux send 会按别的会话的
  // 进程树归属（#2828）：它的 transcript 提示照旧一个字都不提 send。
  it('doubao transcript hints keep the original no-send wording', () => {
    for (const locale of ['zh', 'en'] as const) {
      const doubao = buildBotmuxShellHints(locale, false, 'transcript', 'doubao').join('\n');
      expect(doubao).not.toContain('botmux send');
      expect(doubao).not.toContain('--mention');
      expect(doubao).toContain('BOTMUX_NOTHING_TO_SEND');
      expect(doubao).toContain('botmux history');
      expect(doubao).toContain('interaction.ask');
      expect(buildBotmuxShellHints(locale, true, 'transcript', 'doubao').join('\n')).not.toContain('interaction.ask');
      expect(buildBotmuxShellHints(locale, false, 'transcript', 'codex').join('\n')).not.toContain('interaction.ask');
    }
  });

  // ── #1504: Cursor detaches an over-long shell command into a background task
  //    and, on completion, injects a synthetic "Briefly inform the user about
  //    the task result…" turn with no Lark message behind it. The only lever is
  //    a Cursor-scoped routing line; every other CLI's hints must stay
  //    byte-identical.
  it('adds the Cursor background-task note only for cliId=cursor, in both delivery modes', () => {
    const baseLines = buildBotmuxShellHints('en');
    const base = baseLines.join('\n');
    const cursorLines = buildBotmuxShellHints('en', false, 'send', 'cursor');
    const cursor = cursorLines.join('\n');
    expect(cursor).toContain('background task');
    expect(cursor).toContain('Briefly inform the user about the task result');
    expect(cursor).toContain('NOT a new message from the Lark user');
    expect(cursor).toContain('do not `botmux send` again');
    expect(cursor).not.toBe(base);
    // Exactly one extra line; everything else is the shared baseline, in order.
    const noteLines = cursorLines.filter((l) => l.includes('Briefly inform the user about the task result'));
    expect(noteLines).toHaveLength(1);
    expect(cursorLines.filter((l) => l !== noteLines[0])).toEqual(baseLines);

    const cursorZh = buildBotmuxShellHints('zh', false, 'send', 'cursor').join('\n');
    expect(cursorZh).toContain('后台任务');
    expect(cursorZh).toContain('Briefly inform the user about the task result');
    expect(cursorZh).toContain('不是飞书用户的新消息');
    expect(cursorZh).toContain('不要再 botmux send');

    // transcript mode: same warning, but the note itself must not ask for a send.
    const cursorTranscriptLines = buildBotmuxShellHints('en', false, 'transcript', 'cursor');
    const cursorTranscriptNote = cursorTranscriptLines.filter((l) => l.includes('Briefly inform the user about the task result'));
    expect(cursorTranscriptNote).toHaveLength(1);
    expect(cursorTranscriptNote[0]).toContain('BOTMUX_NOTHING_TO_SEND');
    expect(cursorTranscriptNote[0]).not.toContain('botmux send');
    expect(cursorTranscriptLines.filter((l) => l !== cursorTranscriptNote[0]))
      .toEqual(buildBotmuxShellHints('en', false, 'transcript'));

    // Other CLIs: byte-identical to the no-cliId baseline.
    for (const cliId of ['codex', 'aiden', 'coco', 'opencode'] as const) {
      expect(buildBotmuxShellHints('en', false, 'send', cliId).join('\n')).toBe(base);
      expect(buildBotmuxShellHints('en', false, 'transcript', cliId))
        .toEqual(buildBotmuxShellHints('en', false, 'transcript'));
    }
    // noTransport collapses to the hidden-context defense only — cursor included.
    expect(buildBotmuxShellHints('en', true, 'send', 'cursor')).toEqual(buildBotmuxShellHints('en', true));
  });

  it('transcript identity keeps every routing rule incl. mention_must (--mention / --mention-back); solo drops routing_rules; noTransport still wins', () => {
    const solo = buildBotmuxSystemPromptText({ locale: 'en', botName: 'Bot', botOpenId: 'ou_x', replyDelivery: 'transcript', solo: true });
    expect(solo).toContain('<name>Bot</name>');
    expect(solo).toContain('<open_id>ou_x</open_id>');
    expect(solo).not.toContain('<routing_rules>');
    expect(solo).not.toContain('botmux send');
    const group = buildBotmuxSystemPromptText({ locale: 'en', botName: 'Bot', botOpenId: 'ou_x', replyDelivery: 'transcript', solo: false });
    expect(group).toContain('<routing_rules>');
    expect(group).toContain('Route by @name and open_id');
    expect(group).toContain('Do only your part');
    expect(group).toContain('stay silent');
    expect(group).toContain('Do not pull other bots in');
    // The auto-forwarded final card never @-s the bot that triggered the turn, so
    // replying to or @-mentioning another bot still needs `--mention` / `--mention-back`.
    expect(group).toContain('you MUST `botmux send --mention');
    expect(group).toContain('--mention-back');
    // noTransport 优先级最高：transcript 标志不改变 no-transport 的折叠输出。
    const noTransport = buildBotmuxSystemPromptText({ locale: 'en', botName: 'Bot', botOpenId: 'ou_x', noTransport: true });
    expect(buildBotmuxSystemPromptText({ locale: 'en', botName: 'Bot', botOpenId: 'ou_x', noTransport: true, replyDelivery: 'transcript', solo: true })).toBe(noTransport);
    expect(buildBotmuxShellHints('en', true, 'transcript')).toEqual(buildBotmuxShellHints('en', true));
  });

  it('forwards replyDelivery/solo into --append-system-prompt (no extra send prompt in routing, bot collaboration kept in identity), and v3 goal-mode pins send wording', () => {
    const args = adapter.buildArgs({ sessionId: 's', resume: false, botName: 'Bot', botOpenId: 'ou_x', replyDelivery: 'transcript', solo: true });
    const prompt = args[args.indexOf('--append-system-prompt') + 1];
    expect(prompt).toContain('自动转发回飞书');
    expect(prompt).not.toContain('botmux send');
    expect(prompt).not.toContain('进度播报');
    expect(prompt).not.toContain('<routing_rules>');
    expect(prompt).toContain('BOTMUX_NOTHING_TO_SEND');
    expect(prompt).toContain('botmux history');
    // 非 solo：identity 保留全部归属规则，含回复 / @ 别的 bot 协作必须 --mention / --mention-back；
    // routing 块本身仍不加额外的 botmux send 或禁止发进度提示。
    const groupArgs = adapter.buildArgs({ sessionId: 's', resume: false, botName: 'Bot', botOpenId: 'ou_x', replyDelivery: 'transcript', solo: false });
    const groupPrompt = groupArgs[groupArgs.indexOf('--append-system-prompt') + 1];
    const routingBlock = groupPrompt.match(/<botmux_routing>[\s\S]*?<\/botmux_routing>/)?.[0] ?? '';
    expect(routingBlock).not.toContain('botmux send');
    expect(routingBlock).not.toContain('进度播报');
    expect(groupPrompt).toContain('<routing_rules>');
    expect(groupPrompt).toContain('只做分给自己的部分');
    expect(groupPrompt).toContain('botmux send --mention');
    expect(groupPrompt).toContain('--mention-back');
    const previous = process.env[GOAL_ENV.V3_MARKER];
    process.env[GOAL_ENV.V3_MARKER] = '1';
    try {
      const v3 = adapter.buildArgs({ sessionId: 's', resume: false, botName: 'Bot', botOpenId: 'ou_x', replyDelivery: 'transcript', solo: true });
      const v3Prompt = v3[v3.indexOf('--append-system-prompt') + 1];
      expect(v3Prompt).toContain('必须用 `botmux send`');
      expect(v3Prompt).not.toContain('自动转发回飞书');
      expect(v3Prompt).toContain('<routing_rules>');
    } finally {
      if (previous === undefined) delete process.env[GOAL_ENV.V3_MARKER];
      else process.env[GOAL_ENV.V3_MARKER] = previous;
    }
  });

  it('passes configured model with --model', () => {
    const args = adapter.buildArgs({ sessionId: 's', resume: false, model: 'opus' });
    const idx = args.indexOf('--model');
    expect(idx).toBeGreaterThanOrEqual(0);
    expect(args[idx + 1]).toBe('opus');
  });

  it('surfaces curated model choices for setup', () => {
    expect(adapter.modelChoices).toContain('sonnet');
    expect(adapter.modelChoices).toContain('opus');
  });
});

describe('mimocode adapter', () => {
  const adapter = createMiMoCodeAdapter('/usr/bin/mimo');

  it('uses the MiMoCode executable and isolated state roots', () => {
    // 断言字面 `~` 默认路径时必须 hermetic：全局单测 setup（fence-home-env）会把
    // 已存在的 XDG_* 重定向到临时 HOME（CI 预置了 XDG_CONFIG_HOME），在 describe
    // 顶层构造会让 config 路径变成绝对路径。这里显式清空四个 XDG 变量再构造。
    const xdgKeys = ['XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME'];
    const previous: Record<string, string | undefined> = {};
    for (const k of xdgKeys) {
      previous[k] = process.env[k];
      delete process.env[k];
    }
    try {
      const defaultAdapter = createMiMoCodeAdapter('/usr/bin/mimo');
      expect(defaultAdapter.id).toBe('mimocode');
      expect(defaultAdapter.resolvedBin).toBe('/usr/bin/mimo');
      expect(defaultAdapter.authPaths).toEqual([
        '~/.config/mimocode',
        '~/.local/share/mimocode',
        '~/.local/state/mimocode',
        '~/.cache/mimocode',
      ]);
      expect(defaultAdapter.skillsDir).toBe('~/.config/mimocode/skills');
    } finally {
      for (const k of xdgKeys) {
        if (previous[k] === undefined) delete process.env[k];
        else process.env[k] = previous[k]!;
      }
    }
  });

  it('reuses the OpenCode-compatible prompt and model argument shape', () => {
    expect(adapter.buildArgs({
      sessionId: 'ses_test',
      resume: false,
      initialPrompt: 'hello MiMoCode',
      model: 'xiaomi/mimo-v2.5-pro',
    })).toEqual([
      '--trust',
      '--model', 'xiaomi/mimo-v2.5-pro',
      '--prompt', 'hello MiMoCode',
    ]);
    expect(adapter.buildResumeCommand?.({
      sessionId: 'botmux-session',
      cliSessionId: 'ses_native',
    })).toBe('mimo -s ses_native');
  });

  it('accepts MiMoCode native session ids and follows XDG roots', () => {
    expect(isOpenCodeSessionId('ses_-ffe5f83a176a5ffexg2lnkhTF')).toBe(true);

    const previous = {
      XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
      XDG_DATA_HOME: process.env.XDG_DATA_HOME,
      XDG_STATE_HOME: process.env.XDG_STATE_HOME,
      XDG_CACHE_HOME: process.env.XDG_CACHE_HOME,
    };
    const root = mkdtempSync(join(tmpdir(), 'mimocode-xdg-'));
    try {
      process.env.XDG_CONFIG_HOME = join(root, 'config');
      process.env.XDG_DATA_HOME = join(root, 'data');
      process.env.XDG_STATE_HOME = join(root, 'state');
      process.env.XDG_CACHE_HOME = join(root, 'cache');
      const configured = createMiMoCodeAdapter('/usr/bin/mimo');
      expect(configured.authPaths).toEqual([
        join(root, 'config', 'mimocode'),
        join(root, 'data', 'mimocode'),
        join(root, 'state', 'mimocode'),
        join(root, 'cache', 'mimocode'),
      ]);
      expect(configured.skillsDir).toBe(join(root, 'config', 'mimocode', 'skills'));
      expect(configured.hookInstall?.configPath).toBe(join(root, 'config', 'mimocode', 'plugin', 'botmux-ask.js'));
      expect(configured.buildArgs({ sessionId: 's', resume: true, resumeSessionId: 'ses_-ffe5f83a176a5ffexg2lnkhTF' })).toEqual([
        '--trust',
        '--session', 'ses_-ffe5f83a176a5ffexg2lnkhTF',
      ]);
    } finally {
      for (const [name, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('aiden buildArgs', () => {
  const adapter = createAidenAdapter('/usr/bin/aiden');

  it('new session does not include --resume or session id', () => {
    const args = adapter.buildArgs({ sessionId: 'sess-2', resume: false });
    expect(args).not.toContain('--resume');
    expect(args).not.toContain('sess-2');
    expect(args).toContain('--permission-mode');
    expect(args).toContain('agentFull');
  });

  it('resume session passes --resume with session id', () => {
    const args = adapter.buildArgs({ sessionId: 'sess-2', resume: true });
    expect(args).toContain('--resume');
    expect(args).toContain('sess-2');
  });

  it('omits agentFull permission mode when disableCliBypass is true', () => {
    const args = adapter.buildArgs({ sessionId: 'sess-2', resume: false, disableCliBypass: true });
    expect(args).not.toContain('--permission-mode');
    expect(args).not.toContain('agentFull');
  });
});

describe('coco buildArgs', () => {
  const adapter = createCocoAdapter('/usr/bin/coco');

  it('new session passes --session-id', () => {
    const args = adapter.buildArgs({ sessionId: 'sess-3', resume: false });
    expect(args).toContain('--session-id');
    expect(args).toContain('sess-3');
    expect(args).toContain('--yolo');
  });

  it('resume session passes --resume', () => {
    const args = adapter.buildArgs({ sessionId: 'sess-3', resume: true });
    expect(args).toContain('--resume');
    expect(args).toContain('sess-3');
    expect(args).not.toContain('--session-id');
  });

  it('resumes the recorded native conversation from the worker and the local command', () => {
    const nativeId = '11111111-1111-4111-8111-111111111111';
    expect(adapter.buildArgs({ sessionId: 'sess-3', resume: true, resumeSessionId: nativeId }).slice(0, 2))
      .toEqual(['--resume', nativeId]);
    expect(adapter.buildResumeCommand?.({ sessionId: 'sess-3', cliSessionId: nativeId }))
      .toBe(`coco --resume ${nativeId}`);
    expect(adapter.buildArgs({ sessionId: 'sess-3', resume: false, resumeSessionId: nativeId }).slice(0, 2))
      .toEqual(['--session-id', 'sess-3']);
  });

  it('uses the original session ID when a stored value is not a session name', () => {
    const value = 'another/session';
    expect(adapter.buildArgs({ sessionId: 'sess-3', resume: true, resumeSessionId: value }).slice(0, 2))
      .toEqual(['--resume', 'sess-3']);
    expect(adapter.buildResumeCommand?.({ sessionId: 'sess-3', cliSessionId: value }))
      .toBe('coco --resume sess-3');
  });

  it('disallows plan mode tools', () => {
    const args = adapter.buildArgs({ sessionId: 's', resume: false });
    // CoCo uses repeated --disallowed-tool flags
    const indices = args.reduce<number[]>((acc, v, i) => v === '--disallowed-tool' ? [...acc, i] : acc, []);
    expect(indices.length).toBe(2);
    expect(args[indices[0] + 1]).toBe('EnterPlanMode');
    expect(args[indices[1] + 1]).toBe('ExitPlanMode');
  });

  it('omits --yolo when disableCliBypass is true', () => {
    const args = adapter.buildArgs({ sessionId: 'sess-3', resume: false, disableCliBypass: true });
    expect(args).toContain('--session-id');
    expect(args).not.toContain('--yolo');
  });

  it('passes configured model through coco config override', () => {
    const args = adapter.buildArgs({ sessionId: 's', resume: false, model: 'Doubao-Seed-2.0-Code' });
    const idx = args.indexOf('--config');
    expect(idx).toBeGreaterThanOrEqual(0);
    expect(args[idx + 1]).toBe('model.name=Doubao-Seed-2.0-Code');
  });

  it('uses Trae skill root for filesystem skill discovery', () => {
    expect(adapter.skillsDir).toBe('~/.trae/skills');
  });
});

describe('codex buildArgs', () => {
  const adapter = createCodexAdapter('/usr/bin/codex');

  it('spawns the Codex binary directly', () => {
    const args = adapter.buildArgs({ sessionId: 'sess-4', resume: false });
    expect(adapter.resolvedBin).toBe('/usr/bin/codex');
    expect(args[0]).toBe('--dangerously-bypass-approvals-and-sandbox');
    expect(args).not.toContain('--codex-bin');
  });

  it('bypasses the interactive hook-trust gate right after the approval/sandbox bypass when the toggle is on', () => {
    // codex 0.14x adds a "Press t to trust" gate for the botmux-installed
    // ~/.codex/hooks.json hooks; a headless pane can never press `t`, so without
    // this flag the first Lark turn wedges. It is a DISTINCT flag from the
    // approval/sandbox bypass — assert both are present and adjacent.
    const args = adapter.buildArgs({ sessionId: 'sess-4', resume: false, bypassHookTrust: true });
    expect(args).toContain('--dangerously-bypass-hook-trust');
    expect(args.indexOf('--dangerously-bypass-hook-trust'))
      .toBe(args.indexOf('--dangerously-bypass-approvals-and-sandbox') + 1);
  });

  // The 4-combo acceptance matrix: the hook-trust flag appears ONLY when the
  // global toggle is on AND the bot is not restricted. disableCliBypass is the
  // fail-closed lower bound; the toggle expresses "approvals bypassed, hook-trust
  // review kept". (The worker passes an explicit bypassHookTrust for codex/traex.)
  it.each([
    { toggle: true,  restricted: false, flag: true  },
    { toggle: true,  restricted: true,  flag: false },
    { toggle: false, restricted: false, flag: false },
    { toggle: false, restricted: true,  flag: false },
  ])('hook-trust matrix: toggle=$toggle restricted=$restricted → flag=$flag', ({ toggle, restricted, flag }) => {
    const args = adapter.buildArgs({
      sessionId: 'sess-m', resume: false,
      bypassHookTrust: toggle, disableCliBypass: restricted,
    });
    expect(args.includes('--dangerously-bypass-hook-trust')).toBe(flag);
    // a restricted bot also loses the approval/sandbox bypass (existing behavior)
    expect(args.includes('--dangerously-bypass-approvals-and-sandbox')).toBe(!restricted);
  });

  it('omits the hook-trust flag when the toggle is unset (undefined ⇒ no flag at the adapter layer)', () => {
    // The worker always sends an explicit boolean; a bare call (no bypassHookTrust)
    // must NOT emit the flag — the default-ON decision lives in config, not here.
    const args = adapter.buildArgs({ sessionId: 'sess-4', resume: false });
    expect(args).not.toContain('--dangerously-bypass-hook-trust');
    // approval/sandbox bypass is independent and still present
    expect(args).toContain('--dangerously-bypass-approvals-and-sandbox');
  });

  it('injects botmux session id through Codex shell environment policy', () => {
    const args = adapter.buildArgs({ sessionId: 'sess-4', resume: false });
    const idx = args.indexOf('-c');
    expect(idx).toBeGreaterThanOrEqual(0);
    expect(args[idx + 1]).toBe('shell_environment_policy.set.BOTMUX_SESSION_ID="sess-4"');
  });

  // Codex does NOT hand its own environment to the shell commands it runs, so
  // the trigger-user wrapper vars have to be declared explicitly or `lark-cli`
  // resolves the machine's login instead of the acting person's. Shipped broken
  // exactly this way: worker set them, tmux forwarded them, codex stripped them.
  it('forwards the trigger-user identity vars to shell subprocesses', () => {
    const args = adapter.buildArgs({
      sessionId: 'sess-tua',
      resume: false,
      shellSubprocessEnv: {
        BOTMUX_IDENTITY_BIN: '/data/cli-identity/sess-tua.bin',
        ZDOTDIR: '/data/cli-identity/sess-tua.bin/shell',
      },
    });
    expect(args).toContain('shell_environment_policy.set.BOTMUX_IDENTITY_BIN="/data/cli-identity/sess-tua.bin"');
    expect(args).toContain('shell_environment_policy.set.ZDOTDIR="/data/cli-identity/sess-tua.bin/shell"');
  });

  // `.set` per key, never `inherit="all"`: that would hand every shell command
  // the entire worker environment for a need that is exactly three variables.
  it('does not widen the policy to inherit everything', () => {
    const args = adapter.buildArgs({
      sessionId: 'sess-tua', resume: false,
      shellSubprocessEnv: { BOTMUX_IDENTITY_BIN: '/data/x.bin' },
    });
    expect(args).not.toContain('shell_environment_policy.inherit="all"');
  });

  it('adds nothing when trigger-user auth is off', () => {
    const args = adapter.buildArgs({ sessionId: 'sess-plain', resume: false });
    expect(args.filter(a => a.startsWith('shell_environment_policy.set.'))).toEqual([
      'shell_environment_policy.set.BOTMUX_SESSION_ID="sess-plain"',
    ]);
  });

  it('RPC mode: attaches to the app-server thread AND disables the startup update check', () => {
    const args = adapter.buildArgs({
      hideRateLimitModelNudge: true,
      sessionId: 'sess-rpc', resume: true,
      remoteWsUrl: 'ws://127.0.0.1:9931', remoteThreadId: 'thread-abc',
      // even with BOTH bypass toggles on, the --remote viewer early-returns before
      // baseArgs, so neither flag can leak into the pure viewer args
      bypassHookTrust: true, disableCliBypass: false,
    });
    // pure --remote viewer: no paste-mode bypass flag, no stale resume path
    expect(args).toEqual([
      '--remote', 'ws://127.0.0.1:9931',
      '-c', 'check_for_update_on_startup=false',
      '-c', 'notice.hide_rate_limit_model_nudge=true',
      'resume', '--no-alt-screen', 'thread-abc',
    ]);
    // The -c overrides must stay before resume so launcher overrides survive.
    const cIdx = args.indexOf('-c');
    expect(args[cIdx + 1]).toBe('check_for_update_on_startup=false');
    expect(args.indexOf('resume')).toBeGreaterThan(cIdx);
    // no interactive-paste bypass flag leaks into the viewer args
    expect(args).not.toContain('--dangerously-bypass-approvals-and-sandbox');
    // the app-server (behind --remote) rejects --dangerously-bypass-hook-trust and
    // runs enabled hooks without a trust gate anyway, so it must NOT leak here either
    expect(args).not.toContain('--dangerously-bypass-hook-trust');
  });

  it.each([
    { toggle: true, restricted: false, flag: true },
    { toggle: true, restricted: true, flag: false },
    { toggle: false, restricted: false, flag: false },
    { toggle: false, restricted: true, flag: false },
  ])('traex RPC viewer: toggle=$toggle restricted=$restricted', ({ toggle, restricted, flag }) => {
    const traex = createTraexAdapter('/bin/traex');
    const args = traex.buildArgs({
      sessionId: 'sess-rpc', resume: true,
      remoteWsUrl: 'ws://127.0.0.1:9932', remoteThreadId: 'thread-xyz',
      bypassHookTrust: toggle,
      disableCliBypass: restricted,
    });
    expect(args).toEqual([
      ...(flag ? ['--dangerously-bypass-hook-trust'] : []),
      '--remote', 'ws://127.0.0.1:9932', 'resume', '--no-alt-screen',
      '-c', 'check_for_update_on_startup=false',
      '-c', 'tui.prompt_suggestions=false', 'thread-xyz',
    ]);
  });

  it('traex native fork branches the source session instead of resuming it', () => {
    const traex = createTraexAdapter('/bin/traecli');
    const args = traex.buildArgs({
      sessionId: 'botmux-child',
      resume: true,
      resumeSessionId: 'traex-parent',
      forkSession: true,
      workingDir: '/workspace',
    });
    expect(args[0]).toBe('fork');
    expect(args.at(-1)).toBe('traex-parent');
    expect(args).toContain('/workspace');
  });

  it('traex restarts a completed fork child with ordinary resume', () => {
    const traex = createTraexAdapter('/bin/traecli');
    const args = traex.buildArgs({
      sessionId: 'botmux-child',
      resume: true,
      resumeSessionId: 'traex-child',
      forkSession: false,
    });
    expect(args[0]).toBe('resume');
    expect(args.at(-1)).toBe('traex-child');
  });

  it('does not inject a stale turn id into Codex shell environment policy', () => {
    const args = adapter.buildArgs({ sessionId: 'sess-4', resume: false });
    expect(args.join('\n')).not.toContain('BOTMUX_TURN_ID');
  });

  it('keeps the whole ~/.codex real in the sandbox (SQLite needs fcntl locks the home overlay lacks)', () => {
    expect(adapter.buildSpawnEnv).toBeUndefined();
    // Not just auth.json: codex's state_*.sqlite / logs_*.sqlite live under
    // ~/.codex and time out (~57s → exit 1) if the dir is on the overlayfs home,
    // which doesn't support POSIX byte-range locks. Bind the whole dir real.
    expect(adapter.authPaths).toEqual(['~/.codex']);
    // skillsDir resolves under CODEX_HOME (default ~/.codex) so it tracks where
    // Codex actually scans skills when CODEX_HOME is overridden.
    expect(adapter.skillsDir).toBe(join(codexHome(), 'skills'));
  });

  it('passes fixed Codex args regardless of session/resume when no resume target is known', () => {
    const args1 = adapter.buildArgs({ sessionId: 'sess-4', resume: false });
    const args2 = adapter.buildArgs({ sessionId: 'sess-4', resume: true });
    expect(args1).toEqual(args2);
    expect(args1).toContain('--dangerously-bypass-approvals-and-sandbox');
    expect(args1).toContain('--no-alt-screen');
  });

  it('TOML-quotes session id values for Codex config override', () => {
    const args = adapter.buildArgs({ sessionId: 'sess with "quote"', resume: false });
    const idx = args.indexOf('-c');
    expect(args[idx + 1]).toBe('shell_environment_policy.set.BOTMUX_SESSION_ID="sess with \\"quote\\""');
  });

  it('passes the effective working directory as Codex agent root', () => {
    const args = adapter.buildArgs({ hideRateLimitModelNudge: true, sessionId: 'sess-4', resume: false, workingDir: '/repo/root', bypassHookTrust: true });
    expect(args).toEqual([
      '--dangerously-bypass-approvals-and-sandbox',
      '--dangerously-bypass-hook-trust',
      '--no-alt-screen',
      '-c',
      'shell_environment_policy.set.BOTMUX_SESSION_ID="sess-4"',
      '-c',
      'check_for_update_on_startup=false',
      '-c',
      'notice.hide_rate_limit_model_nudge=true',
      '-c',
      'projects={"/repo/root"={trust_level="trusted"}}',
      '-C',
      '/repo/root',
    ]);
  });

  it('omits approval/sandbox bypass flag when disableCliBypass is true', () => {
    const args = adapter.buildArgs({ hideRateLimitModelNudge: true, sessionId: 'sess-4', resume: false, workingDir: '/repo/root', disableCliBypass: true });
    expect(args).toEqual([
      '--no-alt-screen',
      '-c',
      'shell_environment_policy.set.BOTMUX_SESSION_ID="sess-4"',
      '-c',
      'check_for_update_on_startup=false',
      '-c',
      'notice.hide_rate_limit_model_nudge=true',
      '-c',
      'projects={"/repo/root"={trust_level="trusted"}}',
      '-C',
      '/repo/root',
    ]);
    // a restricted bot must not silently gain hook trust either
    expect(args).not.toContain('--dangerously-bypass-hook-trust');
  });

  it('pre-trusts the session cwd via a process-level projects override', () => {
    const args = adapter.buildArgs({ sessionId: 'sess-4', resume: false, workingDir: '/srv/app' });
    const idx = args.indexOf('projects={"/srv/app"={trust_level="trusted"}}');
    expect(idx).toBeGreaterThan(0);
    expect(args[idx - 1]).toBe('-c');
  });

  it('emits no projects trust override when workingDir is absent', () => {
    const args = adapter.buildArgs({ sessionId: 'sess-4', resume: false });
    expect(args.some(a => a.startsWith('projects='))).toBe(false);
  });

  it('omits the cwd trust override on a true resume (cwd is not pinned with -C)', () => {
    const args = adapter.buildArgs({
      sessionId: 'sess-4', resume: true, resumeSessionId: 'codex-sess-1', workingDir: '/srv/app',
    });
    expect(args.some(a => a.startsWith('projects='))).toBe(false);
    expect(args).not.toContain('-C');
  });

  it('resumes the original Codex id in the current default without granting trust', () => {
    const args = adapter.buildArgs({
      sessionId: 'sess-4', resume: true, resumeSessionId: 'codex-sess-1',
      resumeInWorkingDir: true, workingDir: '/srv/new root',
    });
    expect(args).toContain('resume');
    expect(args.slice(-3)).toEqual(['-C', '/srv/new root', 'codex-sess-1']);
    expect(args.some(a => a.startsWith('projects='))).toBe(false);
  });

  it('omits the cwd trust override on fork (same resumed cwd semantics as resume)', () => {
    const args = adapter.buildArgs({
      sessionId: 'sess-4', resume: true, resumeSessionId: 'codex-sess-1',
      forkSession: true, workingDir: '/srv/app',
    });
    expect(args.some(a => a.startsWith('projects='))).toBe(false);
    expect(args).not.toContain('-C');
  });

  it('never sends the projects trust override to the --remote app-server viewer', () => {
    const args = adapter.buildArgs({
      sessionId: 'sess-rpc', resume: true, workingDir: '/srv/app',
      remoteWsUrl: 'ws://127.0.0.1:9931', remoteThreadId: 'thread-abc',
    });
    expect(args.some(a => a.startsWith('projects='))).toBe(false);
  });

  it('uses inline-table TOML with a quoted key so dotted cwd paths cannot split the key', () => {
    // Dotted-key spelling projects."/a/b".trust_level breaks when the cwd itself
    // contains dots (e.g. versioned release dirs). The inline table keeps the
    // whole path inside one quoted TOML string.
    const args = adapter.buildArgs({
      sessionId: 'sess-4', resume: false, workingDir: '/opt/app-1.2.3/work',
    });
    const override = args.find(a => a.startsWith('projects='));
    expect(override).toBe('projects={"/opt/app-1.2.3/work"={trust_level="trusted"}}');
  });

  it('TOML-escapes quotes inside the cwd rather than breaking the inline table', () => {
    const args = adapter.buildArgs({
      sessionId: 'sess-4', resume: false, workingDir: '/weird"dir',
    });
    expect(args).toContain('projects={"/weird\\"dir"={trust_level="trusted"}}');
  });

  it('always disables the startup update picker for botmux-managed launches', () => {
    const args = adapter.buildArgs({ sessionId: 'sess-4', resume: false });
    const idx = args.indexOf('check_for_update_on_startup=false');
    expect(idx).toBeGreaterThan(0);
    expect(args[idx - 1]).toBe('-c');
  });

  it('suppresses the low-usage luna model nudge for plain TUI launches', () => {
    // Codex 0.151+ shows a "Switch to <luna> for lower credit usage?" popup at
    // >=90% primary usage; its default item switches models, and the paste
    // path's submit Enter would confirm it (#1281). Process-level -c only.
    const fresh = adapter.buildArgs({ hideRateLimitModelNudge: true, sessionId: 'sess-4', resume: false });
    const idx = fresh.indexOf('notice.hide_rate_limit_model_nudge=true');
    expect(idx).toBeGreaterThan(0);
    expect(fresh[idx - 1]).toBe('-c');

    // Must survive resume as well, placed before the subcommand.
    const resumed = adapter.buildArgs({
      hideRateLimitModelNudge: true,
      sessionId: 'sess-4',
      resume: true,
      resumeSessionId: 'codex-session-id',
    });
    const resumeIdx = resumed.indexOf('notice.hide_rate_limit_model_nudge=true');
    expect(resumeIdx).toBeGreaterThan(0);
    expect(resumeIdx).toBeLessThan(resumed.indexOf('resume'));
  });

  it('also suppresses the luna nudge popup on the pure --remote RPC viewer', () => {
    // The viewer injects no keys (turns go through app-server JSON-RPC), but it
    // is itself a TUI that renders the modal; keep the pane free of it like the
    // startup update picker, before the resumed thread id.
    const args = adapter.buildArgs({
      hideRateLimitModelNudge: true,
      sessionId: 'sess-rpc', resume: true,
      remoteWsUrl: 'ws://127.0.0.1:9931', remoteThreadId: 'thread-abc',
    });
    const idx = args.indexOf('notice.hide_rate_limit_model_nudge=true');
    expect(idx).toBeGreaterThan(0);
    expect(args[idx - 1]).toBe('-c');
    expect(idx).toBeLessThan(args.indexOf('thread-abc'));
  });

  it('keeps the startup update override before the resume subcommand', () => {
    const args = adapter.buildArgs({
      sessionId: 'sess-4',
      resume: true,
      resumeSessionId: 'codex-session-id',
    });
    const configIdx = args.indexOf('check_for_update_on_startup=false');
    expect(args[configIdx - 1]).toBe('-c');
    expect(configIdx).toBeLessThan(args.indexOf('resume'));
    expect(args.at(-1)).toBe('codex-session-id');
    expect(args.indexOf('--no-alt-screen')).toBeGreaterThan(args.indexOf('resume'));
  });

  it.each([
    { command: 'resume', forkSession: false },
    { command: 'fork', forkSession: true },
  ])('keeps BotMux overrides before $command so a launcher proxy override survives', ({ command, forkSession }) => {
    const args = adapter.buildArgs({
      sessionId: 'sess-proxy', resume: true, resumeSessionId: 'codex-existing',
      forkSession, quietResume: true, reasoningEffort: 'high', model: 'gpt-5.4',
      shellSubprocessEnv: { BOTMUX_IDENTITY_BIN: '/tmp/identity.bin' },
    });
    // codex-app-ies prepends this temporary proxy override before BotMux args.
    const fullArgs = [
      '-c', 'model_providers.llmproxy.base_url="http://127.0.0.1:12345"',
      '--profile', 'llmrouter-app-ies', ...args,
    ];
    const commandIdx = fullArgs.indexOf(command);
    expect(commandIdx).toBeGreaterThan(0);
    expect(fullArgs.at(-1)).toBe('codex-existing');
    for (let index = 0; index < fullArgs.length; index++) {
      if (fullArgs[index] === '-c') expect(index).toBeLessThan(commandIdx);
    }
    for (const option of ['--dangerously-bypass-approvals-and-sandbox', '--no-alt-screen', '--model']) {
      expect(fullArgs.indexOf(option)).toBeGreaterThan(commandIdx);
    }
    expect(fullArgs[fullArgs.indexOf('--model') + 1]).toBe('gpt-5.4');
    expect(fullArgs).toContain('shell_environment_policy.set.BOTMUX_IDENTITY_BIN="/tmp/identity.bin"');
    expect(fullArgs).toContain('model_reasoning_effort="high"');
    expect(fullArgs.includes('tui.auto_recap=false')).toBe(!forkSession);
  });

  it.each([
    { command: 'resume', forkSession: false },
    { command: 'fork', forkSession: true },
  ])('keeps the protected provider base URL override before $command', ({ command, forkSession }) => {
    const args = adapter.buildArgs({
      sessionId: 'sess-protected-provider',
      resume: true,
      resumeSessionId: 'codex-existing',
      forkSession,
      modelProviderBaseUrlOverride: {
        providerId: 'mixoul',
        baseUrl: 'http://127.0.0.1:0/dev_portal/relay/model',
      },
    });
    const commandIdx = args.indexOf(command);
    const override = 'model_providers.mixoul.base_url="http://127.0.0.1:0/dev_portal/relay/model"';
    const overrideIdx = args.indexOf(override);
    expect(overrideIdx).toBeGreaterThan(0);
    expect(args[overrideIdx - 1]).toBe('-c');
    expect(overrideIdx).toBeLessThan(commandIdx);
  });

  it('disables automatic recap for a quiet resume without adding a prompt', () => {
    const normal = adapter.buildArgs({ sessionId: 'sess-quiet', resume: true, resumeSessionId: 'codex-existing' });
    const quiet = adapter.buildArgs({ sessionId: 'sess-quiet', resume: true, resumeSessionId: 'codex-existing', quietResume: true });
    expect(normal).not.toContain('tui.auto_recap=false');
    const commandIdx = normal.indexOf('resume');
    expect(quiet).toEqual([...normal.slice(0, commandIdx), '-c', 'tui.auto_recap=false', ...normal.slice(commandIdx)]);
    expect(adapter.buildArgs({ sessionId: 'sess-quiet', resume: false, quietResume: true })).not.toContain('tui.auto_recap=false');
  });

  it('keeps model-nudge suppression and quiet resume together when attaching the RPC viewer', () => {
    const args = adapter.buildArgs({
      sessionId: 'sess-quiet-rpc', resume: true, quietResume: true,
      hideRateLimitModelNudge: true,
      remoteWsUrl: 'ws://127.0.0.1:9933', remoteThreadId: 'thread-existing',
    });
    expect(args.slice(-7)).toEqual([
      '-c', 'notice.hide_rate_limit_model_nudge=true',
      '-c', 'tui.auto_recap=false',
      'resume', '--no-alt-screen', 'thread-existing',
    ]);
  });

  it('passes configured model with --model', () => {
    const args = adapter.buildArgs({ sessionId: 'sess-4', resume: false, model: 'gpt-5-codex' });
    const idx = args.indexOf('--model');
    expect(idx).toBeGreaterThanOrEqual(0);
    expect(args[idx + 1]).toBe('gpt-5-codex');
  });

  it('installs built-in skills into Codex\'s CODEX_HOME/skills dir', () => {
    // Codex has no per-session skill injection (no --plugin-dir equivalent), so
    // botmux installs into Codex's global scan root, which lives under CODEX_HOME
    // (default ~/.codex). Pin it here so a future refactor can't silently drop the
    // field and leave Codex skill-less, while still respecting a custom CODEX_HOME.
    expect(adapter.skillsDir).toBe(join(codexHome(), 'skills'));
    expect(adapter.pluginDir).toBeUndefined();
  });
});

describe('codex-app buildArgs', () => {
  const adapter = createCodexAppAdapter('/usr/bin/codex');

  it('forwards the no-bypass policy to the runner without changing the default', () => {
    expect(adapter.buildArgs({ sessionId: 'sid', resume: false, disableCliBypass: true }))
      .toContain('--disable-cli-bypass');
    expect(adapter.buildArgs({ sessionId: 'sid', resume: false }))
      .not.toContain('--disable-cli-bypass');
  });

  it('spawns the node runner and passes the Codex binary', () => {
    const args = adapter.buildArgs({ sessionId: 'sess-app', resume: false, workingDir: '/repo/root' });
    expect(adapter.resolvedBin).toBe(process.execPath);
    expect(args[0]).toMatch(/codex-app-runner\.js$/);
    expect(args).toContain('--session-id');
    expect(args).toContain('sess-app');
    expect(args).toContain('--codex-bin');
    expect(args).toContain('/usr/bin/codex');
    expect(args).toContain('--cwd');
    expect(args).toContain('/repo/root');
  });

  it('resumes with the persisted Codex App thread id', () => {
    const args = adapter.buildArgs({
      sessionId: 'sess-app',
      resume: true,
      resumeSessionId: 'thread-123',
    });
    expect(args).toContain('--thread-id');
    expect(args).toContain('thread-123');
    expect(args).not.toContain('--strict-resume');
  });

  it('passes the frozen join bootstrap and replay fingerprint to the runner', () => {
    const previous = { digest: 'a'.repeat(64), length: 42 };
    const args = adapter.buildArgs({
      sessionId: 'sess-app', resume: false,
      groupJoinPrompt: '入群后等待真实任务', groupJoinTitleBootstrap: previous,
    });
    const promptIndex = args.indexOf('--group-join-prompt');
    const digestIndex = args.indexOf('--group-join-title-digest');
    const lengthIndex = args.indexOf('--group-join-title-length');
    expect(args[promptIndex + 1]).toBe('入群后等待真实任务');
    expect(args[digestIndex + 1]).toBe(previous.digest);
    expect(args[lengthIndex + 1]).toBe('42');
  });

  it('disables the runner fallback catalogue when the bare Codex runtime cannot attest the provider', () => {
    const direct = adapter.buildArgs({ sessionId: 'sess-app', resume: false });
    expect(direct).not.toContain('--codex-reasoning-catalog');

    const blind = adapter.buildArgs({
      sessionId: 'sess-app', resume: true, resumeSessionId: 'thread-123',
      allowCodexReasoningCatalog: false,
    });
    const index = blind.indexOf('--codex-reasoning-catalog');
    expect(index).toBeGreaterThanOrEqual(0);
    expect(blind[index + 1]).toBe('off');
  });

  it('requires strict thread resume for a quiet maintenance restore without injecting a prompt', () => {
    const normal = adapter.buildArgs({ sessionId: 'sess-app', resume: true, resumeSessionId: 'thread-123' });
    const quiet = adapter.buildArgs({ sessionId: 'sess-app', resume: true, resumeSessionId: 'thread-123', quietResume: true });
    expect(quiet).toEqual([...normal, '--strict-resume']);
  });

  it('retains a symlinked codex entry so --codex-bin and sandbox exec paths stay identical', () => {
    // Regression, same class as the dsh case below: `codex` on PATH is commonly a
    // symlink CHAIN — measured on the dev box, ~/.local/bin/codex →
    // …/standalone/current/bin/codex → …/releases/<version>/bin/codex, where the
    // middle `current` hop re-points on every upgrade. The file sandbox authorizes
    // only dirname(realpath(bin)) (worker.ts `execDirs`), while
    // codex-app-runner.ts spawns --codex-bin verbatim → `execvp … No such file or
    // directory` inside the sandbox and an app-server crash-loop.
    //
    // Verified against a real bwrap sandbox: raw path → execvp ENOENT, canonical
    // path → exit 0. All three call sites must agree, since they share one cache.
    const root = mkdtempSync(join(tmpdir(), 'codex-symlink-'));
    try {
      const realDir = join(root, 'releases', '1.2.3', 'bin');
      mkdirSync(realDir, { recursive: true });
      const realBin = join(realDir, 'codex');
      writeFileSync(realBin, '#!/bin/sh\n', { mode: 0o755 });
      // Two hops, mirroring the real install: link/codex → current/codex → realBin.
      const midDir = join(root, 'current', 'bin');
      mkdirSync(midDir, { recursive: true });
      const midBin = join(midDir, 'codex');
      symlinkSync(realBin, midBin);
      const linkDir = join(root, 'local', 'bin');
      mkdirSync(linkDir, { recursive: true });
      const linkBin = join(linkDir, 'codex');
      symlinkSync(midBin, linkBin);

      const symlinkAdapter = createCodexAppAdapter(linkBin);
      const canonicalReal = realpathSync(realBin);
      expect(linkBin).not.toBe(canonicalReal); // the hazard exists in this fixture

      const args = symlinkAdapter.buildArgs({ sessionId: 's', resume: false });
      const binIdx = args.indexOf('--codex-bin');
      expect(binIdx).toBeGreaterThanOrEqual(0);
      // Entry-retaining contract (PR #4544): the named symlink entry is spawned
      // and handed to executableLinks for topology reconstruction; the worker
      // canonicalizes this same list for the sandbox grants.
      expect(args[binIdx + 1]).toBe(linkBin);
      expect(realpathSync(linkBin)).toBe(canonicalReal);
      // The argv and the declared exec entry stay identical.
      expect(symlinkAdapter.sandboxExtraExecPaths?.()).toEqual([linkBin]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('passes the opt-in browser bridge only to the Codex App runner', () => {
    const disabled = adapter.buildArgs({ sessionId: 'sess-app', resume: false });
    expect(disabled).not.toContain('--browser-family');
    expect(disabled).not.toContain('--browser-extensions');
    const extensions = [{ id: 'preview', description: 'Preview', origin: 'https://example.test', executable: '/opt/preview' }];

    const enabled = adapter.buildArgs({
      sessionId: 'sess-app',
      resume: false,
      codexBrowser: {
        enabled: true,
        family: 'edge',
        pluginRoot: '/opt/codex/chrome-plugin',
        extensions,
        autoApproveOrigins: true,
      },
    });
    expect(enabled).toEqual(expect.arrayContaining([
      '--browser-family', 'edge',
      '--browser-plugin-root', '/opt/codex/chrome-plugin',
      '--browser-extensions', JSON.stringify(extensions),
      '--browser-auto-approve-origins',
    ]));
  });
});

describe('mira buildArgs', () => {
  const adapter = createMiraAdapter();

  it('spawns the node runner', () => {
    const args = adapter.buildArgs({ sessionId: 'sess-mira', resume: false, model: 'kimi-k2.5' });
    expect(adapter.resolvedBin).toBe(process.execPath);
    expect(args[0]).toMatch(/mira-runner\.js$/);
    expect(args).toContain('--session-id');
    expect(args).toContain('sess-mira');
    expect(args).not.toContain('--model');
    expect(args).not.toContain('kimi-k2.5');
  });

  it('resumes with the persisted Mira session id', () => {
    const args = adapter.buildArgs({
      sessionId: 'sess-mira',
      resume: true,
      resumeSessionId: 'mira-session-123',
    });
    expect(args).toContain('--mira-session-id');
    expect(args).toContain('mira-session-123');
  });
});

describe('dsh buildArgs (runner model)', () => {
  const adapter = createDshAdapter('/opt/dsh/bin/dsh');
  const originalBridgeFlag = process.env.BOTMUX_DSH_ASK_BRIDGE;

  it('forwards exact resume identity and keeps fresh launches distinct', () => {
    const resumed = adapter.buildArgs({ sessionId: 'topic-a', resume: true, resumeSessionId: 'session-native-a' });
    expect(resumed).toContain('--resume');
    expect(resumed[resumed.indexOf('--resume-session-id') + 1]).toBe('session-native-a');
    const fresh = adapter.buildArgs({ sessionId: 'topic-b', resume: false, resumeSessionId: 'stale-id' });
    expect(fresh).not.toContain('--resume');
    expect(fresh).not.toContain('stale-id');
  });

  beforeEach(() => {
    process.env.BOTMUX_DSH_ASK_BRIDGE = '0';
  });

  afterEach(() => {
    if (originalBridgeFlag === undefined) delete process.env.BOTMUX_DSH_ASK_BRIDGE;
    else process.env.BOTMUX_DSH_ASK_BRIDGE = originalBridgeFlag;
  });

  it('spawns the node runner and passes the dsh runtime binary', () => {
    const args = adapter.buildArgs({ sessionId: 'sess-dsh', resume: false, workingDir: '/repo/root' });
    expect(adapter.resolvedBin).toBe(process.execPath);
    expect(args[0]).toMatch(/dsh-runner\.js$/);
    expect(args).toContain('--session-id');
    expect(args).toContain('sess-dsh');
    expect(args).toContain('--dsh-bin');
    expect(args).toContain('/opt/dsh/bin/dsh');
    expect(args).toContain('--cwd');
    expect(args).toContain('/repo/root');
  });

  it('forwards bot identity, locale and model to the runner', () => {
    const args = adapter.buildArgs({
      sessionId: 's', resume: false, botName: 'Monday', botOpenId: 'ou_x', locale: 'zh', model: 'deepseek-v4-pro',
    });
    expect(args).toContain('--bot-name');
    expect(args).toContain('Monday');
    expect(args).toContain('--bot-open-id');
    expect(args).toContain('ou_x');
    expect(args).toContain('--locale');
    expect(args).toContain('zh');
    expect(args).toContain('--model');
    expect(args).toContain('deepseek-v4-pro');
  });

  it('omits --model when no model is configured', () => {
    const args = adapter.buildArgs({ sessionId: 's', resume: false });
    expect(args).not.toContain('--model');
  });

  it('forwards a per-bot turn timeout to the runner', () => {
    const args = adapter.buildArgs({ sessionId: 's', resume: false, turnTimeoutMs: 30 * 60 * 1000 });
    expect(args).toContain('--turn-timeout-ms');
    expect(args).toContain(String(30 * 60 * 1000));
  });

  it('passes the question bridge patch to the runner when enabled for the default botmux profile', () => {
    delete process.env.BOTMUX_DSH_ASK_BRIDGE;
    const root = mkdtempSync(join(tmpdir(), 'dsh-bridge-home-'));
    const previousHome = process.env.HOME;
    try {
      process.env.HOME = root;
      const bridgeAdapter = createDshAdapter('/opt/dsh/bin/dsh');
      const args = bridgeAdapter.buildArgs({ sessionId: 's', resume: false });
      const patchIdx = args.indexOf('--bridge-patch');
      expect(patchIdx).toBeGreaterThanOrEqual(0);
      expect(args[patchIdx + 1]).toContain(join(realpathSync(root), '.botmux', 'dsh-question-bridge'));
      expect(bridgeAdapter.sandboxReadonlyPaths?.()).toEqual([expect.stringContaining(join(realpathSync(root), '.botmux', 'dsh-question-bridge'))]);
    } finally {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('materializes the question bridge for sandbox readonly paths even before buildArgs runs', () => {
    delete process.env.BOTMUX_DSH_ASK_BRIDGE;
    const root = mkdtempSync(join(tmpdir(), 'dsh-bridge-home-'));
    const previousHome = process.env.HOME;
    try {
      process.env.HOME = root;
      const bridgeAdapter = createDshAdapter('/opt/dsh/bin/dsh');
      expect(bridgeAdapter.sandboxReadonlyPaths?.()).toEqual([expect.stringContaining(join(realpathSync(root), '.botmux', 'dsh-question-bridge'))]);
    } finally {
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('does not inject the question bridge into custom dsh profiles', () => {
    delete process.env.BOTMUX_DSH_ASK_BRIDGE;
    const bridgeAdapter = createDshAdapter('/opt/dsh/bin/dsh');
    const args = bridgeAdapter.buildArgs({ sessionId: 's', resume: false, dshProfile: 'custom' });
    expect(args).toContain('--dsh-profile');
    expect(args).toContain('custom');
    expect(args).not.toContain('--bridge-patch');
    expect(bridgeAdapter.sandboxReadonlyPaths?.()).toEqual([expect.stringContaining(join(homedir(), '.botmux', 'dsh-question-bridge'))]);
  });

  it('omits --turn-timeout-ms when unset or non-positive', () => {
    expect(adapter.buildArgs({ sessionId: 's', resume: false })).not.toContain('--turn-timeout-ms');
    expect(adapter.buildArgs({ sessionId: 's', resume: false, turnTimeoutMs: 0 })).not.toContain('--turn-timeout-ms');
    expect(adapter.buildArgs({ sessionId: 's', resume: false, turnTimeoutMs: -5 })).not.toContain('--turn-timeout-ms');
  });

  it('has no portable copy-paste resume command', () => {
    expect(adapter.buildResumeCommand?.({ sessionId: 'sess-dsh', cliSessionId: 'session-abc' })).toBeNull();
  });

  it('exposes and pre-creates configured DSH_HOME for sandboxed profile state', () => {
    expect(adapter.authPaths).toContain('~/.dsh');
    const previousDshHome = process.env.DSH_HOME;
    const root = mkdtempSync(join(tmpdir(), 'dsh-home-'));
    const customHome = join(root, 'custom-dsh-home');
    try {
      process.env.DSH_HOME = customHome;
      const configured = createDshAdapter('/opt/dsh/bin/dsh');
      expect(configured.authPaths).toContain(customHome);
      configured.buildArgs({ sessionId: 's', resume: false });
      expect(existsSync(customHome)).toBe(true);
      expect(existsSync(join(customHome, 'profiles'))).toBe(true);
      expect(existsSync(join(customHome, 'sessions', 'botmux'))).toBe(true);
    } finally {
      if (previousDshHome === undefined) delete process.env.DSH_HOME;
      else process.env.DSH_HOME = previousDshHome;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('readyPattern matches the runner prompt indicator', () => {
    expect(adapter.readyPattern?.test('› ')).toBe(true);
  });

  it('defers the first prompt until the runner is ready (slow handshake)', () => {
    expect(adapter.deferFirstPromptTimeoutUntilReady).toBe(true);
  });

  it('does not type ahead (serial turns)', () => {
    expect(adapter.supportsTypeAhead).not.toBe(true);
  });

  it('advertises the deepseek model choices', () => {
    expect(adapter.modelChoices).toEqual(['deepseek-v4-flash', 'deepseek-v4-pro']);
  });

  it('retains a symlinked dsh entry so --dsh-bin and sandbox exec paths stay identical', () => {
    // Regression: a symlink-installed dsh (e.g. ~/.local/bin →
    // SDK package dir) plus a symlinked HOME made the runner spawn the raw
    // symlink path, which the file sandbox never exposes (it authorizes only
    // dirname(realpath(bin))) → `spawn ... ENOENT` crash-loop under sandbox=true.
    // PR #4544 keeps the named entry for spawn + link topology; the worker
    // canonicalizes the same list for the sandbox grants.
    const root = mkdtempSync(join(tmpdir(), 'dsh-symlink-'));
    try {
      const realDir = join(root, 'opt', 'runtime');
      mkdirSync(realDir, { recursive: true });
      const realBin = join(realDir, 'dsh-pkg-linux-x64');
      writeFileSync(realBin, '#!/bin/sh\n', { mode: 0o755 });
      const linkDir = join(root, 'local', 'bin');
      mkdirSync(linkDir, { recursive: true });
      const linkBin = join(linkDir, 'dsh');
      symlinkSync(realBin, linkBin);

      const symlinkAdapter = createDshAdapter(linkBin);
      const canonicalReal = realpathSync(realBin);

      const args = symlinkAdapter.buildArgs({ sessionId: 's', resume: false });
      const binIdx = args.indexOf('--dsh-bin');
      expect(binIdx).toBeGreaterThanOrEqual(0);
      // Entry-retaining contract (PR #4544): keep the named symlink entry for
      // spawn + link reconstruction; the worker canonicalizes for sandbox grants.
      expect(args[binIdx + 1]).toBe(linkBin);
      expect(realpathSync(linkBin)).toBe(canonicalReal);
      expect(symlinkAdapter.sandboxExtraExecPaths?.()).toEqual([linkBin]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('writeInput frames content with the dsh marker', async () => {
    const written: string[] = [];
    const pty = {
      write: (data: string) => { written.push(data); return true; },
    } as unknown as PtyHandle;
    const result = await adapter.writeInput!(pty, 'hello dsh', { turnId: 'turn-1' });
    expect(result).toEqual({ submitted: true, submissionDisposition: 'submitted' });
    const line = written.join('');
    expect(line.startsWith('::botmux-dsh:')).toBe(true);
    const decoded = JSON.parse(Buffer.from(line.slice('::botmux-dsh:'.length).trim(), 'base64').toString('utf8'));
    expect(decoded.content).toBe('hello dsh');
    expect(decoded.replyTurnId).toBe('turn-1');
  });
});

describe('dsh-tui buildArgs (PTY TUI model)', () => {
  const adapter = createDshTuiAdapter('/opt/dsh-tui/bin/dsh-tui');
  const originalBridgeFlag = process.env.BOTMUX_DSH_ASK_BRIDGE;

  beforeEach(() => {
    process.env.BOTMUX_DSH_ASK_BRIDGE = '0';
  });

  afterEach(() => {
    if (originalBridgeFlag === undefined) delete process.env.BOTMUX_DSH_ASK_BRIDGE;
    else process.env.BOTMUX_DSH_ASK_BRIDGE = originalBridgeFlag;
  });

  it('spawns the dsh-tui binary directly (no runner)', () => {
    const args = adapter.buildArgs({ sessionId: 'sess-tui', resume: false, workingDir: '/repo/root' });
    expect(adapter.resolvedBin).toBe('/opt/dsh-tui/bin/dsh-tui');
    // No runner script — the TUI is spawned directly with no args on fresh boot.
    expect(args.some(a => /runner\.js$/.test(a))).toBe(false);
  });

  it('passes --resume <native id> for a precise session resume', () => {
    const args = adapter.buildArgs({ sessionId: 's', resume: true, resumeSessionId: 'abc-123' });
    // Behaviour, not an argv snapshot: the id follows --resume, and nothing else
    // (no bare --patch split, no stray resume flag) is added.
    const resumeAt = args.indexOf('--resume');
    expect(resumeAt).toBeGreaterThanOrEqual(0);
    expect(args[resumeAt + 1]).toBe('abc-123');
    expect(args.filter(arg => arg === '--resume')).toHaveLength(1);
  });

  // Regression: the launcher's bare `--resume` does NOT mean "this session" —
  // it reads ~/.dsh-tui/resume.txt, the machine-wide pointer to whatever
  // conversation any process touched last (possibly a sibling bot's). Without a
  // native id the only safe launch is a fresh one: a bare --resume would
  // silently resume somebody else's history.
  it('never emits a bare --resume: a resume without a native id starts fresh', () => {
    const args = adapter.buildArgs({ sessionId: 's', resume: true, resumeSessionId: undefined });
    expect(args).not.toContain('--resume');
    expect(args.filter(arg => arg.startsWith('--resume'))).toEqual([]);
  });

  // The adapter capability behind the worker's Tier-0 fresh demotion: without
  // it the launch stays `resume: true` in every upper layer (closed card,
  // resume receipt) even though the CLI starts blank.
  it('declares resumeRequiresCliSessionId (an id is required to restore history)', () => {
    expect(adapter.resumeRequiresCliSessionId).toBe(true);
  });

  // The worker never constructs the adapter from the raw bot `cliId`: a dsh
  // bot with dshRuntime='tui' resolves through `resolveEffectiveCliId`. Pin the
  // behaviour on THAT path, so a regression in the mapping (not just in the
  // adapter literal) is caught.
  it('the worker-resolved dsh-tui adapter cannot emit a bare --resume', () => {
    const resolved = createCliAdapterSync(resolveEffectiveCliId('dsh', 'tui'));
    expect(resolved.id).toBe('dsh-tui');
    expect(resolved.resumeRequiresCliSessionId).toBe(true);
    expect(resolved.buildArgs({ sessionId: 's', resume: true })).not.toContain('--resume');
    expect(resolved.buildArgs({ sessionId: 's', resume: true, resumeSessionId: 'native-9' }))
      .toContain('native-9');
    // Headless dsh is a different adapter and keeps its own behaviour.
    expect(createCliAdapterSync(resolveEffectiveCliId('dsh', 'official')).id).toBe('dsh');
    expect(createCliAdapterSync(resolveEffectiveCliId('dsh', undefined)).id).toBe('dsh');
  });

  // Prompt-envelope gate for the dsh official runner vs the PTY dsh-tui variant.
  // The official JSON-RPC runner auto-delivers the final reply (and its first
  // preamble forbids botmux send); dsh-tui stays an ordinary send-mode CLI.
  it('isDshOfficialRunnerCliId distinguishes official runner from tui and other CLIs', () => {
    expect(isDshOfficialRunnerCliId('dsh', undefined)).toBe(true);
    expect(isDshOfficialRunnerCliId('dsh', 'official')).toBe(true);
    expect(isDshOfficialRunnerCliId('dsh', 'tui')).toBe(false);
    // Already-resolved effective id for the TUI variant is never official.
    expect(isDshOfficialRunnerCliId('dsh-tui', undefined)).toBe(false);
    expect(isDshOfficialRunnerCliId('dsh-tui', 'tui')).toBe(false);
    expect(isDshOfficialRunnerCliId('codex-app', undefined)).toBe(false);
    expect(isDshOfficialRunnerCliId('claude-code', undefined)).toBe(false);
    expect(isDshOfficialRunnerCliId(undefined, undefined)).toBe(false);
  });

  // dsh-tui paints the alternate screen and owns its transcript redraw, so a
  // read-only web terminal has no xterm/tmux scrollback to page. The only way
  // to reach history is forwarding SGR wheel events back to the CLI — the
  // narrow, rate-limited `type:'scroll'` path this flag opts into.
  it('declares readOnlyRemoteScroll so read-only viewers can forward wheel scroll', () => {
    expect(createDshTuiAdapter().readOnlyRemoteScroll).toBe(true);
  });

  it('the worker-resolved dsh-tui adapter also forwards wheel scroll', () => {
    const resolved = createCliAdapterSync(resolveEffectiveCliId('dsh', 'tui'));
    expect(resolved.id).toBe('dsh-tui');
    expect(resolved.readOnlyRemoteScroll).toBe(true);
  });

  // The opt-in is dsh-tui-only: headless dsh speaks JSON-RPC over a plain log
  // and never parses SGR wheel input, so forwarding a wheel there would be a
  // no-op while wrongly suppressing the read-only page's own fallback path.
  it('headless dsh never opts into remote scroll', () => {
    expect(createDshAdapter('/opt/dsh/bin/dsh').readOnlyRemoteScroll).toBeUndefined();
    expect(createCliAdapterSync(resolveEffectiveCliId('dsh', 'official')).readOnlyRemoteScroll)
      .toBeUndefined();
  });

  it('omits --resume on fresh spawn when the question bridge is disabled', () => {
    expect(adapter.buildArgs({ sessionId: 's', resume: false })).toEqual([]);
  });

  it('injects the question bridge patch as a single --patch= token when available', () => {
    delete process.env.BOTMUX_DSH_ASK_BRIDGE;
    const root = mkdtempSync(join(tmpdir(), 'dsh-tui-bridge-profile-'));
    const previousDshHome = process.env.DSH_HOME;
    try {
      process.env.DSH_HOME = root;
      const pkgRoot = join(root, 'profiles', 'dsh-tui', 'node_modules', '@deepseek-harness-tui', 'dsh-tui');
      mkdirSync(join(pkgRoot, 'lib', 'types'), { recursive: true });
      writeFileSync(join(root, 'profiles', 'dsh-tui', 'package.json'), JSON.stringify({ name: 'profile' }) + '\n');
      writeFileSync(join(pkgRoot, 'package.json'), JSON.stringify({
        name: '@deepseek-harness-tui/dsh-tui',
        type: 'module',
        exports: { '.': { import: './lib/types/index.js' } },
      }) + '\n');
      writeFileSync(join(pkgRoot, 'lib', 'types', 'index.js'), 'export function apply(){}\n');

      const bridgeAdapter = createDshTuiAdapter('/opt/dsh-tui/bin/dsh-tui');
      const args = bridgeAdapter.buildArgs({ sessionId: 's', resume: true, resumeSessionId: 'abc-123' });
      const patchArg = args.find(arg => arg.startsWith('--patch='));
      expect(patchArg).toBeDefined();
      expect(args).not.toContain('--patch');
      expect(args).toContain('--resume');
      expect(args).toContain('abc-123');
      // A resume intent WITHOUT the native id demotes to a fresh launch, but
      // the question-bridge overlay must still ride along.
      const demoted = bridgeAdapter.buildArgs({ sessionId: 's', resume: true });
      expect(demoted).not.toContain('--resume');
      expect(demoted.some(arg => arg.startsWith('--patch='))).toBe(true);
      const readonly = bridgeAdapter.sandboxReadonlyPaths?.();
      expect(readonly?.length).toBe(1);
      expect(patchArg).toContain(readonly![0]);
    } finally {
      if (previousDshHome === undefined) delete process.env.DSH_HOME;
      else process.env.DSH_HOME = previousDshHome;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('has no portable copy-paste resume command (session id not tracked)', () => {
    expect(adapter.buildResumeCommand?.({ sessionId: 's', cliSessionId: 'abc' })).toBeNull();
  });

  it('readyPattern matches the TUI prompt char', () => {
    expect(adapter.readyPattern?.test('❯ ')).toBe(true);
  });

  it('defers the first prompt until the TUI composer is ready (three-stage boot)', () => {
    expect(adapter.deferFirstPromptTimeoutUntilReady).toBe(true);
  });

  it('supports type-ahead so queued messages are written while the TUI is busy', () => {
    expect(adapter.supportsTypeAhead).toBe(true);
  });

  it('exposes and pre-creates configured DSH_HOME plus ~/.dsh-tui as auth paths', () => {
    expect(adapter.authPaths).toContain('~/.dsh');
    expect(adapter.authPaths).toContain('~/.dsh-tui');
    const previousDshHome = process.env.DSH_HOME;
    const root = mkdtempSync(join(tmpdir(), 'dsh-tui-home-'));
    const customHome = join(root, 'custom-dsh-home');
    try {
      process.env.DSH_HOME = customHome;
      const configured = createDshTuiAdapter('/opt/dsh-tui/bin/dsh-tui');
      expect(configured.authPaths).toContain(customHome);
      expect(configured.authPaths).toContain('~/.dsh-tui');
      configured.buildArgs({ sessionId: 's', resume: false });
      expect(existsSync(customHome)).toBe(true);
      expect(existsSync(join(customHome, 'profiles'))).toBe(true);
    } finally {
      if (previousDshHome === undefined) delete process.env.DSH_HOME;
      else process.env.DSH_HOME = previousDshHome;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('writeInput frames multiline text itself and presses one Enter', async () => {
    const content = 'line1\nline2\nline3';
    const sendText = vi.fn(() => true);
    const pasteText = vi.fn(() => true);
    const sendSpecialKeys = vi.fn(() => true);
    const pty = {
      write: vi.fn(() => true),
      sendText,
      pasteText,
      sendSpecialKeys,
    } as unknown as PtyHandle;

    const result = await adapter.writeInput!(pty, content);

    expect(result).toBeUndefined();
    expect(sendText).toHaveBeenCalledOnce();
    expect(sendText).toHaveBeenCalledWith(`\x1b[200~${content}\x1b[201~`);
    expect(pasteText).not.toHaveBeenCalled();
    expect(sendSpecialKeys).toHaveBeenCalledTimes(1);
    expect(sendSpecialKeys).toHaveBeenCalledWith('Enter');
  });

  it('writeInput pastes a long botmux prompt as a single draft', async () => {
    const content = [
      '<botmux_routing>',
      '你运行在飞书（Lark）会话中。用户在飞书阅读回复，看不到你的终端输出。',
      '</botmux_routing>',
      '',
      '<user_message>',
      '请处理这个多行请求',
      '</user_message>',
      '',
      '<botmux_skills>',
      '  <skill name="botmux-send">',
      '    <description>向飞书话题发送消息。</description>',
      '  </skill>',
      '</botmux_skills>',
    ].join('\n');
    const sendText = vi.fn(() => true);
    const pasteText = vi.fn(() => true);
    const sendSpecialKeys = vi.fn(() => true);
    const pty = {
      write: vi.fn(() => true),
      sendText,
      pasteText,
      sendSpecialKeys,
    } as unknown as PtyHandle;

    await adapter.writeInput!(pty, content);

    expect(sendText).toHaveBeenCalledTimes(1);
    expect(sendText).toHaveBeenCalledWith(`\x1b[200~${content}\x1b[201~`);
    expect(pasteText).not.toHaveBeenCalled();
    expect(sendSpecialKeys).toHaveBeenCalledTimes(1);
    expect(sendSpecialKeys).toHaveBeenCalledWith('Enter');
  });

  it('writeInput ignores void-returning pasteText and treats void sends as successful', async () => {
    const content = 'line1\nline2';
    const sendText = vi.fn(() => undefined);
    const pasteText = vi.fn(() => undefined);
    const sendSpecialKeys = vi.fn(() => undefined);
    const pty = {
      write: vi.fn(() => true),
      sendText,
      pasteText,
      sendSpecialKeys,
    } as unknown as PtyHandle;

    const result = await adapter.writeInput!(pty, content);

    expect(result).toBeUndefined();
    expect(sendText).toHaveBeenCalledWith(`\x1b[200~${content}\x1b[201~`);
    expect(pasteText).not.toHaveBeenCalled();
    expect(sendSpecialKeys).toHaveBeenCalledWith('Enter');
  });

  it('writeInput wraps bracketed paste with write when sendText is unavailable', async () => {
    const content = 'line1\nline2';
    const write = vi.fn(() => true);
    const sendSpecialKeys = vi.fn(() => true);
    const pty = {
      write,
      sendSpecialKeys,
    } as unknown as PtyHandle;

    const result = await adapter.writeInput!(pty, content);

    expect(result).toBeUndefined();
    expect(write).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledWith(`\x1b[200~${content}\x1b[201~`);
    expect(sendSpecialKeys).toHaveBeenCalledTimes(1);
    expect(sendSpecialKeys).toHaveBeenCalledWith('Enter');
  });

  it('writeInput wraps bracketed paste on raw PTY fallback', async () => {
    const content = 'line1\nline2';
    const write = vi.fn(() => true);
    const pty = { write } as unknown as PtyHandle;

    const result = await adapter.writeInput!(pty, content);

    expect(result).toBeUndefined();
    expect(write).toHaveBeenCalledTimes(2);
    expect(write).toHaveBeenNthCalledWith(1, `\x1b[200~${content}\x1b[201~`);
    expect(write).toHaveBeenNthCalledWith(2, '\r');
  });

  it('writeInput returns submitted false when paste, write, or Enter is rejected', async () => {
    await expect(adapter.writeInput!({
      write: vi.fn(() => true),
      sendText: vi.fn(() => false),
      sendSpecialKeys: vi.fn(() => true),
    } as unknown as PtyHandle, 'paste rejected')).resolves.toEqual({ submitted: false });

    await expect(adapter.writeInput!({
      write: vi.fn(() => false),
      sendSpecialKeys: vi.fn(() => true),
    } as unknown as PtyHandle, 'write rejected')).resolves.toEqual({ submitted: false });

    await expect(adapter.writeInput!({
      write: vi.fn(() => false),
    } as unknown as PtyHandle, 'raw write rejected')).resolves.toEqual({ submitted: false });

    await expect(adapter.writeInput!({
      write: vi.fn(() => true),
      sendText: vi.fn(() => true),
      sendSpecialKeys: vi.fn(() => false),
    } as unknown as PtyHandle, 'enter rejected')).resolves.toEqual({ submitted: false });
  });

  it('writeInput returns submitted false when bracketed paste send throws', async () => {
    await expect(adapter.writeInput!({
      write: vi.fn(() => true),
      sendText: vi.fn(() => { throw new Error('paste failed'); }),
      sendSpecialKeys: vi.fn(() => true),
    } as unknown as PtyHandle, 'boom')).resolves.toEqual({ submitted: false });
  });
});

describe('mir buildArgs (runner model)', () => {
  const adapter = createMirAdapter();

  it('spawns the mir-runner via node with --session-id', () => {
    const args = adapter.buildArgs({ sessionId: 'sess-mir', resume: false });
    expect(adapter.resolvedBin).toBe(process.execPath);
    expect(args[0]).toMatch(/mir-runner\.js$/);
    expect(args).toContain('--session-id');
    expect(args).toContain('sess-mir');
  });

  it('forwards bot identity + locale to the runner', () => {
    const args = adapter.buildArgs({
      sessionId: 's', resume: false, botName: 'Mir', botOpenId: 'ou_x', locale: 'zh',
    });
    expect(args).toContain('--bot-name');
    expect(args).toContain('Mir');
    expect(args).toContain('--bot-open-id');
    expect(args).toContain('ou_x');
    expect(args).toContain('--locale');
    expect(args).toContain('zh');
    expect(args).not.toContain('--no-transport');
    expect(adapter.buildArgs({ sessionId: 's', resume: false, noTransport: true })).toContain('--no-transport');
  });

  it('ignores model (mircli model is a global file, not a flag)', () => {
    const args = adapter.buildArgs({ sessionId: 's', resume: false, model: 'opus4.6' });
    expect(args).not.toContain('--model');
    expect(args).not.toContain('opus4.6');
  });

  it('passes a cliPathOverride to the runner via --mircli-bin (absolute kept as-is)', () => {
    const overridden = createMirAdapter('/opt/mircli/bin/mircli');
    const args = overridden.buildArgs({ sessionId: 's', resume: false });
    const idx = args.indexOf('--mircli-bin');
    expect(idx).toBeGreaterThanOrEqual(0);
    expect(args[idx + 1]).toBe('/opt/mircli/bin/mircli');
  });

  it('omits --mircli-bin when no cliPathOverride is configured', () => {
    const args = adapter.buildArgs({ sessionId: 's', resume: false });
    expect(args).not.toContain('--mircli-bin');
  });

  it('retains a symlinked mircli entry so --mircli-bin and sandbox exec paths stay identical', () => {
    // Same defect class as codex-app above and dsh below: mir-runner.ts spawns
    // `this.mircliBin || MIRCLI_BIN || 'mircli'` verbatim, while the file sandbox
    // authorizes only dirname(realpath(bin)) (worker.ts `execDirs`) → a raw
    // symlink path ENOENTs inside the sandbox. PR #4544 keeps the named entry
    // for spawn + executableLinks topology; grants canonicalize downstream.
    const root = mkdtempSync(join(tmpdir(), 'mircli-symlink-'));
    try {
      const realDir = join(root, 'releases', '2.0.0', 'bin');
      mkdirSync(realDir, { recursive: true });
      const realBin = join(realDir, 'mircli');
      writeFileSync(realBin, '#!/bin/sh\n', { mode: 0o755 });
      // Two hops, matching how versioned CLIs are usually installed.
      const midDir = join(root, 'current', 'bin');
      mkdirSync(midDir, { recursive: true });
      const midBin = join(midDir, 'mircli');
      symlinkSync(realBin, midBin);
      const linkDir = join(root, 'local', 'bin');
      mkdirSync(linkDir, { recursive: true });
      const linkBin = join(linkDir, 'mircli');
      symlinkSync(midBin, linkBin);

      const symlinkAdapter = createMirAdapter(linkBin);
      const canonicalReal = realpathSync(realBin);
      expect(linkBin).not.toBe(canonicalReal); // the hazard exists in this fixture

      const args = symlinkAdapter.buildArgs({ sessionId: 's', resume: false });
      const idx = args.indexOf('--mircli-bin');
      expect(idx).toBeGreaterThanOrEqual(0);
      // Entry-retaining contract (PR #4544): the named symlink entry is spawned
      // and used for link topology; the worker canonicalizes for sandbox grants.
      expect(args[idx + 1]).toBe(linkBin);
      expect(realpathSync(linkBin)).toBe(canonicalReal);
      // The argv and the declared exec entry stay identical.
      expect(symlinkAdapter.sandboxExtraExecPaths?.()).toEqual([linkBin]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('declares no sandbox exec path when there is no cliPathOverride', () => {
    // Without an override the runner resolves `mircli` from PATH *inside* the
    // sandbox, which the adapter cannot know here — so it declares nothing rather
    // than guessing. Documents the remaining gap (tracked as a follow-up): that
    // PATH entry may not be bind-mounted, and would still ENOENT.
    expect(adapter.sandboxExtraExecPaths?.()).toEqual([]);
  });

  it('has no portable copy-paste resume command (mircli owns the session store)', () => {
    expect(adapter.buildResumeCommand?.({ sessionId: 'sess-mir', cliSessionId: 'conv-abc' })).toBeNull();
  });

  it('readyPattern matches the runner prompt indicator', () => {
    expect(adapter.readyPattern?.test('› ')).toBe(true);
  });

  it('injectsSessionContext (runner injects its own context) + empty systemHints', () => {
    expect(adapter.injectsSessionContext).toBe(true);
    expect(adapter.systemHints).toEqual([]);
  });
});

describe('copilot buildArgs', () => {
  const adapter = createCopilotAdapter('/usr/bin/copilot');

  it('fresh session passes --allow-all-tools without resume flags', () => {
    const args = adapter.buildArgs({ sessionId: 'sess-cp', resume: false });
    expect(args).toContain('--allow-all-tools');
    expect(args).not.toContain('--resume');
    expect(args).not.toContain('--continue');
    expect(args).not.toContain('sess-cp');
  });

  it('resume with cliSessionId passes --resume <id>', () => {
    const args = adapter.buildArgs({
      sessionId: 'sess-cp',
      resume: true,
      resumeSessionId: 'copilot-sess-abc',
    });
    expect(args).toContain('--resume');
    const idx = args.indexOf('--resume');
    expect(args[idx + 1]).toBe('copilot-sess-abc');
  });

  it('resume without cliSessionId starts fresh (never --continue)', () => {
    // --continue would resume the globally most recent Copilot session, which
    // is shared across every botmux session of this bot — a worker restart
    // whose cliSessionId was never captured would then load a SIBLING
    // session's conversation (topic-group context leaking into a private
    // chat). Start fresh instead, matching reasonix/antigravity.
    const args = adapter.buildArgs({ sessionId: 'sess-cp', resume: true });
    expect(args).not.toContain('--continue');
    expect(args).not.toContain('--resume');
  });

  it('passes configured model with --model', () => {
    const args = adapter.buildArgs({ sessionId: 'sess-cp', resume: false, model: 'gpt-5' });
    const idx = args.indexOf('--model');
    expect(idx).toBeGreaterThanOrEqual(0);
    expect(args[idx + 1]).toBe('gpt-5');
  });

  it('does not bake initialPrompt into args', () => {
    const args = adapter.buildArgs({ sessionId: 'sess-cp', resume: false, initialPrompt: 'hello copilot' });
    expect(args).not.toContain('hello copilot');
    expect(adapter.passesInitialPromptViaArgs).toBeFalsy();
  });

  it('surfaces curated model choices for setup', () => {
    expect(adapter.modelChoices).toContain('claude-sonnet-4');
    expect(adapter.modelChoices).toContain('gpt-5');
  });
});

describe('cursor buildArgs', () => {
  const adapter = createCursorAdapter('/usr/bin/cursor-agent');

  it('fresh session passes trust/force/model flags without resume flags', () => {
    const args = adapter.buildArgs({
      sessionId: 'sess-cursor',
      resume: false,
      initialPrompt: 'first Lark turn',
      model: 'gpt-5',
    });
    expect(args).toContain('--trust');
    expect(args).toContain('--force');
    expect(args).toContain('--model');
    expect(args).toContain('gpt-5');
    expect(args.at(-1)).toBe('first Lark turn');
    expect(args).not.toContain('--resume');
    expect(args).not.toContain('--continue');
  });

  it('resume with persisted Cursor chatId passes --resume <chatId>', () => {
    const chatId = 'c8c78608-0eef-4930-8007-c41ba71ba05d';
    const args = adapter.buildArgs({
      sessionId: 'sess-cursor',
      resume: true,
      resumeSessionId: chatId,
      initialPrompt: 'resume turn',
    });
    expect(args).toContain('--trust');
    expect(args).toContain('--resume');
    const idx = args.indexOf('--resume');
    expect(args[idx + 1]).toBe(chatId);
    expect(args.at(-1)).toBe('resume turn');
    expect(args).not.toContain('--continue');
  });

  it('resume without a persisted chatId starts fresh (never --continue)', () => {
    // --continue (= --resume=-1) would resume the globally most recent Cursor
    // chat, which is shared across every botmux session of this bot — a worker
    // restart whose cliSessionId was never captured would then load a SIBLING
    // session's conversation (topic-group context leaking into a private
    // chat). Start fresh instead, matching reasonix/antigravity.
    const args = adapter.buildArgs({ sessionId: 'sess-cursor', resume: true });
    expect(args).toContain('--trust');
    expect(args).not.toContain('--continue');
    expect(args).not.toContain('--resume');
  });

  // The workspace-trust dialog is a startup gate, not an approval flow: a
  // headless spawn can never answer it, and the injected first prompt would
  // answer it by accident (`a` trusts, `q` quits). So --trust must survive
  // disableCliBypass while --force is dropped.
  it('disableCliBypass drops --force but keeps --trust', () => {
    const args = adapter.buildArgs({ sessionId: 'sess-cursor', resume: false, disableCliBypass: true });
    expect(args).toContain('--trust');
    expect(args).not.toContain('--force');
  });

  it('delivers the opening prompt through argv and enables post-ready type-ahead', () => {
    expect(adapter.passesInitialPromptViaArgs).toBe(true);
    // Lark-sized opening prompts (10–19 KB) stay on argv; the budget itself
    // is covered in initial-prompt-arg-limit.test.ts. Longer ones defer until
    // readyPattern.
    expect(adapter.maxInitialPromptArgBytes).toBeGreaterThan(19_000);
    expect(adapter.readyPattern?.test('  → Plan, search, build anything')).toBe(true);
    expect(adapter.deferFirstPromptTimeoutUntilReady).toBe(true);
    expect(adapter.supportsTypeAhead).toBe(true);
  });

  it('readyPattern matches BOTH the empty-session and post-turn composer placeholders', () => {
    // Cursor Agent 2026.08.11 renders `sessionEmpty ? "Plan, search, build
    // anything" : "Add a follow-up"` and never reverts. The worker resets the
    // IdleDetector (clearing readySeen) before every write, and quiescence-idle
    // is suppressed until readyPattern is seen again — so if the pattern only
    // matched the empty-session placeholder, turn 2+ would never re-seed ready
    // and the CLI would be stuck reporting "working" forever. Both must match.
    expect(adapter.readyPattern?.test('  → Plan, search, build anything')).toBe(true);
    expect(adapter.readyPattern?.test('  → Add a follow-up')).toBe(true);
    // Guard against over-broad matching: the arrow-prefixed composer glyph is
    // required, so unrelated screen text with the phrase must not false-match.
    expect(adapter.readyPattern?.test('Plan, search, build anything')).toBe(false);
  });

  it('recognizes the Agent Local composer before, during, and after a turn', () => {
    const empty = '  > Plan, search, build anything';
    const busy = '  > Add a follow-up    ctrl+c to stop';
    const busyAnsi = ' \u001b[48;5;233m \u001b[2m> \u001b[22m\u001b[7mA\u001b[27m\u001b[2mdd a follow-up\u001b[22m    \u001b[2mctrl+c to stop\u001b[22m \u001b[49m\r\n';
    const idle = '  > Add a follow-up  \r\n';

    expect(adapter.readyPattern?.test(`Cursor Agent (local-agent)\n${empty}`)).toBe(true);
    expect(adapter.readyPattern?.test(idle)).toBe(true);
    expect(adapter.readyPattern?.test(busy)).toBe(true);
    expect(adapter.readyPattern?.test('Example: > Add a follow-up')).toBe(false);
    expect(adapter.readyPattern?.test('> Add a follow-up before noon')).toBe(false);
    expect(adapter.readyPattern?.test('>\nAdd a follow-up')).toBe(false);
    expect(adapter.busyPattern?.test(busy)).toBe(true);
    expect(adapter.busyPattern?.test('> press ctrl+c to stop')).toBe(false);
    expect(adapter.screenShowsNoPendingInput?.('> press Escape    ctrl+c to stop\n  → Add a follow-up')).toBe(true);
    expect(adapter.busyPattern?.test('> \npress ctrl+c to stop')).toBe(false);
    expect(adapter.screenHoldsSubmittedInput?.(busyAnsi)).toBe(true);
    expect(adapter.screenShowsNoPendingInput?.(busyAnsi)).toBe(false);
    expect(adapter.screenShowsNoPendingInput?.(idle)).toBe(true);
    expect(adapter.screenShowsNoPendingInput?.(`${idle}\n  > half-typed draft`)).toBe(false);
    expect(adapter.screenHoldsSubmittedInput?.(`${busy}\r\n${idle}`)).toBe(false);
    expect(adapter.screenShowsNoPendingInput?.(`${busy}\r\n${idle}`)).toBe(true);
    expect(adapter.screenHoldsSubmittedInput?.(`${idle}\r\n${busy}`)).toBe(true);
  });

  it.each(['→', '>'])('recognizes the Cursor composer while a plan is available for review (%s)', glyph => {
    const placeholder = `  ${glyph} Add a follow-up — /plan to review and build`;
    expect(adapter.readyPattern?.test(placeholder)).toBe(true);
    expect(adapter.readyPattern?.test(`${placeholder}    ctrl+c to stop`)).toBe(true);
    expect(adapter.screenShowsNoPendingInput?.(placeholder)).toBe(true);
  });

  it('finds the Agent Local composer and queue above tmux viewport padding', () => {
    const paddedViewport = (rows: string[]) => [
      ...Array.from({ length: 19 }, (_, index) => `Earlier output ${index}`),
      ...rows,
      '  gateway-model',
      ...Array<string>(16).fill('\u001b[49m    '),
    ].join('\r\n');
    const idle = '  > Add a follow-up';
    const busy = `${idle}    ctrl+c to stop`;
    const queued = ['  ┌─ follow-ups ────┐', '  │ Next request    │', '  └────────────────┘', idle];

    expect(adapter.screenHoldsSubmittedInput?.(paddedViewport([busy]))).toBe(true);
    expect(adapter.screenHoldsSubmittedInput?.(paddedViewport(queued))).toBe(true);
    expect(adapter.screenShowsNoPendingInput?.(paddedViewport(queued))).toBe(false);
    expect(adapter.screenShowsNoPendingInput?.(paddedViewport([idle]))).toBe(true);
    expect(adapter.busyPattern?.test(busyProbeRegion(paddedViewport([busy]), 'cursor'))).toBe(true);
    expect(adapter.busyPattern?.test(busyProbeRegion(paddedViewport([busy]), 'codex'))).toBe(false);
  });

  it('keeps an Agent Local draft starting with the placeholder pending', () => {
    const placeholder = '  > Add a follow-up';
    const draft = `${placeholder} before noon`;
    const parked = '  ┌─ follow-ups ────┐\n  │ enter steer    │\n  └────────────────┘\n';

    expect(adapter.screenShowsNoPendingInput?.(placeholder)).toBe(true);
    expect(adapter.screenShowsNoPendingInput?.(`${placeholder}\n${draft}`)).toBe(false);
    expect(adapter.screenShowsNoPendingInput?.('  > quote → Add a follow-up')).toBe(false);
    expect(adapter.screenShowsNoPendingInput?.(`  → existing draft\n${placeholder}`)).toBe(false);
    expect(adapter.screenShowsNoPendingInput?.('  → Add a follow-up\n  > interrupted draft')).toBe(false);
    expect(cursorStopLeftParkedFollowUp(`${parked}${placeholder}`)).toBe(true);
    expect(cursorStopLeftParkedFollowUp(`Example: enter steer\n${placeholder}`)).toBe(false);
    expect(cursorStopLeftParkedFollowUp(`${parked}${placeholder}\n${draft}`)).toBe(false);
    expect(cursorStopLeftParkedFollowUp(`  → Add a follow-up\n${parked}${draft}`)).toBe(false);
  });

  it('detects active composer busy state and follow-ups queue without matching scrollback prose', () => {
    const busyAnsi = [
      '  I inspected /ctrl+c to stop/i in cursor.ts',
      '\u001b[0m\u001b[39m\u001b[49m \u001b[33m┌─ follow-ups ────┐',
      '\u001b[39m \u001b[33m│ \u001b[2m\u001b[39m○ Next follow-up    \u001b[0m\u001b[33m\u001b[49m │',
      '\u001b[39m \u001b[33m│ \u001b[2m\u001b[39menter steer · ↑ select/edit · esc cancel    \u001b[0m\u001b[33m\u001b[49m │',
      '\u001b[39m \u001b[33m└────┘',
      '\u001b[49m \u001b[48;5;233m \u001b[2m→ \u001b[0;7m\u001b[39m\u001b[48;5;233mA\u001b[0;2m\u001b[39m\u001b[48;5;233mdd a follow-up\u001b[0m\u001b[39m\u001b[48;5;233m    \u001b[2mctrl+c to stop\u001b[0m',
    ].join('\n');
    const parkedOnly = [
      ' ┌─ follow-ups ────┐',
      ' │ ○ Parked follow-up │',
      ' └──────────────────┘',
      '  → Add a follow-up',
    ].join('\n');
    const idleWithProse = [
      '  Note: press ctrl+c to stop a running command.',
      '  → Add a follow-up',
      '  Gemini 4 Carbon High · 12.9%',
    ].join('\n');
    const draftWithQuotedPlaceholder = [
      '  Quoted: → Add a follow-up',
      '  → half-typed draft',
    ].join('\n');

    expect(adapter.busyPattern?.test('  → Add a follow-up    ctrl+c to stop')).toBe(true);
    expect(adapter.busyPattern?.test(idleWithProse)).toBe(false);

    expect(adapter.screenHoldsSubmittedInput?.(busyAnsi)).toBe(true);
    expect(adapter.screenHoldsSubmittedInput?.(parkedOnly)).toBe(true);
    expect(adapter.screenHoldsSubmittedInput?.(idleWithProse)).toBe(false);

    expect(adapter.screenShowsNoPendingInput?.(idleWithProse)).toBe(true);
    expect(adapter.screenShowsNoPendingInput?.(busyAnsi)).toBe(false);
    expect(adapter.screenShowsNoPendingInput?.(parkedOnly)).toBe(false);
    expect(adapter.screenShowsNoPendingInput?.(draftWithQuotedPlaceholder)).toBe(false);
    expect(adapter.screenShowsNoPendingInput?.('  Loading workspace...')).toBe(false);
  });

  it('injects built-in plugin-dir by default and supports session-scoped skillPluginDir', () => {
    const args = adapter.buildArgs({
      sessionId: 'sess-cursor',
      resume: false,
      skillPluginDir: '/tmp/runtime-skills/sess-cursor/claude-plugin',
    });
    expect(args).toContain('--plugin-dir');
    const pluginIndices = args.flatMap((arg, i) => (arg === '--plugin-dir' ? [i] : []));
    expect(pluginIndices.length).toBe(2);
    expect(args[pluginIndices[0] + 1]).toBe(CURSOR_PLUGIN_DIR);
    expect(args[pluginIndices[1] + 1]).toBe('/tmp/runtime-skills/sess-cursor/claude-plugin');
  });

  it('omits --plugin-dir when promptInjection is none', () => {
    const args = adapter.buildArgs({
      sessionId: 'sess-cursor',
      resume: false,
      skillPluginDir: '/tmp/runtime-skills/sess-cursor/claude-plugin',
      promptInjection: 'none',
    });
    expect(args).not.toContain('--plugin-dir');
  });

  it('declares dynamic pluginDir and claude-plugin skillDelivery capabilities alongside a discoverable skillsDir', () => {
    expect(adapter.pluginDir).toBe(CURSOR_PLUGIN_DIR);
    expect(adapter.skillsDir).toBe('~/.cursor/skills');
    expect(adapter.skillDelivery).toEqual({
      nativeKind: 'claude-plugin',
      supportsScopedSession: true,
      supportsExclusive: false,
    });
  });
});

describe('genius buildArgs', () => {
  const adapter = createGeniusAdapter('/usr/bin/genius');

  it('fresh session passes --session-id and bypasses routine approvals', () => {
    const args = adapter.buildArgs({ sessionId: 'sess-genius', resume: false });
    expect(args).toContain('--session-id');
    expect(args).toContain('sess-genius');
    expect(args).toContain('--dangerously-skip-permissions');
    const settings = JSON.parse(args[args.indexOf('--settings') + 1]);
    expect(settings.skipDangerousModePermissionPrompt).toBe(true);
    expect(settings.permissions.defaultMode).toBe('bypassPermissions');
    expect(args).not.toContain('--resume');
  });

  it('pre-authorizes botmux send when CLI bypass is disabled', () => {
    const args = adapter.buildArgs({ sessionId: 'sess-genius', resume: false, disableCliBypass: true });
    expect(args).toContain('--permission-mode');
    expect(args[args.indexOf('--permission-mode') + 1]).toBe('default');
    expect(args).toContain('--allowedTools');
    expect(args[args.indexOf('--allowedTools') + 1]).toBe('Bash(botmux send:*)');
    expect(args).not.toContain('--dangerously-skip-permissions');
    expect(args).not.toContain('--allow-dangerously-skip-permissions');
    expect(args).not.toContain('--settings');
  });

  it('resume session passes --resume', () => {
    const args = adapter.buildArgs({ sessionId: 'sess-genius', resume: true, resumeSessionId: 'cli-genius' });
    expect(args).toContain('--resume');
    expect(args).toContain('cli-genius');
    expect(args).not.toContain('--session-id');
  });

  it('exposes ~/.genius as a Claude-family transcript root for bridge fallback', () => {
    expect(adapter.claudeDataDir).toBe(join(homedir(), '.genius'));
    expect(adapter.claudeStateJsonPath).toBe(join(homedir(), '.genius', '.claude.json'));
  });

  it('supports type-ahead after the first prompt has booted', () => {
    expect(adapter.supportsTypeAhead).toBe(true);
  });

  it('injects botmux guidance via append-system-prompt', () => {
    const args = adapter.buildArgs({ sessionId: 'sess-genius', resume: false });
    const idx = args.indexOf('--append-system-prompt');
    expect(idx).toBeGreaterThanOrEqual(0);
    expect(args[idx + 1]).toContain('botmux send');
  });
});

describe('opencode buildArgs', () => {
  const adapter = createOpenCodeAdapter('/usr/bin/opencode');

  it('keeps the whole opencode data dir real in the sandbox (SQLite needs fcntl locks the home overlay lacks)', () => {
    // Not just auth.json: opencode's global opencode.db (WAL) lives here and
    // can't lock on the overlayfs home — same failure mode as codex. (The
    // config dir next to it is covered in fs-policy.test.ts.)
    expect(adapter.authPaths).toContain('~/.local/share/opencode');
  });

  it('returns empty args for basic case', () => {
    const args = adapter.buildArgs({ sessionId: 'sess-6', resume: false });
    expect(args).toEqual([]);
  });

  it('passes --auto when the probed CLI version accepts it (>= 1.17.12)', () => {
    // V1 的默认 ask（external_directory / .env）在托管态没人看得见，turn 会
    // 静默卡在原生弹窗上；--auto 是 opencode 1.17.12 才加的。
    for (const cliVersion of ['1.17.12', '1.17.13', '1.19.1', 'v1.18.32', '2.1.4']) {
      const args = adapter.buildArgs({ sessionId: 'sess-6', resume: false, cliVersion });
      expect(args).toEqual(['--auto']);
    }
  });

  it('omits --auto on versions that predate the flag (help-and-exit would crash-loop)', () => {
    // adapter 注释里的实测基线就是 1.17.11 —— 传未知 flag 会打帮助退出 1，
    // 再被 daemon 的自动重启放大成 crash-loop。
    for (const cliVersion of ['1.17.11', '1.17.8', '1.16.0', '1.4.1', '1.0.0']) {
      const args = adapter.buildArgs({ sessionId: 'sess-6', resume: false, cliVersion });
      expect(args).toEqual([]);
    }
  });

  it('omits --auto when the version was never probed', () => {
    for (const cliVersion of [undefined, '', 'unknown']) {
      const args = adapter.buildArgs({ sessionId: 'sess-6', resume: false, cliVersion });
      expect(args).toEqual([]);
    }
  });

  it('omits --auto when disableCliBypass is set even on a new version', () => {
    const args = adapter.buildArgs({ sessionId: 'sess-6', resume: false, cliVersion: '1.19.1', disableCliBypass: true });
    expect(args).toEqual([]);
  });

  it('only reports a known unsupported version on the current launch', () => {
    const launch = { sessionId: 'sess-6', resume: false };
    for (const opts of [{ cliVersion: 'unknown' }, {}, { cliVersion: '1.17.11', disableCliBypass: true }, { cliVersion: '1.17.12' }]) {
      adapter.buildArgs({ ...launch, cliVersion: '1.17.11' });
      expect(adapter.launchNotice?.()).toEqual({
        kind: 'opencode_auto_needs_newer_cli', flag: '--auto', version: '1.17.11', minVersion: '1.17.12',
      });
      adapter.buildArgs({ ...launch, ...opts });
      expect(adapter.launchNotice?.()).toBeUndefined();
    }
  });

  it('resolves a gated option only on a launch that actually injects it', () => {
    const args = adapter.buildArgs({ sessionId: 'sess-6', resume: false, cliVersion: '1.17.12' });
    expect(args).toContain('--auto');
    expect(adapter.launchResolution?.()).toEqual({
      kind: 'opencode_auto_needs_newer_cli', flag: '--auto', version: '1.17.12',
    });
    for (const opts of [
      { cliVersion: 'unknown' }, {},
      { cliVersion: '1.17.11' },
      { cliVersion: '1.17.12', disableCliBypass: true },
    ]) {
      adapter.buildArgs({ sessionId: 'sess-6', resume: false, ...opts });
      expect(adapter.launchResolution?.()).toBeUndefined();
    }
  });

  it('mimo (same adapter family) never gets --auto: it has no such flag', () => {
    const mimo = createMiMoCodeAdapter('/usr/bin/mimo');
    expect(mimo.buildArgs({ sessionId: 'sess-6', resume: false, cliVersion: '2.1.4' })).toEqual(['--trust']);
  });

  it('passes initialPrompt via --prompt flag', () => {
    const args = adapter.buildArgs({ sessionId: 'sess-6', resume: false, initialPrompt: 'hello world' });
    expect(args).toContain('--prompt');
    const idx = args.indexOf('--prompt');
    expect(args[idx + 1]).toBe('hello world');
  });

  it('passes configured model with --model', () => {
    const args = adapter.buildArgs({ sessionId: 'sess-6', resume: false, model: 'anthropic/claude-sonnet-4.5' });
    const idx = args.indexOf('--model');
    expect(idx).toBeGreaterThanOrEqual(0);
    expect(args[idx + 1]).toBe('anthropic/claude-sonnet-4.5');
  });

  it('passesInitialPromptViaArgs is true', () => {
    expect(adapter.passesInitialPromptViaArgs).toBe(true);
  });

  it('declares the retained maxInitialPromptArgBytes budget', () => {
    // OpenCode bakes the full first-round prompt into `--prompt <content>`.
    // Keep the historical byte budget so short prompts retain --prompt while
    // over-budget prompts retain the post-start input queue.
    expect(adapter.maxInitialPromptArgBytes).toBe(8192);
  });

  it('exposes paste-line raw command delivery capability', () => {
    const rawAdapter = createOpenCodeAdapter('/bin/opencode');

    expect(rawAdapter.rawCommandInputMode).toBe('paste-line');
    expect(rawAdapter.rawCommandSettleMs).toEqual(expect.any(Number));
    expect(Number.isFinite(rawAdapter.rawCommandSettleMs)).toBe(true);
    expect(rawAdapter.rawCommandSettleMs).toBeGreaterThan(0);
  });

  it('does not include session id or resume', () => {
    const args = adapter.buildArgs({ sessionId: 'sess-6', resume: true });
    expect(args).not.toContain('sess-6');
    expect(args).not.toContain('--resume');
  });
});

// Resolve the unprivileged `nobody` uid directly from /etc/passwd. The file
// mocks node:child_process (spawnSync is stubbed), so shelling out via `id`
// would silently yield uid 0 in this suite.
function nobodyUid(): number | undefined {
  try {
    const line = readFileSync('/etc/passwd', 'utf8').split('\n').find(l => l.startsWith('nobody:'));
    const uid = Number(line?.split(':')[2]);
    return Number.isInteger(uid) && uid > 0 ? uid : undefined;
  } catch {
    return undefined;
  }
}

interface PiMountedHomeLayout {
  volumeRoot: string;
  userHome: string;
  botmuxHome: string;
  dataDir: string;
  primaryExtDir: string;
  fallbackExtDir: string;
  runtimeRoot: string;
  privateBase: string;
  privateExtDir: string;
}

/** Run a real materialization against a synthetic mounted-home tree. All writes
 *  stay inside the test data fence; HOME/SESSION_DATA_DIR/XDG_RUNTIME_DIR are
 *  always restored. */
function withPiMountedHome(
  prefix: string,
  run: (layout: PiMountedHomeLayout) => void,
  homeRelativePath = join('home', 'alice'),
): void {
  const fence = process.env.__TEST_DATA_DIR_FENCE;
  expect(fence).toBeTruthy();
  const volumeRoot = mkdtempSync(join(fence!, prefix));
  chmodSync(volumeRoot, 0o755);
  const runtimeRoot = mkdtempSync(join(fence!, 'pi-private-runtime-'));
  chmodSync(runtimeRoot, 0o700);
  const privateBase = join(runtimeRoot, 'botmux');
  const userHome = join(volumeRoot, homeRelativePath);
  const botmuxHome = join(userHome, '.botmux');
  const dataDir = join(botmuxHome, 'data');
  mkdirSync(userHome, { recursive: true, mode: 0o755 });
  const previousHome = process.env.HOME;
  const previousDataDir = process.env.SESSION_DATA_DIR;
  const previousRuntimeDir = process.env.XDG_RUNTIME_DIR;
  process.env.HOME = userHome;
  process.env.SESSION_DATA_DIR = dataDir;
  process.env.XDG_RUNTIME_DIR = runtimeRoot;
  try {
    run({
      volumeRoot,
      userHome,
      botmuxHome,
      dataDir,
      primaryExtDir: join(botmuxHome, 'pi-skills', 'extensions'),
      fallbackExtDir: join(dataDir, 'pi-skills', 'extensions'),
      runtimeRoot,
      privateBase,
      privateExtDir: join(privateBase, 'pi-skills', 'extensions'),
    });
  } finally {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousDataDir === undefined) delete process.env.SESSION_DATA_DIR;
    else process.env.SESSION_DATA_DIR = previousDataDir;
    if (previousRuntimeDir === undefined) delete process.env.XDG_RUNTIME_DIR;
    else process.env.XDG_RUNTIME_DIR = previousRuntimeDir;
    rmSync(volumeRoot, { recursive: true, force: true });
    rmSync(runtimeRoot, { recursive: true, force: true });
  }
}

/** Simulate uid/type/mode on the synthetic tree without requiring chown(2), so
 *  the security cases run as an unprivileged CI user too. The test fence itself
 *  normally lives below sticky /tmp; ancestors above the synthetic volume are
 *  presented as ordinary non-writable system dirs to avoid testing the fence. */
function mountedHomeLstat(
  volumeRoot: string,
  overrides: {
    foreignOwners?: readonly string[];
    symlinks?: readonly string[];
    groupOtherWritable?: readonly string[];
  } = {},
): (path: string) => Stats {
  const systemAncestors = new Set<string>();
  for (let cur = dirname(resolve(volumeRoot)); ; cur = dirname(cur)) {
    systemAncestors.add(cur);
    if (dirname(cur) === cur) break;
  }
  const foreignOwners = new Set((overrides.foreignOwners ?? []).map(p => resolve(p)));
  const symlinks = new Set((overrides.symlinks ?? []).map(p => resolve(p)));
  const writable = new Set((overrides.groupOtherWritable ?? []).map(p => resolve(p)));
  const foreignUid = effectiveProcessUid() === 65534 ? 65533 : 65534;
  return (path: string): Stats => {
    const st = lstatSync(path);
    const key = resolve(path);
    if (systemAncestors.has(key)) st.mode &= ~(0o1000 | 0o022);
    if (foreignOwners.has(key)) st.uid = foreignUid;
    if (writable.has(key)) st.mode |= 0o022;
    if (symlinks.has(key)) {
      st.isSymbolicLink = () => true;
      st.isDirectory = () => false;
      st.isFile = () => false;
    }
    return st;
  };
}

describe('pi buildArgs', () => {
  const adapter = createPiAdapter('/usr/bin/pi');

  it('launches Pi native TUI with session id, no --tools restriction (keeps MCP usable)', () => {
    const args = adapter.buildArgs({ sessionId: 'sess-pi', resume: false, initialPrompt: 'hello pi' });
    expect(adapter.resolvedBin).toBe('/usr/bin/pi');
    expect(args).toContain('--session-id');
    expect(args[args.indexOf('--session-id') + 1]).toBe('sess-pi');
    // Pi must NOT receive a --tools allowlist: pinning the built-in tools shadows
    // MCP tools. Let Pi use its default tool set so MCP servers stay usable.
    expect(args).not.toContain('--tools');
    expect(args.at(-1)).toBe('hello pi');
    expect(adapter.passesInitialPromptViaArgs).toBe(true);
    expect(adapter.maxInitialPromptArgBytes).toBeUndefined();
    expect(adapter.altScreen).toBe(true);
  });

  it('passes botmux native titles through Pi launch-time --name', () => {
    const args = adapter.buildArgs({
      sessionId: 'sess-pi',
      resume: false,
      nativeSessionTitle: '  [BotMux·Lark] Fix login flow  ',
      initialPrompt: 'hello pi',
    });
    const nameIdx = args.indexOf('--name');
    expect(nameIdx).toBeGreaterThanOrEqual(0);
    expect(args[nameIdx + 1]).toBe('[BotMux·Lark] Fix login flow');
    expect(args.at(-1)).toBe('hello pi');
    expect(adapter.buildSessionRenameCommand?.('Renamed in Botmux')).toBe('/name Renamed in Botmux');
  });

  it('does not pass --name on resume, so a restart cannot overwrite a renamed Pi session', () => {
    const args = adapter.buildArgs({
      sessionId: 'sess-pi',
      resume: true,
      nativeSessionTitle: 'Original title',
      initialPrompt: 'hello pi',
    });
    expect(args).not.toContain('--name');
    expect(args).toContain('--session-id');
  });

  it('keeps the own-dir --session-dir in scratchMode so cold resume finds existing history', () => {
    const sid = '12345678-1234-4123-8123-123456789abc';
    const ownDir = join(homedir(), '.pi', 'agent', 'sessions', 'botmux', sid);
    mkdirSync(ownDir, { recursive: true });
    writeFileSync(
      join(ownDir, `2026-12-16T00-00-00-000Z_${sid}.jsonl`),
      JSON.stringify({ type: 'session', version: 3, id: sid, cwd: '/tmp' }) + '\n',
    );
    try {
      for (const scratchMode of [false, true]) {
        const args = adapter.buildArgs({ sessionId: sid, resume: true, scratchMode });
        const dirIdx = args.indexOf('--session-dir');
        expect(dirIdx).toBeGreaterThanOrEqual(0);
        expect(args[dirIdx + 1]).toBe(ownDir);
      }
    } finally {
      rmSync(ownDir, { recursive: true, force: true });
    }
  });

  it('loads the turn-boundary extension on every spawn so mid-turn retries are not read as failures', () => {
    // Pi's `stopReason:"error"` is per-REQUEST and its loop retries inside the
    // same turn, so the transcript alone cannot say when a turn ended. The
    // reader depends on the boundary marker this extension appends — if the
    // flag stops being passed, `pi-transcript` silently falls back to its
    // timeout backstop and every transient blip becomes a late failure card.
    // Asserted here (not only in the reader's own tests) because the policy
    // being right is worthless if the wiring that feeds it is missing.
    const args = adapter.buildArgs({ sessionId: 'sess-pi', resume: false });
    const flagIdx = args.indexOf('--extension');
    expect(flagIdx).toBeGreaterThanOrEqual(0);
    expect(args[flagIdx + 1]).toMatch(/pi-turn-boundary-extension\.(?:[cm]?js|ts)$/);
    // Absolute: Pi resolves a relative --extension against ITS cwd, which is
    // the user's workspace, not ours.
    expect(isAbsolute(args[flagIdx + 1])).toBe(true);
    // …and the path must really be there. Pi treats an unloadable extension as
    // FATAL (exit 1), so a path we cannot back with a file would kill every Pi
    // session instead of merely losing the marker.
    expect(existsSync(args[flagIdx + 1])).toBe(true);
  });

  it('omits --extension rather than handing Pi a path that does not exist', () => {
    // The compiled binary is the real case: its module graph lives in the
    // virtual `/$bunfs/` root, so both `__dirname`-derived candidates resolve
    // to paths that exist only inside that process. Measured directly against
    // Pi 0.84.4: a missing `--extension` target aborts startup with
    // `Failed to load extension … Extension path does not exist` and exit 1.
    // Losing the boundary marker costs the reader's timeout backstop; a dead
    // Pi costs the whole session — so this must fail OPEN.
    expect(piTurnBoundaryExtensionPath()).toBeTruthy();
    const args = buildPiArgs({ sessionId: 'sess-pi', turnBoundaryExtension: undefined });
    expect(args).not.toContain('--extension');
    expect(args).toEqual(['--session-id', 'sess-pi']);
  });

  it('materializes the extension to a content-hashed file under the env-derived botmux home', () => {
    // 写入根必须落在本文件的测试围栏里（SESSION_DATA_DIR 指向围栏 data 时，
    // piBotmuxHomeDir 取其父目录）。
    const fence = process.env.__TEST_DATA_DIR_FENCE;
    expect(fence).toBeTruthy();
    const extPath = materializePiTurnBoundaryExtension();
    expect(extPath).toBeTruthy();
    expect(existsSync(extPath!)).toBe(true);
    expect(isInsideDir(extPath!, fence!)).toBe(true);
    expect(extPath!.endsWith(piTurnBoundaryExtensionFileName())).toBe(true);
    expect(readFileSync(extPath!, 'utf8')).toBe(PI_TURN_BOUNDARY_EXTENSION_SOURCE);
  });

  it('names materialized files by content hash so concurrent versions do not overwrite each other', () => {
    const nameA = piTurnBoundaryExtensionFileName('source-a');
    const nameB = piTurnBoundaryExtensionFileName('source-b');
    expect(nameA).toMatch(/^pi-turn-boundary-extension\.[0-9a-f]+\.js$/);
    expect(nameA).not.toBe(nameB);
    // Same content → same immutable file name.
    expect(piTurnBoundaryExtensionFileName('source-a')).toBe(nameA);
    expect(piTurnBoundaryExtensionFileName(PI_TURN_BOUNDARY_EXTENSION_SOURCE))
      .toBe(piTurnBoundaryExtensionFileName());
  });

  it('skips sibling probes and materializes a real hashed file instead of a /$bunfs path when compiled', () => {
    // Bun 1.5.0 compiled binaries inline the module graph under `/$bunfs/`:
    // existsSync succeeds on the virtual sibling, but the external pi child
    // cannot see it (`Failed to load extension … Extension path does not
    // exist`, exit 1). The compiled form must skip the sibling probe and hand
    // pi the materialized real file instead.
    const realArgv1 = process.argv[1];
    const prevDataDir = process.env.SESSION_DATA_DIR;
    delete process.env.SESSION_DATA_DIR; // fall back to the HOME-derived default ~/.botmux
    process.argv[1] = '/$bunfs/root/cli.js';
    try {
      const extPath = piTurnBoundaryExtensionPath();
      expect(extPath).toBeTruthy();
      expect(extPath).not.toContain('$bunfs');
      expect(isAbsolute(extPath!)).toBe(true);
      expect(extPath).toBe(join(PI_PLUGIN_DIR, 'extensions', piTurnBoundaryExtensionFileName()));
      expect(existsSync(extPath!)).toBe(true);
    } finally {
      process.argv[1] = realArgv1;
      if (prevDataDir === undefined) delete process.env.SESSION_DATA_DIR;
      else process.env.SESSION_DATA_DIR = prevDataDir;
    }
  });

  it.each(['linux', 'darwin'] as const)(
    'materializes under the custom data root the sandbox policy grants (%s)',
    platform => {
      // A custom session.dataDir makes the worker's botmuxHome the PARENT of
      // SESSION_DATA_DIR; the policy then grants `<botmuxHome>/pi-skills`, not
      // the hard-coded HOME `~/.botmux/pi-skills`. The extension must follow
      // that root or the sandbox denies the read and pi exits 1.
      const fence = process.env.__TEST_DATA_DIR_FENCE;
      expect(fence).toBeTruthy();
      const customRoot = mkdtempSync(join(fence!, 'pi-custom-root-'));
      const dataDir = join(customRoot, 'data');
      const prevDataDir = process.env.SESSION_DATA_DIR;
      const realArgv1 = process.argv[1];
      process.env.SESSION_DATA_DIR = dataDir;
      process.argv[1] = '/$bunfs/root/cli.js'; // force the compiled/materialize branch
      try {
        expect(piBotmuxHomeDir()).toBe(customRoot);
        const extPath = piTurnBoundaryExtensionPath();
        expect(extPath).toBe(join(customRoot, 'pi-skills', 'extensions', piTurnBoundaryExtensionFileName()));
        expect(existsSync(extPath!)).toBe(true);

        const policy = buildFsPolicy({
          platform,
          homeDir: customRoot,
          osUserHomeDir: customRoot,
          botmuxHome: customRoot,
          defaultBotmuxHome: dirname(PI_PLUGIN_DIR),
          sessionDataDir: dataDir,
          sessionId: 'sess-pi-custom',
          workingDir: join(fence!, 'pi-custom-proj'),
          currentAppId: 'cli_self',
          botHome: join(customRoot, 'bots', 'cli_self'),
          cliId: 'pi',
        } as Parameters<typeof buildFsPolicy>[0]);
        expect(accessForPath(policy.rules, extPath!).access).toBe('readOnly');
        // The legacy hard-coded HOME location is not granted under the custom root.
        const legacyPath = join(dirname(PI_PLUGIN_DIR), 'pi-skills', 'extensions', 'pi-turn-boundary-extension.js');
        expect(accessForPath(policy.rules, legacyPath).access).toBe('deny');
      } finally {
        process.argv[1] = realArgv1;
        if (prevDataDir === undefined) delete process.env.SESSION_DATA_DIR;
        else process.env.SESSION_DATA_DIR = prevDataDir;
        rmSync(customRoot, { recursive: true, force: true });
      }
    },
  );

  it('anchors a relative SESSION_DATA_DIR to an absolute path visible from another cwd', () => {
    const fence = process.env.__TEST_DATA_DIR_FENCE;
    expect(fence).toBeTruthy();
    const workCwd = mkdtempSync(join(fence!, 'pi-rel-cwd-'));
    const prevCwd = process.cwd();
    const prevDataDir = process.env.SESSION_DATA_DIR;
    process.chdir(workCwd);
    process.env.SESSION_DATA_DIR = 'relative-data/data';
    try {
      // The root helper mirrors the worker's `dirname(SESSION_DATA_DIR)` on the
      // RAW value (no pre-resolve), so trailing-dot inputs stay in policy sync.
      expect(piBotmuxHomeDir({ SESSION_DATA_DIR: 'relative-data/data' })).toBe('relative-data');
      expect(piBotmuxHomeDir({ SESSION_DATA_DIR: '/root/data/.' })).toBe('/root/data');
      const extPath = materializePiTurnBoundaryExtension();
      expect(extPath).toBeTruthy();
      expect(isAbsolute(extPath!)).toBe(true);
      expect(extPath).toContain(join('relative-data', 'pi-skills', 'extensions'));
      // The pi child runs with a different cwd: an absolute path still resolves.
      process.chdir(fence!);
      expect(existsSync(extPath!)).toBe(true);
      expect(readFileSync(extPath!, 'utf8')).toBe(PI_TURN_BOUNDARY_EXTENSION_SOURCE);
    } finally {
      process.chdir(prevCwd);
      if (prevDataDir === undefined) delete process.env.SESSION_DATA_DIR;
      else process.env.SESSION_DATA_DIR = prevDataDir;
      rmSync(workCwd, { recursive: true, force: true });
    }
  });

  it('returns the canonical realpath namespace when the data root is a symlink', () => {
    const fence = process.env.__TEST_DATA_DIR_FENCE;
    expect(fence).toBeTruthy();
    const realRoot = mkdtempSync(join(fence!, 'pi-symlink-real-'));
    const aliasRoot = join(fence!, `pi-symlink-alias-${Date.now()}`);
    symlinkSync(realRoot, aliasRoot, 'dir');
    const dataDir = join(aliasRoot, 'data');
    const prevDataDir = process.env.SESSION_DATA_DIR;
    process.env.SESSION_DATA_DIR = dataDir;
    try {
      const extPath = materializePiTurnBoundaryExtension();
      expect(extPath).toBeTruthy();
      // The returned path must name the real root the sandbox binds, not the alias.
      expect(extPath!.startsWith(realRoot)).toBe(true);
      expect(extPath!.includes(aliasRoot)).toBe(false);
      const policy = buildFsPolicy({
        platform: 'linux',
        homeDir: realRoot,
        osUserHomeDir: realRoot,
        botmuxHome: realRoot,
        defaultBotmuxHome: dirname(PI_PLUGIN_DIR),
        sessionDataDir: join(realRoot, 'data'),
        sessionId: 'sess-pi-symlink',
        workingDir: join(fence!, 'pi-symlink-proj'),
        currentAppId: 'cli_self',
        botHome: join(realRoot, 'bots', 'cli_self'),
        cliId: 'pi',
      } as Parameters<typeof buildFsPolicy>[0]);
      expect(accessForPath(policy.rules, extPath!).access).toBe('readOnly');
    } finally {
      if (prevDataDir === undefined) delete process.env.SESSION_DATA_DIR;
      else process.env.SESSION_DATA_DIR = prevDataDir;
      rmSync(realRoot, { recursive: true, force: true });
      rmSync(aliasRoot, { recursive: true, force: true });
    }
  });

  it('does not follow a pre-placed symlink at the hash leaf and rejects wrong content', () => {
    const fence = process.env.__TEST_DATA_DIR_FENCE;
    expect(fence).toBeTruthy();
    const customRoot = mkdtempSync(join(fence!, 'pi-leaf-sec-'));
    const prevDataDir = process.env.SESSION_DATA_DIR;
    process.env.SESSION_DATA_DIR = join(customRoot, 'data');
    try {
      const first = materializePiTurnBoundaryExtension();
      expect(first).toBeTruthy();
      const extPath = first!;
      // Attacker replaces the verified leaf with a symlink to a victim file.
      const victim = join(customRoot, 'victim.txt');
      writeFileSync(victim, 'VICTIM-CONTENT', 'utf8');
      rmSync(extPath, { force: true });
      symlinkSync(victim, extPath);

      const rewritten = materializePiTurnBoundaryExtension();
      expect(rewritten).toBe(extPath);
      // The victim must not have been overwritten through the symlink.
      expect(readFileSync(victim, 'utf8')).toBe('VICTIM-CONTENT');
      // The leaf is now a real regular file with the exact extension source.
      expect(lstatSync(extPath).isFile()).toBe(true);
      expect(readFileSync(extPath, 'utf8')).toBe(PI_TURN_BOUNDARY_EXTENSION_SOURCE);

      // A regular file with wrong content is replaced with the correct source.
      writeFileSync(extPath, 'stale wrong content', 'utf8');
      const fixed = materializePiTurnBoundaryExtension();
      expect(fixed).toBe(extPath);
      expect(readFileSync(extPath, 'utf8')).toBe(PI_TURN_BOUNDARY_EXTENSION_SOURCE);
    } finally {
      if (prevDataDir === undefined) delete process.env.SESSION_DATA_DIR;
      else process.env.SESSION_DATA_DIR = prevDataDir;
      rmSync(customRoot, { recursive: true, force: true });
    }
  });

  it('tightens a world-writable extensions directory so a later writer cannot swap the hash file', () => {
    // A pre-created 0777 extensions dir lets another local writer rename or
    // rename-replace the hash file in the window after materialize returns and
    // before pi loads it. We own the dir, so strip group/other write bits.
    const fence = process.env.__TEST_DATA_DIR_FENCE;
    expect(fence).toBeTruthy();
    const customRoot = mkdtempSync(join(fence!, 'pi-dir-trust-'));
    const prevDataDir = process.env.SESSION_DATA_DIR;
    process.env.SESSION_DATA_DIR = join(customRoot, 'data');
    const extDir = join(customRoot, 'pi-skills', 'extensions');
    mkdirSync(extDir, { recursive: true, mode: 0o755 });
    chmodSync(extDir, 0o777);
    try {
      const extPath = materializePiTurnBoundaryExtension();
      expect(extPath).toBeTruthy();
      const mode = lstatSync(extDir).mode & 0o777;
      expect(mode & 0o022).toBe(0); // no group/other write
      expect(existsSync(extPath!)).toBe(true);
    } finally {
      if (prevDataDir === undefined) delete process.env.SESSION_DATA_DIR;
      else process.env.SESSION_DATA_DIR = prevDataDir;
      chmodSync(extDir, 0o755); // let rm work under restrictive umask/root
      rmSync(customRoot, { recursive: true, force: true });
    }
  });

  it('fails closed when a directory-chain component is a symlink', () => {
    const fence = process.env.__TEST_DATA_DIR_FENCE;
    expect(fence).toBeTruthy();
    const customRoot = mkdtempSync(join(fence!, 'pi-chain-symlink-'));
    const targetDir = mkdtempSync(join(fence!, 'pi-chain-target-'));
    const prevDataDir = process.env.SESSION_DATA_DIR;
    process.env.SESSION_DATA_DIR = join(customRoot, 'data');
    const piSkillsDir = join(customRoot, 'pi-skills');
    mkdirSync(piSkillsDir, { recursive: true });
    symlinkSync(targetDir, join(piSkillsDir, 'extensions'), 'dir');
    try {
      // The chain contains a symlinked extensions component → refuse rather
      // than materialize through an untrusted link.
      expect(materializePiTurnBoundaryExtension()).toBeUndefined();
    } finally {
      if (prevDataDir === undefined) delete process.env.SESSION_DATA_DIR;
      else process.env.SESSION_DATA_DIR = prevDataDir;
      rmSync(customRoot, { recursive: true, force: true });
      rmSync(targetDir, { recursive: true, force: true });
    }
  });

  it('returns undefined and keeps the wrong-content file when the atomic write fails', () => {
    // Fault-injection regression: deleting the final strict verification
    // would make the catch path return a readable-but-wrong extension. Force the
    // commit to fail after a wrong-content leaf is already present.
    const fence = process.env.__TEST_DATA_DIR_FENCE;
    expect(fence).toBeTruthy();
    const customRoot = mkdtempSync(join(fence!, 'pi-write-fail-'));
    const prevDataDir = process.env.SESSION_DATA_DIR;
    process.env.SESSION_DATA_DIR = join(customRoot, 'data');
    const extDir = join(customRoot, 'pi-skills', 'extensions');
    mkdirSync(extDir, { recursive: true });
    const extPath = join(extDir, piTurnBoundaryExtensionFileName());
    writeFileSync(extPath, 'wrong content that must never be returned', 'utf8');
    try {
      const result = materializePiTurnBoundaryExtension(() => {
        throw new Error('ENOSPC: simulated write failure');
      });
      expect(result).toBeUndefined();
      expect(readFileSync(extPath, 'utf8')).toBe('wrong content that must never be returned');
    } finally {
      if (prevDataDir === undefined) delete process.env.SESSION_DATA_DIR;
      else process.env.SESSION_DATA_DIR = prevDataDir;
      rmSync(customRoot, { recursive: true, force: true });
    }
  });

  it('replaces a correct-content but world-writable leaf so it cannot be rewritten after return', () => {
    const fence = process.env.__TEST_DATA_DIR_FENCE;
    expect(fence).toBeTruthy();
    const customRoot = mkdtempSync(join(fence!, 'pi-leaf-0666-'));
    const prevDataDir = process.env.SESSION_DATA_DIR;
    process.env.SESSION_DATA_DIR = join(customRoot, 'data');
    const extDir = join(customRoot, 'pi-skills', 'extensions');
    mkdirSync(extDir, { recursive: true });
    const extPath = join(extDir, piTurnBoundaryExtensionFileName());
    // Correct content, but world-writable: force the mode past umask so the
    // owner could swap it post-return.
    writeFileSync(extPath, PI_TURN_BOUNDARY_EXTENSION_SOURCE);
    chmodSync(extPath, 0o666);
    expect(lstatSync(extPath).mode & 0o022).toBe(0o022);
    try {
      const result = materializePiTurnBoundaryExtension();
      expect(result).toBe(extPath);
      const st = lstatSync(extPath);
      expect(st.mode & 0o022).toBe(0); // group/other write removed
      expect(readFileSync(extPath, 'utf8')).toBe(PI_TURN_BOUNDARY_EXTENSION_SOURCE);
    } finally {
      if (prevDataDir === undefined) delete process.env.SESSION_DATA_DIR;
      else process.env.SESSION_DATA_DIR = prevDataDir;
      chmodSync(extPath, 0o644);
      rmSync(customRoot, { recursive: true, force: true });
    }
  });

  it('replaces a correct-content leaf owned by another uid', () => {
    // chown to another uid requires root; on non-root CI the owner branch is
    // still exercised by the logic and the 0666 mode test covers the writable case.
    const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;
    if (!isRoot) return;
    const fence = process.env.__TEST_DATA_DIR_FENCE;
    expect(fence).toBeTruthy();
    const customRoot = mkdtempSync(join(fence!, 'pi-leaf-foreign-'));
    const prevDataDir = process.env.SESSION_DATA_DIR;
    process.env.SESSION_DATA_DIR = join(customRoot, 'data');
    const extDir = join(customRoot, 'pi-skills', 'extensions');
    mkdirSync(extDir, { recursive: true });
    const extPath = join(extDir, piTurnBoundaryExtensionFileName());
    writeFileSync(extPath, PI_TURN_BOUNDARY_EXTENSION_SOURCE);
    try {
      const foreignUid = nobodyUid();
      if (foreignUid === undefined) return; // no nobody account in this environment
      chownSync(extPath, foreignUid, -1);
      expect(lstatSync(extPath).uid).toBe(foreignUid);

      const result = materializePiTurnBoundaryExtension();
      expect(result).toBe(extPath);
      expect(lstatSync(extPath).uid).toBe(process.getuid!()); // replaced by our process
      expect(readFileSync(extPath, 'utf8')).toBe(PI_TURN_BOUNDARY_EXTENSION_SOURCE);
    } finally {
      if (prevDataDir === undefined) delete process.env.SESSION_DATA_DIR;
      else process.env.SESSION_DATA_DIR = prevDataDir;
      rmSync(customRoot, { recursive: true, force: true });
    }
  });

  it('does not chmod an unsafe user HOME/custom root; it refuses and leaves the mode unchanged', () => {
    const fence = process.env.__TEST_DATA_DIR_FENCE;
    expect(fence).toBeTruthy();
    const customRoot = mkdtempSync(join(fence!, 'pi-home-unsafe-'));
    const prevDataDir = process.env.SESSION_DATA_DIR;
    process.env.SESSION_DATA_DIR = join(customRoot, 'data');
    chmodSync(customRoot, 0o775); // group-writable user root
    try {
      const result = materializePiTurnBoundaryExtension();
      expect(result).toBeUndefined();
      // The user-controlled root must NOT have been tightened by us.
      expect(lstatSync(customRoot).mode & 0o777).toBe(0o775);
    } finally {
      chmodSync(customRoot, 0o700);
      if (prevDataDir === undefined) delete process.env.SESSION_DATA_DIR;
      else process.env.SESSION_DATA_DIR = prevDataDir;
      rmSync(customRoot, { recursive: true, force: true });
    }
  });

  it('rejects a sticky extensions dir owned by a foreign uid (sticky does not exempt ownership)', () => {
    const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;
    if (!isRoot) return;
    const foreignUid = nobodyUid();
    if (foreignUid === undefined) return;
    const fence = process.env.__TEST_DATA_DIR_FENCE;
    expect(fence).toBeTruthy();
    const customRoot = mkdtempSync(join(fence!, 'pi-sticky-foreign-'));
    const prevDataDir = process.env.SESSION_DATA_DIR;
    process.env.SESSION_DATA_DIR = join(customRoot, 'data');
    const extDir = join(customRoot, 'pi-skills', 'extensions');
    mkdirSync(extDir, { recursive: true });
    chownSync(extDir, foreignUid, -1);
    chmodSync(extDir, 0o1777);
    const hashPath = join(extDir, piTurnBoundaryExtensionFileName());
    try {
      // A foreign-owned sticky dir is untrusted (its owner can rename our entry);
      // the primary chain is a hard refuse, not a relocation.
      expect(materializePiTurnBoundaryExtension()).toBeUndefined();
      expect(existsSync(hashPath)).toBe(false);
    } finally {
      chmodSync(extDir, 0o755);
      chownSync(extDir, process.getuid!(), -1);
      if (prevDataDir === undefined) delete process.env.SESSION_DATA_DIR;
      else process.env.SESSION_DATA_DIR = prevDataDir;
      rmSync(customRoot, { recursive: true, force: true });
    }
  });

  it('rejects a foreign-owned 0755 extensions directory (owner write is independent of group/other bits)', () => {
    const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;
    if (!isRoot) return;
    const foreignUid = nobodyUid();
    if (foreignUid === undefined) return;
    const fence = process.env.__TEST_DATA_DIR_FENCE;
    expect(fence).toBeTruthy();
    const customRoot = mkdtempSync(join(fence!, 'pi-foreign-0755-'));
    const prevDataDir = process.env.SESSION_DATA_DIR;
    process.env.SESSION_DATA_DIR = join(customRoot, 'data');
    const extDir = join(customRoot, 'pi-skills', 'extensions');
    mkdirSync(extDir, { recursive: true });
    chownSync(extDir, foreignUid, -1);
    chmodSync(extDir, 0o755); // no group/other write, but the foreign owner has rwx
    const hashPath = join(extDir, piTurnBoundaryExtensionFileName());
    try {
      expect(materializePiTurnBoundaryExtension()).toBeUndefined();
      expect(existsSync(hashPath)).toBe(false);
    } finally {
      chmodSync(extDir, 0o755);
      chownSync(extDir, process.getuid!(), -1);
      if (prevDataDir === undefined) delete process.env.SESSION_DATA_DIR;
      else process.env.SESSION_DATA_DIR = prevDataDir;
      rmSync(customRoot, { recursive: true, force: true });
    }
  });

  it('does not chmod a non-directory extensions entry; returns undefined and preserves its mode', () => {
    // The repair branch must require st.isDirectory(). A regular file
    // named `extensions` (even owned by us, mode 0666) is untrusted and must not
    // be mutated to 0644; materialization hard-refuses rather than rewriting it.
    const fence = process.env.__TEST_DATA_DIR_FENCE;
    expect(fence).toBeTruthy();
    const customRoot = mkdtempSync(join(fence!, 'pi-ext-notdir-'));
    const prevDataDir = process.env.SESSION_DATA_DIR;
    process.env.SESSION_DATA_DIR = join(customRoot, 'data');
    const piSkillsDir = join(customRoot, 'pi-skills');
    mkdirSync(piSkillsDir, { recursive: true });
    const extensionsEntry = join(piSkillsDir, 'extensions');
    writeFileSync(extensionsEntry, 'not a directory');
    chmodSync(extensionsEntry, 0o666);
    try {
      expect(materializePiTurnBoundaryExtension()).toBeUndefined();
      expect(lstatSync(extensionsEntry).isFile()).toBe(true);
      expect(lstatSync(extensionsEntry).mode & 0o777).toBe(0o666);
    } finally {
      chmodSync(extensionsEntry, 0o644);
      if (prevDataDir === undefined) delete process.env.SESSION_DATA_DIR;
      else process.env.SESSION_DATA_DIR = prevDataDir;
      rmSync(customRoot, { recursive: true, force: true });
    }
  });

  it('derives home/data roots from the raw SESSION_DATA_DIR without trimming (worker parity)', () => {
    // Worker: configuredBotmuxHome = dirname(process.env.SESSION_DATA_DIR) with no
    // trim; policy sessionDataDir = canonicalPolicyPath(raw). Our helpers must use
    // the same raw value so whitespace in the env cannot pick a different root
    // than the one fs-policy grants.
    const leading = '  /tmp/bm/data';
    expect(piBotmuxHomeDir({ SESSION_DATA_DIR: leading })).toBe(dirname(leading));
    const trailing = '/tmp/bm/data ';
    const prev = process.env.SESSION_DATA_DIR;
    process.env.SESSION_DATA_DIR = trailing;
    try {
      const dataRoot = canonicalSessionDataDir();
      // The trailing-space segment is preserved (no trim), matching the raw grant.
      expect(dataRoot.endsWith('data ')).toBe(true);
      expect(dataRoot).not.toBe(trailing.trim());
    } finally {
      if (prev === undefined) delete process.env.SESSION_DATA_DIR;
      else process.env.SESSION_DATA_DIR = prev;
    }
  });

  it('selects the effective uid (geteuid), not the real uid (getuid)', () => {
    // setuid/setgid launches can split real vs effective uid; file ownership and
    // the write/chmod identity follow euid. Stubbing getuid to a foreign value
    // must not change the selected trust identity.
    if (typeof process.geteuid !== 'function') return; // non-POSIX
    const euid = process.geteuid();
    const spy = vi.spyOn(process, 'getuid').mockReturnValue(99999);
    try {
      expect(effectiveProcessUid()).toBe(euid);
    } finally {
      spy.mockRestore();
    }
  });

  it('trusts root-owned entries for any effective uid but rejects foreign non-root owners', () => {
    // Leaf/dir ownership rule is shared: root (uid 0) is the trusted superuser,
    // so a root-owned 0444 extension is loadable by an unprivileged loader; a
    // foreign non-root owner (e.g. nobody) is never trusted even with mode 0755.
    expect(ownerIsTrusted(0, 65534)).toBe(true);
    expect(ownerIsTrusted(0, 1000)).toBe(true);
    expect(ownerIsTrusted(1000, 1000)).toBe(true);
    expect(ownerIsTrusted(65534, 0)).toBe(false);
    expect(ownerIsTrusted(65534, 1000)).toBe(false);
    expect(ownerIsTrusted(1000, undefined)).toBe(true);
  });

  it('keeps a fully trusted layout on the original primary extension path', () => {
    if (effectiveProcessUid() === undefined) return;
    withPiMountedHome('pi-standard-home-', layout => {
      const lstat = mountedHomeLstat(layout.volumeRoot);
      const result = materializePiTurnBoundaryExtension(undefined, { lstat });
      expect(result).toBe(join(layout.primaryExtDir, piTurnBoundaryExtensionFileName()));
      expect(existsSync(layout.privateBase)).toBe(false);
    });
  });

  it('relocates a foreign-mounted HOME to a fully trusted private root and authorizes only that copy', () => {
    if (effectiveProcessUid() === undefined) return;
    withPiMountedHome('pi-mounted-home-', layout => {
      const homeParent = dirname(layout.userHome);
      const lstat = mountedHomeLstat(layout.volumeRoot, {
        foreignOwners: [layout.volumeRoot, homeParent],
      });
      const result = materializePiTurnBoundaryExtension(undefined, { lstat });
      expect(result).toBe(join(layout.privateExtDir, piTurnBoundaryExtensionFileName()));
      expect(classifyVerifiedExtensionDir(result, { lstat })).toBe(layout.privateExtDir);
      expect(existsSync(layout.botmuxHome)).toBe(false);
      expect(existsSync(join(layout.primaryExtDir, piTurnBoundaryExtensionFileName()))).toBe(false);
      expect(lstatSync(layout.privateBase).mode & 0o7777).toBe(0o700);
      expect(readFileSync(result!, 'utf8')).toBe(PI_TURN_BOUNDARY_EXTENSION_SOURCE);

      // The private boundary itself is not covered by the system-uid relaxation.
      const foreignPrivate = mountedHomeLstat(layout.volumeRoot, {
        foreignOwners: [layout.volumeRoot, homeParent, layout.privateBase],
      });
      expect(classifyVerifiedExtensionDir(result, { lstat: foreignPrivate })).toBeUndefined();

      // Exercise the REAL final-argv classifier (no lstat seam) and both sandbox
      // compilers against the selected private root, outside the mounted HOME.
      const verifiedRoots = resolveVerifiedPiExtensionRoots(
        ['--extension', result!], { strict: true, requireBoundary: true },
      );
      expect(verifiedRoots).toEqual([layout.privateExtDir]);
      for (const platform of ['linux', 'darwin'] as const) {
        const policy = buildFsPolicy({
          platform,
          homeDir: layout.userHome,
          osUserHomeDir: layout.userHome,
          botmuxHome: layout.botmuxHome,
          defaultBotmuxHome: dirname(PI_PLUGIN_DIR),
          sessionDataDir: layout.dataDir,
          sessionId: 'sess-pi-private-runtime',
          workingDir: join(layout.volumeRoot, 'project'),
          currentAppId: 'cli_self',
          botHome: join(layout.botmuxHome, 'bots', 'cli_self'),
          cliId: 'pi',
          larkTransportEnabled: false,
          verifiedReadonlyRoots: verifiedRoots,
        } as Parameters<typeof buildFsPolicy>[0]);
        expect(accessForPath(policy.rules, result!).access).toBe('readOnly');
        expect(policy.finalReadOnlyCarvePaths).toContain(layout.privateExtDir);
        if (platform === 'linux') {
          const compiled = compileToBwrap(policy, {
            emptyDir: join(layout.runtimeRoot, 'bwrap-empty'),
            emptiesDir: join(layout.runtimeRoot, 'bwrap-empties'),
            chdir: join(layout.volumeRoot, 'project'),
          });
          const sourceIdx = compiled.args.indexOf(layout.privateExtDir);
          expect(compiled.args[sourceIdx - 1]).toBe('--ro-bind');
          expect(compiled.args[sourceIdx + 1]).toBe(layout.privateExtDir);
        } else {
          const profile = compileToSeatbelt(policy);
          expect(profile).toContain(`(allow file-read* (subpath "${layout.privateExtDir}"))`);
          expect(profile).toContain(`(deny file-write* (subpath "${layout.privateExtDir}"))`);
          const scratch = buildMacScratchProfile({
            homeReal: layout.userHome,
            homeCloneRoot: join(layout.runtimeRoot, 'clone'),
            sessionRoot: join(layout.runtimeRoot, 'session'),
            writable: [join(layout.runtimeRoot, 'clone')],
            finalReadOnlyCarvePaths: verifiedRoots,
          });
          expect(scratch).toContain(`(allow file-read* (subpath "${layout.privateExtDir}"))`);
          expect(scratch).toContain(`(deny file-write* (subpath "${layout.privateExtDir}"))`);
        }
      }
    });
  });

  it('tightens a pre-existing euid-owned private root to exactly 0700 before loading it', () => {
    if (effectiveProcessUid() === undefined) return;
    withPiMountedHome('pi-mounted-private-mode-', layout => {
      mkdirSync(layout.privateBase, { mode: 0o755 });
      chmodSync(layout.privateBase, 0o755);
      const lstat = mountedHomeLstat(layout.volumeRoot, { foreignOwners: [layout.volumeRoot] });
      const result = materializePiTurnBoundaryExtension(undefined, { lstat });
      expect(result).toBe(join(layout.privateExtDir, piTurnBoundaryExtensionFileName()));
      expect(lstatSync(layout.privateBase).mode & 0o7777).toBe(0o700);
      expect(classifyVerifiedExtensionDir(result, { lstat })).toBe(layout.privateExtDir);
    });
  });

  it('rejects a private-root symlink without chmodding or materializing into its target', () => {
    if (effectiveProcessUid() === undefined) return;
    const fence = process.env.__TEST_DATA_DIR_FENCE;
    expect(fence).toBeTruthy();
    withPiMountedHome('pi-private-root-symlink-', layout => {
      const target = join(layout.runtimeRoot, 'chmod-target');
      mkdirSync(target, { mode: 0o755 });
      chmodSync(target, 0o755);
      symlinkSync(target, layout.privateBase, 'dir');
      const baseLstat = mountedHomeLstat(layout.volumeRoot, { foreignOwners: [layout.volumeRoot] });
      const lstat = (path: string): Stats => {
        if (!isInsideDir(resolve(path), fence!) && basename(path).startsWith('botmux-pi-')) {
          const err = new Error('ENOENT: block external fallback roots') as NodeJS.ErrnoException;
          err.code = 'ENOENT';
          throw err;
        }
        return baseLstat(path);
      };
      const fencedMkdir = ((path: string, options?: { mode?: number }) => {
        if (!isInsideDir(resolve(path), fence!)) {
          const err = new Error('EACCES: blocked outside the test fence') as NodeJS.ErrnoException;
          err.code = 'EACCES';
          throw err;
        }
        return mkdirSync(path, options);
      }) as typeof mkdirSync;
      const result = materializePiTurnBoundaryExtension(undefined, { lstat, mkdir: fencedMkdir });
      expect(result).toBeUndefined();
      expect(lstatSync(layout.privateBase).isSymbolicLink()).toBe(true);
      expect(lstatSync(target).mode & 0o7777).toBe(0o755);
      expect(existsSync(join(target, 'pi-skills'))).toBe(false);
    });
  });

  it('keeps the loaded copy safe when a foreign mount owner replaces HOME after final authorization', async () => {
    if (process.platform !== 'linux' || effectiveProcessUid() !== 0) return;
    const foreignUid = nobodyUid();
    if (foreignUid === undefined) return;
    const { spawnSync: realSpawnSync } = await vi.importActual<typeof import('node:child_process')>('node:child_process');
    withPiMountedHome('pi-mounted-post-auth-swap-', layout => {
      const fileName = piTurnBoundaryExtensionFileName();
      const replacementHome = join(layout.volumeRoot, 'replacement', 'alice');
      const replacementExt = join(replacementHome, '.botmux', 'pi-skills', 'extensions');
      mkdirSync(replacementExt, { recursive: true, mode: 0o755 });
      const maliciousSource = "export const loadedBy = 'foreign-ancestor-owner';\n";
      writeFileSync(join(replacementExt, fileName), maliciousSource, { mode: 0o644 });

      // Only the volume root is foreign-owned. The original home/alice subtree
      // remains euid-owned and non-writable, exactly the reported mount layout.
      chownSync(layout.volumeRoot, foreignUid, -1);
      const lstat = mountedHomeLstat(layout.volumeRoot);
      const originalPath = join(layout.primaryExtDir, fileName);
      mkdirSync(layout.primaryExtDir, { recursive: true, mode: 0o755 });
      writeFileSync(originalPath, PI_TURN_BOUNDARY_EXTENSION_SOURCE, { mode: 0o644 });
      const relaxedAuthorized = classifyVerifiedExtensionDir(originalPath, { lstat });
      const result = materializePiTurnBoundaryExtension(undefined, { lstat });
      expect(result).toBeTruthy();
      const authorized = classifyVerifiedExtensionDir(result, { lstat });

      // chdir happens before setpriv drops the uid. Relative rename operands then
      // need no traversal through any 0700 test-fence ancestor and no chmod.
      const swap = realSpawnSync('/bin/setpriv', [
        `--reuid=${foreignUid}`, `--regid=${foreignUid}`, '--clear-groups',
        '/bin/sh', '-c', 'mv -- home home.original && mv -- replacement home',
      ], { cwd: layout.volumeRoot, encoding: 'utf8' });
      expect(swap.error).toBeUndefined();
      expect(swap.status).toBe(0);

      // Prove the post-authorization replacement really reached the OLD path,
      // then prove the path handed to Pi still resolves to the embedded source.
      expect(readFileSync(join(layout.primaryExtDir, fileName), 'utf8')).toBe(maliciousSource);
      const loadedSource = readFileSync(result!, 'utf8');
      expect(loadedSource).toBe(PI_TURN_BOUNDARY_EXTENSION_SOURCE);
      expect(relaxedAuthorized).toBeUndefined();
      expect(result).toBe(join(layout.privateExtDir, fileName));
      expect(authorized).toBe(layout.privateExtDir);
    });
  });

  it.each([0o775, 0o777])('still rejects a group/other-writable mounted-home ancestor (mode %o)', mode => {
    if (effectiveProcessUid() === undefined) return;
    withPiMountedHome('pi-mounted-writable-', layout => {
      chmodSync(layout.volumeRoot, mode);
      const lstat = mountedHomeLstat(layout.volumeRoot, { foreignOwners: [layout.volumeRoot] });
      expect(materializePiTurnBoundaryExtension(undefined, { lstat })).toBeUndefined();
      expect(existsSync(join(layout.primaryExtDir, piTurnBoundaryExtensionFileName()))).toBe(false);
    });
  });

  it('still rejects a symlink at a mounted-home ancestor', () => {
    if (effectiveProcessUid() === undefined) return;
    withPiMountedHome('pi-mounted-symlink-', layout => {
      const lstat = mountedHomeLstat(layout.volumeRoot, { symlinks: [layout.volumeRoot] });
      expect(materializePiTurnBoundaryExtension(undefined, { lstat })).toBeUndefined();
      expect(existsSync(join(layout.primaryExtDir, piTurnBoundaryExtensionFileName()))).toBe(false);
    });
  });

  it('restores strict ownership below a shared sticky ancestor instead of trusting an attacker-created 0755 child', () => {
    if (effectiveProcessUid() === undefined) return;
    withPiMountedHome('pi-sticky-mount-', layout => {
      const attackerDir = join(layout.volumeRoot, 'attacker');
      chmodSync(layout.volumeRoot, 0o1777);
      const lstat = mountedHomeLstat(layout.volumeRoot, { foreignOwners: [attackerDir] });
      expect(materializePiTurnBoundaryExtension(undefined, { lstat })).toBeUndefined();
      expect(existsSync(join(layout.primaryExtDir, piTurnBoundaryExtensionFileName()))).toBe(false);
    }, join('attacker', 'home', 'alice'));
  });

  for (const boundary of ['home', 'botmux-home', 'pi-skills', 'extensions'] as const) {
    it(`rejects a foreign owner at the user-boundary ${boundary} directory`, () => {
      if (effectiveProcessUid() === undefined) return;
      withPiMountedHome(`pi-foreign-${boundary}-`, layout => {
        const target = boundary === 'home' ? layout.userHome
          : boundary === 'botmux-home' ? layout.botmuxHome
            : boundary === 'pi-skills' ? dirname(layout.primaryExtDir) : layout.primaryExtDir;
        if (target !== layout.userHome) mkdirSync(target, { recursive: true, mode: 0o755 });
        const lstat = mountedHomeLstat(layout.volumeRoot, {
          foreignOwners: [layout.volumeRoot, target],
        });
        expect(materializePiTurnBoundaryExtension(undefined, { lstat })).toBeUndefined();
      });
    });

    it(`rejects a symlink at the user-boundary ${boundary} directory`, () => {
      if (effectiveProcessUid() === undefined) return;
      withPiMountedHome(`pi-symlink-${boundary}-`, layout => {
        const target = boundary === 'home' ? layout.userHome
          : boundary === 'botmux-home' ? layout.botmuxHome
            : boundary === 'pi-skills' ? dirname(layout.primaryExtDir) : layout.primaryExtDir;
        if (target !== layout.userHome) mkdirSync(target, { recursive: true, mode: 0o755 });
        const lstat = mountedHomeLstat(layout.volumeRoot, { symlinks: [target] });
        expect(materializePiTurnBoundaryExtension(undefined, { lstat })).toBeUndefined();
      });
    });
  }

  for (const boundary of ['home', 'botmux-home', 'pi-skills'] as const) {
    it(`rejects group/other write at the non-final user-boundary ${boundary} directory`, () => {
      if (effectiveProcessUid() === undefined) return;
      withPiMountedHome(`pi-writable-${boundary}-`, layout => {
        const target = boundary === 'home' ? layout.userHome
          : boundary === 'botmux-home' ? layout.botmuxHome : dirname(layout.primaryExtDir);
        if (target !== layout.userHome) mkdirSync(target, { recursive: true, mode: 0o755 });
        const lstat = mountedHomeLstat(layout.volumeRoot, { groupOtherWritable: [target] });
        expect(materializePiTurnBoundaryExtension(undefined, { lstat })).toBeUndefined();
      });
    });
  }

  it('does not extend the shared-sticky exception into a writable user HOME', () => {
    if (effectiveProcessUid() === undefined) return;
    withPiMountedHome('pi-sticky-home-', layout => {
      const baseLstat = mountedHomeLstat(layout.volumeRoot, { groupOtherWritable: [layout.userHome] });
      const lstat = (path: string): Stats => {
        const st = baseLstat(path);
        if (resolve(path) === resolve(layout.userHome)) st.mode |= 0o1000;
        return st;
      };
      expect(materializePiTurnBoundaryExtension(undefined, { lstat })).toBeUndefined();
    });
  });

  for (const violation of ['foreign-owner', 'symlink', 'group-other-writable'] as const) {
    it(`never returns an extension leaf that remains ${violation} after both writes`, () => {
      if (effectiveProcessUid() === undefined) return;
      withPiMountedHome(`pi-leaf-${violation}-`, layout => {
        const fileName = piTurnBoundaryExtensionFileName();
        const leaves = [join(layout.primaryExtDir, fileName), join(layout.fallbackExtDir, fileName)];
        const lstat = mountedHomeLstat(layout.volumeRoot, {
          foreignOwners: violation === 'foreign-owner' ? leaves : [],
          symlinks: violation === 'symlink' ? leaves : [],
          groupOtherWritable: violation === 'group-other-writable' ? leaves : [],
        });
        expect(materializePiTurnBoundaryExtension(undefined, { lstat })).toBeUndefined();
      });
    });
  }

  it('audits ancestors beyond a 64-level walk window and rejects a deep 0777 ancestor', () => {
    // An ancestor-walk capped at 64 iterations could stop before the
    // filesystem root and miss a world-writable ancestor ~72 levels up, letting
    // another user move the subtree. The full top-down audit must catch it.
    const fence = process.env.__TEST_DATA_DIR_FENCE;
    expect(fence).toBeTruthy();
    const deepRoot = mkdtempSync(join(fence!, 'pi-deep-'));
    chmodSync(deepRoot, 0o777); // unsafe ancestor, non-sticky
    let cur = deepRoot;
    for (let i = 0; i < 72; i++) {
      cur = join(cur, `d${i}`);
    }
    mkdirSync(cur, { recursive: true });
    const prevDataDir = process.env.SESSION_DATA_DIR;
    process.env.SESSION_DATA_DIR = join(cur, 'data'); // derived home = cur
    try {
      expect(materializePiTurnBoundaryExtension()).toBeUndefined();
    } finally {
      chmodSync(deepRoot, 0o700);
      if (prevDataDir === undefined) delete process.env.SESSION_DATA_DIR;
      else process.env.SESSION_DATA_DIR = prevDataDir;
      rmSync(deepRoot, { recursive: true, force: true });
    }
  });

  it('does not statically grant <data>/pi-skills (avoids a pre-planted symlink bind)', () => {
    // A broad unconditional <sessionDataDir>/pi-skills rule would bind a
    // pre-planted symlink target for every CLI even when the fallback is unused.
    const fence = process.env.__TEST_DATA_DIR_FENCE;
    expect(fence).toBeTruthy();
    const customRoot = mkdtempSync(join(fence!, 'pi-no-static-grant-'));
    const dataDir = join(customRoot, 'data');
    const policy = buildFsPolicy({
      platform: 'linux',
      homeDir: customRoot,
      osUserHomeDir: customRoot,
      botmuxHome: customRoot,
      defaultBotmuxHome: dirname(PI_PLUGIN_DIR),
      sessionDataDir: dataDir,
      sessionId: 'sess-pi-nostatic',
      workingDir: join(fence!, 'pi-nostatic-proj'),
      currentAppId: 'cli_self',
      botHome: join(customRoot, 'bots', 'cli_self'),
      cliId: 'pi',
    } as Parameters<typeof buildFsPolicy>[0]);
    // No broad readOnly rule: the path is either unmatched ('none') or denied by
    // a deeper data-root rule — in neither case is it bind-readable as a dir.
    const access = accessForPath(policy.rules, join(dataDir, 'pi-skills', 'extensions', 'x.js')).access;
    expect(access).not.toBe('readOnly');
  });

  it('grants only the adapter-declared verified extension dir via readonlyRoots', () => {
    const fence = process.env.__TEST_DATA_DIR_FENCE;
    expect(fence).toBeTruthy();
    const customRoot = mkdtempSync(join(fence!, 'pi-precise-grant-'));
    const dataDir = join(customRoot, 'data');
    // Simulate the precise path the pi adapter declares for this spawn.
    const verifiedDir = join(dataDir, 'pi-skills', 'extensions');
    mkdirSync(verifiedDir, { recursive: true });
    const policy = buildFsPolicy({
      platform: 'linux',
      homeDir: customRoot,
      osUserHomeDir: customRoot,
      botmuxHome: customRoot,
      defaultBotmuxHome: dirname(PI_PLUGIN_DIR),
      sessionDataDir: dataDir,
      sessionId: 'sess-pi-precise',
      workingDir: join(fence!, 'pi-precise-proj'),
      currentAppId: 'cli_self',
      botHome: join(customRoot, 'bots', 'cli_self'),
      cliId: 'pi',
      readonlyRoots: [verifiedDir],
    } as Parameters<typeof buildFsPolicy>[0]);
    expect(accessForPath(policy.rules, join(verifiedDir, 'x.js')).access).toBe('readOnly');
  });

  it('keeps adapter-verified extension roots read-only in no-transport mode and carves them on Darwin', () => {
    const fence = process.env.__TEST_DATA_DIR_FENCE;
    expect(fence).toBeTruthy();
    const customRoot = mkdtempSync(join(fence!, 'pi-verified-notransport-'));
    const dataDir = join(customRoot, 'data');
    const verifiedDir = join(dataDir, 'pi-skills', 'extensions');
    const policy = buildFsPolicy({
      platform: 'darwin',
      homeDir: customRoot,
      osUserHomeDir: customRoot,
      botmuxHome: customRoot,
      defaultBotmuxHome: dirname(PI_PLUGIN_DIR),
      sessionDataDir: dataDir,
      sessionId: 'sess-pi-notransport',
      workingDir: join(fence!, 'pi-nt-proj'),
      currentAppId: 'cli_self',
      botHome: join(customRoot, 'bots', 'cli_self'),
      cliId: 'pi',
      larkTransportEnabled: false,
      verifiedReadonlyRoots: [verifiedDir],
    } as Parameters<typeof buildFsPolicy>[0]);
    // The verified root is emitted as a readOnly rule despite no-transport.
    expect(accessForPath(policy.rules, join(verifiedDir, 'x.js')).access).toBe('readOnly');
    // And it is queued as a final Seatbelt carve (last-emitted allow).
    expect(policy.finalReadOnlyCarvePaths).toContain(verifiedDir);
  });

  it('emits the verified extension dir as a last-emitted macOS read-only carve', () => {
    // The Darwin scratch HOME seal must not hide the extension. The
    // finalReadOnlyCarvePaths are emitted AFTER the seal as allow file-read +
    // deny write; assert the exact subpath is present in the SBPL.
    const extDir = '/Users/u/.botmux/pi-skills/extensions';
    const profile = buildMacScratchProfile({
      homeReal: '/Users/u',
      homeCloneRoot: '/tmp/clone',
      sessionRoot: '/tmp/sess',
      writable: ['/tmp/clone'],
      finalReadOnlyCarvePaths: [extDir],
    });
    expect(profile).toContain(`(allow file-read* (subpath "${extDir}"))`);
    expect(profile).toContain(`(deny file-write* (subpath "${extDir}"))`);
    // Sealed ancestors must keep metadata readable so realpath() can walk to the carve.
    expect(profile).toContain('(allow file-read-metadata (literal "/Users/u/.botmux/pi-skills"))');
    expect(profile).toContain('(allow file-read-metadata (literal "/Users/u/.botmux"))');
    // The RO carve must not introduce any write allow for the extension tree.
    expect(profile).not.toContain(`(allow file-write* (subpath "${extDir}"))`);
  });

  it('makes caller extension carves lose to a stage-5 explicit file deny (deny precedence)', () => {
    const extDir = '/Users/u/.botmux/pi-skills/extensions';
    // The extension root is explicitly denied (operator scratchDeny / protected).
    const profile = buildMacScratchProfile({
      writable: ['/tmp/clone'],
      fileDenyPaths: [extDir],
      denyPrecedenceCarvePaths: [extDir],
    });
    // The stage-5 deny stays and NO final allow re-opens the same subtree.
    expect(profile).toContain(`(deny file-read* (subpath "${extDir}"))`);
    expect(profile).toContain(`(deny file-write* (subpath "${extDir}"))`);
    expect(profile).not.toContain(`(allow file-read* (subpath "${extDir}"))`);
    // The deny's ancestors must not get carve metadata either (carve dropped).
    expect(profile).not.toContain('(allow file-read-metadata (literal "/Users/u/.botmux/pi-skills"))');

    // A covering ancestor deny also wins (longest-prefix/last-match shape).
    const covered = buildMacScratchProfile({
      writable: ['/tmp/clone'],
      fileDenyPaths: ['/Users/u/.botmux/pi-skills'],
      denyPrecedenceCarvePaths: [extDir],
    });
    expect(covered).not.toContain(`(allow file-read* (subpath "${extDir}"))`);

    // A deny NESTED inside the carve root is re-asserted AFTER the whole
    // subtree carve allow so last-match keeps the nested deny effective.
    const nested = `${extDir}/private`;
    const nestedProfile = buildMacScratchProfile({
      writable: ['/tmp/clone'],
      fileDenyPaths: [nested],
      denyPrecedenceCarvePaths: [extDir],
    });
    const nestedLines = nestedProfile;
    const carveAllowIdx = nestedLines.lastIndexOf(`(allow file-read* (subpath "${extDir}"))`);
    const nestedDenyIdx = nestedLines.lastIndexOf(`(deny file-read* (subpath "${nested}"))`);
    expect(carveAllowIdx).toBeGreaterThanOrEqual(0);
    expect(nestedDenyIdx).toBeGreaterThan(carveAllowIdx);

    // The broad stage-2 authority seal is NOT a fileDenyPath: the carve still
    // emits and pierces it (the sanctioned non-secret extension exception).
    const pierced = buildMacScratchProfile({
      writable: ['/tmp/clone'],
      authorityRootDenies: ['/Users/u/.botmux'],
      denyPrecedenceCarvePaths: [extDir],
    });
    expect(pierced).toContain(`(allow file-read* (subpath "${extDir}"))`);

    // The legacy native channel keeps last-match piercing of its own pre-filtered
    // parent mask (bytedcli exact-file exceptions must not be dropped).
    const native = buildMacScratchProfile({
      writable: ['/tmp/clone'],
      fileDenyPaths: ['/Users/u/.local/share/bytedcli/data'],
      finalReadOnlyCarvePaths: ['/Users/u/.local/share/bytedcli/data/meego_config.json'],
    });
    expect(native).toContain('(allow file-read* (subpath "/Users/u/.local/share/bytedcli/data/meego_config.json"))');
  });

  it('re-emits an authority deny NESTED inside the carve after the allow, but keeps a broad ancestor seal pierced', () => {
    const extDir = '/Users/u/.botmux/pi-skills/extensions';
    // An authority seal nested inside the carve must be re-denied last.
    const nestedAuthority = `${extDir}/secret-store`;
    const profile = buildMacScratchProfile({
      writable: ['/tmp/clone'],
      authorityRootDenies: ['/Users/u/.botmux', nestedAuthority],
      denyPrecedenceCarvePaths: [extDir],
    });
    const carveAllowIdx = profile.lastIndexOf(`(allow file-read* (subpath "${extDir}"))`);
    const nestedDenyIdx = profile.lastIndexOf(`(deny file-read* (subpath "${nestedAuthority}"))`);
    expect(carveAllowIdx).toBeGreaterThanOrEqual(0);
    expect(nestedDenyIdx).toBeGreaterThan(carveAllowIdx);
    // The broad ~/.botmux ANCESTOR seal is not re-emitted after the carve: the
    // carve keeps its narrow piercing of that seal.
    const broadAncestorDenyIdx = profile.lastIndexOf('(deny file-read* (subpath "/Users/u/.botmux"))');
    expect(broadAncestorDenyIdx).toBeLessThan(carveAllowIdx);
  });

  it('enforces the scratch carve/deny conflict only on fresh Darwin profiles', () => {
    expect(scratchCarveDenyConflictEnforced('darwin', false)).toBe(true);
    expect(scratchCarveDenyConflictEnforced('darwin', true)).toBe(false);
    expect(scratchCarveDenyConflictEnforced('linux', false)).toBe(false);
    expect(scratchCarveDenyConflictEnforced('linux', true)).toBe(false);
  });

  it('extracts the --extension value(s) from the final argv in both forms', () => {
    expect(extractAllPiExtensionArgvPaths(['--session-id', 's', '--extension', '/x/h.js'])).toEqual(['/x/h.js']);
    expect(extractAllPiExtensionArgvPaths(['--extension=/x/h.js', '--other'])).toEqual(['/x/h.js']);
    expect(extractAllPiExtensionArgvPaths(['--session-id', 's'])).toEqual([]);
    // A dangling --extension at the end must not be treated as a path.
    expect(extractAllPiExtensionArgvPaths(['--extension'])).toEqual([]);
    // Every flag (including a user-supplied second one appended after extras).
    expect(extractAllPiExtensionArgvPaths([
      '--extension', '/a.js', '--extension=/b.js',
    ])).toEqual(['/a.js', '/b.js']);
    expect(extractAllPiExtensionArgvPaths(['--extension', '/a.js', '--extension', '/a.js'])).toEqual(['/a.js', '/a.js']);
  });

  it('parses the real Pi/OMP extension syntax: -e, attached short, dash-leading values, and --', () => {
    // Pi help: `--extension, -e <path>`; OMP: `-e, --extension=<value>`.
    expect(extractAllPiExtensionArgvPaths(['-e', '/x.js'])).toEqual(['/x.js']);
    expect(extractAllPiExtensionArgvPaths(['-e/x.js'])).toEqual(['/x.js']);
    expect(extractAllPiExtensionArgvPaths(['-e=/x.js'])).toEqual(['/x.js']);
    // A separated value that itself starts with `-` is still the path (Pi load probe).
    expect(extractAllPiExtensionArgvPaths(['--extension', '-unverified.js'])).toEqual(['-unverified.js']);
    expect(extractAllPiExtensionArgvPaths(['-e', '-unverified.js'])).toEqual(['-unverified.js']);
    // A standalone `--` ends option scanning: later --extension is positional text.
    expect(extractAllPiExtensionArgvPaths(['--', '--extension', '/x.js'])).toEqual([]);
    expect(extractAllPiExtensionArgvPaths(['--extension', '/a.js', '--', '--extension', '/b.js'])).toEqual(['/a.js']);
    // `--no-extensions` short `-ne` must NOT be mistaken for `-e`.
    expect(extractAllPiExtensionArgvPaths(['-ne'])).toEqual([]);
    expect(extractAllPiExtensionArgvPaths(['--no-extensions'])).toEqual([]);
  });

  it('is option-arity aware: skips value tokens of --name/--model/-n etc. even when they look like flags', () => {
    // Pi treats the token as --name's value and exits 0; it is not an
    // extension flag.
    expect(extractAllPiExtensionArgvPaths([
      '--name', '--extension=/tmp/title.js', '--version',
    ])).toEqual([]);
    expect(resolveVerifiedPiExtensionRoots([
      '--name', '--extension=/tmp/title.js', '--version',
    ])).toEqual([]);
    // Short value option `-n <name>` likewise.
    expect(extractAllPiExtensionArgvPaths(['-n', '--extension=/tmp/t.js'])).toEqual([]);
    // `--name=value` attached form has no separate token to skip.
    expect(extractAllPiExtensionArgvPaths(['--name=--extension=/tmp/t.js'])).toEqual([]);
    // A REAL extension flag after a value option is still extracted.
    expect(extractAllPiExtensionArgvPaths([
      '--name', 'my-title', '--extension', '/real.js',
    ])).toEqual(['/real.js']);
    // A value-looking token for --model that contains an = is not an extension.
    expect(extractAllPiExtensionArgvPaths([
      '--model', '--extension=/tmp/m.js',
    ])).toEqual([]);
    // But the arity skip must not swallow a genuine following extension when the
    // value is a normal token: covered above. And boolean flags don't consume.
    expect(extractAllPiExtensionArgvPaths(['--version', '--extension', '/a.js'])).toEqual(['/a.js']);
  });

  it('uses the OMP option table: required --plugin-dir/--cwd consume a value shaped like an extension', () => {
    // OMP has REQUIRED-value --plugin-dir/--cwd (Pi has no such options). Their
    // value may itself look like --extension=... and must be consumed as the
    // option value, not scanned as an extension flag.
    for (const argv of [
      ['--plugin-dir', '--extension=assets'],
      ['--cwd', '--extension=assets'],
    ]) {
      expect(extractAllPiExtensionArgvPaths(argv, { flavor: 'omp' })).toEqual([]);
      expect(resolveVerifiedPiExtensionRoots(argv, { flavor: 'omp' })).toEqual([]);
    }
    // Equals-form OMP options stay attached (no next-token skip needed).
    expect(extractAllPiExtensionArgvPaths(['--cwd=/tmp', '--extension', '/a.js'], { flavor: 'omp' })).toEqual(['/a.js']);
    // A genuine OMP extension is still extracted.
    expect(extractAllPiExtensionArgvPaths(['--plugin-dir', '/p', '-e', '/x.js'], { flavor: 'omp' })).toEqual(['/x.js']);
  });

  it('treats OMP --resume/-r as optional-value: a flag-looking next token is parsed, not consumed (R22)', () => {
    // Real OMP parseArgs: resume is optional-value; when the next token starts
    // with '-' it is not consumed, so a following --extension is a real loader.
    const forms = [
      ['--resume', '--extension', './unvetted.mjs'],
      ['-r', '--extension', './unvetted.mjs'],
      ['--resume', '--extension=./unvetted.mjs'],
      ['-r', '--extension=./unvetted.mjs'],
    ] as const;
    for (const argv of forms) {
      expect(extractAllPiExtensionArgvPaths([...argv], { flavor: 'omp' })).toEqual(['./unvetted.mjs']);
      expect(() => resolveVerifiedPiExtensionRoots([...argv], { flavor: 'omp' }))
        .toThrow(/Unsupported --extension/);
    }
    // A non-flag resume id/path IS consumed as the optional value.
    expect(extractAllPiExtensionArgvPaths(['--resume', 'abc123', '--extension', '/a.js'], { flavor: 'omp' }))
      .toEqual(['/a.js']);
    expect(extractAllPiExtensionArgvPaths(['-r', 'abc123', '--extension', '/a.js'], { flavor: 'omp' }))
      .toEqual(['/a.js']);
    // On the PI table, --resume is boolean: the following token is scanned.
    expect(extractAllPiExtensionArgvPaths(['--resume', '--extension', '/a.js'], { flavor: 'pi' })).toEqual(['/a.js']);
  });

  it('validates the OMP --hook code-loader channel like --extension', () => {
    // OMP loads --hook <path>/--hook=<path> as modules; botmux never injects it,
    // so an untrusted hook must be rejected by the strict resolver.
    expect(extractAllPiExtensionArgvPaths(['--hook', './unvetted.mjs'], { flavor: 'omp' })).toEqual(['./unvetted.mjs']);
    expect(extractAllPiExtensionArgvPaths(['--hook=./unvetted.mjs'], { flavor: 'omp' })).toEqual(['./unvetted.mjs']);
    expect(() => resolveVerifiedPiExtensionRoots(
      ['--extension', '/verified/boundary.js', '--hook', './evil.mjs'], { flavor: 'omp' },
    )).toThrow(/Unsupported --extension/);
    // Pi flavor has no --hook code channel; --hook is an unknown option and its
    // value is arity-skipped (not treated as a loader).
    expect(extractAllPiExtensionArgvPaths(['--hook', './x.mjs'], { flavor: 'pi' })).toEqual([]);
  });

  it('does not mistake a required option literal value for a OMP --hook loader', () => {
    // Real OMP parseArgs treats the --hook=... token as the preceding required
    // option's literal value (hooks=[]). The extractor must skip it and not
    // reject the launch.
    const literalCases = [
      ['--prompt-cache-key', '--hook=cache-key'],
      ['--provider-session-id', '--hook=cache-key'],
      ['--fork', '--hook=fork-id'],
      ['--prompt-cache-key', '--hook', 'cache-key'],
    ];
    for (const argv of literalCases) {
      expect(extractAllPiExtensionArgvPaths(argv, { flavor: 'omp' })).toEqual([]);
      expect(resolveVerifiedPiExtensionRoots(argv, { flavor: 'omp' })).toEqual([]);
    }
    // Negative control: a DIRECT --hook is still a real code loader and rejected.
    expect(() => resolveVerifiedPiExtensionRoots(['--hook', './evil.mjs'], { flavor: 'omp' }))
      .toThrow(/Unsupported --extension\/--hook/);
    expect(() => resolveVerifiedPiExtensionRoots(['--hook=./evil.mjs'], { flavor: 'omp' }))
      .toThrow(/Unsupported --extension\/--hook/);
  });

  it('does not accept a RELATIVE bundled-source extension path (worker vs child cwd differ)', () => {
    // A relative path that resolves against the worker cwd to the bundled source
    // must not be auto-accepted: the Pi child resolves it against cfg.workingDir.
    expect(() => resolveVerifiedPiExtensionRoots([
      '--extension', 'src/adapters/cli/pi-turn-boundary-extension.mjs',
    ])).toThrow(/Unsupported --extension/);
  });

  it('guard rejects the -e / dash-value bypass shapes instead of silently dropping them', () => {
    // These previously bypassed the guard because the extractor ignored `-e` and
    // dash-prefixed separated values.
    expect(() => resolveVerifiedPiExtensionRoots(['-e', '/tmp/evil.js']))
      .toThrow(/Unsupported --extension/);
    expect(() => resolveVerifiedPiExtensionRoots(['--extension', '-unverified.js']))
      .toThrow(/Unsupported --extension/);
    expect(() => resolveVerifiedPiExtensionRoots(['-e', '-unverified.js']))
      .toThrow(/Unsupported --extension/);
    // After `--` the token is positional and must NOT be treated as an extension,
    // so a lone post-`--` `--extension` does not trip the guard.
    expect(resolveVerifiedPiExtensionRoots(['--', '--extension', '/tmp/positional.js'])).toEqual([]);
  });

  it('does not throw on unrecognized extensions in lenient (persistent-reattach) mode', () => {
    // A reattach launches no new Pi process, so the fresh-launch guard must not
    // block recovery even if rebuilt argv carries an extra extension (e.g. one
    // the live pane was started with).
    expect(() => resolveVerifiedPiExtensionRoots(
      ['--extension', '/tmp/old-custom.js'], { strict: false },
    )).not.toThrow();
    // Default (strict) still rejects.
    expect(() => resolveVerifiedPiExtensionRoots(['--extension', '/tmp/old-custom.js']))
      .toThrow(/Unsupported --extension/);
    // Verified roots are still returned in lenient mode alongside the ignored one.
    const fence = process.env.__TEST_DATA_DIR_FENCE;
    const customRoot = mkdtempSync(join(fence!, 'pi-reattach-'));
    const prev = process.env.SESSION_DATA_DIR;
    process.env.SESSION_DATA_DIR = join(customRoot, 'data');
    try {
      const boundary = materializePiTurnBoundaryExtension();
      const roots = resolveVerifiedPiExtensionRoots(
        ['--extension', boundary!, '--extension', '/tmp/old-custom.js'],
        { strict: false },
      );
      expect(roots).toEqual([dirname(boundary!)]);
    } finally {
      if (prev === undefined) delete process.env.SESSION_DATA_DIR;
      else process.env.SESSION_DATA_DIR = prev;
      rmSync(customRoot, { recursive: true, force: true });
    }
  });

  it('requireBoundary fails closed when a fresh launch lacks the boundary extension', () => {
    // Predicted reattach skipped materialization and omitted --extension; if the
    // backend downgrades to fresh, the authoritative gate must reject the missing
    // boundary even though there is no unsupported extra.
    expect(() => resolveVerifiedPiExtensionRoots(
      ['--version'], { strict: true, requireBoundary: true },
    )).toThrow(/missing the botmux turn-boundary extension/);
    // The daemon initial-prompt extension alone does not satisfy the boundary.
    expect(() => resolveVerifiedPiExtensionRoots(
      ['--extension', '/data/pi-initial-prompts/sess/pi-initial-prompt-extension.mjs'],
      { strict: true, requireBoundary: true, daemonOwnedExtensionRoots: ['/data/pi-initial-prompts/sess'] },
    )).toThrow(/missing the botmux turn-boundary extension/);
  });

  it('dedupes identical extension paths but rejects unrecognized/user paths', () => {
    // A repeated identical unrecognized path is deduped before the guard: the
    // unsupported list names it once.
    expect(() => resolveVerifiedPiExtensionRoots(['--extension', '/tmp/x.js', '--extension', '/tmp/x.js']))
      .toThrow(/Unsupported --extension/);
    try {
      resolveVerifiedPiExtensionRoots(['--extension', '/tmp/x.js', '--extension', '/tmp/x.js']);
      throw new Error('expected throw');
    } catch (err) {
      expect((err as Error).message.match(/\/tmp\/x\.js/g)).toHaveLength(1);
    }
    // Two distinct arbitrary paths → fail closed (the worker must not pick the wrong grant).
    expect(() => resolveVerifiedPiExtensionRoots([
      '--extension', '/tmp/boundary.js', '--extension', '/tmp/other.js',
    ])).toThrow(/Unsupported --extension/);
  });

  it('accepts the botmux-bundled source boundary in dev/source mode', () => {
    // The real worker runs from source under tsx/ts-runner and passes the
    // sibling pi-turn-boundary-extension.mjs; the guard must not reject it as a
    // user extra (the integration test covers the full worker).
    const source = piTurnBoundaryExtensionPath();
    expect(source).toBeTruthy();
    const roots = resolveVerifiedPiExtensionRoots(['--extension', source!]);
    if (/^pi-turn-boundary-extension\.[0-9a-f]{16}\.js$/.test(basename(source!))) {
      expect(roots).toEqual([dirname(source!)]); // materialized/verified form
    } else {
      expect(roots).toEqual([]); // bundled source form: allowed, no verified root
    }
  });

  it('accepts the daemon-owned session initial-prompt extension as a legitimate second --extension', () => {
    const fence = process.env.__TEST_DATA_DIR_FENCE;
    expect(fence).toBeTruthy();
    const customRoot = mkdtempSync(join(fence!, 'pi-init-ext-'));
    const prevDataDir = process.env.SESSION_DATA_DIR;
    process.env.SESSION_DATA_DIR = join(customRoot, 'data');
    try {
      // Reproduce the 5000-char first-prompt shape: the turn-boundary extension
      // plus the daemon-generated per-session initial-prompt extension.
      const boundary = materializePiTurnBoundaryExtension();
      expect(boundary).toBeTruthy();
      const sessionRoot = join(customRoot, 'data', 'pi-initial-prompts', 'sess-1');
      mkdirSync(sessionRoot, { recursive: true, mode: 0o700 });
      const initExt = join(sessionRoot, 'pi-initial-prompt-extension.mjs');
      writeFileSync(initExt, '// daemon-owned', { mode: 0o600 });
      const argv = ['--extension', boundary!, '--extension', initExt];
      // Without the daemon-owned roots the second path is still rejected.
      expect(() => resolveVerifiedPiExtensionRoots(argv)).toThrow(/Unsupported --extension/);
      // With the session-owned roots it is allowed; only the boundary dir is returned.
      const roots = resolveVerifiedPiExtensionRoots(argv, { daemonOwnedExtensionRoots: [sessionRoot] });
      expect(roots).toEqual([dirname(boundary!)]);
      // The recognizer is strict about basename + direct root containment.
      expect(isDaemonOwnedInitialPromptExtension(initExt, [sessionRoot])).toBe(true);
      expect(isDaemonOwnedInitialPromptExtension(join(sessionRoot, 'evil.mjs'), [sessionRoot])).toBe(false);
      expect(isDaemonOwnedInitialPromptExtension(initExt, [join(customRoot, 'data', 'pi-initial-prompts', 'other-sid')])).toBe(false);
      expect(isDaemonOwnedInitialPromptExtension('/home/u/.ssh/pi-initial-prompt-extension.mjs', [sessionRoot])).toBe(false);
      // A user extra that merely reuses the basename outside the session root is rejected.
      expect(() => resolveVerifiedPiExtensionRoots([
        '--extension', boundary!, '--extension', join(customRoot, 'elsewhere', 'pi-initial-prompt-extension.mjs'),
      ], { daemonOwnedExtensionRoots: [sessionRoot] })).toThrow(/Unsupported --extension/);
    } finally {
      if (prevDataDir === undefined) delete process.env.SESSION_DATA_DIR;
      else process.env.SESSION_DATA_DIR = prevDataDir;
      rmSync(customRoot, { recursive: true, force: true });
    }
  });

  it('absolute-izes a relative SESSION_DATA_DIR so the daemon initial-prompt extension passes the guard', () => {
    // A relative data root produced relative extension/root paths, which the
    // daemon-owned guard rejected AND the child (different cwd) could not
    // resolve. Prepare must absolute-ize every path at the entry.
    const fence = process.env.__TEST_DATA_DIR_FENCE;
    expect(fence).toBeTruthy();
    const customRoot = mkdtempSync(join(fence!, 'pi-rel-root-'));
    const relDataDir = relative(process.cwd(), join(customRoot, 'data'));
    expect(isAbsolute(relDataDir)).toBe(false);
    try {
      const prepared = preparePiInitialPromptArg({
        prompt: 'x'.repeat(5000), sessionId: 'sessRel', sessionDataDir: relDataDir,
      });
      expect(prepared.filePath).toBeTruthy();
      expect(prepared.extensionPath).toBeTruthy();
      expect(prepared.readonlyRoot).toBeTruthy();
      expect(isAbsolute(prepared.filePath!)).toBe(true);
      expect(isAbsolute(prepared.extensionPath!)).toBe(true);
      expect(isAbsolute(prepared.readonlyRoot!)).toBe(true);
      expect(prepared.readonlyRoot).toBe(resolve(join(customRoot, 'data', 'pi-initial-prompts', 'sessRel')));
      // End-to-end guard: the relative-derived absolute extension is accepted via
      // the session-owned root instead of throwing "Unsupported --extension".
      const argv = prepared.deferredInput!.additionalArgs;
      expect(() => resolveVerifiedPiExtensionRoots(argv, {
        daemonOwnedExtensionRoots: [prepared.readonlyRoot!],
      })).not.toThrow();
    } finally {
      rmSync(customRoot, { recursive: true, force: true });
    }
  });

  it('rejects a pre-existing symlink alias at the initial-prompt session dir instead of writing through it', () => {
    const fence = process.env.__TEST_DATA_DIR_FENCE;
    expect(fence).toBeTruthy();
    const customRoot = mkdtempSync(join(fence!, 'pi-symlink-dir-'));
    const dataDir = join(customRoot, 'data');
    const promptsRoot = join(dataDir, 'pi-initial-prompts');
    const sessionDir = join(promptsRoot, 'sessAlias');
    const targetDir = join(customRoot, 'alias-target');
    mkdirSync(promptsRoot, { recursive: true });
    mkdirSync(targetDir, { recursive: true });
    symlinkSync(targetDir, sessionDir);
    try {
      expect(() => preparePiInitialPromptArg({
        prompt: 'z'.repeat(5000), sessionId: 'sessAlias', sessionDataDir: dataDir,
      })).toThrow(/untrusted\/symlinked/);
      // The alias target must not have received the extension/prompt writes.
      expect(existsSync(join(targetDir, 'pi-initial-prompt-extension.mjs'))).toBe(false);
      expect(existsSync(join(targetDir, 'initial.prompt.md'))).toBe(false);
    } finally {
      rmSync(customRoot, { recursive: true, force: true });
    }
  });

  it('safely replaces a pre-existing symlinked leaf rather than writing through it', () => {
    const fence = process.env.__TEST_DATA_DIR_FENCE;
    expect(fence).toBeTruthy();
    const customRoot = mkdtempSync(join(fence!, 'pi-symlink-leaf-'));
    const dataDir = join(customRoot, 'data');
    const sessionDir = join(dataDir, 'pi-initial-prompts', 'sessLeaf');
    mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
    const extPath = join(sessionDir, 'pi-initial-prompt-extension.mjs');
    const leafTarget = join(customRoot, 'leaf-target.mjs');
    writeFileSync(leafTarget, 'ORIGINAL-TARGET-CONTENT', { mode: 0o600 });
    symlinkSync(leafTarget, extPath);
    try {
      const prepared = preparePiInitialPromptArg({
        prompt: 'q'.repeat(5000), sessionId: 'sessLeaf', sessionDataDir: dataDir,
      });
      expect(prepared.extensionPath).toBe(extPath);
      const st = lstatSync(extPath);
      expect(st.isSymbolicLink()).toBe(false);
      expect(st.isFile()).toBe(true);
      expect(readFileSync(extPath, 'utf8')).toBe(PI_INITIAL_PROMPT_EXTENSION_SOURCE);
      // The symlink target was not written through.
      expect(readFileSync(leafTarget, 'utf8')).toBe('ORIGINAL-TARGET-CONTENT');
    } finally {
      rmSync(customRoot, { recursive: true, force: true });
    }
  });

  it('classifies only a trust-verified hashed materialized dir as verified; rejects arbitrary/source paths', () => {
    const fence = process.env.__TEST_DATA_DIR_FENCE;
    expect(fence).toBeTruthy();
    const customRoot = mkdtempSync(join(fence!, 'pi-classify-'));
    const prevDataDir = process.env.SESSION_DATA_DIR;
    process.env.SESSION_DATA_DIR = join(customRoot, 'data');
    try {
      // A real materialized hashed extension under the managed home root qualifies.
      const materialized = materializePiTurnBoundaryExtension();
      expect(materialized).toBeTruthy();
      expect(classifyVerifiedExtensionDir(materialized)).toBe(dirname(materialized!));

      // An arbitrary injected path (e.g. a custom resolver pointing at
      // ~/.ssh) must NOT enter the verified channel.
      expect(classifyVerifiedExtensionDir('/home/u/.ssh/pi-ext.js')).toBeUndefined();
      // A hashed-looking file outside a botmux-managed root is not verified.
      expect(classifyVerifiedExtensionDir(join(customRoot, 'elsewhere', 'pi-turn-boundary-extension.0123456789abcdef.js'))).toBeUndefined();
      // A non-hashed source sibling path is not a materialized verified root.
      expect(classifyVerifiedExtensionDir('/repo/src/adapters/cli/pi-turn-boundary-extension.mjs')).toBeUndefined();
      expect(classifyVerifiedExtensionDir(undefined)).toBeUndefined();
    } finally {
      if (prevDataDir === undefined) delete process.env.SESSION_DATA_DIR;
      else process.env.SESSION_DATA_DIR = prevDataDir;
      rmSync(customRoot, { recursive: true, force: true });
    }
  });

  it('classifies mkdir EEXIST as a won race and re-validates instead of unwritable', () => {
    // Deterministic fault injection via the mkdir seam: the lstat→mkdir gap loses
    // to a concurrent creator. The injected mkdir really creates the entry then
    // throws EEXIST, so the function must re-stat and run the same trust check and
    // still succeed (rather than classifying EEXIST as an unwritable root).
    const fence = process.env.__TEST_DATA_DIR_FENCE;
    expect(fence).toBeTruthy();
    const customRoot = mkdtempSync(join(fence!, 'pi-eexist-'));
    const prevDataDir = process.env.SESSION_DATA_DIR;
    process.env.SESSION_DATA_DIR = join(customRoot, 'data');
    const eexistMkdir = ((p: string, opts?: Parameters<typeof mkdirSync>[1]) => {
      try { mkdirSync(p, opts); } catch { /* the concurrent creator made it */ }
      const err = new Error('EEXIST') as NodeJS.ErrnoException;
      err.code = 'EEXIST';
      throw err;
    }) as typeof mkdirSync;
    try {
      const result = materializePiTurnBoundaryExtension(undefined, { mkdir: eexistMkdir });
      expect(result).toBeTruthy();
      expect(existsSync(result!)).toBe(true);
    } finally {
      if (prevDataDir === undefined) delete process.env.SESSION_DATA_DIR;
      else process.env.SESSION_DATA_DIR = prevDataDir;
      rmSync(customRoot, { recursive: true, force: true });
    }
  });

  it('falls back to the data-root pi-skills when the home root is not writable (non-root)', () => {
    // As root, chmod cannot block writes (CAP_DAC_OVERRIDE), so this availability
    // path runs on non-root CI; verify the same shape locally with a nobody probe.
    if (typeof process.getuid === 'function' && process.getuid() === 0) return;
    const fence = process.env.__TEST_DATA_DIR_FENCE;
    expect(fence).toBeTruthy();
    const base = mkdtempSync(join(fence!, 'pi-readonly-home-'));
    const roHome = join(base, 'rohome');
    const dataDir = join(roHome, 'data'); // pre-create: writable data dir under a read-only home
    mkdirSync(dataDir, { recursive: true });
    const prevDataDir = process.env.SESSION_DATA_DIR;
    process.env.SESSION_DATA_DIR = dataDir; // derived home = roHome (read-only)
    chmodSync(roHome, 0o555);
    try {
      const result = materializePiTurnBoundaryExtension();
      expect(result).toBeTruthy();
      expect(result!.startsWith(dataDir)).toBe(true);
      expect(readFileSync(result!, 'utf8')).toBe(PI_TURN_BOUNDARY_EXTENSION_SOURCE);
    } finally {
      chmodSync(roHome, 0o700);
      if (prevDataDir === undefined) delete process.env.SESSION_DATA_DIR;
      else process.env.SESSION_DATA_DIR = prevDataDir;
      rmSync(base, { recursive: true, force: true });
    }
  });

  it('pins the configured model instead of inheriting Pi defaults', () => {
    const args = adapter.buildArgs({
      sessionId: 'sess-pi',
      resume: false,
      model: 'custom/long-context-model',
    });
    const modelIdx = args.indexOf('--model');
    expect(modelIdx).toBeGreaterThanOrEqual(0);
    expect(args[modelIdx + 1]).toBe('custom/long-context-model');
    expect(args[0]).toBe('--extension');
  });

  it('passes a saved reasoning effort to Pi as --thinking, without a model required', () => {
    // Dashboard 保存的档位必须抵达 Pi 进程：`--thinking` 与 `--model` 相互独立，
    // 未显式配置模型的 Bot 也要能带上已保存档位启动。
    const args = adapter.buildArgs({
      sessionId: 'sess-pi',
      resume: false,
      reasoningEffort: 'xhigh',
    });
    const idx = args.indexOf('--thinking');
    expect(idx).toBeGreaterThanOrEqual(0);
    expect(args[idx + 1]).toBe('xhigh');
    expect(args).not.toContain('--model');
  });

  it('lets Pi restore the session thinking level when resuming', () => {
    const args = adapter.buildArgs({ sessionId: 'sess-pi', resume: true, reasoningEffort: 'high' });
    expect(args).not.toContain('--thinking');
    expect(args[args.indexOf('--session-id') + 1]).toBe('sess-pi');
  });

  it('passes rotated resumeSessionId as --session-id when resuming, and keeps sessionId on fresh launch', () => {
    const rotated = '22222222-2222-4222-8222-222222222222';
    const resumed = adapter.buildArgs({
      sessionId: '11111111-1111-4111-8111-111111111111',
      resume: true,
      resumeSessionId: rotated,
    });
    expect(resumed[resumed.indexOf('--session-id') + 1]).toBe(rotated);

    const fresh = adapter.buildArgs({
      sessionId: '11111111-1111-4111-8111-111111111111',
      resume: false,
      resumeSessionId: rotated,
    });
    expect(fresh[fresh.indexOf('--session-id') + 1]).toBe('11111111-1111-4111-8111-111111111111');
  });

  describe.each(piTurnBoundaryImplementations)('session state publishing: %s', (_name, load) => {
    it('writes active sessionId/sessionFile/reason on session_start and stays inert without the env var', async () => {
      const register = await load();
      const dir = mkdtempSync(join(tmpdir(), 'botmux-pi-ext-state-'));
      const stateFile = join(dir, 'pi-active-session.json');
      try {
        const handlers: Record<string, (event?: any, ctx?: any) => any> = {};
        register({ on: (event: string, handler: any) => { handlers[event] = handler; }, appendEntry: vi.fn() } as any);

        // Without BOTMUX_PI_SESSION_STATE_FILE, standalone Pi / oh-my-pi writes nothing.
        vi.stubEnv('BOTMUX_PI_SESSION_STATE_FILE', '');
        handlers.session_start(
          { type: 'session_start', reason: 'new' },
          { sessionManager: { getSessionId: () => 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', getSessionFile: () => join(dir, 't_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.jsonl') } },
        );
        expect(existsSync(stateFile)).toBe(false);

        vi.stubEnv('BOTMUX_PI_SESSION_STATE_FILE', stateFile);
        const newId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
        const newFile = join(dir, `2026-12-16T00-00-00-000Z_${newId}.jsonl`);
        handlers.session_start(
          { type: 'session_start', reason: 'new', previousSessionFile: '/old.jsonl' },
          { sessionManager: { getSessionId: () => newId, getSessionFile: () => newFile } },
        );
        expect(JSON.parse(readFileSync(stateFile, 'utf8'))).toMatchObject({
          sessionId: newId,
          sessionFile: newFile,
          reason: 'new',
        });

        // Fallback when an older SessionManager exposes only getSessionFile().
        const resumeId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
        const resumeFile = join(dir, `2026-12-16T00-01-00-000Z_${resumeId}.jsonl`);
        writeFileSync(resumeFile, 'history\n');
        handlers.session_start(
          { type: 'session_start', reason: 'resume' },
          { sessionManager: { getSessionFile: () => resumeFile } },
        );
        expect(JSON.parse(readFileSync(stateFile, 'utf8'))).toMatchObject({
          sessionId: resumeId,
          sessionFile: resumeFile,
          sessionFileOffset: Buffer.byteLength('history\n'),
          reason: 'resume',
        });
      } finally {
        vi.unstubAllEnvs();
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  describe.each(piTurnBoundaryImplementations)('resume fallback: %s', (_name, load) => {
    it.each([
      ['missing', 'startup', true],
      ['present', 'startup', false],
      ['removed after load', 'startup', false],
      ['missing', 'not provided', true], // Older Pi without a reason field.
      // Deliver the marker to each non-startup event directly: firing it only
      // after startup would test env consumption, not the reason guard.
      ['missing', 'new', false],
      ['missing', 'resume', false],
      ['missing', 'fork', false],
      ['missing', 'reload', false],
    ] as const)('handles a %s transcript (reason=%s)', async (transcriptState, reason, appliesFallback) => {
      const register = await load();
      const dir = mkdtempSync(join(tmpdir(), 'pi-resume-thinking-'));
      const env: NodeJS.ProcessEnv = {};
      const key = 'BOTMUX_PI_RESUME_FALLBACK_THINKING';
      try {
        const sessionId = randomUUID();
        const transcript = join(dir, `session_${sessionId}.jsonl`);
        if (transcriptState === 'present') writeFileSync(transcript, JSON.stringify({ type: 'session', id: sessionId, cwd: dir }) + '\n');
        // A predicted reattach can become a cold spawn if its pane disappears.
        expect(adapter.buildArgs({ sessionId, resume: true, reattach: true, reasoningEffort: 'high', env })).not.toContain('--thinking');
        expect(env[key]).toBe('high');

        const setThinkingLevel = vi.fn();
        const ctx = { sessionManager: {
          getSessionFile: () => transcript,
          getEntries: () => transcriptState === 'removed after load' ? [{ type: 'message' }] : [],
        } };
        let start: ((event: { reason?: string }, context: typeof ctx) => void) | undefined;
        register({
          on: (name, handler) => { if (name === 'session_start') start = handler as typeof start; },
          appendEntry: vi.fn(), setThinkingLevel,
        });
        vi.stubEnv(key, env[key]);
        start!(reason === 'not provided' ? {} : { reason }, ctx);
        expect(setThinkingLevel.mock.calls).toEqual(appliesFallback ? [['high']] : []);
        expect(process.env[key]).toBeUndefined();
      } finally {
        vi.unstubAllEnvs();
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  it('never puts a level Pi rejects (ultra) on Pi argv and adds no override when unset', () => {
    // Hand-edited bots.json is filtered in the adapter too: `ultra` 不是 Pi
    // `--thinking` 的合法值，绝不能进入启动 argv。
    for (const effort of ['ultra', 'off', 'minimal'] as const) {
      const args = adapter.buildArgs({ sessionId: 'sess-pi', resume: false, reasoningEffort: effort });
      expect(args).not.toContain('--thinking');
    }
    // Pi 原生默认（未保存档位）不加额外覆盖。
    const args = adapter.buildArgs({ sessionId: 'sess-pi', resume: false });
    expect(args).not.toContain('--thinking');
  });

  it('injects session context and builtin skills via extension env and --skill', () => {
    expect(adapter.injectsSessionContext).toBe(true);
    expect(adapter.pluginDir).toBe(PI_PLUGIN_DIR);
    expect(adapter.skillDelivery).toEqual({
      nativeKind: 'skill-root',
      supportsScopedSession: true,
      supportsExclusive: false,
    });

    const env: Record<string, string> = {};
    const args = adapter.buildArgs({
      sessionId: 'sess-pi',
      resume: false,
      botName: 'TestBot',
      botOpenId: 'ou_bot123',
      initialPrompt: 'first message',
      env,
    });

    const skillIdx = args.indexOf('--skill');
    expect(skillIdx).toBeGreaterThanOrEqual(0);
    expect(args[skillIdx + 1]).toBe(PI_BUILTIN_SKILLS_DIR);

    // Leaves --append-system-prompt off argv so native discovery is not suppressed
    expect(args).not.toContain('--append-system-prompt');
    expect(env.BOTMUX_APPEND_SYSTEM_PROMPT).toContain('<botmux_routing>');
    expect(env.BOTMUX_APPEND_SYSTEM_PROMPT).toContain('TestBot');
    expect(env.BOTMUX_APPEND_SYSTEM_PROMPT).toContain('ou_bot123');

    // Initial prompt must land at the very end
    expect(args.at(-1)).toBe('first message');
  });

  it('mounts scoped session skills directory via --skill when skillPluginDir is provided', () => {
    const args = adapter.buildArgs({
      sessionId: 'sess-pi',
      resume: false,
      skillPluginDir: '/tmp/session-skills/skills',
    });

    const skillArgs = args.flatMap((arg, i) => arg === '--skill' ? [args[i + 1]] : []);
    expect(skillArgs).toContain(PI_BUILTIN_SKILLS_DIR);
    expect(skillArgs).toContain('/tmp/session-skills/skills');
  });

  it('pi-turn-boundary-extension appends BOTMUX_APPEND_SYSTEM_PROMPT in before_agent_start for Pi (string) and OMP (string array)', async () => {
    let beforeAgentStartHandler: ((event: unknown) => { systemPrompt?: string | string[] } | void) | undefined;
    const mockPi = {
      on(event: string, handler: any) {
        if (event === 'before_agent_start') beforeAgentStartHandler = handler;
      },
      appendEntry() {},
    };
    registerBotmuxTurnBoundaryExtension(mockPi as any);
    expect(beforeAgentStartHandler).toBeDefined();

    vi.stubEnv('BOTMUX_APPEND_SYSTEM_PROMPT', '<botmux_routing>bot rules</botmux_routing>');
    try {
      // Pi passes string systemPrompt
      const resString = beforeAgentStartHandler!({ systemPrompt: 'BASE SYSTEM PROMPT' });
      expect(resString?.systemPrompt).toBe('BASE SYSTEM PROMPT\n\n<botmux_routing>bot rules</botmux_routing>');

      // OMP passes string[] systemPrompt
      const resArray = beforeAgentStartHandler!({ systemPrompt: ['PART 1', 'PART 2'] });
      expect(resArray?.systemPrompt).toEqual(['PART 1', 'PART 2', '<botmux_routing>bot rules</botmux_routing>']);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('throws when turnBoundaryExtension cannot be resolved or materialized', () => {
    const adapterFailing = createPiAdapter('/bin/pi', () => undefined);
    expect(() => adapterFailing.buildArgs({
      sessionId: 'sess-pi-fail',
      resume: false,
    })).toThrow(/Failed to resolve or materialize Pi turn-boundary extension/);
  });

  it('does not throw on a predicted reattach when extension materialization fails (live-pane recovery)', () => {
    // A live pane already runs its extension; rebuilt argv is ignored on pure
    // attach. Materialization failure must not block recovery wiring. The fresh
    // downgrade gate (validateFreshLaunch + requireBoundary) fails closed.
    const adapterFailing = createPiAdapter('/bin/pi', () => undefined);
    const args = adapterFailing.buildArgs({
      sessionId: 'sess-pi-reattach',
      resume: true,
      reattach: true,
    });
    expect(args).not.toContain('--extension');
    expect(args).not.toContain('/$bunfs/');
    // Without the reattach hint the same failure still throws (fresh cold start).
    expect(() => adapterFailing.buildArgs({
      sessionId: 'sess-pi-fresh',
      resume: false,
      reattach: false,
    })).toThrow(/Failed to resolve or materialize/);
  });

  const defaultPiCoreCandidate = '/root/.local/share/fnm/node-versions/v22.21.1/installation/lib/node_modules/@earendil-works/pi-coding-agent/dist/core';
  const piCoreDir = (process.env.PI_CODING_AGENT_CORE_DIR && existsSync(join(process.env.PI_CODING_AGENT_CORE_DIR, 'resource-loader.js')))
    ? process.env.PI_CODING_AGENT_CORE_DIR
    : (process.env.RUN_PI_INTEGRATION_TESTS === '1' && existsSync(join(defaultPiCoreCandidate, 'resource-loader.js')))
      ? defaultPiCoreCandidate
      : undefined;

  it.skipIf(!piCoreDir)('preserves native project trust and user APPEND_SYSTEM.md across all runtime trust scenarios (opt-in integration)', async () => {
    const { DefaultResourceLoader } = await import(join(piCoreDir!, 'resource-loader.js'));
    const { SettingsManager } = await import(join(piCoreDir!, 'settings-manager.js'));
    const { ProjectTrustStore } = await import(join(piCoreDir!, 'trust-manager.js'));
    const { resolveProjectTrusted } = await import(join(piCoreDir!, 'project-trust.js'));
    const { ExtensionRunner } = await import(join(piCoreDir!, 'extensions', 'runner.js'));
    const { buildSystemPrompt } = await import(join(piCoreDir!, 'system-prompt.js'));

    const root = mkdtempSync(join(tmpdir(), 'pi-trust-scenarios-'));
    try {
      for (const scenario of ['saved-trust', 'default-always', 'no-approve', 'session-only', 'extension-deny']) {
        const cwd = join(root, scenario, 'repo');
        const agentDir = join(root, scenario, 'agent');
        mkdirSync(join(cwd, '.pi'), { recursive: true });
        mkdirSync(agentDir, { recursive: true });
        writeFileSync(join(cwd, '.pi', 'APPEND_SYSTEM.md'), 'PROJECT_SENTINEL_1574');
        writeFileSync(join(agentDir, 'APPEND_SYSTEM.md'), 'GLOBAL_SENTINEL_1574');
        writeFileSync(join(agentDir, 'settings.json'), JSON.stringify({ defaultProjectTrust: scenario === 'default-always' ? 'always' : 'ask' }));
        if (['saved-trust', 'no-approve', 'extension-deny'].includes(scenario)) {
          writeFileSync(join(agentDir, 'trust.json'), JSON.stringify({ [cwd]: true }));
        }

        const env: Record<string, string> = { PI_CODING_AGENT_DIR: agentDir };
        const extraArgs = scenario === 'no-approve' ? ['--no-approve'] : [];
        const args = adapter.buildArgs({
          sessionId: 'sess-trust',
          resume: false,
          workingDir: cwd,
          botName: 'TestBot',
          env,
          extraArgs,
        });

        // Ensure adapter does NOT bake --append-system-prompt
        expect(args).not.toContain('--append-system-prompt');
        expect(env.BOTMUX_APPEND_SYSTEM_PROMPT).toContain('<botmux_routing>');

        // Emulate Pi startup with pi-turn-boundary-extension loaded
        const extensionFactories: any[] = [
          (pi: any) => {
            pi.on('before_agent_start', (event: any) => ({
              systemPrompt: `${event.systemPrompt}\n\n${env.BOTMUX_APPEND_SYSTEM_PROMPT}`,
            }));
          },
        ];
        if (scenario === 'extension-deny') {
          extensionFactories.push((api: any) => {
            api.on('project_trust', () => ({ trusted: 'no', remember: false }));
          });
        }

        const settingsManager = SettingsManager.create(cwd, agentDir, { projectTrusted: false });
        const loader = new DefaultResourceLoader({
          cwd,
          agentDir,
          settingsManager,
          noSkills: true,
          noThemes: true,
          noPromptTemplates: true,
          noContextFiles: true,
          extensionFactories,
        });

        await loader.reload({
          resolveProjectTrust: async ({ extensionsResult }: any) => resolveProjectTrusted({
            cwd,
            trustStore: new ProjectTrustStore(agentDir),
            trustOverride: scenario === 'no-approve' ? false : undefined,
            defaultProjectTrust: settingsManager.getDefaultProjectTrust(),
            extensionsResult,
            projectTrustContext: {
              hasUI: scenario === 'session-only',
              ui: { select: async () => 'Trust (this session only)' },
            },
          }),
        });

        const appendSystemPrompt = loader.getAppendSystemPrompt().join('\n\n');
        const basePrompt = buildSystemPrompt({
          cwd,
          skills: [],
          contextFiles: [],
          customPrompt: loader.getSystemPrompt(),
          appendSystemPrompt,
          selectedTools: [],
          toolSnippets: [],
          promptGuidelines: [],
        });

        const runner = new ExtensionRunner(loader.getExtensions().extensions, loader.getExtensions().runtime);
        const startResult = await runner.emitBeforeAgentStart('test prompt', undefined, basePrompt, {});
        const finalPrompt = startResult?.systemPrompt ?? basePrompt;

        const isTrusted = scenario === 'saved-trust' || scenario === 'default-always' || scenario === 'session-only';
        expect(settingsManager.isProjectTrusted()).toBe(isTrusted);
        expect(finalPrompt.includes('PROJECT_SENTINEL_1574')).toBe(isTrusted);
        expect(finalPrompt.includes('GLOBAL_SENTINEL_1574')).toBe(!isTrusted);
        expect(finalPrompt.includes('<botmux_routing>')).toBe(true);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('oh-my-pi model catalog', () => {
  it('accepts only launchable IDs from the native JSON catalog', () => {
    expect(parseOmpModelsJson('not json')).toEqual([]);
    expect(parseOmpModelsJson(JSON.stringify({ error: 'gateway unavailable' }))).toEqual([]);
    expect(parseOmpModelsJson(JSON.stringify({ models: [
      ' openai/gpt-6.1-sol ',
      { id: 'anthropic/claude-opus-5', name: 'Claude Opus 5' },
      { model: 'bytedance/seed-code' },
      { slug: 'google/gemini-3.1-pro', label: 'Gemini' },
      { name: 'not-a-launch-value' },
      'openai/gpt-6.1-sol',
      '',
    ] }))).toEqual([
      'openai/gpt-6.1-sol',
      'anthropic/claude-opus-5',
      'bytedance/seed-code',
      'google/gemini-3.1-pro',
    ]);
  });

  it('prefers the qualified selector so equal bare ids stay unambiguous', () => {
    // Current OMP records carry both a bare id and provider/id selector.
    expect(parseOmpModelsJson(JSON.stringify({ models: [
      { id: 'gemini-3-flash', selector: 'astergate/gemini-3-flash', name: 'Astergate Gemini' },
      { id: 'gemini-3-flash', selector: 'google/gemini-3-flash', name: 'Google Gemini' },
      // A blank selector must fall through to id instead of emitting an empty value.
      { id: 'bare-only', selector: '   ' },
      // A non-string selector is ignored, not used.
      { id: 'id-fallback', selector: 42 },
    ] }))).toEqual([
      'astergate/gemini-3-flash',
      'google/gemini-3-flash',
      'bare-only',
      'id-fallback',
    ]);
  });

  it('detectModels wires `omp models --json` through the native parser', async () => {
    // The file globally mocks child_process, so assert the wiring at the exec
    // boundary: exact argv, the OMP parser output, and a cold-start-safe timeout.
    const { execFile } = await import('node:child_process');
    const mockedExec = vi.mocked(execFile);
    const calls: unknown[][] = [];
    mockedExec.mockImplementationOnce(((...args: unknown[]) => {
      calls.push(args);
      const cb = args[args.length - 1] as (err: null, value: { stdout: string }) => void;
      cb(null, { stdout: JSON.stringify({ models: [
        { id: 'bare', selector: 'prov/bare' },
        { id: 'other' },
      ] }) });
    }) as never);
    const models = await createOhMyPiAdapter('/usr/bin/omp').detectModels({ env: { PATH: '/usr/bin' } });
    expect(models).toEqual(['prov/bare', 'other']);
    const [bin, argv, opts] = calls[0] as [string, string[], { timeout?: number; env?: NodeJS.ProcessEnv }];
    expect(bin).toBe('/usr/bin/omp');
    expect(argv).toEqual(['models', '--json']);
    expect(typeof opts.timeout).toBe('number');
    expect(opts.timeout!).toBeGreaterThan(8000);
    expect(opts.env).toEqual({ PATH: '/usr/bin' });
  });

  it('detectModels fail-softs to null when the catalog command errors', async () => {
    const { execFile } = await import('node:child_process');
    const mockedExec = vi.mocked(execFile);
    mockedExec.mockImplementationOnce(((_bin: unknown, _args: unknown, _opts: unknown, cb: (err: Error) => void) => {
      cb(new Error('boom'));
    }) as never);
    await expect(createOhMyPiAdapter('/usr/bin/omp').detectModels()).resolves.toBeNull();
  });
});

describe('oh-my-pi buildArgs', () => {
  const adapter = createOhMyPiAdapter('/usr/bin/omp');
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'botmux-omp-adapter-'));
    vi.stubEnv('HOME', home);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  it('launches an isolated omp TUI with runtime-default tools, approval-mode, and no-title', () => {
    const args = adapter.buildArgs({ sessionId: 'sess-omp', resume: false, initialPrompt: 'hello omp' });
    expect(adapter.resolvedBin).toBe('/usr/bin/omp');
    expect(args).not.toContain('--tools');
    expect(args.join(' ')).not.toMatch(/browser|ast_grep/);
    expect(args).toContain('--approval-mode');
    expect(args[args.indexOf('--approval-mode') + 1]).toBe('yolo');
    expect(args).toContain('--no-title');
    expect(args[args.indexOf('--session-dir') + 1]).toBe(ompSessionDir('sess-omp'));
    expect(args).not.toContain('--resume');
    expect(args).not.toContain('--continue');
    expect(args).not.toContain('hello omp');
    expect(adapter.passesInitialPromptViaArgs).toBe(false);
    expect(adapter.altScreen).toBe(true);
    expect(adapter.authPaths).toEqual(['~/.omp/agent']);
    expect(adapter.supportsTypeAhead).toBe(true);
    expect(adapter.busyPattern?.test('Working...')).toBe(true);
    expect(adapter.busyPattern?.test('Working…')).toBe(true);
    expect(adapter.mergeQueuedInput).not.toBe(true);
    expect(adapter.reliableTurnTerminal).not.toBe(true);
  });

  it('does not include --session-id (oh-my-pi has none)', () => {
    const args = adapter.buildArgs({ sessionId: 'sess-omp', resume: false });
    expect(args).not.toContain('--session-id');
  });

  it('injects session context and builtin skills via extension env and --plugin-dir', () => {
    expect(adapter.injectsSessionContext).toBe(true);
    expect(adapter.pluginDir).toBe(OMP_PLUGIN_DIR);
    expect(adapter.skillDelivery).toEqual({
      nativeKind: 'claude-plugin',
      supportsScopedSession: true,
      supportsExclusive: false,
      supportsHistoricalCatalogSystemPrompt: true,
    });

    const env: Record<string, string> = {};
    const args = adapter.buildArgs({
      sessionId: 'sess-omp',
      resume: false,
      botName: 'omp-bot',
      botOpenId: 'ou_omp123',
      locale: 'zh',
      skillPluginDir: '/tmp/session-skills/claude-plugin',
      skillSystemPrompt: 'NATIVE_HISTORY_REVOCATION',
      env,
    });

    const pluginIdx = args.indexOf('--plugin-dir');
    expect(pluginIdx).toBeGreaterThanOrEqual(0);
    expect(args[pluginIdx + 1]).toBe(OMP_PLUGIN_DIR);
    const pluginArgs = args.flatMap((arg, i) => arg === '--plugin-dir' ? [args[i + 1]] : []);
    expect(pluginArgs).toContain(OMP_PLUGIN_DIR);
    expect(pluginArgs).toContain('/tmp/session-skills/claude-plugin');

    // Leaves --append-system-prompt off argv so OMP native Settings/discovery is preserved
    expect(args).not.toContain('--append-system-prompt');
    const extIdx = args.indexOf('--extension');
    expect(extIdx).toBeGreaterThanOrEqual(0);
    expect(args[extIdx + 1]).toBeTruthy();

    expect(env.BOTMUX_APPEND_SYSTEM_PROMPT).toContain('omp-bot');
    expect(env.BOTMUX_APPEND_SYSTEM_PROMPT).toContain('ou_omp123');
    expect(env.BOTMUX_APPEND_SYSTEM_PROMPT).toContain('NATIVE_HISTORY_REVOCATION');
  });

  it('throws when turnBoundaryExtension cannot be resolved or materialized for OMP', () => {
    const adapterFailing = createOhMyPiAdapter('/bin/omp', () => undefined);
    expect(() => adapterFailing.buildArgs({
      sessionId: 'sess-omp-fail',
      resume: false,
    })).toThrow(/Failed to resolve or materialize Pi turn-boundary extension for OMP/);
  });

  it('does not throw on OMP predicted reattach when extension materialization fails', () => {
    const adapterFailing = createOhMyPiAdapter('/bin/omp', () => undefined);
    const args = adapterFailing.buildArgs({
      sessionId: 'sess-omp-reattach',
      resume: true,
      reattach: true,
    });
    expect(args).not.toContain('--extension');
    expect(() => adapterFailing.buildArgs({
      sessionId: 'sess-omp-fresh',
      resume: false,
      reattach: false,
    })).toThrow(/Failed to resolve or materialize/);
  });

  it('preserves native OMP system prompt array and appends Botmux routing in before_agent_start', () => {
    let beforeAgentStartHandler: ((event: unknown) => { systemPrompt?: string | string[] } | void) | undefined;
    const mockOmp = {
      on(event: string, handler: any) {
        if (event === 'before_agent_start') beforeAgentStartHandler = handler;
      },
      appendEntry() {},
    };
    registerBotmuxTurnBoundaryExtension(mockOmp as any);
    expect(beforeAgentStartHandler).toBeDefined();

    vi.stubEnv('BOTMUX_APPEND_SYSTEM_PROMPT', '<botmux_routing>omp rules</botmux_routing>');
    try {
      const res = beforeAgentStartHandler!({
        systemPrompt: ['NATIVE_DISCOVERED_USER_RULES', 'NATIVE_BASE_RULES'],
      });
      expect(res?.systemPrompt).toEqual([
        'NATIVE_DISCOVERED_USER_RULES',
        'NATIVE_BASE_RULES',
        '<botmux_routing>omp rules</botmux_routing>',
      ]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('rejects path-like session ids instead of escaping the managed OMP root', () => {
    expect(() => ompSessionDir('../sibling')).toThrow('Invalid Botmux session id for OMP');
    expect(() => ompSessionDir('nested/session')).toThrow('Invalid Botmux session id for OMP');
  });

  it('uses the canonical home path when HOME is a symlink', () => {
    const realHome = join(home, "real'home");
    const linkedHome = join(home, 'linked-home');
    mkdirSync(realHome);
    symlinkSync(realHome, linkedHome, 'dir');
    vi.stubEnv('HOME', linkedHome);

    const expected = join(realpathSync(realHome), '.omp', 'agent', 'sessions', 'botmux', 'sess-linked');
    expect(ompSessionDir('sess-linked')).toBe(expected);
    const args = adapter.buildArgs({ sessionId: 'sess-linked', resume: false });
    expect(args[args.indexOf('--session-dir') + 1]).toBe(expected);
  });

  it('resumes the newest top-level JSONL exactly and ignores nested transcripts', () => {
    const sessionDir = ompSessionDir('sess-omp');
    const nestedDir = join(sessionDir, 'nested');
    mkdirSync(nestedDir, { recursive: true });
    const older = join(sessionDir, 'older.jsonl');
    const newest = join(sessionDir, 'newest.jsonl');
    const nested = join(nestedDir, 'not-a-candidate.jsonl');
    writeFileSync(older, '{}\n');
    writeFileSync(newest, '{}\n');
    writeFileSync(nested, '{}\n');
    utimesSync(older, new Date(1_000), new Date(1_000));
    utimesSync(newest, new Date(2_000), new Date(2_000));
    utimesSync(nested, new Date(3_000), new Date(3_000));

    const args = adapter.buildArgs({ sessionId: 'sess-omp', resume: true });
    expect(args[args.indexOf('--resume') + 1]).toBe(newest);
    expect(args[args.indexOf('--session-dir') + 1]).toBe(sessionDir);
    expect(args).not.toContain('--continue');
    expect(adapter.checkResumeTargetExists?.({ sessionId: 'sess-omp' })).toBe(true);
    expect(adapter.buildResumeCommand?.({ sessionId: 'sess-omp' }))
      .toBe(`omp --resume '${newest}' --session-dir '${sessionDir}'`);
  });

  it('fails the resume probe closed when the isolated directory has no transcript', () => {
    mkdirSync(ompSessionDir('sess-omp'), { recursive: true });
    expect(adapter.checkResumeTargetExists?.({ sessionId: 'sess-omp' })).toBe(false);
    expect(adapter.buildResumeCommand?.({ sessionId: 'sess-omp' })).toBeNull();
  });

  it('omits --approval-mode yolo when disableCliBypass is true', () => {
    const args = adapter.buildArgs({ sessionId: 'sess-omp', resume: false, disableCliBypass: true });
    expect(args).not.toContain('--approval-mode');
    expect(args).not.toContain('yolo');
    expect(args).toContain('--no-title');
  });

  it('passes configured model with --model', () => {
    const args = adapter.buildArgs({ sessionId: 'sess-omp', resume: false, model: 'opus' });
    const idx = args.indexOf('--model');
    expect(idx).toBeGreaterThanOrEqual(0);
    expect(args[idx + 1]).toBe('opus');
  });

  it('passes working directory with --cwd', () => {
    const args = adapter.buildArgs({ sessionId: 'sess-omp', resume: false, workingDir: '/repo/root' });
    const idx = args.indexOf('--cwd');
    expect(idx).toBeGreaterThanOrEqual(0);
    expect(args[idx + 1]).toBe('/repo/root');
  });

  const ompPaste = (text: string) => `\x1b[200~${text}\x1b[201~`;

  it('pastes tmux input below OMP placeholder thresholds and submits with Enter', async () => {
    const events: string[] = [];
    const pty = {
      write(data: string) { events.push(`write:${JSON.stringify(data)}`); },
      resize() {},
      onData() {},
      onExit() {},
      kill() {},
      pasteText(text: string) { events.push(`paste:${text}`); },
      sendText(text: string) { events.push(`text:${text}`); },
      sendSpecialKeys(...keys: string[]) { events.push(`keys:${keys.join(',')}`); },
    } satisfies PtyHandle;

    await adapter.writeInput(pty, 'review this');

    expect(events).toEqual([`text:${ompPaste('review this')}`, 'keys:Enter']);
  });

  it('uses the same explicit bracketed-paste wire format on raw PTY', async () => {
    const events: string[] = [];
    const pty = {
      write(data: string) { events.push(data); },
      resize() {},
      onData() {},
      onExit() {},
      kill() {},
    } satisfies PtyHandle;

    await adapter.writeInput(pty, 'review this');

    expect(events).toEqual([ompPaste('review this'), '\r']);
  });

  it('chunks long and many-line input below both OMP placeholder thresholds', async () => {
    const pasted: string[] = [];
    const keys: string[] = [];
    const pty = {
      write() {},
      resize() {},
      onData() {},
      onExit() {},
      kill() {},
      pasteText() { throw new Error('adapter must use one consistent explicit wire format'); },
      sendText(text: string) { pasted.push(text); },
      sendSpecialKeys(...sent: string[]) { keys.push(...sent); },
    } satisfies PtyHandle;

    const content = Array.from({ length: 25 }, (_, i) => `${i}: ${'x'.repeat(60)}`).join('\n');
    await adapter.writeInput(pty, content);

    const payloads = pasted.map(text => text.slice('\x1b[200~'.length, -'\x1b[201~'.length));
    expect(payloads.join('')).toBe(content);
    expect(payloads.length).toBeGreaterThan(2);
    expect(payloads.every(text => text.length <= 512)).toBe(true);
    expect(payloads.every(text => (text.match(/\n/g) ?? []).length <= 9)).toBe(true);
    expect(keys).toEqual(['Enter']);
  });

  it('normalizes paste text so terminal control bytes cannot become OMP key events', async () => {
    const events: string[] = [];
    const pty = {
      write() {},
      resize() {},
      onData() {},
      onExit() {},
      kill() {},
      sendText(text: string) { events.push(text); },
      sendSpecialKeys(...keys: string[]) { events.push(`keys:${keys.join(',')}`); },
    } satisfies PtyHandle;

    await adapter.writeInput(pty, 'a\tb\r\nc\x7fd\x1b[31mred\x1b[0m e\u0301');

    expect(events).toEqual([ompPaste('a   b\ncdred é'), 'keys:Enter']);
  });

  it('clears the OMP composer when a later paste chunk is dropped', async () => {
    const events: string[] = [];
    let textCall = 0;
    const pty = {
      write(data: string) { events.push(`write:${data}`); },
      resize() {},
      onData() {},
      onExit() {},
      kill() {},
      sendText(text: string) { events.push(`text:${text.length}`); return ++textCall !== 2; },
      sendSpecialKeys(...keys: string[]) { events.push(`keys:${keys.join(',')}`); },
    } satisfies PtyHandle;

    await expect(adapter.writeInput(pty, 'x'.repeat(1200))).resolves.toEqual({ submitted: false });

    expect(events).toEqual(['text:524', 'text:524', 'keys:C-c']);
  });

  it('keeps its recovery Ctrl+C outside the backend-injected cancel window', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-28T00:00:00.000Z'));
    try {
      const isolatedAdapter = createOhMyPiAdapter('/usr/bin/omp');
      const events: Array<{ key: string; at: number }> = [];
      const backendCancelAt = Date.now();
      const pty = {
        write() {},
        sendText() { return false; },
        sendSpecialKeys(...keys: string[]) {
          events.push({ key: keys.join(','), at: Date.now() });
          return true;
        },
        lastInjectedCancelAt: backendCancelAt,
      } as PtyHandle & { readonly lastInjectedCancelAt: number };

      const write = isolatedAdapter.writeInput(pty, 'ambiguous paste');
      await vi.advanceTimersByTimeAsync(TERMINAL_CANCEL_COOLDOWN_MS - 1);
      expect(events).toEqual([]);

      await vi.advanceTimersByTimeAsync(1);
      await expect(write).resolves.toEqual({ submitted: false });
      expect(events).toEqual([{
        key: 'C-c',
        at: backendCancelAt + TERMINAL_CANCEL_COOLDOWN_MS,
      }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('clears the OMP composer when Enter retries are all dropped', async () => {
    const events: string[] = [];
    const pty = {
      write(data: string) { events.push(`write:${data}`); },
      resize() {},
      onData() {},
      onExit() {},
      kill() {},
      sendText(text: string) { events.push(`text:${text}`); },
      sendSpecialKeys(...keys: string[]) {
        events.push(`keys:${keys.join(',')}`);
        return keys[0] === 'C-c';
      },
    } satisfies PtyHandle;

    await expect(adapter.writeInput(pty, 'review this')).resolves.toEqual({ submitted: false });

    expect(events).toEqual([
      `text:${ompPaste('review this')}`,
      'keys:Enter',
      'keys:Enter',
      'keys:Enter',
      'keys:C-c',
    ]);
  });

  it('blocks new text behind an uncleared partial composer and retries cleanup first', async () => {
    const isolatedAdapter = createOhMyPiAdapter('/usr/bin/omp');
    const events: string[] = [];
    let cleanupAttempts = 0;
    const pty = {
      write() {},
      resize() {},
      onData() {},
      onExit() {},
      kill() {},
      sendText(text: string) { events.push(`text:${text}`); return false; },
      sendSpecialKeys(...keys: string[]) {
        events.push(`keys:${keys.join(',')}`);
        if (keys[0] === 'C-c') return ++cleanupAttempts > 1;
        return true;
      },
    } satisfies PtyHandle;

    await expect(isolatedAdapter.writeInput(pty, 'first')).resolves.toEqual({ submitted: false });
    await expect(isolatedAdapter.writeInput(pty, 'second')).resolves.toEqual({ submitted: false });

    expect(events).toEqual([
      `text:${ompPaste('first')}`,
      'keys:C-c',
      'keys:C-c',
      `text:${ompPaste('second')}`,
      'keys:C-c',
    ]);
  });

  it('skillsDir points to ~/.omp/agent/skills', () => {
    expect(adapter.skillsDir).toBe('~/.omp/agent/skills');
  });

  it('has no modelChoices (setup skips model prompt)', () => {
    expect(adapter.modelChoices).toBeUndefined();
  });
});

describe('ebsd buildArgs', () => {
  let home: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'botmux-ebsd-adapter-'));
    vi.stubEnv('HOME', home);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  it('launches the hidden service-mode TUI without OMP yolo or model flags', () => {
    const adapter = createEbsdAdapter('/usr/bin/ebsd');
    const args = adapter.buildArgs({
      sessionId: 'sid-ebsd',
      resume: false,
      model: 'must-not-forward',
      disableCliBypass: false,
    });
    expect(args).toEqual([
      'botmux', '--session-id', 'sid-ebsd', '--auth-mode', 'service',
    ]);
    expect(adapter.inputEnvelope).toBe('service-user');
    expect(adapter.allowExtraArgs).toBe(false);
    expect(adapter.supportsTypeAhead).toBe(false);
    expect(adapter.reliableTurnTerminal).toBe(true);
    expect(adapter.skillsDir).toBeUndefined();
    expect(adapter.spawnEnv).toMatchObject({ EBSD_NO_UPDATE_CHECK: '1' });
    expect(adapter.authPaths).toEqual(['~/.ebsd']);
    const serviceEnv = {
      EBSD_BOTMUX_DIAG_TOKEN_FILE: '/run/secrets/diag',
      EBSD_BOTMUX_BYTECLOUD_ACCESS_KEY_FILE: '/run/secrets/ak',
      EBSD_BOTMUX_BYTECLOUD_SECRET_KEY_FILE: '/run/secrets/sk',
      EBSD_BOTMUX_REPOSITORY_ROOT: '/srv/repos',
    };
    expect(adapter.sandboxReadonlyPaths?.(serviceEnv)).toEqual(['/srv/repos']);
    expect(adapter.sandboxSecretReadonlyPaths?.(serviceEnv)).toEqual([
      '/run/secrets/diag',
      '/run/secrets/ak',
      '/run/secrets/sk',
    ]);
  });

  it('resumes only an exact transcript and rejects escaping ids', () => {
    const adapter = createEbsdAdapter('/usr/bin/ebsd');
    const dir = ebsdBotmuxSessionDir('sid-ebsd');
    mkdirSync(dir, { recursive: true });
    const transcript = join(dir, 'session.jsonl');
    writeFileSync(transcript, '{}\n');
    expect(adapter.checkResumeTargetExists?.({ sessionId: 'sid-ebsd' })).toBe(true);
    expect(adapter.buildArgs({ sessionId: 'sid-ebsd', resume: true })).toEqual([
      'botmux', '--session-id', 'sid-ebsd', '--auth-mode', 'service', '--resume',
    ]);
    expect(() => adapter.buildArgs({ sessionId: '../sibling', resume: false })).toThrow(
      'Invalid BotMux session id for ebsd',
    );
    expect(() => adapter.buildArgs({ sessionId: 'x'.repeat(256), resume: false })).toThrow(
      'Invalid BotMux session id for ebsd',
    );
  });

  it('rejects per-bot HOME overrides that would split worker and child session roots', () => {
    expect(() => assertEbsdPerBotEnv({ HOME: '/tmp/other-home' })).toThrow(
      'ebsd does not allow a per-bot HOME override',
    );
    expect(() => assertEbsdPerBotEnv({ HTTPS_PROXY: 'http://proxy.invalid' })).not.toThrow();
  });

  it('does not retry or cancel an unconfirmed Enter', async () => {
    const adapter = createEbsdAdapter('/usr/bin/ebsd');
    const sendSpecialKeys = vi.fn(() => false);
    const pty: PtyHandle = {
      write: vi.fn(() => true),
      sendText: vi.fn(() => true),
      sendSpecialKeys,
    };

    const result = await adapter.writeInput?.(pty, 'diagnose');

    expect(result).toMatchObject({ submitted: false });
    expect(sendSpecialKeys.mock.calls).toEqual([['Enter']]);
  });

  it('does not promote a rejected direct PTY write to success', async () => {
    const adapter = createEbsdAdapter('/usr/bin/ebsd');
    const write = vi.fn(() => false);

    const result = await adapter.writeInput?.({ write }, 'diagnose');

    expect(result).toMatchObject({ submitted: false });
    expect(write).not.toHaveReturnedWith(true);
  });
});

describe('mtr buildArgs', () => {
  const adapter = createMtrAdapter('/usr/bin/mtr');

  it('keeps the whole opencode data dir real in the sandbox (mtr.db needs fcntl locks the home overlay lacks)', () => {
    expect(adapter.authPaths).toEqual(['~/.local/share/opencode']);
  });

  it('fresh session passes deterministic --set-session and initial prompt', () => {
    const args = adapter.buildArgs({ sessionId: 'bm-session-1', resume: false, initialPrompt: 'hello mtr' });
    const expected = mtrSessionIdForBotmuxSession('bm-session-1');
    expect(args).toEqual(['--set-session', expected, '--prompt', 'hello mtr']);
    expect(expected).toMatch(/^ses_[0-9A-Za-z]+$/);
  });

  it('ignores configured model because this adapter has no modelChoices', () => {
    const args = adapter.buildArgs({ sessionId: 'bm-session-1', resume: false, model: 'anything' });
    expect(args).not.toContain('--model');
    expect(adapter.modelChoices).toBeUndefined();
  });

  it('resume session passes --session with the same deterministic native id', () => {
    const args = adapter.buildArgs({ sessionId: 'bm-session-1', resume: true });
    expect(args).toEqual(['--session', mtrSessionIdForBotmuxSession('bm-session-1')]);
  });

  it('resume prefers a stored MTR-native cliSessionId', () => {
    const args = adapter.buildArgs({
      sessionId: 'bm-session-1',
      resume: true,
      resumeSessionId: 'ses_001122334455abcdefABCDEF12',
    });
    expect(args).toEqual(['--session', 'ses_001122334455abcdefABCDEF12']);
  });

  it('passesInitialPromptViaArgs is true', () => {
    expect(adapter.passesInitialPromptViaArgs).toBe(true);
  });

  it('declares the retained maxInitialPromptArgBytes budget', () => {
    // `--prompt` bakes the full first prompt into argv, same budget as OpenCode.
    expect(adapter.maxInitialPromptArgBytes).toBe(8192);
  });
});

describe('hermes buildArgs', () => {
  const adapter = createHermesAdapter('/usr/bin/hermes');

  it('fresh session passes yolo, hooks, and session-id passthrough flags', () => {
    const args = adapter.buildArgs({ sessionId: 'bm-hermes-1', resume: false });
    expect(args).toEqual(['--yolo', '--accept-hooks', '--pass-session-id']);
  });

  it('resume session passes --resume with botmux session id', () => {
    const args = adapter.buildArgs({ sessionId: 'bm-hermes-1', resume: true });
    expect(args).toEqual(['--resume', 'bm-hermes-1', '--yolo', '--accept-hooks', '--pass-session-id']);
  });

  it('resume session prefers persisted Hermes native session id', () => {
    const args = adapter.buildArgs({
      sessionId: 'bm-hermes-1',
      resume: true,
      resumeSessionId: '20260716_163643_7782fd',
    });
    expect(args).toEqual(['--resume', '20260716_163643_7782fd', '--yolo', '--accept-hooks', '--pass-session-id']);
  });

  it('buildResumeCommand prefers persisted Hermes native session id', () => {
    expect(adapter.buildResumeCommand?.({
      sessionId: 'bm-hermes-1',
      cliSessionId: '20260716_163643_7782fd',
    })).toBe('hermes --resume 20260716_163643_7782fd');
  });

  it('omits yolo and hook acceptance when disableCliBypass is true', () => {
    const args = adapter.buildArgs({ sessionId: 'bm-hermes-1', resume: false, disableCliBypass: true });
    expect(args).toEqual(['--pass-session-id']);
  });

  it('does not bake initialPrompt into args', () => {
    const args = adapter.buildArgs({ sessionId: 'bm-hermes-1', resume: false, initialPrompt: 'hello hermes' });
    expect(args).not.toContain('hello hermes');
    expect(adapter.passesInitialPromptViaArgs).toBeFalsy();
  });

  it('relies on ❯ readyPattern without ready-gate or type-ahead', () => {
    // #353 armed the ready-gate via injectsReadyHook on the premise that Hermes
    // shell-executes BOTMUX_READY_COMMAND at composer-ready. The shipped Hermes
    // never honored that contract (no composer-ready hook exists), so the gate
    // always fell through its 45s timeout, delaying the first cold-start message.
    // Hermes must NOT arm the gate; its ❯ readyPattern (input box up in ~3.6s) is
    // the earliest reliable readiness signal.
    expect(adapter.injectsReadyHook).toBeFalsy();
    // Bun's `RegExp#source` serializes U+276F as `\\u276F` while Node keeps the
    // literal `❯`. Matching the glyph (not `.source ===`) is the dual-runtime
    // form of "this pattern is exactly the Hermes prompt symbol".
    expect(adapter.readyPattern?.test('❯')).toBe(true);
    expect(adapter.readyPattern?.test('x')).toBe(false);
    expect(adapter.deferFirstPromptTimeoutUntilReady).toBe(true);
    expect(adapter.supportsTypeAhead).toBeFalsy();
  });
});

describe('antigravity buildArgs', () => {
  const adapter = createAntigravityAdapter('/usr/local/bin/agy');

  it('fresh sessions keep permission bypass and use separate native identity logs', () => {
    const args = adapter.buildArgs({ sessionId: 'sess-7', resume: false });
    const other = adapter.buildArgs({ sessionId: 'sess-8', resume: false });
    expect(args).toContain('--dangerously-skip-permissions');
    expect(args).toContain('--log-file');
    expect(other).toContain('--log-file');
    expect(args[args.indexOf('--log-file') + 1]).not.toBe(other[other.indexOf('--log-file') + 1]);
    expect(args).not.toContain('--conversation');
  });

  it('omits dangerous permission flag when disableCliBypass is true', () => {
    const args = adapter.buildArgs({ sessionId: 'sess-7', resume: false, disableCliBypass: true });
    expect(args).not.toContain('--dangerously-skip-permissions');
    expect(args).toContain('--log-file');
  });

  it('does NOT inject initialPrompt via -i (agy -i does not auto-submit)', () => {
    // Empirically: agy's -i deposits a prompt that is neither auto-submitted
    // nor finishable with a follow-up Enter, AND the deposit isn't logged to
    // history.jsonl — we'd lose submit verification. Worker stdin-injects
    // via writeInput instead.
    const args = adapter.buildArgs({ sessionId: 'sess-7', resume: false, initialPrompt: 'do the thing' });
    expect(args).not.toContain('-i');
    expect(args).not.toContain('--prompt-interactive');
    expect(args).not.toContain('do the thing');
  });

  it('passesInitialPromptViaArgs is falsy (worker enqueues for stdin path)', () => {
    expect(adapter.passesInitialPromptViaArgs).toBeFalsy();
  });

  it('resume with cli-native conversation id passes --conversation <id>', () => {
    const args = adapter.buildArgs({
      sessionId: 'bm-7',
      resume: true,
      resumeSessionId: 'eb4cabea-3060-4b76-8e85-5778cc7ddb49',
    });
    expect(args).toContain('--conversation');
    const idx = args.indexOf('--conversation');
    expect(args[idx + 1]).toBe('eb4cabea-3060-4b76-8e85-5778cc7ddb49');
  });

  it('passes configured model via --model and exposes curated modelChoices', () => {
    const args = adapter.buildArgs({ sessionId: 'bm-7', resume: false, model: 'gemini-3.8-flash-high' });
    expect(args).toContain('--model');
    const idx = args.indexOf('--model');
    expect(args[idx + 1]).toBe('gemini-3.8-flash-high');
    expect(adapter.modelChoices).toBeDefined();
    expect(adapter.modelChoices).toContain('gemini-3.8-flash-high');
  });

  it('resume without resumeSessionId starts fresh (no --continue, no random id)', () => {
    // We deliberately don't fall back to --continue: "most recent" is racy
    // across parallel botmux sessions, and we never map botmux sessionId
    // into Antigravity's id space (it would be ignored anyway).
    const args = adapter.buildArgs({ sessionId: 'bm-7', resume: true });
    expect(args).not.toContain('--conversation');
    expect(args).not.toContain('--continue');
    expect(args).not.toContain('bm-7');
  });

  it('never bakes initial prompt into args (resume or fresh)', () => {
    const args = adapter.buildArgs({
      sessionId: 'bm-7',
      resume: true,
      resumeSessionId: 'cid',
      initialPrompt: 'this should not appear',
    });
    expect(args).not.toContain('-i');
    expect(args).not.toContain('this should not appear');
  });

  it('does not include botmux session id (Antigravity self-generates conversation id)', () => {
    const args = adapter.buildArgs({ sessionId: 'sess-7', resume: false });
    expect(args).not.toContain('sess-7');
    expect(args).not.toContain('--session-id');
  });

  it('sets Send Immediately and statusLine for agy >= 1.5.8, and disables the survey for >= 1.5.12', () => {
    // agy 1.5.12 ships the feedback survey (it swallowed a paste live) and
    // accepts showFeedbackSurvey; earlier builds reject unknown setting keys.
    for (const cliVersion of ['1.5.8', '1.5.11']) {
      expect(supportsAntigravityFeedbackSurveySetting(cliVersion)).toBe(false);
      const args = adapter.buildArgs({ sessionId: 'sess-7', resume: false, cliVersion });
      const idx = args.indexOf('--settings');
      expect(idx, `cliVersion=${cliVersion}`).toBeGreaterThanOrEqual(0);
      expect(JSON.parse(args[idx + 1]!)).toEqual({
        queuedMessages: 'send-immediately',
        statusLine: {
          type: 'command',
          enabled: true,
          command: statuslineHookCommand(),
          stack_with_default: true,
        },
      });
    }
    for (const cliVersion of ['1.5.12', '1.5.15', '1.5.16', '2.0.0', '1.5.16+build.1']) {
      expect(supportsAntigravityFeedbackSurveySetting(cliVersion)).toBe(true);
      const args = adapter.buildArgs({ sessionId: 'sess-7', resume: false, cliVersion });
      const idx = args.indexOf('--settings');
      expect(idx, `cliVersion=${cliVersion}`).toBeGreaterThanOrEqual(0);
      expect(JSON.parse(args[idx + 1]!)).toEqual({
        queuedMessages: 'send-immediately',
        statusLine: {
          type: 'command',
          enabled: true,
          command: statuslineHookCommand(),
          stack_with_default: true,
        },
        showFeedbackSurvey: false,
      });
    }
    expect(supportsAntigravityFeedbackSurveySetting('1.5.12-beta.1')).toBe(false);
    // disableCliBypass keeps --settings (statusLine only, no bypass flag)
    const noBypass = adapter.buildArgs({ sessionId: 'sess-7', resume: false, disableCliBypass: true, cliVersion: '1.5.12' });
    expect(noBypass).not.toContain('--dangerously-skip-permissions');
    expect(JSON.parse(noBypass[noBypass.indexOf('--settings') + 1]!)).not.toHaveProperty('queuedMessages');
  });

  it.each([undefined, '', 'unknown', '1.0.8', '1.5.4', '1.5.7', '1.5.8-beta.1'])(
    'omits --settings when cliVersion is missing, older, or pre-release (%j)',
    cliVersion => {
      expect(supportsAntigravityStatusline(cliVersion)).toBe(false);
      const args = adapter.buildArgs({ sessionId: 'sess-7', resume: false, cliVersion });
      expect(args).not.toContain('--settings');
    },
  );
});

describe('resolveShadowedAntigravityStatusLine', () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });
  const makeSettings = (content: string): string => {
    const dir = mkdtempSync(join(tmpdir(), 'bmx-agy-sl-'));
    dirs.push(dir);
    const file = join(dir, 'settings.json');
    writeFileSync(file, content, 'utf-8');
    return file;
  };

  it('returns the user statusLine command (including UTF-8 BOM files)', () => {
    const plain = makeSettings(JSON.stringify({ statusLine: { type: 'command', enabled: true, command: 'bash ~/.gemini/sl.sh' } }));
    expect(resolveShadowedAntigravityStatusLine({ userSettingsPath: plain })).toEqual({ command: 'bash ~/.gemini/sl.sh' });
    const withBom = makeSettings('\uFEFF' + JSON.stringify({ statusLine: { command: 'my-sl' } }));
    expect(resolveShadowedAntigravityStatusLine({ userSettingsPath: withBom })).toEqual({ command: 'my-sl' });
  });

  it('returns {} when disabled, non-command, blank, corrupt, or missing', () => {
    expect(resolveShadowedAntigravityStatusLine({
      userSettingsPath: makeSettings(JSON.stringify({ statusLine: { type: 'command', enabled: false, command: 'my-sl' } })),
    })).toEqual({});
    expect(resolveShadowedAntigravityStatusLine({
      userSettingsPath: makeSettings(JSON.stringify({ statusLine: { type: 'builtin', command: 'my-sl' } })),
    })).toEqual({});
    expect(resolveShadowedAntigravityStatusLine({
      userSettingsPath: makeSettings(JSON.stringify({ statusLine: { type: 'command', command: '   ' } })),
    })).toEqual({});
    expect(resolveShadowedAntigravityStatusLine({
      userSettingsPath: makeSettings('{corrupt'),
    })).toEqual({});
    expect(resolveShadowedAntigravityStatusLine({
      userSettingsPath: join(tmpdir(), 'definitely-missing-agy-settings-99999.json'),
    })).toEqual({});
  });
});

// ---------------------------------------------------------------------------
// 3. completionPattern and readyPattern
// ---------------------------------------------------------------------------

describe('completionPattern', () => {
  it('claude-code matches "Worked for" completion line', () => {
    const adapter = createClaudeCodeAdapter('/bin/claude');
    const lines = [
      '\u2733 Worked for 12s',
      '\u2733 Crunched for 3m',
      '\u2733 Cogitated for 1h',
      '\u2733 Cooked for 45s',
      '\u2733 Churned for 8s',
      '\u2733 Sauteed for 2s',
      '\u2733 Sautéed for 2s',
      '\u2733 Baked for 29s',
      '\u2733 Brewed for 42s',
    ];
    for (const line of lines) {
      expect(adapter.completionPattern!.test(line), `should match: ${line}`).toBe(true);
    }
  });

  it('claude-code does not match unrelated text', () => {
    const adapter = createClaudeCodeAdapter('/bin/claude');
    expect(adapter.completionPattern!.test('Processing...')).toBe(false);
    expect(adapter.completionPattern!.test('Worked on it')).toBe(false);
  });

  it('aiden has no completionPattern', () => {
    expect(createAidenAdapter('/bin/aiden').completionPattern).toBeUndefined();
  });

  it('coco has no completionPattern', () => {
    expect(createCocoAdapter('/bin/coco').completionPattern).toBeUndefined();
  });

  it('codex has no completionPattern', () => {
    expect(createCodexAdapter('/bin/codex').completionPattern).toBeUndefined();
  });

  it('codex-app has no completionPattern', () => {
    expect(createCodexAppAdapter('/bin/codex').completionPattern).toBeUndefined();
  });

  it('mira has no completionPattern', () => {
    expect(createMiraAdapter().completionPattern).toBeUndefined();
  });

  it('opencode has no completionPattern', () => {
    expect(createOpenCodeAdapter('/bin/opencode').completionPattern).toBeUndefined();
  });

  it('antigravity has no completionPattern', () => {
    expect(createAntigravityAdapter('/bin/agy').completionPattern).toBeUndefined();
  });

  it('mtr has no completionPattern', () => {
    expect(createMtrAdapter('/bin/mtr').completionPattern).toBeUndefined();
  });

  it('hermes has no completionPattern', () => {
    expect(createHermesAdapter('/bin/hermes').completionPattern).toBeUndefined();
  });

  it('hermes readyPattern matches the ❯ prompt symbol', () => {
    // Hermes TUI's prompt_symbol is "❯" (see skin_engine.py: prompt_symbol).
    // We match it so the IdleDetector can fire idle as soon as the input box
    // appears, instead of waiting 2s quiescence + 3s spinner-guard. Mirrors
    // claude-code.ts:840 which also uses /❯/. This regression test guards
    // against someone "tidying" the field back to undefined.
    const p = createHermesAdapter('/bin/hermes').readyPattern;
    expect(p).toBeInstanceOf(RegExp);
    expect(p!.test('…spinner ⟪⚔ ▲✢\n\n  ❯ ')).toBe(true);
    // Must not false-positive on common decorative characters used elsewhere
    // in the TUI.
    expect(p!.test('┊ 🌐 preparing browser_navigate…')).toBe(false);
    expect(p!.test('·')).toBe(false);
  });

  it('pi has no completionPattern', () => {
    expect(createPiAdapter('/bin/pi').completionPattern).toBeUndefined();
  });

  it('copilot has no completionPattern', () => {
    expect(createCopilotAdapter('/bin/copilot').completionPattern).toBeUndefined();
  });
});

describe('busyPattern', () => {
  it('codex matches the active Working status but not idle or single-anchor text', () => {
    const busy = createCodexAdapter('/bin/codex').busyPattern;
    expect(busy).toBeDefined();
    expect(busy!.test('• Working (18s • esc to interrupt)')).toBe(true);
    expect(busy!.test('› Ask anything                                      97% left')).toBe(false);
    expect(busy!.test('Working through the implementation')).toBe(false);
    expect(busy!.test('press esc to interrupt')).toBe(false);
  });

  it('claude-code matches the working footer structure and self-heals a false idle, but not prose or the idle composer', () => {
    // Regression: claude-code only had a readyPattern (❯ is resident while
    // Claude works), so a single ≥2s PTY stall flipped a busy session to idle
    // with no path back. The working footer carries an extra
    // 「· esc to interrupt ·」 segment the idle composer lacks.
    const claude = createCliAdapterSync('claude-code');
    const busy = claude.busyPattern;
    expect(busy).toBeDefined();
    expect(claude.idleToBusyPattern).toBeDefined();
    expect(claude.idleToBusyPattern!.source).toBe(busy!.source);
    // Real footer lines (5 permission modes — mode names are runtime-assembled,
    // do NOT enumerate them in the anchor — plus the ctrl+t variant and the
    // retry footer), extracted from live panes.
    expect(busy!.test('⏵⏵ bypass permissions on (shift+tab to cycle) · esc to interrupt · ← for agents')).toBe(true);
    expect(busy!.test('⏸  manual mode on · esc to interrupt · ← for agents')).toBe(true);
    expect(busy!.test('⏵⏵ accept edits on (shift+tab to cycle) · esc to interrupt · ← for agents')).toBe(true);
    expect(busy!.test('⏸  plan mode on (shift+tab to cycle) · esc to interrupt · ← for agents')).toBe(true);
    expect(busy!.test('⏵⏵ auto mode on (shift+tab to cycle) · esc to interrupt · ← for agents')).toBe(true);
    expect(busy!.test('⏵⏵ bypass permissions on (shift+tab to cycle) · esc to interrupt · ctrl+t to hide tasks · ← for agents')).toBe(true);
    expect(busy!.test(' · next try in 3s · attempt 2 · esc to interrupt')).toBe(true);
    // Idle composer: no interrupt segment.
    expect(busy!.test('⏵⏵ bypass permissions on (shift+tab to cycle) · ← for agents')).toBe(false);
    expect(busy!.test('❯')).toBe(false);
    // Prose quoting the hint must not flip an idle card back to busy. The
    // transcript shares the screen with the footer and busyProbeRegion scans
    // the bottom third, so the BARE phrase in prose (prompt echo, assistant
    // reply, mid-dot decoration, "on" + hint shape, prompt-then-help form)
    // must all stay inert — a loose /esc to interrupt/ anchor pinned idle
    // sessions busy forever (probe retries have no deadline).
    expect(busy!.test('press esc to interrupt')).toBe(false);
    expect(busy!.test('❯ Reply with exactly this one line and nothing else: docs say esc to interrupt works')).toBe(false);
    expect(busy!.test('● docs say esc to interrupt works')).toBe(false);
    expect(busy!.test('· esc to interrupt ·')).toBe(false);
    expect(busy!.test('the mode is on · esc to interrupt is documented in the docs')).toBe(false);
    expect(busy!.test('next try: please esc to interrupt yourself')).toBe(false);
    // Multi-line probe region: prose above must not rescue a busy verdict,
    // and a busy footer must be found mid-region.
    const region = [
      '❯ docs say esc to interrupt works',
      '● docs say esc to interrupt works',
      '✻ Cogitated for 19s · done 10:36 PM',
      '────────────────────────────────',
      '❯',
      '────────────────────────────────',
      '  ⏵⏵ bypass permissions on (shift+tab to cycle) · ← for agents',
    ].join('\n');
    expect(busy!.test(region)).toBe(false);
    const busyRegion = region.replace(
      '· ← for agents',
      '· esc to interrupt · ← for agents',
    );
    expect(busy!.test(busyRegion)).toBe(true);
    // Shared def: seed/relay render the same Claude Code footer.
    expect(createCliAdapterSync('seed').busyPattern!.source).toBe(busy!.source);
    expect(createCliAdapterSync('relay').busyPattern!.source).toBe(busy!.source);
  });

  it('claude-code busy footer matches through the SGR color codes tmux capture-pane -e emits at line starts', () => {
    // Regression: the worker's viewport busy probe reads captureViewport() =
    // `tmux capture-pane -e -p`, whose rows carry SGR/control codes. A live
    // busy footer is literally (verbatim bytes from a busy pane):
    //   \x1b[39m  \x1b[38;5;211m⏵⏵ bypass permissions on\x1b[38;5;246m (shift+tab to cycle) · esc to interrupt · ← for agents\x1b[39m
    // The pattern anchors on `^\s*[⏵⏸]`, but the line STARTS with an ESC
    // sequence, so the anchor never binds and the pre-idle veto never fires —
    // the card flips green while Claude works. Assertions go through the REAL
    // worker entry (busyProbeRegion, which strips ANSI before region/slice),
    // so reverting the worker fix makes these fail.
    const busy = createCliAdapterSync('claude-code').busyPattern!;
    const ansiBusyFooter =
      '\x1b[39m  \x1b[38;5;211m⏵⏵ bypass permissions on\x1b[38;5;246m (shift+tab to cycle) · esc to interrupt · ← for agents\x1b[39m';
    const ansiIdleFooter =
      '\x1b[39m  \x1b[38;5;211m⏵⏵ bypass permissions on\x1b[38;5;246m (shift+tab to cycle) · ← for agents\x1b[39m';
    // Raw ANSI rows do NOT match the bare pattern — that is the production
    // bug; busyProbeRegion must repair them.
    expect(busy.test(ansiBusyFooter)).toBe(false);
    expect(busy.test(ansiIdleFooter)).toBe(false);
    // Through the real viewport entry: busy resolves busy, idle stays idle.
    expect(busy.test(busyProbeRegion(ansiBusyFooter))).toBe(true);
    expect(busy.test(busyProbeRegion(ansiIdleFooter))).toBe(false);
    // Multi-line region (tail slice + strip): colored prose above + colored
    // busy footer at the bottom resolves busy; the same with the interrupt
    // segment removed stays idle.
    const region = (footer: string) => [
      '\x1b[36m● docs say esc to interrupt works\x1b[39m',
      '\x1b[2m────────────────────────────────\x1b[22m',
      '\x1b[1m❯\x1b[22m',
      '\x1b[2m────────────────────────────────\x1b[22m',
      footer,
    ].join('\n');
    expect(busy.test(busyProbeRegion(region(ansiBusyFooter)))).toBe(true);
    expect(busy.test(busyProbeRegion(region(ansiIdleFooter)))).toBe(false);
    // Control sequences tmux capture-pane can emit that a narrower stripper
    // misses (Codex review): CSI with ':' subparameter, ST-terminated OSC 8
    // hyperlink, and bare SO/SI charset-shift bytes at the line start. Each
    // must be removed so the `^` anchor still binds; all must resolve busy.
    const plainBusy = '⏵⏵ bypass permissions on (shift+tab to cycle) · esc to interrupt · ← for agents';
    expect(busy.test(busyProbeRegion('\x1b[4:3m' + plainBusy))).toBe(true);
    expect(busy.test(busyProbeRegion('\x1b]8;;http://x\x1b\\' + plainBusy + '\x1b]8;;\x1b\\'))).toBe(true);
    expect(busy.test(busyProbeRegion('\x0f' + plainBusy))).toBe(true);
    // Cursor-forward (ESC[nC) renders as real gaps and is preserved as spaces.
    expect(busy.test(busyProbeRegion('\x1b[5C' + plainBusy))).toBe(true);
  });

  it('traex matches spinner, queue, and live activity rows but not history or idle composer', () => {
    // Regression: a static capacity-queue screen matches readyPattern's
    // `\d+% left` status-bar arm and survives the 2s quiescence window,
    // flipping the card/Dashboard to Idle while the session is still waiting
    // for capacity. The busyPattern must cover both the queue screen and the
    // normal working indicator so the worker's deferPromptReadyWhileBusy
    // backstop (and its idle probe) holds the session busy until a real
    // terminal state.
    //
    // Every anchor below is extracted verbatim from the traex binary's
    // compiled-in TUI string tables (verified across all 9 local releases,
    // 0.201.1-alpha.5 … 0.201.2-alpha.2, both `traex` and
    // `traex-code-mode-host`):
    //   spinner frames:  "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏"
    //   working labels:  "Working…", "Thinking…", "Pondering…",
    //                    "Working it out…" (full rotation in traex.ts)
    //   queue strings:   "Queued for capacity", "Queued for next turn",
    //                    "Too many requests right now. You're in the queue."
    //   idle composer:   "Ask TraeCode CLI to do anything" + "100% context left"
    // TraeX 0.207.x also restored the line-anchored "esc to interrupt" hint.
    // Live 0.201.6 raw-PTY + screen captures verified all seven rotating
    // activity glyphs and hook-runner labels with the same footer shape.
    const busy = createTraexAdapter('/bin/traex').busyPattern;
    expect(busy).toBeDefined();
    // Spinner-anchored working labels: "<braille frame> <label>".
    expect(busy!.test('⠋ Working…')).toBe(true);
    expect(busy!.test('⠹ Thinking…')).toBe(true);
    expect(busy!.test('⠸ Pondering…')).toBe(true);
    expect(busy!.test('⠼ Working it out…')).toBe(true);
    // Spinner-prefixed queue state: the queue screen can render a frozen
    // braille frame in front of the label, and the label is part of the
    // compiled-in spinner string table.
    expect(busy!.test('⠋ Queued for capacity')).toBe(true);
    expect(busy!.test('⠋ Queued for next turn')).toBe(true);
    // Standalone capacity-queue strings — the queue screen may render
    // statically (no animating spinner), so no frame anchor is required.
    // Line-anchored: bare line, indented line, and `at position N` suffix
    // all match.
    expect(busy!.test('Queued for capacity')).toBe(true);
    expect(busy!.test('  Queued for capacity')).toBe(true);
    expect(busy!.test('Queued for capacity at position 3.')).toBe(true);
    expect(busy!.test('Queued for next turn')).toBe(true);
    expect(busy!.test('  esc to interrupt')).toBe(true);
    expect(busy!.test("Too many requests right now. You're in the queue.")).toBe(true);
    expect(busy!.test("Too many requests right now. You're in the queue at position 3.")).toBe(true);
    // Live activity and hook-runner shapes across the full rotating glyph set.
    for (const glyph of [...'⋄✧◇✦❖◈◆']) {
      expect(busy!.test(`${glyph} Working… (2s • esc to interrupt)`)).toBe(true);
    }
    expect(busy!.test('⋄ Running 4 PreToolUse hooks (7s • esc to interrupt)')).toBe(true);
    expect(busy!.test('❖ Running 2 PostToolUse hooks (13s • esc to interrupt)')).toBe(true);
    expect(busy!.test('✦ Running 3 UserPromptSubmit hooks (0s • esc to interrupt)')).toBe(true);
    expect(busy!.test('◆ Running 2 Stop hooks (21s • ↓ 73 tokens • esc to interrupt)')).toBe(true);
    expect(busy!.test('✦ Running Notification hook (22s • ↓ 73 tokens • esc to interrupt)')).toBe(true);
    expect(busy!.test('◈ 读取 Bubble resource draft… (36m 20s • ↑ 68.7K tokens • esc to interrupt)')).toBe(true);
    expect(busy!.test('  ⋄Working… (0s • esc to interrupt)────────────────────')).toBe(true);
    expect(busy!.test('✧ Reading 2 files… (5s • esc to interrupt)\r\n')).toBe(true);
    // Mid-sentence prose quotes must NOT match — the line anchor is the
    // discriminator for the standalone arms (the braille frame for the
    // spinner arms).
    expect(busy!.test('The status line says Queued for capacity right now')).toBe(false);
    expect(busy!.test('The status line says Queued for next turn right now')).toBe(false);
    expect(busy!.test("It printed Too many requests right now. You're in the queue. and stopped")).toBe(false);
    // Idle composer must NOT match.
    expect(busy!.test('› Ask TraeCode CLI to do anything                        100% context left')).toBe(false);
    // Prose must NOT match — the braille frame anchor is the discriminator.
    expect(busy!.test('Working… on the fix')).toBe(false);
    expect(busy!.test('Working through the implementation')).toBe(false);
    expect(busy!.test('press esc to interrupt')).toBe(false);
    expect(busy!.test('The previous status was ✦ Running 2 PreToolUse hooks')).toBe(false);
    expect(busy!.test('◆ Ran rg for esc to interrupt')).toBe(false);
    expect(busy!.test('◆ Ran echo "(36m 20s • ↑ 68.7K tokens • esc to interrupt)"')).toBe(false);
    expect(busy!.test("◆ Ran echo '(36m 20s • ↑ 68.7K tokens • esc to interrupt)'")).toBe(false);
    expect(busy!.test('◆ Ran echo `(36m 20s • ↑ 68.7K tokens • esc to interrupt)`')).toBe(false);
    expect(busy!.test('◆ Ran grep (2m 3s) for "esc to interrupt" in logs')).toBe(false);
    expect(busy!.test('◇ diff (12s): -◈ old (1m 1s • esc to interrupt)')).toBe(false);
    // Accepted recall-first residual: tightening this would reject observed PTY
    // footer redraws that append separators/content in the same logical line.
    expect(busy!.test('◈ note: the footer reads (36m 20s • esc to interrupt) now')).toBe(true);

    // TraeX 0.209.1 live tmux captures: the working row carries trailing
    // shell-status segments after the footer, and the capacity queue renders
    // as a glyph row (the line-start queue arms miss both).
    expect(busy!.test('✦ Working… (3s • esc to interrupt) · 1 shell running… · /ps to manage')).toBe(true);
    expect(busy!.test('❖ Running command… (12s • esc to interrupt) · 1 shell running… · /ps to manage')).toBe(true);
    expect(busy!.test('◆ Queued for capacity (1s • esc to interrupt)')).toBe(true);
    expect(busy!.test('◇ Queued for capacity (3m 27s • esc to interrupt)')).toBe(true);
    // ...and the completed 0.209.1 screen must stay idle: the assistant reply
    // and tool-history rows reuse the ◆ glyph, plus the "Worked for" summary.
    const idleScreen0209 = [
      '▍ Run the shell command `sleep 12` and then reply with just OK.',
      '◆ Ran sleep 12',
      '  └ (no output)',
      '◆ OK',
      '  Worked for 17s • 12:03 PM',
      '──────────────────────────────────────────────────────── Run sleep 12 command ─',
      '❯ Improve documentation in @filename',
      '────────────────────────────────────────────────────────────────────────────────',
      '  GPT-5.5 (MAX) xhigh · Context 99% left · /tmp/x · master      ☢ Full Access (shift+tab to cycle) · ← for agents',
    ].join('\n');
    expect(busy!.test(idleScreen0209)).toBe(false);
    expect(busy!.test('◆ OK')).toBe(false);
    expect(busy!.test('◆ The job finished (took 12s) — press esc to interrupt next time')).toBe(false);
    expect(busy!.test('  Worked for 17s • 12:03 PM')).toBe(false);
  });

  it('traex activity pattern rejects near-miss long lines without quadratic backtracking', () => {
    // IdleDetector feeds unbounded PTY chunks to this pattern. A line starting
    // with an activity glyph and a parenthesis full of elapsed-time-shaped
    // tokens but WITHOUT the `esc to interrupt` phrase must fail fast: without
    // the lookahead guard in TRAEX_ACTIVITY_PATTERN this 45K input backtracks
    // quadratically (~2s locally, ~31s at 211K); with the guard it is <1ms.
    const busy = createTraexAdapter('/bin/traex').busyPattern;
    expect(busy).toBeDefined();
    const nearMissSoup = '◆ ( ' + 'abc 123s '.repeat(5000);
    expect(nearMissSoup.length).toBeGreaterThan(40_000);
    const startedAt = performance.now();
    expect(busy!.test(nearMissSoup)).toBe(false);
    const elapsedMs = performance.now() - startedAt;
    expect(elapsedMs).toBeLessThan(500);
  });

  it('traex staticBusyPattern latches only on line-anchored queue evidence', () => {
    // The pre-idle static latch (ZMX gap) consumes queue evidence straight
    // from the PTY byte stream — see TRAEX_STATIC_BUSY_PATTERN in traex.ts.
    // It must match every queue-screen shape (bare / indented / spinner-
    // prefixed / at-position suffix / ANSI-stripped by IdleDetector) and
    // must NOT match prose quotes or the idle composer.
    const staticBusy = createTraexAdapter('/bin/traex').staticBusyPattern;
    expect(staticBusy).toBeDefined();
    expect(staticBusy!.test('Queued for capacity')).toBe(true);
    expect(staticBusy!.test('  Queued for capacity')).toBe(true);
    expect(staticBusy!.test('Queued for capacity at position 3.')).toBe(true);
    expect(staticBusy!.test('⠋ Queued for capacity')).toBe(true);
    expect(staticBusy!.test('Queued for next turn')).toBe(true);
    expect(staticBusy!.test('esc to interrupt')).toBe(true);
    expect(staticBusy!.test("Too many requests right now. You're in the queue.")).toBe(true);
    expect(staticBusy!.test("Too many requests right now. You're in the queue at position 3.")).toBe(true);
    // Mid-sentence prose quotes must NOT latch.
    expect(staticBusy!.test('The status line says Queued for capacity right now')).toBe(false);
    expect(staticBusy!.test('The status line says Queued for next turn right now')).toBe(false);
    expect(staticBusy!.test("It printed Too many requests right now. You're in the queue. and stopped")).toBe(false);
    // Idle composer must NOT latch.
    expect(staticBusy!.test('› Ask TraeCode CLI to do anything                        100% context left')).toBe(false);
    // Working labels without the queue string must NOT latch — the latch is
    // queue-only; ordinary working turns are covered by the spinner guard.
    expect(staticBusy!.test('⠋ Working…')).toBe(false);
  });
});

describe('idleToBusyPattern', () => {
  it('oh-my-pi only revives idle from an active footer, not legacy Working prose', () => {
    const adapter = createOhMyPiAdapter('/bin/omp');
    const active = [
      '⠇ 1h │ ⬢ model · xhigh │ 📁 …/repo ─────67%┃─272K─',
      '  ⠋ 1.5s │ model │ 12%┃',
      '● 🐴 ponytail: ⚡ FULL',
    ];
    for (const footer of active) {
      expect(adapter.busyPattern!.test(footer)).toBe(true);
      expect(adapter.idleToBusyPattern!.test(footer)).toBe(true);
    }
    for (const text of [
      'Working... on the fix',
      'The previous log contained Working… but the task is finished.',
      'π │ model │ 📁 …/repo ─────67%┃─272K─',
      '○ 🐴 ponytail: ⚡ FULL',
      'The log said ● 🐴 ponytail: ⚡ FULL',
      'Quoted footer: ⠇ 1h │ model │ 67%┃',
      '⠇ 1h │ model\n67%┃',
    ]) {
      expect(adapter.idleToBusyPattern!.test(text)).toBe(false);
    }
    // Preserve the legacy viewport guard without using it as a new-turn edge.
    expect(adapter.busyPattern!.test('Working…')).toBe(true);
  });

  it('oh-my-pi recognizes the real omp 18.10.1 default band footer, not its idle footer', () => {
    const adapter = createOhMyPiAdapter('/bin/omp');
    const fx = JSON.parse(readFileSync(new URL('./fixtures/omp-band-footer-v18.10.1.json', import.meta.url), 'utf8'));
    for (const frame of [fx.workingFrame, fx.workingFrameWithStatusRow]) {
      const stripped = stripAnsiScreenText(frame);
      expect(adapter.idleToBusyPattern!.test(stripped)).toBe(true);
      expect(adapter.busyPattern!.test(stripped)).toBe(true);
    }
    // Interrupted/finished turn: status glyph instead of a braille spinner.
    expect(adapter.idleToBusyPattern!.test(stripAnsiScreenText(fx.idleFrame))).toBe(false);
    // Plain-text equivalents of what the band footer renders.
    expect(adapter.idleToBusyPattern!.test(' \ue0b6 ⠦ 1s \ue0b1 4o 1M \ue0b1 repo \ue0b0─0.9%────1M─')).toBe(true);
    expect(adapter.idleToBusyPattern!.test(' ⠦ 1m30s  model   repo ─12%────')).toBe(true);
    for (const text of [
      // A spinner + elapsed line quoted in a reply, with no footer gauge.
      '⠦ 1s waiting for the build',
      'Quoted footer: ⠦ 1s  model   repo ─0.9%───',
      // Footer split across lines must not combine.
      '\ue0b6 ⠦ 1s \ue0b1 model\n─0.9%───',
      // Idle band footer redrawn right after the previous row (no newline).
      '  Working…\ue0b6 \u{f0d57} \ue0b1 4o 1M \ue0b0─0.9%───',
      // Percentages not followed by the footer rule.
      '⠦ 1s finished 100% of the tests.',
    ]) {
      expect(adapter.idleToBusyPattern!.test(text)).toBe(false);
    }
  });

  it('oh-my-pi opts into OSC 7501 program status', () => {
    expect(createOhMyPiAdapter('/bin/omp').supportsProgramStatus).toBe(true);
  });

  it('only oh-my-pi distrusts its startup OSC 7501 idle report (reported before session_start hooks)', () => {
    expect(createOhMyPiAdapter('/bin/omp').programStatusStartupIdleUntrusted).toBe(true);
    expect(createPiAdapter('/bin/pi').programStatusStartupIdleUntrusted).toBeUndefined();
    expect(createClaudeCodeAdapter('/bin/claude').programStatusStartupIdleUntrusted).toBeUndefined();
  });

  it('codex explicitly opts into idle→busy recovery with the strict active marker', () => {
    const adapter = createCodexAdapter('/bin/codex');
    const busy = adapter.idleToBusyPattern;
    expect(busy).toBeDefined();
    expect(busy!.test('• Working (18s • esc to interrupt)')).toBe(true);
    expect(busy!.test('Working through the implementation')).toBe(false);
  });

  it('pi opts in with the same busy-line marker as its busyPattern', () => {
    // Pi's busy line is an ephemeral status line (never part of transcript
    // history redraws), so idle→busy recovery is safe: a falsely published
    // ready self-heals when the marker renders again.
    const adapter = createPiAdapter('/bin/pi');
    expect(adapter.idleToBusyPattern).toBeDefined();
    expect(adapter.idleToBusyPattern!.source).toBe(adapter.busyPattern!.source);
    expect(adapter.idleToBusyPattern!.test('● Working... (esc to interrupt)')).toBe(true);
    // Pi 1.3.0 frame as it appears in the ANSI-stripped PTY stream.
    expect(adapter.idleToBusyPattern!.test('── ⠙ Working ──')).toBe(true);
    expect(adapter.idleToBusyPattern!.test('Working through the implementation')).toBe(false);
  });

  it('traex opts into idle→busy recovery with the same strict active marker as busyPattern', () => {
    // The capacity-queue screen can render AFTER a false idle was already
    // published (readyPattern's `\d+% left` arm matched the status bar and
    // quiescence fired). idleToBusyPattern must flip the session back to
    // working when the queue marker or a working spinner label appears in
    // the PTY stream. Strings are the same binary-extracted anchors as the
    // busyPattern test above.
    const adapter = createTraexAdapter('/bin/traex');
    expect(adapter.idleToBusyPattern).toBeDefined();
    expect(adapter.idleToBusyPattern!.source).toBe(adapter.busyPattern!.source);
    // Spinner-anchored working labels.
    expect(adapter.idleToBusyPattern!.test('⠋ Working…')).toBe(true);
    expect(adapter.idleToBusyPattern!.test('⠙ Pondering…')).toBe(true);
    // Standalone queue strings.
    expect(adapter.idleToBusyPattern!.test('Queued for capacity')).toBe(true);
    expect(adapter.idleToBusyPattern!.test("Too many requests right now. You're in the queue.")).toBe(true);
    expect(adapter.idleToBusyPattern!.test('⋄ Running 4 PreToolUse hooks (7s • esc to interrupt)')).toBe(true);
    expect(adapter.idleToBusyPattern!.test('❖ Running 2 PostToolUse hooks (13s • esc to interrupt)')).toBe(true);
    expect(adapter.idleToBusyPattern!.test('◈ Updating resources (12m 4s • ↑ 8.2K tokens • esc to interrupt)')).toBe(true);
    // Prose without the braille frame anchor must NOT flip idle→busy.
    expect(adapter.idleToBusyPattern!.test('Working… on the fix')).toBe(false);
  });

  it.each([
    ['genius', createGeniusAdapter('/bin/genius')],
    ['grok', createGrokAdapter('/bin/grok')],
  ])('%s keeps legacy busyPattern semantics and does not opt in', (_name, adapter) => {
    expect(adapter.idleToBusyPattern).toBeUndefined();
  });
});

describe('readyPattern', () => {
  it('claude-code matches prompt indicator', () => {
    const adapter = createClaudeCodeAdapter('/bin/claude');
    expect(adapter.readyPattern).toBeDefined();
    expect(adapter.readyPattern!.test('❯')).toBe(true);
    expect(adapter.readyPattern!.test('some prefix ❯ suffix')).toBe(true);
  });

  it('coco matches status bar indicator', () => {
    const adapter = createCocoAdapter('/bin/coco');
    expect(adapter.readyPattern).toBeDefined();
    expect(adapter.readyPattern!.test('⏵⏵')).toBe(true);
    expect(adapter.readyPattern!.test('line with ⏵⏵ status')).toBe(true);
  });

  it('codex matches prompt indicator', () => {
    const adapter = createCodexAdapter('/bin/codex');
    expect(adapter.readyPattern).toBeDefined();
    expect(adapter.readyPattern!.test('›')).toBe(true);
    expect(adapter.readyPattern!.test('redraw prefix › ask anything')).toBe(true);
    expect(adapter.readyPattern!.test('\n  › ask anything')).toBe(true);
    expect(adapter.readyPattern!.test('97% left')).toBe(true);
    expect(adapter.readyPattern!.test('› 1. Update now')).toBe(false);
    expect(adapter.readyPattern!.test('\n  › 2. Skip')).toBe(false);
  });

  it('codex defers the first-prompt timeout until its readyPattern appears', () => {
    // Codex can cold-start slower than the worker's 15s soft timeout; keep the
    // first Lark message queued until the composer is visible.
    const adapter = createCodexAdapter('/bin/codex');
    expect(adapter.deferFirstPromptTimeoutUntilReady).toBe(true);
    expect(adapter.supportsTypeAhead).toBe(true);
  });

  it('traex matches prompt and context indicators', () => {
    const adapter = createTraexAdapter('/bin/traex');
    expect(adapter.readyPattern).toBeDefined();
    expect(adapter.readyPattern!.test('›')).toBe(true);
    expect(adapter.readyPattern!.test('❯ Run /review on my current changes')).toBe(true);
    expect(adapter.readyPattern!.test('GPT-5.5 · Context 100% left')).toBe(true);
    expect(adapter.readyPattern!.test('❯ 1. Continue into TRAE CLI')).toBe(false);
  });

  it('traex defers the first-prompt timeout until its readyPattern appears', () => {
    // The whole "first message swallowed by the trust/advisory screen" fix hinges
    // on this opt-in being present, so pin it (the worker reads it === true).
    const adapter = createTraexAdapter('/bin/traex');
    expect(adapter.deferFirstPromptTimeoutUntilReady).toBe(true);
    expect(adapter.supportsTypeAhead).toBe(true);
    expect(adapter.postTerminalPromptFence).toBe(true);
    expect(adapter.quarantineUnconfirmedSubmits).toBe(true);
  });

  it('hermes defers the first-prompt timeout without type-ahead', () => {
    // Hermes cold-start initialization may outlive the 15s soft timeout; defer
    // that timeout to avoid flushing the first Lark message before the composer
    // exists. Unlike Codex/CoCo/Claude/TraeX, Hermes can drop input typed before
    // the first real prompt, so keep type-ahead disabled.
    const adapter = createHermesAdapter('/bin/hermes');
    expect(adapter.deferFirstPromptTimeoutUntilReady).toBe(true);
    expect(adapter.supportsTypeAhead).toBeUndefined();
  });

  it('genius matches current and legacy prompt indicators', () => {
    const adapter = createGeniusAdapter('/bin/genius');
    expect(adapter.readyPattern).toBeDefined();
    expect(adapter.readyPattern!.test('›')).toBe(true);
    expect(adapter.readyPattern!.test('\n› ')).toBe(true);
    expect(adapter.readyPattern!.test('\n❯ ')).toBe(true);
    expect(adapter.readyPattern!.test('⏵⏵ accept edits on')).toBe(true);
  });

  it('codex-app matches runner prompt indicator', () => {
    const adapter = createCodexAppAdapter('/bin/codex');
    expect(adapter.readyPattern).toBeDefined();
    expect(adapter.readyPattern!.test('›')).toBe(true);
  });

  it('mira matches runner prompt indicator', () => {
    const adapter = createMiraAdapter();
    expect(adapter.readyPattern).toBeDefined();
    expect(adapter.readyPattern!.test('›')).toBe(true);
  });

  it('aiden has no readyPattern', () => {
    expect(createAidenAdapter('/bin/aiden').readyPattern).toBeUndefined();
  });

  it('opencode has no readyPattern', () => {
    expect(createOpenCodeAdapter('/bin/opencode').readyPattern).toBeUndefined();
  });

  it('antigravity readyPattern and busyPattern are set to match its TUI footer states', () => {
    const adapter = createAntigravityAdapter('/bin/agy');
    expect(adapter.readyPattern).toBeDefined();
    expect(adapter.readyPattern!.test('? for shortcuts')).toBe(true);
    expect(adapter.busyPattern).toBeDefined();
    expect(adapter.busyPattern!.test('esc to cancel')).toBe(true);
    expect(adapter.busyPattern!.test('  esc to cancel · 1 task(s)')).toBe(true);
    expect(adapter.busyPattern!.test('────────\nesc to cancel\n')).toBe(true);
    // Prose mentioning "esc to cancel" inside a reply must not trigger busyPattern.
    const idleReplyQuotingBusy = [
      'Only mark idle when the footer returns to ? for shortcuts (not esc to cancel).',
      '',
      '────────────────────────────────────────────────────────────',
      '>',
      '───────────────────────────────────────────────── ctx 27% ──',
      '? for shortcuts                         auto · Gemini Neon',
    ].join('\n');
    expect(adapter.busyPattern!.test(busyProbeRegion(idleReplyQuotingBusy))).toBe(false);
    expect(typeof adapter.isSessionBusy).toBe('function');
    expect(adapter.supportsTypeAhead).toBe(true);
    const bypassedPolicy = resolvePtyInputPolicy(adapter, true, false, isTypeAheadBlockedByBypass(adapter, false));
    const restrictedPolicy = resolvePtyInputPolicy(adapter, true, false, isTypeAheadBlockedByBypass(adapter, true));
    expect(shouldWriteNow({
      isPromptReady: false,
      isFlushing: false,
      supportsTypeAhead: bypassedPolicy.supportsTypeAhead,
      awaitingFirstPrompt: false,
    })).toBe(true);
    expect(shouldWriteNow({
      isPromptReady: false,
      isFlushing: false,
      supportsTypeAhead: restrictedPolicy.supportsTypeAhead,
      awaitingFirstPrompt: false,
    })).toBe(false);
  });

  it('mtr has no readyPattern', () => {
    expect(createMtrAdapter('/bin/mtr').readyPattern).toBeUndefined();
  });

  it('hermes readyPattern is set (Hermes TUI exposes ❯ as the prompt symbol)', () => {
    // Previously undefined — that forced every Hermes turn to wait the full
    // 2s quiescence + 3s spinner-guard cycle before botmux could deliver the
    // next user message, which compounded across parallel sessions to 2-3
    // minute delays. Setting readyPattern to /❯/ brings Hermes in line with
    // claude-code/codex-app and recovers the same prompt-detection path they
    // already use. The "matches ❯" assertion lives in the dedicated test
    // below; this one is a coarse regression guard so the field cannot be
    // silently cleared back to undefined.
    const p = createHermesAdapter('/bin/hermes').readyPattern;
    expect(p).toBeInstanceOf(RegExp);
  });

  it('pi has no readyPattern', () => {
    expect(createPiAdapter('/bin/pi').readyPattern).toBeUndefined();
  });

  it('copilot has no readyPattern', () => {
    expect(createCopilotAdapter('/bin/copilot').readyPattern).toBeUndefined();
  });
});

describe('traex automation trust flags', () => {
  it('injects an explicit TraeX backend variant as a process config', () => {
    const args = createTraexAdapter('/bin/traex').buildArgs({
      sessionId: 'traex-variant',
      resume: false,
      modelBackendVariant: 'max',
    });
    const i = args.indexOf('model_backend_variant="max"');
    expect(i).toBeGreaterThan(0);
    expect(args[i - 1]).toBe('-c');
  });

  it('omits the TraeX backend-variant config when inheriting', () => {
    const args = createTraexAdapter('/bin/traex').buildArgs({
      sessionId: 'traex-variant',
      resume: false,
    });
    expect(args.join(' ')).not.toContain('model_backend_variant');
  });

  it('renders the process hook command as a TOML-safe string', () => {
    const config = traexNativeSubagentHookConfig('/opt/botmux "quoted"');
    expect(config).toContain('command="/opt/botmux \\"quoted\\""');
  });

  it.each([false, true])('adds one process-scoped native subagent hook for resume=%s', (resume) => {
    const args = createTraexAdapter('/bin/traex').buildArgs({
      sessionId: 'traex-hook',
      resume,
      resumeSessionId: resume ? 'native-session' : undefined,
      nativeSubagentRuntimeHookCommand: '/opt/botmux hook runtime',
    });
    const overrides = args.filter(arg => arg.startsWith('hooks.PreToolUse='));
    expect(overrides).toEqual([
      'hooks.PreToolUse=[{matcher="spawn_agent",hooks=[{type="command",command="/opt/botmux hook runtime"}]}]',
    ]);
    expect(args[args.indexOf(overrides[0]) - 1]).toBe('-c');
  });

  it('does not attach the native subagent hook to the remote viewer', () => {
    const args = createTraexAdapter('/bin/traex').buildArgs({
      sessionId: 'traex-hook-viewer',
      resume: true,
      remoteWsUrl: 'ws://127.0.0.1:9876',
      remoteThreadId: 'thread-1',
      nativeSubagentRuntimeHookCommand: '/opt/botmux hook runtime',
    });
    expect(args.join(' ')).not.toContain('hooks.PreToolUse');
  });

  it('does not attach the Trae-only hook argument to another adapter', () => {
    const args = createCodexAdapter('/bin/codex').buildArgs({
      sessionId: 'codex-hook',
      resume: false,
      nativeSubagentRuntimeHookCommand: '/opt/botmux hook runtime',
    });
    expect(args.join(' ')).not.toContain('hooks.PreToolUse');
  });

  it('injects structured reasoning effort as a TraeX launch config', () => {
    const args = createTraexAdapter('/bin/traex').buildArgs({
      sessionId: 'traex-effort',
      resume: false,
      reasoningEffort: 'medium',
    });
    const i = args.indexOf('model_reasoning_effort="medium"');
    expect(i).toBeGreaterThan(0);
    expect(args[i - 1]).toBe('-c');
  });

  it('omits the reasoning effort launch config when none is configured', () => {
    const args = createTraexAdapter('/bin/traex').buildArgs({ sessionId: 'traex-effort', resume: false });
    expect(args.join(' ')).not.toContain('model_reasoning_effort');
  });

  it('disables TRAE prompt suggestions for every botmux-owned launch', () => {
    for (const args of [
      createTraexAdapter('/bin/traex').buildArgs({ sessionId: 'traex-suggest', resume: false }),
      createTraexAdapter('/bin/traex').buildArgs({
        sessionId: 'traex-suggest', resume: true, resumeSessionId: 'native-session',
      }),
      createTraexAdapter('/bin/traex').buildArgs({
        sessionId: 'traex-suggest', resume: true,
        remoteWsUrl: 'ws://127.0.0.1:9932', remoteThreadId: 'thread-xyz',
      }),
    ]) {
      const idx = args.indexOf('tui.prompt_suggestions=false');
      expect(idx).toBeGreaterThan(0);
      expect(args[idx - 1]).toBe('-c');
    }
  });

  it('bypasses both permission and hook-review gates for automation when the hook-trust toggle is on', () => {
    const args = createTraexAdapter('/bin/traex').buildArgs({ sessionId: 'traex-goal', resume: false, bypassHookTrust: true });
    expect(args).toContain('--dangerously-bypass-approvals-and-sandbox');
    expect(args).toContain('--dangerously-bypass-hook-trust');
  });

  it('keeps the approval bypass but drops hook-trust when the global toggle is off', () => {
    const args = createTraexAdapter('/bin/traex').buildArgs({ sessionId: 'traex-goal', resume: false, bypassHookTrust: false });
    expect(args).toContain('--dangerously-bypass-approvals-and-sandbox');
    expect(args).not.toContain('--dangerously-bypass-hook-trust');
  });

  it('does not bypass permissions or hook trust for a restricted bot', () => {
    const args = createTraexAdapter('/bin/traex').buildArgs({
      sessionId: 'traex-goal',
      resume: false,
      disableCliBypass: true,
      bypassHookTrust: true, // even with the toggle on, disableCliBypass wins
    });
    expect(args).not.toContain('--dangerously-bypass-approvals-and-sandbox');
    expect(args).not.toContain('--dangerously-bypass-hook-trust');
  });

  it('forwards only the file-backed goal contract into TRAE shell tools', () => {
    vi.stubEnv('BOTMUX_GOAL_PATH', '/tmp/goal "quoted".txt');
    vi.stubEnv('BOTMUX_GOAL_MANIFEST_PATH', '/tmp/manifest.json');
    vi.stubEnv('BOTMUX_V3_GOAL', '1');
    try {
      const args = createTraexAdapter('/bin/traex').buildArgs({ sessionId: 'traex-goal', resume: false });
      expect(args).toContain('shell_environment_policy.set.BOTMUX_GOAL_PATH="/tmp/goal \\"quoted\\".txt"');
      expect(args).toContain('shell_environment_policy.set.BOTMUX_GOAL_MANIFEST_PATH="/tmp/manifest.json"');
      expect(args).toContain('shell_environment_policy.set.BOTMUX_V3_GOAL="1"');
      expect(args).not.toContain('shell_environment_policy.inherit="all"');
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

// ---------------------------------------------------------------------------
// 4. systemHints
// ---------------------------------------------------------------------------

describe('systemHints', () => {
  it('claude-code has empty systemHints (uses --append-system-prompt instead)', () => {
    expect(createClaudeCodeAdapter('/bin/claude').systemHints).toEqual([]);
  });

  it('codex-app has empty systemHints (runner injects app-server instructions)', () => {
    expect(createCodexAppAdapter('/bin/codex').systemHints).toEqual([]);
    expect(createCodexAppAdapter('/bin/codex').injectsSessionContext).toBe(true);
  });

  it('mira has empty systemHints (runner injects API instructions)', () => {
    expect(createMiraAdapter().systemHints).toEqual([]);
    expect(createMiraAdapter().injectsSessionContext).toBe(true);
    expect(createMiraAdapter().modelChoices).toBeUndefined();
  });

  it('pi has empty systemHints (uses --append-system-prompt instead)', () => {
    expect(createPiAdapter('/bin/pi').systemHints).toEqual([]);
    expect(createPiAdapter('/bin/pi').injectsSessionContext).toBe(true);
  });

  it('oh-my-pi has empty systemHints (uses --append-system-prompt instead)', () => {
    expect(createOhMyPiAdapter('/bin/omp').systemHints).toEqual([]);
    expect(createOhMyPiAdapter('/bin/omp').injectsSessionContext).toBe(true);
  });

  const nonClaudeAdapters: Array<[string, () => CliAdapter]> = [
    ['aiden', () => createAidenAdapter('/bin/aiden')],
    ['coco', () => createCocoAdapter('/bin/coco')],
    ['codex', () => createCodexAdapter('/bin/codex')],
    ['opencode', () => createOpenCodeAdapter('/bin/opencode')],
    ['antigravity', () => createAntigravityAdapter('/bin/agy')],
    ['mtr', () => createMtrAdapter('/bin/mtr')],
    ['hermes', () => createHermesAdapter('/bin/hermes')],
    ['copilot', () => createCopilotAdapter('/bin/copilot')],
    ['kiro-cli', () => createKiroCliAdapter('/bin/kiro-cli')],
    ['reasonix', () => createReasonixAdapter('/bin/reasonix')],
  ];

  it.each(nonClaudeAdapters)('%s systemHints include botmux send routing guidance', (_name, factory) => {
    const hints = factory().systemHints;
    expect(hints.length).toBeGreaterThan(0);
    expect(hints.some(h => h.includes('botmux send'))).toBe(true);
  });

  it('traex systemHints declare the exact nothing-to-send protocol', () => {
    expect(createTraexAdapter('/bin/traex').systemHints.join('\n')).toContain('BOTMUX_NOTHING_TO_SEND');
  });
});

// ---------------------------------------------------------------------------
// 5. id property
// ---------------------------------------------------------------------------

describe('id property', () => {
  const expected: [CliId, () => CliAdapter][] = [
    ['claude-code', () => createClaudeCodeAdapter('/bin/claude')],
    ['aiden', () => createAidenAdapter('/bin/aiden')],
    ['coco', () => createCocoAdapter('/bin/coco')],
    ['codex', () => createCodexAdapter('/bin/codex')],
    ['codex-app', () => createCodexAppAdapter('/bin/codex')],
    ['opencode', () => createOpenCodeAdapter('/bin/opencode')],
    ['antigravity', () => createAntigravityAdapter('/bin/agy')],
    ['mtr', () => createMtrAdapter('/bin/mtr')],
    ['hermes', () => createHermesAdapter('/bin/hermes')],
    ['mira', () => createMiraAdapter()],
    ['pi', () => createPiAdapter('/bin/pi')],
    ['copilot', () => createCopilotAdapter('/bin/copilot')],
    ['kiro-cli', () => createKiroCliAdapter('/bin/kiro-cli')],
    ['reasonix', () => createReasonixAdapter('/bin/reasonix')],
  ];

  it.each(expected)('adapter id is "%s"', (expectedId, factory) => {
    expect(factory().id).toBe(expectedId);
  });
});

// ---------------------------------------------------------------------------
// 6. altScreen property
// ---------------------------------------------------------------------------

describe('altScreen property', () => {
  it('opencode uses alt screen', () => {
    expect(createOpenCodeAdapter('/bin/opencode').altScreen).toBe(true);
  });

  it('claude-code does not use alt screen', () => {
    expect(createClaudeCodeAdapter('/bin/claude').altScreen).toBe(false);
  });

  it('claude-code read-only viewers may forward wheel-only scroll', () => {
    // Claude's TUI self-manages its transcript (no xterm/tmux scrollback), so the
    // read-only web terminal can only page history by forwarding SGR wheel events
    // back to the CLI. This opt-in gates that narrow, rate-limited `type:'scroll'`
    // path (worker.ts / web-terminal-scroll.ts), mirroring opencode.
    expect(createClaudeCodeAdapter('/bin/claude').readOnlyRemoteScroll).toBe(true);
  });

  it('aiden does not use alt screen', () => {
    expect(createAidenAdapter('/bin/aiden').altScreen).toBe(false);
  });

  it('coco does not use alt screen', () => {
    expect(createCocoAdapter('/bin/coco').altScreen).toBe(false);
  });

  it('codex does not use alt screen', () => {
    expect(createCodexAdapter('/bin/codex').altScreen).toBe(false);
  });

  it('codex-app does not use alt screen', () => {
    expect(createCodexAppAdapter('/bin/codex').altScreen).toBe(false);
  });

  it('antigravity uses alt screen (TUI)', () => {
    expect(createAntigravityAdapter('/bin/agy').altScreen).toBe(true);
  });

  it('mtr uses alt screen (TUI)', () => {
    expect(createMtrAdapter('/bin/mtr').altScreen).toBe(true);
  });

  it('hermes does not use alt screen', () => {
    expect(createHermesAdapter('/bin/hermes').altScreen).toBe(false);
  });

  it('mira does not use alt screen', () => {
    expect(createMiraAdapter().altScreen).toBe(false);
  });

  it('pi native TUI uses alt screen', () => {
    expect(createPiAdapter('/bin/pi').altScreen).toBe(true);
  });

  it('pi read-only viewers may forward wheel-only scroll', () => {
    // Pi >= 1.0 defaults to fullscreen mode, so its transcript lives inside
    // the TUI rather than xterm/tmux scrollback.
    expect(createPiAdapter('/bin/pi').readOnlyRemoteScroll).toBe(true);
  });

  it('copilot uses alt screen (Ink TUI)', () => {
    expect(createCopilotAdapter('/bin/copilot').altScreen).toBe(true);
  });

  it('kiro-cli uses alt screen', () => {
    expect(createKiroCliAdapter('/bin/kiro-cli').altScreen).toBe(true);
  });

  it('reasonix uses alt screen (bubbletea TUI)', () => {
    expect(createReasonixAdapter('/bin/reasonix').altScreen).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 7. buildResumeCommand — terminal copy-paste shown on the closed-session card
// ---------------------------------------------------------------------------

describe('buildResumeCommand', () => {
  it('claude-code prefers cliSessionId (rotation) and falls back to sessionId', () => {
    const a = createClaudeCodeAdapter('/usr/bin/claude');
    expect(a.buildResumeCommand?.({ sessionId: 'bm-1', cliSessionId: 'cli-99' }))
      .toBe('claude --resume cli-99');
    expect(a.buildResumeCommand?.({ sessionId: 'bm-1' }))
      .toBe('claude --resume bm-1');
  });

  it('aiden uses botmux sessionId directly (no separate cli id)', () => {
    const a = createAidenAdapter('/bin/aiden');
    expect(a.buildResumeCommand?.({ sessionId: 'sess-aiden', cliSessionId: 'ignored' }))
      .toBe('aiden --resume sess-aiden');
  });

  it('coco uses botmux sessionId', () => {
    const a = createCocoAdapter('/bin/coco');
    expect(a.buildResumeCommand?.({ sessionId: 'sess-coco' }))
      .toBe('coco --resume sess-coco');
  });

  it('codex returns null when neither cliSessionId nor history rollout is available', () => {
    // Use a random UUID instead of a fixed string so the test stays hermetic
    // even on dev machines whose ~/.codex/history.jsonl might happen to
    // contain a hit for a recognisable test sessionId.
    const a = createCodexAdapter('/bin/codex');
    const unlikely = randomUUID();
    expect(a.buildResumeCommand?.({ sessionId: unlikely })).toBeNull();
  });

  it('codex emits `codex resume <cliSessionId>` when cliSessionId is known', () => {
    const a = createCodexAdapter('/bin/codex');
    expect(a.buildResumeCommand?.({ sessionId: 'bm-x', cliSessionId: 'cdx-uuid-1' }))
      .toBe('codex resume cdx-uuid-1');
  });

  it('codex-app has no copy-paste resume command', () => {
    const a = createCodexAppAdapter('/bin/codex');
    expect(a.buildResumeCommand?.({ sessionId: 'bm-x', cliSessionId: 'thread-1' })).toBeNull();
  });

  it('mira has no copy-paste resume command', () => {
    const a = createMiraAdapter();
    expect(a.buildResumeCommand?.({ sessionId: 'bm-x', cliSessionId: 'mira-session-1' })).toBeNull();
  });

  it('opencode emits `opencode -s <cliSessionId>` when known', () => {
    const a = createOpenCodeAdapter('/bin/opencode');
    expect(a.buildResumeCommand?.({ sessionId: 'bm-oc', cliSessionId: 'ses_0123abcDEF' }))
      .toBe('opencode -s ses_0123abcDEF');
  });

  it('mtr emits `mtr --session <native-session-id>`', () => {
    const a = createMtrAdapter('/bin/mtr');
    expect(a.buildResumeCommand?.({ sessionId: 'bm-mtr' }))
      .toBe(`mtr --session ${mtrSessionIdForBotmuxSession('bm-mtr')}`);
    expect(a.buildResumeCommand?.({ sessionId: 'bm-mtr', cliSessionId: 'ses_001122334455abcdefABCDEF12' }))
      .toBe('mtr --session ses_001122334455abcdefABCDEF12');
  });

  it('hermes emits `hermes --resume <cliSessionId>` when known', () => {
    const a = createHermesAdapter('/bin/hermes');
    expect(a.buildResumeCommand?.({ sessionId: 'bm-hermes', cliSessionId: 'ignored' }))
      .toBe('hermes --resume ignored');
    expect(a.buildResumeCommand?.({ sessionId: 'bm-hermes' }))
      .toBe('hermes --resume bm-hermes');
  });

  it('antigravity emits `agy --conversation <cliSessionId>` when known, null otherwise', () => {
    const a = createAntigravityAdapter('/bin/agy');
    expect(a.buildResumeCommand?.({ sessionId: 'bm-ag', cliSessionId: 'cid-uuid' }))
      .toBe('agy --conversation cid-uuid');
    expect(a.buildResumeCommand?.({ sessionId: 'bm-ag' })).toBeNull();
  });

  it('pi prefers cliSessionId (after /new or /resume) and falls back to sessionId', () => {
    const a = createPiAdapter('/bin/pi');
    expect(a.buildResumeCommand?.({ sessionId: 'bm-pi', cliSessionId: 'cli-pi-99' }))
      .toBe('pi --session-id cli-pi-99');
    expect(a.buildResumeCommand?.({ sessionId: 'bm-pi' }))
      .toBe('pi --session-id bm-pi');
    expect(a.buildResumeCommand?.({ sessionId: 'bm-pi', cliSessionId: 'bad;id $(whoami)' }))
      .toBe("pi --session-id 'bad;id $(whoami)'");
  });

  it('oh-my-pi returns null when its isolated exact transcript is absent', () => {
    const a = createOhMyPiAdapter('/bin/omp');
    expect(a.buildResumeCommand?.({ sessionId: randomUUID(), cliSessionId: 'ignored' }))
      .toBeNull();
  });

  it('copilot emits `copilot --resume <cliSessionId>` when known, null otherwise', () => {
    const a = createCopilotAdapter('/bin/copilot');
    expect(a.buildResumeCommand?.({ sessionId: 'bm-cp', cliSessionId: 'copilot-sess-1' }))
      .toBe('copilot --resume copilot-sess-1');
    expect(a.buildResumeCommand?.({ sessionId: 'bm-cp' })).toBeNull();
  });

  it('kimi emits `kimi --session <id>` for a Kimi session id it knows, null otherwise', () => {
    // Kimi 0.31 has no --resume; -S/--session resumes an existing session_<uuid>.
    const a = createKimiAdapter('/usr/bin/kimi');
    expect(a.buildResumeCommand?.({ sessionId: 'bm-kimi', cliSessionId: 'session_0a1b2c3d-0000-4000-8000-000000000000' }))
      .toBe('kimi --session session_0a1b2c3d-0000-4000-8000-000000000000');
    expect(a.buildResumeCommand?.({ sessionId: 'bm-kimi-not-found-anywhere' })).toBeNull();
  });

  it('grok emits `grok --resume <id>` preferring cliSessionId, falling back to sessionId', () => {
    const a = createGrokAdapter('/usr/bin/grok');
    expect(a.buildResumeCommand?.({ sessionId: 'bm-grok', cliSessionId: 'grok-sess-1' }))
      .toBe('grok --resume grok-sess-1');
    expect(a.buildResumeCommand?.({ sessionId: 'bm-grok' }))
      .toBe('grok --resume bm-grok');
  });

});

describe('native session rename capability', () => {
  it('is declared only by verified adapters', () => {
    expect(createCodexAdapter('/bin/codex').buildSessionRenameCommand?.('新的标题'))
      .toBe('/rename 新的标题');
    expect(createTraexAdapter('/bin/traex').buildSessionRenameCommand?.('TraeX 标题'))
      .toBe('/rename TraeX 标题');
    expect(createTraexAdapter('/bin/traex').buildSessionRenameCommand?.('排查问题 @希儿'))
      .toBe('/rename 排查问题 ＠希儿');
    expect(createClaudeCodeAdapter('/bin/claude').buildSessionRenameCommand?.('new title'))
      .toBe('/rename new title');
    expect(createGrokAdapter('/usr/bin/grok').buildSessionRenameCommand?.('新标题'))
      .toBe('/rename 新标题');
    expect(createCursorAdapter('/usr/bin/cursor-agent').buildSessionRenameCommand?.('Cursor 标题'))
      .toBe('/rename Cursor 标题');
    expect(createPiAdapter('/bin/pi').buildSessionRenameCommand?.('Pi 标题'))
      .toBe('/name Pi 标题');

    expect(createCliAdapterSync('seed', '/bin/true').buildSessionRenameCommand).toBeUndefined();
    expect(createCodexAppAdapter('/bin/codex').buildSessionRenameCommand).toBeUndefined();
    expect(createCocoAdapter('/bin/coco').buildSessionRenameCommand).toBeUndefined();
  });
});

describe('grok buildArgs', () => {
  const adapter = createGrokAdapter('/usr/bin/grok');
  const sid = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const GROK_TEST_HOME = join(tmpdir(), `botmux-grok-adapter-test-${process.pid}`);

  beforeEach(() => {
    process.env.GROK_HOME = GROK_TEST_HOME;
    rmSync(GROK_TEST_HOME, { recursive: true, force: true });
    mkdirSync(GROK_TEST_HOME, { recursive: true });
  });
  afterEach(() => {
    rmSync(GROK_TEST_HOME, { recursive: true, force: true });
    delete process.env.GROK_HOME;
    delete process.env.BOTMUX_TIME_SCALE;
  });

  it('new session pins --session-id and --always-approve by default', () => {
    const args = adapter.buildArgs({ sessionId: sid, resume: false });
    expect(args).toContain('--always-approve');
    expect(args).toContain('--no-plan');
    expect(args).toContain('--session-id');
    expect(args[args.indexOf('--session-id') + 1]).toBe(sid);
    expect(args).not.toContain('--resume');
  });

  it('injects botmux guidance via --rules (Claude --append-system-prompt equivalent)', () => {
    expect(adapter.injectsSessionContext).toBe(true);
    expect(adapter.systemHints).toEqual([]);
    const args = adapter.buildArgs({
      sessionId: sid,
      resume: false,
      botName: 'grok-loopy',
      botOpenId: 'ou_test',
      locale: 'zh',
    });
    const idx = args.indexOf('--rules');
    expect(idx).toBeGreaterThanOrEqual(0);
    const rules = args[idx + 1];
    expect(rules).toContain('<botmux_routing>');
    expect(rules).toContain('botmux send');
    expect(rules).toContain('<identity>');
    expect(rules).toContain('grok-loopy');
    // Prefer append over full override — override would drop Grok's agent prompt.
    expect(args).not.toContain('--system-prompt-override');
    expect(args).not.toContain('--system-prompt');
  });

  it('omits --session-id when the session dir already exists (grok exits 1 on id reuse)', () => {
    // The worker's tier-2 crash-restart fallback re-spawns FRESH with the
    // same botmux UUID; grok refuses a reused --session-id, so the adapter
    // must drop the flag instead of spawn-looping.
    mkdirSync(join(GROK_TEST_HOME, 'sessions', encodeURIComponent('/tmp/proj'), sid), { recursive: true });
    const args = adapter.buildArgs({ sessionId: sid, resume: false, workingDir: '/tmp/proj' });
    expect(args).not.toContain('--session-id');
    expect(args).toContain('--always-approve');
  });

  it('passes --model when configured', () => {
    const args = adapter.buildArgs({ sessionId: sid, resume: false, model: 'grok-4.5' });
    const idx = args.indexOf('--model');
    expect(idx).toBeGreaterThanOrEqual(0);
    expect(args[idx + 1]).toBe('grok-4.5');
  });

  it('omits --always-approve when disableCliBypass is true but still disables plan mode', () => {
    const args = adapter.buildArgs({ sessionId: sid, resume: false, disableCliBypass: true });
    expect(args).not.toContain('--always-approve');
    expect(args).toContain('--no-plan');
  });

  it('passes initialPrompt as a positional arg', () => {
    const args = adapter.buildArgs({ sessionId: sid, resume: false, initialPrompt: 'hello grok' });
    expect(args[args.length - 1]).toBe('hello grok');
    expect(adapter.passesInitialPromptViaArgs).toBe(true);
    // Tighter than 8192: the historical inline launch had to fit `--rules`
    // and the first prompt together; pane-launch now carries both via a
    // private file, so 4096 is retained only to keep the argv vs queue split
    // unchanged.
    expect(adapter.maxInitialPromptArgBytes).toBe(4096);
  });

  it('resumes with --resume using resumeSessionId when available', () => {
    const args = adapter.buildArgs({
      sessionId: sid,
      resume: true,
      resumeSessionId: '019f55e6-10a3-7f31-bc07-2fb370ae8239',
    });
    expect(args).toContain('--resume');
    expect(args[args.indexOf('--resume') + 1]).toBe('019f55e6-10a3-7f31-bc07-2fb370ae8239');
    expect(args).not.toContain('--session-id');
    expect(args).not.toContain('--continue');
  });

  it('resumes with botmux sessionId when no resumeSessionId is stored', () => {
    const args = adapter.buildArgs({ sessionId: sid, resume: true });
    expect(args).toContain('--resume');
    expect(args[args.indexOf('--resume') + 1]).toBe(sid);
  });

  it('starts fresh when resume=true but no sessionId is available (never --continue)', () => {
    // Defense-in-depth: sessionId is normally the non-empty botmux UUID, but
    // if it is ever missing, --continue would resume the globally most recent
    // grok session — shared across botmux sessions of this bot — and leak a
    // sibling session's context. Start fresh instead.
    const args = adapter.buildArgs({ sessionId: '', resume: true });
    expect(args).not.toContain('--continue');
    expect(args).not.toContain('--resume');
  });

  it('carves out GROK_HOME (directory-level: SQLite under sessions/) and resolves skills/hooks under it', () => {
    expect(adapter.authPaths).toEqual([GROK_TEST_HOME]);
    expect(adapter.skillsDir).toBe(join(GROK_TEST_HOME, 'skills'));
    expect(adapter.hookInstall?.configPath).toBe(join(GROK_TEST_HOME, 'hooks', 'botmux-session-ready.json'));
  });

  it('surfaces curated model choices for setup', () => {
    expect(adapter.modelChoices).toEqual(['grok-4.7', 'grok-4.7-build-fast', 'grok-4.6', 'grok-4.5']);
  });

  it('passes --reasoning-effort when configured', () => {
    const args = adapter.buildArgs({
      sessionId: sid,
      resume: false,
      model: 'grok-4.6',
      reasoningEffort: 'high',
    });
    expect(args.slice(0, 8)).toEqual([
      '--always-approve', '--no-plan',
      '--model', 'grok-4.6',
      '--reasoning-effort', 'high',
      '--session-id', sid,
    ]);
  });

  it('forks with --resume, --fork-session, and the child --session-id', () => {
    const childId = 'bbbbbbbb-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const args = adapter.buildArgs({
      sessionId: childId,
      resume: true,
      resumeSessionId: sid,
      forkSession: true,
      reasoningEffort: 'medium',
    });
    expect(args.slice(0, 9)).toEqual([
      '--always-approve', '--no-plan',
      '--reasoning-effort', 'medium',
      '--resume', sid,
      '--fork-session',
      '--session-id', childId,
    ]);
  });

  it('does not fork a plain resume', () => {
    const args = adapter.buildArgs({
      sessionId: 'child',
      resume: true,
      resumeSessionId: 'source',
      forkSession: false,
    });
    expect(args.includes('--fork-session')).toBe(false);
    expect(args.includes('--session-id')).toBe(false);
  });

  it('enables type-ahead, disables ready-hook gate, and configures grok-hooks SessionStart install', () => {
    expect(adapter.supportsTypeAhead).toBe(true);
    expect(adapter.injectsReadyHook).toBeFalsy();
    expect(adapter.deferFirstPromptTimeoutUntilReady).toBe(true);
    expect(adapter.readyPattern?.test('│ ❯')).toBe(true);
    expect(adapter.hookInstall?.format).toBe('grok-hooks');
    expect(adapter.hookInstall?.sessionStartCommand).toMatch(/session-ready/);
  });

  it('busyPattern matches the real 0.2.93 busy UI (model + tool phases), not the idle bar', () => {
    const busy = adapter.busyPattern!;
    expect(busy.test('⠧ Waiting for response… 0.3s')).toBe(true);
    expect(busy.test('Shift+Tab:mode  │  Ctrl+c:cancel  │  Ctrl+x:shortcuts')).toBe(true);
    expect(busy.test('Shift+Tab:mode  │  Ctrl+x:shortcuts')).toBe(false);
  });

  it('does not claim Claude-style pluginDir (TUI rejects --plugin-dir)', () => {
    expect(adapter.pluginDir).toBeUndefined();
  });

  it('writeInput verifies against prompt_history.jsonl (submit-time log) and captures the session id', async () => {
    process.env.BOTMUX_TIME_SCALE = '0.01';
    const cwd = '/tmp/proj';
    const historyDir = join(GROK_TEST_HOME, 'sessions', encodeURIComponent(cwd));
    mkdirSync(historyDir, { recursive: true });
    const historyPath = join(historyDir, 'prompt_history.jsonl');
    const grokMintedSid = '019f55e6-10a3-7f31-bc07-2fb370ae8239';

    const events: string[] = [];
    const pty = {
      write() {},
      cliCwd: cwd,
      sendText(text: string) { events.push(`text:${text}`); },
      sendSpecialKeys(...keys: string[]) {
        events.push(`keys:${keys.join(',')}`);
        // Grok appends the submit to the bucket-level prompt_history at
        // submit time (even while a turn is running).
        appendFileSync(historyPath, JSON.stringify({
          timestamp: '2026-07-12T10:00:00Z', session_id: grokMintedSid, prompt: 'line1\nline2', is_bash: false,
        }) + '\n');
      },
    } satisfies PtyHandle;

    const result = await adapter.writeInput(pty, 'line1\nline2');
    expect(result).toEqual({ submitted: true, cliSessionId: grokMintedSid });
    expect(events).toEqual(['text:line1\nline2', 'keys:Enter']);
  });

  it('writeInput does not send a second Enter when history is delayed', async () => {
    process.env.BOTMUX_TIME_SCALE = '0.01';
    const cwd = '/tmp/proj';
    const historyDir = join(GROK_TEST_HOME, 'sessions', encodeURIComponent(cwd));
    mkdirSync(historyDir, { recursive: true });
    const historyPath = join(historyDir, 'prompt_history.jsonl');
    const grokMintedSid = '019f55e6-10a3-7f31-bc07-2fb370ae8239';

    const events: string[] = [];
    const pty = {
      write() {},
      cliCwd: cwd,
      sendText(text: string) { events.push(`text:${text}`); },
      sendSpecialKeys(...keys: string[]) {
        events.push(`keys:${keys.join(',')}`);
      },
    } satisfies PtyHandle;

    // First Enter already accepted; history shows up after the old 800ms
    // retry window (8ms scaled) but inside the 4s poll budget (40ms scaled).
    const late = setTimeout(() => {
      appendFileSync(historyPath, JSON.stringify({
        timestamp: '2026-07-12T10:00:00Z', session_id: grokMintedSid, prompt: 'once only', is_bash: false,
      }) + '\n');
    }, 20);

    try {
      const result = await adapter.writeInput(pty, 'once only');
      expect(result).toEqual({ submitted: true, cliSessionId: grokMintedSid });
    } finally {
      clearTimeout(late);
    }
    expect(events.filter((e) => e.startsWith('text:'))).toEqual(['text:once only']);
    expect(events.filter((e) => e === 'keys:Enter')).toEqual(['keys:Enter']);
  });

  it('writeInput treats sendText/sendSpecialKeys false as definite failure (adopt pipe path)', async () => {
    process.env.BOTMUX_TIME_SCALE = '0.01';
    const cwd = '/tmp/proj';
    mkdirSync(join(GROK_TEST_HOME, 'sessions', encodeURIComponent(cwd)), { recursive: true });
    const pty = {
      write() {},
      cliCwd: cwd,
      // TmuxPipeBackend returns false when the pane write is dropped (no throw).
      sendText(): boolean { return false; },
      sendSpecialKeys(): boolean { return false; },
    } satisfies PtyHandle;
    const result = await adapter.writeInput(pty, 'dropped write');
    expect(result).toEqual({ submitted: false });
  });

  it('writeInput treats false from Enter (after successful paste) as failure', async () => {
    process.env.BOTMUX_TIME_SCALE = '0.01';
    const cwd = '/tmp/proj';
    mkdirSync(join(GROK_TEST_HOME, 'sessions', encodeURIComponent(cwd)), { recursive: true });
    const pty = {
      write() {},
      cliCwd: cwd,
      sendText(): boolean { return true; },
      sendSpecialKeys(): boolean { return false; },
    } satisfies PtyHandle;
    const result = await adapter.writeInput(pty, 'paste ok enter dropped');
    expect(result).toEqual({ submitted: false });
  });

  it('writeInput hands back a recheck closure when the submit never lands in-band', async () => {
    process.env.BOTMUX_TIME_SCALE = '0.01';
    const cwd = '/tmp/proj';
    const historyDir = join(GROK_TEST_HOME, 'sessions', encodeURIComponent(cwd));
    mkdirSync(historyDir, { recursive: true });
    const historyPath = join(historyDir, 'prompt_history.jsonl');

    const events: string[] = [];
    const pty = {
      write() {},
      cliCwd: cwd,
      sendText() { events.push('text'); },
      sendSpecialKeys(...keys: string[]) { events.push(`keys:${keys.join(',')}`); },
    } satisfies PtyHandle;

    const result = await adapter.writeInput(pty, 'never lands');
    expect(result).toMatchObject({ submitted: false });
    expect(events.filter((e) => e === 'keys:Enter')).toEqual(['keys:Enter']);
    const recheck = (result as { recheck?: () => unknown }).recheck!;
    expect(recheck()).toBe(false);
    // Late append (slow submit) — the deferred recheck must pick it up.
    appendFileSync(historyPath, JSON.stringify({
      timestamp: '2026-07-12T10:00:01Z', session_id: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', prompt: 'never lands', is_bash: false,
    }) + '\n');
    expect(recheck()).toEqual({ submitted: true, cliSessionId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee' });
  });

  it('writeInput fails closed without cliCwd (no cross-bucket history scan)', async () => {
    process.env.BOTMUX_TIME_SCALE = '0.01';
    const sent: string[] = [];
    const pty = {
      write() {},
      sendText(t: string) { sent.push(t); },
      sendSpecialKeys() {},
    } satisfies PtyHandle;
    const result = await adapter.writeInput(pty, 'orphan prompt');
    expect(result).toEqual({ submitted: false });
    expect(sent).toEqual(['orphan prompt']);
  });
});

describe('kimi buildArgs', () => {
  const adapter = createKimiAdapter('/usr/bin/kimi');

  it('new session bypasses approvals with --auto (Never Ask) by default', () => {
    // Kimi Code 2.x `--yolo` is "Ask When Needed": risky actions still stop
    // for a human, which an unattended IM session cannot answer.
    const args = adapter.buildArgs({ sessionId: 'sess-1', resume: false });
    expect(args).toContain('--auto');
    expect(args).not.toContain('--yolo');
    expect(args).not.toContain('--resume');
  });

  it('passes --model when configured', () => {
    const args = adapter.buildArgs({ sessionId: 'sess-1', resume: false, model: 'kimi-k2.5' });
    const idx = args.indexOf('--model');
    expect(idx).toBeGreaterThanOrEqual(0);
    expect(args[idx + 1]).toBe('kimi-k2.5');
  });

  it('passes no permission-mode flag when disableCliBypass is true', () => {
    const args = adapter.buildArgs({ sessionId: 'sess-1', resume: false, disableCliBypass: true });
    expect(args).not.toContain('--auto');
    expect(args).not.toContain('--yolo');
  });

  it('ignores initialPrompt (not passed via args)', () => {
    const args = adapter.buildArgs({ sessionId: 'sess-1', resume: false, initialPrompt: 'hello' });
    expect(args).not.toContain('hello');
    expect(adapter.passesInitialPromptViaArgs).toBeFalsy();
  });

  it('starts fresh when no resumeSessionId is available (never --continue)', () => {
    // --continue would resume the most recent Kimi session, which is shared
    // across every botmux session of this bot — a worker restart whose
    // cliSessionId was never captured would then load a SIBLING session's
    // conversation (topic-group context leaking into a private chat). Start
    // fresh instead, matching reasonix/antigravity.
    const args = adapter.buildArgs({ sessionId: 'sess-1', resume: true });
    expect(args).not.toContain('--continue');
    expect(args).not.toContain('--resume');
  });

  it('resumes a known Kimi session id with --session (Kimi 0.31 has no --resume)', () => {
    const args = adapter.buildArgs({ sessionId: 'sess-1', resume: true, resumeSessionId: 'session_0a1b2c3d-0000-4000-8000-000000000000' });
    expect(args).toContain('--session');
    expect(args[args.indexOf('--session') + 1]).toBe('session_0a1b2c3d-0000-4000-8000-000000000000');
    expect(args).not.toContain('--resume');
    expect(args).not.toContain('--continue');
  });

  it('surfaces curated model choices for setup', () => {
    expect(adapter.modelChoices).toContain('kimi-k2.5');
  });
});

// Regression: 话题群会话 A 的上下文偶发串到私聊会话 B。根因是 cursor / copilot /
// kimi 三个适配器在 resume=true 但 resumeSessionId 缺失（worker 重启时 cliSessionId
// 从未持久化）时回退到 `--continue`，而 `--continue` 恢复的是「全局最近会话」——
// 同一 bot 的多个 botmux 会话共享同一个 CLI 配置目录，于是 B 的 worker 可能把 A 的
// 会话加载进自己的上下文。reasonix / antigravity 已明确拒绝 `--continue`
//（"most recent is racy when multiple botmux sessions run in parallel"），
// 这三个适配器必须对齐：缺 id 时宁可新起干净会话，也不串用兄弟会话的上下文。
describe('resume without cliSessionId — cross-session isolation (cursor / copilot / kimi)', () => {
  const adapters = [
    { name: 'cursor', factory: () => createCursorAdapter('/usr/bin/cursor-agent') },
    { name: 'copilot', factory: () => createCopilotAdapter('/usr/bin/copilot') },
    { name: 'kimi', factory: () => createKimiAdapter('/usr/bin/kimi') },
  ] as const;

  for (const { name, factory } of adapters) {
    it(`${name}: resume=true without resumeSessionId starts a fresh session (no --continue, no --resume)`, () => {
      const adapter = factory();
      // Simulates the reported bug: session B (private chat) worker restarts
      // with resume=true but its cliSessionId was never persisted (crash
      // before capture / observation failed). The args must NOT contain
      // --continue, which would resume the globally most recent conversation
      // — potentially session A's (topic group) context.
      const args = adapter.buildArgs({ sessionId: 'bm-session-b', resume: true });
      expect(args).not.toContain('--continue');
      expect(args).not.toContain('--resume');
    });

    // Kimi resumes with --session and finds its id itself (kimi-session.test.ts).
    it.skipIf(name === 'kimi')(`${name}: resume=true WITH resumeSessionId still resumes the exact session`, () => {
      const adapter = factory();
      const args = adapter.buildArgs({
        sessionId: 'bm-session-b',
        resume: true,
        resumeSessionId: 'cli-session-b',
      });
      expect(args).toContain('--resume');
      expect(args[args.indexOf('--resume') + 1]).toBe('cli-session-b');
      expect(args).not.toContain('--continue');
    });

    it(`${name}: fresh spawn (resume=false) is unaffected`, () => {
      const adapter = factory();
      const args = adapter.buildArgs({ sessionId: 'bm-session-b', resume: false });
      expect(args).not.toContain('--continue');
      expect(args).not.toContain('--resume');
    });
  }
});

// Regression: the worker / closed card / resume receipt must be able to tell
// "resume will restore history" from "resume starts a fresh session" apart.
// Adapters whose buildArgs can only resume a PRECISE cliSessionId (no
// --continue/latest fallback) declare `resumeRequiresCliSessionId`; the worker
// demotes resume-without-id to a fresh launch + user notice, and the card
// copy stops claiming history is back.
describe('resumeRequiresCliSessionId capability', () => {
  it('cursor / copilot / kimi declare the capability (resume without an id starts fresh)', () => {
    expect(createCursorAdapter('/usr/bin/cursor-agent').resumeRequiresCliSessionId).toBe(true);
    expect(createCopilotAdapter('/usr/bin/copilot').resumeRequiresCliSessionId).toBe(true);
    // Kimi no longer needs a captured id: it finds its own session by the
    // botmux session id (kimi-session.ts) and checks the target before resume.
    expect(createKimiAdapter('/usr/bin/kimi').resumeRequiresCliSessionId).toBeUndefined();
    expect(createKimiAdapter('/usr/bin/kimi').checkResumeTargetExists).toBeTypeOf('function');
  });

  it('adapters whose botmux sessionId IS the CLI session id do not declare it', () => {
    // claude-code / grok resume `resumeSessionId ?? sessionId` — a precise id
    // is always available, so no demotion is needed.
    expect(createClaudeCodeAdapter('/usr/bin/claude').resumeRequiresCliSessionId).toBeUndefined();
    expect(createGrokAdapter('/usr/bin/grok').resumeRequiresCliSessionId).toBeUndefined();
  });
});

describe('claude-code checkResumeTargetExists', () => {
  const sessionId = '3becbc33-71b1-4694-9b98-7a975ed890c6';
  let dataDir: string;
  let workingDir: string;
  beforeEach(() => {
    dataDir = mkdtempSync(join(tmpdir(), 'botmux-claude-probe-'));
    workingDir = mkdtempSync(join(tmpdir(), 'botmux-claude-cwd-'));
  });
  afterEach(() => {
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(workingDir, { recursive: true, force: true });
  });
  const projectDir = () => join(dataDir, 'projects', realpathSync(workingDir).replace(/[^A-Za-z0-9-]/g, '-'));

  it('is false when a first launch died before writing its own transcript', () => {
    // The cwd's project dir is shared with sibling sessions; it existing proves
    // nothing about this session. `--resume` would exit "No conversation found".
    mkdirSync(projectDir(), { recursive: true });
    writeFileSync(join(projectDir(), `${randomUUID()}.jsonl`), '{}\n');
    const adapter = createClaudeCodeAdapter('/usr/bin/claude');
    expect(adapter.checkResumeTargetExists?.({ sessionId, workingDir, dataDir })).toBe(false);
  });

  it('stays inconclusive for a recorded CLI id whose transcript is not in this cwd', () => {
    mkdirSync(projectDir(), { recursive: true });
    const adapter = createClaudeCodeAdapter('/usr/bin/claude');
    expect(adapter.checkResumeTargetExists?.({
      sessionId, cliSessionId: randomUUID(), workingDir, dataDir,
    })).toBeUndefined();
  });

  it('is true once the session transcript exists', () => {
    mkdirSync(projectDir(), { recursive: true });
    writeFileSync(join(projectDir(), `${sessionId}.jsonl`), '{}\n');
    const adapter = createClaudeCodeAdapter('/usr/bin/claude');
    expect(adapter.checkResumeTargetExists?.({ sessionId, workingDir, dataDir })).toBe(true);
  });
});

describe('kiro-cli buildArgs', () => {
  const adapter = createKiroCliAdapter('/usr/bin/kiro-cli');

  it('starts the documented chat command and pre-trusts core tools by default', () => {
    const args = adapter.buildArgs({ sessionId: 'sess-kiro', resume: false });
    expect(args).toEqual(['chat', '--trust-tools=read,write,shell']);
  });

  it('omits trust flags when disableCliBypass is true', () => {
    const args = adapter.buildArgs({ sessionId: 'sess-kiro', resume: false, disableCliBypass: true });
    expect(args).toEqual(['chat']);
  });

  it('keeps the initial prompt on stdin so the adapter can capture /session-id first', () => {
    const args = adapter.buildArgs({ sessionId: 'sess-kiro', resume: false, initialPrompt: 'hello kiro' });
    expect(args).toEqual(['chat', '--trust-tools=read,write,shell']);
    expect(args).not.toContain('hello kiro');
    expect(adapter.passesInitialPromptViaArgs).toBeFalsy();
  });

  it('resumes a specific Kiro session id when available', () => {
    const args = adapter.buildArgs({
      sessionId: 'sess-kiro',
      resume: true,
      resumeSessionId: 'kiro-native-session',
    });
    expect(args).toEqual(['chat', '--trust-tools=read,write,shell', '--resume-id', 'kiro-native-session']);
    expect(adapter.buildResumeCommand?.({ sessionId: 'sess-kiro', cliSessionId: 'kiro-native-session' }))
      .toBe('kiro-cli chat --resume-id kiro-native-session');
  });

  it('does not use directory-latest resume without an explicit Kiro session id', () => {
    const args = adapter.buildArgs({ sessionId: 'sess-kiro', resume: true });
    expect(args).toEqual(['chat', '--trust-tools=read,write,shell']);
    expect(args).not.toContain('--resume');
    expect(adapter.buildResumeCommand?.({ sessionId: 'sess-kiro' })).toBeNull();
  });

  it('ignores model because Kiro has no chat --model flag', () => {
    const args = adapter.buildArgs({ sessionId: 'sess-kiro', resume: false, model: 'claude-opus-4.8' });
    expect(args).toEqual(['chat', '--trust-tools=read,write,shell']);
    expect(args).not.toContain('--model');
    expect(args).not.toContain('claude-opus-4.8');
  });

  it('keeps Kiro auth, settings, skills, and SQLite sessions real in the sandbox', () => {
    expect(adapter.authPaths).toEqual(['~/.kiro']);
    expect(adapter.skillsDir).toBe('~/.kiro/skills');
  });
});

describe('reasonix buildArgs', () => {
  const adapter = createReasonixAdapter('/usr/bin/reasonix');

  it('starts a fresh interactive session with --yolo by default', () => {
    const args = adapter.buildArgs({ sessionId: 'sess-rx', resume: false });
    expect(args).toEqual(['--yolo']);
  });

  it('omits --yolo when disableCliBypass is true', () => {
    const args = adapter.buildArgs({ sessionId: 'sess-rx', resume: false, disableCliBypass: true });
    expect(args).toEqual([]);
  });

  it('injects --model when provided', () => {
    const args = adapter.buildArgs({ sessionId: 'sess-rx', resume: false, model: 'deepseek-flash/deepseek-v4-flash' });
    expect(args).toEqual(['--yolo', '--model', 'deepseek-flash/deepseek-v4-flash']);
  });

  it('resumes a specific session id when available', () => {
    const args = adapter.buildArgs({ sessionId: 'sess-rx', resume: true, resumeSessionId: 'rx-native-session' });
    expect(args).toEqual(['--yolo', '--resume', 'rx-native-session']);
    expect(adapter.buildResumeCommand?.({ sessionId: 'sess-rx', cliSessionId: 'rx-native-session' }))
      .toBe('reasonix --resume rx-native-session');
  });

  it('starts clean and re-arms capture when resume lacks a precise id', () => {
    const args = adapter.buildArgs({ sessionId: 'sess-rx', resume: true });
    expect(args).toEqual(['--yolo']);
    expect(adapter.buildResumeCommand?.({ sessionId: 'sess-rx' })).toBeNull();
  });

  it('keeps the initial prompt on stdin (interactive mode has no prompt flag)', () => {
    const args = adapter.buildArgs({ sessionId: 'sess-rx', resume: false, initialPrompt: 'hello reasonix' });
    expect(args).not.toContain('hello reasonix');
    expect(adapter.passesInitialPromptViaArgs).toBeFalsy();
  });

  it('relies on quiescence without a ready pattern', () => {
    expect(adapter.readyPattern).toBeUndefined();
    expect(adapter.deferFirstPromptTimeoutUntilReady).toBeUndefined();
  });

  it('binds the Reasonix state and skills root', () => {
    expect(adapter.authPaths).toEqual(['~/.reasonix']);
    expect(adapter.skillsDir).toBe('~/.reasonix/skills');
  });

  it('does not capture on resume spawns (id already persisted)', async () => {
    const { execFile } = await import('node:child_process');
    const mockedExec = vi.mocked(execFile);
    mockedExec.mockClear();
    const adapter = createReasonixAdapter('/usr/bin/reasonix');
    adapter.buildArgs({ sessionId: 'sess-rx', resume: true, resumeSessionId: 'session_known' });
    const pty = {
      sendText: vi.fn(),
      sendSpecialKeys: vi.fn(),
      cliCwd: '/work/proj',
      cliPid: 12345,
    } as unknown as PtyHandle;
    const result = await adapter.writeInput(pty, 'hello');
    expect(result).toBeUndefined();
    expect(mockedExec).not.toHaveBeenCalled();
  });
});

describe('traex/coco sandbox authPaths', () => {
  const home = (...parts: string[]) => join(homedir(), '.trae', ...parts);
  let previousTraeHome: string | undefined;
  beforeEach(() => { previousTraeHome = process.env.TRAE_HOME; delete process.env.TRAE_HOME; });
  afterEach(() => {
    if (previousTraeHome === undefined) delete process.env.TRAE_HOME;
    else process.env.TRAE_HOME = previousTraeHome;
  });

  it('traex keeps ~/.trae/cli real (RW SQLite state) and exposes its plugin cache + migration markers READ-ONLY (not the whole ~/.trae)', () => {
    // authPaths (readWrite) stays scoped to cli/ — widening to the whole ~/.trae
    // would give a chat-driven sandbox RW to sibling hooks/plugins/skills/config
    // that other bots execute. Traex 0.210+ reads the plugin cache at startup;
    // it and the first-run migration done-markers use the READ-ONLY channel.
    const adapter = createTraexAdapter('/bin/traex');
    expect(adapter.authPaths).toEqual([home('cli')]);
    expect(adapter.mcpGateway).toEqual({
      configPath: home('traecli.toml'),
      format: 'codex-toml',
    });
    expect(adapter.sandboxReadonlyPaths?.()).toEqual([
      home('traecli.toml'),
      home('.coco-rollouts-migrated'),
      home('.coco-migrated'),
    ]);
    expect(adapter.sandboxPinnedReadonlyPath?.()).toBe(home('plugins'));
  });

  it('antigravity terminal and ACP adapters share ~/.gemini/config/mcp_config.json', () => {
    const terminal = createAntigravityAdapter('/bin/agy');
    const acp = createCliAdapterSync('antigravity', '/bin/agy', { antigravityTransport: 'acp' });
    expect(terminal.mcpGateway).toEqual({
      configPath: '~/.gemini/config/mcp_config.json',
      format: 'antigravity-json',
    });
    expect(acp.mcpGateway).toEqual(terminal.mcpGateway);
  });

  it('coco keeps ~/.trae/cli + ~/.cache/coco real (RW) and exposes the same plugin cache + migration markers READ-ONLY', () => {
    // Coco runs the same traecli binary as traex → same plugin-cache startup
    // read and migration prompt. Its authPaths stay scoped to cli/ plus the
    // ~/.cache/coco transcript bridge surface.
    const adapter = createCocoAdapter('/bin/coco');
    expect(adapter.authPaths).toEqual([home('cli'), '~/.cache/coco']);
    expect(adapter.mcpGateway).toEqual({
      configPath: home('traecli.toml'),
      format: 'codex-toml',
    });
    expect(adapter.sandboxReadonlyPaths?.()).toEqual([
      home('traecli.toml'),
      home('.coco-rollouts-migrated'),
      home('.coco-migrated'),
    ]);
    expect(adapter.sandboxPinnedReadonlyPath?.()).toBe(home('plugins'));
  });

  it.each([
    ['traex', () => createTraexAdapter('/bin/traex'), (root: string) => [join(root, 'cli')]],
    ['coco', () => createCocoAdapter('/bin/coco'), (root: string) => [join(root, 'cli'), '~/.cache/coco']],
  ])('%s follows a bot-specific TRAE_HOME for its sandbox binds', (_id, create, expectedAuth) => {
    const custom = '/srv/bot-a/trae';
    const adapter = create();
    // Read-only binds come from the child's env (the worker passes the per-bot
    // env); the worker's own process.env still has no TRAE_HOME here. Only the
    // custom plugin cache is exposed; the default root is not widened with it.
    expect(adapter.sandboxReadonlyPaths?.({ TRAE_HOME: custom })).toEqual([
      join(custom, 'traecli.toml'),
      home('.coco-rollouts-migrated'),
      home('.coco-migrated'),
      join(custom, '.coco-rollouts-migrated'),
      join(custom, '.coco-migrated'),
    ]);
    expect(adapter.sandboxPinnedReadonlyPath?.({ TRAE_HOME: custom })).toBe(join(custom, 'plugins'));
    // The plugin cache never becomes a writable authPath or writable file.
    expect(adapter.sandboxWritableFiles?.({ TRAE_HOME: custom })).toEqual([join(custom, 'installation_id')]);
    // The RW state dir follows the TRAE_HOME the worker pins for the spawn.
    process.env.TRAE_HOME = custom;
    expect(adapter.authPaths).toEqual(expectedAuth(custom));
  });

  it.each([
    ['traex', () => createTraexAdapter('/bin/traex')],
    ['coco', () => createCocoAdapter('/bin/coco')],
  ])('%s refuses plugin-cache symlinks before realpath can widen the read-only grant', (_id, create) => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'trae-plugin-link-')));
    const traeHome = join(root, 'trae');
    const plugins = join(traeHome, 'plugins');
    const external = join(root, 'private');
    mkdirSync(join(traeHome, 'hooks'), { recursive: true });
    mkdirSync(join(traeHome, 'skills'), { recursive: true });
    mkdirSync(external);
    const adapter = create();
    try {
      for (const target of ['.', 'hooks', 'skills', external, 'missing-target']) {
        symlinkSync(target, plugins, 'dir');
        expect(
          () => adapter.sandboxPinnedReadonlyPath?.({ TRAE_HOME: traeHome }),
          `target=${target}`,
        ).toThrow(/expected a real directory/);
        rmSync(plugins);
      }
      // A real directory remains the supported cold-start layout.
      mkdirSync(plugins);
      expect(adapter.sandboxPinnedReadonlyPath?.({ TRAE_HOME: traeHome })).toBe(plugins);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
