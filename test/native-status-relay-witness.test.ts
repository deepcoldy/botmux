import { beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { NativeStatusRelayWitness } from '../src/types.js';
import { isCurrentNativeStatusRelayImage, readNativeStatusRelayImageIdentity } from '../src/core/native-program-status-relay.js';
import { killOwnedPersistentBackendTarget } from '../src/core/persistent-backend.js';
import { EXACT_TMUX_PANE_ACCEPTED, EXACT_TMUX_PANE_REFUSED } from '../src/adapters/backend/tmux-exact-pane-guard.js';
import { readLinuxBootIdentity, readProcessStartIdentity } from '../src/utils/process-identity.js';
import {
  captureNativeStatusRelayWitness,
  nativeStatusRelayWitnessMatchesTarget,
  nativeStatusRelayWitnessSocket,
  verifyNativeStatusRelayWitness,
  verifyRetiredNativeStatusRelayWitness,
} from '../src/core/native-status-relay-witness.js';

vi.mock('node:child_process', async importOriginal => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  execFileSync: vi.fn(),
}));
vi.mock('../src/utils/process-identity.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../src/utils/process-identity.js')>()),
  readLinuxBootIdentity: vi.fn(),
  readProcessStartIdentity: vi.fn(),
  isLinuxZombie: vi.fn(() => false),
}));
vi.mock('../src/core/native-program-status-relay.js', () => ({
  readNativeStatusRelayImageIdentity: vi.fn(),
  isCurrentNativeStatusRelayImage: vi.fn(),
}));

const owner = {
  larkAppId: 'fixture-bot',
  sessionId: 'fixture-session',
  target: { backendType: 'tmux' as const, sessionName: 'bmx-fixture', socketName: 'fixture', socketRoot: '/tmp' },
};
const bootId = '12ab0000-0000-0000-0000-000000000000';
const created = { serverPid: 112, sessionId: '$5', paneId: '%7', panePid: 114 };
const relay: NativeStatusRelayWitness['relay'] = {
  pid: created.panePid, startTicks: '991', device: '1', inode: '43232',
  sha256: 'a'.repeat(64), launchPlanDigest: 'b'.repeat(64), launchNonceDigest: 'c'.repeat(64),
};

function durable(): NativeStatusRelayWitness {
  const socketPath = nativeStatusRelayWitnessSocket(owner.target);
  if (!socketPath) throw new Error('Missing fixture socket');
  return {
    version: 1, larkAppId: owner.larkAppId, sessionId: owner.sessionId, bootId, relay,
    route: { socketPath, sessionName: owner.target.sessionName, sessionId: '$5', paneId: '%7', serverPid: 112, serverStartTicks: '986' },
  };
}

function answer(witness: NativeStatusRelayWitness, overrides: unknown[] = []): string {
  const { route } = witness;
  return [0, relay.pid, route.paneId, route.serverPid, route.sessionId, route.sessionName, '3.4', route.socketPath]
    .map((field, index) => overrides[index] ?? field).join('|') + '\n';
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(readLinuxBootIdentity).mockReturnValue(bootId);
  vi.mocked(readProcessStartIdentity).mockImplementation(pid => pid === 112 ? '986' : pid === 114 ? '991' : undefined);
  vi.mocked(readNativeStatusRelayImageIdentity).mockReturnValue(relay);
  vi.mocked(isCurrentNativeStatusRelayImage).mockReturnValue(true);
  vi.mocked(execFileSync).mockReturnValue(answer(durable()));
});

