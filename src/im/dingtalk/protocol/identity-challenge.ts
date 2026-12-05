import { randomBytes } from 'node:crypto';
import { isDingtalkId } from './messages.js';
import { DingtalkStream, type DingtalkStreamOptions } from './transport.js';

export interface DingtalkVerifiedIdentity {
  staffId: string;
  corpId: string;
  robotCode: string;
  verifiedAt: string;
}

/** start() is a lifetime, not readiness. stop() must cancel and drain it. */
export type DingtalkIdentityStream = Pick<DingtalkStream, 'start' | 'stop'>;
export interface DingtalkIdentityChallengeOptions {
  clientId: string;
  robotCode?: string;
  corpId?: string;
  secret: () => string;
  onChallenge: (code: string) => void;
  /** Includes connecting and displaying the challenge; at most two minutes. */
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Trusted transport seam: onMessage must contain authenticated callbacks only. */
  createStream?: (options: DingtalkStreamOptions) => DingtalkIdentityStream;
}

const validId = (value: unknown): value is string =>
  isDingtalkId(value) && value !== '*' && !/\s/u.test(value);

/**
 * Memory-only draft pairing. No config, ACL, task or outbound-message writes.
 * A pending success is not authority until the Stream has stopped and drained.
 * Cleanup deliberately remains awaited (even on timeout) so a caller cannot
 * release its single-instance lock while a compatible Stream is still alive.
 */
export async function runDingtalkIdentityChallenge(
  options: DingtalkIdentityChallengeOptions,
): Promise<DingtalkVerifiedIdentity> {
  const { clientId, robotCode, corpId, secret, onChallenge, signal, createStream } = options;
  const timeoutMs = options.timeoutMs ?? 120_000;
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > 120_000) {
    throw new Error('dingtalk_identify_invalid_timeout');
  }
  if (!validId(clientId) || (robotCode !== undefined && !validId(robotCode))
    || (corpId !== undefined && !validId(corpId))) {
    throw new Error('dingtalk_identify_invalid_identity');
  }
  if (signal?.aborted) throw new Error('dingtalk_identify_cancelled');

  const deadline = performance.now() + timeoutMs;
  let failure: Error | undefined;
  let rejectFailure!: (error: Error) => void;
  const failed = new Promise<never>((_, reject) => { rejectFailure = reject; });
  // A factory or start() can fail synchronously, before the first race is wired.
  void failed.catch(() => {});
  const fail = (code: string) => {
    if (!failure) {
      failure = new Error(code);
      rejectFailure(failure);
    }
  };
  const checkActive = () => {
    if (signal?.aborted) fail('dingtalk_identify_cancelled');
    if (performance.now() >= deadline) fail('dingtalk_identify_timeout');
    if (failure) throw failure;
  };
  let markConnected!: () => void;
  const connected = new Promise<void>(resolve => { markConnected = resolve; });
  let match!: (identity: DingtalkVerifiedIdentity) => void;
  const matched = new Promise<DingtalkVerifiedIdentity>(resolve => { match = resolve; });
  let started = false;
  let stopping = false;
  let challenge: string | undefined;
  let stream: DingtalkIdentityStream | undefined;
  let lifetime: Promise<void> | undefined;
  let result: DingtalkVerifiedIdentity | undefined;
  const abort = () => fail('dingtalk_identify_cancelled');
  const timer = setTimeout(() => fail('dingtalk_identify_timeout'), timeoutMs);
  signal?.addEventListener('abort', abort, { once: true });
  try {
    checkActive();
    stream = (createStream ?? (settings => new DingtalkStream(settings)))({
      clientId, secret,
      onState: state => {
        if (!started) return;
        if (state === 'connected' && !stopping) markConnected();
        // One challenge belongs to one authenticated connection, not a retry.
        if (state === 'halted' || (!stopping && (state === 'backoff' || state === 'stopped'))) {
          fail('dingtalk_identify_connection_failed');
        }
      },
      onMessage: body => {
        if (!challenge || stopping || failure) return;
        // Timers cannot run during a blocked event loop; also check at admission.
        try { checkActive(); } catch { return; }
        if (!body || typeof body !== 'object' || Array.isArray(body)) return;
        const m = body as Record<string, unknown>;
        if (m.conversationType !== '1' && m.conversationType !== 1) return;
        if (m.msgtype !== 'text'
          || !validId(m.senderStaffId) || !validId(m.chatbotCorpId) || !validId(m.robotCode)
          || !validId(m.msgId) || !validId(m.conversationId)
          || (m.senderCorpId !== undefined && m.senderCorpId !== m.chatbotCorpId)
          || (corpId !== undefined && m.chatbotCorpId !== corpId)
          || (robotCode !== undefined && m.robotCode !== robotCode)) return;
        const text = m.text && typeof m.text === 'object' && !Array.isArray(m.text)
          ? (m.text as Record<string, unknown>).content : undefined;
        if (typeof text !== 'string' || text.length > 64 * 1024 || text.trim() !== challenge) return;
        challenge = undefined; // Exactly one candidate, never "first user wins".
        match({
          staffId: m.senderStaffId, corpId: m.chatbotCorpId, robotCode: m.robotCode,
          verifiedAt: new Date().toISOString(),
        });
      },
    });
    checkActive();
    started = true;
    lifetime = stream.start().then(
      () => { if (!stopping) fail('dingtalk_identify_connection_failed'); },
      () => fail('dingtalk_identify_connection_failed'),
    );
    await Promise.race([connected, failed]);
    checkActive();
    const code = `BOTMUX-ID-${randomBytes(16).toString('hex')}`;
    // Arm only AFTER the display callback returns. Even a reentrant callback
    // carrying the correct code during display must not grant an identity.
    await Promise.race([Promise.resolve(onChallenge(code)), failed]);
    checkActive();
    challenge = code;
    result = await Promise.race([matched, failed]);
    checkActive();
  } catch {
    // Never expose a credential, callback payload, abort reason or raw cause.
    fail('dingtalk_identify_failed');
  } finally {
    challenge = undefined;
    stopping = true;
    try { await stream?.stop(); }
    catch { fail('dingtalk_identify_cleanup_failed'); }
    await lifetime;
    clearTimeout(timer);
    signal?.removeEventListener('abort', abort);
  }
  checkActive(); // Cancellation/deadline/terminal failure while draining wins.
  if (!result) throw new Error('dingtalk_identify_failed');
  return result;
}
