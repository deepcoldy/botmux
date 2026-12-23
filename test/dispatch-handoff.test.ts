import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync, chmodSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ActiveTurnAuthority } from '../src/core/active-turn-authority.js';
import { InputTurnDeduper } from '../src/core/input-turn-dedupe.js';
import { isOrdinaryImTurnId } from '../src/core/ordinary-im-turn.js';
import { inputForcesSerialTurn } from '../src/utils/pending-input-queue.js';
import { parseDispatchArgs, shouldUseLegacyPublishFallback } from '../src/cli/dispatch-args.js';
import { buildDispatchHandoffRequest } from '../src/core/dispatch-handoff.js';
import { loadWorkerFunction, loadWorkerMessageHandler } from './helpers/worker-function-harness.js';

const ROOT = 'om_dispatch_root';
const BASE_ARGV = [
  'dispatch', '--session-id', 'caller', '--into', ROOT, '--bot-app', 'cli_worker',
  '--brief-file', './task.md', '--result-delivery', 'publish-and-relay',
];
const ORIGIN = {
  sessionId: 'caller', larkAppId: 'cli_lead', turnId: 'om_caller_turn', dispatchAttempt: 2,
};

function build(overrides: {
  argv?: string[];
  briefSnapshot?: string;
  dispatchRoot?: string;
  origin?: Partial<typeof ORIGIN>;
} = {}) {
  const briefSnapshot = Object.hasOwn(overrides, 'briefSnapshot')
    ? overrides.briefSnapshot
    : '批次正文\n第二行';
  return buildDispatchHandoffRequest({
    dispatchRoot: overrides.dispatchRoot ?? ROOT,
    argv: overrides.argv ?? BASE_ARGV,
    ...(briefSnapshot !== undefined ? { briefSnapshot } : {}),
    origin: { ...ORIGIN, ...overrides.origin },
  });
}

function briefFromCanonicalArgv(argv: string[]): string | undefined {
  const parsed = parseDispatchArgs(argv.slice(1));
  if (!parsed.ok) return undefined;
  if ((parsed.value as any).briefBase64 !== undefined) {
    return Buffer.from((parsed.value as any).briefBase64, 'base64').toString('utf8');
  }
  return parsed.value.brief;
}

describe('legacy publish fallback shape', () => {
  const base = ['--title', '任务', '--bot-app', 'cli_worker', '--brief-file', './task.md', '--result-delivery', 'publish'];
  const parse = (argv: string[]) => {
    const result = parseDispatchArgs(argv);
    expect(result.ok).toBe(true);
    return result.ok ? result.value : undefined;
  };
  it('accepts only the simple publish form and only while the gate is closed', () => {
    expect(shouldUseLegacyPublishFallback(parse(base)!, false)).toBe(true);
    expect(shouldUseLegacyPublishFallback(parse(base)!, true)).toBe(false);
  });
  it('accepts the canonical brief-base64 replay used by the host watcher', () => {
    const replay = base.map((arg, index) => index === 4 ? '--brief-base64' : index === 5 ? 'eA==' : arg);
    expect(shouldUseLegacyPublishFallback(parse(replay)!, false)).toBe(true);
    expect(shouldUseLegacyPublishFallback(parse([...replay, '--brief-file', './other.md'])!, false)).toBe(false);
  });
  it.each(['--brief-file', '--brief-base64'])('rejects an explicitly empty brief payload: %s', flag => {
    const empty = base.map((arg, index) => index === 4 ? flag : index === 5 ? '' : arg);
    expect(shouldUseLegacyPublishFallback(parse(empty)!, false)).toBe(false);
  });
  it.each([
    ['--into', 'om_existing'], ['--brief', 'inline'],
    ['--repo', '/repo'], ['--start-in', '/repo'], ['--model', 'model'], ['--reasoning-effort', 'high'],
    ['--standby'], ['--steer'], ['--session-mode', 'fresh'], ['--shared-thread', 'shared'],
    ['--task-id', 'TASK-1'], ['--task-url', 'https://example.test/task'], ['--kind', 'review'],
    ['--delegate', 'schedule:create'], ['--no-delegate', 'schedule:create'],
    ['--bot-app', 'cli_other'], ['--bot', 'ou_other'],
  ])('refuses to discard a richer option through legacy fallback: %s', (...extra) => {
    expect(shouldUseLegacyPublishFallback(parse([...base, ...extra])!, false)).toBe(false);
  });
  it.each([
    ['--into', ''], ['--repo', ''], ['--start-in', ''], ['--model', ''],
    ['--reasoning-effort', ''], ['--session-mode', ''], ['--shared-thread', ''],
    ['--task-id', ''], ['--task-url', ''], ['--kind', ''],
  ])('treats an explicitly empty option as provided and refuses fallback: %s', (...extra) => {
    expect(shouldUseLegacyPublishFallback(parse([...base, ...extra])!, false)).toBe(false);
  });
  it('requires the explicit publish delivery mode', () => {
    expect(shouldUseLegacyPublishFallback(parse(base.slice(0, -2))!, false)).toBe(false);
  });
});