describe('native relay witness', () => {
  it('captures only the exact initial tmux pane and generated plan nonce', () => {
    expect(captureNativeStatusRelayWitness(owner, created, relay)).toEqual(durable());
    expect(captureNativeStatusRelayWitness(owner, created, { ...relay, launchNonceDigest: 'd'.repeat(64) })).toBeUndefined();
    expect(captureNativeStatusRelayWitness(owner, { ...created, paneId: '%8' }, relay)).toBeUndefined();
    vi.mocked(isCurrentNativeStatusRelayImage).mockReturnValue(false);
    expect(captureNativeStatusRelayWitness(owner, created, relay)).toBeUndefined();
  });

  it('uses the frozen absolute socket and exact pane to verify a prior image', () => {
    const witness = durable();
    vi.mocked(isCurrentNativeStatusRelayImage).mockReturnValue(false);
    expect(verifyNativeStatusRelayWitness(witness, owner)).toBe(true);
    expect(execFileSync).toHaveBeenCalledWith(
      'tmux', ['-u', '-S', witness.route.socketPath, 'display-message', '-p', '-t', '%7', expect.stringMatching(/^[ -~]+$/)], expect.any(Object),
    );
    vi.mocked(execFileSync).mockReturnValue(answer({ ...witness, route: { ...witness.route, socketPath: '/tmp/other-socket' } }));
    expect(verifyNativeStatusRelayWitness(witness, owner)).toBe(false);
    vi.mocked(execFileSync).mockReturnValue(answer(witness, [0, 888]));
    expect(verifyNativeStatusRelayWitness(witness, owner)).toBe(false);
    vi.mocked(execFileSync).mockReturnValue(answer(witness));
    vi.mocked(readNativeStatusRelayImageIdentity).mockReturnValue({ ...relay, inode: '555' });
    expect(verifyNativeStatusRelayWitness(witness, owner)).toBe(false);
  });

  it('preserves printable separators and Unicode within the socket path', () => {
    const socketRoot = mkdtempSync(join(tmpdir(), 'relay-é|socket-'));
    try {
      const scopedOwner = { ...owner, target: { ...owner.target, socketRoot } };
      const socketPath = nativeStatusRelayWitnessSocket(scopedOwner.target)!;
      const witness = durable();
      witness.route.socketPath = socketPath;
      vi.mocked(execFileSync).mockReturnValue(answer(witness));
      expect(verifyNativeStatusRelayWitness(witness, scopedOwner)).toBe(true);
    } finally {
      rmSync(socketRoot, { recursive: true });
    }
  });

  it('refuses an unavailable route, reboot, stale birth, wrong owner or extra data', () => {
    const witness = durable();
    expect(nativeStatusRelayWitnessMatchesTarget({ ...witness, command: 'unrelated' }, owner)).toBe(false);
    expect(nativeStatusRelayWitnessMatchesTarget(witness, { ...owner, sessionId: 'different' })).toBe(false);
    expect(nativeStatusRelayWitnessMatchesTarget(witness, { ...owner, target: { ...owner.target, socketName: 'other' } })).toBe(false);
    vi.mocked(execFileSync).mockReturnValue(answer(witness, ['', '', '', 112, '', '']));
    expect(verifyNativeStatusRelayWitness(witness, owner)).toBe(false);
    vi.mocked(execFileSync).mockReturnValue(answer(witness, [0, 114, '%7', 112, '$5', witness.route.sessionName, '3.1c']));
    expect(verifyNativeStatusRelayWitness(witness, owner)).toBe(false);
    vi.mocked(execFileSync).mockReturnValue(answer(witness));
    expect(verifyNativeStatusRelayWitness({ ...witness, bootId: '11110000-0000-0000-0000-000000000000' }, owner)).toBe(false);
    vi.mocked(readProcessStartIdentity).mockReturnValue('29292');
    expect(verifyNativeStatusRelayWitness(witness, owner)).toBe(false);
  });

  it('verifies a retired corpse without accepting a live or positive-PID replacement', () => {
    const witness = durable();
    vi.mocked(readProcessStartIdentity).mockImplementation(pid => pid === 112 ? '986' : 'retired-old-birth');
    vi.mocked(execFileSync).mockReturnValue(answer(witness, [1]));
    expect(verifyRetiredNativeStatusRelayWitness(witness, owner)).toBe(true);
    vi.mocked(execFileSync).mockReturnValue(answer(witness, [1, 0]));
    expect(verifyRetiredNativeStatusRelayWitness(witness, owner)).toBe(true);
    vi.mocked(execFileSync).mockReturnValue(answer(witness, [1, 999]));
    expect(verifyRetiredNativeStatusRelayWitness(witness, owner)).toBe(false);
    vi.mocked(execFileSync).mockReturnValue(answer(witness, [0]));
    expect(verifyRetiredNativeStatusRelayWitness(witness, owner)).toBe(false);
    vi.mocked(execFileSync).mockReturnValue(answer(witness, [1]));
    vi.mocked(readProcessStartIdentity).mockImplementation(pid => pid === 112 ? '986' : pid === 114 ? '991' : undefined);
    expect(verifyRetiredNativeStatusRelayWitness(witness, owner)).toBe(false);
  });
});

function missingTmuxSession(): never {
  throw Object.assign(new Error('tmux has-session failed'), {
    status: 1, stderr: "can't find session: =bmx-fixture",
  });
}

