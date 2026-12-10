import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { appendFileSync, mkdtempSync, renameSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { classifyEntry, isEntryStart, normaliseEntry, redactSample } from '../src/services/bugfix-bot/rules.js';
import { tailNewLines } from '../src/services/bugfix-bot/log-tailer.js';
import { BUGFIX_LOG_TAG } from '../src/services/bugfix-bot/protocol.js';

const ts = (n: number) => `[2026-12-10T07:${String(10 + n).padStart(2, '0')}:00.000Z]`;

describe('bugfix-bot rule table', () => {
  it('drops the benign classes that dominate real daemon error logs', () => {
    const noise = [
      `${ts(1)} [WARN] [orphan-session-sweep] default: owner unknown (probe timed out / slow server); not classifying orphans`,
      `${ts(2)} [WARN] [ws] cli_a1b2c3d4e5 no inbound for 968002ms; rebuilding WSClient 1/3 (proxy=direct runtime=bun 1.4.3)`,
      `${ts(3)} [WARN] [ws] cli_a1b2c3d4e5 attempt=1 failed: endpoint discovery failed (ENOTFOUND)`,
      `${ts(4)} [WARN] [lark] contact-resolve failed: getaddrinfo EAI_AGAIN open.feishu.cn`,
      `${ts(5)} [WARN] [cli_a1b2c3d4e5] allowedUsers resolve degraded: contact API transiently failed for 1 entry`,
      `${ts(6)} [WARN] [605db360] Memory pressure check degraded (fail-open)`,
      `${ts(7)} [INFO] [3926cc09] Worker process exited (code: 0)`,
      // [ERROR]-level forms that are planned recovery or graceful degradation.
      `${ts(8)} [ERROR] [ws] cli_a1b2c3d4e5 connecting for 300000ms after 3 rebuilds; exiting for supervisor recovery (proxy=direct runtime=bun 1.4.4)`,
      `${ts(9)} [ERROR] Feedback maintenance participant report unavailable: 1 | }`,
      // Periodic VC lease watchdog scan: a lock-timeout scan failure retries
      // on the next tick and flooded real logs during host lock contention.
      `${ts(10)} [ERROR] [vc-delivery] lease watchdog scan failed: file-lock timeout waiting for /x/cli_***.json.lock (held by pid 203955, age 5013ms)`,
    ];
    for (const line of noise) expect(classifyEntry(line, 'daemon-0')).toBeNull();
  });

  it('keeps a [FATAL] crash outranking cause tokens on its own first line', () => {
    // The fixed FATAL emitter puts the reason on continuation lines today, but
    // the table must not drop a crash whose header itself names a DNS/WS cause.
    expect(classifyEntry('[FATAL] uncaughtException: getaddrinfo ENOTFOUND open.feishu.cn', 'daemon-0'))
      .toMatchObject({ ruleId: 'daemon-fatal', category: 'daemon_crash' });
    expect(classifyEntry('[FATAL] [ws] rebuilding failed; exiting', 'daemon-0'))
      .toMatchObject({ ruleId: 'daemon-fatal', category: 'daemon_crash' });
  });

  it('never classifies the feature\'s own log lines (no self-excitation)', () => {
    expect(classifyEntry(`${ts(1)} [ERROR] ${BUGFIX_LOG_TAG} incident abc failed: Unhandled promise rejection ENOSPC`, 'daemon-0')).toBeNull();
  });

  it.each([
    ['enospc', 'host_disk', 'notify', `${ts(1)} [ERROR] Unhandled promise rejection in daemon: Error: ENOSPC: no space left on device, open '/x/y'`],
    ['feedback-identity', 'fixed_upstream', 'notify', `${ts(1)} [ERROR] Unhandled promise rejection in daemon: Error: feedback_process_identity_unavailable`],
    ['upstream-overload', 'upstream_overload', 'notify', `${ts(1)} [WARN] [abcd1234] turn failed: 529 Overloaded (provider_server_error)`],
    ['submit-unconfirmed', 'submit_unconfirmed', 'notify', `${ts(1)} [WARN] [605db360] Worker user_notify: ⚠️ 消息提交自动确认失败\n阶段：输入提交\n错误码：submit_unconfirmed`],
    ['unhandled-rejection', 'unhandled_rejection', 'diagnose', `${ts(1)} [ERROR] Unhandled promise rejection in daemon: TypeError: x is undefined`],
    ['daemon-fatal', 'daemon_crash', 'diagnose', '[FATAL] uncaughtException in daemon; exiting for supervisor recovery'],
    ['missing-permission', 'permission', 'notify', `${ts(1)} [ERROR] [cli_a1b2c3d4e5] vcMeetingAgent 已启用但缺 4 项 VC 权限`],
    ['missing-permission', 'permission', 'notify', `${ts(1)} [ERROR] [cli_a1b2c3d4e5] 缺少 5 项必需权限：im:message (收发消息)`],
    ['allowlist-unresolved', 'permission', 'notify', `${ts(1)} [ERROR] [cli_a1b2c3d4e5] allowedUsers 自动解析在启动后重试 3 次仍失败，运行时白名单为空`],
    ['allowlist-unresolved', 'permission', 'notify', `${ts(1)} [ERROR] [cli_a1b2c3d4e5] allowedUsers resolve failed: contact API unavailable and no last-known ou_ cache`],
    ['generic-error', 'unknown_error', 'diagnose', `${ts(1)} [ERROR] [abcd1234] something unexpected happened`],
  ])('routes %s to %s/%s', (ruleId, category, disposition, entry) => {
    expect(classifyEntry(entry, 'daemon-0')).toMatchObject({ ruleId, category, disposition });
  });

  it('gives repeats of one problem one signature despite volatile ids, times and counters', () => {
    const a = classifyEntry(`${ts(1)} [ERROR] [abcd1234] session 11111111-2222-3333-4444-555555555555 failed after 3 retries om_aaaaaaaa`, 'daemon-2');
    const b = classifyEntry(`${ts(9)} [ERROR] [ef567890] session 99999999-8888-7777-6666-555555555555 failed after 17 retries om_bbbbbbbb`, 'daemon-2');
    expect(a!.signature).toBe(b!.signature);
    const otherDaemon = classifyEntry(`${ts(1)} [ERROR] [abcd1234] session 1 failed after 3 retries`, 'daemon-3');
    expect(otherDaemon!.signature).not.toBe(a!.signature);
  });

  it('keys host-wide classes on the rule, not on the file path in the message', () => {
    const a = classifyEntry(`${ts(1)} [ERROR] Error: ENOSPC: no space left on device, open '/a/b/one.json'`, 'daemon-0');
    const b = classifyEntry(`${ts(2)} [ERROR] Error: ENOSPC: no space left on device, write '/c/d/two.log'`, 'daemon-7');
    expect(a!.signature).toBe(b!.signature);
  });

  it('reports a crash as a crash even when its stack mentions the disk-full cause', () => {
    const entry = '[FATAL] uncaughtException in daemon; exiting for supervisor recovery\nError: ENOSPC: no space left on device, write\n    at foo (dist/x.js:1:1)';
    expect(classifyEntry(entry, 'daemon-4')).toMatchObject({ category: 'daemon_crash', disposition: 'diagnose' });
    const dnsInStack = '[FATAL] uncaughtException in daemon; exiting\nError: getaddrinfo ENOTFOUND open.feishu.cn\n    at x (dist/y.js:1:1)';
    expect(classifyEntry(dnsInStack, 'daemon-4')).toMatchObject({ category: 'daemon_crash' });
  });

  it('groups a shared allowlist outage host-wide, but missing grants per bot', () => {
    const a = classifyEntry(`${ts(1)} [ERROR] [cli_a1b2c3d4e5] allowedUsers resolve failed: contact API unavailable`, 'daemon-1');
    const b = classifyEntry(`${ts(2)} [ERROR] [cli_ffffffffff] allowedUsers 自动解析在启动后重试 3 次仍失败，运行时白名单为空`, 'daemon-2');
    expect(a!.signature).toBe(b!.signature);
    const grantsA = classifyEntry(`${ts(1)} [ERROR] [cli_a1b2c3d4e5] 缺少 5 项必需权限：im:message`, 'daemon-1');
    const grantsA2 = classifyEntry(`${ts(3)} [ERROR] [cli_a1b2c3d4e5] vcMeetingAgent 已启用但缺 1 项 VC 权限`, 'daemon-1');
    const grantsB = classifyEntry(`${ts(1)} [ERROR] [cli_ffffffffff] 缺少 5 项必需权限：im:message`, 'daemon-2');
    expect(grantsA!.signature).toBe(grantsA2!.signature);
    expect(grantsB!.signature).not.toBe(grantsA!.signature);
  });

  it('redacts identities, emails and secrets and bounds the sample', () => {
    const sample = redactSample(`${ts(1)} [ERROR] owner ou_abcdef123456 chat oc_abcdef123456 someone@example.com Bearer abc.def token=xyz ${'x'.repeat(900)}`);
    expect(sample).not.toMatch(/ou_abcdef|oc_abcdef|@example\.com|abc\.def|xyz/);
    const json = redactSample(`${ts(1)} [ERROR] body {"app_secret":"s3cr3t","token": "tkn-123"} authorization: Basic Zm9vOmJhcg== jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.sig`);
    expect(json).not.toMatch(/s3cr3t|tkn-123|Zm9vOmJhcg|eyJhbGci/);
    expect(sample.length).toBeLessThanOrEqual(400);
  });

  it('redacts compound credential keys that the word boundary used to miss', () => {
    // '_' is a word character, so \btoken did not match inside refresh_token.
    const leaks = [
      'refresh_token=abcdef0123456789abcdef0123456789',
      'access_token=abcdef0123456789abcdef0123456789',
      'DB_PASSWORD=supersecretvalue123456',
      'accessKeyId=AKIAIOSFODNN7EXAMPLE',
      'larkAppSecret=abcdef0123456789abcdef0123456789',
      'clientAssertion=eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9.payloadsig',
      "'app_secret': 's3cr3tvalue123'",
      "'password' = 'p@ssw0rdvalue'",
      '{"client_assertion":"eyJpayload"}',
      '{"password":"TWO WORDS SECRET"}',
      "{'password': 'TWO WORD SECRET'}",
      "password = 'TWO WORDS SECRET'",
      '{"password":"a \\"b\\" c"}',
      '{"refresh_token":"abcdef0123456789abcdef0123456789"}',
      'aws_secret_access_key = wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
    ];
    for (const line of leaks) {
      const out = redactSample(`${ts(1)} [ERROR] ${line}`);
      expect(out).not.toContain('abcdef0123456789');
      expect(out).not.toContain('supersecretvalue');
      expect(out).not.toContain('AKIAIOSFODNN7EXAMPLE');
      expect(out).not.toContain('wJalrXUtnFEMI');
      expect(out).not.toContain('s3cr3tvalue123');
      expect(out).not.toContain('p@ssw0rdvalue');
      expect(out).not.toContain('eyJhbGciOiJSUzI1Ni');
      expect(out).not.toContain('WORDS SECRET');
      expect(out).not.toContain('WORD SECRET');
    }
    // The AWS key id is masked even without a key= wrapper.
    expect(redactSample(`${ts(1)} [ERROR] key AKIAIOSFODNN7EXAMPLE leaked`)).not.toContain('AKIAIOSFODNN7EXAMPLE');
  });

  it('treats timestamped and bare [FATAL] lines as entry starts, everything else as continuation', () => {
    expect(isEntryStart(`${ts(1)} [WARN] x`)).toBe(true);
    expect(isEntryStart('[FATAL] uncaughtException')).toBe(true);
    expect(isEntryStart('    at foo (dist/x.js:1:1)')).toBe(false);
    expect(isEntryStart('错误码：submit_unconfirmed')).toBe(false);
    expect(normaliseEntry(`${ts(1)} [ERROR] a 123\nstack`)).toBe('[ERROR] a <n>');
  });
});

describe('bugfix-bot log tailer', () => {
  let dir: string;
  let path: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'bugfix-tail-'));
    path = join(dir, 'daemon-0-err.log');
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('baselines an unseen file instead of replaying its history', () => {
    writeFileSync(path, 'old 1\nold 2\n');
    const first = tailNewLines(path, undefined)!;
    expect(first).toMatchObject({ baselined: true, lines: [] });
    appendFileSync(path, 'new 1\n');
    expect(tailNewLines(path, first.cursor)!.lines).toEqual(['new 1']);
  });

  it('holds back a partial line until its newline arrives', () => {
    writeFileSync(path, '');
    let cursor = tailNewLines(path, undefined)!.cursor;
    appendFileSync(path, 'complete\npart');
    let result = tailNewLines(path, cursor)!;
    expect(result.lines).toEqual(['complete']);
    cursor = result.cursor;
    appendFileSync(path, 'ial\n');
    result = tailNewLines(path, cursor)!;
    expect(result.lines).toEqual(['partial']);
  });

  it('reads a rotated (renamed) file from the start and survives truncation', () => {
    writeFileSync(path, 'a\n');
    let cursor = tailNewLines(path, undefined)!.cursor;
    renameSync(path, `${path}.1`);
    writeFileSync(path, 'fresh\n');
    let result = tailNewLines(path, cursor)!;
    expect(result.lines).toEqual(['fresh']);
    cursor = result.cursor;
    appendFileSync(path, 'more\n');
    truncateSync(path, 0);
    appendFileSync(path, 'after-truncate\n');
    result = tailNewLines(path, cursor)!;
    expect(result.lines).toEqual(['after-truncate']);
  });

  it('detects a truncate that regrew past the old offset before the next read', () => {
    writeFileSync(path, 'header line that identifies this file generation\n');
    let cursor = tailNewLines(path, undefined)!.cursor;
    truncateSync(path, 0);
    appendFileSync(path, 'a completely different first line, longer than the old one\n');
    expect(tailNewLines(path, cursor)!.lines).toEqual(['a completely different first line, longer than the old one']);
  });

  it('respects the byte budget and continues on the next call', () => {
    writeFileSync(path, '');
    const cursor = tailNewLines(path, undefined)!.cursor;
    appendFileSync(path, 'aaaa\nbbbb\ncccc\n');
    const first = tailNewLines(path, cursor, 11)!;
    expect(first.lines).toEqual(['aaaa', 'bbbb']);
    expect(first.truncatedByBudget).toBe(true);
    expect(tailNewLines(path, first.cursor, 11)!.lines).toEqual(['cccc']);
  });

  it('returns null for a missing file', () => {
    expect(tailNewLines(join(dir, 'nope.log'), undefined)).toBeNull();
  });

  it('reads a runtime-created file from offset 0 instead of baselining past its FATAL', () => {
    writeFileSync(path, `${ts(1)} [FATAL] startup crash immediately\n`);
    const baselined = tailNewLines(path, undefined)!;
    expect(baselined.baselined).toBe(true);
    expect(baselined.lines).toEqual([]);
    // A file that appears after the initial baseline must be read in full.
    const fresh = tailNewLines(path, undefined, undefined, { readNewFileFromStart: true })!;
    expect(fresh.baselined).toBe(false);
    expect(fresh.lines).toHaveLength(1);
    expect(fresh.lines[0]).toContain('[FATAL]');
  });

  it('uses birth time to read a boot-fresh file from 0 but baselines an old file', () => {
    writeFileSync(path, `${ts(1)} [FATAL] boot crash\n`);
    const fresh = tailNewLines(path, undefined, undefined, { readIfBornAfterMs: Date.now() - 60_000 })!;
    expect(fresh.baselined).toBe(false);
    expect(fresh.lines).toHaveLength(1);
    const old = tailNewLines(path, undefined, undefined, { readIfBornAfterMs: Date.now() + 60_000 })!;
    expect(old.baselined).toBe(true);
    expect(old.lines).toEqual([]);
  });

  it('flags an inode rotation so the caller can drain the .1 sibling', () => {
    writeFileSync(path, 'old line one\nold fatal\n');
    const cursor = tailNewLines(path, undefined)!.cursor;
    appendFileSync(path, 'unread tail\n');
    // Rotate exactly like openRotatedAppendLog: rename to .1, create new file.
    renameSync(path, `${path}.1`);
    writeFileSync(path, 'new generation\n');
    const rotated = tailNewLines(path, cursor)!;
    expect(rotated.rotated).toBe(true);
    expect(rotated.lines).toEqual(['new generation']);
    // The old inode's unread bytes are reachable from the .1 sibling at offset.
    const sibling = tailNewLines(`${path}.1`, cursor)!;
    expect(sibling.lines).toEqual(['unread tail']);
  });
});