describe('dispatch handoff canonical request', () => {
  it.each([
    { name: 'separate values', argv: BASE_ARGV },
    { name: 'equals values', argv: [
      'dispatch', '--session-id=caller', `--into=${ROOT}`, '--bot-app=cli_worker',
      '--brief-file=./task.md', '--result-delivery=publish-and-relay',
    ] },
  ])('strips caller identity and freezes the brief snapshot: $name', ({ argv }) => {
    const result = build({ argv });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.argv).not.toContain('--session-id');
    expect(result.value.argv.some(arg => arg.startsWith('--session-id='))).toBe(false);
    expect(result.value.argv.some(arg => arg === '--brief-file' || arg.startsWith('--brief-file='))).toBe(false);
    const parsed = parseDispatchArgs(result.value.argv.slice(1));
    expect(parsed.ok).toBe(true);
    if (parsed.ok) expect(parsed.value).toMatchObject({ into: ROOT, resultDelivery: 'publish-and-relay' });
    expect(parsed.ok && parsed.value.sessionId).toBeUndefined();
    expect(parsed.ok && parsed.value.briefFile).toBeUndefined();
    expect(briefFromCanonicalArgv(result.value.argv)).toBe('批次正文\n第二行');
    expect(result.value.prompt).not.toContain('./task.md');
    expect(result.value.turnId).toMatch(/^handoff:[0-9a-f]{16}$/);
    expect(result.value.prompt.length).toBeLessThanOrEqual(20_000);
  });

  it.each(['--session-id=not-an-option', '--brief-file'])('preserves a flag-shaped inline brief value: %s', brief => {
    const result = build({ argv: [
      'dispatch', '--session-id', 'caller', '--into', ROOT, '--bot-app', 'cli_worker',
      '--brief', brief, '--result-delivery', 'publish',
    ] });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    const parsed = parseDispatchArgs(result.value.argv.slice(1));
    expect(parsed.ok && parsed.value.brief).toBe(brief);
    expect(parsed.ok && parsed.value.resultDelivery).toBe('publish');
    expect(parsed.ok && parsed.value.sessionId).toBeUndefined();
  });

  it.each(['--help', '-h', '~/notes', 'nul\0and\x1b[31m'])('round-trips a snapshot without raw shell bytes: %j', briefSnapshot => {
    const result = build({ briefSnapshot });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.command).not.toContain(briefSnapshot);
    expect(result.value.command).not.toContain('\0');
    expect(result.value.command).not.toContain('\x1b');
    const parsed = parseDispatchArgs(result.value.argv.slice(1));
    expect(parsed.ok).toBe(true);
    const encoded = parsed.ok ? (parsed.value as any).briefBase64 : undefined;
    expect(typeof encoded).toBe('string');
    expect(Buffer.from(encoded, 'base64').toString('utf8')).toBe(briefSnapshot);
  });

  it('preserves a tilde-prefixed inline brief through the real shell', () => {
    const directory = mkdtempSync(join(tmpdir(), 'dispatch-handoff-shell-'));
    const bin = join(directory, 'bin');
    const home = join(directory, 'home');
    try {
      mkdirSync(bin); mkdirSync(home);
      const executable = join(bin, 'botmux');
      writeFileSync(executable, '#!/bin/sh\nprintf \'%s\\n\' "$@"\n');
      chmodSync(executable, 0o755);
      const result = build({ argv: [
        'dispatch', '--into', ROOT, '--bot-app', 'cli_worker', '--brief', '~/notes', '--result-delivery', 'publish',
      ] });
      expect(result.ok).toBe(true);
      if (!result.ok) return;
      const run = spawnSync('/bin/sh', ['-c', result.value.command], {
        encoding: 'utf8', env: { PATH: `${bin}:/usr/bin:/bin`, HOME: home },
      });
      expect(run.status).toBe(0);
      const args = run.stdout.trimEnd().split('\n');
      expect(args[0]).toBe('dispatch');
      const parsed = parseDispatchArgs(args.slice(1));
      expect(parsed.ok && parsed.value.brief).toBe('~/notes');
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('accepts high-fan-out dispatches when the canonical command still fits', () => {
    const argv = ['dispatch', '--into', ROOT, '--brief', 'fanout', '--result-delivery', 'publish'];
    for (let index = 0; index < 70; index += 1) argv.push('--bot-app', `cli_worker_${index}`);
    const result = build({ argv });
    expect(result.ok).toBe(true);
    if (result.ok) {
      const parsed = parseDispatchArgs(result.value.argv.slice(1));
      expect(parsed.ok && parsed.value.botApps).toHaveLength(70);
    }
  });

  it.each([
    ['missing target', ['dispatch', '--into', ROOT, '--brief', 'x', '--result-delivery', 'publish']],
    ['reply into an existing root', ['dispatch', '--into', ROOT, '--bot-app', 'cli_worker', '--brief', 'x', '--result-delivery', 'reply']],
    ['launch override', ['dispatch', '--into', ROOT, '--bot-app', 'cli_worker', '--brief', 'x', '--result-delivery', 'publish', '--model', 'opus']],
    ['repo replay', ['dispatch', '--into', ROOT, '--bot-app', 'cli_worker', '--brief', 'x', '--result-delivery', 'publish', '--repo', '/repo']],
    ['invalid session mode', ['dispatch', '--into', ROOT, '--bot-app', 'cli_worker', '--brief', 'x', '--result-delivery', 'publish', '--session-mode', 'invalid']],
    ['invalid kind', ['dispatch', '--into', ROOT, '--bot-app', 'cli_worker', '--brief', 'x', '--result-delivery', 'publish', '--kind', 'invalid']],
    ['invalid requirement URL', ['dispatch', '--into', ROOT, '--bot-app', 'cli_worker', '--brief', 'x', '--result-delivery', 'publish', '--task-url', 'file:///tmp/task']],
    ['invalid delegate removal', ['dispatch', '--into', ROOT, '--bot-app', 'cli_worker', '--brief', 'x', '--result-delivery', 'publish', '--no-delegate', 'unknown']],
    ['invalid base64', ['dispatch', '--into', ROOT, '--bot-app', 'cli_worker', '--brief-base64', '***', '--result-delivery', 'publish']],
    ['apply without continue-binding', ['dispatch', '--into', ROOT, '--bot-app', 'cli_worker', '--brief', 'x', '--result-delivery', 'publish', '--apply']],
    ['shared-thread combined with into', ['dispatch', '--into', ROOT, '--shared-thread', 'shared-key', '--bot-app', 'cli_worker', '--brief', 'x', '--result-delivery', 'publish']],
  ] as const)('rejects a semantically invalid replay: %s', (_name, argv) => {
    expect(build({ argv: [...argv] })).toEqual({ ok: false, error: 'invalid_argv' });
  });

  it('freezes stdin and rejects a file reference without its already-read snapshot', () => {
    const stdin = build({ argv: BASE_ARGV.map(arg => arg === './task.md' ? '-' : arg), briefSnapshot: 'stdin 正文' });
    expect(stdin.ok).toBe(true);
    if (stdin.ok) expect(briefFromCanonicalArgv(stdin.value.argv)).toBe('stdin 正文');

    expect(build({ briefSnapshot: undefined })).toEqual({ ok: false, error: 'brief_snapshot_required' });
  });

  it('uses the frozen bytes after a temporary brief path has disappeared', () => {
    const directory = mkdtempSync(join(tmpdir(), 'dispatch-handoff-snapshot-'));
    const path = join(directory, 'brief.md');
    try {
      writeFileSync(path, '临时文件里的完整批次');
      const briefSnapshot = readFileSync(path, 'utf8');
      rmSync(path);
      const result = build({ argv: BASE_ARGV.map(arg => arg === './task.md' ? path : arg), briefSnapshot });
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(briefFromCanonicalArgv(result.value.argv)).toBe('临时文件里的完整批次');
        expect(result.value.prompt).not.toContain(path);
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('keeps retries stable while separating different origins, attempts and brief contents', () => {
    const first = build();
    const retry = build();
    const otherTurn = build({ origin: { turnId: 'om_other_turn' } });
    const otherAttempt = build({ origin: { dispatchAttempt: 3 } });
    const otherBrief = build({ briefSnapshot: '下一批正文' });
    expect([first.ok, retry.ok, otherTurn.ok, otherAttempt.ok, otherBrief.ok]).toEqual([true, true, true, true, true]);
    if (!first.ok || !retry.ok || !otherTurn.ok || !otherAttempt.ok || !otherBrief.ok) return;
    expect(retry.value.turnId).toBe(first.value.turnId);
    expect(new Set([
      first.value.turnId, otherTurn.value.turnId, otherAttempt.value.turnId, otherBrief.value.turnId,
    ]).size).toBe(4);
  });

  it('rejects non-handoff commands, missing origins and oversized snapshots instead of succeeding', () => {
    expect(build({ origin: { turnId: '' } })).toEqual({ ok: false, error: 'invalid_origin' });
    expect(build({ origin: { dispatchAttempt: 0 } })).toEqual({ ok: false, error: 'invalid_origin' });
    expect(build({ argv: ['dispatch', '--title', 'new topic', '--brief', 'x'] })).toEqual({ ok: false, error: 'invalid_argv' });
    expect(build({ argv: ['shell', '--into', ROOT] })).toEqual({ ok: false, error: 'invalid_argv' });
    expect(build({ dispatchRoot: 'om_other' })).toEqual({ ok: false, error: 'invalid_argv' });
    expect(build({ briefSnapshot: 'x'.repeat(20_000) })).toEqual({ ok: false, error: 'handoff_command_too_long' });
  });
});

describe('handoff logical request identity at the real worker admission boundary', () => {
  it('injects one retry once but admits different origins and changed snapshots as new turns', async () => {
    const first = build();
    const otherTurn = build({ origin: { turnId: 'om_next_caller_turn' } });
    const changedBrief = build({ briefSnapshot: '修改后的下一批' });
    if (!first.ok || !otherTurn.ok || !changedBrief.ok) throw new Error('fixture request must be valid');

    const ordinaryImTurnDedupe = new InputTurnDeduper(256);
    const sent: Array<Record<string, unknown>> = [];
    const sendToPty = vi.fn(() => true);
    const scope: Record<string, any> = {
      activeTurnAuthority: new ActiveTurnAuthority(),
      inputForcesSerialTurn,
      crossPrincipalIsolationOn: () => false,
      activeTurnBlocks: () => false,
      lastInitConfig: { adoptMode: false, cliId: 'claude-code' },
      restoredDeploymentTurnId: undefined,
      backend: {}, crashDiagnosticStopped: false,
      discardDeploymentContinuation: vi.fn(), applyWorkerLaunchModel: vi.fn(),
      applyRespawnConfigPatch: vi.fn(), respawnConfigPatchFromMessage: vi.fn(() => ({})),
      finalHandoffAdmissionEnabled: false,
      isOrdinaryImTurnId,
      ordinaryImTurnDedupe,
      universalOutputHandoff: undefined,
      tmuxScrolledHalfPages: 0,
      pendingMessages: [], pendingAdoptMessages: [],
      sendToPty,
      initPromptMaterialized: true,
      deferTurnInputCommitUntilSubmission: () => false,
      send: (message: Record<string, unknown>) => sent.push(message),
      log: vi.fn(),
    };
    scope.acknowledgeTurnInputReceived = loadWorkerFunction('acknowledgeTurnInputReceived', scope);
    scope.acknowledgeTurnInputCommitted = loadWorkerFunction('acknowledgeTurnInputCommitted', scope);
    scope.receiveOrdinaryImTurn = loadWorkerFunction('receiveOrdinaryImTurn', scope);
    const receive = loadWorkerMessageHandler('message', scope);
    const input = (turnId: string, prompt: string) => ({
      type: 'message', turnId, content: prompt, queueAfterActiveTurn: true,
    });

    await receive(input(first.value.turnId, first.value.prompt));
    await receive(input(first.value.turnId, first.value.prompt));
    expect(sendToPty).toHaveBeenCalledTimes(1);

    await receive(input(otherTurn.value.turnId, otherTurn.value.prompt));
    await receive(input(changedBrief.value.turnId, changedBrief.value.prompt));
    expect(sendToPty).toHaveBeenCalledTimes(3);
    expect(sendToPty.mock.calls.map(call => call[1])).toEqual([
      first.value.turnId, otherTurn.value.turnId, changedBrief.value.turnId,
    ]);
    expect(sent.filter(message => message.type === 'turn_input_committed')).toHaveLength(4);
  });
});
