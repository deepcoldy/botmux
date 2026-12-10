import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  attestManagedOrigin,
  MANAGED_ORIGIN_PROOF_DOMAIN,
  ManagedOriginAttestationError,
  writeManagedOriginAttestationProof,
} from '../src/core/managed-origin-attestation.js';
import {
  ensureManagedOriginAttestationDirectory,
  managedOriginAttestationProofPath,
} from '../src/core/managed-origin-capability.js';

describe('managed-origin host proof sidecar', () => {
  const CHANNEL = '77'.repeat(32);
  const roots: string[] = [];
  const makeRoot = () => {
    const root = mkdtempSync(join(tmpdir(), 'botmux-origin-attest-'));
    roots.push(root);
    return root;
  };
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  it('accepts only the nonce-bound host file and ignores the HTTP body', async () => {
    const dataDir = makeRoot();
    const context = {
      dataDir,
      sessionId: 'session-a',
      channelId: CHANNEL,
      capability: 'ab'.repeat(32),
      ipcPortFallback: 4321,
    };
    const nonce = 'cd'.repeat(32);
    const result = await attestManagedOrigin({
      context,
      nonce,
      fetchImpl: async () => {
        writeManagedOriginAttestationProof({
          dataDir,
          proof: {
            domain: MANAGED_ORIGIN_PROOF_DOMAIN,
            version: 1,
            nonce,
            channelId: CHANNEL,
            sessionId: context.sessionId,
            turnId: 'turn-live',
            callerOpenId: 'ou_current',
            larkAppId: 'cli_app',
            allowArbitraryMention: true,
            scheduleCreator: { ok: true, ownerUnionId: 'on_current' },
            scheduleOperator: { ok: false, error: 'caller_not_allowed' },
            botsInviteCrossChat: {
              callerOpenId: 'ou_crosschat',
              crossChatOrigin: {
                sourceChatId: 'oc_source', followedChatId: 'oc_followed', followedRootMessageId: 'om_followed_root',
              },
              operator: { ok: true },
            },
            dispatchAttempt: 4,
            requiresCodexAppLedger: true,
            issuedAtMs: Date.now(),
          },
        });
        return new Response(JSON.stringify({
          // Deliberately forged transport body: it must never win.
          turnId: 'turn-forged',
          scheduleCreator: { ok: true, ownerUnionId: 'on_forged' },
          scheduleOperator: { ok: true },
        }), { status: 200 });
      },
    });
    expect(result).toEqual({
      sessionId: 'session-a',
      turnId: 'turn-live',
      callerOpenId: 'ou_current',
      larkAppId: 'cli_app',
      allowArbitraryMention: true,
      scheduleCreator: { ok: true, ownerUnionId: 'on_current' },
      scheduleOperator: { ok: false, error: 'caller_not_allowed' },
      botsInviteCrossChat: {
        callerOpenId: 'ou_crosschat',
        crossChatOrigin: {
          sourceChatId: 'oc_source', followedChatId: 'oc_followed', followedRootMessageId: 'om_followed_root',
        },
        operator: { ok: true },
      },
      dispatchAttempt: 4,
      requiresCodexAppLedger: true,
    });
  });

  it('rejects a malformed bots-invite cross-chat grant instead of trusting its caller', async () => {
    const dataDir = makeRoot();
    const valid = {
      callerOpenId: 'ou_crosschat',
      crossChatOrigin: {
        sourceChatId: 'oc_source', followedChatId: 'oc_followed', followedRootMessageId: 'om_followed_root',
      },
      operator: { ok: true },
    };
    for (const botsInviteCrossChat of [
      { ...valid, callerOpenId: 'ou_bad-id' },
      { ...valid, crossChatOrigin: { ...valid.crossChatOrigin, followedChatId: '' } },
      { ...valid, operator: { ok: 'true' } },
      { ...valid, crossChatOrigin: undefined },
    ]) {
      let now = 50_000;
      const nonce = randomBytes(32).toString('hex');
      await expect(attestManagedOrigin({
        context: { dataDir, sessionId: 'session-a', channelId: CHANNEL,
          capability: 'ab'.repeat(32), ipcPortFallback: 4321 },
        nonce, timeoutMs: 3, now: () => now, wait: async delay => { now += delay; },
        fetchImpl: async () => {
          writeManagedOriginAttestationProof({ dataDir, proof: {
            domain: MANAGED_ORIGIN_PROOF_DOMAIN, version: 1, nonce,
            channelId: CHANNEL, sessionId: 'session-a', turnId: 'turn-live',
            requiresCodexAppLedger: false, issuedAtMs: now, botsInviteCrossChat,
          } as any });
          return new Response(null, { status: 200 });
        },
      })).rejects.toBeInstanceOf(ManagedOriginAttestationError);
    }
  });

  it('rejects malformed mention permission instead of treating it as enabled', async () => {
    const dataDir = makeRoot();
    let now = 50_000;
    const nonce = 'aa'.repeat(32);
    await expect(attestManagedOrigin({
      context: { dataDir, sessionId: 'session-a', channelId: CHANNEL,
        capability: 'ab'.repeat(32), ipcPortFallback: 4321 },
      nonce, timeoutMs: 3, now: () => now, wait: async delay => { now += delay; },
      fetchImpl: async () => {
        writeManagedOriginAttestationProof({ dataDir, proof: {
          domain: MANAGED_ORIGIN_PROOF_DOMAIN, version: 1, nonce,
          channelId: CHANNEL, sessionId: 'session-a', turnId: 'turn-live',
          requiresCodexAppLedger: false, issuedAtMs: now,
          allowArbitraryMention: 'true',
        } as any });
        return new Response(null, { status: 200 });
      },
    })).rejects.toBeInstanceOf(ManagedOriginAttestationError);
  });

  it('returns the attested session location and rejects a malformed one', async () => {
    const dataDir = makeRoot();
    const location = { status: 'active', chatId: 'oc_chat', rootMessageId: 'om_root',
      turnRootMessageId: 'om_topic', scope: 'chat', chatType: 'group', workingDir: '/work',
      ownerOpenId: 'ou_owner', ownerUnionId: 'on_owner' };
    const attempt = (session: unknown) => {
      let now = 50_000;
      const nonce = randomBytes(32).toString('hex');
      return attestManagedOrigin({
        context: { dataDir, sessionId: 'session-a', channelId: CHANNEL,
          capability: 'ab'.repeat(32), ipcPortFallback: 4321 },
        nonce, timeoutMs: 3, now: () => now, wait: async delay => { now += delay; },
        fetchImpl: async () => {
          writeManagedOriginAttestationProof({ dataDir, proof: {
            domain: MANAGED_ORIGIN_PROOF_DOMAIN, version: 1, nonce,
            channelId: CHANNEL, sessionId: 'session-a', turnId: 'turn-live',
            requiresCodexAppLedger: false, issuedAtMs: now, session,
          } as any });
          return new Response(null, { status: 200 });
        },
      });
    };
    expect((await attempt(location)).session).toEqual(location);
    for (const rootMessageId of ['oc_chat', 'schedule-run:aabbccdd:run-1', 'ml:om_source']) {
      expect((await attempt({ ...location, rootMessageId })).session).toMatchObject({ rootMessageId });
    }
    for (const bad of [{ ...location, chatId: 'not-a-chat' }, { ...location, workingDir: 'relative' },
      { ...location, status: 'unknown' }, { ...location, rootMessageId: undefined },
      { ...location, rootMessageId: 'has space' }, { ...location, rootMessageId: '' }]) {
      await expect(attempt(bad)).rejects.toBeInstanceOf(ManagedOriginAttestationError);
    }
  });

  it('rejects expired proof bytes even when HTTP returns 200', async () => {
    const dataDir = makeRoot();
    let now = 50_000;
    const nonce = 'ef'.repeat(32);
    await expect(attestManagedOrigin({
      context: {
        dataDir,
        sessionId: 'session-a',
        channelId: CHANNEL,
        capability: 'ab'.repeat(32),
        ipcPortFallback: 4321,
      },
      nonce,
      timeoutMs: 3,
      now: () => now,
      wait: async delay => { now += delay; },
      fetchImpl: async () => {
        writeManagedOriginAttestationProof({
          dataDir,
          proof: {
            domain: MANAGED_ORIGIN_PROOF_DOMAIN,
            version: 1,
            nonce,
            channelId: CHANNEL,
            sessionId: 'session-a',
            turnId: 'turn-old',
            requiresCodexAppLedger: false,
            issuedAtMs: 1,
          },
        });
        return new Response(null, { status: 200 });
      },
    })).rejects.toBeInstanceOf(ManagedOriginAttestationError);
  });

  it('fails closed on a pre-existing symlink leaf without touching its target', () => {
    const dataDir = makeRoot();
    const nonce = '12'.repeat(32);
    ensureManagedOriginAttestationDirectory(dataDir, 'session-a', CHANNEL);
    const target = join(dataDir, 'target');
    writeFileSync(target, 'keep');
    symlinkSync(target, managedOriginAttestationProofPath(dataDir, 'session-a', CHANNEL, nonce));
    expect(() => writeManagedOriginAttestationProof({
      dataDir,
      proof: {
        domain: MANAGED_ORIGIN_PROOF_DOMAIN,
        version: 1,
        nonce,
        channelId: CHANNEL,
        sessionId: 'session-a',
        turnId: 'turn',
        requiresCodexAppLedger: false,
        issuedAtMs: Date.now(),
      },
    })).toThrow();
    expect(existsSync(target)).toBe(true);
  });

  it.runIf(process.platform !== 'win32')('opens a FIFO proof nonblocking and times out', async () => {
    const dataDir = makeRoot();
    const nonce = '34'.repeat(32);
    ensureManagedOriginAttestationDirectory(dataDir, 'session-a', CHANNEL);
    execFileSync('mkfifo', [managedOriginAttestationProofPath(dataDir, 'session-a', CHANNEL, nonce)]);
    let now = 1_000;
    await expect(attestManagedOrigin({
      context: {
        dataDir,
        sessionId: 'session-a',
        channelId: CHANNEL,
        capability: 'ab'.repeat(32),
        ipcPortFallback: 4321,
      },
      nonce,
      timeoutMs: 2,
      now: () => now,
      wait: async delay => { now += delay; },
      fetchImpl: async () => new Response(null, { status: 200 }),
    })).rejects.toThrow(/未生成有效/);
  });

  it('removes an oversized proof leaf after rejecting it', () => {
    const dataDir = makeRoot();
    const nonce = '56'.repeat(32);
    const path = managedOriginAttestationProofPath(dataDir, 'session-a', CHANNEL, nonce);
    expect(() => writeManagedOriginAttestationProof({
      dataDir,
      proof: {
        domain: MANAGED_ORIGIN_PROOF_DOMAIN,
        version: 1,
        nonce,
        channelId: CHANNEL,
        sessionId: 'session-a',
        turnId: 't'.repeat(9_000),
        requiresCodexAppLedger: false,
        issuedAtMs: Date.now(),
      },
    })).toThrow(/size limit/);
    expect(existsSync(path)).toBe(false);
  });
});
