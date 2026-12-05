import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ActiveTurnAuthority } from '../src/core/active-turn-authority.js';
import { InputTurnDeduper } from '../src/core/input-turn-dedupe.js';
import { isOrdinaryImTurnId } from '../src/core/ordinary-im-turn.js';
import { inputForcesSerialTurn } from '../src/utils/pending-input-queue.js';
import { parseDispatchArgs } from '../src/cli/dispatch-args.js';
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
    if (parsed.ok) expect(parsed.value).toMatchObject({
      into: ROOT, brief: '批次正文\n第二行', resultDelivery: 'publish-and-relay',
    });
    expect(parsed.ok && parsed.value.sessionId).toBeUndefined();
    expect(parsed.ok && parsed.value.briefFile).toBeUndefined();
    expect(result.value.prompt).toContain('批次正文\n第二行');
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

  it('freezes stdin and rejects a file reference without its already-read snapshot', () => {
    const stdin = build({ argv: BASE_ARGV.map(arg => arg === './task.md' ? '-' : arg), briefSnapshot: 'stdin 正文' });
    expect(stdin.ok).toBe(true);
    if (stdin.ok) expect(stdin.value.prompt).toContain('stdin 正文');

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
        expect(result.value.prompt).toContain('临时文件里的完整批次');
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