describe('workerless native relay teardown', () => {
  it('kills only the witnessed session on the absolute socket after the in-queue pane proof', () => {
    const witness = durable();
    vi.mocked(execFileSync)
      .mockReturnValueOnce(answer(witness))
      .mockReturnValueOnce(`${EXACT_TMUX_PANE_ACCEPTED}\n`)
      .mockImplementationOnce(missingTmuxSession);
    killOwnedPersistentBackendTarget(owner.target, { ...owner, nativeStatusRelayWitness: witness });
    expect(execFileSync).toHaveBeenNthCalledWith(2, 'tmux', [
      '-S', witness.route.socketPath, '-N', 'if-shell', '-F', '-t', '%7',
      expect.stringContaining('#{==:#{pane_pid},114}'), expect.stringContaining('"kill-session" "-t" "\\0445"'),
      expect.stringContaining(EXACT_TMUX_PANE_REFUSED),
    ], expect.any(Object));
    expect(execFileSync).toHaveBeenNthCalledWith(3, 'tmux', [
      '-u', '-S', witness.route.socketPath, 'has-session', '-t', '=bmx-fixture',
    ], expect.any(Object));
  });

  it('rejects a replaced pane in the same tmux queue without falling back to a name-only kill', () => {
    const witness = durable();
    vi.mocked(execFileSync).mockReturnValueOnce(answer(witness)).mockReturnValueOnce(`${EXACT_TMUX_PANE_REFUSED}\n`);
    expect(() => killOwnedPersistentBackendTarget(owner.target, { ...owner, nativeStatusRelayWitness: witness }))
      .toThrow('Could not confirm guarded native tmux teardown');
    expect(execFileSync).toHaveBeenCalledTimes(2);
  });

  it('removes the witnessed retained corpse and confirms the cold-respawn route is absent', () => {
    const witness = durable();
    vi.mocked(readProcessStartIdentity).mockImplementation(pid => pid === 112 ? '986' : 'retired-old-birth');
    vi.mocked(execFileSync)
      .mockReturnValueOnce(answer(witness, [1]))
      .mockReturnValueOnce(`${EXACT_TMUX_PANE_ACCEPTED}\n`)
      .mockImplementationOnce(missingTmuxSession);
    killOwnedPersistentBackendTarget(owner.target, { ...owner, nativeStatusRelayWitness: witness });
    expect(execFileSync).toHaveBeenNthCalledWith(2, 'tmux', [
      '-S', witness.route.socketPath, '-N', 'if-shell', '-F', '-t', '%7',
      expect.stringContaining('#{==:#{pane_dead},1}'), expect.stringContaining('"kill-session" "-t" "\\0445"'),
      expect.stringContaining(EXACT_TMUX_PANE_REFUSED),
    ], expect.any(Object));
  });

  it('keeps a live respawn replacement gated after the original relay retires', () => {
    const witness = durable();
    vi.mocked(readProcessStartIdentity).mockImplementation(pid => pid === 112 ? '986' : 'retired-old-birth');
    // The original birth is gone, but the server still answers dead=0 for the
    // respawned pane. Neither corpse verification nor a name-only kill may run.
    vi.mocked(execFileSync).mockReturnValue(answer(witness, [0]));
    expect(() => killOwnedPersistentBackendTarget(owner.target, { ...owner, nativeStatusRelayWitness: witness }))
      .toThrow('Could not verify the recorded native tmux pane for teardown');
    expect(execFileSync).toHaveBeenCalledTimes(2);
    expect(vi.mocked(execFileSync).mock.calls.some(call => call[1]?.includes('if-shell'))).toBe(false);
  });

  it('accepts an old checkpoint only if its relay is gone and the exact session is absent', () => {
    const witness = durable();
    vi.mocked(readLinuxBootIdentity).mockReturnValue('12340000-0000-0000-0000-000000000000');
    vi.mocked(execFileSync).mockImplementationOnce(missingTmuxSession);
    killOwnedPersistentBackendTarget(owner.target, { ...owner, nativeStatusRelayWitness: witness });
    expect(execFileSync).toHaveBeenCalledExactlyOnceWith('tmux', [
      '-u', '-S', witness.route.socketPath, 'has-session', '-t', '=bmx-fixture',
    ], expect.any(Object));
    // A replacement using the same name has no teardown authority.
    expect(() => killOwnedPersistentBackendTarget(owner.target, { ...owner, nativeStatusRelayWitness: witness }))
      .toThrow('Could not verify the recorded native tmux pane for teardown');
    expect(execFileSync).toHaveBeenCalledTimes(2);
  });

  it('refuses teardown when the recorded relay birth is still alive in a different session', () => {
    const witness = durable();
    vi.mocked(execFileSync).mockReturnValueOnce(answer(witness, [0, 114, '%7', 112, '$9', 'moved-session']));
    expect(() => killOwnedPersistentBackendTarget(owner.target, { ...owner, nativeStatusRelayWitness: witness }))
      .toThrow('Could not verify the recorded native tmux pane for teardown');
    expect(execFileSync).toHaveBeenCalledTimes(1);
  });
});
